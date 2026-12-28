/**
 * Grava no banco o que o robô leu do Portal de Fornecedores da Localiza.
 * O cruzamento com as ordens e o aviso no WhatsApp ficam no backend
 * (localizaConferenciaService.ts) — aqui só se guarda o que o portal mostrou.
 */
import prisma from '../db';

/** Item como o portal devolve em /solicitacoes/{fornecedor}/2 e /centralizacao/.../itens */
export interface SlPortal {
  codigoSl: string | number;
  codigoCentralizacao?: string | number | null;
  placa: string;
  dataSolicitacao: string; // hora local de Brasília, sem fuso: "2026-11-27T16:45:59.86"
  codigoAgencia: string;
  valor: number;
  tipo?: number | null;
  situacaoSolicitacao?: string | null;
}

/** Nota como o portal devolve em /centralizacao/{cnpj}/fornecedor */
export interface NotaPortal {
  idCentralizacaoRac: string | number;
  nota: string | number;
  emissao?: string | null;
  vencimento?: string | null;
  placas?: number | null;
  valor?: number | null;
  pagamento?: { data?: string | null; valorRecebido?: number | null } | null;
  statusCentralizada?: string | null;
  cnpjFaturamento?: string | null;
  tipoCentralizada?: number | null;
}

export interface LeituraPortal {
  aguardando: SlPortal[];
  notas: NotaPortal[];
  /** itens por idCentralizacaoRac */
  itens: Record<string, SlPortal[]>;
}

/** Data do portal (hora de Brasília sem fuso) → Date */
export function dataPortal(s: string | null | undefined): Date | null {
  if (!s) return null;
  const t = /[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}-03:00`;
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}

const DIA = 864e5;

export async function salvarLeitura(usuarioId: string, l: LeituraPortal, agora = new Date()): Promise<{ sls: number; notas: number }> {
  let nSls = 0;
  const notaPorCent = new Map(l.notas.map(n => [String(n.idCentralizacaoRac), String(n.nota)]));

  const gravarSl = async (s: SlPortal, centralizacaoId: string | null) => {
    const abertura = dataPortal(s.dataSolicitacao);
    if (!abertura || !s.codigoSl || !s.placa) return;
    const dados = {
      placa: String(s.placa).toUpperCase().replace(/[^A-Z0-9]/g, ''),
      abertura,
      agencia: String(s.codigoAgencia || ''),
      valor: Number(s.valor) || 0,
      tipo: s.tipo ?? null,
      situacao: s.situacaoSolicitacao ?? null,
      vistoEm: agora,
      ...(centralizacaoId ? { centralizacaoId, nota: notaPorCent.get(centralizacaoId) ?? null } : {}),
    };
    await prisma.localizaPortalSl.upsert({
      where: { usuarioId_codigoSl: { usuarioId, codigoSl: String(s.codigoSl) } },
      create: { usuarioId, codigoSl: String(s.codigoSl), ...dados },
      update: dados,
    });
    nSls++;
  };

  for (const s of l.aguardando) await gravarSl(s, null);
  for (const [cent, itens] of Object.entries(l.itens)) for (const s of itens) await gravarSl(s, String(cent));

  for (const n of l.notas) {
    const dados = {
      nota: String(n.nota),
      emissao: dataPortal(n.emissao),
      vencimento: dataPortal(n.vencimento),
      placas: Number(n.placas) || 0,
      valor: Number(n.valor) || 0,
      recebido: n.pagamento?.valorRecebido ?? null,
      pagoEm: dataPortal(n.pagamento?.data),
      status: n.statusCentralizada ?? null,
      cnpjFaturamento: n.cnpjFaturamento ?? null,
      vistoEm: agora,
    };
    await prisma.localizaPortalNota.upsert({
      where: { usuarioId_centralizacaoId: { usuarioId, centralizacaoId: String(n.idCentralizacaoRac) } },
      create: { usuarioId, centralizacaoId: String(n.idCentralizacaoRac), ...dados },
      update: dados,
    });
  }

  const estado = await prisma.localizaConferencia.findUnique({ where: { usuarioId } });
  await prisma.localizaConferencia.upsert({
    where: { usuarioId },
    // A conferência começa onde o portal alcança: 30 dias para trás
    create: { usuarioId, inicioCobertura: new Date(agora.getTime() - 30 * DIA), ultimaSync: agora, ultimaTentativa: agora },
    update: {
      ultimaSync: agora, ultimaTentativa: agora, ultimoErro: null, pedirSyncEm: null,
      ...(estado?.inicioCobertura ? {} : { inicioCobertura: new Date(agora.getTime() - 30 * DIA) }),
    },
  });
  return { sls: nSls, notas: l.notas.length };
}

/** Quantas SLs de cada nota já estão gravadas — para só pedir ao portal os itens que faltam. */
export async function itensGravadosPorNota(usuarioId: string): Promise<Map<string, number>> {
  const g = await prisma.localizaPortalSl.groupBy({
    by: ['centralizacaoId'], where: { usuarioId, centralizacaoId: { not: null } }, _count: { _all: true },
  });
  return new Map(g.map(x => [String(x.centralizacaoId), x._count._all]));
}
