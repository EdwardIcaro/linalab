import { createHash } from 'crypto';
import prisma from '../db';
import { dateToStrBRT } from '../utils/dateUtils';

/**
 * Conferência Localiza (28/12/2026)
 *
 * O robô do PC (junto do bot) entra no Portal de Fornecedores da Localiza e grava em
 * `localiza_portal_sls` / `localiza_portal_notas` o que a Localiza FECHOU (esperando nossa
 * nota ou já numa nota) e as notas enviadas. Aqui isso é cruzado com as ordens do cliente
 * Localiza das empresas do dono (um login do portal cobre todas elas).
 *
 * Casamento: mesma placa, ordem criada de 2 dias antes a 4 dias depois da abertura da SL,
 * a mais próxima no tempo; SLs em ordem de abertura (guloso). Validado com os dados reais
 * de 26/12/2026: 132 casaram placa e valor.
 */

const DIA = 864e5;
const JANELA_ANTES = 2 * DIA;
const JANELA_DEPOIS = 4 * DIA;
/** Ordem mais nova que isso ainda não é problema: a Localiza leva um tempo pra fechar. */
export const CARENCIA_DIAS = 2;

export const AGENCIAS: Record<string, string> = { AAIMP: 'Aeroporto Imperatriz', ACITZ: 'Centro Imperatriz' };
export const CNPJ_AGENCIA: Record<string, string> = { '16670085014458': 'Aeroporto Imperatriz', '16670085119713': 'Centro Imperatriz' };

export interface OrdemConf {
  id: string; n: number; empresaId: string; emp: string; placa: string; status: string;
  valor: number; criada: Date; fim: Date | null; modelo: string | null;
  /** Como a ordem entrou: pela fila de solicitações (frota) ou lançada à mão. Só nas listas sem SL. */
  entrada?: { tipo: 'FILA'; numero: string; por: string | null; em: Date | null } | { tipo: 'MANUAL' };
}
export interface SlConf {
  sl: string; placa: string; ag: string; abertura: Date; valor: number;
  nota: string | null; centralizacaoId: string | null; statusNota: string | null; pago: Date | null;
  naLista: boolean; // apareceu na última leitura da lista "esperando nota"
}

async function clientesLocaliza(empresaIds: string[]): Promise<string[]> {
  const vinc = await prisma.solicitacaoVinculo.findMany({
    where: { empresaId: { in: empresaIds }, fornecedor: 'localiza', clienteId: { not: null } },
    select: { empresaId: true, clienteId: true },
  });
  const ids = vinc.map(v => v.clienteId as string);
  // Empresa sem vínculo da fila: o cliente chamado exatamente "Localiza".
  // "Bruno localiza", "Kauan localiza"... são funcionários da Localiza pagando por conta própria.
  const semVinculo = empresaIds.filter(e => !vinc.some(v => v.empresaId === e));
  if (semVinculo.length) {
    const cs = await prisma.cliente.findMany({
      where: { empresaId: { in: semVinculo }, nome: { equals: 'Localiza', mode: 'insensitive' } },
      select: { id: true },
    });
    ids.push(...cs.map(c => c.id));
  }
  return ids;
}

export async function empresasDoDono(usuarioId: string) {
  return prisma.empresa.findMany({ where: { usuarioId, ativo: true }, select: { id: true, nome: true }, orderBy: { nome: 'asc' } });
}

export async function donoDaEmpresa(empresaId: string): Promise<string | null> {
  const e = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { usuarioId: true } });
  return e?.usuarioId ?? null;
}

export interface Conferencia {
  ativo: boolean;
  ultimaSync: Date | null;
  ultimaTentativa: Date | null;
  ultimoErro: string | null;
  pedirSyncEm: Date | null;
  inicioCobertura: Date | null;
  geradoEm: Date;
  empresas: { id: string; nome: string }[];
  naoFechou: OrdemConf[];
  recentes: OrdemConf[];
  semOrdem: SlConf[];
  difValor: (SlConf & { ordem: OrdemConf })[];
  aguardando: (SlConf & { ordem: OrdemConf })[];
  fechados: (SlConf & { ordem: OrdemConf })[];
  notas: {
    id: string; nota: string; emissao: Date | null; venc: Date | null; placas: number; valor: number;
    recebido: number | null; pago: Date | null; status: string | null; agencia: string;
  }[];
  resolvidos: Record<string, { motivo: string; porNome: string | null; em: Date }>;
}

