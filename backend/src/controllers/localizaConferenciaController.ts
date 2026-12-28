import { Request, Response } from 'express';
import prisma from '../db';
import { montarConferencia, donoDaEmpresa, pendencias, chaveOrdem, chaveSemOrdem, chaveValor } from '../services/localizaConferenciaService';

type Req = Request & { empresaId?: string; usuarioId?: string; usuarioNome?: string; subaccountId?: string };

const MOTIVOS = ['retrabalho', 'já cobrado', 'ordem duplicada', 'placa corrigida', 'valor corrigido', 'ignorado'];

/** Empresas que quem está logado pode ver: dono = todas; subconta = primária + acessos extras. */
async function empresasVisiveis(req: Req): Promise<Set<string> | null> {
  if (!req.subaccountId) return null;
  const sub = await prisma.subaccount.findUnique({
    where: { id: req.subaccountId },
    select: { empresaId: true, empresaAcessos: { select: { empresaId: true } } },
  });
  return new Set([sub?.empresaId, ...(sub?.empresaAcessos ?? []).map(a => a.empresaId)].filter(Boolean) as string[]);
}

async function contexto(req: Req) {
  const usuarioId = await donoDaEmpresa(req.empresaId as string);
  return { usuarioId, visiveis: await empresasVisiveis(req) };
}

export async function obterConferencia(req: Req, res: Response) {
  try {
    const { usuarioId, visiveis } = await contexto(req);
    if (!usuarioId) return res.status(404).json({ error: 'Empresa não encontrada' });
    const c = await montarConferencia(usuarioId);
    if (visiveis) {
      const ok = (empresaId: string) => visiveis.has(empresaId);
      c.empresas = c.empresas.filter(e => ok(e.id));
      c.naoFechou = c.naoFechou.filter(o => ok(o.empresaId));
      c.recentes = c.recentes.filter(o => ok(o.empresaId));
      c.difValor = c.difValor.filter(s => ok(s.ordem.empresaId));
      c.aguardando = c.aguardando.filter(s => ok(s.ordem.empresaId));
      c.fechados = c.fechados.filter(s => ok(s.ordem.empresaId));
    }
    res.set('Cache-Control', 'no-store');
    res.json({ data: c, empresaAtual: req.empresaId });
  } catch (err) {
    console.error('[ConfLocaliza] obter:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Erro ao montar a conferência' });
  }
}

/** Resumo leve para o atalho do portal: só a contagem de pendências. */
export async function resumoConferencia(req: Req, res: Response) {
  try {
    const { usuarioId, visiveis } = await contexto(req);
    if (!usuarioId) return res.json({ data: { ativo: false, pendencias: 0 } });
    const c = await montarConferencia(usuarioId);
    const p = pendencias(c);
    const ok = (empresaId: string) => !visiveis || visiveis.has(empresaId);
    const total = p.naoFechou.filter(o => ok(o.empresaId)).length + p.semOrdem.length + p.difValor.filter(s => ok(s.ordem.empresaId)).length;
    res.set('Cache-Control', 'no-store');
    res.json({ data: { ativo: c.ativo, pendencias: total, ultimaSync: c.ultimaSync } });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao contar pendências' });
  }
}

/** "Conferir agora": o robô do PC olha esse pedido a cada minuto. */
export async function pedirConferencia(req: Req, res: Response) {
  try {
    const { usuarioId } = await contexto(req);
    if (!usuarioId) return res.status(404).json({ error: 'Empresa não encontrada' });
    await prisma.localizaConferencia.upsert({
      where: { usuarioId },
      create: { usuarioId, pedirSyncEm: new Date() },
      update: { pedirSyncEm: new Date() },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao pedir a conferência' });
  }
}

export async function resolverPendencia(req: Req, res: Response) {
  try {
    const { usuarioId, visiveis } = await contexto(req);
    if (!usuarioId) return res.status(404).json({ error: 'Empresa não encontrada' });
    const chave = String(req.body?.chave || '');
    const motivo = String(req.body?.motivo || '');
    if (!MOTIVOS.includes(motivo)) return res.status(400).json({ error: 'Motivo inválido' });

    // Só resolve pendência que existe e que a pessoa enxerga
    const c = await montarConferencia(usuarioId);
    const ok = (empresaId: string) => !visiveis || visiveis.has(empresaId);
    const existe = c.naoFechou.some(o => chaveOrdem(o) === chave && ok(o.empresaId))
      || c.semOrdem.some(s => chaveSemOrdem(s) === chave)
      || c.difValor.some(s => chaveValor(s) === chave && ok(s.ordem.empresaId));
    if (!existe) return res.status(404).json({ error: 'Pendência não encontrada' });

    await prisma.localizaConferenciaResolucao.upsert({
      where: { usuarioId_chave: { usuarioId, chave } },
      create: { usuarioId, chave, motivo, porNome: req.usuarioNome ?? null },
      update: { motivo, porNome: req.usuarioNome ?? null, createdAt: new Date() },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao resolver' });
  }
}

export async function desfazerResolucao(req: Req, res: Response) {
  try {
    const { usuarioId } = await contexto(req);
    if (!usuarioId) return res.status(404).json({ error: 'Empresa não encontrada' });
    const chave = String(req.body?.chave || '');
    await prisma.localizaConferenciaResolucao.deleteMany({ where: { usuarioId, chave } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao desfazer' });
  }
}
