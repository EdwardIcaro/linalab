/*
 * Parser de comandos WhatsApp e construtor de contexto
 * Identifica comandos específicos e passa para Groq quando não encontra match
 */

import { randomBytes } from 'crypto';
import prisma from '../db';
import { Prisma } from '@prisma/client';
import { registrarPontoPoller } from './dpPontoPoller';
import { chatCompletion, chatCompletionComFerramentas, transcribeAudio } from './groqService';
import { historicoRecente, EstadoPersistente } from './conversaMemoria';
import { tratarComandoMemoria, memoriasParaPrompt, FERRAMENTA_LEMBRAR, executarLembrar } from './memoriaLonga';
import { FERRAMENTAS, executarFerramenta, FERRAMENTAS_LAVADOR, executarFerramentaLavador, extrairPlaca, podeConsultarPlaca, consultarPlacaImpl } from './linaTools';
import { somentePlaca, respostaPlacaLocaliza, respostaDisponivel, respostaPagamentos, PERGUNTA_DISPONIVEL, PERGUNTA_PAGAMENTOS } from './localizaConsulta';
import type { ChatCompletionTool } from 'groq-sdk/resources/chat/completions';
import { registrarEvento, formatarErro } from './ownerNotificationService';
import { identifyWhatsAppUser, hasPermission, getDeniedAccessMessage, getPermissionDeniedMessage, DEFAULT_LAVADOR_FEATURES, type WhatsAppUser } from './whatsappAuthService';
import { lidConhecido } from '../utils/waJid';
import { INCLUDE_COMISSAO, ganhoNaOrdem, comissaoEmAbertoDoLavador, comissoesEmAbertoDaEmpresa, type LavadorComissao } from './comissaoRegras';
import { getContext, setContext, clearContext, detectEmpresaNoTexto } from './adminContextStore';
import { handleOwnerModeMessage } from './ownerModeService';
import { ehComandoTv, podeControlarTv, handleComandoTv } from './fireTvService';
import { gerarPixParaOrdem } from './pixService';
import { sendImageBuffer } from './baileyService';
import { getWorkdayRangeBRT, getDateRangeBRT, getFixedDayRangeBRT, getTodayFixedRangeBRT, getTodayStrBRT, getMonthRangeBRT, getTodayRangeBRT } from '../utils/dateUtils';
import { fmtValor } from '../utils/formatoNumero';
import {
  pendingReports,
  hasPendingAdminReportView,
  hasPendingReportsList,
  handleReportarCommand,
  handleReportarCommandFuncionario,
  handleReportStep,
  handleIncomingImageForReport,
  handleAdminReportResponse,
  handleReportsCommand,
  handleReportsListSelection,
} from './reportService';

const PORTAL_URL = (process.env.PORTAL_URL ?? '').replace(/\/$/, '');

/**
 * Soma valorTotal das ordens excluindo a parcela paga como CORTESIA (não conta
 * como faturamento — valor cedido, não recebido). Exige `pagamentos` no include.
 */
/** Saída de caixa que é dinheiro pago à equipe (comissão fechada / vale), não despesa. */
function ehPagamentoEquipe(d: string): boolean {
  return /^pagamento de comiss|^comiss|^adiantamento|\[adiantamento\]/i.test(d.trim());
}

function faturamentoSemCortesia(ordens: { valorTotal: number; pagamentos?: { metodo: string; valor: number }[] }[]): number {
  return ordens.reduce((s, o) => {
    const cortesia = (o.pagamentos ?? []).filter(p => p.metodo === 'CORTESIA').reduce((sp, p) => sp + p.valor, 0);
    return s + (o.valorTotal - cortesia);
  }, 0);
}

/**
 * Divide o bruto (líquido de cortesia) de cada ordem entre os lavadores atribuídos.
 * - Se houver linhas em ordemLavadores, divide por cabeça.
 * - Senão, se lavadorId estiver setado (ordem legado sem linha pivot), bruto inteiro pra ele.
 * Retorna Map<lavadorId, { nome, bruto, ordens }>.
 */
function faturamentoBrutoPorLavador(ordens: {
  valorTotal: number;
  lavadorId: string | null;
  lavador?: { nome: string } | null;
  ordemLavadores: { lavadorId: string; lavador: { nome: string } }[];
  pagamentos?: { metodo: string; valor: number }[];
}[]): Map<string, { nome: string; bruto: number; ordens: number }> {
  const map = new Map<string, { nome: string; bruto: number; ordens: number }>();
  const add = (id: string, nome: string, brutoParcela: number) => {
    const cur = map.get(id) ?? { nome, bruto: 0, ordens: 0 };
    cur.bruto += brutoParcela;
    cur.ordens += 1;
    map.set(id, cur);
  };

  for (const o of ordens) {
    const cortesia = (o.pagamentos ?? []).filter(p => p.metodo === 'CORTESIA').reduce((sp, p) => sp + p.valor, 0);
    const net = o.valorTotal - cortesia;
    if (o.ordemLavadores.length > 0) {
      const parcela = net / o.ordemLavadores.length;
      for (const ol of o.ordemLavadores) add(ol.lavadorId, ol.lavador.nome, parcela);
    } else if (o.lavadorId) {
      add(o.lavadorId, o.lavador?.nome ?? '—', net);
    }
  }

  return map;
}

/** Chamado pelo baileyService quando recebe uma imagem. */
export async function handleIncomingImage(from: string, buffer: Buffer): Promise<string | null> {
  return handleIncomingImageForReport(from, buffer);
}

/** Chamado pelo baileyService quando recebe um áudio — transcreve e processa como texto. */
export async function handleIncomingAudio(from: string, senderName: string, buffer: Buffer): Promise<string> {
  let transcript: string;
  try {
    transcript = await transcribeAudio(buffer);
  } catch (err) {
    console.error('[WhatsApp] Erro ao transcrever áudio:', err);
    return '❌ Não consegui entender o áudio. Pode tentar de novo ou mandar por texto?';
  }

  if (!transcript) {
    return '❌ Não consegui entender o áudio. Pode tentar de novo ou mandar por texto?';
  }

  const resposta = await handleIncomingMessage(from, senderName, transcript);
  return `🎙️ _Entendi: "${transcript}"_\n\n${resposta}`;
}

// ==========================================
// ESTADO DE COLETA CONVERSACIONAL DE SAÍDAS
// ==========================================
type SaidaStep = 'valor' | 'descricao' | 'formaPagamento' | 'lavador' | 'fornecedor' | 'confirming';

interface PendingSaida {
  valor: number;                   // 0 = ainda não informado
  descricao: string | null;
  formaPagamento: string | null;
  categoria: string;
  categoriaGasto: string; // Produtos | Contas | Manutenção | Vale/Adiantamento | Outros — análise financeira
  fornecedorNome: string | null | undefined; // undefined = não perguntado; null = pulou; string = fornecido
  lavadorId: string | null | undefined;      // undefined = não perguntado; null = pulou
  lavadorNome: string | null | undefined;
  lavadoresList: Array<{ id: string; nome: string }>;
  step: SaidaStep;
  empresaId: string;
  userName: string;
  expiresAt: number;
}
const pendingSaidas = new Map<string, PendingSaida>(); // chave = JID (empresa vem do contexto)

// Comando pendente aguardando seleção de empresa (JID → mensagem original)
const MENU_TTL = 10 * 60_000;
const pendingCommands = new EstadoPersistente<string>('empresaPendente', MENU_TTL);

// Admin navegando menu de notificações individuais (JID → empresaId)
const pendingNotifMenu = new EstadoPersistente<string>('notifMenu', MENU_TTL);

// Admin com menu de "resumo das saídas" aberto, aguardando o número do período (JID → empresaId)
const pendingResumoSaidas = new EstadoPersistente<string>('resumoSaidas', MENU_TTL);

// Lavador com menu numerado aberto (JID → { lavadorId, empresaId })
// Vale 10 min e aceita várias escolhas seguidas (antes sumia na primeira resposta)
const pendingLavadorMenu = new EstadoPersistente<{ lavadorId: string; empresaId: string; actions: string[] }>('lavadorMenu', MENU_TTL);

// Funcionário (subaccount): mapeia comando → permissão necessária do Role
const COMMAND_PERMISSION_MAP: Record<string, string> = {
  'resumo':          'ver_financeiro',
  'resumo do dia':   'ver_financeiro',
  'resumo diario':   'ver_financeiro',
  'resumo diário':   'ver_financeiro',
  'caixa':           'ver_financeiro',
  'status caixa':    'ver_financeiro',
  'faturamento':     'ver_financeiro',
  'ordens':          'gerenciar_ordens',
  'ordens paradas':  'gerenciar_ordens',
  'ordens em andamento': 'gerenciar_ordens',
  'clientes':        'gerenciar_clientes',
  'clientes hoje':   'gerenciar_clientes',
  'funcionarios':    'gerenciar_funcionarios',
  'funcionários':    'gerenciar_funcionarios',
  'equipe':          'gerenciar_funcionarios',
  'lavadores':       'gerenciar_funcionarios',
};

// Limpa sessões expiradas a cada 5 minutos
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of pendingSaidas.entries()) {
    if (val.expiresAt < now) pendingSaidas.delete(key);
  }
}, 5 * 60 * 1000);

// ==========================================
// MENU DE NOTIFICAÇÕES INDIVIDUAIS
// ==========================================
const NOTIF_MENU_ITEMS = [
  { key: 'novaOrdem',         label: '🆕 Nova ordem criada' },
  { key: 'ordemFinalizada',   label: '✅ Ordem finalizada' },
  { key: 'ordemCancelada',    label: '❌ Ordem cancelada' },
  { key: 'ordemParada',       label: '⚠️ Ordens paradas' },
  { key: 'resumoDiario',      label: '📊 Resumo diário (20h)' },
  { key: 'resumoSemanal',     label: '📅 Resumo semanal (sáb 19h)' },
  { key: 'alertaCaixaAberto', label: '🕙 Alerta caixa aberto' },
  { key: 'saidaRegistrada',   label: '💸 Saída registrada' },
  { key: 'comissaoFechada',   label: '💰 Comissão fechada' },
  { key: 'clienteVip',        label: '🏆 Cliente VIP chegou' },
  { key: 'reportAvaria',      label: '📸 Report de avaria' },
  { key: 'conferenciaLocaliza', label: '🔎 Conferência Localiza' },
];

// Defaults do sistema (espelha o backend whatsappNotificationService.ts)
const NOTIF_SISTEMA_DEFAULTS: Record<string, boolean> = {
  novaOrdem:          true,
  ordemFinalizada:    false,
  ordemCancelada:     false,
  resumoDiario:       true,
  resumoSemanal:      true,
  alertaCaixaAberto:  true,
  ordemParada:        false,
  saidaRegistrada:    false,
  comissaoFechada:    false,
  clienteVip:         true,
  reportAvaria:       true,
  conferenciaLocaliza: true,
};

async function buildNotifMenuText(jid: string, empresaId: string): Promise<string> {
  const [admin, empresa] = await Promise.all([
    (prisma.whatsappAdminPhone as any).findFirst({
      where: { empresaId, ativo: true, jid },
      select: { notifPrefs: true },
    }),
    prisma.empresa.findUnique({
      where: { id: empresaId },
      select: { notificationPreferences: true },
    }),
  ]);

  const prefs: any = (admin?.notifPrefs as any) ?? {};
  const sistemaPrefs: any = (empresa?.notificationPreferences as any)?.whatsapp ?? {};

  const lista = NOTIF_MENU_ITEMS.map((item, i) => {
    const defaultSistema = NOTIF_SISTEMA_DEFAULTS[item.key] !== false;
    const sistemaAtivo = sistemaPrefs[item.key] !== undefined
      ? sistemaPrefs[item.key] !== false
      : defaultSistema;

    if (!sistemaAtivo) {
      return `*${i + 1}* ${item.label} — 🚫 _desativado no sistema_`;
    }

    const individualAtivo = prefs[item.key] !== false;
    return `*${i + 1}* ${item.label} — ${individualAtivo ? '✅' : '❌'}`;
  }).join('\n');

  return `🔔 *Suas notificações*\n_Preferências individuais (ativo por padrão)_\n\n${lista}\n\n_Digite o número para ativar/desativar ou *0* para sair._\n_🚫 = desativado nas configurações do sistema_`;
}

async function handleNotifMenuStep(jid: string, empresaId: string, choice: string): Promise<string> {
  if (choice === '0') {
    pendingNotifMenu.delete(jid);
    return '✅ Preferências salvas.';
  }

  const idx = parseInt(choice) - 1;
  if (isNaN(idx) || idx < 0 || idx >= NOTIF_MENU_ITEMS.length) {
    return buildNotifMenuText(jid, empresaId);
  }

  const item = NOTIF_MENU_ITEMS[idx];
  const admin = await (prisma.whatsappAdminPhone as any).findFirst({
    where: { empresaId, ativo: true, jid },
    select: { id: true, notifPrefs: true },
  });

  if (!admin) {
    pendingNotifMenu.delete(jid);
    return '❌ Erro ao carregar preferências.';
  }

  const prefs: any = { ...((admin.notifPrefs as any) ?? {}) };
  const eraAtivo = prefs[item.key] !== false;
  prefs[item.key] = !eraAtivo;

  await (prisma.whatsappAdminPhone as any).update({
    where: { id: admin.id },
    data: { notifPrefs: prefs },
  });

  const status = !eraAtivo ? '✅ ativada' : '❌ desativada';
  return `${status} — *${item.label}*\n\n${await buildNotifMenuText(jid, empresaId)}`;
}

/*
 * Processa mensagem recebida do WhatsApp
 */
// ─── Self-onboarding portal: "conectar CODIGO" ───────────────────────────────
async function handleConectarPortal(from: string, message: string): Promise<string | null> {
  const match = message.trim().match(/^conectar\s+([A-Z0-9]{6})$/i);
  if (!match) return null;

  const codigo = match[1].toUpperCase();
  const agora  = new Date();

  const lavador = await (prisma.lavador as any).findFirst({
    where: {
      codigoWpp: codigo,
      codigoWppExpiraEm: { gte: agora },
      ativo: true,
    },
    select: { id: true, nome: true },
  }) as { id: string; nome: string } | null;

  const telefone = from.split('@')[0];

  if (lavador) {
    await (prisma.lavador as any).update({
      where: { id: lavador.id },
      data: { telefone, codigoWpp: null, codigoWppExpiraEm: null },
    });
    // Se esse Lavador também é funcionário do Data Point, vincula o mesmo número
    // ao DpFuncionario — as notificações de ponto saem por `wppJid`, que ficava
    // nulo nesse caminho e deixava o funcionário sem confirmação de ponto.
    await (prisma as any).dpFuncionario.updateMany({
      where: { lavadorId: lavador.id, wppJid: null },
      data: { wppJid: from },
    });
    return `Oi, ${lavador.nome}! 👋 Sou a Lina, tudo bem?\n\nSeu WhatsApp tá vinculado agora — a partir de agora você recebe suas notificações de comissão por aqui e pode me perguntar qualquer coisa sobre seus serviços. Manda um *ajuda* pra ver o que eu consigo fazer por você, viu?`;
  }

  // Funcionário do Lina Center — mesmo fluxo do lavador, número gravado em wppJid
  // (o `telefone` do LC é digitado pelo dono, sem DDI, e não serve para envio)
  const lcFunc = await (prisma as any).lcFuncionario.findFirst({
    where: { codigoWpp: codigo, codigoWppExpiraEm: { gte: agora }, ativo: true },
    select: { id: true, nome: true },
  }) as { id: string; nome: string } | null;

  if (lcFunc) {
    await (prisma as any).lcFuncionario.update({
      where: { id: lcFunc.id },
      data: { wppJid: from, codigoWpp: null, codigoWppExpiraEm: null },
    });
    // Mesmo cuidado do lavador: se ele também bate ponto no Data Point, o aviso de
    // ponto sai pelo mesmo número
    await (prisma as any).dpFuncionario.updateMany({
      where: { lcFuncionarioId: lcFunc.id, wppJid: null },
      data: { wppJid: from },
    });
    return `Oi, ${lcFunc.nome}! 👋 Sou a Lina, tudo bem?\n\nSeu WhatsApp tá vinculado agora — você passa a receber por aqui o aviso quando uma ordem cair pra você. 🔧`;
  }

  // Fallback: dpFuncionario standalone (sem lavadorId)
  const dpFuncConn = await (prisma as any).dpFuncionario.findFirst({
    where: { codigoWpp: codigo, codigoWppExpiraEm: { gte: agora }, status: 'ATIVO' },
    select: { id: true, nome: true },
  }) as { id: string; nome: string } | null;

  if (!dpFuncConn) return '❌ Código inválido ou expirado. Gere um novo código pelo portal e tente novamente.';

  await (prisma as any).dpFuncionario.update({
    where: { id: dpFuncConn.id },
    data: { wppJid: from, codigoWpp: null, codigoWppExpiraEm: null },
  });

  return `Oi, ${dpFuncConn.nome}! 👋 Sou a Lina!\n\nSeu WhatsApp tá vinculado ao ponto agora — manda *ponto* aqui quando quiser registrar sua presença. 🎯`;
}

// ═══════════════════════════════════════════════════════════════════════════
// DATA POINT — PONTO VIA WHATSAPP
// ═══════════════════════════════════════════════════════════════════════════

const PONTO_KEYWORDS  = /\b(ponto|bater\s+ponto|registrar\s+ponto|cheguei|fui\s+embora|saindo|t[aá]\s+saindo|sa[íi]da|vou\s+embora|indo\s+embora)\b/i;
const SAIDA_KEYWORDS  = /\b(sa[íi]da|saindo|fui\s+embora|t[aá]\s+saindo|vou\s+embora|indo\s+embora)\b/i;
const ESPELHO_KEYWORDS = /\b(espelho|meu\s+ponto|banco\s+de\s+horas?|horas?\s+trabalhadas?|resumo\s+ponto|ver\s+ponto|ponto\s+de\s+hoje)\b/i;

// ── helpers ──────────────────────────────────────────────────────────────────

