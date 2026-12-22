/**
 * Comissões em aberto por funcionário — base do lembrete de sábado (13h e 18h).
 *
 * "A pagar" segue a mesma regra da tela de Comissões (getDadosComissao em caixaController):
 * ordem FINALIZADA, comissão do lavador ainda não paga, comissaoPaga no nível certo
 * (ordemLavadores para multi-lavador, OrdemServico para lavador único) e base ADICIONAL
 * recalculada em tempo real. Se mudar lá, mudar aqui.
 *
 * "Por finalizar" são ordens ainda abertas (pendente / em andamento / aguardando pagamento):
 * a comissão já está calculada na ordem, mas só vira devida quando ela finalizar.
 */

import prisma from '../db';

export interface ComissaoAbertaLavador {
  lavadorId: string;
  nome: string;
  aPagar: number;         // comissão de ordens finalizadas ainda não paga
  ordensAPagar: number;
  porFinalizar: number;   // comissão prevista de ordens ainda abertas
  ordensAbertas: number;
  vales: number;          // adiantamentos pendentes (descontam no fechamento)
}

const STATUS_ABERTOS = ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as const;

function ganhoDaOrdem(ordem: any, lavadorId: string): number {
  const rel = (ordem.ordemLavadores || []).find((r: any) => r.lavadorId === lavadorId);
  const info = rel?.lavador ?? ordem.lavador;
  const base: string = info?.baseComissao ?? 'OS';
  if (base === 'ADICIONAL') {
    const pct: number = info?.comissao ?? 0;
    const numLav = rel ? Math.max((ordem.ordemLavadores || []).length, 1) : 1;
    const adicionais = (ordem.items || [])
      .filter((i: any) => i.tipo === 'ADICIONAL')
      .reduce((s: number, i: any) => s + (i.subtotal ?? 0), 0);
    // Finalizada: valorTotal já é o líquido e os itens guardam o bruto (ver getDadosComissao).
    // Aberta: desconto ainda é 0, então o fator dá 1.
    const total: number = ordem.valorTotal ?? 0;
    const bruto = total + (ordem.desconto ?? 0);
    const fator = bruto > 0 ? total / bruto : 1;
    return adicionais * fator * ((pct / numLav) / 100);
  }
  return rel ? (rel.ganho ?? 0) : (ordem.comissao ?? 0);
}

export async function comissoesEmAberto(empresaId: string): Promise<ComissaoAbertaLavador[]> {
  const include = {
    lavador: { select: { nome: true, comissao: true, baseComissao: true } },
    items: { select: { tipo: true, subtotal: true } },
    ordemLavadores: {
      select: {
        lavadorId: true, ganho: true, comissaoPaga: true,
        lavador: { select: { nome: true, comissao: true, baseComissao: true } },
      },
    },
  } as const;

  const [finalizadas, abertas, vales] = await Promise.all([
    prisma.ordemServico.findMany({
      where: {
        empresaId,
        status: 'FINALIZADO',
        OR: [
          { ordemLavadores: { some: { comissaoPaga: false } } },
          { comissaoPaga: false, lavadorId: { not: null }, ordemLavadores: { none: {} } },
        ],
      },
      include,
    }),
    prisma.ordemServico.findMany({
      where: { empresaId, status: { in: STATUS_ABERTOS as any } },
      include,
    }),
    prisma.adiantamento.findMany({
      where: { empresaId, status: 'PENDENTE' },
      select: { lavadorId: true, valor: true },
    }),
  ]);

  const mapa = new Map<string, ComissaoAbertaLavador>();
  const pegar = (id: string, nome: string) => {
    let l = mapa.get(id);
    if (!l) {
      l = { lavadorId: id, nome, aPagar: 0, ordensAPagar: 0, porFinalizar: 0, ordensAbertas: 0, vales: 0 };
      mapa.set(id, l);
    }
    return l;
  };

  // Quem tem comissão nesta ordem: entradas de ordemLavadores (filtradas) ou o lavador único
  const lavadoresDa = (o: any, soNaoPagos: boolean): Array<{ id: string; nome: string }> => {
    if ((o.ordemLavadores || []).length > 0) {
      return o.ordemLavadores
        .filter((r: any) => !soNaoPagos || !r.comissaoPaga)
        .map((r: any) => ({ id: r.lavadorId, nome: r.lavador?.nome ?? '—' }));
    }
    return o.lavadorId ? [{ id: o.lavadorId, nome: o.lavador?.nome ?? '—' }] : [];
  };

  for (const o of finalizadas) {
    for (const lav of lavadoresDa(o, true)) {
      const g = ganhoDaOrdem(o, lav.id);
      if (g <= 0) continue;
      const l = pegar(lav.id, lav.nome);
      l.aPagar += g;
      l.ordensAPagar++;
    }
  }
  for (const o of abertas) {
    for (const lav of lavadoresDa(o, false)) {
      const g = ganhoDaOrdem(o, lav.id);
      if (g <= 0) continue;
      const l = pegar(lav.id, lav.nome);
      l.porFinalizar += g;
      l.ordensAbertas++;
    }
  }
  // Vale só aparece para quem já tem comissão na lista (vale sozinho não é "comissão aberta")
  for (const v of vales) {
    const l = mapa.get(v.lavadorId);
    if (l) l.vales += v.valor;
  }

  return [...mapa.values()].sort((a, b) => (b.aPagar - a.aPagar) || (b.porFinalizar - a.porFinalizar));
}

const reais = (n: number) => 'R$ ' + (Math.round(n * 100) / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const plural = (n: number, s: string, p: string) => `${n} ${n === 1 ? s : p}`;

/** Corpo da mensagem (sem cabeçalho). null = ninguém com comissão em aberto. */
export function montarCorpoComissoes(lista: ComissaoAbertaLavador[]): string | null {
  if (lista.length === 0) return null;
  const linhas: string[] = [];
  for (const l of lista) {
    const obs: string[] = [];
    if (l.ordensAbertas > 0) obs.push(`⏳ ${plural(l.ordensAbertas, 'ordem aberta', 'ordens abertas')}, ${reais(l.porFinalizar)}`);
    if (l.vales > 0) obs.push(`💵 vale ${reais(l.vales)}`);
    const valor = l.ordensAPagar > 0
      ? `*${reais(l.aPagar)}* _(${plural(l.ordensAPagar, 'ordem', 'ordens')})_`
      : 'nada finalizado';
    linhas.push(`• *${l.nome}*: ${valor}${obs.length ? `\n   ${obs.join(' · ')}` : ''}`);
  }
  const totalPagar = lista.reduce((s, l) => s + l.aPagar, 0);
  const totalAbertas = lista.reduce((s, l) => s + l.ordensAbertas, 0);
  const totalPorFinalizar = lista.reduce((s, l) => s + l.porFinalizar, 0);

  let corpo = linhas.join('\n');
  corpo += `\n━━━━━━━━━━━━━━━\n💰 Total a pagar: *${reais(totalPagar)}*`;
  if (totalAbertas > 0) {
    corpo += `\n⏳ Ainda por finalizar: ${plural(totalAbertas, 'ordem', 'ordens')} · ${reais(totalPorFinalizar)}`;
    corpo += `\n_Finalize as ordens abertas para a comissão entrar no fechamento._`;
  }
  return corpo;
}
