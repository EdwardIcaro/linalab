/**
 * Notificações proativas do Bot Lina — enviadas automaticamente sem o admin perguntar.
 * Todas as funções são fire-and-forget: erros são logados mas nunca quebram o fluxo principal.
 */

import prisma from '../db';
import { botSend, botGetStatus } from './botServiceClient';
import { getTodayFixedRangeBRT, getTodayRangeBRT, getTodayStrBRT, getWeekRangeBRT } from '../utils/dateUtils';
import { faturamentoBrutoPorLavador } from '../utils/faturamentoLavador';
import { modoDeAviso, configDoAgrupamento, registrarAlteracaoPagina } from './lavadorAvisoService';
import { comissoesEmAberto, montarCorpoComissoes } from './comissaoAbertaService';

// Evita reenvio do resumo se o bot estava offline e o cron de retry disparou (20h/20h30/22h).
// PRECISA ser durável (banco, não memória): um deploy do backend nessa janela reinicia o
// processo e apagaria uma trava em memória — foi o que causou o resumo diário duplicado em
// 16/09/2026 (deploy 21:45, retry 22h). Ver NotificacaoEnviada no schema.
type TipoDedup = 'RESUMO_DIARIO' | 'RESUMO_SEMANAL' | 'COMISSAO_SABADO';
async function jaFoiEnviado(empresaId: string, tipo: TipoDedup, chave: string): Promise<boolean> {
  const existe = await (prisma as any).notificacaoEnviada.findUnique({
    where: { empresaId_tipo_chave: { empresaId, tipo, chave } },
    select: { id: true },
  });
  return !!existe;
}
async function marcarEnviado(empresaId: string, tipo: TipoDedup, chave: string): Promise<void> {
  await (prisma as any).notificacaoEnviada.upsert({
    where: { empresaId_tipo_chave: { empresaId, tipo, chave } },
    create: { empresaId, tipo, chave },
    update: {},
  });
}

// ─── Tipos ───────────────────────────────────────────────────────────────────

type NotifKey =
  | 'novaOrdem'
  | 'ordemFinalizada'
  | 'ordemCancelada'
  | 'resumoDiario'
  | 'resumoSemanal'
  | 'comissaoSabado'
  | 'alertaCaixaAberto'
  | 'ordemParada'
  | 'saidaRegistrada'
  | 'comissaoFechada'
  | 'clienteVip'
  | 'fechamentoCaixa'
  | 'pontoPendente'
  | 'bancoHorasVencendo'
  | 'conferenciaLocaliza';

interface NotifPrefs extends Record<NotifKey, boolean> {
  ordemParadaHoras: number;
}

const DEFAULTS: NotifPrefs = {
  novaOrdem:          true,
  ordemFinalizada:    false,
  ordemCancelada:     false,
  resumoDiario:       true,
  resumoSemanal:      true,
  comissaoSabado:     true,
  alertaCaixaAberto:  true,
  ordemParada:        false,
  ordemParadaHoras:   2,
  saidaRegistrada:    false,
  comissaoFechada:    false,
  clienteVip:         true,
  fechamentoCaixa:    true,
  pontoPendente:      true,
  bancoHorasVencendo: true,
  conferenciaLocaliza: true,
};

// Tolera dados antigos onde notificationPreferences foi salvo como string JSON
// (bug corrigido em updateEmpresa, mas registros já gravados ainda podem estar assim).
function getNotifPrefsObj(empresa: { notificationPreferences: any }): any {
  let np = empresa.notificationPreferences;
  if (typeof np === 'string') {
    try { np = JSON.parse(np); } catch { np = {}; }
  }
  if (!np || typeof np !== 'object') return {};

  // Preferência espalhada em chaves numéricas é resíduo de um `{...string}` antigo:
  // descartamos o lixo e ficamos com as chaves de verdade.
  const limpo: any = {};
  for (const chave of Object.keys(np)) {
    if (!/^\d+$/.test(chave)) limpo[chave] = np[chave];
  }
  return limpo;
}

function prefs(empresa: { notificationPreferences: any }): NotifPrefs {
  const p = getNotifPrefsObj(empresa).whatsapp ?? {};
  return { ...DEFAULTS, ...p };
}

// Config de "Capacidades do Bot" — quais notificações cada permissão de Cargo recebe.
// Default = todas habilitadas (comportamento anterior, sem config).
function permissionNotifEnabled(empresa: { notificationPreferences: any }, permission: string, notifKey: string): boolean {
  const roles = getNotifPrefsObj(empresa).whatsappRoles ?? {};
  const notifs = roles[permission]?.notifs;
  if (!Array.isArray(notifs)) return true;
  if (notifs.includes(notifKey)) return true;
  // Aviso criado depois que o cargo já tinha sido configurado: a lista salva não o conhece,
  // então ausência não é "desligado". Só vale como desligado se a tela já o mostrou
  // (a tela grava em `vistos` todos os avisos exibidos ao salvar).
  if (AVISOS_LIGADOS_POR_PADRAO.has(notifKey)) {
    const vistos = roles[permission]?.vistos;
    return !(Array.isArray(vistos) && vistos.includes(notifKey));
  }
  return false;
}
const AVISOS_LIGADOS_POR_PADRAO = new Set(['comissaoSabado']);

