/**
 * Regra ÚNICA de comissão do bot — espelho de getDadosComissao (backend/caixaController) e
 * comissaoAbertaService (backend). Todo relatório do bot que mostra comissão usa isto, para a
 * Lina nunca mostrar um número calculado por outra regra. Se mudar lá, mudar aqui.
 *
 * - Ganho do lavador numa ordem: OrdemServicoLavador.ganho (já dividido entre os lavadores);
 *   ordem antiga sem linha pivot → ordem.comissao do lavador principal.
 * - Base ADICIONAL: recalcula só sobre itens adicionais, com o fator de desconto.
 * - Em aberto: ordem FINALIZADA com comissaoPaga=false no nível certo (pivot p/ multi-lavador,
 *   a própria ordem p/ lavador único), de qualquer data.
 */

import prisma from '../db';

export interface LavadorComissao { id: string; comissao: number; baseComissao?: string | null }

/** Campos da ordem que o cálculo precisa (usar em include/select das consultas). */
export const INCLUDE_COMISSAO = {
  items: { select: { tipo: true, subtotal: true } },
  ordemLavadores: { select: { lavadorId: true, ganho: true, comissaoPaga: true } },
} as const;

export function ganhoNaOrdem(o: any, lav: LavadorComissao): number {
  const pivots: any[] = o.ordemLavadores || [];
  const rel = pivots.find(r => r.lavadorId === lav.id);
  if (!rel && !(pivots.length === 0 && o.lavadorId === lav.id)) return 0; // não participou
  if (lav.baseComissao === 'ADICIONAL') {
    const numLav = rel ? Math.max(pivots.length, 1) : 1;
    const adicionais = (o.items || [])
      .filter((i: any) => i.tipo === 'ADICIONAL')
      .reduce((s: number, i: any) => s + (i.subtotal ?? 0), 0);
    const total: number = o.valorTotal ?? 0;
    const bruto = total + (o.desconto ?? 0);
    const fator = bruto > 0 ? total / bruto : 1;
    return adicionais * fator * (((lav.comissao ?? 0) / numLav) / 100);
  }
  return rel ? (rel.ganho ?? 0) : (o.comissao ?? 0);
}

/** Filtro de ordens com comissão EM ABERTO deste lavador (mesma regra da tela de Comissões). */
export function whereComissaoAberta(empresaId: string, lavadorId: string) {
  return {
    empresaId,
    status: 'FINALIZADO' as any,
    OR: [
      { ordemLavadores: { some: { lavadorId, comissaoPaga: false } } },
      { lavadorId, comissaoPaga: false, ordemLavadores: { none: {} } },
    ],
  };
}

/** Comissões em aberto de um lavador: ordens (com o ganho dele) e total. */
export async function comissaoEmAbertoDoLavador(
  empresaId: string,
  lav: LavadorComissao,
  includeExtra: Record<string, any> = {},
): Promise<{ ordens: Array<any & { ganhoLavador: number }>; total: number }> {
  const brutas = await prisma.ordemServico.findMany({
    where: whereComissaoAberta(empresaId, lav.id),
    include: { ...INCLUDE_COMISSAO, ...includeExtra },
    orderBy: { dataFim: 'desc' },
  });
  const ordens = brutas
    .map((o: any) => ({ ...o, ganhoLavador: ganhoNaOrdem(o, lav) }))
    .filter(o => o.ganhoLavador > 0);
  return { ordens, total: ordens.reduce((s, o) => s + o.ganhoLavador, 0) };
}

/** Em aberto de TODOS os lavadores da empresa, numa consulta só (para o contexto da IA). */
export async function comissoesEmAbertoDaEmpresa(
  empresaId: string,
  lavadores: LavadorComissao[],
): Promise<Map<string, { total: number; ordens: number }>> {
  const ordens = await prisma.ordemServico.findMany({
    where: {
      empresaId,
      status: 'FINALIZADO' as any,
      OR: [
        { ordemLavadores: { some: { comissaoPaga: false } } },
        { comissaoPaga: false, lavadorId: { not: null }, ordemLavadores: { none: {} } },
      ],
    },
    include: INCLUDE_COMISSAO,
  });
  const mapa = new Map<string, { total: number; ordens: number }>();
  for (const lav of lavadores) {
    let total = 0, n = 0;
    for (const o of ordens as any[]) {
      const rel = (o.ordemLavadores || []).find((r: any) => r.lavadorId === lav.id);
      const emAberto = rel ? !rel.comissaoPaga : (o.ordemLavadores.length === 0 && o.lavadorId === lav.id && !o.comissaoPaga);
      if (!emAberto) continue;
      const g = ganhoNaOrdem(o, lav);
      if (g > 0) { total += g; n++; }
    }
    if (n > 0) mapa.set(lav.id, { total, ordens: n });
  }
  return mapa;
}
