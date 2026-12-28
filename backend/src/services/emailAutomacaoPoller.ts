import prisma from '../db';
import { descriptografar, aadDaConta, chaveConfigurada } from '../utils/credCrypto';
import { buscarNovos, ErroImap } from './emailImapService';
import { resolverDestinos, enfileirarEnvios, DestinoRegra } from './emailAutomacaoFila';
import {
  extrair, renderizar,
  CampoRegra, BlocoRegra, DerivadoRegra, EnriquecerRegra, RegraExtracao,
} from './emailExtracao';
import { enriquecer, empresasIrmas } from './emailEnriquecimento';
import { subscriptionService } from './subscriptionService';
import { modeloPorId } from './emailModelos';
import { alimentarFila } from './solicitacaoFilaService';
import { guardarCodigoPortal } from './localizaConferenciaService';

/**
 * Leitura das caixas de email dos clientes (automação de email).
 *
 * Roda NO SERVIDOR (não no bot) para a chave que abre as senhas ficar só aqui.
 * O que casa com uma regra vira mensagem na fila `whatsapp_envios`, que o bot envia.
 *
 * Privacidade: nada do email é gravado. Os logs levam só ids e contagens —
 * nunca remetente, assunto, corpo ou o valor capturado.
 */

const INTERVALO_MS = 30_000;
const MAX_CONTAS_POR_CICLO = 3;   // conexões IMAP simultâneas

/** Um ciclo por vez: o anterior pode ainda estar em I/O. */
let rodando = false;

/**
 * Recusas de login SEGUIDAS por conta. O Gmail às vezes recusa um login isolado mesmo
 * com a senha certa — em 20/11/2026 uma recusa única pausou a conta dos códigos da
 * Localiza por 3 dias com a senha válida. Só pausa depois de várias seguidas (5 × 30 s);
 * senha trocada de verdade continua pausando rápido, antes de o Google bloquear a conta.
 */
const RECUSAS_PARA_PAUSAR = 5;
const recusasSeguidas = new Map<string, number>();

/** Motivo técnico curto da falha (código/mensagem do IMAP) — nunca conteúdo do email. */
function motivo(err: unknown): string {
  const causa: any = err instanceof ErroImap ? err.causa : err;
  const txt = [causa?.code, causa?.responseText || causa?.message].filter(Boolean).join(' ');
  return txt ? ` — ${String(txt).slice(0, 120)}` : '';
}