export function getDefaultPrefs(): NotifPrefs { return { ...DEFAULTS }; }

/**
 * Esse cargo recebe esse aviso?
 *
 * Existe porque quem dispara notificação por permissão precisa da resposta antes de
 * montar a mensagem — e a checagem morava dentro de funções que já tinham a empresa
 * carregada. Ausência de configuração significa sim, como no resto do arquivo.
 */
export async function permissaoRecebe(
  empresaId: string,
  permission: string,
  notifKey: string,
): Promise<boolean> {
  const empresa = await prisma.empresa.findUnique({
    where: { id: empresaId },
    select: { notificationPreferences: true },
  });
  if (!empresa) return false;
  return permissionNotifEnabled(empresa, permission, notifKey);
}

// ─── Core: enviar para admins da empresa, respeitando prefs individuais ───────

export async function notifyAdmins(empresaId: string, message: string, notifKey?: string): Promise<void> {
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch {
    return;
  }

  const admins = await (prisma.whatsappAdminPhone as any).findMany({
    where: { empresaId, ativo: true },
    select: { jid: true, telefone: true, notifPrefs: true },
  }) as Array<{ jid: string | null; telefone: string; notifPrefs: any }>;

  for (const admin of admins) {
    if (notifKey) {
      const prefs = (admin.notifPrefs as any) ?? {};
      if (prefs[notifKey] === false) continue;
    }
    const dest = admin.jid ?? `${admin.telefone.replace(/\D/g, '')}@s.whatsapp.net`;
    try {
      await botSend(dest, message, { empresaId, tipo: notifKey || 'AVISO_ADMIN' });
    } catch (e) {
      console.error(`[Notif] Erro ao enviar para ${dest}:`, e);
    }
  }
}

// ─── Notificar funcionários (subaccounts) conforme permissão do Role ─────────

export async function notifyByPermission(empresaId: string, permission: string, message: string): Promise<void> {
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch {
    return;
  }

  const botUsers = await (prisma.whatsappBotUser as any).findMany({
    where: {
      empresaId,
      ativo: true,
      jid: { not: null },
      subaccountId: { not: null },
      subaccount: {
        roleInt: { permissoes: { some: { name: permission } } },
      },
    },
    select: { jid: true },
  }) as Array<{ jid: string | null }>;

  for (const u of botUsers) {
    if (!u.jid) continue;
    try {
      await botSend(u.jid, message, { empresaId, tipo: permission });
    } catch (e) {
      console.error(`[Notif] Erro ao enviar para ${u.jid}:`, e);
    }
  }
}

// ─── Notificar lavadores atribuídos a uma ordem (config em whatsappRoles.lavador.notifs) ──
// Desativada por padrão — diferente de permissionNotifEnabled, aqui a ausência de config = desligado.

export async function notifyLavadorNovaOrdem(empresaId: string, lavadorIds: string[], dados: {
  numeroOrdem: number;
  clienteNome: string;
  placa: string;
  servico: string;
  valor: number;
  observacao?: string | null;
}): Promise<void> {
  if (lavadorIds.length === 0) return;
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch { return; }

  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    });
    if (!empresa) return;

    const modo = modoDeAviso(empresa);
    if (modo === 'DESLIGADO') return;

    // No modo agrupado o bot não conta a ordem: guarda que a página mudou e avisa uma vez
    // só, quando a leva fecha. Ver lavadorAvisoService.
    if (modo === 'AGRUPADO') {
      await registrarAlteracaoPagina(
        empresaId, lavadorIds, configDoAgrupamento(empresa).ordens,
        !!dados.observacao?.trim(),
      );
      return;
    }

    // Lavador.telefone é preenchido quando o lavador envia "conectar CODIGO" ao bot
    const lavadores = await prisma.lavador.findMany({
      where: { id: { in: lavadorIds }, empresaId, telefone: { not: null }, ativo: true },
      select: { telefone: true },
    });
    if (lavadores.length === 0) return;

    // A observação vai na mesma mensagem: duas notificações sobre o mesmo carro, uma atrás
    // da outra, era ruído — e a segunda chegava sem contexto de qual ordem era.
    let msg = `🆕 *Nova ordem atribuída a você — #${dados.numeroOrdem}*\n` +
      `🚗 ${dados.placa} · ${dados.clienteNome}\n` +
      `🧹 ${dados.servico} · *R$ ${dados.valor.toFixed(2)}*`;
    const obs = dados.observacao?.trim();
    if (obs) msg += `\n📋 ${obs}`;

    for (const lav of lavadores) {
      if (lav.telefone) await botSend(lav.telefone, msg, { empresaId, tipo: 'NOVA_ORDEM_LAVADOR' }).catch(() => {});
    }
  } catch (e) {
    console.error('[Notif] notifyLavadorNovaOrdem:', e);
  }
}