function haversineDP(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function horaFormatadaBRTDp(d: Date): string {
  return new Date(d).toLocaleTimeString('pt-BR', {
    hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo',
  });
}

function fmtMinDP(min: number): string {
  const abs = Math.abs(min);
  const h   = Math.floor(abs / 60);
  const m   = abs % 60;
  const str = h > 0 ? `${h}h${m.toString().padStart(2, '0')}` : `${m}min`;
  return min < 0 ? `-${str}` : str;
}

function calcMinutosDP(
  marcacoes: Array<{ tipo: string; timestamp: Date }>,
  agora: Date,
): number {
  let total = 0; let i = 0;
  while (i < marcacoes.length) {
    if (marcacoes[i].tipo === 'ENTRADA') {
      let j = i + 1;
      while (j < marcacoes.length && marcacoes[j].tipo !== 'SAIDA') j++;
      if (j < marcacoes.length) {
        total += Math.round((marcacoes[j].timestamp.getTime() - marcacoes[i].timestamp.getTime()) / 60000);
        i = j + 1;
      } else {
        total += Math.round((agora.getTime() - marcacoes[i].timestamp.getTime()) / 60000);
        i++;
      }
    } else { i++; }
  }
  return total;
}

type DpFunc = { id: string; nome: string; empresaId: string; cargaHorariaDia: number | null };

async function resolveWppDpFuncionario(jid: string): Promise<DpFunc | null> {
  const sel = { id: true, nome: true, empresaId: true, cargaHorariaDia: true };

  // Cadastro antigo pode guardar o LID no lugar do telefone: tenta os dois
  const lid = lidConhecido(jid);
  const jids = [jid, ...(lid ? [`${lid}@lid`] : [])];

  // 1. Por wppJid direto
  const porJid = await (prisma as any).dpFuncionario.findFirst({
    where: { wppJid: { in: jids }, status: 'ATIVO' }, select: sel,
  }) as DpFunc | null;
  if (porJid) return porJid;

  // 2. Lavador com telefone = phone extraído do JID → dpFuncionario.lavadorId
  const phone = jid.replace('@s.whatsapp.net', '').replace(/\D/g, '');
  if (!phone) return null;
  const phones = [...new Set([phone, ...(lid ? [lid] : [])])];

  const lavador = await (prisma.lavador as any).findFirst({
    where: { telefone: { in: phones }, ativo: true }, select: { id: true },
  }) as { id: string } | null;
  if (lavador) {
    const porLavador = await (prisma as any).dpFuncionario.findFirst({
      where: { lavadorId: lavador.id, status: 'ATIVO' }, select: sel,
    }) as DpFunc | null;
    if (porLavador) return porLavador;
  }

  // 3. dpFuncionario standalone com telefone = phone
  return await (prisma as any).dpFuncionario.findFirst({
    where: { telefone: { in: phones }, status: 'ATIVO', lavadorId: null }, select: sel,
  }) as DpFunc | null;
}

// ── exports ──────────────────────────────────────────────────────────────────

/**
 * Intercepta keywords de ponto.
 * - SAIDA keywords: registra saída diretamente (sem GPS, pois SAIDA não valida raio)
 * - ENTRADA/genérico: pede para compartilhar localização
 */
export async function handleDpPontoKeyword(
  from: string,
  text: string,
  sendFn: (jid: string, msg: string) => Promise<void>,
): Promise<string | null> {
  if (!PONTO_KEYWORDS.test(text)) return null;

  const func = await resolveWppDpFuncionario(from);
  if (!func) return null;

  const sistema = await (prisma as any).empresaSistema.findFirst({
    where: { empresaId: func.empresaId, sistema: 'data-point', ativo: true },
  });
  if (!sistema) return null;

  const { start, end } = getTodayRangeBRT();
  const marcacoes = await (prisma as any).dpMarcacao.findMany({
    where: { funcionarioId: func.id, timestamp: { gte: start, lte: end } },
    orderBy: { timestamp: 'asc' },
  }) as Array<{ tipo: string; timestamp: Date }>;

  const ultima = marcacoes[marcacoes.length - 1];
  const proximoTipo = (!ultima || ultima.tipo === 'SAIDA') ? 'ENTRADA' : 'SAIDA';

  // ── Intenção de SAIDA ─────────────────────────────────────────────────────
  if (SAIDA_KEYWORDS.test(text)) {
    if (proximoTipo === 'ENTRADA') {
      return `⏰ Você ainda não registrou sua *entrada* hoje, ${func.nome}!\n\nBata a *entrada* primeiro antes de registrar a saída. 😊`;
    }

    // Cooldown
    if (ultima && ultima.tipo === 'SAIDA') {
      const diffMin = (Date.now() - new Date(ultima.timestamp).getTime()) / 60000;
      if (diffMin < 5) {
        const wait = Math.ceil(5 - diffMin);
        return `⏳ Aguarde ${wait} minuto${wait !== 1 ? 's' : ''} antes de registrar novamente.`;
      }
    }

    // Registra SAIDA diretamente (sem GPS)
    const marcacao = await (prisma as any).dpMarcacao.create({
      data: {
        empresaId: func.empresaId,
        funcionarioId: func.id,
        tipo: 'SAIDA',
        canal: 'WHATSAPP',
        gpsNegado: true,
        gpsPrecisaoSuspeita: false,
      },
    }) as { timestamp: Date };

    const hora = horaFormatadaBRTDp(marcacao.timestamp);
    const minutosHoje = calcMinutosDP(
      [...marcacoes, { tipo: 'SAIDA', timestamp: marcacao.timestamp }],
      marcacao.timestamp,
    );
    return `👋 *SAÍDA* registrada às ${hora}!\n\n⏱ Trabalhado hoje: *${fmtMinDP(minutosHoje)}*`;
  }

  // ── ENTRADA / genérico → gera token e envia link ─────────────────────────
  // Cooldown informativo
  if (ultima && ultima.tipo === proximoTipo) {
    const diffMin = (Date.now() - new Date(ultima.timestamp).getTime()) / 60000;
    if (diffMin < 5) {
      const wait = Math.ceil(5 - diffMin);
      return `⏳ Aguarde ${wait} minuto${wait !== 1 ? 's' : ''} antes de registrar novamente.`;
    }
  }

  const token = randomBytes(16).toString('hex');
  try {
    await (prisma as any).dpFuncionario.update({
      where: { id: func.id },
      data: {
        pontoToken: token,
        pontoTokenExpiraEm: new Date(Date.now() + 5 * 60 * 1000),
        pontoTokenUsadoEm: null,
      },
    });
  } catch (err) {
    console.error(`[DP-PONTO] ERRO ao salvar token:`, err);
    throw err;
  }

  // Polling local: bot confirma no WA assim que o link for usado (sem depender de ngrok)
  registrarPontoPoller(func.id, from, token, sendFn);

  const tipoLabel = proximoTipo === 'ENTRADA' ? '🟢 ENTRADA' : '🔴 SAÍDA';
  const url = `${PORTAL_URL}/ponto.html?t=${token}`;
  return `${tipoLabel}\n\nOlá, ${func.nome}! Acesse o link para confirmar seu ponto:\n\n📎 ${url}\n\n_Link válido por 5 minutos. Não compartilhe este link._`;
}

/**
 * Chamado pelo baileyService quando recebe mensagem de localização.
 * Registra o ponto diretamente — sem necessidade de digitar "ponto" antes.
 * ENTRADA: valida GPS. SAIDA: apenas registra (sem validação de raio).
 */
export async function handleDpLocation(
  from: string,
  lat: number,
  lng: number,
  accuracy: number | null,
  isForwarded: boolean = false,
  msgTimestampMs: number = 0,
): Promise<string | null> {
  const agora = Date.now();

  // Identifica usuário DP primeiro — se não for, ignora silenciosamente
  const func = await resolveWppDpFuncionario(from);
  if (!func) return null;

  // ── Anti-fraude ────────────────────────────────────────────────────────────
  if (isForwarded) {
    return '⚠️ Localização encaminhada não é aceita.\n\nCompartilhe sua *localização atual* diretamente (clipe → Localização → Enviar localização atual).';
  }
  if (msgTimestampMs > 0 && agora - msgTimestampMs > 2 * 60 * 1000) {
    return '⚠️ Essa localização parece ser antiga. Compartilhe sua *localização atual* para registrar o ponto.';
  }

  const sistema = await (prisma as any).empresaSistema.findFirst({
    where: { empresaId: func.empresaId, sistema: 'data-point', ativo: true },
  });
  if (!sistema) return '❌ Data Point não está ativo para sua empresa.';

  const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
  const { start, end } = getTodayRangeBRT();

  const marcacoes = await (prisma as any).dpMarcacao.findMany({
    where: { funcionarioId: func.id, timestamp: { gte: start, lte: end } },
    orderBy: { timestamp: 'asc' },
  }) as Array<{ tipo: string; timestamp: Date }>;

  const ultima = marcacoes[marcacoes.length - 1];
  const tipo: 'ENTRADA' | 'SAIDA' = (!ultima || ultima.tipo === 'SAIDA') ? 'ENTRADA' : 'SAIDA';

  // Cooldown 5 min entre marcações do mesmo tipo
  if (ultima && ultima.tipo === tipo) {
    const diffMin = (agora - new Date(ultima.timestamp).getTime()) / 60000;
    if (diffMin < 5) {
      const wait = Math.ceil(5 - diffMin);
      return `⏳ Aguarde ${wait} minuto${wait !== 1 ? 's' : ''} antes de registrar novamente.`;
    }
  }

  // ── Validação GPS — apenas para ENTRADA ────────────────────────────────────
  const empLat     = parseFloat(cfg.lat);
  const empLng     = parseFloat(cfg.lng);
  const raioGps: number   = cfg.raioGps || 80;
  const nivelGps: string  = cfg.nivelGps || 'BASICO';
  const temLocEmpresa     = !isNaN(empLat) && !isNaN(empLng);

  let distanciaMetros: number | null = null;
  let dentroRaio = true;
  let gpsPrecisaoSuspeita = false;

  if (tipo === 'ENTRADA' && temLocEmpresa) {
    distanciaMetros = Math.round(haversineDP(empLat, empLng, lat, lng));
    dentroRaio = distanciaMetros <= raioGps;
    if (distanciaMetros > raioGps * 3) gpsPrecisaoSuspeita = true;
  }
  if (accuracy != null && accuracy < 1) gpsPrecisaoSuspeita = true;

  // Bloqueia ENTRADA fora do raio para RIGIDO/MAXIMO
  if (tipo === 'ENTRADA' && temLocEmpresa && !dentroRaio && (nivelGps === 'RIGIDO' || nivelGps === 'MAXIMO')) {
    return `🚫 Você está fora da área autorizada (${distanciaMetros}m da empresa, raio: ${raioGps}m).\nENTRADA *não* foi registrada.`;
  }

  const marcacao = await (prisma as any).dpMarcacao.create({
    data: {
      empresaId: func.empresaId,
      funcionarioId: func.id,
      tipo,
      canal: 'WHATSAPP',
      lat,
      lng,
      gpsPrecisao: accuracy,
      gpsPrecisaoSuspeita,
      gpsNegado: false,
    },
  });

  const hora = horaFormatadaBRTDp(marcacao.timestamp);

  if (tipo === 'ENTRADA' && !dentroRaio && temLocEmpresa) {
    return `⚠️ *ENTRADA* registrada às ${hora}!\n\n📍 Você está a ${distanciaMetros}m da empresa (raio: ${raioGps}m).\nPonto salvo com alerta para o gestor.`;
  }

  if (tipo === 'ENTRADA') {
    const distStr = distanciaMetros != null ? `📍 A ${distanciaMetros}m da empresa.\n` : '';
    return `✅ *ENTRADA* registrada às ${hora}!\n\n${distStr}Bom trabalho! 💪`;
  }

  // SAIDA — sem validação de raio
  const minutosHoje = calcMinutosDP(
    [...marcacoes, { tipo: 'SAIDA', timestamp: marcacao.timestamp }],
    marcacao.timestamp,
  );
  return `👋 *SAÍDA* registrada às ${hora}!\n\n⏱ Trabalhado hoje: *${fmtMinDP(minutosHoje)}*`;
}

/** Exibe espelho da semana + banco de horas para o funcionário DP. */
export async function handleDpEspelho(from: string, text: string): Promise<string | null> {
  if (!ESPELHO_KEYWORDS.test(text)) return null;

  const func = await resolveWppDpFuncionario(from);
  if (!func) return null;

  const sistema = await (prisma as any).empresaSistema.findFirst({
    where: { empresaId: func.empresaId, sistema: 'data-point', ativo: true },
  });
  if (!sistema) return null;

  const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
  const cargaHorariaDia = (func.cargaHorariaDia ?? 8) * 60; // minutos

  const now   = new Date();
  const { start: hojStart, end: hojEnd } = getTodayRangeBRT();
  const todayStr = getTodayStrBRT();

  // Início da semana — segunda-feira BRT
  const brtNow     = new Date(now.getTime() - 3 * 3600000);
  const diaSemana  = brtNow.getDay(); // 0=dom,1=seg,...
  const diasAteSegBRT = diaSemana === 0 ? 6 : diaSemana - 1;
  const segStart   = new Date(hojStart.getTime() - diasAteSegBRT * 86400000);

  const todasMarcacoes = await (prisma as any).dpMarcacao.findMany({
    where: {
      funcionarioId: func.id,
      timestamp: { gte: segStart, lte: hojEnd },
    },
    orderBy: { timestamp: 'asc' },
  }) as Array<{ tipo: string; timestamp: Date }>;

  // Gera lista de datas da semana (seg → hoje)
  const dias: string[] = [];
  const cur = new Date(segStart);
  while (cur <= hojStart) {
    const y = cur.getUTCFullYear();
    const mo = String(cur.getUTCMonth() + 1).padStart(2, '0');
    const d  = String(cur.getUTCDate()).padStart(2, '0');
    dias.push(`${y}-${mo}-${d}`);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  const DIAS_PT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

  let totalTrabalhadoMin = 0;
  let totalEsperadoMin   = 0;
  const linhasDias: string[] = [];

  for (const diaStr of dias) {
    const { start: dStart, end: dEnd } = getDateRangeBRT(diaStr);
    const marcsDia = todasMarcacoes.filter(m => m.timestamp >= dStart && m.timestamp <= dEnd);
    const ehHoje = diaStr === todayStr;
    const fimCalc = ehHoje ? now : dEnd;
    const minutos = calcMinutosDP(marcsDia, fimCalc);

    // Data label
    const [, , dd] = diaStr.split('-');
    const [, mm]   = diaStr.split('-');
    const nomeDia  = DIAS_PT[new Date(diaStr + 'T12:00:00').getDay()];
    const label    = `${nomeDia} ${dd}/${mm}`;

    // Primeira entrada e última saída do dia
    const entrada = marcsDia.find(m => m.tipo === 'ENTRADA');
    const saida   = [...marcsDia].reverse().find(m => m.tipo === 'SAIDA');

    if (marcsDia.length === 0) {
      const emoji = ehHoje ? '⏳' : '❌';
      linhasDias.push(`${emoji} ${label}: —`);
    } else if (ehHoje && !saida) {
      linhasDias.push(`🔄 ${label}: ${horaFormatadaBRTDp(entrada!.timestamp)} → em andamento (${fmtMinDP(minutos)})`);
    } else {
      const hE = entrada ? horaFormatadaBRTDp(entrada.timestamp) : '?';
      const hS = saida   ? horaFormatadaBRTDp(saida.timestamp)   : '?';
      linhasDias.push(`✅ ${label}: ${hE}–${hS} (${fmtMinDP(minutos)})`);
    }

    // Dias úteis (seg–sex) contam para banco de horas
    const dow = new Date(diaStr + 'T12:00:00').getDay();
    if (dow !== 0 && dow !== 6) {
      totalTrabalhadoMin += minutos;
      if (!ehHoje) totalEsperadoMin += cargaHorariaDia; // dias passados contam totais
      else totalEsperadoMin += Math.min(minutos, cargaHorariaDia); // hoje: até o que foi trabalhado
    }
  }

  const saldo = totalTrabalhadoMin - totalEsperadoMin;
  const saldoStr = saldo >= 0
    ? `✅ *+${fmtMinDP(saldo)}*`
    : `⚠️ *${fmtMinDP(saldo)}*`;

  return (
    `📋 *ESPELHO DE PONTO — ${func.nome.split(' ')[0]}*\n\n` +
    linhasDias.join('\n') +
    `\n\n📊 *Banco da semana*\n` +
    `Trabalhado: *${fmtMinDP(totalTrabalhadoMin)}* | Esperado: *${fmtMinDP(totalEsperadoMin)}* | Saldo: ${saldoStr}`
  );
}

export async function handleIncomingMessage(
  from: string,
  senderName: string,
  message: string,
): Promise<string> {
  try {
    // ── SELF-ONBOARDING (antes da auth — número ainda não cadastrado) ─────────
    if (/^conectar\s+[A-Z0-9]{6}$/i.test(message.trim())) {
      const resp = await handleConectarPortal(from, message);
      if (resp) return resp;
    }

    // ── MODO OWNER (acesso global, qualquer número, mediante PIN) ─────────────
    const ownerResp = await handleOwnerModeMessage(from, message);
    if (ownerResp !== null) return ownerResp;

    // ── AUTENTICAÇÃO ─────────────────────────────────────────────────────────
    const user = await identifyWhatsAppUser(from);

    if (user.type === 'unknown') {
      return getDeniedAccessMessage(user);
    }

    // ── CONTROLE DA TV (Fire TV) — só o dono; "tv netflix", "tv pausa"… ───────
    if (user.type === 'admin' && ehComandoTv(message) && podeControlarTv(from, user.telefone)) {
      return handleComandoTv(message, from);
    }

    // ── MEMÓRIA LONGA: "lembra que…", "o que você lembra de mim?", "esquece…" ──
    const memoriaResp = await tratarComandoMemoria(from, message);
    if (memoriaResp !== null) return memoriaResp;

    // ── AÇÃO DA IA esperando "sim" (PIX, pagar conta) ─────────────────────────
    const acaoResp = await tratarConfirmacaoAcao(from, message, user);
    if (acaoResp !== null) return acaoResp;

    const command = message.trim().toLowerCase().replace(/\//g, '');

    // ── LAVADOR: empresa implícita ────────────────────────────────────────────
    if (user.type === 'lavador') {
      const empresaId = user.empresaId!;
      const lavadorId = user.lavadorId!;
      const lavFeatures = user.botFeatures ?? DEFAULT_LAVADOR_FEATURES;
      const podeStatus    = lavFeatures.includes('meu_status');
      const podeComissoes = lavFeatures.includes('minhas_comissoes');

      // Step pendente de report tem prioridade
      if (pendingReports.has(from)) return handleReportStep(from, message);

      // Resposta numérica ao menu interativo
      if (pendingLavadorMenu.has(from) && /^\d{1,2}$/.test(command)) {
        const ctx = pendingLavadorMenu.get(from)!;
        const idx = parseInt(command) - 1;
        const acao = ctx.actions[idx];
        if (acao) pendingLavadorMenu.set(from, ctx); // renova a validade do menu
        if (acao === 'status')    return handleStatusLavador(ctx.lavadorId, ctx.empresaId);
        if (acao === 'comissoes') return handleComissoesLavador(ctx.lavadorId, ctx.empresaId);
        if (acao === 'link')      return handleLinkLavador(ctx.lavadorId);
        if (acao === 'reportar')  return handleReportarCommand(from, ctx.lavadorId, ctx.empresaId);
        // não reconheceu o número — cai nos handlers normais abaixo
      }

      // Saudação → mini-status + menu numerado
      const isSaudacao = /^(oi|ol[aá]|bom\s*dia|boa\s*tarde|boa\s*noite|e\s*a[ií]|tudo|hey|opa|eae|boa|salve|boas|al[oô])$/i.test(command);
      if (isSaudacao || command === 'ajuda' || command === 'menu')
        return handleSaudacaoLavador(from, lavadorId, empresaId, lavFeatures);

      if (command === 'reportar') return handleReportarCommand(from, lavadorId, empresaId);
      if (command === 'link')     return handleLinkLavador(lavadorId);
      if (['status','meu-status','minhas-comissoes','resumo'].includes(command))
        return podeStatus ? handleStatusLavador(lavadorId, empresaId) : getPermissionDeniedMessage();
      if (['comissoes','comissões','comissão','comissao'].includes(command))
        return podeComissoes ? handleComissoesLavador(lavadorId, empresaId) : getPermissionDeniedMessage();

      const isComissaoAberto = /comiss[aã][eo]s?\s*(em aberto|abertas?|pendentes?)/i.test(message) ||
        /(em aberto|abertas?|pendentes?)\s*(comiss[aã][eo]s?|comiss[oõ]es)/i.test(message);
      if (isComissaoAberto) return podeComissoes ? handleComissoesLavador(lavadorId, empresaId) : getPermissionDeniedMessage();

      const pixMatch = message.trim().match(/^(?:pix|pagamento)(?:\s+ordem)?\s+(\d+)$/i);
      if (pixMatch) return handlePixOrdem(parseInt(pixMatch[1]), empresaId, from, user, false);

      return responderLavadorComIA(from, message, empresaId, lavadorId, lavFeatures);
    }

    // ── FUNCIONÁRIO (subaccount): comandos limitados pela permissão do Role ────
    if (user.type === 'funcionario') {
      const empresaId = user.empresaId!;

      // Step pendente de report tem prioridade
      if (pendingReports.has(from)) return handleReportStep(from, message);

      // Menu de "resumo das saídas" aguardando escolha de período
      if (pendingResumoSaidas.has(from)) {
        if (/^\d{1,2}$/.test(command)) return handleResumoSaidasStep(pendingResumoSaidas.get(from)!, from, command);
        pendingResumoSaidas.delete(from); // mudou de assunto — segue o fluxo normal
      }

      const isSaudacaoFunc = /^(oi|ol[aá]|bom\s*dia|boa\s*tarde|boa\s*noite|e\s*a[ií]|tudo|hey|opa|eae|boa|salve|boas|al[oô])$/i.test(command);
      if (isSaudacaoFunc || command === 'ajuda' || command === 'menu')
        return handleSaudacaoFuncionario(user);

      // Opção permanente, disponível para todos os funcionários
      if (command === 'reportar')
        return handleReportarCommandFuncionario(from, user.subaccountId!, empresaId, user.nome ?? 'Funcionário');

      const feature = COMMAND_PERMISSION_MAP[command];
      if (feature && !hasPermission(user, feature)) return getPermissionDeniedMessage();

      const faturamentoMatch = command.match(/^faturamento(?:\s+(.+))?$/);
      if (faturamentoMatch) {
        if (!hasPermission(user, 'ver_financeiro')) return getPermissionDeniedMessage();
        return handleFaturamentoCommand(empresaId, faturamentoMatch[1]?.trim());
      }

      const placasMatch = message.trim().match(/^(?:placas|confer[eê]ncia)(?:\s+(.+))?$/i);
      if (placasMatch) {
        if (!hasPermission(user, 'ver_financeiro')) return getPermissionDeniedMessage();
        return handlePlacasCommand(empresaId, placasMatch[1]?.trim());
      }

      const portalResp = await respostaPortalLocaliza(message, empresaId, user);
      if (portalResp) return portalResp;

      if (['resumo', 'resumo do dia', 'resumo diario', 'resumo diário'].includes(command))
        return handleResumoCommand(empresaId);
      // Resposta ao rodapé do resumo diário ("Para ver os detalhes, envie: detalhes")
      if (/^(mais\s+)?detalhes?$/.test(command)) {
        if (!hasPermission(user, 'ver_financeiro')) return getPermissionDeniedMessage();
        return handleRelatorioData(new Date(), empresaId);
      }
      if (['caixa', 'status caixa'].includes(command))
        return handleCaixaCommand(empresaId);
      if (['ordens', 'ordens paradas', 'ordens em andamento'].includes(command))
        return handleOrdensAtivas(empresaId, user);
      if (['clientes', 'clientes hoje'].includes(command))
        return handleClientesCommand(empresaId);
      if (['funcionarios', 'funcionários', 'equipe', 'lavadores'].includes(command))
        return handleLavadoresCommand(empresaId);

      if (/^resumo\s+(?:d[ae]s?\s+)?sa[íi]das?\b/i.test(message)) {
        if (!hasPermission(user, 'ver_financeiro')) return getPermissionDeniedMessage();
        pendingResumoSaidas.set(from, empresaId);
        return buildResumoSaidasMenuText();
      }

      return responderFuncionarioComIA(from, message, user, empresaId);
    }

    // ── ADMIN: pendências com prioridade (não dependem de empresa ativa) ────────
    // Devem ser verificadas ANTES da resolução de empresa para evitar que
    // respostas numéricas (ex: "1") sejam capturadas pelo menu de seleção de empresa.

    // Report de avaria — admin respondendo à notificação (1 = ver fotos / 2 = ignorar)
    if (hasPendingAdminReportView(from) && (command === '1' || command === '2')) {
      return handleAdminReportResponse(from, command);
    }

    // Report de avaria — admin navegando lista de reports
    if (hasPendingReportsList(from)) {
      const r = await handleReportsListSelection(from, command);
      if (r !== '') return r;
    }

    // Fluxo de saída/despesa em andamento (empresaId está dentro do struct)
    if (pendingSaidas.has(from)) {
      return handlePendingSaidaStep(message, from, senderName);
    }

    // Menu de notificações individuais (empresaId está dentro do Map)
    if (pendingNotifMenu.has(from)) {
      return handleNotifMenuStep(from, pendingNotifMenu.get(from)!, command);
    }

    // Menu de "resumo das saídas" aguardando escolha de período
    if (pendingResumoSaidas.has(from)) {
      if (/^\d{1,2}$/.test(command)) return handleResumoSaidasStep(pendingResumoSaidas.get(from)!, from, command);
      pendingResumoSaidas.delete(from);
    }

    // Detectar saudação simples — usada para evitar menu de empresa e contexto desnecessário
    const isSaudacao = /^(oi|ol[aá]|bom\s*dia|boa\s*tarde|boa\s*noite|e\s*a[ií]|tudo\s*bem|ol[aá]\s*lina|oi\s*lina|hey|opa|eae|boa|sauda[çc][aã]o|sauda[çc][oõ]es|salve|oi\s*gente|oi\s*pessoal|boas|al[oô])$/i.test(command);

    if (isSaudacao) {
      const r = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

      if (/bom\s*dia/i.test(command)) return r([
        'Olá, bom dia! 😊 tudo bem? como posso ajudar?',
        'Bom dia! tudo certo? no que posso te ajudar hoje?',
        'Olá, bom dia! que bom te ver por aqui. como posso ajudar?',
        'Bom dia! tudo bem? pode falar, tô aqui pra ajudar.',
      ]);

      if (/boa\s*tarde/i.test(command)) return r([
        'Olá, boa tarde! 😊 como posso te ajudar?',
        'Boa tarde! tudo bem? no que posso ajudar?',
        'Olá, boa tarde! que bom te ver. como posso ajudar?',
      ]);

      if (/boa\s*noite/i.test(command)) return r([
        'Olá, boa noite! 😊 como posso te ajudar?',
        'Boa noite! tudo bem? no que posso ajudar?',
        'Olá, boa noite! pode falar, tô aqui.',
      ]);

      return r([
        'Olá! 😊 como posso te ajudar?',
        'Olá, tudo bem? no que posso ajudar?',
        'Oi! que bom te ver. como posso te ajudar hoje?',
        'Olá! tô aqui, pode falar.',
        'Oi! tudo certo? como posso ajudar?',
        'Olá! no que posso te ajudar?',
        'Oi, tudo bem? pode falar, tô à disposição.',
      ]);
    }

    // Pergunta sobre o PRÓPRIO SISTEMA (planos, Data Point, Lina Center, ecossistema)
    // não depende de nenhuma empresa — responde antes do gate de seleção abaixo,
    // que senão bloquearia toda pergunta livre até escolher uma empresa à toa.
    const isPerguntaSistema = /\b(data\s*point|lina\s*center|lina\s*wash|ecossistema\s*lina|plano[s]?\s+(da\s+)?lina|assinatura[s]?\s+(da\s+)?lina|o\s+que\s+[eé]\s+(o|a)\s+(sistema|lina)|como\s+funciona\s+(o|a)\s+lina)\b/i.test(message);
    if (isPerguntaSistema) {
      const { resposta } = await chatCompletionComFerramentas(
        message,
        '',
        FERRAMENTAS.filter(f => f.function?.name === 'explicarSistema'),
        (nome, args) => executarFerramenta(nome, args, { empresaId: '', user }),
        { forcarFerramenta: 'explicarSistema', historico: await historicoRecente(from) }
      );
      return resposta || 'Não tenho uma explicação pronta sobre isso ainda.';
    }

    // ── ADMIN: resolver empresa pelo contexto ─────────────────────────────────
    const empresas = user.empresas ?? [];

    // "detalhes N" — resposta ao resumo diário de admin com múltiplas empresas
    // (o N corresponde à posição da empresa em `empresas`, ordenadas por nome — mesma ordem usada no cron)
    const detalhesMatch = command.match(/^detalhes?\s*(\d+)$/);
    if (detalhesMatch && empresas.length > 1) {
      const idx = parseInt(detalhesMatch[1]) - 1;
      if (idx >= 0 && idx < empresas.length) return handleRelatorioData(new Date(), empresas[idx].id);
      return `❌ Empresa inválida. Digite *detalhes 1* a *detalhes ${empresas.length}*.`;
    }

    // "trocar para [nome]" → troca direta sem mostrar menu
    const trocarParaMatch = message.match(/(?:trocar?|mudar|ir)\s+(?:para|pra|p\/|pro?)\s+(.+)/i);
    if (trocarParaMatch) {
      const alvo = detectEmpresaNoTexto(trocarParaMatch[1].trim(), empresas);
      if (alvo) {
        setContext(from, alvo.id, alvo.nome);
        return `✅ Empresa alterada para *${alvo.nome}*.`;
      }
    }

    // "trocar empresa / mudar empresa" → abre menu de seleção
    if (/trocar?\s*(?:de\s*)?empresa|mudar\s*(?:de\s*)?empresa|trocar\s*contexto|mudar\s*contexto|\btrocar\b|\bmudar\b/i.test(message)) {
      clearContext(from);
      if (empresas.length === 1) {
        setContext(from, empresas[0].id, empresas[0].nome);
        return `ℹ️ Você só tem uma empresa: *${empresas[0].nome}*.`;
      }
      return buildEmpresaMenu(empresas, '🔄 Qual empresa você quer gerenciar?');
    }

    // ── MULTI-EMPRESA: "resumo das duas", "relatório de todas", etc. ──────────
    const isMultiEmpresaRequest = empresas.length > 1 &&
      /\b(das?\s+duas?|de\s+todas?|ambas?|as\s+duas?|todas?\s+(?:as\s+)?empresas?|os\s+dois|todo[as]?\s*mundo|ambas?\s+empresas?)\b/i.test(message);

    if (isMultiEmpresaRequest) {
      // "as duas" respondendo ao menu de empresa: o pedido de verdade é o que ficou pendente
      // ("relatório de hoje", "fechamento do caixa"...). Antes ele era descartado e vinha
      // sempre o mesmo resumo curto.
      const pendingMsg = pendingCommands.get(from);
      const pedido = pendingMsg && pendingMsg.trim().toLowerCase() !== command ? `${pendingMsg} ${message}` : message;
      const pedidoCmd = pedido.trim().toLowerCase();

      const ehConsulta = /resumo|relat[oó]rio|detalh|caixa|fechament|lavadores?|sa[íi]das?|hoje|ontem|semana|m[eê]s|como\s+(foi|t[aá]|est[aá])|movimento|\d{1,2}\/\d{1,2}/i.test(pedido);
      if (pendingMsg && !ehConsulta) {
        // Pedido que mexe em dado (lançar saída etc.) — esse é uma empresa por vez
        return buildEmpresaMenu(empresas, `Esse pedido eu faço em uma empresa por vez. Qual delas?`);
      }
      pendingCommands.delete(from);

      const blocos = await Promise.all(empresas.map(async e => `━━ *${e.nome}* ━━\n${await consultaPorEmpresa(pedido, pedidoCmd, e.id)}`));
      return blocos.join('\n\n');
    }

    // Detectar empresa pelo nome na mensagem (shortcut tipo "dados da Empresa X")
    const empresaDetectada = detectEmpresaNoTexto(message, empresas);
    if (empresaDetectada) {
      setContext(from, empresaDetectada.id, empresaDetectada.nome);

      // Se havia comando pendente aguardando a seleção de empresa (ex: usuário
      // pediu "fechamento de caixa" e respondeu ao menu com o NOME da empresa
      // em vez do número), executa-o agora com a empresa já resolvida.
      const pendingMsg = pendingCommands.get(from);
      if (pendingMsg && pendingMsg.trim().toLowerCase() !== message.trim().toLowerCase()) {
        pendingCommands.delete(from);
        const resultado = await handleIncomingMessage(from, senderName, pendingMsg);
        return `✅ *${empresaDetectada.nome}* selecionada.\n\n${resultado}`;
      }
      pendingCommands.delete(from);
    }

    // Portal Localiza (placa, disponível pra faturar, pagamentos): um login cobre todas as
    // empresas do dono, então responde sem pedir empresa
    if (empresas.length) {
      const portalResp = await respostaPortalLocaliza(message, getContext(from)?.empresaId ?? empresas[0].id, user);
      if (portalResp) return portalResp;
    }

    // Verificar contexto ativo
    let ctx = getContext(from);

    // Admin com 1 empresa → contexto automático sem menu
    if (!ctx && empresas.length === 1) {
      setContext(from, empresas[0].id, empresas[0].nome);
      ctx = getContext(from)!;
    }

    // Admin com múltiplas empresas sem contexto → pede seleção com mini-dica
    if (!ctx && empresas.length > 1) {
      const escolha = parseInt(command);
      if (!isNaN(escolha) && escolha >= 1 && escolha <= empresas.length) {
        const escolhida = empresas[escolha - 1];
        setContext(from, escolhida.id, escolhida.nome);

        // Se havia comando pendente, executa-o após conectar na empresa
        const pendingMsg = pendingCommands.get(from);
        pendingCommands.delete(from);

        if (pendingMsg) {
          const resultado = await handleIncomingMessage(from, senderName, pendingMsg);
          return `✅ *${escolhida.nome}* selecionada.\n\n${resultado}`;
        }

        // Número solto logo depois do resumo diário = pediu os detalhes daquela empresa
        // (o N do rodapé "detalhes N" segue a mesma ordem alfabética deste menu).
        if (await recebeuResumoRecente(from, user)) {
          return handleRelatorioData(new Date(), escolhida.id);
        }

        return `✅ *${escolhida.nome}*\nDigite *ajuda* para ver o que posso fazer.`;
      } else {
        pendingCommands.set(from, message);
        return buildEmpresaMenu(empresas, `Qual empresa você quer consultar?\n\n_Dica: "resumo das duas" para ver todas juntas_`);
      }
    }

    if (!ctx) return '❌ Nenhuma empresa disponível para este usuário.';

    const empresaId   = ctx.empresaId;
    const empresaNome = ctx.empresaNome;

    // ── Comandos do admin com empresa resolvida ───────────────────────────────
    // "saídas ..." — verificar ANTES do isRelatorioRequest para "saídas da semana" não ser capturado por "semana"
    if (/^sa[íi]das?(\s|$)/i.test(message)) {
      const range = parseDateRangeFromMessage(message);
      if (range) return handleSaidasDetalhadas(range.inicio, range.fim, empresaId);
      const date = parseDateFromMessage(message);
      if (date) {
        const ini = new Date(date); ini.setHours(0,0,0,0);
        const fim = new Date(date); fim.setHours(23,59,59,999);
        return handleSaidasDetalhadas(ini, fim, empresaId);
      }
      const hoje = new Date(); hoje.setHours(0,0,0,0);
      const amanha = new Date(hoje); amanha.setDate(amanha.getDate()+1);
      return handleSaidasDetalhadas(hoje, amanha, empresaId);
    }

    // "resumo das saídas" / "resumo saídas" — abre o menu numerado de período.
    // Verificar ANTES do isRelatorioRequest (que também casa com "resumo").
    if (/^resumo\s+(?:d[ae]s?\s+)?sa[íi]das?\b/i.test(message)) {
      pendingResumoSaidas.set(from, empresaId);
      return buildResumoSaidasMenuText();
    }

    // "tem conta vencendo essa semana?" / "quanto saiu de despesa semana passada?" falam de outro
    // assunto — vão pra IA (que tem ferramenta pra cada um) em vez do relatório geral do período.
    const outroAssunto = /\b(contas?|despesas?|sa[ií]u|gast[eoa]|comiss|vales?|localiza|dev[eo]|pagar|caixa|clientes?|ordens?)\b/i.test(message);
    const isRelatorioRequest = !outroAssunto && (/resumo|relat[oó]rio|detalh|semanal|semana|movimento/.test(command) || COMO_FOI_DIA.test(command));
    if (isRelatorioRequest || /^ontem$/.test(command)) {
      const range = parseDateRangeFromMessage(message);
      if (range) return handleRelatorioPeriodo(range.inicio, range.fim, empresaId);
      const date  = parseDateFromMessage(message);
      if (date)  return handleRelatorioData(date, empresaId);
      // "relatório", "detalhes", "resumo detalhado", "como foi o dia" sem data = relatório completo de hoje
      if (/detalh|relat[oó]rio|movimento/.test(command) || COMO_FOI_DIA.test(command)) return handleRelatorioData(new Date(), empresaId);
    }

    const isComissaoAberto = /comiss[aã][eo]s?\s*(em aberto|abertas?|pendentes?)/i.test(message) ||
      /(em aberto|abertas?|pendentes?)\s*(comiss[aã][eo]s?|comiss[oõ]es)/i.test(message);
    if (isComissaoAberto) {
      return handleComissoesEmAberto(extrairNomeLavador(message), empresaId);
    }

    // "comissão [nome]" — acesso rápido por lavador
    const comissaoNomeMatch = message.match(/^comiss[aã][eo](?:s)?\s+(?:do?\s+|da?\s+)?(.+)$/i);
    if (comissaoNomeMatch) {
      return handleComissoesEmAberto(comissaoNomeMatch[1].trim().toLowerCase(), empresaId);
    }

    // "vale [nome]" ou "vales [nome]"
    const valeMatch = message.match(/^vales?\s+(?:do?\s+|da?\s+)?(.+)$/i);
    if (valeMatch) {
      return handleValesLavador(valeMatch[1].trim().toLowerCase(), empresaId);
    }


    if (/^notifica[çc]([aã]o|[oõ]es?)$|^notifs?$/.test(command)) {
      pendingNotifMenu.set(from, empresaId);
      return buildNotifMenuText(from, empresaId);
    }

    const isReports = (
      command === 'reports' ||
      /\bavarias?\b/i.test(message) ||
      /\breports?\b/i.test(message) ||
      /\bver\s+(?:as\s+)?fotos?\b/i.test(message) ||
      /\bfotos?\s+(?:de\s+)?avarias?\b/i.test(message) ||
      /\breports?\s+(?:de\s+)?avarias?\b/i.test(message) ||
      /\breport(?:es)?\s+pendentes?\b/i.test(message) ||
      /\bver\s+(?:os\s+)?reports?\b/i.test(message) ||
      /\btem\s+(?:algum\s+)?report\b/i.test(message) ||
      /\bver\s+avarias?\b/i.test(message)
    );
    if (isReports) return handleReportsCommand(from, empresaId);

    // Detectar intenção de lançar despesa — padrões claros apenas
    // Evita falsos positivos como "saída do caixa de ontem" ou "ver saída"
    const isSaida = (
      /^(sa[íi]da|despesa|gasto|desp)$/i.test(command) ||                                         // comando exato
      /\b(sa[íi]da|despesa)\s+[\d,\.]/i.test(message) ||                                          // "saída 50", "despesa 120,50"
      /\b(gastei|paguei|comprei)\b/i.test(message) ||                                             // verbos de gasto
      /\b(nova\s+sa[íi]da|lan[çc]ar\s+sa[íi]da|lan[çc]ar\s+despesa|registrar?\s+(sa[íi]da|despesa))\b/i.test(message) ||
      /\badiantamento\s+(?:de\s+)?[\d,\.]/i.test(message) ||                                      // "adiantamento de 200"
      /\b(sa[íi]da|despesa)\s+d[eo]\s+\w/i.test(message)                                          // "saída de gasolina"
    );
    // "paguei a conta de luz" com a conta cadastrada em Contas a Pagar → IA dá baixa nela
    if (isSaida && !(await falaDeContaCadastrada(message, empresaId))) return handleSaidaWhatsapp(message, from, senderName, empresaId);

    if (command === 'ordens')    return handleOrdensAtivas(empresaId, user);
    if (command === 'resumo')    return handleResumoCommand(empresaId);
    if (command === 'lavadores') return handleLavadoresCommand(empresaId);

    const faturamentoMatchAdmin = command.match(/^faturamento(?:\s+(.+))?$/);
    if (faturamentoMatchAdmin) return handleFaturamentoCommand(empresaId, faturamentoMatchAdmin[1]?.trim());

    // "conferência" / "conferência ontem" / "conferência 10/11" → conferência do dia (só admin).
    // Com cliente ou mês ("conferência localiza outubro") segue sendo a conferência de placas.
    const confDiaMatch = message.trim().match(/^confer[eê]ncia(?:\s+(.+))?$/i);
    if (confDiaMatch) {
      const resto = (confDiaMatch[1] ?? '')
        .replace(/(^|\s)(d[aoe]s?|dia|de|hoje)(?=\s|$)/gi, ' ')
        .replace(/\b(ontem|anteontem)\b|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/gi, '')
        .trim();
      if (!resto) return handleConferenciaDia(empresaId, confDiaMatch[1] ? parseDateFromMessage(confDiaMatch[1]) : null);
    }

    const placasMatchAdmin = message.trim().match(/^(?:placas|confer[eê]ncia)(?:\s+(.+))?$/i);
    if (placasMatchAdmin) return handlePlacasCommand(empresaId, placasMatchAdmin[1]?.trim());

    if (command === 'caixa')     return handleCaixaCommand(empresaId);
    if (command === 'pendentes') return handlePendentesCommand(empresaId);
    if (command === 'patio' || command === 'pátio') return handlePatioCommand(empresaId);
    if (command === 'ajuda')     return handleAjudaCommand();
    if (command === 'empresa')   return `📍 *${empresaNome}*\n_Envie "trocar empresa" para mudar._`;

    // Detalhes de Fechamento de Caixa (comando: fc <id>)
    const fcMatch = message.trim().match(/^fc\s+([a-z0-9]+)$/i);
    if (fcMatch) return handleFechamentoDetalhes(empresaId, fcMatch[1]);

    // Fechamento de caixa — "fechamento de comissão" e "como funciona o fechamento?" vão pra IA
    const isFechamento = /\bfechamento\b|\bfechament[oa]\b|\babertura\b/i.test(message) &&
      !/comiss/i.test(message) && !DUVIDA_SISTEMA.test(message);
    if (isFechamento) {
      const dataFech = parseDateFromMessage(message) ?? new Date();
      return handleFechamentoCaixa(empresaId, dataFech);
    }

    const pixMatch = message.trim().match(/^(?:pix|pagamento)(?:\s+ordem)?\s+(\d+)$/i);
    if (pixMatch) return handlePixOrdem(parseInt(pixMatch[1]), empresaId, from, user, false);

    const reenviarMatch = message.trim().match(/^reenviar\s+pix(?:\s+ordem)?\s+(\d+)$/i);
    if (reenviarMatch) return handlePixOrdem(parseInt(reenviarMatch[1]), empresaId, from, user, true);

    // Consulta conversacional sobre lavador ("como tá o Felipe?", "como anda o João?")
    // → passa dados pro Groq para resposta pessoal e descontraída
    const isConversacionalLavador = /\b(como\s+(est[aá]|t[aá]|anda|vai|foi|est[aá]\s+indo|t[aá]\s+indo)|e\s+o\s+\w|e\s+a\s+\w|t[aá]\s+indo\s+bem)\b/i.test(message);
    // "quais carros da Localiza o Lucas fez hoje?" cita o lavador mas é busca de ordens —
    // vai pra IA (buscarOrdens com filtro), não pro cartão-resumo dele
    const pedeOrdens = PEDE_ORDENS.test(message);

    if (isConversacionalLavador && !pedeOrdens) {
      const ctxLavador = await buildContextLavadorConversacional(message, empresaId);
      if (ctxLavador) return chatCompletion(message, ctxLavador, undefined, await historicoRecente(from));
    }

    // Cartão-resumo só pra mensagem curta ("Lucas", "lucas hoje")
    if (!pedeOrdens && message.trim().split(/\s+/).length <= 3) {
      const lavadorResponse = await handleLavadorEspecifico(message, empresaId);
      if (lavadorResponse) return lavadorResponse;
    }

    // Só constrói o contexto pesado quando vai para a IA
    // Se a mensagem menciona uma data passada específica, enriquecer o contexto com dados daquele dia
    const dataReferenciada = parseDateFromMessage(message);
    const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
    const [ctxDia, ctxExtra, historico, memorias, ctxPlaca] = await Promise.all([
      contextoDoDiaCache(empresaId),
      dataReferenciada && dataReferenciada < hoje ? buildContextForDate(empresaId, dataReferenciada) : Promise.resolve(''),
      historicoRecente(from),
      memoriasParaPrompt(from, empresaId),
      fichaDaPlaca(message, empresaId, user),
    ]);
    const dailyContext = `HOJE: ${hojeExtenso()}\n\n` + ctxDia + ctxExtra + ctxPlaca;

    let confirmacao: string | null = null;
    const { resposta, falhas } = await chatCompletionComFerramentas(
      message,
      dailyContext,
      [...FERRAMENTAS, ...FERRAMENTAS_GESTAO, ...FERRAMENTAS_ACAO, FERRAMENTA_LEMBRAR],
      async (nome, args) => {
        if (nome === 'lembrar') return executarLembrar(args, { jid: from, empresaId });
        if (nome in PERMISSAO_ACAO) {
          const r = await prepararAcao(nome, args, from, empresaId, user);
          if (r.confirmacao) confirmacao = r.confirmacao;
          return r.paraIA;
        }
        return (await executarFerramentaGestao(nome, args, empresaId, user)) ?? executarFerramenta(nome, args, { empresaId, user });
      },
      { historico, promptExtra: REGRA_ACOES + memorias }
    );

    if (falhas.length > 0) {
      registrarEvento('TOOL_FALHA', `Ferramenta(s) falharam: ${falhas.join(', ')} — pergunta: "${message.slice(0, 100)}"`, { empresaId, from }).catch(() => {});
    }

    // Ação preparada: a pergunta de confirmação é fixa, não sai da IA
    if (confirmacao) return confirmacao;
    return resposta || '❌ Não consegui montar uma resposta agora. Tenta reformular?';

  } catch (error) {
    console.error('[WhatsApp] Erro ao processar mensagem:', error);
    const { texto, contexto } = formatarErro(error, { from, mensagemUsuario: message });
    registrarEvento('ERRO_USUARIO', texto, contexto).catch(() => {});
    return '❌ Desculpe, ocorreu um erro. Tente novamente.';
  }
}

// ==========================================
// IA PARA LAVADOR E FUNCIONÁRIO
// ==========================================
// Antes, qualquer coisa fora dos comandos exatos virava "Não entendi". Agora a pergunta
// livre vai pra IA com os dados que ESSA pessoa pode ver e a conversa recente.

const NAO_ENTENDI = `Não entendi, não. 😅 Manda *ajuda* pra ver o que eu consigo fazer por você!`;

function hojeExtenso(): string {
  const d = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
  return `${d} (${getTodayStrBRT()})`;
}

/** Tira as molduras (━━━) e emojis de número dos relatórios prontos antes de mandar pra IA. */
function relatorioParaContexto(texto: string, max = 1500): string {
  const limpo = texto.replace(/^━+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return limpo.length > max ? limpo.slice(0, max) + '…' : limpo;
}

// Lavador perguntando da empresa (faturamento, caixa, lucro): resposta fixa, sem IA.
// A IA confundia com o "Faturamento" do próprio status dele e respondia um número.
const PERGUNTA_DA_EMPRESA = /\b(empresa|loja|caixa|lucro|faturou|faturamos|faturaram|faturamento\s+(?:total|geral|da|do))\b/i;

// ── Ferramentas de gestão da IA (Fase 3a) ────────────────────────────────────
// Os comandos que já existem, expostos pra IA chamar quando a pessoa pergunta do jeito
// dela. Só leitura. Cada uma exige a mesma permissão do comando equivalente.

const PERMISSAO_FERRAMENTA: Record<string, string> = {
  caixaDoDia: 'ver_financeiro', fechamentoCaixa: 'ver_financeiro', saidasCaixa: 'ver_financeiro',
  comissoesEmAberto: 'ver_financeiro', valesLavador: 'ver_financeiro', faturamentoLavadores: 'ver_financeiro',
  contasAPagar: 'ver_financeiro', solicitacoesLocaliza: 'gerenciar_ordens', equipe: 'gerenciar_funcionarios',
  localizaDisponivel: 'ver_financeiro', localizaPagamentos: 'ver_financeiro',
};

const FERRAMENTAS_GESTAO: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'caixaDoDia', description: 'Caixa de hoje: entradas, saídas, saldo e últimas saídas.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'fechamentoCaixa', description: 'Fechamento de caixa de um dia: valores digitados x computados, diferença, observações.', parameters: { type: 'object', properties: { data: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['data'] } } },
  { type: 'function', function: { name: 'saidasCaixa', description: 'Saídas (despesas) do caixa num período, uma por uma.', parameters: { type: 'object', properties: { inicio: { type: 'string', description: 'YYYY-MM-DD' }, fim: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['inicio', 'fim'] } } },
  { type: 'function', function: { name: 'comissoesEmAberto', description: 'Comissões ainda não pagas (quanto a empresa deve) — de todos os lavadores ou de um.', parameters: { type: 'object', properties: { lavador: { type: 'string', description: 'Nome do lavador (opcional)' } } } } },
  { type: 'function', function: { name: 'valesLavador', description: 'Vales/adiantamentos pendentes de um lavador.', parameters: { type: 'object', properties: { lavador: { type: 'string' } }, required: ['lavador'] } } },
  { type: 'function', function: { name: 'faturamentoLavadores', description: 'Faturamento e ordens por lavador (semana e mês, ou período em texto como "15 dias atrás", "semana passada").', parameters: { type: 'object', properties: { lavador: { type: 'string', description: 'opcional' }, periodo: { type: 'string', description: 'opcional, em português' } } } } },
  { type: 'function', function: { name: 'contasAPagar', description: 'Contas a pagar pendentes: atrasadas e as que vencem nos próximos dias.', parameters: { type: 'object', properties: { dias: { type: 'number', description: 'Janela à frente, padrão 7' } } } } },
  { type: 'function', function: { name: 'solicitacoesLocaliza', description: 'Carros pedidos pela Localiza por e-mail esperando alguém aceitar.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'localizaDisponivel', description: 'Portal Localiza: quanto tem disponível para faturar (carros que a Localiza fechou esperando nossa nota centralizada), por agência, da última leitura do portal.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'localizaPagamentos', description: 'Portal Localiza: notas enviadas à Localiza, quais estão a receber e quais foram pagas (valor da nota, recebido, data). Use só quando perguntarem de pagamento/recebimento da Localiza.', parameters: { type: 'object', properties: { dias: { type: 'number', description: 'Janela de pagas, padrão 30' } } } } },
  { type: 'function', function: { name: 'equipe', description: 'Lavadores ativos da empresa e como estão hoje.', parameters: { type: 'object', properties: {} } } },
];

/**
 * Portal Localiza sem IA (resposta na hora, da última leitura do robô):
 * placa sozinha da Localiza → situação; "disponível pra faturar" e "o que a Localiza pagou".
 */
async function respostaPortalLocaliza(message: string, empresaId: string, user: WhatsAppUser): Promise<string | null> {
  try {
    const placa = somentePlaca(message);
    if (placa) return podeConsultarPlaca(user) ? respostaPlacaLocaliza(placa, empresaId, hasPermission(user, 'ver_financeiro')) : null;
    if (!hasPermission(user, 'ver_financeiro') || message.length > 160) return null;
    if (PERGUNTA_PAGAMENTOS.test(message)) return respostaPagamentos(empresaId);
    if (PERGUNTA_DISPONIVEL.test(message)) return respostaDisponivel(empresaId);
  } catch (err) {
    console.error('[WhatsApp] consulta do portal Localiza falhou:', err);
  }
  return null;
}

function ferramentasGestaoPara(user: WhatsAppUser): ChatCompletionTool[] {
  return FERRAMENTAS_GESTAO.filter(f => hasPermission(user, PERMISSAO_FERRAMENTA[f.function?.name ?? ''] ?? ''));
}

function diaBRT(ymd: string): { start: Date; end: Date } | null {
  return /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? getDateRangeBRT(ymd) : null;
}

async function executarFerramentaGestao(nome: string, args: any, empresaId: string, user: WhatsAppUser): Promise<string | null> {
  if (!(nome in PERMISSAO_FERRAMENTA)) return null; // não é daqui
  if (!hasPermission(user, PERMISSAO_FERRAMENTA[nome])) return 'O usuário não tem permissão pra ver isso.';
  const txt = (r: string) => relatorioParaContexto(r, 2000);

  switch (nome) {
    case 'caixaDoDia': return txt(await handleCaixaCommand(empresaId));
    case 'fechamentoCaixa': {
      if (!diaBRT(String(args.data ?? ''))) return 'Data inválida.';
      return txt(await handleFechamentoCaixa(empresaId, new Date(`${args.data}T12:00:00`)));
    }
    case 'saidasCaixa': {
      const ini = diaBRT(String(args.inicio ?? '')), fim = diaBRT(String(args.fim || args.inicio || ''));
      if (!ini || !fim) return 'Período inválido.';
      return txt(await handleSaidasDetalhadas(ini.start, fim.end, empresaId));
    }
    case 'comissoesEmAberto': return txt(await handleComissoesEmAberto(args.lavador ? String(args.lavador).toLowerCase() : null, empresaId));
    case 'valesLavador': return txt(await handleValesLavador(String(args.lavador ?? '').toLowerCase(), empresaId));
    case 'faturamentoLavadores': {
      const texto = [args.lavador, args.periodo].filter(Boolean).join(' ').trim();
      return txt(await handleFaturamentoCommand(empresaId, texto || undefined));
    }
    case 'contasAPagar': {
      const dias = Math.min(Math.max(Number(args.dias) || 7, 1), 60);
      const ate = getDateRangeBRT(getTodayStrBRT()).end.getTime() + dias * 86400000;
      const contas = await prisma.contaPagar.findMany({
        where: { empresaId, status: 'PENDENTE', vencimento: { lte: new Date(ate) } },
        orderBy: { vencimento: 'asc' }, take: 30,
      });
      if (!contas.length) return `Nenhuma conta pendente vencendo nos próximos ${dias} dias.`;
      const hoje = getDateRangeBRT(getTodayStrBRT()).start;
      const total = contas.reduce((s, c) => s + c.valor, 0);
      return `${contas.length} conta(s) pendente(s) até ${dias} dias. Total R$ ${fmtValor(total)}.\n` + contas.map(c =>
        `• ${c.descricao}${c.fornecedorNome ? ` (${c.fornecedorNome})` : ''} — R$ ${fmtValor(c.valor)} — vence ${c.vencimento.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}${c.vencimento < hoje ? ' · ATRASADA' : ''}`
      ).join('\n');
    }
    case 'solicitacoesLocaliza': {
      const emp = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { usuarioId: true } });
      if (!emp) return 'Empresa não encontrada.';
      const sols = await prisma.solicitacaoLavagem.findMany({
        where: { usuarioId: emp.usuarioId, status: 'PENDENTE' }, orderBy: { createdAt: 'asc' }, take: 30,
      });
      if (!sols.length) return 'Nenhuma solicitação da Localiza esperando aceite.';
      return `${sols.length} solicitação(ões) esperando aceite (aceitar é pelo sistema, no index):\n` + sols.map(x =>
        `• Nº ${x.numero} — ${x.placa}${x.tipo ? ` — ${x.tipo}` : ''}${x.precoTexto || x.preco ? ` — ${x.precoTexto ?? `R$ ${fmtValor(x.preco!)}`}` : ''}${x.agencia ? ` — ${x.agencia}` : ''} — chegou ${x.createdAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
      ).join('\n');
    }
    case 'equipe': return txt(await handleLavadoresCommand(empresaId));
    case 'localizaDisponivel': return txt(await respostaDisponivel(empresaId));
    case 'localizaPagamentos': return txt(await respostaPagamentos(empresaId, Number(args.dias) > 0 ? Math.min(Number(args.dias), 120) : 30));
  }
  return null;
}

// ── Ações da IA com confirmação (Fase 3b) ────────────────────────────────────
// A ferramenta só PREPARA: guarda o pedido e a pessoa recebe um resumo fixo pra
// responder "sim". Nada muda no banco antes disso. Na confirmação a permissão é
// conferida de novo.

type AcaoPendente =
  | { tipo: 'pix'; empresaId: string; numero: number }
  | { tipo: 'pagarConta'; empresaId: string; contaId: string; valorPago: number; forma: string; pagaEm: string; lancarCaixa: boolean };

const acoesPendentes = new EstadoPersistente<AcaoPendente>('acaoPendente', 5 * 60_000);

const PERMISSAO_ACAO: Record<string, string> = {
  gerarPixOrdem: 'gerenciar_ordens',
  pagarConta: 'ver_financeiro',
};

const FORMAS_CONTA = ['PIX', 'DINHEIRO', 'CARTAO', 'BOLETO', 'TRANSFERENCIA'];
// FormaPagamento do caixa do Lina Wash só tem DINHEIRO | PIX | CARTAO | NFE | NA (igual ao backend)
const FORMA_CONTA_NO_CAIXA: Record<string, 'PIX' | 'DINHEIRO' | 'CARTAO' | 'NA'> = {
  PIX: 'PIX', DINHEIRO: 'DINHEIRO', CARTAO: 'CARTAO', BOLETO: 'NA', TRANSFERENCIA: 'PIX',
};

const FERRAMENTAS_ACAO: ChatCompletionTool[] = [
  { type: 'function', function: { name: 'gerarPixOrdem', description: 'Gera o QR Code PIX de uma ordem aberta e manda aqui no WhatsApp. O sistema pede "sim" antes.', parameters: { type: 'object', properties: { numero: { type: 'number', description: 'Número da ordem' } }, required: ['numero'] } } },
  { type: 'function', function: { name: 'pagarConta', description: 'Marca uma conta a pagar cadastrada como paga (e lança a saída no caixa). O sistema pede "sim" antes.', parameters: { type: 'object', properties: {
    conta: { type: 'string', description: 'Descrição ou fornecedor da conta, como a pessoa falou' },
    valorPago: { type: 'number', description: 'Só se a pessoa disser um valor diferente do da conta' },
    formaPagamento: { type: 'string', enum: FORMAS_CONTA },
    pagaEm: { type: 'string', description: 'YYYY-MM-DD; padrão hoje' },
    lancarCaixa: { type: 'boolean', description: 'Lançar saída no caixa; padrão sim' },
  }, required: ['conta'] } } },
];

const REGRA_ACOES =
  `\n\nAÇÕES: pediu PIX de uma ordem ou disse que pagou/quer dar baixa numa conta → chame JÁ a ferramenta (gerarPixOrdem / pagarConta), sem perguntar "posso?".` +
  ` A ferramenta não executa nada: o sistema mostra o resumo e pede o "sim" da pessoa. Nunca diga que já gerou ou já pagou.` +
  ` Só pergunte antes quando faltar o essencial (número da ordem, qual conta).`;

/** A mensagem fala em pagar uma conta que está cadastrada e pendente em Contas a Pagar? */
async function falaDeContaCadastrada(message: string, empresaId: string): Promise<boolean> {
  if (!/\b(paguei|pago|paga|pagamos|quitei|baixa)\b/i.test(message)) return false;
  const pendentes = await prisma.contaPagar.findMany({ where: { empresaId, status: 'PENDENTE' }, select: { descricao: true, fornecedorNome: true } });
  if (!pendentes.length) return false;
  const msg = ` ${semAcento(message).replace(/[^a-z0-9]+/g, ' ')} `;
  return pendentes.some(c => semAcento(`${c.descricao} ${c.fornecedorNome ?? ''}`)
    .split(/[^a-z0-9]+/)
    .some(p => p.length > 3 && !['conta', 'contas', 'mensal', 'pagar'].includes(p) && msg.includes(` ${p} `)));
}

function ferramentasAcaoPara(user: WhatsAppUser): ChatCompletionTool[] {
  return FERRAMENTAS_ACAO.filter(f => hasPermission(user, PERMISSAO_ACAO[f.function?.name ?? ''] ?? ''));
}

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const diaParaDate = (dia: string) => new Date(`${dia.slice(0, 10)}T12:00:00.000Z`);
const dateParaDia = (d: Date) => d.toISOString().slice(0, 10);
const diaBR = (dia: string) => dia.split('-').reverse().slice(0, 2).join('/');
const semAcento = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Próximo vencimento de uma conta mensal (mesma regra do backend: dia limitado ao fim do mês). */
function proximoVencimentoMensal(atual: Date, diaMensal: number): string {
  const [ano, mes] = dateParaDia(atual).split('-').map(Number);
  const pAno = mes === 12 ? ano + 1 : ano, pMes = mes === 12 ? 1 : mes + 1;
  const dia = Math.min(Math.max(1, diaMensal), new Date(Date.UTC(pAno, pMes, 0)).getUTCDate());
  return `${pAno}-${String(pMes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

const RODAPE_CONFIRMA = `\n\nResponde *sim* pra confirmar ou *não* pra cancelar.`;

async function prepararAcao(
  nome: string, args: any, from: string, empresaId: string, user: WhatsAppUser,
): Promise<{ paraIA: string; confirmacao?: string }> {
  if (!hasPermission(user, PERMISSAO_ACAO[nome])) return { paraIA: 'O usuário não tem permissão pra isso.' };

  if (nome === 'gerarPixOrdem') {
    const numero = parseInt(String(args.numero ?? '').replace(/\D/g, ''));
    if (!numero) return { paraIA: 'Qual o número da ordem? Pergunte à pessoa.' };
    const ordem = await prisma.ordemServico.findFirst({
      where: { empresaId, numeroOrdem: numero },
      include: { cliente: { select: { nome: true } }, veiculo: { select: { modelo: true, placa: true } } },
    });
    if (!ordem) return { paraIA: `A ordem #${numero} não existe nessa empresa.` };
    if (!['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'].includes(ordem.status)) {
      return { paraIA: `A ordem #${numero} não está aberta (status ${ordem.status}); não dá pra gerar PIX.` };
    }
    acoesPendentes.set(from, { tipo: 'pix', empresaId, numero });
    const veiculo = ordem.veiculo ? ` · ${(ordem.veiculo.modelo ?? '').toUpperCase()} ${ordem.veiculo.placa ?? ''}`.trimEnd() : '';
    return {
      paraIA: 'Preparado. O sistema vai pedir a confirmação.',
      confirmacao: `💳 Gerar o PIX da ordem *#${numero}*?\n\n👤 ${ordem.cliente.nome}${veiculo}\n💰 *${brl(ordem.valorTotal)}*` + RODAPE_CONFIRMA,
    };
  }

  if (nome === 'pagarConta') {
    const pendentes = await prisma.contaPagar.findMany({ where: { empresaId, status: 'PENDENTE' }, orderBy: { vencimento: 'asc' } });
    if (!pendentes.length) return { paraIA: 'Essa empresa não tem nenhuma conta a pagar pendente.' };
    const busca = semAcento(String(args.conta ?? ''));
    const palavras = busca.split(/\s+/).filter(p => p.length > 2 && !['conta', 'contas', 'pagar', 'paga', 'pago'].includes(p));
    const achadas = palavras.length
      ? pendentes.filter(c => { const alvo = semAcento(`${c.descricao} ${c.fornecedorNome ?? ''}`); return palavras.every(p => alvo.includes(p)); })
      : [];
    const lista = (cs: typeof pendentes) => cs.slice(0, 15).map(c => `• ${c.descricao}${c.fornecedorNome ? ` (${c.fornecedorNome})` : ''} — ${brl(c.valor)} — vence ${diaBR(dateParaDia(c.vencimento))}`).join('\n');
    if (!achadas.length) return { paraIA: `Nenhuma conta pendente bate com "${args.conta}". Pendentes:\n${lista(pendentes)}\nPergunte qual delas.` };
    if (achadas.length > 1) return { paraIA: `Mais de uma conta bate com "${args.conta}":\n${lista(achadas)}\nPergunte qual delas.` };

    const conta = achadas[0];
    const valorPago = args.valorPago !== undefined && isFinite(Number(args.valorPago)) && Number(args.valorPago) >= 0 ? Number(args.valorPago) : conta.valor;
    const forma = FORMAS_CONTA.includes(String(args.formaPagamento ?? '').toUpperCase()) ? String(args.formaPagamento).toUpperCase() : 'PIX';
    const hoje = getTodayStrBRT();
    const pagaEm = /^\d{4}-\d{2}-\d{2}$/.test(String(args.pagaEm ?? '')) && args.pagaEm <= hoje ? String(args.pagaEm) : hoje;
    const lc = await prisma.empresaSistema.findFirst({ where: { empresaId, sistema: 'lina-center', ativo: true }, select: { id: true } });
    const lancarCaixa = args.lancarCaixa !== false && !lc && valorPago > 0;

    acoesPendentes.set(from, { tipo: 'pagarConta', empresaId, contaId: conta.id, valorPago: Math.round(valorPago * 100) / 100, forma, pagaEm, lancarCaixa });
    const linhas = [
      `🧾 Marcar como *paga*?
`,
      `${conta.descricao}${conta.fornecedorNome ? ` (${conta.fornecedorNome})` : ''}`,
      `💰 *${brl(valorPago)}*${valorPago !== conta.valor ? ` (conta de ${brl(conta.valor)})` : ''} · ${forma}`,
      `📅 Paga em ${pagaEm === hoje ? 'hoje' : diaBR(pagaEm)} · vencimento ${diaBR(dateParaDia(conta.vencimento))}`,
      lancarCaixa ? `📒 Lança a saída no caixa` : (lc ? '' : `📒 Sem lançar no caixa`),
      conta.tipo === 'MENSAL' && conta.diaMensal ? `🔁 Mensal: a do mês que vem fica pra ${diaBR(proximoVencimentoMensal(conta.vencimento, conta.diaMensal))}` : '',
    ].filter(Boolean);
    return { paraIA: 'Preparado. O sistema vai pedir a confirmação.', confirmacao: linhas.join('\n') + RODAPE_CONFIRMA };
  }

  return { paraIA: 'Ação desconhecida.' };
}

const RE_SIM = /^(sim|s|pode|confirm[oa]|ok|isso|manda|bora|claro|positivo)\b/i;
const RE_NAO = /^(n[aã]o|n|cancela|cancelar|deixa)\b/i;

/** Resposta a uma ação preparada. null = não tinha ação, ou a pessoa mudou de assunto. */
async function tratarConfirmacaoAcao(from: string, message: string, user: WhatsAppUser): Promise<string | null> {
  const acao = acoesPendentes.get(from);
  if (!acao) return null;
  const t = message.trim();
  acoesPendentes.delete(from);

  if (RE_NAO.test(t)) {
    // "não, é a de luz" → cancela e deixa a IA seguir com a correção
    return t.replace(RE_NAO, '').replace(/^[\s,.!]+/, '').length > 2 ? null : 'Ok, cancelei. 👍';
  }
  if (!RE_SIM.test(t) || t.length > 40) return null; // mudou de assunto: a ação cai

  const empresaOk = user.type === 'admin' ? !!user.empresas?.some(e => e.id === acao.empresaId) : user.empresaId === acao.empresaId;
  const perm = acao.tipo === 'pix' ? PERMISSAO_ACAO.gerarPixOrdem : PERMISSAO_ACAO.pagarConta;
  if (!empresaOk || !hasPermission(user, perm)) return getPermissionDeniedMessage();

  if (acao.tipo === 'pix') return handlePixOrdem(acao.numero, acao.empresaId, from, user, false);

  try {
    const r = await pagarContaPeloBot(acao, user);
    contextoCache.delete(acao.empresaId);
    return `✅ Conta *${r.descricao}* marcada como paga (${brl(acao.valorPago)}).` +
      (r.caixaLancado ? '\n📒 Saída lançada no caixa.' : '') +
      (r.proxima ? `\n🔁 A do mês que vem já está cadastrada pra ${diaBR(r.proxima)}.` : '');
  } catch (e: any) {
    if (e?.message === 'JA_PAGA') return 'Essa conta já tinha sido paga. Nada mudou.';
    console.error('[WhatsApp] pagar conta:', e);
    return '❌ Não consegui marcar a conta como paga. Tenta pelo sistema.';
  }
}

/** Mesmo efeito do POST /api/contas-pagar/:id/pagar do backend. */
async function pagarContaPeloBot(
  acao: Extract<AcaoPendente, { tipo: 'pagarConta' }>, user: WhatsAppUser,
): Promise<{ descricao: string; caixaLancado: boolean; proxima: string | null }> {
  const { empresaId } = acao;
  const conta = await prisma.contaPagar.findFirst({ where: { id: acao.contaId, empresaId } });
  if (!conta || conta.status === 'PAGA') throw new Error('JA_PAGA');

  return prisma.$transaction(async (tx) => {
    let caixaRegistroId: string | null = null;
    if (acao.lancarCaixa) {
      let fornecedorId: string | undefined;
      if (conta.fornecedorNome) {
        const f = await tx.fornecedor.findFirst({ where: { nome: conta.fornecedorNome, empresaId } })
          || await tx.fornecedor.create({ data: { nome: conta.fornecedorNome, empresaId } });
        fornecedorId = f.id;
      }
      const reg = await tx.caixaRegistro.create({
        data: {
          empresaId,
          tipo: 'SAIDA',
          valor: acao.valorPago,
          formaPagamento: FORMA_CONTA_NO_CAIXA[acao.forma],
          descricao: `[Contas] ${conta.descricao}`,
          categoriaGasto: 'Contas',
          fornecedorId,
          origem: 'contas-pagar',
          lancadoPor: user.nome ? `${user.nome} (WhatsApp)` : 'WhatsApp',
          data: acao.pagaEm === getTodayStrBRT() ? new Date() : diaParaDate(acao.pagaEm),
        },
      });
      caixaRegistroId = reg.id;
    }

    // Só marca se ainda estiver pendente (alguém pagou pelo sistema nesse meio-tempo)
    const marcada = await tx.contaPagar.updateMany({
      where: { id: conta.id, status: 'PENDENTE' },
      data: { status: 'PAGA', pagaEm: diaParaDate(acao.pagaEm), valorPago: acao.valorPago, formaPagamento: acao.forma, caixaRegistroId },
    });
    if (marcada.count === 0) throw new Error('JA_PAGA');

    let proxima: string | null = null;
    if (conta.tipo === 'MENSAL' && conta.diaMensal) {
      proxima = proximoVencimentoMensal(conta.vencimento, conta.diaMensal);
      await tx.contaPagar.create({
        data: {
          empresaId,
          descricao: conta.descricao,
          valor: conta.valor,
          vencimento: diaParaDate(proxima),
          tipo: 'MENSAL',
          diaMensal: conta.diaMensal,
          fornecedorNome: conta.fornecedorNome,
          lembrarDiasAntes: conta.lembrarDiasAntes,
          criadoPor: conta.criadoPor,
        },
      });
    }
    return { descricao: conta.descricao, caixaLancado: !!caixaRegistroId, proxima };
  }, { timeout: 30000 });
}

const DUVIDA_SISTEMA = /\b(como\s+(funciona|fa[çc]o|faz|fazer|uso|usa)|o\s+que\s+(é|e|significa)|onde\s+(fica|vejo|acho|est[aá])|pra\s+que\s+serve|por\s*que)\b/i;

const PEDE_ORDENS =/\b(ordens?|os|carros?|ve[ií]culos?|placas?|motos?|localiza|r\$|reais|quais|quantos|lista|mostra|cancelad[ao]s?|reabr|volt[ae]r?|troca[r]?)\b|\d{2,}/i;

/**
 * Mensagem com placa ("TZG6D10", "verifica a placa ABC-1234") → a ficha do veículo já vai no
 * contexto, sem depender da IA lembrar de chamar consultarPlaca (com a placa sozinha ela às vezes não chama).
 */
async function fichaDaPlaca(message: string, empresaId: string, user: WhatsAppUser): Promise<string> {
  const placa = extrairPlaca(message);
  if (!placa || !podeConsultarPlaca(user)) return '';
  try {
    const ficha = await consultarPlacaImpl(placa, empresaId, hasPermission(user, 'ver_financeiro'));
    return `\n\n=== PLACA ${placa} (a mensagem cita essa placa — responda com base nisto) ===\n${relatorioParaContexto(ficha, 2000)}\n`;
  } catch (err) {
    console.error('[WhatsApp] ficha da placa falhou:', err);
    return '';
  }
}

async function responderLavadorComIA(
  from: string, message: string, empresaId: string, lavadorId: string, feats: string[],
): Promise<string> {
  if (PERGUNTA_DA_EMPRESA.test(message) && !/\b(eu|meu|minha|minhas|meus)\b/i.test(message)) {
    return 'Os números da empresa ficam com o gestor 😉 Mas posso te mostrar os seus: manda *status* ou *comissoes*.';
  }
  try {
    const podeStatus = feats.includes('meu_status');
    const podeComissoes = feats.includes('minhas_comissoes');
    const [lav, status, comissoes, historico, memorias] = await Promise.all([
      prisma.lavador.findUnique({ where: { id: lavadorId }, select: { nome: true } }),
      podeStatus ? handleStatusLavador(lavadorId, empresaId) : Promise.resolve(''),
      podeComissoes ? handleComissoesLavador(lavadorId, empresaId) : Promise.resolve(''),
      historicoRecente(from),
      memoriasParaPrompt(from, empresaId),
    ]);

    const partes = [`HOJE: ${hojeExtenso()}`, `QUEM ESTÁ FALANDO: ${lav?.nome ?? 'lavador'}`];
    if (podeStatus) partes.push(`STATUS DELE(A) — HOJE E MÊS (valores = só as ordens dele(a), não da empresa):\n${relatorioParaContexto(status.replace(/Faturamento:/g, 'Valor das ordens dele(a):'))}`);
    if (podeComissoes) partes.push(`COMISSÕES EM ABERTO DELE(A):\n${relatorioParaContexto(comissoes)}`);
    const { text: menu } = buildMenuLavador(feats);
    partes.push(`MENU DELE(A) (pode responder com o número ou o comando: status, comissoes, link, reportar):\n${relatorioParaContexto(menu, 400)}`);

    const promptExtra =
      `\n\nQUEM É A PESSOA: um(a) lavador(a) da equipe, falando pelo próprio WhatsApp.` +
      `\n- Você NÃO tem nenhum dado da empresa: faturamento, caixa, total de carros da loja ou números de outros lavadores. Se pedir qualquer um deles, diga só que essa informação fica com o gestor — sem número nenhum na resposta (nem R$ 0, nem o valor dele(a) no lugar).` +
      `\n- Pergunta sem período ("quantos carros eu lavei?") = responda hoje E o mês atual.` +
      (podeStatus ? `\n- Pra períodos fora de hoje/mês atual, use a ferramenta minhasOrdens.` : `\n- Essa pessoa não tem acesso ao próprio status por aqui; se pedir, diga que o gestor precisa liberar.`) +
      `\n- Se o pedido for algo que um comando resolve (reportar avaria, link do portal), diga qual comando mandar.` +
      `\n- Se a mensagem não for uma pergunta (ex.: lista de valores, recado solto), pergunte o que ela quer fazer, sem inventar.` +
      memorias;

    const { resposta } = await chatCompletionComFerramentas(
      message, partes.join('\n\n'),
      [...(podeStatus ? FERRAMENTAS_LAVADOR : []), FERRAMENTA_LEMBRAR],
      (nome, args) => nome === 'lembrar'
        ? executarLembrar(args, { jid: from, empresaId })
        : executarFerramentaLavador(nome, args, { empresaId, lavadorId }),
      { historico, promptExtra },
    );
    return resposta || NAO_ENTENDI;
  } catch (err) {
    console.error('[WhatsApp] IA do lavador falhou:', err);
    return NAO_ENTENDI;
  }
}

async function responderFuncionarioComIA(
  from: string, message: string, user: WhatsAppUser, empresaId: string,
): Promise<string> {
  try {
    const perms = user.botFeatures ?? user.permissoes ?? [];
    const podeFinanceiro = hasPermission(user, 'ver_financeiro');
    const partes = [`HOJE: ${hojeExtenso()}`, `QUEM ESTÁ FALANDO: ${user.nome ?? 'funcionário'}`];

    if (podeFinanceiro) {
      const dataReferenciada = parseDateFromMessage(message);
      const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
      const [ctxDia, ctxExtra] = await Promise.all([
        contextoDoDiaCache(empresaId),
        dataReferenciada && dataReferenciada < hoje ? buildContextForDate(empresaId, dataReferenciada) : Promise.resolve(''),
      ]);
      partes.push(ctxDia);
      if (ctxExtra) partes.push(ctxExtra);
    }
    partes.push(`COMANDOS QUE ELE(A) PODE MANDAR:\n${relatorioParaContexto(buildMenuFuncionario(perms), 600)}`);

    const ferramentas = FERRAMENTAS.filter(f => {
      const n = f.function?.name;
      if (n === 'buscarCliente') return hasPermission(user, 'gerenciar_clientes');
      if (n === 'buscarOrdens' || n === 'detalheOrdem' || n === 'consultarPlaca') return podeConsultarPlaca(user);
      return true;
    });
    const ctxPlaca = await fichaDaPlaca(message, empresaId, user);
    if (ctxPlaca) partes.push(ctxPlaca.trim());

    const promptExtra =
      `\n\nQUEM É A PESSOA: um(a) funcionário(a) da empresa, com acesso limitado pelo cargo.` +
      (podeFinanceiro ? '' : `\n- Essa pessoa NÃO vê faturamento, caixa nem valores da empresa. Se pedir, diga com leveza que precisa de permissão do administrador — nunca estime nada.`) +
      `\n- Se o pedido for algo que um dos comandos resolve, diga qual comando mandar.` +
      `\n- Se a mensagem não for uma pergunta (ex.: lista de valores, recado solto), pergunte o que ela quer fazer, sem inventar.` +
      await memoriasParaPrompt(from, empresaId);

    const acoes = ferramentasAcaoPara(user);
    let confirmacao: string | null = null;
    const { resposta } = await chatCompletionComFerramentas(
      message, partes.join('\n\n'), [...ferramentas, ...ferramentasGestaoPara(user), ...acoes, FERRAMENTA_LEMBRAR],
      async (nome, args) => {
        if (nome === 'lembrar') return executarLembrar(args, { jid: from, empresaId });
        if (nome in PERMISSAO_ACAO) {
          const r = await prepararAcao(nome, args, from, empresaId, user);
          if (r.confirmacao) confirmacao = r.confirmacao;
          return r.paraIA;
        }
        return (await executarFerramentaGestao(nome, args, empresaId, user)) ?? executarFerramenta(nome, args, { empresaId, user });
      },
      { historico: await historicoRecente(from), promptExtra: (acoes.length ? REGRA_ACOES : '') + promptExtra },
    );
    if (confirmacao) return confirmacao;
    return resposta || NAO_ENTENDI;
  } catch (err) {
    console.error('[WhatsApp] IA do funcionário falhou:', err);
    return NAO_ENTENDI;
  }
}

const NUM_EMOJIS = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];

function buildEmpresaMenu(empresas: Array<{ id: string; nome: string }>, header: string): string {
  const lista = empresas.map((e, i) => `${NUM_EMOJIS[i] ?? `${i+1}.`} *${e.nome}*`).join('\n');
  return `${header}\n\n${lista}\n\n_Responda com o número._`;
}

// ==========================================
// PARSING DE DATA
// ==========================================

const DIAS_SEMANA = ['domingo','segunda','terça','quarta','quinta','sexta','sábado','sabado','terca'];

function parseDateFromMessage(message: string): Date | null {
  const msg = message.toLowerCase();

  if (/antes\s+de\s+ontem|anteontem/i.test(msg)) {
    const d = new Date(); d.setDate(d.getDate() - 2); d.setHours(0,0,0,0); return d;
  }
  if (/\bontem\b/.test(msg)) {
    const d = new Date(); d.setDate(d.getDate() - 1); d.setHours(0,0,0,0); return d;
  }
  if (/\bhoje\b/.test(msg)) {
    const d = new Date(); d.setHours(0,0,0,0); return d;
  }

  // Dia da semana passado: "sábado passado", "última sexta", "segunda passada", etc.
  const diasMap: Record<string, number> = {
    'domingo': 0, 'segunda': 1, 'terca': 2, 'quarta': 3,
    'quinta': 4, 'sexta': 5, 'sabado': 6,
  };
  const diaPassadoMatch = msg.match(
    /\b(domingo|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado)\b.{0,25}?\b(passad[oa]|[uú]ltim[oa])\b|\b([uú]ltim[oa])\b.{0,15}?\b(domingo|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado)\b/i
  );
  if (diaPassadoMatch) {
    const diaRaw = (diaPassadoMatch[1] || diaPassadoMatch[4] || '')
      .toLowerCase().replace(/[áà]/g, 'a').replace(/ç/g, 'c').replace(/ã/g, 'a');
    const targetDay = diasMap[diaRaw];
    if (targetDay !== undefined) {
      const currentDay = new Date().getDay();
      let daysBack = currentDay - targetDay;
      if (daysBack <= 0) daysBack += 7;
      const d = new Date(); d.setDate(d.getDate() - daysBack); d.setHours(0,0,0,0);
      return d;
    }
  }

  // Dia da semana sozinho ("e na sexta?", "como foi sábado") = o mais recente, contando hoje
  const diaSoltoMatch = msg.match(/\b(domingo|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado)(?:-feira)?\b/i);
  if (diaSoltoMatch) {
    const diaRaw = diaSoltoMatch[1].toLowerCase().replace(/[áà]/g, 'a').replace(/ç/g, 'c');
    const targetDay = diasMap[diaRaw];
    if (targetDay !== undefined) {
      let daysBack = new Date().getDay() - targetDay;
      if (daysBack < 0) daysBack += 7;
      const d = new Date(); d.setDate(d.getDate() - daysBack); d.setHours(0,0,0,0);
      return d;
    }
  }

  // dd/mm ou dd/mm/yy ou dd/mm/yyyy
  const m = msg.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (m) {
    const day = parseInt(m[1]);
    const month = parseInt(m[2]) - 1;
    const rawYear = m[3];
    const year = rawYear
      ? (rawYear.length === 2 ? 2000 + parseInt(rawYear) : parseInt(rawYear))
      : new Date().getFullYear();
    const d = new Date(year, month, day);
    if (!isNaN(d.getTime())) { d.setHours(0,0,0,0); return d; }
  }

  return null;
}

/**
 * Detecta uma expressão de período em linguagem natural dentro do texto e calcula o intervalo.
 * Suporta: "N dias atrás" / "últimos N dias", "semana"/"semanal"/"esta semana"/"da semana"
 * (= últimos 7 dias corridos, não semana civil — evita ficar vazio se hoje for domingo),
 * "mês"/"mensal"/"este mês"/"do mês" (= mês civil corrente, dia 1 até o fim do mês).
 * Retorna também `resto`: o texto restante após remover a expressão encontrada — usado pra
 * extrair o nome do lavador quando período e nome vêm juntos (ex: "Felipe 15 dias atrás").
 */
function extrairPeriodoBusca(texto: string): { inicio: Date; fim: Date; label: string; resto: string } | null {
  const nMatch = texto.match(/(\d+)\s*dias?\s*atr[áa]s/i) || texto.match(/[uú]ltimos?\s+(\d+)\s*dias/i);
  if (nMatch) {
    const n = parseInt(nMatch[1], 10);
    if (n >= 1 && n <= 365) {
      const fim = new Date(); fim.setHours(23, 59, 59, 999);
      const inicio = new Date(); inicio.setDate(inicio.getDate() - (n - 1)); inicio.setHours(0, 0, 0, 0);
      return { inicio, fim, label: `últimos ${n} dias`, resto: texto.replace(nMatch[0], '').trim() };
    }
  }

  const semanaMatch = texto.match(/\bsemanal\b|\besta\s+semana\b|\bda\s+semana\b|\bsemana\b/i);
  if (semanaMatch) {
    const fim = new Date(); fim.setHours(23, 59, 59, 999);
    const inicio = new Date(); inicio.setDate(inicio.getDate() - 6); inicio.setHours(0, 0, 0, 0);
    return { inicio, fim, label: 'últimos 7 dias', resto: texto.replace(semanaMatch[0], '').trim() };
  }

  // Mês nomeado ("agosto", "do mês de agosto", "setembro de 2026") — checado ANTES do
  // "mês atual" genérico abaixo, senão "do mês" é consumido primeiro e sobra "de agosto"
  // tentando virar (erroneamente) um nome de lavador.
  const MESES: Record<string, number> = {
    janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
    julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
  };
  const mesNomeMatch = texto.match(
    /\b(?:(?:do|no|em)\s+m[eê]s\s+de\s+|m[eê]s\s+de\s+|de\s+)?(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b(?:\s*(?:de|\/)\s*(\d{4}))?/i
  );
  if (mesNomeMatch) {
    const nomeMes = mesNomeMatch[1].toLowerCase().replace('ç', 'c');
    const mesNum = MESES[nomeMes];
    const ano = mesNomeMatch[2] ? parseInt(mesNomeMatch[2], 10) : new Date().getFullYear();
    const { start, end } = getMonthRangeBRT(ano, mesNum);
    return {
      inicio: start,
      fim: end,
      label: `${mesNomeMatch[1]}${mesNomeMatch[2] ? '/' + mesNomeMatch[2] : ''}`,
      resto: texto.replace(mesNomeMatch[0], '').trim(),
    };
  }

  const mesMatch = texto.match(/\bmensal\b|\beste\s+m[eê]s\b|\bdo\s+m[eê]s\b|\bm[eê]s\b/i);
  if (mesMatch) {
    const [ano, mesNum] = getTodayStrBRT().split('-').map(Number);
    const { start, end } = getMonthRangeBRT(ano, mesNum);
    return { inicio: start, fim: end, label: 'mês atual', resto: texto.replace(mesMatch[0], '').trim() };
  }

  return null;
}

/**
 * Extrai intervalo de datas da mensagem para relatórios de período.
 * Suporta: "do dia 10/01 ao dia 15/01", "de 10/01 a 15/01",
 *          "semanal", "da semana", "mês", "N dias atrás", "últimos N dias"
 */
function parseDateRangeFromMessage(message: string): { inicio: Date; fim: Date } | null {
  const periodo = extrairPeriodoBusca(message);
  if (periodo) return { inicio: periodo.inicio, fim: periodo.fim };

  const msg = message.toLowerCase();

  // Duas datas: "10/01 ao 15/01", "de 10/01 a 15/01", "do dia 10/01 até 15/01"
  const twoDateMatch = msg.match(/(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)[\s\S]{0,20}?(?:\bao?\b|\baté\b|\ba\b)[\s\S]{0,10}?(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/);
  if (twoDateMatch) {
    const parseSingle = (s: string): Date | null => {
      const parts = s.split('/');
      const day = parseInt(parts[0]);
      const month = parseInt(parts[1]) - 1;
      const rawYear = parts[2];
      const year = rawYear
        ? (rawYear.length === 2 ? 2000 + parseInt(rawYear) : parseInt(rawYear))
        : new Date().getFullYear();
      const d = new Date(year, month, day);
      return isNaN(d.getTime()) ? null : d;
    };
    const d1 = parseSingle(twoDateMatch[1]);
    const d2 = parseSingle(twoDateMatch[2]);
    if (d1 && d2 && d1 <= d2) {
      d1.setHours(0, 0, 0, 0);
      d2.setHours(23, 59, 59, 999);
      return { inicio: d1, fim: d2 };
    }
  }

  return null;
}

function extrairNomeLavador(message: string): string | null {
  // "comissão em aberto do carlos" → "carlos"
  const m = message.match(/\b(?:do|da|de)\s+([a-záéíóúâêîôûãõç]+(?:\s+[a-záéíóúâêîôûãõç]+)?)/i);
  if (m) {
    const nome = m[1].toLowerCase();
    // Ignorar palavras que não são nomes
    if (!['comissao','comissão','aberto','abertas','mes','dia','hoje'].includes(nome)) {
      return nome;
    }
  }
  return null;
}

function nomeDiaSemana(date: Date): string {
  return ['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado'][date.getDay()];
}

function formatarMetodo(metodo: string): string {
  const map: Record<string, string> = {
    PIX: 'PIX', DINHEIRO: 'DINHEIRO', CARTAO: 'CARTÃO',
    CARTAO_CREDITO: 'CARTÃO CRÉDITO', CARTAO_DEBITO: 'CARTÃO DÉBITO',
    NFE: 'NFE/FROTA', OUTRO: 'OUTRO', PENDENTE: 'PENDENTE',
    DEBITO_FUNCIONARIO: 'DÉB. FUNCIONÁRIO', CORTESIA: 'CORTESIA',
  };
  return map[metodo] ?? metodo;
}

// ==========================================
// RELATÓRIO DETALHADO DE UM DIA
// ==========================================

/** Esta pessoa recebeu o resumo diário nas últimas 4 h? (log wa_mensagens_log, tipo resumoDiario) */
async function recebeuResumoRecente(from: string, user: { jids?: string[] }): Promise<boolean> {
  const destinos = [...new Set([from, ...(user.jids ?? [])])];
  try {
    const n = await (prisma as any).waMensagemLog.count({
      where: {
        tipo: 'resumoDiario',
        destino: { in: destinos },
        createdAt: { gte: new Date(Date.now() - 4 * 60 * 60 * 1000) },
        status: { not: 'ERRO' },
      },
    });
    return n > 0;
  } catch { return false; }
}

/** "como foi hoje?", "como tá o dia?", "como foi ontem" */
const COMO_FOI_DIA = /\bcomo\s+(foi|t[aá]|est[aá]|anda)\s+(o\s+dia|hoje|ontem|o\s+movimento)\b/i;

/**
 * Consulta de leitura para uma empresa, usada no pedido "das duas/todas".
 * Mesmo roteamento do admin com empresa escolhida, só que restrito a relatórios.
 */
async function consultaPorEmpresa(pedido: string, pedidoCmd: string, empresaId: string): Promise<string> {
  const range = parseDateRangeFromMessage(pedido);
  const date  = parseDateFromMessage(pedido);
  if (/fechament/i.test(pedido)) return handleFechamentoCaixa(empresaId, date ?? new Date());
  if (/^sa[íi]das?\b/i.test(pedido.trim())) {
    const ini = range?.inicio ?? getFixedDayRangeBRT(new Date((date ?? new Date()).getTime() - 3 * 3600000).toISOString().split('T')[0]).start;
    const fim = range?.fim ?? getFixedDayRangeBRT(new Date((date ?? new Date()).getTime() - 3 * 3600000).toISOString().split('T')[0]).end;
    return handleSaidasDetalhadas(ini, fim, empresaId);
  }
  if (/\bcaixa\b/.test(pedidoCmd)) return handleCaixaCommand(empresaId);
  if (/\blavadores?\b/.test(pedidoCmd)) return handleLavadoresCommand(empresaId);
  if (range) return handleRelatorioPeriodo(range.inicio, range.fim, empresaId);
  if (date)  return handleRelatorioData(date, empresaId);
  if (/detalh|relat[oó]rio|movimento/.test(pedidoCmd) || COMO_FOI_DIA.test(pedidoCmd)) return handleRelatorioData(new Date(), empresaId);
  return handleResumoCommand(empresaId);
}

async function handleRelatorioData(date: Date, empresaId: string): Promise<string> {
  // Janela fixa 07:00–23:59 BRT da data solicitada — funciona a qualquer hora, não só depois do resumo das 20h
  const dateStr = new Date(date.getTime() - 3 * 3600000).toISOString().split('T')[0];
  const { start: inicio, end: fim } = getFixedDayRangeBRT(dateStr);
  const ehHoje = dateStr === new Date(Date.now() - 3 * 3600000).toISOString().split('T')[0];

  const [ordens, abertas, saidas] = await Promise.all([
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: inicio, lte: fim } },
      include: {
        veiculo:  { select: { modelo: true, placa: true } },
        lavador:  { select: { nome: true, comissao: true } },
        ordemLavadores: { include: { lavador: { select: { nome: true, comissao: true } } } },
        pagamentos: { select: { metodo: true, valor: true, status: true } },
      },
      orderBy: { dataFim: 'asc' },
    }),
    // Ordens ainda no pátio (só faz sentido olhando o dia de hoje)
    ehHoje
      ? prisma.ordemServico.findMany({
          where: { empresaId, status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any }, createdAt: { gte: inicio, lte: fim } },
          select: { numeroOrdem: true, status: true, valorTotal: true, veiculo: { select: { modelo: true, placa: true } } },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([] as any[]),
    prisma.caixaRegistro.findMany({
      where: { empresaId, tipo: 'SAIDA', data: { gte: inicio, lte: fim } },
      select: { descricao: true, valor: true, data: true },
      orderBy: { data: 'asc' },
    }),
  ]);

  const dataFmt = inicio.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const diaSemana = nomeDiaSemana(inicio);

  if (ordens.length === 0 && abertas.length === 0 && saidas.length === 0) {
    return `📋 Sem movimento registrado em ${dataFmt}.`;
  }

  // Formato enxuto: números sem *negrito* (o WhatsApp pinta/sublinha), sem placa, R$ só nos totais.
  const reais = (v: number) => `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const num   = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // "POLO" → "Polo"; siglas e nomes com número ficam ("HRV", "SW4", "S10")
  const titulo = (s: string) => s.trim().split(/\s+/).map(w => (/\d/.test(w) || w.length <= 3) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  const carro = (v: { modelo: string | null } | null) => v ? titulo(v.modelo ?? 'Veículo') : 'Item avulso';
  const metodoCurto = (m: string) => {
    const f = formatarMetodo(m);
    if (/FROTA|NFE/i.test(f)) return 'Frota';
    if (/FUNCION/i.test(f)) return 'Débito func.';
    return titulo(f.toLowerCase());
  };

  // Uma linha por ordem: hora · carro · valor · forma
  let linhas = '';
  for (const o of ordens) {
    const forma = o.pagamentos.length > 0 ? [...new Set(o.pagamentos.map(p => metodoCurto(p.metodo)))].join('/') : 'Pendente';
    linhas += `${horaFormatadaBRTDp(o.dataFim!)} ${carro(o.veiculo)} · ${num(o.valorTotal)} · ${forma}\n`;
  }

  const total = faturamentoSemCortesia(ordens);

  // Totais por forma de pagamento (maior primeiro)
  const porMetodo: Record<string, number> = {};
  for (const o of ordens) {
    if (o.pagamentos.length === 0) {
      porMetodo['Pendente'] = (porMetodo['Pendente'] ?? 0) + o.valorTotal;
    } else {
      for (const p of o.pagamentos) {
        const m = metodoCurto(p.metodo);
        porMetodo[m] = (porMetodo[m] ?? 0) + p.valor;
      }
    }
  }
  const pagamentosFmt = Object.entries(porMetodo)
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => `${m}: ${num(v)}`)
    .join('\n');

  // Comissões por lavador — usa OrdemServicoLavador.ganho (já divide multi-lavador)
  const comissoesPorLavador: Record<string, { total: number; carros: number }> = {};
  for (const o of ordens) {
    const partes = o.ordemLavadores.length > 0
      ? o.ordemLavadores.map(ol => ({ nome: ol.lavador.nome, valor: ol.ganho }))
      : o.lavador ? [{ nome: o.lavador.nome, valor: (o as any).comissao ?? 0 }] : [];
    for (const p of partes) {
      const nome = titulo(p.nome);
      if (!comissoesPorLavador[nome]) comissoesPorLavador[nome] = { total: 0, carros: 0 };
      comissoesPorLavador[nome].total += p.valor;
      comissoesPorLavador[nome].carros += 1;
    }
  }
  const totalComissoes = Object.values(comissoesPorLavador).reduce((s, d) => s + d.total, 0);
  const comissoesFmt = Object.entries(comissoesPorLavador)
    .sort((a, b) => b[1].total - a[1].total)
    .map(([nome, d]) => `${nome}: ${num(d.total)} _(${d.carros} ${d.carros === 1 ? 'carro' : 'carros'})_`)
    .join('\n');

  // Saídas do caixa: despesas de verdade x dinheiro pago à equipe (comissão fechada / vale),
  // mesma regra do resumo diário — pagamento à equipe não entra no líquido (a comissão já entrou).
  // ehPagamentoEquipe: regra no topo do arquivo (mesma do relatório de período)
  const despesas = saidas.filter(s => !ehPagamentoEquipe(s.descricao ?? ''));
  const equipe   = saidas.filter(s => ehPagamentoEquipe(s.descricao ?? ''));
  const totalDespesas = despesas.reduce((s, x) => s + x.valor, 0);
  const totalEquipe   = equipe.reduce((s, x) => s + x.valor, 0);
  // "[Adiantamento] Pedro  — Vale avaria" → "Pedro — Vale avaria"; "Pagamento de comissão para Felipe" → "Comissão Felipe"
  const limpaDescricao = (d: string) => (d ?? '')
    .replace(/^\s*\[(adiantamento|despesa)\]\s*/i, '')
    .replace(/^pagamento de comiss[aã]o para\s*/i, 'Comissão ')
    .replace(/\s+/g, ' ')
    .trim();

  const dataCurta = dataFmt.slice(0, 5);
  let r = `📋 *Relatório do dia*\n_${dataCurta} · ${diaSemana.toLowerCase()}${ehHoje ? ` · até ${horaFormatadaBRTDp(new Date())}` : ''}_\n\n`;

  if (ordens.length > 0) {
    r += `✅ *Finalizadas (${ordens.length}) — ${reais(total)}*\n${linhas}\n`;
    r += `💳 *Pagamentos*\n${pagamentosFmt}\n\n`;
    if (comissoesFmt) r += `👷 *Comissões — ${reais(totalComissoes)}*\n${comissoesFmt}\n\n`;
  } else {
    r += `✅ Nenhuma ordem finalizada ainda.\n\n`;
  }

  if (abertas.length > 0) {
    const rotulo: Record<string, string> = { PENDENTE: 'na fila', EM_ANDAMENTO: 'lavando', AGUARDANDO_PAGAMENTO: 'aguardando pagamento' };
    const valorAbertas = abertas.reduce((s: number, o: any) => s + (o.valorTotal ?? 0), 0);
    r += `🚗 *No pátio (${abertas.length}) — ${reais(valorAbertas)}*\n`;
    for (const o of abertas) r += `${carro(o.veiculo)} · ${num(o.valorTotal ?? 0)} · _${rotulo[o.status] ?? o.status}_\n`;
    r += `\n`;
  }

  // Todas as saídas do caixa do dia, na ordem em que aconteceram (despesas, vales e comissões pagas)
  if (saidas.length > 0) {
    r += `💸 *Saídas do dia — ${reais(totalDespesas + totalEquipe)}*\n`;
    for (const s of saidas) r += `${horaFormatadaBRTDp(s.data)} ${limpaDescricao(s.descricao)} · ${num(s.valor)}\n`;
    r += `\n`;
  }

  r += `━━━━━━━━━━\n`;
  r += `Faturamento: ${reais(total)}\n`;
  r += `Comissões: − ${reais(totalComissoes)}\n`;
  // Vale e comissão paga não entram aqui: a comissão do dia já foi descontada acima
  r += `Despesas _(sem vales/comissões)_: − ${reais(totalDespesas)}\n`;
  r += `💵 *Líquido: ${reais(total - totalComissoes - totalDespesas)}*`;
  return r;
}

// ==========================================
// RELATÓRIO DE PERÍODO (vários dias)
// ==========================================

async function handleRelatorioPeriodo(inicio: Date, fim: Date, empresaId: string): Promise<string> {
  // Âncora: dataFim (quando o serviço foi concluído) — só ordens FINALIZADAS
  const ordens = await prisma.ordemServico.findMany({
    where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: inicio, lte: fim } },
    include: {
      veiculo:  { select: { modelo: true, tipoVeiculo: true } },
      lavador:  { select: { nome: true, comissao: true, baseComissao: true } },
      ordemLavadores: { include: { lavador: { select: { nome: true, comissao: true, baseComissao: true } } } },
      items: { select: { tipo: true, subtotal: true } },
      pagamentos: { select: { metodo: true, valor: true } },
    },
    orderBy: { dataFim: 'asc' },
  });

  const iniciofmt = inicio.toLocaleDateString('pt-BR');
  const fimfmt    = fim.toLocaleDateString('pt-BR');
  const diasCount = Math.round((fim.getTime() - inicio.getTime()) / (1000 * 60 * 60 * 24)) + 1;
  const titulo    = iniciofmt === fimfmt ? `*${iniciofmt}*` : `*${iniciofmt} a ${fimfmt}* (${diasCount} dias)`;

  if (ordens.length === 0) {
    return `📋 Sem ordens finalizadas de ${iniciofmt} a ${fimfmt}.`;
  }

  // Agrupamento por dia de finalização (dataFim em BRT)
  const porDia = new Map<string, { date: Date; ordens: typeof ordens; total: number }>();
  for (const o of ordens) {
    const dataRef = o.dataFim ?? o.createdAt;
    const chave = dataRef.toLocaleDateString('pt-BR');
    if (!porDia.has(chave)) porDia.set(chave, { date: dataRef, ordens: [], total: 0 });
    const d = porDia.get(chave)!;
    d.ordens.push(o);
    const cortesiaOrdem = (o.pagamentos ?? []).filter(p => p.metodo === 'CORTESIA').reduce((sp, p) => sp + p.valor, 0);
    d.total += o.valorTotal - cortesiaOrdem;
  }

  // Abreviações de dia da semana
  const DIA_ABREV = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];

  // Cabeçalho
  let r = `📊 RELATÓRIO DO PERÍODO\n${titulo}\n\n`;

  // Breakdown por dia
  r += `📅 POR DIA:\n`;
  for (const [chave, d] of porDia) {
    const abrev = DIA_ABREV[d.date.getDay()];
    r += `${chave} (${abrev}): *R$ ${fmtValor(d.total)}* | ${d.ordens.length} lavagem(ns)\n`;
  }

  // Totais gerais
  const totalFat    = faturamentoSemCortesia(ordens);
  const totalOrdens = ordens.length;
  r += `\nTOTAL: *R$ ${fmtValor(totalFat)}* | *${totalOrdens}* lavagem(ns)\n`;

  const totalCarros = ordens.filter((o: any) => o.veiculo?.tipoVeiculo === 'CARRO').length;
  const totalMotos  = ordens.filter((o: any) => o.veiculo?.tipoVeiculo === 'MOTO').length;
  if (totalCarros > 0 || totalMotos > 0) {
    r += `🚗 Carros: *${totalCarros}* · 🏍️ Motos: *${totalMotos}*\n`;
  }

  // Faturamento por método de pagamento
  const porMetodo: Record<string, number> = {};
  for (const o of ordens) {
    if (o.pagamentos.length === 0) {
      porMetodo['PENDENTE'] = (porMetodo['PENDENTE'] ?? 0) + o.valorTotal;
    } else {
      for (const p of o.pagamentos) {
        const m = formatarMetodo(p.metodo);
        porMetodo[m] = (porMetodo[m] ?? 0) + p.valor;
      }
    }
  }
  r += `\n💳 PAGAMENTOS:\n`;
  r += Object.entries(porMetodo).map(([m, v]) => `${m}: *R$ ${fmtValor(v)}*`).join('\n');

  // Saídas de caixa no período
  const saidas = await prisma.caixaRegistro.findMany({
    where: { empresaId, tipo: 'SAIDA', data: { gte: inicio, lte: fim } },
    orderBy: { data: 'asc' },
  });
  const totalSaidas = saidas.reduce((s, c) => s + c.valor, 0);
  if (totalSaidas > 0) {
    r += `\n\n💸 SAÍDAS DE CAIXA: *R$ ${fmtValor(totalSaidas)}*`;
    // Listar saídas se forem poucas
    if (saidas.length <= 6) {
      for (const s of saidas) {
        r += `\n  ${s.descricao}: *R$ ${fmtValor(s.valor)}*`;
      }
    } else {
      r += ` (${saidas.length} lançamentos)`;
    }
  }

  // Comissões do período por lavador — regra única (ganho gravado, dividido entre lavadores)
  const comissoesPorLavador: Record<string, { taxa: number; total: number }> = {};
  for (const o of ordens as any[]) {
    const participantes: LavadorComissao[] = o.ordemLavadores.length > 0
      ? o.ordemLavadores.map((ol: any) => ({ id: ol.lavadorId, comissao: ol.lavador.comissao, baseComissao: ol.lavador.baseComissao }))
      : (o.lavador && o.lavadorId ? [{ id: o.lavadorId, comissao: o.lavador.comissao, baseComissao: o.lavador.baseComissao }] : []);
    for (const lav of participantes) {
      const nome = (o.ordemLavadores.find((ol: any) => ol.lavadorId === lav.id)?.lavador ?? o.lavador).nome;
      if (!comissoesPorLavador[nome]) comissoesPorLavador[nome] = { taxa: lav.comissao, total: 0 };
      comissoesPorLavador[nome].total += ganhoNaOrdem(o, lav);
    }
  }
  const totalComissoes = Object.values(comissoesPorLavador).reduce((s, d) => s + d.total, 0);

  // Mesma conta do relatório do dia: faturamento − comissões do período − despesas. Pagamento
  // de comissão e vale não entram de novo (a comissão já foi descontada). Antes subtraía todas
  // as saídas, e o lucro do período não batia com a soma dos relatórios dos dias.
  const totalDespesas = saidas.filter(s => !ehPagamentoEquipe(s.descricao ?? '')).reduce((s, c) => s + c.valor, 0);
  const lucro = totalFat - totalComissoes - totalDespesas;
  r += `\n\n💰 LÍQUIDO: *R$ ${fmtValor(lucro)}*`;
  r += `\n_faturamento − comissões (R$ ${fmtValor(totalComissoes)}) − despesas sem vales/comissões (R$ ${fmtValor(totalDespesas)})_`;

  if (Object.keys(comissoesPorLavador).length > 0) {
    r += `\n\n👷 COMISSÕES DO PERÍODO:\n`;
    for (const [nome, dados] of Object.entries(comissoesPorLavador)) {
      r += `*${nome.toUpperCase()}* (${dados.taxa}%): *R$ ${fmtValor(dados.total)}*\n`;
    }
    r += `Total: *R$ ${fmtValor(totalComissoes)}*`;
  }

  return r.trim();
}

// ==========================================
// SAÍDAS DETALHADAS
// ==========================================

async function handleSaidasDetalhadas(inicio: Date, fim: Date, empresaId: string): Promise<string> {
  const saidas = await prisma.caixaRegistro.findMany({
    where: {
      empresaId,
      tipo: 'SAIDA',
      data: { gte: inicio, lte: fim },
      // Excluir vales (adiantamentos) — registros vinculados a um Adiantamento
      adiantamento: null,
      // Excluir por descrição padrão de vale/comissão como fallback
      NOT: [
        { descricao: { startsWith: 'Adiantamento' } },
        { descricao: { startsWith: 'Comissão' } },
        { descricao: { startsWith: 'Comissao' } },
      ],
    },
    orderBy: { data: 'asc' },
  });

  const iniciofmt = inicio.toLocaleDateString('pt-BR');
  const fimfmt    = fim.toLocaleDateString('pt-BR');
  const titulo    = iniciofmt === fimfmt ? `_${iniciofmt}_` : `_${iniciofmt} a ${fimfmt}_`;

  if (saidas.length === 0) return `💸 *SAÍDAS*\n${titulo}\n\nNenhuma saída registrada.`;

  let r = `💸 *SAÍDAS*\n${titulo}\n\n`;
  for (const s of saidas) {
    const data = s.data.toLocaleDateString('pt-BR');
    const dataLabel = iniciofmt !== fimfmt ? `${data} · ` : '';
    r += `• ${dataLabel}${s.descricao}: *R$ ${fmtValor(s.valor)}*\n`;
  }
  const total = saidas.reduce((acc, s) => acc + s.valor, 0);
  r += `\nTotal: *R$ ${fmtValor(total)}* (${saidas.length} lançamento(s))`;
  return r.trim();
}

// ==========================================
// RESUMO DAS SAÍDAS — menu numerado de período
// ==========================================

function buildResumoSaidasMenuText(): string {
  return `📊 *Resumo das Saídas*\n\nDe qual período você quer ver?\n\n` +
    `1️⃣ Hoje\n2️⃣ Últimos 7 dias\n3️⃣ Últimos 15 dias\n4️⃣ Últimos 30 dias\n\n` +
    `_Responda com o número._`;
}

const RESUMO_SAIDAS_OPCOES = [
  { label: 'Hoje', dias: 1 },
  { label: 'Últimos 7 dias', dias: 7 },
  { label: 'Últimos 15 dias', dias: 15 },
  { label: 'Últimos 30 dias', dias: 30 },
];

async function handleResumoSaidasStep(empresaId: string, from: string, command: string): Promise<string> {
  pendingResumoSaidas.delete(from);
  const idx = parseInt(command, 10);
  const opcao = RESUMO_SAIDAS_OPCOES[idx - 1];
  if (!opcao) return '❌ Opção inválida. Digite *resumo das saídas* de novo pra escolher.';

  const fim = new Date(); fim.setHours(23, 59, 59, 999);
  const inicio = new Date(); inicio.setDate(inicio.getDate() - (opcao.dias - 1)); inicio.setHours(0, 0, 0, 0);

  return handleResumoSaidas(opcao.label, inicio, fim, opcao.dias, empresaId);
}

async function handleResumoSaidas(periodoLabel: string, inicio: Date, fim: Date, dias: number, empresaId: string): Promise<string> {
  const saidas = await prisma.caixaRegistro.findMany({
    where: { empresaId, tipo: 'SAIDA', data: { gte: inicio, lte: fim } },
    select: { valor: true, categoriaGasto: true },
  });

  if (saidas.length === 0) {
    return `💸 *Resumo das Saídas — ${periodoLabel}*\n\nNenhuma saída registrada nesse período.`;
  }

  const total = saidas.reduce((s, r) => s + r.valor, 0);

  const porCategoria = new Map<string, number>();
  for (const s of saidas) {
    const cat = s.categoriaGasto || 'Outros';
    porCategoria.set(cat, (porCategoria.get(cat) ?? 0) + s.valor);
  }

  // Compara com o período anterior de mesmo tamanho (ex: 7 dias vs os 7 dias antes)
  const inicioAnt = new Date(inicio); inicioAnt.setDate(inicioAnt.getDate() - dias);
  const fimAnt = new Date(inicio); fimAnt.setDate(fimAnt.getDate() - 1); fimAnt.setHours(23, 59, 59, 999);
  const saidasAnt = await prisma.caixaRegistro.findMany({
    where: { empresaId, tipo: 'SAIDA', data: { gte: inicioAnt, lte: fimAnt } },
    select: { valor: true },
  });
  const totalAnt = saidasAnt.reduce((s, r) => s + r.valor, 0);

  let r = `💸 *Resumo das Saídas — ${periodoLabel}*\n\n`;
  r += `Total: *R$ ${fmtValor(total)}* (${saidas.length} lançamento${saidas.length === 1 ? '' : 's'})\n`;

  if (totalAnt > 0) {
    const variacao = ((total - totalAnt) / totalAnt) * 100;
    const seta = variacao >= 0 ? '▲' : '▼';
    r += `Período anterior: R$ ${fmtValor(totalAnt)} (${seta} ${Math.abs(variacao).toFixed(0)}%)\n`;
  }

  r += `\n*Por categoria:*\n`;
  const ordenado = [...porCategoria.entries()].sort((a, b) => b[1] - a[1]);
  for (const [cat, valor] of ordenado) {
    const pct = Math.round((valor / total) * 100);
    r += `• ${cat}: *R$ ${fmtValor(valor)}* (${pct}%)\n`;
  }

  return r.trim();
}

// ==========================================
// VALES EM ABERTO POR LAVADOR
// ==========================================

async function handleValesLavador(nomeLavador: string, empresaId: string): Promise<string> {
  const lavadores = await prisma.lavador.findMany({ where: { empresaId, ativo: true } });
  const lav = lavadores.find(l =>
    l.nome.toLowerCase().includes(nomeLavador) ||
    nomeLavador.includes(l.nome.toLowerCase())
  );
  if (!lav) return `❌ Lavador "${nomeLavador}" não encontrado.`;

  const vales = await (prisma.adiantamento as any).findMany({
    where: { lavadorId: lav.id, status: 'PENDENTE' },
    include: { caixaRegistro: { select: { descricao: true } } },
    orderBy: { data: 'asc' },
  });

  if (vales.length === 0) return `✅ *${lav.nome}* não tem vales em aberto.`;

  let r = `💵 *VALES EM ABERTO — ${lav.nome.toUpperCase()}*\n\n`;
  for (const v of vales) {
    const descricaoCaixa = v.caixaRegistro?.descricao ?? '';
    const partes = descricaoCaixa.split(' — ');
    const desc = partes.length > 1 ? partes[1] : (v.descricao ?? 'Vale');
    const data = new Date(v.data).toLocaleDateString('pt-BR');
    r += `• ${data} · ${desc}: *R$ ${fmtValor(v.valor)}*\n`;
  }
  const total = vales.reduce((acc: number, v: any) => acc + v.valor, 0);
  r += `\nTotal em aberto: *R$ ${fmtValor(total)}* (${vales.length} vale(s))`;
  return r.trim();
}

// ==========================================
// COMISSÕES EM ABERTO
// ==========================================

async function handleComissoesEmAberto(
  nomeLavador: string | null,
  empresaId: string
): Promise<string> {
  const lavadores = await prisma.lavador.findMany({
    where: { empresaId, ativo: true },
  });

  // Filtrar lavador se nome foi fornecido
  const lavadoresFiltrados = nomeLavador
    ? lavadores.filter(l =>
        l.nome.toLowerCase().includes(nomeLavador) ||
        nomeLavador.includes(l.nome.toLowerCase())
      )
    : lavadores;

  if (lavadoresFiltrados.length === 0) {
    return `❌ Lavador não encontrado: "${nomeLavador}".`;
  }

  let resultado = nomeLavador
    ? ''
    : `💰 COMISSÕES EM ABERTO\n\n`;

  for (const lav of lavadoresFiltrados) {
    // Regra única (comissaoRegras.ts) = mesma da tela de Comissões do sistema
    const { ordens, total: totalCom } = await comissaoEmAbertoDoLavador(empresaId, lav, {
      veiculo: { select: { modelo: true } },
    });

    if (ordens.length === 0) {
      resultado += `✅ *${lav.nome.toUpperCase()}*: sem comissões em aberto.\n\n`;
      continue;
    }

    // Adiantamentos pendentes desse lavador
    const adiantamentos = await prisma.adiantamento.findMany({
      where: { empresaId, lavadorId: lav.id, status: 'PENDENTE' },
    });
    const totalAdiant = adiantamentos.reduce((s, a) => s + a.valor, 0);
    const comLiquida = totalCom - totalAdiant;

    // Comparação (consulta de lavador específico): comissão ganha do dia 1 até hoje x mesmo
    // período do mês passado, pela data de finalização — mesma base do resto do bot
    let comparacaoFmt = '';
    if (nomeLavador) {
      const [ano, mes, dia] = getTodayStrBRT().split('-').map(Number);
      const atual = getMonthRangeBRT(ano, mes);
      const ant = getMonthRangeBRT(mes === 1 ? ano - 1 : ano, mes === 1 ? 12 : mes - 1);
      const fimAntMesmoDia = new Date(Math.min(ant.end.getTime(), ant.start.getTime() + dia * 86400000 - 1));
      const filtroLav = { OR: [{ lavadorId: lav.id }, { ordemLavadores: { some: { lavadorId: lav.id } } }] };
      const [ordensAtual, ordensAnterior] = await Promise.all([
        prisma.ordemServico.findMany({ where: { empresaId, status: 'FINALIZADO', ...filtroLav, dataFim: { gte: atual.start, lte: new Date() } }, include: INCLUDE_COMISSAO }),
        prisma.ordemServico.findMany({ where: { empresaId, status: 'FINALIZADO', ...filtroLav, dataFim: { gte: ant.start, lte: fimAntMesmoDia } }, include: INCLUDE_COMISSAO }),
      ]);
      const comAtual    = ordensAtual.reduce((s, o) => s + ganhoNaOrdem(o, lav), 0);
      const comAnterior = ordensAnterior.reduce((s, o) => s + ganhoNaOrdem(o, lav), 0);
      if (comAnterior > 0) {
        const diff = comAtual - comAnterior;
        const emoji = diff >= 0 ? '📈' : '📉';
        const sinal = diff >= 0 ? '+' : '−';
        comparacaoFmt = `\n${emoji} Ganho no mês até hoje: R$ ${fmtValor(comAtual)} (${sinal}R$ ${fmtValor(Math.abs(diff))} vs mesmo período do mês passado)`;
      }
    }

    // Listar ordens individualmente (data de finalização, em BRT)
    const ordensDetalhe = ordens.slice(0, 10).map(o => {
      const modelo = (o.veiculo?.modelo ?? 'Veículo').toUpperCase();
      const data = (o.dataFim ?? o.createdAt).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      return `  • ${data} · ${modelo}: *R$ ${fmtValor(o.ganhoLavador)}*`;
    }).join('\n');
    const maisLabel = ordens.length > 10 ? `\n  _...e mais ${ordens.length - 10} ordens_` : '';

    resultado += `👤 *${lav.nome.toUpperCase()}* (${lav.comissao}%)\n` +
      `Comissão em aberto: *R$ ${fmtValor(totalCom)}*\n` +
      `Vales a descontar: *R$ ${fmtValor(totalAdiant)}*\n` +
      `A receber: *R$ ${fmtValor(comLiquida)}*` +
      comparacaoFmt +
      `\n\nOrdens (${ordens.length}):\n${ordensDetalhe}${maisLabel}\n\n`;
  }

  return resultado.trim();
}

// ==========================================
// FECHAMENTO DE CAIXA
// ==========================================

async function handleFechamentoCaixa(empresaId: string, data: Date): Promise<string> {
  const inicio = new Date(data); inicio.setHours(0,0,0,0);
  const fim    = new Date(data); fim.setHours(23,59,59,999);
  const dataFmt = inicio.toLocaleDateString('pt-BR', { weekday:'long', day:'2-digit', month:'2-digit', year:'numeric' });

  const [fechamento, abertura, registros] = await Promise.all([
    prisma.fechamentoCaixa.findFirst({
      where: { empresaId, data: { gte: inicio, lte: fim } },
      orderBy: { data: 'desc' },
    }),
    prisma.aberturaCaixa.findFirst({
      where: { empresaId, data: { gte: inicio, lte: fim } },
      orderBy: { data: 'asc' },
    }),
    prisma.caixaRegistro.findMany({
      where: { empresaId, data: { gte: inicio, lte: fim } },
    }),
  ]);

  // Saídas físicas do caixa: SAIDA + SANGRIA (igual ao cálculo do backend)
  const saidas = registros
    .filter(r => r.tipo === 'SAIDA' || r.tipo === 'SANGRIA')
    .reduce((s,r) => s + r.valor, 0);

  let r = `📅 *${dataFmt.toUpperCase()}*\n\n`;

  // Abertura
  if (abertura) {
    r += `🔓 Abertura: *R$ ${fmtValor(abertura.valorInicial)}*\n`;
  } else {
    r += `🔓 Abertura: _não registrada_\n`;
  }

  // Sem fechamento → mostra só o básico e encerra
  if (!fechamento) {
    r += `📉 Saídas: *R$ ${fmtValor(saidas)}*\n`;
    r += `\n🔒 Fechamento: _não realizado neste dia_`;
    return r.trim();
  }

  // Status (badge)
  const statusBadge =
    fechamento.status === 'CONFERIDO'  ? '✅ CONFERIDO'  :
    fechamento.status === 'DIVERGENTE' ? '⚠️ DIVERGENTE' :
    `_${fechamento.status}_`;

  // Faturamento real (receita bruta dos pagamentos) + saídas + status
  r += `💵 Faturamento do dia: *R$ ${fmtValor(fechamento.faturamentoDia)}*\n`;
  r += `📉 Saídas: *R$ ${fmtValor(saidas)}*\n`;
  r += `\nStatus: *${statusBadge}*\n`;

  // relatorio salvo: { METODO: { digitado, computado, diferenca } }
  type LinhaRel = { digitado: number; computado: number; diferenca: number };
  let rel: Record<string, LinhaRel> | null = null;
  if (fechamento.relatorio) {
    try { rel = JSON.parse(fechamento.relatorio); } catch { rel = null; }
  }

  const labels: Record<string, string> = { DINHEIRO: 'Dinheiro', PIX: 'PIX', CARTAO: 'Cartão', NFE: 'NFe' };

  r += `\n🔒 *Conferência* (digitado × esperado):\n`;
  if (rel) {
    for (const metodo of ['DINHEIRO','PIX','CARTAO','NFE']) {
      const m = rel[metodo];
      if (!m) continue;
      // Esconde NFe quando não houve nada digitado nem esperado
      if (metodo === 'NFE' && Math.abs(m.digitado) < 0.01 && Math.abs(m.computado) < 0.01) continue;
      let marca: string;
      if (Math.abs(m.diferenca) < 0.01)   marca = '✅';
      else if (m.diferenca > 0)           marca = `📈 +${fmtValor(m.diferenca)}`;
      else                                marca = `📉 −${fmtValor(Math.abs(m.diferenca))}`;
      r += `${labels[metodo]}: R$ ${fmtValor(m.digitado)} × R$ ${fmtValor(m.computado)}  ${marca}\n`;
    }
  } else {
    // Fechamentos antigos sem relatório JSON: mostra só o digitado
    r += `Dinheiro: R$ ${fmtValor(fechamento.dinheiro)}\n`;
    r += `PIX: R$ ${fmtValor(fechamento.pix)}\n`;
    r += `Cartão: R$ ${fmtValor(fechamento.cartao)}\n`;
    if (fechamento.nfe) r += `NFe: R$ ${fmtValor(fechamento.nfe)}\n`;
  }

  const totalDigitado = fechamento.pix + fechamento.dinheiro + fechamento.cartao + (fechamento.nfe ?? 0);
  r += `Total digitado: *R$ ${fmtValor(totalDigitado)}*\n`;

  // Divergências — separando dinheiro físico (sobra/falta real) de eletrônico (erro de digitação)
  if (rel) {
    const difDin = rel.DINHEIRO?.diferenca ?? 0;
    if (Math.abs(difDin) > 0.01) {
      const sinal = difDin > 0 ? '📈 Sobra em dinheiro' : '📉 Falta em dinheiro';
      r += `\n${sinal}: *R$ ${fmtValor(Math.abs(difDin))}*`;
    }
    const difEletronico = ['PIX','CARTAO','NFE']
      .reduce((a, mt) => a + Math.abs(rel![mt]?.diferenca ?? 0), 0);
    if (difEletronico > 0.01) {
      r += `\n⚠️ Divergência eletrônica (PIX/Cartão/NFe): *R$ ${fmtValor(difEletronico)}* — conferir digitação`;
    }
    if (Math.abs(difDin) < 0.01 && difEletronico < 0.01) {
      r += `\n✅ Sem divergência`;
    }
  } else if (fechamento.status === 'CONFERIDO') {
    r += `\n✅ Sem divergência`;
  }

  if (fechamento.observacao) r += `\n\n📝 _Obs: ${fechamento.observacao}_`;
  r += `\n\n_Detalhes: «fc ${fechamento.id}»_`;

  return r.trim();
}

// Detalhes do Fechamento (comando: fc <id>)
async function handleFechamentoDetalhes(empresaId: string, fechamentoId: string): Promise<string> {
  try {
    const fechamento = await prisma.fechamentoCaixa.findFirst({
      where: { id: fechamentoId, empresaId },
    });

    if (!fechamento) {
      return `❌ Fechamento não encontrado.`;
    }

    const relatorio = fechamento.relatorio ? JSON.parse(fechamento.relatorio) : {};

    let msg = `💼 *Detalhes do Fechamento*\n`;
    msg += `📅 ${fechamento.data.toLocaleDateString('pt-BR')}\n`;
    msg += `👤 Fechado por: ${fechamento.fechadoPor || 'N/A'}\n\n`;

    msg += `📊 *Valores Digitados:*\n`;
    msg += `💵 Dinheiro: *R$ ${fmtValor(fechamento.dinheiro)}*\n`;
    msg += `📱 PIX: *R$ ${fmtValor(fechamento.pix)}*\n`;
    msg += `💳 Cartão: *R$ ${fmtValor(fechamento.cartao)}*\n`;
    if (fechamento.nfe) msg += `🧾 NFe: *R$ ${fmtValor(fechamento.nfe)}*\n`;

    msg += `\n📊 *Valores Computados (Sistema):*\n`;
    if (relatorio.DINHEIRO) msg += `💵 Dinheiro: *R$ ${fmtValor(relatorio.DINHEIRO.computado)}*\n`;
    if (relatorio.PIX) msg += `📱 PIX: *R$ ${fmtValor(relatorio.PIX.computado)}*\n`;
    if (relatorio.CARTAO) msg += `💳 Cartão: *R$ ${fmtValor(relatorio.CARTAO.computado)}*\n`;
    if (relatorio.NFE) msg += `🧾 NFe: *R$ ${fmtValor(relatorio.NFE.computado)}*\n`;

    msg += `\n⚖️ *Diferenças:*\n`;
    let temDiferenca = false;
    for (const [metodo, dados] of Object.entries(relatorio)) {
      const diff = (dados as any).diferenca;
      if (Math.abs(diff) > 0.01) {
        temDiferenca = true;
        const sinal = diff > 0 ? '📈' : '📉';
        msg += `${sinal} ${metodo}: *R$ ${fmtValor(diff)}*\n`;
      }
    }
    if (!temDiferenca) msg += `✅ Sem divergências\n`;

    msg += `\nStatus: *${fechamento.status}*`;

    if (fechamento.observacao) {
      msg += `\n\n📝 *Observação:*\n_${fechamento.observacao}_`;
    }

    return msg.trim();
  } catch (e) {
    console.error('[Bot] Erro ao buscar detalhes do fechamento:', e);
    return `❌ Erro ao buscar detalhes do fechamento.`;
  }
}

// ==========================================
// PÁTIO (CARROS ATIVOS)
// ==========================================

async function handlePatioCommand(empresaId: string): Promise<string> {
  // Todo carro em lavagem agora, de qualquer data (antes só os criados hoje: carro que
  // entrou ontem e ainda estava lavando sumia do pátio)
  const ordensAtivas = await prisma.ordemServico.findMany({
    where: {
      empresaId,
      status: 'EM_ANDAMENTO',
    },
    include: {
      veiculo: { select: { modelo: true, placa: true } },
      cliente: { select: { nome: true } },
      lavador: { select: { nome: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  if (ordensAtivas.length === 0) {
    return `🅿️ PÁTIO\n\n✅ Nenhum carro em lavagem no momento.`;
  }

  let resultado = `🅿️ PÁTIO - CARROS ATIVOS\n\n`;

  for (const ordem of ordensAtivas) {
    const horarioEntrada = ordem.dataInicio?.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      ?? ordem.createdAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

    const veiculoLinha = ordem.veiculo
      ? `*${(ordem.veiculo.modelo ?? 'Veículo').toUpperCase()}* (${ordem.veiculo.placa})`
      : `*ITEM AVULSO*`;
    resultado += `🚗 ${veiculoLinha}\n`;
    resultado += `  Cliente: ${ordem.cliente.nome}\n`;
    resultado += `  Entrada: *${horarioEntrada}*\n`;
    resultado += `  Lavador: ${ordem.lavador?.nome ?? '(sem atribuição)'}\n`;
    resultado += `  Valor: *R$ ${fmtValor(ordem.valorTotal)}*\n\n`;
  }

  return resultado.trim();
}

// ==========================================
// HANDLERS ESPECÍFICOS PARA LAVADOR
// ==========================================

async function handleSaudacaoLavador(from: string, lavadorId: string, empresaId: string, botFeatures: string[]): Promise<string> {
  const lavador = await prisma.lavador.findUnique({ where: { id: lavadorId } });
  if (!lavador) {
    const { text, actions } = buildMenuLavador(botFeatures);
    pendingLavadorMenu.set(from, { lavadorId, empresaId, actions });
    return text;
  }

  const { start: diaStart, end: diaEnd } = getTodayFixedRangeBRT();
  const ordens = await prisma.ordemServico.findMany({
    where: {
      empresaId,
      status: 'FINALIZADO',
      OR: [{ lavadorId }, { ordemLavadores: { some: { lavadorId } } }],
      dataFim: { gte: diaStart, lte: diaEnd },
    },
    include: INCLUDE_COMISSAO,
  });

  const comDia = ordens.reduce((s, o) => s + ganhoNaOrdem(o, lavador), 0);

  const hora = new Date().getHours();
  const [saudacao, emoji] = hora < 12 ? ['Bom dia', '☀️'] : hora < 18 ? ['Boa tarde', '🌤️'] : ['Boa noite', '🌙'];
  const primeiroNome = lavador.nome.split(' ')[0];

  let msg = `${saudacao}, *${primeiroNome}*! ${emoji}\n\n`;
  if (ordens.length > 0) {
    msg += `📊 Hoje: *${ordens.length} ${ordens.length === 1 ? 'ordem' : 'ordens'}* · 💰 *R$ ${fmtValor(comDia)}*\n\n`;
  } else {
    msg += `📊 Nenhuma ordem finalizada hoje ainda.\n\n`;
  }
  const { text, actions } = buildMenuLavador(botFeatures);
  msg += text;

  pendingLavadorMenu.set(from, { lavadorId, empresaId, actions });
  return msg;
}

function buildMenuFuncionario(botFeatures: string[]): string {
  const itens: string[] = [];
  if (botFeatures.includes('ver_financeiro'))        itens.push('• *resumo* — resumo do dia\n• *caixa* — status do caixa\n• *placas localiza outubro* — placas faturadas p/ conferência');
  if (botFeatures.includes('gerenciar_ordens'))      itens.push('• *ordens* — ordens em andamento');
  if (botFeatures.includes('gerenciar_clientes'))    itens.push('• *clientes* — clientes atendidos hoje');
  if (botFeatures.includes('gerenciar_funcionarios')) itens.push('• *equipe* — produtividade dos lavadores hoje');

  itens.push('• *reportar* — relatar avaria em um veículo');

  if (itens.length === 1) {
    return `_Você ainda não tem permissões configuradas pra consultas por aqui. Fala com o administrador, viu?_\n\n${itens.join('\n')}\n\n_Manda o comando que quiser, tô aqui!_`;
  }

  return `━━━━━━━━━━━━━━━\n📋 *O QUE EU CONSIGO FAZER*\n━━━━━━━━━━━━━━━\n\n${itens.join('\n')}\n\n_Manda o comando que quiser, tô aqui!_`;
}

async function handleSaudacaoFuncionario(user: WhatsAppUser): Promise<string> {
  const hora = new Date().getHours();
  const [saudacao, emoji] = hora < 12 ? ['Bom dia', '☀️'] : hora < 18 ? ['Boa tarde', '🌤️'] : ['Boa noite', '🌙'];
  const primeiroNome = (user.nome ?? '').split(' ')[0] || 'tudo bem';

  return `${saudacao}, *${primeiroNome}*! ${emoji}\n\n${buildMenuFuncionario(user.botFeatures ?? user.permissoes ?? [])}`;
}

const NUMEROS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];

function buildMenuLavador(botFeatures: string[]): { text: string; actions: string[] } {
  const itens: Array<{ acao: string; label: string }> = [];
  if (botFeatures.includes('meu_status'))    itens.push({ acao: 'status',    label: 'Meu status hoje' });
  if (botFeatures.includes('minhas_comissoes')) itens.push({ acao: 'comissoes', label: 'Comissões em aberto' });
  itens.push({ acao: 'link',     label: 'Meu portal (link)' });
  itens.push({ acao: 'reportar', label: 'Reportar avaria' });

  const linhas = itens.map((item, i) => `${NUMEROS[i]}  ${item.label}`);
  const text = `━━━━━━━━━━━━━━━\n${linhas.join('\n')}\n━━━━━━━━━━━━━━━\n\n_Responda com o número ou o comando._`;
  return { text, actions: itens.map(i => i.acao) };
}

async function handleStatusLavador(lavadorId: string, empresaId: string): Promise<string> {
  const { start: diaStart, end: diaEnd } = getTodayFixedRangeBRT();
  const [anoBrt, mesBrt] = getTodayStrBRT().split('-').map(Number);
  const { start: inicioMes, end: fimMes } = getMonthRangeBRT(anoBrt, mesBrt);

  const lavador = await prisma.lavador.findUnique({ where: { id: lavadorId } });
  if (!lavador) return '❌ Erro ao buscar seus dados.';

  const filtroLavador = { OR: [{ lavadorId }, { ordemLavadores: { some: { lavadorId } } }] };
  const incStatus = { ...INCLUDE_COMISSAO, pagamentos: { select: { metodo: true, valor: true } } };

  const [ordensDia, ordensMes] = await Promise.all([
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO', ...filtroLavador, dataFim: { gte: diaStart, lte: diaEnd } },
      include: incStatus,
    }),
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO', ...filtroLavador, dataFim: { gte: inicioMes, lte: fimMes } },
      include: incStatus,
    }),
  ]);

  const calcCom = (ordens: typeof ordensDia) => ordens.reduce((s, o) => s + ganhoNaOrdem(o, lavador), 0);

  const fatDia  = faturamentoSemCortesia(ordensDia);
  const comDia  = calcCom(ordensDia);
  const fatMes  = faturamentoSemCortesia(ordensMes);
  const comMes  = calcCom(ordensMes);

  const portalLink = await getLinkPortal(lavadorId);

  let msg = `━━━━━━━━━━━━━━━\n📊 *STATUS — HOJE*\n━━━━━━━━━━━━━━━\n\n`;
  msg += `🚗 *${ordensDia.length}* ${ordensDia.length === 1 ? 'ordem' : 'ordens'} finalizada(s)\n`;
  msg += `💵 Faturamento: R$ ${fmtValor(fatDia)}\n`;
  msg += `👷 Sua comissão: *R$ ${fmtValor(comDia)}*\n\n`;

  msg += `━━━━━━━━━━━━━━━\n📅 *ESTE MÊS*\n━━━━━━━━━━━━━━━\n\n`;
  msg += `🚗 *${ordensMes.length}* ${ordensMes.length === 1 ? 'ordem' : 'ordens'}\n`;
  msg += `💵 Faturamento: R$ ${fmtValor(fatMes)}\n`;
  msg += `👷 Comissão bruta: *R$ ${fmtValor(comMes)}*`;

  if (portalLink) msg += `\n\n🔗 _Detalhes completos: ${portalLink}_`;

  return msg;
}

async function handleLinkLavador(lavadorId: string): Promise<string> {
  const link = await getLinkPortal(lavadorId);
  if (!link) return '❌ Seu portal não está disponível. Contate o gerente.';
  return `🔗 *Seu portal pessoal:*\n\n${link}\n\n_Acesse aqui para ver suas ordens, extrato e histórico completo._`;
}

async function getLinkPortal(lavadorId: string): Promise<string | null> {
  if (!PORTAL_URL) return null;
  const rows = await prisma.$queryRaw<Array<{ linkTokenCurto: string | null }>>`
    SELECT "linkTokenCurto" FROM "lavadores" WHERE "id" = ${lavadorId}
  `;
  const token = rows[0]?.linkTokenCurto;
  if (!token) return null;
  return `${PORTAL_URL}/p/${token}`;
}

/*
 * Suas comissões em aberto (apenas do lavador)
 */
async function handleComissoesLavador(lavadorId: string, empresaId: string): Promise<string> {
  const lavador = await prisma.lavador.findUnique({ where: { id: lavadorId } });
  if (!lavador) return '❌ Erro ao buscar dados.';

  // Regra única (comissaoRegras.ts) = mesma da tela de Comissões do sistema. Antes usava
  // fechamentoComissaoId da ordem e contava a parte dele já paga em ordem dividida com colega.
  const { ordens, total: totalCom } = await comissaoEmAbertoDoLavador(empresaId, lavador);

  if (ordens.length === 0) {
    return `✅ Tudo certo, *${lavador.nome.split(' ')[0]}*!\nVocê não tem comissões em aberto.`;
  }

  // Agrupar por mês usando dataFim
  const porMes: Record<string, number> = {};
  for (const o of ordens) {
    const ref = o.dataFim ?? o.createdAt;
    const mes = ref.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' });
    porMes[mes] = (porMes[mes] ?? 0) + o.ganhoLavador;
  }

  const porMesFmt = Object.entries(porMes)
    .map(([m, v]) => `📅 *${m.charAt(0).toUpperCase() + m.slice(1)}*: R$ ${fmtValor(v)}`)
    .join('\n');

  return `━━━━━━━━━━━━━━━\n` +
    `💰 *COMISSÕES EM ABERTO*\n` +
    `━━━━━━━━━━━━━━━\n\n` +
    `📋 *${ordens.length}* ${ordens.length === 1 ? 'ordem' : 'ordens'} a receber\n\n` +
    `${porMesFmt}\n\n` +
    `━━━━━━━━━━━━━━━\n` +
    `💵 Total: *R$ ${fmtValor(totalCom)}*\n` +
    `━━━━━━━━━━━━━━━`;
}

// ==========================================
// CONTEXTO COMPLETO PARA IA
// ==========================================

/**
 * Entradas do caixa = pagamentos recebidos no período. CaixaRegistro só tem SAIDA de verdade.
 * Cortesia fica de fora (valor cedido, não recebido) — igual getResumoDia no sistema.
 */
async function entradasPagas(empresaId: string, inicio: Date, fim: Date): Promise<number> {
  const r = await prisma.pagamento.aggregate({
    where: { empresaId, status: 'PAGO', metodo: { not: 'CORTESIA' as any }, pagoEm: { gte: inicio, lte: fim } },
    _sum: { valor: true },
  });
  return r._sum.valor ?? 0;
}

/*
 * Constrói contexto com dados do dia E do mês para a IA responder qualquer período
 */
async function buildContextForDate(empresaId: string, date: Date): Promise<string> {
  try {
    const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const { start, end } = getDateRangeBRT(dateStr);

    const [ordens, caixa, lavadores] = await Promise.all([
      prisma.ordemServico.findMany({
        where: { empresaId, status: { not: 'CANCELADO' as any }, dataFim: { gte: start, lte: end } },
        include: { lavador: { select: { nome: true } }, pagamentos: { select: { metodo: true, valor: true } } },
      }),
      prisma.caixaRegistro.findMany({ where: { empresaId, data: { gte: start, lte: end } } }),
      prisma.lavador.findMany({ where: { empresaId, ativo: true } }),
    ]);

    const dataLabel = date.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
    const fat = faturamentoSemCortesia(ordens);
    const entradas = await entradasPagas(empresaId, start, end);
    const saidas   = caixa.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);

    let ctx = `\n=== ${dataLabel.toUpperCase()} ===\n`;
    ctx += `Ordens: ${ordens.length} | Faturamento: R$ ${fmtValor(fat)}\n`;
    ctx += `Finalizadas: ${ordens.filter(o => o.status === 'FINALIZADO').length} | Em andamento: ${ordens.filter(o => o.status === 'EM_ANDAMENTO').length}\n`;
    ctx += `Caixa: Entradas R$ ${fmtValor(entradas)} | Saídas R$ ${fmtValor(saidas)} | Saldo R$ ${fmtValor((entradas - saidas))}\n`;

    for (const lav of lavadores) {
      const ords = ordens.filter(o => o.lavadorId === lav.id);
      if (ords.length > 0) {
        const fatLav = faturamentoSemCortesia(ords);
        ctx += `• ${lav.nome}: ${ords.length} ordem(ns), R$ ${fmtValor(fatLav)}\n`;
      }
    }

    return ctx;
  } catch {
    return '';
  }
}

// Conversa seguida ("e ontem?", "e o Felipe?") reaproveita o contexto por 1 minuto
const CONTEXTO_TTL_MS = 60_000;
const contextoCache = new Map<string, { ctx: string; em: number }>();

async function contextoDoDiaCache(empresaId: string): Promise<string> {
  const c = contextoCache.get(empresaId);
  if (c && Date.now() - c.em < CONTEXTO_TTL_MS) return c.ctx;
  const ctx = await buildDailyContext(empresaId);
  contextoCache.set(empresaId, { ctx, em: Date.now() });
  return ctx;
}

async function buildDailyContext(empresaId: string): Promise<string> {
  try {
    const agora = new Date();
    const todayStr = getTodayStrBRT();
    const { start: diaStart, end: diaEnd } = getTodayFixedRangeBRT();

    // Mês atual em BRT
    const [anoAtual, mesAtual] = todayStr.split('-').map(Number);
    const { start: mesStart, end: mesEnd } = getMonthRangeBRT(anoAtual, mesAtual);

    // Mês anterior em BRT
    const mesAnteriorNum = mesAtual === 1 ? 12 : mesAtual - 1;
    const anoAnterior    = mesAtual === 1 ? anoAtual - 1 : anoAtual;
    const { start: mesAntStart, end: mesAntEnd } = getMonthRangeBRT(anoAnterior, mesAnteriorNum);

    // 1. Empresa
    // Todas as consultas em paralelo: o banco fica nos EUA (~150 ms por ida e volta) e
    // em sequência elas somavam ~10 s antes de a IA começar a responder.
    const [
      empresa, lavadores, ordensDiaPatio, ordensDia, ordensMes, caixaDia, caixaMes,
      ordensMesAnterior, caixaMesAnterior, adiantamentos, fechamentosMes,
      entradasDia, entradasMes, entradasMesAnt,
    ] = await Promise.all([
    // 1. Empresa
    prisma.empresa.findUnique({ where: { id: empresaId } }),

    // 2. Lavadores ativos
    prisma.lavador.findMany({ where: { empresaId, ativo: true } }),

    // 3a. Pátio: TODAS as ordens ativas agora (de qualquer data)
    prisma.ordemServico.findMany({
      where: { empresaId, status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any } },
      include: {
        cliente: { select: { nome: true } },
        veiculo: { select: { placa: true, modelo: true } },
        lavador: { select: { nome: true } },
      }
    }),

    // 3b. Faturamento: ordens FINALIZADAS hoje por dataFim (âncora correta para receita)
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO', dataFim: { gte: diaStart, lte: diaEnd } },
      include: {
        lavador: { select: { nome: true } },
        ordemLavadores: { include: { lavador: { select: { nome: true } } } },
        items: { select: { tipo: true, subtotal: true } },
        pagamentos: { select: { metodo: true, valor: true } },
      }
    }),

    // 4. Ordens FINALIZADAS do MÊS por dataFim
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO', dataFim: { gte: mesStart, lte: mesEnd } },
      include: {
        lavador: { select: { nome: true } },
        ordemLavadores: { include: { lavador: { select: { nome: true } } } },
        items: { select: { tipo: true, subtotal: true } },
        pagamentos: { select: { metodo: true, valor: true } },
      }
    }),

    // 5. Caixa do dia
    prisma.caixaRegistro.findMany({
      where: { empresaId, data: { gte: diaStart, lte: diaEnd } }
    }),

    // 6. Caixa do mês
    prisma.caixaRegistro.findMany({
      where: { empresaId, data: { gte: mesStart, lte: mesEnd } }
    }),

    // 6b. Ordens e caixa do mês anterior
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO', dataFim: { gte: mesAntStart, lte: mesAntEnd } },
      include: {
        lavador: { select: { nome: true } },
        ordemLavadores: { include: { lavador: { select: { nome: true } } } },
        items: { select: { tipo: true, subtotal: true } },
        pagamentos: { select: { metodo: true, valor: true } },
      }
    }),
    prisma.caixaRegistro.findMany({
      where: { empresaId, data: { gte: mesAntStart, lte: mesAntEnd } }
    }),

    // 7. Adiantamentos pendentes (todos, sem filtro de data)
    prisma.adiantamento.findMany({
      where: { empresaId, status: 'PENDENTE' },
      include: { lavador: { select: { nome: true } } }
    }),

    // 8. Comissões fechadas do mês (FechamentoComissao)
    prisma.fechamentoComissao.findMany({
      where: { empresaId, data: { gte: mesStart, lte: mesEnd } },
      include: { lavador: { select: { nome: true } } }
    }).catch(() => [] as { lavadorId: string; valorPago: number; data: Date; lavador: { nome: string } }[]),

    // 9. Entradas do caixa (pagamentos recebidos) — dia, mês, mês anterior
    entradasPagas(empresaId, diaStart, diaEnd),
    entradasPagas(empresaId, mesStart, mesEnd),
    entradasPagas(empresaId, mesAntStart, mesAntEnd),
    ]);
    if (!empresa) return 'Empresa não encontrada.';

    const saidasDia = caixaDia.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);

    const saidasMes = caixaMes.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);

    // ---- MONTAR CONTEXTO ----
    const mesNomeFmt = mesStart.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' });
    const mesAntNomeFmt = mesAntStart.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' });

    let ctx = `CONTEXTO LINA X - ${empresa.nome}\n`;
    ctx += `Data: ${agora.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })} | Mês: ${mesNomeFmt}\n\n`;

    // Helper: calcula ganho real de um lavador em uma lista de ordens (multi-lavador aware)
    const lavPorId = new Map(lavadores.map(l => [l.id, l]));
    const calcGanhoLavador = (ords: typeof ordensDia, lavadorId: string, _comissao?: number) =>
      ords.reduce((s, o) => s + ganhoNaOrdem(o, lavPorId.get(lavadorId)!), 0);
    const contaOrdensLavador = (ords: typeof ordensDia, lavadorId: string) =>
      ords.filter(o => o.lavadorId === lavadorId || o.ordemLavadores.some((x: any) => x.lavadorId === lavadorId)).length;

    // --- DIA ---
    ctx += `=== HOJE ===\n`;
    const fatDia = faturamentoSemCortesia(ordensDia);
    ctx += `Finalizadas: *${ordensDia.length}* | Faturamento: *R$ ${fmtValor(fatDia)}*\n`;
    ctx += `Pátio agora: *${ordensDiaPatio.filter(o => o.status === 'EM_ANDAMENTO').length}* em andamento, `;
    ctx += `*${ordensDiaPatio.filter(o => o.status === 'PENDENTE').length}* pendentes, `;
    ctx += `*${ordensDiaPatio.filter(o => o.status === 'AGUARDANDO_PAGAMENTO').length}* aguardando pagamento\n`;
    ctx += `Caixa: Entradas *R$ ${fmtValor(entradasDia)}* | Saídas *R$ ${fmtValor(saidasDia)}* | Saldo *R$ ${fmtValor((entradasDia - saidasDia))}*\n\n`;

    ctx += `Lavadores hoje:\n`;
    for (const lav of lavadores) {
      const qtd = contaOrdensLavador(ordensDia, lav.id);
      const fat = faturamentoSemCortesia(ordensDia.filter(o => o.lavadorId === lav.id || o.ordemLavadores.some((x: any) => x.lavadorId === lav.id)));
      const com = calcGanhoLavador(ordensDia, lav.id, lav.comissao);
      ctx += `• *${lav.nome}*: *${qtd}* ordem(ns), faturamento *R$ ${fmtValor(fat)}*, comissão hoje *R$ ${fmtValor(com)}*\n`;
    }
    ctx += '\n';

    // --- MÊS ---
    ctx += `=== MÊS ATUAL (${mesNomeFmt}) ===\n`;
    const fatMes = faturamentoSemCortesia(ordensMes);
    ctx += `Finalizadas: *${ordensMes.length}* | Faturamento total: *R$ ${fmtValor(fatMes)}*\n`;
    ctx += `Caixa mês: Entradas *R$ ${fmtValor(entradasMes)}* | Saídas *R$ ${fmtValor(saidasMes)}* | Saldo *R$ ${fmtValor((entradasMes - saidasMes))}*\n\n`;

    const emAbertoPorLav = await comissoesEmAbertoDaEmpresa(empresaId, lavadores);
    ctx += `Comissões por lavador (o 'a receber' é o mesmo da tela de Comissões do sistema):\n`;
    for (const lav of lavadores) {
      const qtdMes = contaOrdensLavador(ordensMes, lav.id);
      const fatLav = faturamentoSemCortesia(ordensMes.filter(o => o.lavadorId === lav.id || o.ordemLavadores.some((x: any) => x.lavadorId === lav.id)));
      const comMes = calcGanhoLavador(ordensMes, lav.id, lav.comissao);
      const adiant = adiantamentos.filter(a => a.lavadorId === lav.id).reduce((s, a) => s + a.valor, 0);
      const aberto = emAbertoPorLav.get(lav.id);
      ctx += `• *${lav.nome}*: *${qtdMes}* ordem(ns), fat. *R$ ${fmtValor(fatLav)}*, comissão ganha no mês *R$ ${fmtValor(comMes)}* | EM ABERTO (não pago, qualquer data) *R$ ${fmtValor(aberto?.total ?? 0)}* em ${aberto?.ordens ?? 0} ordem(ns), vales *R$ ${fmtValor(adiant)}*, a receber *R$ ${fmtValor((aberto?.total ?? 0) - adiant)}*\n`;
    }
    ctx += '\n';

    // --- MÊS ANTERIOR ---
    const saidasMesAnt   = caixaMesAnterior.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);
    const fatMesAnt = faturamentoSemCortesia(ordensMesAnterior);
    ctx += `=== MÊS ANTERIOR (${mesAntNomeFmt}) ===\n`;
    ctx += `Finalizadas: *${ordensMesAnterior.length}* | Faturamento: *R$ ${fmtValor(fatMesAnt)}*\n`;
    ctx += `Caixa: Entradas *R$ ${fmtValor(entradasMesAnt)}* | Saídas *R$ ${fmtValor(saidasMesAnt)}* | Saldo *R$ ${fmtValor((entradasMesAnt - saidasMesAnt))}*\n`;

    ctx += `Comissões do mês anterior por lavador:\n`;
    for (const lav of lavadores) {
      const qtdAnt = contaOrdensLavador(ordensMesAnterior, lav.id);
      const fatAnt = faturamentoSemCortesia(ordensMesAnterior.filter(o => o.lavadorId === lav.id || o.ordemLavadores.some((x: any) => x.lavadorId === lav.id)));
      const comAnt = calcGanhoLavador(ordensMesAnterior, lav.id, lav.comissao);
      ctx += `• *${lav.nome}*: *${qtdAnt}* ordem(ns), faturamento *R$ ${fmtValor(fatAnt)}*, comissão *R$ ${fmtValor(comAnt)}*\n`;
    }
    ctx += '\n';

    // Adiantamentos pendentes
    if (adiantamentos.length > 0) {
      ctx += `Adiantamentos pendentes (total):\n`;
      for (const a of adiantamentos) {
        ctx += `• *${a.lavador.nome}*: *R$ ${fmtValor(a.valor)}*\n`;
      }
      ctx += '\n';
    }

    // Fechamentos de comissão do mês (se houver)
    if (fechamentosMes.length > 0) {
      ctx += `Fechamentos de comissão no mês:\n`;
      for (const f of fechamentosMes) {
        ctx += `• *${f.lavador.nome}*: *R$ ${fmtValor(f.valorPago)}* em ${f.data.toLocaleDateString('pt-BR')}\n`;
      }
      ctx += '\n';
    }

    return ctx;
  } catch (error) {
    console.error('[WhatsApp Context] Erro:', error);
    return 'Erro ao carregar contexto.';
  }
}

/*
 * Handler: /resumo — query direta ao banco
 */
async function handleResumoCommand(empresaId: string): Promise<string> {
  // Janela fixa 07:00–23:59 BRT do dia atual — sem depender de horarioAbertura
  const { start, end } = getTodayFixedRangeBRT();

  const [ordens, caixa] = await Promise.all([
    // Só FINALIZADAS com dataFim dentro da janela de hoje
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: start, lte: end } },
      include: { pagamentos: { select: { metodo: true, valor: true } } },
    }),
    prisma.caixaRegistro.findMany({
      where: { empresaId, data: { gte: start, lte: end } },
    }),
  ]);

  const fat      = faturamentoSemCortesia(ordens);
  const entradas = await entradasPagas(empresaId, start, end);
  const saidas   = caixa.filter(c => c.tipo === 'SAIDA').reduce((s, c) => s + c.valor, 0);

  return `📊 *RESUMO DO DIA*\n\n` +
    `✅ Ordens finalizadas: *${ordens.length}* | Faturamento: *R$ ${fmtValor(fat)}*\n\n` +
    `💰 CAIXA:\n` +
    `Entradas: *R$ ${fmtValor(entradas)}* | Saídas: *R$ ${fmtValor(saidas)}*\n` +
    `Saldo: *R$ ${fmtValor((entradas - saidas))}*\n\n` +
    `_Ordem por ordem, pátio e despesas: envie *relatório de hoje*_`;
}

/*
 * Handler: /faturamento [nome] — faturamento bruto por lavador (semana + mês atuais)
 */
async function handleFaturamentoCommand(empresaId: string, textoLivre?: string): Promise<string> {
  // Extrai período em linguagem natural do texto (ex: "Felipe 15 dias atrás", "semana", "mes")
  // — o que sobra depois de remover a expressão de período é o filtro de nome.
  let nomeFiltro = textoLivre;
  let periodoCustom: { inicio: Date; fim: Date; label: string } | null = null;

  if (textoLivre) {
    const periodo = extrairPeriodoBusca(textoLivre);
    if (periodo) {
      periodoCustom = periodo;
      nomeFiltro = periodo.resto || undefined;
    }
  }

  // "faturamento lavadores"/"faturamento todos"/"faturamento total" — sem filtro, lista geral
  if (nomeFiltro && /^(lavadores|todos|todas|total|geral)$/i.test(nomeFiltro.trim())) nomeFiltro = undefined;

  let lavadorFiltroId: string | null = null;
  let lavadorFiltroNome: string | null = null;

  if (nomeFiltro) {
    const lav = await prisma.lavador.findFirst({
      where: { empresaId, nome: { contains: nomeFiltro, mode: 'insensitive' } },
      select: { id: true, nome: true },
    });
    if (!lav) return `❌ Não encontrei nenhum lavador chamado "${nomeFiltro}". Confira o nome e tente de novo.`;
    lavadorFiltroId = lav.id;
    lavadorFiltroNome = lav.nome;
  }

  const buscarPeriodo = async (range: { start: Date; end: Date }) => {
    const ordens = await prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: range.start, lte: range.end } },
      select: {
        valorTotal: true,
        lavadorId: true,
        lavador: { select: { nome: true } },
        ordemLavadores: { select: { lavadorId: true, lavador: { select: { nome: true } } } },
        pagamentos: { select: { metodo: true, valor: true } },
      },
    });
    return faturamentoBrutoPorLavador(ordens as any);
  };

  const formatarLista = (mapa: Map<string, { nome: string; bruto: number; ordens: number }>) => {
    let entries = [...mapa.entries()];
    if (lavadorFiltroId) entries = entries.filter(([id]) => id === lavadorFiltroId);
    if (entries.length === 0) return lavadorFiltroNome ? `_${lavadorFiltroNome} sem ordens no período._` : '_Sem dados no período._';
    return entries
      .sort((a, b) => b[1].bruto - a[1].bruto)
      .map(([, v]) => `• *${v.nome}*: R$ ${fmtValor(v.bruto)} (${v.ordens} ord.)`)
      .join('\n');
  };

  const titulo = lavadorFiltroNome ? `📊 *Faturamento — ${lavadorFiltroNome}*` : `📊 *Faturamento Bruto por Lavador*`;

  if (periodoCustom) {
    const mapa = await buscarPeriodo({ start: periodoCustom.inicio, end: periodoCustom.fim });
    return `${titulo}\n\n*${periodoCustom.label}:*\n${formatarLista(mapa)}`;
  }

  // Sem período especificado: últimos 7 dias (evita ficar vazio se hoje for domingo) + mês civil atual
  const semanaDefault = extrairPeriodoBusca('semana')!;
  const [ano, mes] = getTodayStrBRT().split('-').map(Number);
  const [mapaSemana, mapaMes] = await Promise.all([
    buscarPeriodo({ start: semanaDefault.inicio, end: semanaDefault.fim }),
    buscarPeriodo(getMonthRangeBRT(ano, mes)),
  ]);

  return `${titulo}\n\n*Últimos 7 dias:*\n${formatarLista(mapaSemana)}\n\n*Mês atual:*\n${formatarLista(mapaMes)}`;
}

/*
 * Handler: /lavadores — query direta ao banco
 */
async function handleLavadoresCommand(empresaId: string): Promise<string> {
  const { start, end } = getTodayFixedRangeBRT();

  const [lavadores, ordens] = await Promise.all([
    prisma.lavador.findMany({ where: { empresaId, ativo: true } }),
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: start, lte: end } },
      include: { ...INCLUDE_COMISSAO, pagamentos: { select: { metodo: true, valor: true } } },
    }),
  ]);

  if (lavadores.length === 0) return '❌ Nenhum lavador cadastrado.';

  let r = `👷 *LAVADORES HOJE*\n\n`;
  for (const lav of lavadores) {
    // Conta ordens onde o lavador participou (principal ou multi-lavador)
    const ords = ordens.filter(o =>
      o.lavadorId === lav.id || o.ordemLavadores.some(ol => ol.lavadorId === lav.id)
    );
    const fat = faturamentoSemCortesia(ords);
    // Comissão real gravada na ordem (já dividida entre os lavadores). Antes era valorTotal × %:
    // em ordem com 2 lavadores cada um aparecia com a comissão inteira.
    const com = ords.reduce((s, o) => s + ganhoNaOrdem(o, lav), 0);
    r += `• *${lav.nome}*: ${ords.length} ordem(ns) | Fat.: *R$ ${fmtValor(fat)}* | Com.: *R$ ${fmtValor(com)}*\n`;
  }

  return r.trim();
}

/*
 * Handler: /clientes — clientes atendidos hoje (query direta ao banco)
 */
async function handleClientesCommand(empresaId: string): Promise<string> {
  const { start, end } = getTodayFixedRangeBRT();

  const [ordensHoje, novosClientes] = await Promise.all([
    prisma.ordemServico.findMany({
      where: { empresaId, createdAt: { gte: start, lte: end }, status: { not: 'CANCELADO' as any } },
      include: { cliente: { select: { id: true, nome: true } }, veiculo: { select: { placa: true, modelo: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.cliente.count({ where: { empresaId, createdAt: { gte: start, lte: end } } }),
  ]);

  if (ordensHoje.length === 0) {
    return `👥 *CLIENTES HOJE*\n\n✅ Nenhum cliente atendido ainda hoje.`;
  }

  const porCliente = new Map<string, { nome: string; veiculos: Set<string>; total: number }>();
  for (const o of ordensHoje) {
    const c = porCliente.get(o.cliente.id) ?? { nome: o.cliente.nome, veiculos: new Set<string>(), total: 0 };
    if (o.veiculo?.placa) c.veiculos.add(o.veiculo.placa);
    c.total += o.valorTotal;
    porCliente.set(o.cliente.id, c);
  }

  let r = `👥 *CLIENTES HOJE*\n\n`;
  r += `${porCliente.size} cliente(s) · ${ordensHoje.length} ordem(ns)`;
  if (novosClientes > 0) r += ` · ${novosClientes} novo(s) cadastro(s)`;
  r += `\n\n`;

  for (const c of porCliente.values()) {
    r += `• *${c.nome}* — ${[...c.veiculos].join(', ') || '—'} · *R$ ${fmtValor(c.total)}*\n`;
  }

  return r.trim();
}

/*
 * Handler: /caixa — query direta ao banco
 */
async function handleCaixaCommand(empresaId: string): Promise<string> {
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { horarioAbertura: true } });
  const { start, end } = getWorkdayRangeBRT(new Date(), empresa?.horarioAbertura ?? undefined);

  // Entradas de verdade vêm de Pagamento (dinheiro efetivamente recebido) — CaixaRegistro.tipo
  // "ENTRADA" nunca é criado no sistema, só existe "SAIDA". Usar isso aqui sempre dava R$0,00.
  // Mesma regra do caixa do sistema (getResumoDia): cortesia não entra; sangria sai do saldo
  const [pagamentos, saidasRegistros] = await Promise.all([
    prisma.pagamento.findMany({
      where: { empresaId, status: 'PAGO', metodo: { not: 'CORTESIA' as any }, pagoEm: { gte: start, lte: end } },
      select: { valor: true },
    }),
    prisma.caixaRegistro.findMany({
      where: { empresaId, tipo: { in: ['SAIDA', 'SANGRIA'] as any }, data: { gte: start, lte: end } },
      orderBy: { data: 'desc' },
    }),
  ]);

  const entradas = pagamentos.reduce((s, p) => s + p.valor, 0);
  const saidas = saidasRegistros.reduce((s, c) => s + c.valor, 0);

  let r = `💰 *CAIXA DO DIA*\n\n`;
  r += `Entradas: *R$ ${fmtValor(entradas)}*\n`;
  r += `Saídas: *R$ ${fmtValor(saidas)}*\n`;
  r += `Saldo: *R$ ${fmtValor((entradas - saidas))}*`;

  const ultSaidas = saidasRegistros.slice(0, 5);
  if (ultSaidas.length > 0) {
    r += `\n\n📋 Últimas saídas:\n`;
    for (const s of ultSaidas) {
      r += `• ${s.descricao}: *R$ ${fmtValor(s.valor)}*\n`;
    }
  }

  return r.trim();
}

/*
 * Handler: /pendentes — query direta ao banco
 */
async function handlePendentesCommand(empresaId: string): Promise<string> {
  const ordens = await prisma.ordemServico.findMany({
    where: { empresaId, status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] } },
    include: {
      veiculo: { select: { modelo: true, placa: true } },
      lavador: { select: { nome: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });

  if (ordens.length === 0) return '✅ Nenhuma ordem ativa no momento.';

  const lbl: Record<string, string> = {
    PENDENTE: 'PENDENTE', EM_ANDAMENTO: 'EM ANDAMENTO', AGUARDANDO_PAGAMENTO: 'AGUARD. PAGAMENTO',
  };

  let r = `⏳ *ORDENS ATIVAS (${ordens.length})*\n\n`;
  for (const o of ordens) {
    const modelo = (o.veiculo?.modelo ?? 'Item avulso').toUpperCase();
    r += `#${o.numeroOrdem} · ${modelo} ${o.veiculo?.placa ?? ''} · *R$ ${fmtValor(o.valorTotal)}*\n`;
    r += `  ${lbl[o.status] ?? o.status} · ${o.lavador?.nome ?? '(sem lavador)'}\n\n`;
  }

  return r.trim();
}

/*
 * Handler: conferência [dia] — só admin (pedido do dono em 12/11/2026).
 * Todas as OS finalizadas no dia, para bater com o caixa: particulares com modelo, valor e forma de
 * pagamento; frota vinculada (Localiza, empresa ou irmãs) com placa, modelo e valor. No fim, subtotal de
 * cada grupo, total por forma de pagamento e total geral. Mesma janela do "resumo" (07:00–23:59 BRT).
 */
async function handleConferenciaDia(empresaId: string, data: Date | null): Promise<string> {
  const brl = (n: number) => 'R$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dateStr = data ? new Date(data.getTime() - 3 * 3600000).toISOString().split('T')[0] : getTodayStrBRT();
  const { start, end } = getFixedDayRangeBRT(dateStr);

  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { nome: true, usuarioId: true } });
  const irmas = empresa
    ? (await prisma.empresa.findMany({ where: { usuarioId: empresa.usuarioId }, select: { id: true } })).map(e => e.id)
    : [empresaId];
  // Clientes de frota vinculada (mesma regra do backend: solicitacao_vinculos da empresa ou irmãs)
  const vinc = await prisma.$queryRaw<{ clienteId: string }[]>`
    SELECT "clienteId" FROM solicitacao_vinculos
    WHERE "empresaId" = ANY(${irmas}::text[]) AND ativo = true AND "clienteId" IS NOT NULL`;
  const frota = new Set(vinc.map(v => v.clienteId));

  const [ordens, aguardando] = await Promise.all([
    prisma.ordemServico.findMany({
      where: { empresaId, status: 'FINALIZADO' as any, dataFim: { gte: start, lte: end } },
      select: {
        numeroOrdem: true, valorTotal: true, clienteId: true, itemAvulso: true,
        veiculo: { select: { placa: true, modelo: true } },
        pagamentos: { select: { metodo: true, valor: true } },
      },
      orderBy: { dataFim: 'asc' },
    }),
    // Frota finalizada pela equipe e ainda não confirmada — fora da conta, só avisa
    prisma.ordemServico.count({
      where: { empresaId, status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any }, NOT: { frotaPedido: { equals: Prisma.DbNull } } },
    }),
  ]);

  const [a, m, d] = dateStr.split('-').map(Number);
  const titulo = `📋 *CONFERÊNCIA DO DIA*\n_${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${a} · ${nomeDiaSemana(new Date(a, m - 1, d))}${empresa ? ` · ${empresa.nome}` : ''}_`;
  const avisoFrota = aguardando ? `\n\n⏳ ${aguardando} ordem(ns) da frota esperando confirmação — fora desta conta.` : '';
  if (!ordens.length) return `${titulo}\n\nNenhuma ordem finalizada nesse dia.${avisoFrota}`;

  const cortesiaDe = (o: typeof ordens[number]) => o.pagamentos.filter(p => p.metodo === 'CORTESIA').reduce((s, p) => s + p.valor, 0);
  const particulares = ordens.filter(o => !frota.has(o.clienteId));
  const daFrota = ordens.filter(o => frota.has(o.clienteId));

  const porMetodo = new Map<string, number>();
  const somaMetodo = (metodo: string, v: number) => porMetodo.set(metodo, (porMetodo.get(metodo) ?? 0) + v);

  const linhasPart = particulares.map(o => {
    const carro = o.veiculo?.modelo || o.itemAvulso || (o.veiculo ? 'Carro' : 'Item avulso');
    let pag: string;
    if (!o.pagamentos.length) { pag = 'PENDENTE'; somaMetodo('PENDENTE', o.valorTotal); }
    else {
      for (const p of o.pagamentos) somaMetodo(formatarMetodo(p.metodo), p.valor);
      pag = o.pagamentos.length === 1
        ? formatarMetodo(o.pagamentos[0].metodo)
        : o.pagamentos.map(p => `${formatarMetodo(p.metodo)} ${brl(p.valor)}`).join(' + ');
    }
    return `#${o.numeroOrdem} ${carro.toUpperCase()} · ${brl(o.valorTotal)} · *${pag}*`;
  });
  const linhasFrota = daFrota.map(o =>
    `${o.veiculo?.placa || o.itemAvulso || `#${o.numeroOrdem}`}${o.veiculo?.modelo ? ` ${o.veiculo.modelo.toUpperCase()}` : ''} · ${brl(o.valorTotal)}`);

  const subPart = particulares.reduce((s, o) => s + o.valorTotal - cortesiaDe(o), 0);
  const subFrota = daFrota.reduce((s, o) => s + o.valorTotal - cortesiaDe(o), 0);
  const cortesia = ordens.reduce((s, o) => s + cortesiaDe(o), 0);

  const blocos: string[] = [titulo];
  if (linhasPart.length) blocos.push(`👤 *PARTICULARES (${linhasPart.length})*\n${linhasPart.join('\n')}\nSubtotal: *${brl(subPart)}*`);
  if (linhasFrota.length) blocos.push(`🚗 *FROTA (${linhasFrota.length})*\n${linhasFrota.join('\n')}\nSubtotal: *${brl(subFrota)}*`);
  if (porMetodo.size) {
    const lista = [...porMetodo.entries()].sort((x, y) => y[1] - x[1]);
    blocos.push(`💳 *PARTICULARES POR PAGAMENTO*\n${lista.map(([k, v]) => `${k}: *${brl(v)}*`).join('\n')}`);
  }
  const totais = [
    `👤 Particulares: *${brl(subPart)}*`,
    linhasFrota.length ? `🚗 Frota: *${brl(subFrota)}*` : '',
    cortesia > 0.009 ? `🎁 Cortesia (fora do total): ${brl(cortesia)}` : '',
  ].filter(Boolean);
  blocos.push(`🧾 *TOTAIS*\n${totais.join('\n')}\n\n💰 *TOTAL GERAL: ${brl(subPart + subFrota)}* · ${ordens.length} ordem(ns)`);

  return blocos.join('\n\n') + avisoFrota;
}

/*
 * Handler: placas [cliente] [período] — conferência das placas faturadas, pra prestar contas
 * com cliente de frota (ex.: "placas localiza outubro", "placas localiza 01/10 a 15/10").
 * Faturada = ordem FINALIZADA, no dia em que foi concluída. Sem período → mês atual.
 */
async function handlePlacasCommand(empresaId: string, textoLivre = ''): Promise<string> {
  const fmtDia = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
  const brl = (n: number) => 'R$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  let inicio: Date, fim: Date, label: string, resto = textoLivre;
  const DATA = /\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/.source;
  const periodo = extrairPeriodoBusca(textoLivre);
  const intervalo = periodo ? null : parseDateRangeFromMessage(textoLivre);
  const dia = periodo || intervalo ? null : parseDateFromMessage(textoLivre);
  if (periodo) {
    ({ inicio, fim, label } = periodo);
    resto = periodo.resto;
  } else if (intervalo) {
    ({ inicio, fim } = intervalo);
    label = `${fmtDia(inicio)} a ${fmtDia(fim)}`;
    resto = textoLivre.replace(new RegExp(`${DATA}[\\s\\S]*${DATA}`), '');
  } else if (dia) {
    inicio = dia;
    fim = new Date(dia); fim.setHours(23, 59, 59, 999);
    label = fmtDia(dia);
    resto = textoLivre.replace(new RegExp(`${DATA}|\\b(?:hoje|ontem|anteontem)\\b`, 'i'), '');
  } else {
    const [ano, mes] = getTodayStrBRT().split('-').map(Number);
    ({ start: inicio, end: fim } = getMonthRangeBRT(ano, mes));
    label = 'mês atual';
  }

  // O que sobra é o cliente ("localiza", "da localiza", "faturadas da localiza do dia")
  const termo = resto
    .replace(/(^|\s)(faturad[ao]s?|cliente|d[aoe]s?|dia|no|na|em|at[eé]|a|ao)(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  let clienteId: string | null = null;
  let clienteNome = 'todos os clientes';
  if (termo) {
    const achados = await prisma.cliente.findMany({
      where: { empresaId, nome: { contains: termo, mode: 'insensitive' } },
      select: { id: true, nome: true },
      orderBy: { nome: 'asc' },
      take: 20,
    });
    // "Localiza" é um cliente; "Bruno localiza" é outro — nome exato vence o parcial
    const exatos = achados.filter((c) => c.nome.trim().toLowerCase() === termo.toLowerCase());
    const alvo = exatos.length ? exatos : achados;
    if (!alvo.length) return `❌ Não encontrei cliente chamado "${termo}".`;
    if (alvo.length > 1) {
      return `🔎 Achei ${alvo.length} clientes com "${termo}":\n${alvo.map((c) => `• ${c.nome}`).join('\n')}\n\n` +
        `_Manda de novo com o nome completo, ex.: *placas ${alvo[0].nome.toLowerCase()} mês*_`;
    }
    clienteId = alvo[0].id;
    clienteNome = alvo[0].nome;
  }

  const LIMITE = 1000;
  const ordens = await prisma.ordemServico.findMany({
    where: {
      empresaId,
      status: 'FINALIZADO' as any,
      dataFim: { gte: inicio, lte: fim },
      ...(clienteId ? { clienteId } : {}),
    },
    select: {
      numeroOrdem: true, valorTotal: true, dataFim: true, itemAvulso: true,
      cliente: { select: { nome: true } },
      veiculo: { select: { placa: true } },
      pagamentos: { where: { status: 'PAGO' }, select: { valor: true } },
    },
    orderBy: { dataFim: 'asc' },
    take: LIMITE,
  });

  const titulo = `🚗 *Placas faturadas — ${clienteNome}*`;
  if (!ordens.length) return `${titulo}\n📅 ${label}\n\nNenhuma ordem finalizada nesse período.`;

  const total = ordens.reduce((s, o) => s + o.valorTotal, 0);
  const vezes = new Map<string, number>();
  for (const o of ordens) if (o.veiculo?.placa) vezes.set(o.veiculo.placa, (vezes.get(o.veiculo.placa) ?? 0) + 1);
  let semPagamento = 0;

  const porDia = new Map<string, string[]>();
  for (const o of ordens) {
    const pago = o.pagamentos.reduce((s, p) => s + p.valor, 0);
    const emAberto = pago + 0.01 < o.valorTotal;
    if (emAberto) semPagamento++;
    const item = o.veiculo?.placa ?? (o.itemAvulso || 'item avulso');
    const marcas = `${(vezes.get(o.veiculo?.placa ?? '') ?? 0) > 1 ? ' 🔁' : ''}${emAberto ? ' ⏳' : ''}`;
    const k = fmtDia(o.dataFim!);
    porDia.set(k, [...(porDia.get(k) ?? []), `${item} · ${brl(o.valorTotal)} · #${o.numeroOrdem}${clienteId ? '' : ` · ${o.cliente.nome}`}${marcas}`]);
  }

  const blocos = [...porDia.entries()].map(([d, linhas]) => `*${d}* (${linhas.length})\n${linhas.join('\n')}`);
  const repetidas = [...vezes.entries()].filter(([, n]) => n > 1);
  const rodape = [
    repetidas.length ? `🔁 Placa repetida no período: ${repetidas.map(([p, n]) => `${p} (${n}x)`).join(', ')}` : '',
    semPagamento ? `⏳ ${semPagamento} ordem(ns) sem pagamento completo registrado` : '',
    ordens.length === LIMITE ? `_Lista cortada em ${LIMITE} ordens — peça um período menor._` : '',
  ].filter(Boolean);

  return `${titulo}\n📅 ${label} · *${ordens.length} carro(s)* · *${brl(total)}*\n\n${blocos.join('\n\n')}` +
    (rodape.length ? `\n\n${rodape.join('\n')}` : '');
}

/*
 * Handler: /ajuda
 */
function handleAjudaCommand(): string {
  return `📚 *COMANDOS*\n\n` +
    `*Dia a dia:*\n` +
    `resumo · lavadores · caixa · pendentes · pátio\n\n` +
    `*Despesas:*\n` +
    `saída 50 · saída de gasolina 80\n` +
    `gastei 120 conta de luz · despesa 200 pix\n` +
    `adiantamento de 150 · nova saída\n\n` +
    `*Caixa:*\n` +
    `fechamento · fechamento ontem · fechamento 02/04\n\n` +
    `*Conferência do dia:*\n` +
    `conferência · conferência ontem · conferência 10/11\n\n` +
    `*Conferência de placas:*\n` +
    `placas localiza outubro · placas localiza 01/10 a 15/10\n` +
    `placas semana _(todos os clientes)_\n\n` +
    `*Relatórios:*\n` +
    `relatório ontem · relatório 02/04\n` +
    `relatório semanal · últimos 15 dias\n` +
    `relatório de 01/04 a 07/04\n\n` +
    `*Multi-empresa:*\n` +
    `resumo das duas · caixa de todas · lavadores das duas\n\n` +
    `*Comissões e Vales:*\n` +
    `comissões em aberto · comissão [nome]\n` +
    `vale [nome] · vales em aberto\n\n` +
    `*Saídas:*\n` +
    `saídas · saídas hoje · saídas semana · saídas mês\n` +
    `saídas 01/04 · saídas de 01/04 a 07/04\n` +
    `resumo das saídas _(menu por período + categoria)_\n\n` +
    `*Avarias:*\n` +
    `reports · ver avarias · tem report · fotos de avaria\n\n` +
    `*PIX:*\n` +
    `ordens · pix [nº] · reenviar pix [nº]\n\n` +
    `*Empresa:*\n` +
    `trocar empresa · trocar para [nome]\n\n` +
    `_Qualquer pergunta livre → respondo com IA_`;
}

/*
 * Monta contexto de lavador para o Groq responder de forma conversacional e pessoal.
 * Usado quando a pergunta é "como tá o Felipe?" e não "relatório do Felipe".
 */
/**
 * Números de um lavador, pela mesma regra do resto do bot e do sistema: hoje e mês contam só
 * ordens FINALIZADAS pela data de finalização (BRT); "em aberto" é a comissão não paga de
 * qualquer data (comissaoRegras). Antes contava ordens abertas pela data de criação e o
 * "a receber" era comissão do mês − vales, ignorando o que já tinha sido pago.
 */
async function dadosDoLavador(empresaId: string, lavador: LavadorComissao) {
  const { start: diaStart, end: diaEnd } = getTodayFixedRangeBRT();
  const [ano, mes] = getTodayStrBRT().split('-').map(Number);
  const { start: mesStart, end: mesEnd } = getMonthRangeBRT(ano, mes);
  const filtroLav = { OR: [{ lavadorId: lavador.id }, { ordemLavadores: { some: { lavadorId: lavador.id } } }] };
  const inc = { ...INCLUDE_COMISSAO, pagamentos: { select: { metodo: true, valor: true } } };
  const [ordensDia, ordensMes, aberto, vales] = await Promise.all([
    prisma.ordemServico.findMany({ where: { empresaId, status: 'FINALIZADO', ...filtroLav, dataFim: { gte: diaStart, lte: diaEnd } }, include: inc }),
    prisma.ordemServico.findMany({ where: { empresaId, status: 'FINALIZADO', ...filtroLav, dataFim: { gte: mesStart, lte: mesEnd } }, include: inc }),
    comissaoEmAbertoDoLavador(empresaId, lavador),
    prisma.adiantamento.aggregate({ where: { empresaId, lavadorId: lavador.id, status: 'PENDENTE' }, _sum: { valor: true } }),
  ]);
  return {
    ordensDia: ordensDia.length,
    fatDia: faturamentoSemCortesia(ordensDia),
    comDia: ordensDia.reduce((s, o) => s + ganhoNaOrdem(o, lavador), 0),
    ordensMes: ordensMes.length,
    fatMes: faturamentoSemCortesia(ordensMes),
    comMes: ordensMes.reduce((s, o) => s + ganhoNaOrdem(o, lavador), 0),
    emAberto: aberto.total,
    ordensEmAberto: aberto.ordens.length,
    vales: vales._sum.valor ?? 0,
  };
}

async function buildContextLavadorConversacional(message: string, empresaId: string): Promise<string | null> {
  try {
    const lavadores = await prisma.lavador.findMany({ where: { empresaId, ativo: true } });
    const msgLower  = message.toLowerCase();
    const lavador   = lavadores.find(l =>
      msgLower.includes(l.nome.toLowerCase()) ||
      l.nome.toLowerCase().split(' ').some(p => p.length > 3 && msgLower.includes(p))
    );
    if (!lavador) return null;

    const d = await dadosDoLavador(empresaId, lavador);

    return `DADOS DO LAVADOR — responda de forma conversacional, pessoal e descontraída. ` +
      `Dê uma avaliação humana do desempenho: se tá fraco, diga com leveza; se tá bem, parabenize. ` +
      `Use os números, mas não liste friamente — comente sobre eles como quem conhece a pessoa. ` +
      `Use SÓ estes números, sem recalcular nem somar outros.\n\n` +
      `Lavador: ${lavador.nome} | Comissão: ${lavador.comissao}%\n` +
      `HOJE (ordens finalizadas): ${d.ordensDia} ordem(ns) | faturamento R$ ${fmtValor(d.fatDia)} | comissão R$ ${fmtValor(d.comDia)}\n` +
      `MÊS (ordens finalizadas): ${d.ordensMes} ordem(ns) | faturamento R$ ${fmtValor(d.fatMes)} | comissão ganha R$ ${fmtValor(d.comMes)}\n` +
      `COMISSÃO EM ABERTO (todas as finalizadas ainda não pagas, de qualquer data): R$ ${fmtValor(d.emAberto)} em ${d.ordensEmAberto} ordem(ns) | vales a descontar R$ ${fmtValor(d.vales)} | a receber R$ ${fmtValor(d.emAberto - d.vales)}`;
  } catch {
    return null;
  }
}

/*
 * Busca lavador específico por nome (parcial) — retorna dados do dia E do mês
 */
async function handleLavadorEspecifico(
  message: string,
  empresaId: string,
): Promise<string | null> {
  try {
    const lavadores = await prisma.lavador.findMany({
      where: { empresaId, ativo: true }
    });

    const messageLower = message.toLowerCase().trim();
    const lavador = lavadores.find(l =>
      l.nome.toLowerCase().includes(messageLower) ||
      messageLower.includes(l.nome.toLowerCase())
    );

    if (!lavador) return null;

    const d = await dadosDoLavador(empresaId, lavador);

    return `👤 *${lavador.nome.toUpperCase()}*\n\n` +
      `📅 HOJE (finalizadas):\n` +
      `  Ordens: *${d.ordensDia}* | Faturamento: *R$ ${fmtValor(d.fatDia)}*\n` +
      `  Comissão: *R$ ${fmtValor(d.comDia)}*\n\n` +
      `📆 MÊS ATUAL (finalizadas):\n` +
      `  Ordens: *${d.ordensMes}* | Faturamento: *R$ ${fmtValor(d.fatMes)}*\n` +
      `  Comissão ganha (${lavador.comissao}%): *R$ ${fmtValor(d.comMes)}*\n\n` +
      `💰 EM ABERTO (todas as datas):\n` +
      `  Comissão não paga: *R$ ${fmtValor(d.emAberto)}* (${d.ordensEmAberto} ordens)\n` +
      `  Vales a descontar: *R$ ${fmtValor(d.vales)}*\n` +
      `  A receber: *R$ ${fmtValor(d.emAberto - d.vales)}*`;
  } catch (error) {
    console.error('[WhatsApp] Erro ao buscar lavador:', error);
    return null;
  }
}

// ==========================================
// LANÇAMENTO DE SAÍDA VIA WHATSAPP
// ==========================================

// ==========================================
// SAÍDAS — FLUXO CONVERSACIONAL POR ETAPAS
// ==========================================

const FORMA_LABELS: Record<string, string> = {
  PIX: 'PIX', DINHEIRO: 'Dinheiro', CARTAO: 'Cartão', NFE: 'NFe',
};

/**
 * Determina a próxima etapa com base no que falta coletar
 */
function getNextSaidaStep(p: Partial<PendingSaida>): SaidaStep {
  if (!p.valor || p.valor <= 0) return 'valor';
  if (!p.descricao) return 'descricao';
  if (!p.formaPagamento) return 'formaPagamento';
  if (p.categoria === 'Adiantamento' && p.lavadorId === undefined) return 'lavador';
  if (p.categoria !== 'Adiantamento' && p.fornecedorNome === undefined) return 'fornecedor';
  return 'confirming';
}

/**
 * Retorna a pergunta/mensagem para a etapa atual
 */
function promptForSaidaStep(p: PendingSaida): string {
  switch (p.step) {
    case 'valor':
      return (
        `💸 *Lançar despesa*\n\n` +
        `💰 *Qual o valor?*\n` +
        `_Ex: 50, 120,50, 200_\n\n` +
        `_Envie "cancelar" para abortar._`
      );

    case 'descricao':
      return (
        `💸 *R$ ${fmtValor(p.valor)}*\n\n` +
        `📝 *O que foi pago? (descrição breve)*\n` +
        `_Ex: Produto químico, Conta de luz, Gasolina_`
      );

    case 'formaPagamento':
      return (
        `📝 _${p.descricao}_\n\n` +
        `💳 *Qual a forma de pagamento?*\n` +
        `1️⃣ Dinheiro\n2️⃣ PIX\n3️⃣ Cartão\n4️⃣ NFe`
      );

    case 'lavador': {
      const lista = p.lavadoresList.length > 0
        ? p.lavadoresList.map((l, i) => `${i + 1}️⃣ ${l.nome}`).join('\n')
        : '_(nenhum funcionário cadastrado)_';
      return (
        `👤 *Para qual funcionário é o adiantamento?*\n\n` +
        lista +
        `\n\n_Digite o número correspondente_`
      );
    }

    case 'fornecedor':
      return (
        `🏪 *Nome do fornecedor ou responsável?*\n` +
        `_(ou envie *pular* para deixar em branco)_`
      );

    case 'confirming': {
      const formaLabel = FORMA_LABELS[p.formaPagamento || 'DINHEIRO'] || p.formaPagamento;
      const fornLine    = p.fornecedorNome ? `\n  🏪 ${p.fornecedorNome}` : '';
      const lavLine     = p.lavadorNome    ? `\n  👤 ${p.lavadorNome}` : '';
      return (
        `💸 *Confirmar despesa?*\n\n` +
        `  💰 *R$ ${fmtValor(p.valor)}*\n` +
        `  📝 ${p.descricao}\n` +
        `  💳 ${formaLabel}\n` +
        `  🏷️ ${p.categoria}` +
        lavLine +
        fornLine +
        `\n\n*sim* para lançar · *não* para cancelar`
      );
    }
  }
}

/**
 * Tenta parsear forma de pagamento de um texto livre
 */
function parseFormaPagamento(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (/^1$|dinheiro|esp[eé]cie/.test(t)) return 'DINHEIRO';
  if (/^2$|^pix$/.test(t)) return 'PIX';
  if (/^3$|cart[aã]o|cr[eé]dito|d[eé]bito/.test(t)) return 'CARTAO';
  if (/^4$|nf[e\-]?|nota\s*fiscal/.test(t)) return 'NFE';
  return null;
}

/**
 * Extrai o que for possível da mensagem inicial usando Groq.
 * Retorna null apenas se não conseguir extrair o valor.
 * descricao e formaPagamento podem ser null (serão coletados depois).
 */
async function extrairDadosSaida(message: string): Promise<{
  valor: number;
  descricao: string | null;
  formaPagamento: string | null;
  categoria: string;
  categoriaGasto: string;
} | null> {
  const prompt = `Extraia dados de uma saída financeira. Retorne APENAS JSON sem markdown.
Campos:
- valor: número (obrigatório; null se ausente)
- descricao: texto do que foi pago (null se não mencionado explicitamente)
- formaPagamento: "PIX" | "DINHEIRO" | "CARTAO" | "NFE" (null se não mencionado)
- categoria: "Despesa" | "Adiantamento" | "Outro" (padrão "Despesa")
- categoriaGasto: "Produtos" | "Contas" | "Manutenção" | "Vale/Adiantamento" | "Outros" — classificação
  pro relatório financeiro. "Produtos" = insumos/material usado no serviço (produto químico,
  cera, peça). "Contas" = despesas fixas recorrentes (aluguel, água, luz, internet). "Manutenção"
  = concerto/reparo de equipamento ou estrutura. "Vale/Adiantamento" = sempre que categoria for
  "Adiantamento". "Outros" = quando não se encaixa claramente ou não há descrição.

Regras:
- formaPagamento: só preencha se o usuário mencionar explicitamente
- descricao: só preencha se descreve claramente o gasto; capitalize
- Se a mensagem tiver "adiantamento" → categoria = "Adiantamento" e categoriaGasto = "Vale/Adiantamento"

Exemplos:
"saida 50 material de limpeza pix" → {"valor":50,"descricao":"Material de limpeza","formaPagamento":"PIX","categoria":"Despesa","categoriaGasto":"Produtos"}
"gastei 120 conta de luz" → {"valor":120,"descricao":"Conta de luz","formaPagamento":null,"categoria":"Despesa","categoriaGasto":"Contas"}
"saida 120 dinheiro" → {"valor":120,"descricao":null,"formaPagamento":"DINHEIRO","categoria":"Despesa","categoriaGasto":"Outros"}
"despesa 80 conserto da máquina" → {"valor":80,"descricao":"Conserto da máquina","formaPagamento":null,"categoria":"Despesa","categoriaGasto":"Manutenção"}
"adiantamento 200" → {"valor":200,"descricao":null,"formaPagamento":null,"categoria":"Adiantamento","categoriaGasto":"Vale/Adiantamento"}

Mensagem: "${message}"`;

  try {
    const resposta = await chatCompletion(prompt, '', 'Retorne APENAS o JSON, sem texto adicional, sem markdown.');
    const json = resposta.replace(/```json?|```/g, '').trim();
    const dados = JSON.parse(json);
    const valor = Number(dados.valor);
    if (!dados.valor || isNaN(valor) || valor <= 0) return null;
    const CATEGORIAS_VALIDAS = ['Produtos', 'Contas', 'Manutenção', 'Vale/Adiantamento', 'Outros'];
    return {
      valor,
      descricao: dados.descricao || null,
      formaPagamento: dados.formaPagamento || null,
      categoria: dados.categoria || 'Despesa',
      categoriaGasto: CATEGORIAS_VALIDAS.includes(dados.categoriaGasto) ? dados.categoriaGasto : 'Outros',
    };
  } catch {
    return null;
  }
}

/**
 * Ponto de entrada: detectou intenção de saída na mensagem inicial
 */
async function handleSaidaWhatsapp(message: string, from: string, senderName: string, empresaId: string): Promise<string> {
  const dados = await extrairDadosSaida(message);
  const pendingKey = from; // chave = JID; empresa vem do adminContextStore

  const pending: PendingSaida = {
    valor:          dados?.valor ?? 0,
    descricao:      dados?.descricao ?? null,
    formaPagamento: dados?.formaPagamento ?? null,
    categoria:      dados?.categoria ?? 'Despesa',
    categoriaGasto: dados?.categoriaGasto ?? 'Outros',
    fornecedorNome: undefined,
    lavadorId:      undefined,
    lavadorNome:    undefined,
    lavadoresList:  [],
    step:           'valor', // será recalculado abaixo
    empresaId,
    userName:       senderName,
    expiresAt:      Date.now() + 10 * 60 * 1000,
  };

  pending.step = getNextSaidaStep(pending);

  // Se o próximo step é lavador, pré-carrega a lista
  if (pending.step === 'lavador') {
    pending.lavadoresList = await prisma.lavador.findMany({
      where: { empresaId, ativo: true },
      select: { id: true, nome: true },
      orderBy: { nome: 'asc' },
    });
  }

  pendingSaidas.set(pendingKey, pending);
  return promptForSaidaStep(pending);
}

/**
 * Processa resposta do usuário em uma etapa de coleta ativa
 */
async function handlePendingSaidaStep(message: string, pendingKey: string, senderName: string): Promise<string> {
  const pending = pendingSaidas.get(pendingKey)!;
  const resp = message.trim();
  const lower = resp.toLowerCase();

  // Cancelamento a qualquer momento
  if (/^(n[aã]o|nao|cancelar|cancel|sair|abortar|parar)$/.test(lower)) {
    pendingSaidas.delete(pendingKey);
    return '❌ Lançamento cancelado.';
  }

  // Renova sessão (usuário está ativo)
  pending.expiresAt = Date.now() + 10 * 60 * 1000;

  switch (pending.step) {
    case 'valor': {
      const val = parseFloat(resp.replace(',', '.').replace(/[^\d.]/g, ''));
      if (!val || val <= 0) {
        return '⚠️ Informe um valor válido.\n_Ex: 50, 120,50, 200_';
      }
      pending.valor = val;
      break;
    }

    case 'descricao': {
      if (resp.length < 2) {
        return '⚠️ Descrição muito curta. Descreva melhor o gasto.\nEx: _Produto químico_, _Conta de luz_';
      }
      pending.descricao = resp.charAt(0).toUpperCase() + resp.slice(1);
      break;
    }

    case 'formaPagamento': {
      const forma = parseFormaPagamento(resp);
      if (!forma) {
        return (
          `❓ Não reconheci a forma de pagamento. Escolha:\n` +
          `1️⃣ Dinheiro\n2️⃣ PIX\n3️⃣ Cartão\n4️⃣ NFe`
        );
      }
      pending.formaPagamento = forma;
      break;
    }

    case 'lavador': {
      const num = parseInt(resp, 10);
      if (!isNaN(num) && num >= 1 && num <= pending.lavadoresList.length) {
        const lav = pending.lavadoresList[num - 1];
        pending.lavadorId   = lav.id;
        pending.lavadorNome = lav.nome;
      } else {
        const lista = pending.lavadoresList.map((l, i) => `${i + 1}️⃣ ${l.nome}`).join('\n');
        return (
          `❓ Opção inválida. Escolha digitando o número:\n\n` +
          lista
        );
      }
      break;
    }

    case 'fornecedor': {
      if (/^(pular|skip|n[aã]o|nao|nenhum|-)$/.test(lower)) {
        pending.fornecedorNome = null;
      } else {
        pending.fornecedorNome = resp;
      }
      break;
    }

    case 'confirming': {
      if (/^(sim|s|yes|confirmar|confirma|ok)$/.test(lower)) {
        return await confirmarSaida(pendingKey, senderName);
      }
      pendingSaidas.delete(pendingKey);
      return '❌ Lançamento cancelado.';
    }
  }

  // Avança para próxima etapa
  pending.step = getNextSaidaStep(pending);

  // Se o próximo step é lavador, carrega a lista de funcionários
  if (pending.step === 'lavador' && pending.lavadoresList.length === 0) {
    pending.lavadoresList = await prisma.lavador.findMany({
      where: { empresaId: pending.empresaId, ativo: true },
      select: { id: true, nome: true },
      orderBy: { nome: 'asc' },
    });
  }

  pendingSaidas.set(pendingKey, pending);
  return promptForSaidaStep(pending);
}

/**
 * Cria o CaixaRegistro após confirmação final
 */
async function confirmarSaida(pendingKey: string, senderName: string): Promise<string> {
  const pending = pendingSaidas.get(pendingKey);
  if (!pending) return '❌ Sessão expirada. Tente novamente.';
  pendingSaidas.delete(pendingKey);

  try {
    const finalDescricao = `[${pending.categoria}] ${pending.descricao || 'Saída'}`;
    const formaFinal = (pending.formaPagamento || 'DINHEIRO') as any;
    // Adiantamento sempre é "Vale/Adiantamento" — não depende do palpite da IA
    const categoriaGastoFinal = pending.categoria === 'Adiantamento' ? 'Vale/Adiantamento' : pending.categoriaGasto;

    // Lookup ou cria fornecedor se informado
    let fornecedorId: string | undefined;
    if (pending.fornecedorNome) {
      let fornecedor = await prisma.fornecedor.findFirst({
        where: { nome: pending.fornecedorNome, empresaId: pending.empresaId },
      });
      if (!fornecedor) {
        fornecedor = await prisma.fornecedor.create({
          data: { nome: pending.fornecedorNome, empresaId: pending.empresaId },
        });
      }
      fornecedorId = fornecedor.id;
    }

    const registro = await prisma.caixaRegistro.create({
      data: {
        empresaId: pending.empresaId,
        tipo: 'SAIDA',
        valor: pending.valor,
        formaPagamento: formaFinal,
        descricao: finalDescricao,
        categoriaGasto: categoriaGastoFinal,
        ...(fornecedorId ? { fornecedorId } : {}),
        origem: 'WHATSAPP',
        lancadoPor: senderName,
      },
    });

    // Se for adiantamento com lavador vinculado, cria o registro de adiantamento
    if (pending.categoria === 'Adiantamento' && pending.lavadorId) {
      await prisma.adiantamento.create({
        data: {
          valor:          pending.valor,
          lavadorId:      pending.lavadorId,
          empresaId:      pending.empresaId,
          caixaRegistroId: registro.id,
          status:         'PENDENTE',
        },
      });
    }

    const formaLabel = FORMA_LABELS[pending.formaPagamento || 'DINHEIRO'] || pending.formaPagamento;
    const fornLine  = pending.fornecedorNome ? `\n  🏪 ${pending.fornecedorNome}` : '';
    const lavLine   = pending.lavadorNome    ? `\n  👤 Funcionário: ${pending.lavadorNome}` : '';

    return (
      `✅ *Saída registrada!*\n\n` +
      `  💰 R$ ${fmtValor(pending.valor)}\n` +
      `  📝 ${pending.descricao || 'Saída'}\n` +
      `  💳 ${formaLabel}\n` +
      `  🏷️ ${pending.categoria}` +
      lavLine +
      fornLine +
      `\n  👤 ${senderName}`
    );
  } catch (error) {
    console.error('[WhatsApp] Erro ao criar saída:', error);
    return '❌ Erro ao registrar. Tente novamente.';
  }
}

// ==========================================
// COMANDOS PIX
// ==========================================

/**
 * Lista ordens ativas da empresa (admin: todas; lavador: só as suas)
 */
async function handleOrdensAtivas(empresaId: string, user: WhatsAppUser): Promise<string> {
  const statusAtivos = ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'];

  const where: Record<string, unknown> = { empresaId, status: { in: statusAtivos } };
  if (user.type === 'lavador') {
    where.OR = [
      { lavadorId: user.lavadorId },
      { ordemLavadores: { some: { lavadorId: user.lavadorId } } },
    ];
  }

  const ordens = await prisma.ordemServico.findMany({
    where: where as any,
    include: {
      veiculo: { select: { modelo: true, placa: true } },
      cliente: { select: { nome: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });

  if (ordens.length === 0) {
    return `📋 Nenhuma ordem ativa no momento.`;
  }

  const statusLabel: Record<string, string> = {
    PENDENTE: 'PENDENTE',
    EM_ANDAMENTO: 'EM ANDAMENTO',
    AGUARDANDO_PAGAMENTO: 'AGUARD. PAGAMENTO',
  };

  let r = `📋 *Ordens ativas agora (${ordens.length}):*\n\n`;
  for (const o of ordens) {
    const modelo = (o.veiculo?.modelo ?? 'Item avulso').toUpperCase();
    const placa = o.veiculo?.placa ?? '';
    const status = statusLabel[o.status] ?? o.status;
    r += `#${o.numeroOrdem} · ${modelo} ${placa} · *R$ ${fmtValor(o.valorTotal)}* · ${status}\n`;
  }

  r += `\n────────────────\n`;
  r += `Para gerar PIX: *pix [número]*\nEx: _pix ${ordens[0]?.numeroOrdem ?? '1'}_`;

  return r.trim();
}

/**
 * Gera ou reenvia QR Code PIX para uma ordem
 */
async function handlePixOrdem(
  numOrdem: number,
  empresaId: string,
  from: string,
  user: WhatsAppUser,
  reusar: boolean
): Promise<string> {
  // Buscar a ordem
  const ordem = await prisma.ordemServico.findFirst({
    where: { empresaId, numeroOrdem: numOrdem },
    include: {
      cliente: { select: { nome: true } },
      veiculo: { select: { modelo: true, placa: true } },
    },
  });

  if (!ordem) {
    return `❌ Ordem #${numOrdem} não encontrada.`;
  }

  // Lavador só pode gerar PIX das próprias ordens
  if (user.type === 'lavador') {
    const ehSua = ordem.lavadorId === user.lavadorId ||
      (await prisma.ordemServicoLavador.findFirst({
        where: { ordemId: ordem.id, lavadorId: user.lavadorId! },
      })) !== null;

    if (!ehSua) {
      return `❌ Você só pode gerar PIX para as suas próprias ordens.`;
    }
  }

  // Verificar status
  const statusAtivo = ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'];
  if (!statusAtivo.includes(ordem.status)) {
    return `❌ Ordem #${numOrdem} não está ativa (status: ${ordem.status}).`;
  }

  // Verificar integração bancária
  const bankIntegration = await prisma.bankIntegration.findUnique({
    where: { empresaId },
  });

  if (!bankIntegration || !bankIntegration.chavePix || !bankIntegration.ativo) {
    return `⚠️ Nenhuma integração bancária configurada.\n\nAcesse *Configurações → WhatsApp Bot → Integração PIX* para cadastrar sua chave PIX.`;
  }

  try {
    const { qrCodeBuffer, expiraEm, txId } = await gerarPixParaOrdem(ordem.id, empresaId, reusar);

    const cliente = ordem.cliente.nome;
    const modelo = (ordem.veiculo?.modelo ?? 'Item avulso').toUpperCase();
    const placa = ordem.veiculo?.placa ?? '';
    const expMin = Math.round((expiraEm.getTime() - Date.now()) / 60000);

    const caption =
      `💳 *PIX gerado para Ordem #${numOrdem}*\n\n` +
      `👤 ${cliente} · ${modelo} ${placa}\n` +
      `💰 *R$ ${fmtValor(ordem.valorTotal)}*\n` +
      `⏳ Válido por ${expMin} minuto(s)\n\n` +
      `Mostre este QR Code para o cliente escanear e pagar.`;

    // Enviar imagem diretamente (retornar string vazia para não duplicar msg)
    await sendImageBuffer(from, qrCodeBuffer, caption, { empresaId: ordem.empresaId, tipo: 'PIX' });
    return ''; // Baileys ignora string vazia

  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[PIX] Erro ao gerar QR Code:', error);
    return `❌ Erro ao gerar PIX: ${msg}`;
  }
}
