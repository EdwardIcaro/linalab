import { Request, Response } from 'express';
import prisma from '../db';

/**
 * Novidades (28/12/2026): o dono da plataforma (LINA_OWNER) escolhe um texto pronto
 * sobre uma função nova, marca cargos/pessoas e a Lina manda pelo número dela
 * (fila `whatsapp_envios`, canal LINA, origem NOVIDADE).
 *
 * Destinatários = quem já fala com a Lina: admins do bot, usuários do bot (caixa,
 * financeiro, funcionário, lavador) e lavadores conectados. Número avulso não entra:
 * mensagem em massa para número que nunca falou com a Lina é o que o WhatsApp bane.
 */

type Req = Request & { usuarioNome?: string };

export const CARGOS: Record<string, string> = {
  ADMIN: 'Admin', CAIXA: 'Caixa', FINANCEIRO: 'Financeiro', FUNCIONARIO: 'Funcionário', LAVADOR: 'Lavador',
};

/** Textos prontos das funções novas — o mais novo primeiro. Editáveis na tela antes de enviar. */
export const MODELOS_NOVIDADE = [
  {
    id: 'placa-localiza-no-chat',
    titulo: 'Placa e saldo da Localiza no chat',
    data: '2026-12-30',
    sugeridoPara: ['ADMIN', 'CAIXA', 'FINANCEIRO'],
    texto:
      '🆕 *Novidade na Lina: consulta da Localiza pelo chat*\n\n' +
      'Agora é só mandar a *placa* aqui (ex.: TYU2I81) que a Lina responde na hora a situação do carro da Localiza:\n' +
      '• se a Localiza já fechou ou ainda não\n' +
      '• se está esperando nota, em nota ou já foi paga\n' +
      '• se a ordem veio da fila ou foi lançada à mão\n\n' +
      'Também dá para perguntar:\n' +
      '• "quanto tem disponível pra faturar na Localiza?" (por agência)\n' +
      '• "o que a Localiza pagou?"',
  },
  {
    id: 'conferencia-localiza',
    titulo: 'Conferência Localiza',
    data: '2026-12-28',
    sugeridoPara: ['ADMIN', 'FINANCEIRO'],
    texto:
      '🆕 *Novidade na Lina: Conferência Localiza*\n\n' +
      'Agora a Lina confere sozinha o Portal de Fornecedores da Localiza e encontra inconsistências nas OS:\n' +
      '• carro lavado que a Localiza ainda não fechou\n' +
      '• carro que a Localiza fechou e não tem ordem no sistema\n' +
      '• valor da Localiza diferente do valor da ordem\n\n' +
      'Quando aparecer algo novo, ela avisa aqui. Para ver tudo, abra *Conferência Localiza* no menu do portal.',
  },
];

interface Destinatario {
  tipo: 'ADMIN' | 'BOT_USER' | 'LAVADOR';
  id: string; nome: string; cargo: string; cargoNome: string;
  empresaId: string; empresa: string; telefone: string; destino: string;
}

const digitos = (s: string | null | undefined) => String(s || '').replace(/\D/g, '');