// ─── Funcionário do Lina Center: ordem nova atribuída ────────────────────────
// Mesma regra do lavador: desligado por padrão, o dono liga em whatsappRoles.lavador.notifs.
// O LC não tem a página de ordens do lavador, então o modo "agrupado" vira um aviso por ordem.
export async function notifyLcFuncionarioNovaOrdem(empresaId: string, funcionarioId: string, dados: {
  numeroOrdem: number;
  clienteNome: string;
  veiculo: string;
  servico: string;
  valor: number;
  observacao?: string | null;
}): Promise<void> {
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch { return; }

  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    });
    if (!empresa || modoDeAviso(empresa) === 'DESLIGADO') return;

    const func = await prisma.lcFuncionario.findFirst({
      where: { id: funcionarioId, empresaId, ativo: true, wppJid: { not: null } },
      select: { wppJid: true },
    });
    if (!func?.wppJid) return;

    let msg = `🆕 *Nova ordem atribuída a você — #${dados.numeroOrdem}*\n` +
      `🚗 ${dados.veiculo} · ${dados.clienteNome}\n` +
      `🔧 ${dados.servico} · *R$ ${dados.valor.toFixed(2)}*`;
    const obs = dados.observacao?.trim();
    if (obs) msg += `\n📋 ${obs}`;

    await botSend(func.wppJid, msg, { empresaId, tipo: 'NOVA_ORDEM_FUNCIONARIO' }).catch(() => {});
  } catch (e) {
    console.error('[Notif] notifyLcFuncionarioNovaOrdem:', e);
  }
}

// ─── Hooks (chamados pelos controllers) ──────────────────────────────────────

export async function notifyNovaOrdem(empresaId: string, dados: {
  numeroOrdem: number;
  clienteNome: string;
  placa: string;
  servico: string;
  valor: number;
  lavadorNome: string | null;
}): Promise<void> {
  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    });
    if (!empresa || !prefs(empresa).novaOrdem) return;

    let msg = `🆕 *Nova Ordem #${dados.numeroOrdem}*\n` +
      `🚗 ${dados.placa} · ${dados.clienteNome}\n` +
      `🧹 ${dados.servico} · *R$ ${dados.valor.toFixed(2)}*`;
    if (dados.lavadorNome) msg += `\n👤 ${dados.lavadorNome}`;

    await notifyAdmins(empresaId, msg, 'novaOrdem');
  } catch (e) {
    console.error('[Notif] notifyNovaOrdem:', e);
  }
}

export async function notifyOrdemFinalizada(empresaId: string, dados: {
  numeroOrdem: number;
  clienteNome: string;
  placa: string;
  valor: number;
  metodoPagamento: string;
}): Promise<void> {
  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    });
    if (!empresa || !prefs(empresa).ordemFinalizada) return;

    const msg = `✅ *Ordem #${dados.numeroOrdem} finalizada*\n` +
      `🚗 ${dados.placa} · ${dados.clienteNome}\n` +
      `💰 *R$ ${dados.valor.toFixed(2)}* · ${dados.metodoPagamento}`;

    await notifyAdmins(empresaId, msg, 'ordemFinalizada');
  } catch (e) {
    console.error('[Notif] notifyOrdemFinalizada:', e);
  }
}

export async function notifyClienteVip(empresaId: string, dados: {
  clienteNome: string;
  placa: string;
  totalVisitas: number;
  gastoTotal: number;
}): Promise<void> {
  try {
    const empresa = await prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    });
    if (!empresa || !prefs(empresa).clienteVip) return;

    const msg = `🏆 *Cliente VIP chegou!*\n` +
      `👤 ${dados.clienteNome} · 🚗 ${dados.placa}\n` +
      `${dados.totalVisitas}ª visita · Total: *R$ ${dados.gastoTotal.toFixed(2)}*`;

    await notifyAdmins(empresaId, msg, 'clienteVip');
  } catch (e) {
    console.error('[Notif] notifyClienteVip:', e);
  }
}

export async function notifyOrdemCancelada(empresaId: string, dados: {
  numeroOrdem: number;
  clienteNome: string;
  placa: string;
  valor: number;
}): Promise<void> {
  try {
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { notificationPreferences: true } });
    if (!empresa || !prefs(empresa).ordemCancelada) return;

    const msg = `❌ *Ordem #${dados.numeroOrdem} cancelada*\n` +
      `🚗 ${dados.placa} · ${dados.clienteNome}\n` +
      `💰 R$ ${dados.valor.toFixed(2)}`;

    await notifyAdmins(empresaId, msg, 'ordemCancelada');
  } catch (e) {
    console.error('[Notif] notifyOrdemCancelada:', e);
  }
}

