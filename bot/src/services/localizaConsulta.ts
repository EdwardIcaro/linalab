/**
 * Perguntas sobre o Portal Localiza no chat (30/12/2026), a partir da última leitura do robô:
 *  - placa sozinha na mensagem → situação daquela placa (ordem × portal), sem passar pela IA
 *  - "quanto tem disponível pra faturar na Localiza" → SLs fechadas esperando nossa nota, por agência
 *  - "o que a Localiza pagou" → notas enviadas, pagas e a receber
 *
 * O status por placa vem pronto de `localiza_placa_status` (o backend recalcula a cada 5 min,
 * já com as ordens aceitas/finalizadas desde a última leitura). Aqui só se lê.
 */
import prisma from '../db';
import { fmtValor } from '../utils/formatoNumero';
// Mesma regra de linaTools.extrairPlaca (copiada para não criar import circular)
const PLACA_RE = /\b([A-Z]{3})[-\s]?(\d[A-Z0-9]\d{2})\b/i;
const extrairPlaca = (t: string) => { const m = t.match(PLACA_RE); return m ? (m[1] + m[2]).toUpperCase() : null; };

const DIA = 864e5;
const CNPJ_AGENCIA: Record<string, string> = { '16670085014458': 'Aeroporto Imperatriz', '16670085119713': 'Centro Imperatriz' };
const AGENCIAS: Record<string, string> = { AAIMP: 'Aeroporto Imperatriz', ACITZ: 'Centro Imperatriz' };

const r$ = (v: number) => `R$ ${fmtValor(v)}`;
const ddmm = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
const ddmmhh = (d: Date) => d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const dias = (d: Date) => Math.max(0, Math.floor((Date.now() - d.getTime()) / DIA));
const nDias = (n: number) => (n === 1 ? '1 dia' : `${n} dias`);

async function donoDaEmpresa(empresaId: string): Promise<string | null> {
  const e = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { usuarioId: true } });
  return e?.usuarioId ?? null;
}

function rodapeLeitura(ultimaSync: Date | null | undefined): string {
  return ultimaSync ? `\n\n_Portal lido em ${ddmmhh(ultimaSync)}._` : '';
}

// ── Placa ────────────────────────────────────────────────────────────────────

/** Mensagem que é só uma placa ("TYU6A19", "placa tyu-6a19", "TYU6A19?"). */
export function somentePlaca(message: string): string | null {
  const limpa = message.trim().replace(/^(a\s+)?placa\s*:?\s*/i, '').replace(/[?!.]+$/, '').trim();
  const placa = extrairPlaca(limpa);
  return placa && limpa.replace(/[-\s]/g, '').length === 7 ? placa : null;
}

type Status = Awaited<ReturnType<typeof prisma.localizaPlacaStatus.findMany>>[number];

function linhaSituacao(s: Status, comValores: boolean): string {
  const v = (x: number | null | undefined) => (comValores && x != null ? ` · ${r$(x)}` : '');
  const sl = s.codigoSl ? `SL ${s.codigoSl}${s.agencia ? ` · ${s.agencia}` : ''}` : '';
  switch (s.situacao) {
    case 'RECENTE':
      return `🕐 Lavado há ${nDias(dias(s.lavadoEm!))}: a Localiza ainda não fechou (costuma levar até 2 dias)`;
    case 'NAO_FECHOU':
      return `❌ A Localiza *não fechou* (lavado há ${nDias(dias(s.lavadoEm!))}). Não aparece no portal.`;
    case 'AGUARDANDO_NOTA':
      return `✅ Fechada pela Localiza, *esperando nossa nota* (${sl})${v(s.valorPortal)}`;
    case 'EM_NOTA':
      return `🧾 Na *NF ${s.nota}*, esperando pagamento (${sl})${v(s.valorPortal)}`;
    case 'PAGA':
      return `💰 *Paga* na NF ${s.nota}${s.pagoEm ? ` em ${ddmm(s.pagoEm)}` : ''} (${sl})${v(s.valorPortal)}`;
    case 'DIF_VALOR':
      return `💲 *Valor diferente*: Localiza fechou ${comValores ? r$(s.valorPortal ?? 0) : '?'} e a ordem está ${comValores ? r$(s.valorOrdem ?? 0) : '?'} (${sl})`;
    case 'SEM_ORDEM':
      return `⚠️ A Localiza fechou (${sl} · aberta ${s.aberturaSl ? ddmm(s.aberturaSl) : '?'})${v(s.valorPortal)} e *não tem ordem no sistema*`;
    default:
      return s.situacao;
  }
}

/**
 * Resposta pronta para uma placa da Localiza, ou null se a placa não é da Localiza
 * (aí segue o fluxo normal da IA com a ficha do veículo).
 */