async function processarConta(conta: {
  id: string; empresaId: string; email: string; senhaCriptografada: string;
  ultimoUid: number | null; uidValidity: string | null;
}): Promise<void> {
  const regras = await prisma.emailRegra.findMany({
    where: { contaId: conta.id, empresaId: conta.empresaId, ativo: true },
  });
  if (!regras.length) return;

  const irmas = regras.some((r) => r.enriquecer) ? await empresasIrmas(conta.empresaId) : [];

  let senha: string;
  try {
    senha = descriptografar(conta.senhaCriptografada, aadDaConta(conta.empresaId, conta.id));
  } catch (err) {
    console.error(`[EmailAutomacao] Conta ${conta.id}: não foi possível abrir a credencial.`);
    return;
  }

  try {
    const { uidValidity, ultimoUid, mensagens } = await buscarNovos(conta.email, senha, {
      ultimoUid: conta.ultimoUid,
      uidValidity: conta.uidValidity,
    });
    recusasSeguidas.delete(conta.id);

    // 1º ciclo (ou caixa recriada): só marca o ponto de partida, sem processar histórico
    if (conta.ultimoUid === null || conta.uidValidity !== uidValidity) {
      await prisma.emailConta.update({ where: { id: conta.id }, data: { ultimoUid, uidValidity } });
      console.log(`[EmailAutomacao] Conta ${conta.id}: ponto de partida definido (UID ${ultimoUid}).`);
      return;
    }

    // Avança o checkpoint POR MENSAGEM, não só uma vez no fim do lote inteiro: se o
    // processo reiniciar no meio (ex: deploy do backend), o próximo ciclo não reprocessa
    // nem reenvia o que já foi tratado. Mesma classe de bug do resumo diário duplicado
    // em 16/09/2026 — lá a trava vivia em memória; aqui era o checkpoint só no fim do lote.
    let ultimoProcessado = conta.ultimoUid ?? 0;
    for (const msg of mensagens) {
      try {
        for (const regra of regras) {
          const extracao: RegraExtracao = {
            remetenteContem: regra.remetenteContem,
            assuntoContem: regra.assuntoContem,
            assuntoNaoContem: regra.assuntoNaoContem,
            regexExtracao: regra.regexExtracao,
            template: regra.template,
            campos: (regra.campos ?? null) as unknown as CampoRegra[] | null,
            bloco: (regra.bloco ?? null) as unknown as BlocoRegra | null,
            derivados: (regra.derivados ?? null) as unknown as DerivadoRegra[] | null,
            enriquecer: (regra.enriquecer ?? null) as unknown as EnriquecerRegra | null,
          };
          // Modelo permanente: o que IDENTIFICA e LÊ o e-mail vem sempre do catálogo atual
          // (se o fornecedor mudar o layout, corrigir o catálogo vale pra todo mundo).
          // Mensagem, tabela de serviços e destinatários continuam sendo da regra.
          const modelo = regra.modeloId ? modeloPorId(regra.modeloId) : undefined;
          if (modelo) {
            extracao.remetenteContem = modelo.remetenteContem;
            extracao.assuntoContem = modelo.assuntoContem;
            extracao.assuntoNaoContem = modelo.assuntoNaoContem;
            extracao.regexExtracao = modelo.regexExtracao;
            extracao.campos = modelo.campos;
            if (modelo.bloco) {
              extracao.bloco = { ...modelo.bloco, ...(extracao.bloco ?? {}), regex: modelo.bloco.regex, chaves: modelo.bloco.chaves };
            }
          }

          const lido = extrair(extracao, msg);
          if (!lido) continue;

          // Código do portal da Localiza: o robô da conferência usa no login
          if (regra.modeloId === 'localiza-codigo-portal' && lido.valores.valor) {
            await guardarCodigoPortal(conta.empresaId, lido.valores.valor).catch(e =>
              console.error(`[EmailAutomacao] Regra ${regra.id}: erro ao guardar código:`, e instanceof Error ? e.message : e));
          }

          // Fila do portal ANTES do WhatsApp: entra mesmo se a regra não tiver destinatário
          if (regra.fila) {
            try {
              const n = await alimentarFila(conta.empresaId, regra.fila, lido);
              console.log(`[EmailAutomacao] Regra ${regra.id}: fila ${regra.fila} — ${n} registro(s).`);
            } catch (e) {
              console.error(`[EmailAutomacao] Regra ${regra.id}: erro na fila:`, e instanceof Error ? e.message : e);
            }
          }

          // Modelo e cor do que já passou pela casa; carro novo sai sem isso
          await enriquecer(conta.empresaId, extracao, lido, irmas);

          const texto = renderizar(extracao, lido);
          if (!texto) continue;

          const alvos = await resolverDestinos(conta.empresaId, (regra.destinos ?? []) as unknown as DestinoRegra[]);
          if (!alvos.length) {
            if (!regra.fila) console.warn(`[EmailAutomacao] Regra ${regra.id} casou mas está sem destinatário válido.`);
            continue;
          }

          const enfileirados = await enfileirarEnvios(conta.empresaId, alvos, texto);
          await prisma.emailRegra.update({
            where: { id: regra.id },
            data: { totalDisparos: { increment: 1 }, ultimoDisparoEm: new Date() },
          });
          console.log(`[EmailAutomacao] Regra ${regra.id} disparada — ${enfileirados} envio(s) na fila.`);
        }
      } catch (err) {
        // Um email com falha (ex: erro ao resolver destino) não pode travar os seguintes
        console.error(`[EmailAutomacao] Conta ${conta.id}: erro ao processar email UID ${msg.uid}:`, err instanceof Error ? err.message : err);
      } finally {
        ultimoProcessado = Math.max(ultimoProcessado, msg.uid);
        await prisma.emailConta.update({ where: { id: conta.id }, data: { ultimoUid: ultimoProcessado, uidValidity } }).catch(() => {});
      }
    }
  } catch (err) {
    if (err instanceof ErroImap && err.tipo === 'CREDENCIAL_INVALIDA') {
      const n = (recusasSeguidas.get(conta.id) ?? 0) + 1;
      if (n < RECUSAS_PARA_PAUSAR) {
        recusasSeguidas.set(conta.id, n);
        console.warn(`[EmailAutomacao] Conta ${conta.id}: login recusado (${n}/${RECUSAS_PARA_PAUSAR})${motivo(err)}.`);
        return;
      }
      recusasSeguidas.delete(conta.id);
      // Para de tentar: insistir com senha recusada faz o Google bloquear a conta
      await prisma.emailConta.update({
        where: { id: conta.id },
        data: {
          status: 'ERRO',
          ultimoErro: 'A senha de app foi recusada pelo Google. Troque a senha pra voltar a funcionar.',
        },
      });
      console.warn(`[EmailAutomacao] Conta ${conta.id} pausada: credencial recusada.`);
      return;
    }
    // Queda/oscilação não zera a contagem de recusas: só um login que deu certo zera
    console.error(`[EmailAutomacao] Conta ${conta.id}: falha no ciclo (${err instanceof Error ? err.message : 'desconhecida'})${motivo(err)}.`);
  }
}

/** Empresa perdeu o plano → pausa em vez de continuar lendo email de quem não paga. */
async function temPlano(empresaId: string): Promise<boolean> {
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { usuarioId: true } });
  if (!empresa) return false;
  const acesso = await subscriptionService.hasFeatureAccess(empresa.usuarioId, 'lina_whatsapp');
  return acesso.hasAccess;
}

async function ciclo(): Promise<void> {
  if (rodando) return;
  rodando = true;
  try {
    const contas = await prisma.emailConta.findMany({
      where: { status: 'CONECTADO', regras: { some: { ativo: true } } },
      select: { id: true, empresaId: true, email: true, senhaCriptografada: true, ultimoUid: true, uidValidity: true },
    });
    if (!contas.length) return;

    for (let i = 0; i < contas.length; i += MAX_CONTAS_POR_CICLO) {
      const lote = contas.slice(i, i + MAX_CONTAS_POR_CICLO);
      await Promise.all(lote.map(async (conta) => {
        if (!(await temPlano(conta.empresaId))) {
          await prisma.emailConta.update({
            where: { id: conta.id },
            data: { status: 'PAUSADO_PLANO', ultimoErro: 'A automação de email faz parte do plano Premium.' },
          });
          return;
        }
        await processarConta(conta);
      }));
    }
  } catch (err) {
    console.error('[EmailAutomacao] Erro no ciclo:', err instanceof Error ? err.message : err);
  } finally {
    rodando = false;
  }
}

export function iniciarEmailAutomacaoPoller(): void {
  if (!chaveConfigurada()) {
    console.error('[EmailAutomacao] EMAIL_CRED_KEY ausente — leitura de email NÃO foi iniciada.');
    return;
  }
  console.log(`[EmailAutomacao] Leitura de email ativa (a cada ${INTERVALO_MS / 1000}s).`);
  setInterval(() => { ciclo().catch(() => { /* já logado dentro do ciclo */ }); }, INTERVALO_MS);
}