export async function notifySaidaRegistrada(empresaId: string, dados: {
  descricao: string;
  valor: number;
  formaPagamento: string;
  lancadoPor?: string;
}): Promise<void> {
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch { return; }

  try {
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { nome: true, notificationPreferences: true } });
    if (!empresa || !prefs(empresa).saidaRegistrada) return;

    // Vales/adiantamentos vêm com a descrição prefixada por "[Adiantamento]".
    const isVale = /^\[Adiantamento\]/i.test(dados.descricao);
    const titulo = isVale ? `🧾 *Vale registrado*` : `💸 *Saída registrada*`;

    let corpo = `\n📝 ${dados.descricao}\n` +
      `💰 *R$ ${dados.valor.toFixed(2)}* · ${dados.formaPagamento}`;
    if (dados.lancadoPor) corpo += `\n👤 ${dados.lancadoPor}`;

    // sendAdminBlocks adiciona o nome da empresa no cabeçalho automaticamente
    // quando o admin gerencia mais de uma empresa (headerMulti).
    await sendAdminBlocks([{
      empresaId,
      empresaNome:  empresa.nome,
      notifKey:     'saidaRegistrada',
      corpo,
      headerSingle: titulo,
      headerMulti:  (nome) => `🏢 *${nome}*\n${titulo}`,
    }]);
  } catch (e) {
    console.error('[Notif] notifySaidaRegistrada:', e);
  }
}

export async function notifyComissaoFechada(empresaId: string, dados: {
  lavadorNome: string;
  valorPago: number;
  ordensCount: number;
}): Promise<void> {
  try {
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { notificationPreferences: true } });
    if (!empresa || !prefs(empresa).comissaoFechada) return;

    const msg = `✅ *Comissão paga — ${dados.lavadorNome}*\n` +
      `📋 ${dados.ordensCount} ordem(ns)\n` +
      `💰 *R$ ${dados.valorPago.toFixed(2)}*`;

    await notifyAdmins(empresaId, msg, 'comissaoFechada');
  } catch (e) {
    console.error('[Notif] notifyComissaoFechada:', e);
  }
}

export async function notifyFechamentoCaixa(empresaId: string, observacao?: string): Promise<void> {
  try {
    const bot = await botGetStatus();
    if (bot.status !== 'connected') return;
  } catch { return; }

  try {
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { nome: true, notificationPreferences: true } });
    if (!empresa || !prefs(empresa).fechamentoCaixa) return;

    // A observação (divergências relatadas no fechamento) segue junto na notificação.
    const obsLimpa = observacao?.trim();
    const blocoObs = obsLimpa ? `\n\n📝 *Observação:* ${obsLimpa}` : '';

    // Comando simples "fechamento do caixa" (já tratado pelo bot) — sem código/ID.
    const corpo = `${blocoObs}\n\n🔍 Digite *fechamento do caixa* para ver os detalhes\n` +
      `(valores digitados, computados e observações)`;

    // sendAdminBlocks adiciona o nome da empresa no cabeçalho automaticamente
    // quando o admin gerencia mais de uma empresa (headerMulti).
    await sendAdminBlocks([{
      empresaId,
      empresaNome:  empresa.nome,
      notifKey:     'fechamentoCaixa',
      corpo,
      headerSingle: `💼 *Fechamento de Caixa Disponível*`,
      headerMulti:  (nome) => `🏢 *${nome}*\n💼 *Fechamento de Caixa Disponível*`,
    }]);
  } catch (e) {
    console.error('[Notif] notifyFechamentoCaixa:', e);
  }
}

// ─── Envio agrupado para admins de múltiplas empresas ─────────────────────────
// Um mesmo número de WhatsApp pode ser admin em mais de uma empresa
// (uma linha em whatsapp_admin_phones por empresa, mesmo telefone/jid).
// Quando isso acontece, cada mensagem recebe o nome da empresa no cabeçalho
// e, se houver, um índice estável (`detalhes N`) baseado na lista completa
// e ordenada (por nome) de empresas que esse admin gerencia.

interface AdminBloco {
  empresaId: string;
  empresaNome: string;
  notifKey: string;
  corpo: string;
  headerSingle: string;
  headerMulti: (empresaNome: string) => string;
  footerSingle?: string;
  footerMulti?: (indice: number) => string;
}