export async function respostaPlacaLocaliza(placa: string, empresaId: string, comValores: boolean): Promise<string | null> {
  const usuarioId = await donoDaEmpresa(empresaId);
  if (!usuarioId) return null;
  const variantes = [placa, `${placa.slice(0, 3)}-${placa.slice(3)}`];
  const [status, pedidos, estado] = await Promise.all([
    prisma.localizaPlacaStatus.findMany({ where: { usuarioId, placa: { in: variantes } } }),
    prisma.solicitacaoLavagem.findMany({
      where: { usuarioId, OR: variantes.map(v => ({ placa: { equals: v, mode: 'insensitive' as const } })) },
      orderBy: { createdAt: 'desc' }, take: 3,
      select: { numero: true, status: true, createdAt: true, aceitaPorNome: true, agencia: true, ordemId: true },
    }),
    prisma.localizaConferencia.findUnique({ where: { usuarioId }, select: { ultimaSync: true } }),
  ]);
  if (!status.length && !pedidos.length) return null;

  const empIds = [...new Set(status.map(s => s.empresaId).filter(Boolean))] as string[];
  const emps = empIds.length ? await prisma.empresa.findMany({ where: { id: { in: empIds } }, select: { id: true, nome: true } }) : [];
  const nomeEmp = new Map(emps.map(e => [e.id, e.nome]));
  const modelo = status.find(s => s.modelo)?.modelo;

  const quando = (s: Status) => (s.lavadoEm ?? s.aberturaSl ?? new Date(0)).getTime();
  const recentes = [...status].sort((a, b) => quando(b) - quando(a)).slice(0, 3);

  let m = `🚗 *${placa}*${modelo ? ` · ${modelo}` : ''} · Localiza\n`;
  for (const s of recentes) {
    m += '\n';
    if (s.numeroOrdem != null) {
      const origem = s.entrada === 'FILA' ? `aceita na fila${s.aceitaPor ? ` por ${s.aceitaPor}` : ''}` : 'lançada manualmente';
      const fase = s.ordemStatus === 'FINALIZADO' ? `finalizada ${ddmm(s.lavadoEm!)}` : `aberta ${ddmm(s.lavadoEm!)} (${(s.ordemStatus ?? '').toLowerCase().replace(/_/g, ' ')})`;
      m += `Ordem #${s.numeroOrdem} · ${nomeEmp.get(s.empresaId ?? '') ?? ''} · ${fase} · ${origem}${comValores && s.valorOrdem != null ? ` · ${r$(s.valorOrdem)}` : ''}\n`;
    }
    m += linhaSituacao(s, comValores) + '\n';
    if (s.resolvido) m += `_Marcado como resolvido na conferência: ${s.resolvido}_\n`;
  }
  if (status.length > recentes.length) m += `\n_(+${status.length - recentes.length} mais antiga(s))_\n`;

  // Pedido da fila que ainda não virou ordem
  const pendente = pedidos.find(p => p.status === 'PENDENTE');
  if (pendente) m += `\n📩 Pedido Nº ${pendente.numero} chegou ${ddmmhh(pendente.createdAt)} e ainda não foi aceito.\n`;
  if (!status.length) {
    const p = pedidos[0];
    m += `\nPedido Nº ${p.numero} (${ddmm(p.createdAt)}): ${p.status.toLowerCase()}${p.aceitaPorNome ? ` por ${p.aceitaPorNome}` : ''}. Ainda sem ordem conferida com o portal.\n`;
  }
  return m.trimEnd() + rodapeLeitura(estado?.ultimaSync);
}

/** Situação no portal para a ficha da placa que vai pra IA (texto simples). */
export async function statusPortalParaContexto(placa: string, empresaId: string): Promise<string> {
  const resp = await respostaPlacaLocaliza(placa, empresaId, true).catch(() => null);
  return resp ? `\n\nSituação no Portal Localiza (última leitura do robô):\n${resp.replace(/[*_]/g, '')}` : '';
}

// ── Disponível para faturar ──────────────────────────────────────────────────

export const PERGUNTA_DISPONIVEL = /\b(dispon[ií]vel|pra\s+faturar|para\s+faturar|a\s+faturar|faturar|fatura|centraliza)\b.*\b(portal|localiza)\b|\b(portal|localiza)\b.*\b(dispon[ií]vel|pra\s+faturar|para\s+faturar|a\s+faturar|faturar|fatura|centraliza)/i;
export const PERGUNTA_PAGAMENTOS = /\b(localiza|portal)\b.*\b(pag(ou|aram|amento|amentos)|receb(eu|emos|ido|er)|depositou)\b|\b(pag(ou|aram|amento|amentos)|receb(emos|ido))\b.*\blocaliza\b/i;