async function listarDestinatarios(): Promise<Destinatario[]> {
  const [admins, botUsers, lavadores] = await Promise.all([
    prisma.whatsappAdminPhone.findMany({
      where: { ativo: true },
      select: { id: true, nome: true, telefone: true, jid: true, empresaId: true },
    }),
    prisma.whatsappBotUser.findMany({
      where: { ativo: true, OR: [{ jid: { not: null } }, { telefone: { not: null } }] },
      select: { id: true, nome: true, role: true, telefone: true, jid: true, empresaId: true, lavadorId: true, subaccount: { select: { roleInt: { select: { nome: true } } } } },
    }),
    prisma.lavador.findMany({
      where: { ativo: true, telefone: { not: null } },
      select: { id: true, nome: true, telefone: true, empresaId: true },
    }),
  ]);
  const empIds = [...new Set([...admins, ...botUsers, ...lavadores].map(x => x.empresaId))];
  const empresas = await prisma.empresa.findMany({ where: { id: { in: empIds }, ativo: true }, select: { id: true, nome: true } });
  const nomeEmp = new Map(empresas.map(e => [e.id, e.nome]));

  const lista: Destinatario[] = [];
  const vistos = new Set<string>(); // empresa + número: a mesma pessoa aparece uma vez por empresa
  const add = (d: Destinatario) => {
    if (!nomeEmp.has(d.empresaId) || !d.destino) return;
    const k = `${d.empresaId}:${digitos(d.telefone) || d.destino}`;
    if (vistos.has(k)) return;
    vistos.add(k);
    lista.push(d);
  };
  for (const a of admins) add({
    tipo: 'ADMIN', id: a.id, nome: a.nome || 'Admin', cargo: 'ADMIN', cargoNome: 'Admin',
    empresaId: a.empresaId, empresa: nomeEmp.get(a.empresaId) || '', telefone: digitos(a.telefone), destino: a.jid || digitos(a.telefone),
  });
  for (const b of botUsers) {
    const cargo = CARGOS[b.role] ? b.role : 'FUNCIONARIO';
    add({
      tipo: 'BOT_USER', id: b.id, nome: b.nome, cargo, cargoNome: b.subaccount?.roleInt?.nome || CARGOS[cargo],
      empresaId: b.empresaId, empresa: nomeEmp.get(b.empresaId) || '', telefone: digitos(b.telefone), destino: b.jid || digitos(b.telefone),
    });
  }
  for (const l of lavadores) add({
    tipo: 'LAVADOR', id: l.id, nome: l.nome, cargo: 'LAVADOR', cargoNome: 'Lavador',
    empresaId: l.empresaId, empresa: nomeEmp.get(l.empresaId) || '', telefone: digitos(l.telefone),
    destino: String(l.telefone).includes('@') ? String(l.telefone) : digitos(l.telefone),
  });
  return lista.sort((a, b) => a.empresa.localeCompare(b.empresa) || a.cargo.localeCompare(b.cargo) || a.nome.localeCompare(b.nome));
}

export async function obterNovidades(_req: Req, res: Response) {
  try {
    const [destinatarios, historico] = await Promise.all([
      listarDestinatarios(),
      prisma.novidadeEnvio.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    res.set('Cache-Control', 'no-store');
    res.json({
      modelos: MODELOS_NOVIDADE,
      cargos: CARGOS,
      // O destino (JID) não sai do servidor: a tela só precisa do número para conferir
      destinatarios: destinatarios.map(({ destino, ...d }) => d),
      historico,
    });
  } catch (err) {
    console.error('[Novidades] listar:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Erro ao carregar as novidades' });
  }
}

export async function enviarNovidade(req: Req, res: Response) {
  try {
    const texto = String(req.body?.texto || '').trim();
    const titulo = String(req.body?.titulo || '').trim().slice(0, 120) || null;
    const escolhidos = Array.isArray(req.body?.destinos) ? req.body.destinos as { tipo: string; id: string }[] : [];
    if (texto.length < 10) return res.status(400).json({ error: 'Escreva o texto da novidade.' });
    if (texto.length > 3000) return res.status(400).json({ error: 'Texto muito longo (máx. 3000 caracteres).' });
    if (!escolhidos.length) return res.status(400).json({ error: 'Escolha pelo menos uma pessoa.' });
    if (escolhidos.length > 500) return res.status(400).json({ error: 'Lista grande demais.' });

    // O destino é resolvido aqui, nunca vem da tela
    const todos = await listarDestinatarios();
    const marcado = new Set(escolhidos.map(d => `${d.tipo}:${d.id}`));
    const alvos = todos.filter(d => marcado.has(`${d.tipo}:${d.id}`));
    const unicos = new Map<string, Destinatario>();
    for (const d of alvos) {
      const k = digitos(d.telefone) || d.destino;
      if (!unicos.has(k)) unicos.set(k, d);
    }
    if (!unicos.size) return res.status(400).json({ error: 'Nenhum dos escolhidos tem WhatsApp ativo.' });

    await prisma.whatsappEnvio.createMany({
      data: [...unicos.values()].map(d => ({ empresaId: d.empresaId, origem: 'NOVIDADE', destino: d.destino, texto, canal: 'LINA' })),
    });
    const cargos = [...new Set([...unicos.values()].map(d => d.cargo))];
    const envio = await prisma.novidadeEnvio.create({
      data: { titulo, texto, destinatarios: unicos.size, filtro: { cargos, empresas: [...new Set([...unicos.values()].map(d => d.empresa))] }, porNome: req.usuarioNome ?? null },
    });
    console.log(`[owner-audit] novidade "${titulo || 'sem título'}" para ${unicos.size} número(s)`);
    res.json({ ok: true, enviados: unicos.size, id: envio.id });
  } catch (err) {
    console.error('[Novidades] enviar:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Erro ao enviar a novidade' });
  }
}