async function sendAdminBlocks(blocos: AdminBloco[]): Promise<void> {
  if (blocos.length === 0) return;

  const empresaIds = blocos.map(b => b.empresaId);
  const admins = await (prisma.whatsappAdminPhone as any).findMany({
    where: { empresaId: { in: empresaIds }, ativo: true },
    select: { telefone: true, jid: true, empresaId: true, notifPrefs: true },
  }) as Array<{ telefone: string; jid: string | null; empresaId: string; notifPrefs: any }>;

  const telefones = [...new Set(admins.map(a => a.telefone))];

  // Lista completa (todas as empresas ativas, não só as com bloco hoje) de cada telefone,
  // ordenada por nome — define a numeração estável usada em "detalhes N".
  const todasEmpresasDoAdmin = await (prisma.whatsappAdminPhone as any).findMany({
    where: { telefone: { in: telefones }, ativo: true },
    select: { telefone: true, empresaId: true },
  }) as Array<{ telefone: string; empresaId: string }>;

  const empresaIdsTodas = [...new Set(todasEmpresasDoAdmin.map(a => a.empresaId))];
  const empresasInfo = await prisma.empresa.findMany({
    where: { id: { in: empresaIdsTodas } },
    select: { id: true, nome: true },
  });
  const nomeById = new Map(empresasInfo.map(e => [e.id, e.nome]));

  const ordemPorTelefone = new Map<string, string[]>(); // telefone → empresaIds ordenados por nome
  for (const telefone of telefones) {
    const ids = todasEmpresasDoAdmin.filter(a => a.telefone === telefone).map(a => a.empresaId);
    ids.sort((a, b) => (nomeById.get(a) ?? '').localeCompare(nomeById.get(b) ?? ''));
    ordemPorTelefone.set(telefone, ids);
  }

  const porTelefone = new Map<string, typeof admins>();
  for (const a of admins) {
    if (!porTelefone.has(a.telefone)) porTelefone.set(a.telefone, []);
    porTelefone.get(a.telefone)!.push(a);
  }

  for (const [telefone, rows] of porTelefone) {
    const ordemEmpresas = ordemPorTelefone.get(telefone) ?? [];
    const minhas = rows
      .map(a => {
        const bloco = blocos.find(b => b.empresaId === a.empresaId);
        if (!bloco) return null;
        const prefsAdmin = (a.notifPrefs as any) ?? {};
        if (prefsAdmin[bloco.notifKey] === false) return null;
        return { ...bloco, jid: a.jid, telefone: a.telefone };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);

    const multi = ordemEmpresas.length > 1;

    for (const b of minhas) {
      const dest = b.jid ?? `${b.telefone.replace(/\D/g, '')}@s.whatsapp.net`;
      const indice = ordemEmpresas.indexOf(b.empresaId) + 1;
      const header = multi ? b.headerMulti(b.empresaNome) : b.headerSingle;
      const footer = multi ? (b.footerMulti?.(indice) ?? '') : (b.footerSingle ?? '');
      try {
        await botSend(dest, `${header}${b.corpo}${footer}`, { empresaId: b.empresaId, tipo: b.notifKey });
      } catch (e) {
        console.error(`[Notif] Erro ao enviar para ${dest}:`, e);
      }
    }
  }
}

// ─── Cron Jobs ────────────────────────────────────────────────────────────────

export async function cronResumoDiario(): Promise<void> {
  try { const s = await botGetStatus(); if (s.status !== 'connected') return; } catch { return; }

  const empresas = await prisma.empresa.findMany({
    where: { ativo: true },
    select: { id: true, nome: true, notificationPreferences: true },
  });

  const adminBlocos: AdminBloco[] = [];

  for (const empresa of empresas) {
    if (!prefs(empresa).resumoDiario) continue;
    if (await jaFoiEnviado(empresa.id, 'RESUMO_DIARIO', getTodayStrBRT())) continue;
    try {
      const { start: hoje, end: fimHoje } = getTodayFixedRangeBRT();

      const [finalizadas, caixa] = await Promise.all([
        prisma.ordemServico.findMany({
          where: { empresaId: empresa.id, status: 'FINALIZADO', dataFim: { gte: hoje, lte: fimHoje } },
          include: {
            lavador: { select: { nome: true } },
            ordemLavadores: { include: { lavador: { select: { nome: true } } } },
            pagamentos: { select: { metodo: true, valor: true } },
          },
        }),
        prisma.caixaRegistro.findMany({
          where: { empresaId: empresa.id, data: { gte: hoje, lte: fimHoje } },
        }),
      ]);
      // Cortesia não conta como faturamento (valor cedido, não recebido)
      const fat = finalizadas.reduce((s, o: any) => {
        const cortesia = (o.pagamentos || [])
          .filter((p: any) => p.metodo === 'CORTESIA')
          .reduce((sp: number, p: any) => sp + p.valor, 0);
        return s + (o.valorTotal - cortesia);
      }, 0);
      // Saídas de caixa do dia, separadas: pagamento de comissão (acumulada, de vários dias) e
      // vale/adiantamento não são despesa do dia — a comissão do dia entra abaixo, pelas ordens.
      const saidasCaixa = caixa.filter(c => c.tipo === 'SAIDA');
      const ehPagtoComissao = (c: any) => String(c.descricao ?? '').startsWith('Pagamento de comissão');
      const ehVale = (c: any) => String(c.descricao ?? '').includes('[Adiantamento]');
      const despesas = saidasCaixa.filter(c => !ehPagtoComissao(c) && !ehVale(c)).reduce((s, c) => s + c.valor, 0);
      const pagoEquipe = saidasCaixa.filter(c => ehPagtoComissao(c) || ehVale(c)).reduce((s, c) => s + c.valor, 0);

      // Comissão gerada hoje por lavador (OrdemServicoLavador.ganho já tem divisão multi-lavador;
      // ordem legada sem pivot usa ordem.comissao do lavador principal)
      const comPorLav: Record<string, { nome: string; ordens: number; com: number }> = {};
      const somar = (id: string, nome: string, ganho: number) => {
        if (!comPorLav[id]) comPorLav[id] = { nome: (nome ?? '').trim(), ordens: 0, com: 0 };
        comPorLav[id].ordens++;
        comPorLav[id].com += ganho;
      };
      for (const o of finalizadas as any[]) {
        if (o.ordemLavadores.length > 0) {
          for (const ol of o.ordemLavadores) somar(ol.lavadorId, ol.lavador.nome, ol.ganho ?? 0);
        } else if (o.lavadorId && o.lavador) {
          somar(o.lavadorId, o.lavador.nome, o.comissao ?? 0);
        }
      }
      const comissoesDia = Object.values(comPorLav).reduce((s, l) => s + l.com, 0);
      const topLavs = Object.values(comPorLav).sort((a, b) => b.com - a.com).slice(0, 3);

      const dataStr = hoje.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      const reais = (n: number) => 'R$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      let corpo = `🚗 *${finalizadas.length}* finalizada(s)`;
      corpo += `\n💰 Faturamento: *${reais(fat)}*`;
      corpo += `\n👷 Comissões do dia: *${reais(comissoesDia)}*`;
      corpo += `\n💸 Despesas: *${reais(despesas)}*`;
      corpo += `\n💵 Líquido: *${reais(fat - comissoesDia - despesas)}*`;
      if (pagoEquipe > 0) corpo += `\n_Pago à equipe hoje (comissões/vales): ${reais(pagoEquipe)}_`;

      if (topLavs.length > 0) {
        corpo += `\n━━━━━━━━━━━━━━━\n👷 Lavadores:\n`;
        for (const l of topLavs) {
          corpo += `• *${l.nome}*: ${l.ordens} ord. · *${reais(l.com)}*\n`;
        }
      }
      corpo = corpo.trim();

      adminBlocos.push({
        empresaId:    empresa.id,
        empresaNome:  empresa.nome,
        notifKey:     'resumoDiario',
        corpo,
        headerSingle: `📊 *Resumo do dia — ${dataStr}*\n━━━━━━━━━━━━━━━\n`,
        headerMulti:  (nome) => `📊 *Resumo do dia — ${nome} — ${dataStr}*\n━━━━━━━━━━━━━━━\n`,
        // O comando fica sozinho na última linha: no rodapé antigo a quebra de linha deixava
        // o número isolado e o admin respondia só "1" (que virava escolha de empresa).
        footerSingle: `\n\n💡 Para ver os detalhes, envie:\n*detalhes*`,
        footerMulti:  (n) => `\n\n💡 Para ver os detalhes, envie:\n*detalhes ${n}*`,
      });

      if (permissionNotifEnabled(empresa, 'ver_financeiro', 'resumoDiario')) {
        const msgFuncionario = `📊 *Resumo do dia — ${dataStr}*\n━━━━━━━━━━━━━━━\n${corpo}\n\n💡 Para ver os detalhes, envie:\n*detalhes*`;
        await notifyByPermission(empresa.id, 'ver_financeiro', msgFuncionario);
      }
      await marcarEnviado(empresa.id, 'RESUMO_DIARIO', getTodayStrBRT());
    } catch (e) {
      console.error(`[Notif Resumo] empresa ${empresa.id}:`, e);
    }
  }

  await sendAdminBlocks(adminBlocos);
}

export async function cronResumoSemanal(): Promise<void> {
  try { const s = await botGetStatus(); if (s.status !== 'connected') return; } catch { return; }

  const empresas = await prisma.empresa.findMany({
    where: { ativo: true },
    select: { id: true, nome: true, notificationPreferences: true },
  });

  const adminBlocos: AdminBloco[] = [];

  for (const empresa of empresas) {
    if (!prefs(empresa).resumoSemanal) continue;
    if (await jaFoiEnviado(empresa.id, 'RESUMO_SEMANAL', getTodayStrBRT())) continue;
    try {
      const { start, end } = getWeekRangeBRT();

      const [finalizadas, caixa] = await Promise.all([
        prisma.ordemServico.findMany({
          where: { empresaId: empresa.id, status: 'FINALIZADO', dataFim: { gte: start, lte: end } },
          include: {
            veiculo: { select: { tipoVeiculo: true } },
            ordemLavadores: { include: { lavador: { select: { nome: true } } } },
            lavador: { select: { nome: true } },
            pagamentos: { select: { metodo: true, valor: true } },
          },
        }),
        prisma.caixaRegistro.findMany({
          where: { empresaId: empresa.id, data: { gte: start, lte: end } },
        }),
      ]);

      // Cortesia não conta como faturamento (valor cedido, não recebido)
      const fat = finalizadas.reduce((s, o: any) => {
        const cortesia = (o.pagamentos || [])
          .filter((p: any) => p.metodo === 'CORTESIA')
          .reduce((sp: number, p: any) => sp + p.valor, 0);
        return s + (o.valorTotal - cortesia);
      }, 0);
      const saidas = caixa.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);

      const carros = finalizadas.filter((o: any) => o.tipoOrdem === 'VEICULO' && o.veiculo?.tipoVeiculo === 'CARRO').length;
      const motos  = finalizadas.filter((o: any) => o.tipoOrdem === 'VEICULO' && o.veiculo?.tipoVeiculo === 'MOTO').length;

      // Bruto dividido por cabeça (faturamentoBrutoPorLavador) + comissão real (ganho) por ordem
      const brutoPorLav = faturamentoBrutoPorLavador(finalizadas as any);
      const nomePorLav: Record<string, string> = {};
      const ganhoPorLav: Record<string, number> = {};
      for (const o of finalizadas as any[]) {
        if (o.ordemLavadores.length > 0) {
          for (const ol of o.ordemLavadores) {
            nomePorLav[ol.lavadorId] = ol.lavador.nome;
            ganhoPorLav[ol.lavadorId] = (ganhoPorLav[ol.lavadorId] ?? 0) + ol.ganho;
          }
        } else if (o.lavadorId) {
          nomePorLav[o.lavadorId] = o.lavador?.nome ?? nomePorLav[o.lavadorId] ?? '—';
        }
      }

      const dataInicioStr = start.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      const dataFimStr = end.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

      let corpo = `🚗 Carros: *${carros}* · 🏍️ Motos: *${motos}*`;
      corpo += `\n💰 Faturamento bruto: *R$ ${fat.toFixed(2)}*`;
      corpo += `\n💸 Saídas: *R$ ${saidas.toFixed(2)}*`;

      const lavIds = [...brutoPorLav.keys()].sort((a, b) => (brutoPorLav.get(b)?.bruto ?? 0) - (brutoPorLav.get(a)?.bruto ?? 0));
      if (lavIds.length > 0) {
        corpo += `\n━━━━━━━━━━━━━━━\n👷 Por lavador:\n`;
        for (const id of lavIds) {
          const bruto = brutoPorLav.get(id)?.bruto ?? 0;
          const ganho = ganhoPorLav[id] ?? 0;
          const pct = bruto > 0 ? Math.round((ganho / bruto) * 100) : 0;
          corpo += `${nomePorLav[id] ?? '—'}: ${Math.round(bruto)} Bruto _(%${pct} ${Math.round(ganho)} reais)_\n`;
        }
      }
      corpo = corpo.trim();

      adminBlocos.push({
        empresaId:    empresa.id,
        empresaNome:  empresa.nome,
        notifKey:     'resumoSemanal',
        corpo,
        headerSingle: `📅 *Resumo da semana — ${dataInicioStr} a ${dataFimStr}*\n━━━━━━━━━━━━━━━\n`,
        headerMulti:  (nome) => `📅 *Resumo da semana — ${nome} — ${dataInicioStr} a ${dataFimStr}*\n━━━━━━━━━━━━━━━\n`,
      });

      if (permissionNotifEnabled(empresa, 'ver_financeiro', 'resumoSemanal')) {
        const msgFuncionario = `📅 *Resumo da semana — ${dataInicioStr} a ${dataFimStr}*\n━━━━━━━━━━━━━━━\n${corpo}`;
        await notifyByPermission(empresa.id, 'ver_financeiro', msgFuncionario);
      }
      await marcarEnviado(empresa.id, 'RESUMO_SEMANAL', getTodayStrBRT());
    } catch (e) {
      console.error(`[Notif Resumo Semanal] empresa ${empresa.id}:`, e);
    }
  }

  await sendAdminBlocks(adminBlocos);
}