/** SLs fechadas pela Localiza esperando nossa nota (tela "Envio de Notas Centralizadas"), por agência. */
export async function respostaDisponivel(empresaId: string): Promise<string> {
  const usuarioId = await donoDaEmpresa(empresaId);
  const estado = usuarioId ? await prisma.localizaConferencia.findUnique({ where: { usuarioId } }) : null;
  if (!usuarioId || !estado?.ultimaSync) return 'Ainda não tenho leitura do Portal Localiza. Assim que o robô ler o portal eu te respondo isso.';

  const corte = new Date(estado.ultimaSync.getTime() - 60e3); // mesma regra da tela: visto na última leitura
  const [sls, recentes] = await Promise.all([
    prisma.localizaPortalSl.findMany({ where: { usuarioId, centralizacaoId: null, vistoEm: { gte: corte } } }),
    prisma.localizaPlacaStatus.findMany({ where: { usuarioId, situacao: 'RECENTE' }, select: { valorOrdem: true } }),
  ]);
  const porAg = new Map<string, { n: number; v: number }>();
  for (const s of sls) {
    const ag = AGENCIAS[s.agencia] || s.agencia;
    const t = porAg.get(ag) || { n: 0, v: 0 };
    t.n++; t.v += s.valor;
    porAg.set(ag, t);
  }
  const total = sls.reduce((t, s) => t + s.valor, 0);

  let m = `🧾 *Disponível para faturar na Localiza*\n`;
  if (!sls.length) m += `\nNenhum carro fechado esperando nota agora.`;
  else {
    for (const [ag, t] of [...porAg].sort((a, b) => a[0].localeCompare(b[0]))) m += `\n• ${ag}: *${r$(t.v)}* (${t.n} carro${t.n === 1 ? '' : 's'})`;
    m += `\n\nTotal: *${r$(total)}* em ${sls.length} carro${sls.length === 1 ? '' : 's'}`;
  }
  if (recentes.length) {
    const v = recentes.reduce((t, x) => t + (x.valorOrdem ?? 0), 0);
    m += `\n\n🕐 A caminho: ${recentes.length} lavado${recentes.length === 1 ? '' : 's'} recente${recentes.length === 1 ? '' : 's'} (${r$(v)}) que a Localiza ainda vai fechar.`;
  }
  return m + rodapeLeitura(estado.ultimaSync);
}

// ── Pagamentos ───────────────────────────────────────────────────────────────

/** Notas enviadas à Localiza: a receber e pagas nos últimos `diasJanela` dias. */
export async function respostaPagamentos(empresaId: string, diasJanela = 30): Promise<string> {
  const usuarioId = await donoDaEmpresa(empresaId);
  const estado = usuarioId ? await prisma.localizaConferencia.findUnique({ where: { usuarioId }, select: { ultimaSync: true } }) : null;
  if (!usuarioId || !estado?.ultimaSync) return 'Ainda não tenho leitura do Portal Localiza para ver os pagamentos.';

  const desde = new Date(Date.now() - diasJanela * DIA);
  const notas = await prisma.localizaPortalNota.findMany({
    where: { usuarioId, OR: [{ pagoEm: null }, { pagoEm: { gte: desde } }] },
    orderBy: { emissao: 'desc' },
  });
  const ag = (n: { cnpjFaturamento: string | null }) => CNPJ_AGENCIA[n.cnpjFaturamento || ''] || n.cnpjFaturamento || '';
  const abertas = notas.filter(n => !n.pagoEm);
  const pagas = notas.filter(n => n.pagoEm);

  let m = `💰 *Pagamentos da Localiza*\n`;
  if (abertas.length) {
    m += `\n*A receber* (${abertas.length} nota${abertas.length === 1 ? '' : 's'}):\n`;
    m += abertas.map(n => `• NF ${n.nota} · ${ag(n)} · ${r$(n.valor)}${n.vencimento ? ` · vence ${ddmm(n.vencimento)}` : ''}`).join('\n');
    m += `\nTotal a receber: *${r$(abertas.reduce((t, n) => t + n.valor, 0))}*\n`;
  } else m += `\nNenhuma nota esperando pagamento.\n`;

  if (pagas.length) {
    const bruto = pagas.reduce((t, n) => t + n.valor, 0);
    const recebido = pagas.reduce((t, n) => t + (n.recebido ?? n.valor), 0);
    m += `\n*Pagas nos últimos ${diasJanela} dias* (${pagas.length}):\n`;
    m += pagas.slice(0, 10).map(n => `• NF ${n.nota} · ${ag(n)} · ${r$(n.valor)} → ${r$(n.recebido ?? n.valor)} em ${ddmm(n.pagoEm!)}`).join('\n');
    if (pagas.length > 10) m += `\n_(+${pagas.length - 10} nota(s))_`;
    m += `\nNotas: ${r$(bruto)} · Recebido: *${r$(recebido)}*`;
    if (bruto - recebido > 0.01) m += ` (desconto de ${r$(bruto - recebido)})`;
  }
  return m.trimEnd() + rodapeLeitura(estado.ultimaSync);
}