/** Chaves das pendências: as mesmas na tela, na resolução e no aviso do WhatsApp. */
export const chaveOrdem = (o: OrdemConf) => `ordem:${o.id}`;
export const chaveSemOrdem = (s: SlConf) => `sl:${s.sl}`;
export const chaveValor = (s: SlConf) => `valor:${s.sl}`;

export async function montarConferencia(usuarioId: string, agora = new Date()): Promise<Conferencia> {
  const [estado, empresas] = await Promise.all([
    prisma.localizaConferencia.findUnique({ where: { usuarioId } }),
    empresasDoDono(usuarioId),
  ]);
  const base: Conferencia = {
    ativo: !!estado?.ultimaSync,
    ultimaSync: estado?.ultimaSync ?? null,
    ultimaTentativa: estado?.ultimaTentativa ?? null,
    ultimoErro: estado?.ultimoErro ?? null,
    pedirSyncEm: estado?.pedirSyncEm ?? null,
    inicioCobertura: estado?.inicioCobertura ?? null,
    geradoEm: agora,
    empresas,
    naoFechou: [], recentes: [], semOrdem: [], difValor: [], aguardando: [], fechados: [], notas: [], resolvidos: {},
  };
  if (!estado?.ultimaSync || !estado.inicioCobertura || !empresas.length) return base;

  const inicio = estado.inicioCobertura;
  const empresaIds = empresas.map(e => e.id);
  const nomeEmp = new Map(empresas.map(e => [e.id, e.nome]));
  const clienteIds = await clientesLocaliza(empresaIds);

  const [slsDb, notasDb, ordensDb, resol] = await Promise.all([
    prisma.localizaPortalSl.findMany({ where: { usuarioId, abertura: { gte: new Date(inicio.getTime() - JANELA_DEPOIS) } } }),
    prisma.localizaPortalNota.findMany({ where: { usuarioId }, orderBy: { emissao: 'desc' } }),
    clienteIds.length
      ? prisma.ordemServico.findMany({
          where: { empresaId: { in: empresaIds }, clienteId: { in: clienteIds }, createdAt: { gte: inicio }, status: { not: 'CANCELADO' } },
          select: { id: true, numeroOrdem: true, status: true, valorTotal: true, createdAt: true, dataFim: true, empresaId: true, veiculo: { select: { placa: true, modelo: true } } },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([] as any[]),
    prisma.localizaConferenciaResolucao.findMany({ where: { usuarioId } }),
  ]);

  const notaPorCent = new Map(notasDb.map(n => [n.centralizacaoId, n]));
  // "Na lista" = visto na última leitura (1 min de folga para a gravação em lote)
  const corteLista = estado.ultimaSync.getTime() - 60e3;
  const sls: SlConf[] = slsDb.map(s => {
    const n = s.centralizacaoId ? notaPorCent.get(s.centralizacaoId) : undefined;
    return {
      sl: s.codigoSl, placa: s.placa.toUpperCase(), ag: s.agencia, abertura: s.abertura, valor: s.valor,
      nota: s.nota ?? n?.nota ?? null, centralizacaoId: s.centralizacaoId,
      statusNota: n?.status ?? null, pago: n?.pagoEm ?? null,
      naLista: !s.centralizacaoId && s.vistoEm.getTime() >= corteLista,
    };
  });
  const ordens: OrdemConf[] = ordensDb.map((o: any) => ({
    id: o.id, n: o.numeroOrdem, empresaId: o.empresaId, emp: nomeEmp.get(o.empresaId) || '', placa: String(o.veiculo?.placa || '').toUpperCase(),
    status: o.status, valor: o.valorTotal, criada: o.createdAt, fim: o.dataFim, modelo: o.veiculo?.modelo || null,
  }));

  const usada = new Set<string>();
  const casada = new Map<string, OrdemConf>();
  for (const s of [...sls].sort((a, b) => a.abertura.getTime() - b.abertura.getTime())) {
    const t = s.abertura.getTime();
    const cand = ordens
      .filter(o => !usada.has(o.id) && o.placa === s.placa && o.criada.getTime() - t > -JANELA_ANTES && o.criada.getTime() - t < JANELA_DEPOIS)
      .sort((a, b) => Math.abs(a.criada.getTime() - t) - Math.abs(b.criada.getTime() - t))[0];
    if (cand) { usada.add(cand.id); casada.set(s.sl, cand); }
  }

  // SL aberta logo no começo da cobertura pode ser de ordem anterior a ela: não acusa
  const corteSemOrdem = inicio.getTime() + JANELA_ANTES;
  for (const s of sls) {
    const o = casada.get(s.sl);
    if (!o) { if (s.abertura.getTime() >= corteSemOrdem && (s.nota || s.naLista)) base.semOrdem.push(s); continue; }
    if (Math.abs(o.valor - s.valor) > 0.01) base.difValor.push({ ...s, ordem: o });
    else if (s.nota) base.fechados.push({ ...s, ordem: o });
    else if (s.naLista) base.aguardando.push({ ...s, ordem: o });
    // SL que saiu da lista sem aparecer em nota: casou, então a ordem não é "não fechou"
  }
  for (const o of ordens) {
    if (usada.has(o.id)) continue;
    const ref = (o.fim ?? o.criada).getTime();
    if (agora.getTime() - ref < CARENCIA_DIAS * DIA) base.recentes.push(o);
    else base.naoFechou.push(o);
  }
  // Origem das ordens sem SL: aceita na fila de solicitações (frota) ou lançada manualmente
  const semSl = [...base.naoFechou, ...base.recentes];
  if (semSl.length) {
    const sols = await prisma.solicitacaoLavagem.findMany({
      where: { ordemId: { in: semSl.map(o => o.id) } },
      select: { ordemId: true, numero: true, aceitaPorNome: true, aceitaEm: true },
    });
    const porOrdem = new Map(sols.map(s => [s.ordemId as string, s]));
    for (const o of semSl) {
      const s = porOrdem.get(o.id);
      o.entrada = s ? { tipo: 'FILA', numero: s.numero, por: s.aceitaPorNome, em: s.aceitaEm } : { tipo: 'MANUAL' };
    }
  }
  const porAbertura = (a: SlConf, b: SlConf) => b.abertura.getTime() - a.abertura.getTime();
  base.semOrdem.sort(porAbertura); base.difValor.sort(porAbertura); base.aguardando.sort(porAbertura); base.fechados.sort(porAbertura);
  base.naoFechou.sort((a, b) => a.criada.getTime() - b.criada.getTime());

  base.notas = notasDb.map(n => ({
    id: n.centralizacaoId, nota: n.nota, emissao: n.emissao, venc: n.vencimento, placas: n.placas, valor: n.valor,
    recebido: n.recebido, pago: n.pagoEm, status: n.status, agencia: CNPJ_AGENCIA[n.cnpjFaturamento || ''] || n.cnpjFaturamento || '',
  }));
  for (const r of resol) base.resolvidos[r.chave] = { motivo: r.motivo, porNome: r.porNome, em: r.createdAt };
  return base;
}

/** Pendências abertas (não resolvidas), com a chave de cada uma. */
export function pendencias(c: Conferencia) {
  const livre = (k: string) => !c.resolvidos[k];
  return {
    naoFechou: c.naoFechou.filter(o => livre(chaveOrdem(o))),
    semOrdem: c.semOrdem.filter(s => livre(chaveSemOrdem(s))),
    difValor: c.difValor.filter(s => livre(chaveValor(s))),
  };
}

// ── Aviso no WhatsApp ────────────────────────────────────────────────────────

const brl = (v: number) => (v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const ddmm = (d: Date) => { const s = dateToStrBRT(d); return `${s.slice(8, 10)}/${s.slice(5, 7)}`; };
const diasDesde = (d: Date, agora: Date) => Math.max(0, Math.floor((agora.getTime() - d.getTime()) / DIA));

/** Aviso só de divergência com o sistema. Pagamentos e saldo a faturar a Lina responde quando perguntam. */
export function montarAviso(c: Conferencia, novas: Set<string>): string | null {
  const p = pendencias(c);
  const nf = p.naoFechou.filter(o => novas.has(chaveOrdem(o)));
  const so = p.semOrdem.filter(s => novas.has(chaveSemOrdem(s)));
  const dv = p.difValor.filter(s => novas.has(chaveValor(s)));
  if (!nf.length && !so.length && !dv.length) return null;

  let m = `🔎 *Conferência Localiza*\n`;
  if (nf.length) {
    m += `\n⏳ *Lavados que a Localiza não fechou* (${nf.length})\n`;
    m += nf.map(o => `• ${o.placa}${o.modelo ? ' ' + o.modelo : ''} · #${o.n} ${o.emp} · ${o.entrada?.tipo === 'FILA' ? 'aceita na fila' : 'lançada manual'} · há ${diasDesde(o.fim ?? o.criada, c.geradoEm)} dias · ${brl(o.valor)}`).join('\n') + '\n';
  }
  if (so.length) {
    m += `\n⚠️ *Localiza fechou, sem ordem no sistema* (${so.length})\n`;
    m += so.map(s => `• ${s.placa} · SL ${s.sl} · ${ddmm(s.abertura)} · ${brl(s.valor)}`).join('\n') + '\n';
  }
  if (dv.length) {
    m += `\n💲 *Valor diferente* (${dv.length})\n`;
    m += dv.map(s => `• ${s.placa} · Localiza ${brl(s.valor)} × ordem #${s.ordem.n} ${brl(s.ordem.valor)}`).join('\n') + '\n';
  }
  const total = p.naoFechou.length + p.semOrdem.length + p.difValor.length;
  m += `\nPendências em aberto: *${total}*`;
  const url = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  if (url) m += `\n${url}/funcionario/conferencia-localiza.html`;
  return m;
}

/** Admins das empresas do dono que aceitam o aviso (padrão: recebe), sem número repetido. */
async function destinosAviso(empresaIds: string[]): Promise<string[]> {
  // Desligado na tela (Configurações › WhatsApp › Notificações) vale para a empresa toda
  const empresas = await prisma.empresa.findMany({ where: { id: { in: empresaIds } }, select: { id: true, notificationPreferences: true } });
  const desligada = new Set(empresas.filter(e => {
    let np: any = e.notificationPreferences;
    if (typeof np === 'string') { try { np = JSON.parse(np); } catch { np = {}; } }
    return np?.whatsapp?.conferenciaLocaliza === false;
  }).map(e => e.id));
  const admins = await prisma.whatsappAdminPhone.findMany({
    where: { empresaId: { in: empresaIds.filter(id => !desligada.has(id)) }, ativo: true },
    select: { telefone: true, jid: true, notifPrefs: true },
  });
  const vistos = new Set<string>();
  const alvos: string[] = [];
  for (const a of admins) {
    // E cada admin pode desligar só para ele pelo menu do bot
    if (((a.notifPrefs as any) ?? {}).conferenciaLocaliza === false) continue;
    const tel = String(a.telefone || '').replace(/\D/g, '');
    if (vistos.has(tel)) continue;
    vistos.add(tel);
    alvos.push(a.jid || tel);
  }
  return alvos.filter(Boolean);
}

/**
 * Depois de cada leitura nova do portal: avisa só pendência nova (divergência com o sistema).
 * O que já foi avisado fica em `avisados` e não repete.
 */
export async function avisarMudancas(usuarioId: string): Promise<number> {
  const estado = await prisma.localizaConferencia.findUnique({ where: { usuarioId } });
  if (!estado?.ultimaSync) return 0;
  if (estado.avisadoAte && estado.avisadoAte >= estado.ultimaSync) return 0;

  const c = await montarConferencia(usuarioId);
  const avisados = new Set<string>(Array.isArray(estado.avisados) ? (estado.avisados as string[]) : []);
  const p = pendencias(c);
  const chavesAbertas = [...p.naoFechou.map(chaveOrdem), ...p.semOrdem.map(chaveSemOrdem), ...p.difValor.map(chaveValor)];
  const novas = new Set(chavesAbertas.filter(k => !avisados.has(k)));
  const texto = montarAviso(c, novas);
  let enviados = 0;
  if (texto && c.empresas.length) {
    const alvos = await destinosAviso(c.empresas.map(e => e.id));
    if (alvos.length) {
      const r = await prisma.whatsappEnvio.createMany({
        data: alvos.map(destino => ({ empresaId: c.empresas[0].id, origem: 'CONFERENCIA_LOCALIZA', destino, texto })),
      });
      enviados = r.count;
    }
  }
  for (const k of novas) avisados.add(k);
  await prisma.localizaConferencia.update({
    where: { usuarioId },
    data: { avisados: [...avisados], avisadoAte: estado.ultimaSync },
  });
  if (texto) console.log(`[ConfLocaliza] ${usuarioId}: ${novas.size} pendência(s) nova(s) → ${enviados} envio(s).`);
  return enviados;
}

// ── Status por placa (busca do bot) ──────────────────────────────────────────

const ultimoStatus = new Map<string, string>();

/**
 * Grava em `localiza_placa_status` a situação no portal de cada ordem da Localiza (aceita,
 * em andamento ou finalizada) e de cada SL sem ordem. O bot lê dali: placa no chat responde
 * na hora. Só regrava quando algo mudou.
 */
export async function gravarStatusPlacas(usuarioId: string): Promise<number> {
  const c = await montarConferencia(usuarioId);
  if (!c.ativo) return 0;
  const res = (k: string) => c.resolvidos[k]?.motivo ?? null;
  const linhas: any[] = [];
  const daOrdem = (o: OrdemConf) => ({
    placa: o.placa, empresaId: o.empresaId, ordemId: o.id, numeroOrdem: o.n, modelo: o.modelo,
    ordemStatus: o.status, valorOrdem: o.valor, lavadoEm: o.fim ?? o.criada,
  });
  const daSl = (s: SlConf) => ({
    codigoSl: s.sl, agencia: AGENCIAS[s.ag] || s.ag, aberturaSl: s.abertura, valorPortal: s.valor,
    nota: s.nota, pagoEm: s.pago,
  });
  for (const o of c.recentes) linhas.push({ chave: chaveOrdem(o), situacao: 'RECENTE', ...daOrdem(o), resolvido: null });
  for (const o of c.naoFechou) linhas.push({ chave: chaveOrdem(o), situacao: 'NAO_FECHOU', ...daOrdem(o), resolvido: res(chaveOrdem(o)) });
  for (const s of c.aguardando) linhas.push({ chave: chaveOrdem(s.ordem), situacao: 'AGUARDANDO_NOTA', ...daOrdem(s.ordem), ...daSl(s), resolvido: null });
  for (const s of c.fechados) linhas.push({ chave: chaveOrdem(s.ordem), situacao: s.pago ? 'PAGA' : 'EM_NOTA', ...daOrdem(s.ordem), ...daSl(s), resolvido: null });
  for (const s of c.difValor) linhas.push({ chave: chaveOrdem(s.ordem), situacao: 'DIF_VALOR', ...daOrdem(s.ordem), ...daSl(s), resolvido: res(chaveValor(s)) });
  for (const s of c.semOrdem) linhas.push({ chave: chaveSemOrdem(s), situacao: 'SEM_ORDEM', placa: s.placa, ...daSl(s), resolvido: res(chaveSemOrdem(s)) });

  // Como cada ordem entrou: aceita na fila de solicitações ou lançada à mão
  const ordemIds = linhas.map(l => l.ordemId).filter(Boolean) as string[];
  const sols = ordemIds.length ? await prisma.solicitacaoLavagem.findMany({
    where: { ordemId: { in: ordemIds } }, select: { ordemId: true, aceitaPorNome: true },
  }) : [];
  const fila = new Map(sols.map(s => [s.ordemId as string, s.aceitaPorNome]));
  for (const l of linhas) {
    if (!l.ordemId) continue;
    l.entrada = fila.has(l.ordemId) ? 'FILA' : 'MANUAL';
    l.aceitaPor = fila.get(l.ordemId) ?? null;
  }

  const hash = createHash('sha1').update(JSON.stringify(linhas)).digest('hex');
  if (ultimoStatus.get(usuarioId) === hash) return 0;
  await prisma.$transaction([
    prisma.localizaPlacaStatus.deleteMany({ where: { usuarioId } }),
    prisma.localizaPlacaStatus.createMany({ data: linhas.map(l => ({ ...l, usuarioId })) }),
  ]);
  ultimoStatus.set(usuarioId, hash);
  return linhas.length;
}

/** Cron (5 min): status por placa de todo dono; aviso só quando há leitura nova. */
export async function cronAvisoConferencia(): Promise<void> {
  try {
    const estados = await prisma.localizaConferencia.findMany({ where: { ultimaSync: { not: null } }, select: { usuarioId: true, ultimaSync: true, avisadoAte: true } });
    for (const e of estados) {
      // Status por placa: toda rodada (pega ordem aceita/finalizada entre uma leitura e outra)
      await gravarStatusPlacas(e.usuarioId).catch(err => console.error('[ConfLocaliza] status placas:', err instanceof Error ? err.message : err));
      if (e.avisadoAte && e.ultimaSync && e.avisadoAte >= e.ultimaSync) continue;
      await avisarMudancas(e.usuarioId).catch(err => console.error('[ConfLocaliza] aviso:', err instanceof Error ? err.message : err));
    }
  } catch (err) {
    console.error('[ConfLocaliza] cron:', err instanceof Error ? err.message : err);
  }
}

/** Código de acesso do portal lido do e-mail (modelo `localiza-codigo-portal`): guarda para o robô. */
export async function guardarCodigoPortal(empresaId: string, codigo: string): Promise<void> {
  const usuarioId = await donoDaEmpresa(empresaId);
  if (!usuarioId || !/^[0-9]{4,8}$/.test(codigo)) return;
  await prisma.localizaPortalCodigo.create({ data: { usuarioId, codigo } });
  // Código vence em minutos: não precisa guardar histórico
  await prisma.localizaPortalCodigo.deleteMany({ where: { usuarioId, recebidoEm: { lt: new Date(Date.now() - DIA) } } });
}