// ─── Comissões em aberto: sábado 13h e 18h ──────────────────────────────────
// Para dono (WhatsApp admin), Financeiro (ver_financeiro) e gerentes (gerenciar_funcionarios).
// Cada horário tem sua trava no banco (chave "AAAA-MM-DD-13h" / "-18h"): o retry de 30 min
// cobre bot offline sem duplicar, e um deploy no meio não reenvia.
const PERMISSOES_COMISSAO = ['ver_financeiro', 'gerenciar_funcionarios'];

export async function cronComissoesSabado(horario: '13h' | '18h'): Promise<void> {
  try { const s = await botGetStatus(); if (s.status !== 'connected') return; } catch { return; }

  const empresas = await prisma.empresa.findMany({
    where: { ativo: true },
    select: { id: true, nome: true, notificationPreferences: true },
  });

  const chave = `${getTodayStrBRT()}-${horario}`;
  const titulo = horario === '13h' ? 'Comissões em aberto' : 'Comissões em aberto (lembrete da tarde)';
  const adminBlocos: AdminBloco[] = [];

  for (const empresa of empresas) {
    if (!prefs(empresa).comissaoSabado) continue;
    if (await jaFoiEnviado(empresa.id, 'COMISSAO_SABADO', chave)) continue;
    try {
      const corpo = montarCorpoComissoes(await comissoesEmAberto(empresa.id));
      if (!corpo) { await marcarEnviado(empresa.id, 'COMISSAO_SABADO', chave); continue; }

      adminBlocos.push({
        empresaId:    empresa.id,
        empresaNome:  empresa.nome,
        notifKey:     'comissaoSabado',
        corpo,
        headerSingle: `💸 *${titulo}*\n━━━━━━━━━━━━━━━\n`,
        headerMulti:  (nome) => `💸 *${titulo} — ${nome}*\n━━━━━━━━━━━━━━━\n`,
      });

      // Financeiro + gerentes: uma mensagem por pessoa, mesmo que o cargo tenha as duas permissões
      const perms = PERMISSOES_COMISSAO.filter(p => permissionNotifEnabled(empresa, p, 'comissaoSabado'));
      if (perms.length > 0) {
        const botUsers = await (prisma.whatsappBotUser as any).findMany({
          where: {
            empresaId: empresa.id, ativo: true, jid: { not: null }, subaccountId: { not: null },
            subaccount: { roleInt: { permissoes: { some: { name: { in: perms } } } } },
          },
          select: { jid: true },
        }) as Array<{ jid: string | null }>;
        const msg = `💸 *${titulo} — ${empresa.nome}*\n━━━━━━━━━━━━━━━\n${corpo}`;
        for (const jid of new Set(botUsers.map(u => u.jid).filter(Boolean) as string[])) {
          try { await botSend(jid, msg, { empresaId: empresa.id, tipo: 'comissaoSabado' }); }
          catch (e) { console.error(`[Notif Comissão Sábado] envio ${jid}:`, e); }
        }
      }
      await marcarEnviado(empresa.id, 'COMISSAO_SABADO', chave);
    } catch (e) {
      console.error(`[Notif Comissão Sábado] empresa ${empresa.id}:`, e);
    }
  }

  await sendAdminBlocks(adminBlocos);
}

export async function cronAlertaCaixaAberto(): Promise<void> {
  try { const s = await botGetStatus(); if (s.status !== 'connected') return; } catch { return; }

  const empresas = await prisma.empresa.findMany({
    where: { ativo: true },
    select: { id: true, nome: true, notificationPreferences: true },
  });

  const adminBlocos: AdminBloco[] = [];

  for (const empresa of empresas) {
    if (!prefs(empresa).alertaCaixaAberto) continue;
    try {
      const { start: hoje, end: fimHoje } = getTodayRangeBRT();

      const [abertura, fechamento] = await Promise.all([
        prisma.aberturaCaixa.findFirst({ where: { empresaId: empresa.id, data: { gte: hoje, lte: fimHoje } } }),
        prisma.fechamentoCaixa.findFirst({ where: { empresaId: empresa.id, data: { gte: hoje, lte: fimHoje } } }),
      ]);

      if (abertura && !fechamento) {
        const corpo = `🕙 O caixa ainda está aberto. Lembre-se de fechar pelo painel.`;
        adminBlocos.push({
          empresaId:    empresa.id,
          empresaNome:  empresa.nome,
          notifKey:     'alertaCaixaAberto',
          corpo,
          headerSingle: ``,
          headerMulti:  (nome) => `🏢 *${nome}*\n`,
          footerSingle: ``,
        });
        if (permissionNotifEnabled(empresa, 'ver_financeiro', 'alertaCaixaAberto')) {
          await notifyByPermission(empresa.id, 'ver_financeiro', corpo);
        }
      }
    } catch (e) {
      console.error(`[Notif Caixa] empresa ${empresa.id}:`, e);
    }
  }

  await sendAdminBlocks(adminBlocos);
}

export async function cronOrdensParadas(): Promise<void> {
  try { const s = await botGetStatus(); if (s.status !== 'connected') return; } catch { return; }

  const empresas = await prisma.empresa.findMany({
    where: { ativo: true },
    select: { id: true, nome: true, notificationPreferences: true },
  });

  const adminBlocos: AdminBloco[] = [];

  for (const empresa of empresas) {
    const p = prefs(empresa);
    if (!p.ordemParada) continue;
    try {
      const horas = p.ordemParadaHoras ?? 2;
      const limiteAtras = new Date(Date.now() - horas * 60 * 60 * 1000);

      const paradas = await prisma.ordemServico.findMany({
        where: { empresaId: empresa.id, status: 'EM_ANDAMENTO', updatedAt: { lt: limiteAtras } },
        include: { veiculo: { select: { modelo: true, placa: true } } },
        take: 5,
      });

      if (paradas.length === 0) continue;

      let corpo = `⚠️ *${paradas.length} ordem(ns) parada(s) há ${horas}h+:*\n`;
      for (const o of paradas) {
        const horasParada = Math.floor((Date.now() - o.updatedAt.getTime()) / 3600000);
        corpo += `• #${o.numeroOrdem} ${o.veiculo?.modelo ?? o.itemAvulso ?? 'Veículo'} ${o.veiculo?.placa ?? ''} (${horasParada}h)\n`;
      }
      corpo = corpo.trim();

      adminBlocos.push({
        empresaId:    empresa.id,
        empresaNome:  empresa.nome,
        notifKey:     'ordemParada',
        corpo,
        headerSingle: ``,
        headerMulti:  (nome) => `🏢 *${nome}*\n`,
        footerSingle: ``,
      });

      if (permissionNotifEnabled(empresa, 'gerenciar_ordens', 'ordemParada')) {
        await notifyByPermission(empresa.id, 'gerenciar_ordens', corpo);
      }
    } catch (e) {
      console.error(`[Notif Paradas] empresa ${empresa.id}:`, e);
    }
  }

  await sendAdminBlocks(adminBlocos);
}
