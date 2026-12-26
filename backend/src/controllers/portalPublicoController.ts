import { Request, Response, NextFunction } from 'express';
import prisma from '../db';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { verificarRateLimit, resetarRateLimit } from '../utils/rateLimiter';
import { gerarTokenCurto } from '../utils/tokenUtils';
import { getTodayRangeBRT, getTodayStrBRT, getDateRangeBRT } from '../utils/dateUtils';
import { botSend } from '../services/botServiceClient';
import { determinarTipoEValidarCooldown, resolveFeriadoDia, resolveAfastamentoDia, isDiaFechado,
         calcMinutosTrabalhados, temTurnoAberto, resolverCargaHorariaDia,
         cargaDaJornada, ajustarIntervaloPresumido, horaFormatadaBRT,
         resolverFeriado } from '../utils/dpPontoUtils';
import { feriadoNacionalDo } from '../utils/feriadosNacionais';
import { saldoDoFuncionario } from '../services/dpSaldoService';
import { montarEspelhoMes } from '../services/dpEspelhoService';
import {
  montarSnapshot, hashDoSnapshot, estadoDaAssinatura,
  competenciaValida, competenciaEncerrada,
} from '../services/dpAssinaturaService';
import { notificarPontoRegistrado } from '../services/dpPontoNotifier';
import { embeddingValido } from '../utils/faceMatch';

const JWT_SECRET = process.env.SECRET_KEY || 'seu_segredo_jwt_aqui';

// ─── helpers ─────────────────────────────────────────────────────────────────

function gerarSessionJwt(lavadorId: string, empresaId: string, sessionVersion: number): string {
  return jwt.sign(
    { lavadorId, empresaId, sessionVersion, tipo: 'portal_session' },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

function gerarSessionJwtDp(dpFuncionarioId: string, empresaId: string, sessionVersion: number): string {
  return jwt.sign(
    { dpFuncionarioId, empresaId, sessionVersion, tipo: 'portal_session_dp' },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

function gerarSessionJwtLc(lcFuncionarioId: string, empresaId: string, sessionVersion: number): string {
  return jwt.sign(
    { lcFuncionarioId, empresaId, sessionVersion, tipo: 'portal_session_lc' },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

async function buscarLavadorPorToken(token: string) {
  return prisma.lavador.findUnique({
    where: { linkTokenCurto: token },
    select: {
      id: true, nome: true, pin: true, pinDefinido: true,
      ativo: true, sessionVersion: true,
      tipoRemuneracao: true, baseComissao: true, comissao: true, salario: true,
      empresa: { select: { id: true, nome: true, horarioAbertura: true } },
    },
  });
}

async function buscarDpFuncionarioPorToken(token: string) {
  return prisma.dpFuncionario.findUnique({
    where: { linkToken: token },
    select: {
      id: true, nome: true, pin: true, pinDefinido: true,
      status: true, sessionVersion: true, empresaId: true,
      empresa: { select: { id: true, nome: true, horarioAbertura: true } },
    },
  });
}

async function buscarLcFuncionarioPorToken(token: string) {
  return prisma.lcFuncionario.findUnique({
    where: { linkToken: token },
    select: {
      id: true, nome: true, pin: true, pinDefinido: true,
      ativo: true, sessionVersion: true, empresaId: true,
      tipoRemuneracao: true, comissao: true, salario: true,
      empresa: { select: { id: true, nome: true, horarioAbertura: true } },
    },
  });
}

const DP_FUNC_SELECT = {
  id: true, nome: true, cargo: true, cargaHorariaDia: true, jornadaEntrada: true, faceEmbedding: true,
  cargoRef: { select: { cargaHorariaDia: true } },
} as const;

async function buscarDpFuncPorSessao(
  lavadorId: string | undefined,
  dpFuncionarioId: string | undefined,
  empresaId: string,
  lcFuncionarioId?: string,
) {
  if (lavadorId) {
    return prisma.dpFuncionario.findFirst({
      where: { empresaId, lavadorId, status: 'ATIVO' },
      select: DP_FUNC_SELECT,
    });
  }
  if (dpFuncionarioId) {
    return prisma.dpFuncionario.findFirst({
      where: { id: dpFuncionarioId, empresaId, status: 'ATIVO' },
      select: DP_FUNC_SELECT,
    });
  }
  // Funcionário do Lina Center vinculado ao Data Point (mesmo papel do lavadorId)
  if (lcFuncionarioId) {
    return prisma.dpFuncionario.findFirst({
      where: { empresaId, lcFuncionarioId, status: 'ATIVO' },
      select: DP_FUNC_SELECT,
    });
  }
  return null;
}

// ─── público ─────────────────────────────────────────────────────────────────

// GET /api/p/:token
export const resolverTokenPublico = async (req: Request, res: Response) => {
  const { token } = req.params as { token: string };
  try {
    const lavador = await buscarLavadorPorToken(token);
    if (lavador?.ativo) {
      return res.json({
        lavadorId: lavador.id,
        nome: lavador.nome,
        pinDefinido: lavador.pinDefinido,
        empresa: {
          id: lavador.empresa.id,
          nome: lavador.empresa.nome,
          horarioAbertura: lavador.empresa.horarioAbertura,
        },
      });
    }

    const dpFunc = await buscarDpFuncionarioPorToken(token);
    if (dpFunc && dpFunc.status !== 'DESLIGADO') {
      return res.json({
        dpFuncionarioId: dpFunc.id,
        nome: dpFunc.nome,
        pinDefinido: dpFunc.pinDefinido,
        empresa: {
          id: dpFunc.empresa.id,
          nome: dpFunc.empresa.nome,
          horarioAbertura: dpFunc.empresa.horarioAbertura,
        },
      });
    }

    const lcFunc = await buscarLcFuncionarioPorToken(token);
    if (lcFunc?.ativo) {
      return res.json({
        lcFuncionarioId: lcFunc.id,
        nome: lcFunc.nome,
        pinDefinido: lcFunc.pinDefinido,
        empresa: {
          id: lcFunc.empresa.id,
          nome: lcFunc.empresa.nome,
          horarioAbertura: lcFunc.empresa.horarioAbertura,
        },
      });
    }

    return res.status(404).json({ erro: 'link_invalido' });
  } catch (error) {
    console.error('[portal] resolverToken:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// POST /api/p/:token/pin/setup
export const setupPin = async (req: Request, res: Response) => {
  const { token } = req.params as { token: string };
  const { pin } = req.body;
  const ip = req.ip || 'unknown';

  if (!pin || !/^\d{4}$/.test(String(pin)))
    return res.status(400).json({ erro: 'PIN deve ter 4 dígitos numéricos' });

  if (!verificarRateLimit(`pin-setup:${ip}`, 5, 60 * 60 * 1000))
    return res.status(429).json({ erro: 'Muitas tentativas. Tente em 1 hora.' });

  try {
    const lavador = await buscarLavadorPorToken(token);
    if (lavador?.ativo) {
      if (lavador.pinDefinido) return res.status(400).json({ erro: 'PIN já foi definido' });
      const hash = await bcrypt.hash(String(pin), 10);
      await prisma.lavador.update({
        where: { id: lavador.id },
        data: { pin: hash, pinDefinido: true },
      });
      resetarRateLimit(`pin-setup:${ip}`);
      return res.json({ token: gerarSessionJwt(lavador.id, lavador.empresa.id, lavador.sessionVersion) });
    }

    const dpFunc = await buscarDpFuncionarioPorToken(token);
    if (dpFunc && dpFunc.status !== 'DESLIGADO') {
      if (dpFunc.pinDefinido) return res.status(400).json({ erro: 'PIN já foi definido' });
      const hash = await bcrypt.hash(String(pin), 10);
      await prisma.dpFuncionario.update({
        where: { id: dpFunc.id },
        data: { pin: hash, pinDefinido: true },
      });
      resetarRateLimit(`pin-setup:${ip}`);
      return res.json({ token: gerarSessionJwtDp(dpFunc.id, dpFunc.empresaId, dpFunc.sessionVersion) });
    }

    const lcFunc = await buscarLcFuncionarioPorToken(token);
    if (lcFunc?.ativo) {
      if (lcFunc.pinDefinido) return res.status(400).json({ erro: 'PIN já foi definido' });
      const hash = await bcrypt.hash(String(pin), 10);
      await prisma.lcFuncionario.update({
        where: { id: lcFunc.id },
        data: { pin: hash, pinDefinido: true },
      });
      resetarRateLimit(`pin-setup:${ip}`);
      return res.json({ token: gerarSessionJwtLc(lcFunc.id, lcFunc.empresaId, lcFunc.sessionVersion) });
    }

    return res.status(404).json({ erro: 'link_invalido' });
  } catch (error) {
    console.error('[portal] setupPin:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// POST /api/p/:token/pin/verify
export const verifyPin = async (req: Request, res: Response) => {
  const { token } = req.params as { token: string };
  const { pin } = req.body;
  const ip = req.ip || 'unknown';

  if (!pin || !/^\d{4}$/.test(String(pin)))
    return res.status(400).json({ erro: 'PIN inválido' });

  if (!verificarRateLimit(`pin-fail:${ip}`, 10, 60 * 60 * 1000))
    return res.status(429).json({ erro: 'Muitas tentativas. Tente em 1 hora.' });

  try {
    const lavador = await buscarLavadorPorToken(token);
    if (lavador?.ativo) {
      if (!lavador.pinDefinido || !lavador.pin)
        return res.status(400).json({ erro: 'PIN não configurado' });
      const ok = await bcrypt.compare(String(pin), lavador.pin);
      if (!ok) return res.status(401).json({ erro: 'PIN incorreto' });
      resetarRateLimit(`pin-fail:${ip}`);
      return res.json({ token: gerarSessionJwt(lavador.id, lavador.empresa.id, lavador.sessionVersion) });
    }

    const dpFunc = await buscarDpFuncionarioPorToken(token);
    if (dpFunc && dpFunc.status !== 'DESLIGADO') {
      if (!dpFunc.pinDefinido || !dpFunc.pin)
        return res.status(400).json({ erro: 'PIN não configurado' });
      const ok = await bcrypt.compare(String(pin), dpFunc.pin);
      if (!ok) return res.status(401).json({ erro: 'PIN incorreto' });
      resetarRateLimit(`pin-fail:${ip}`);
      return res.json({ token: gerarSessionJwtDp(dpFunc.id, dpFunc.empresaId, dpFunc.sessionVersion) });
    }

    const lcFunc = await buscarLcFuncionarioPorToken(token);
    if (lcFunc?.ativo) {
      if (!lcFunc.pinDefinido || !lcFunc.pin)
        return res.status(400).json({ erro: 'PIN não configurado' });
      const ok = await bcrypt.compare(String(pin), lcFunc.pin);
      if (!ok) return res.status(401).json({ erro: 'PIN incorreto' });
      resetarRateLimit(`pin-fail:${ip}`);
      return res.json({ token: gerarSessionJwtLc(lcFunc.id, lcFunc.empresaId, lcFunc.sessionVersion) });
    }

    return res.status(404).json({ erro: 'link_invalido' });
  } catch (error) {
    console.error('[portal] verifyPin:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── middleware de sessão ─────────────────────────────────────────────────────

export const portalSessionMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer '))
    return res.status(401).json({ erro: 'Não autenticado' });

  try {
    const payload = jwt.verify(auth.slice(7), JWT_SECRET) as any;

    if (payload.tipo === 'portal_session') {
      const lavador = await prisma.lavador.findUnique({
        where: { id: payload.lavadorId },
        select: { sessionVersion: true, ativo: true },
      });
      if (!lavador || !lavador.ativo || lavador.sessionVersion !== payload.sessionVersion)
        return res.status(401).json({ erro: 'Sessão expirada' });
      (req as any).lavadorId = payload.lavadorId;
      (req as any).empresaId = payload.empresaId;
      return next();
    }

    if (payload.tipo === 'portal_session_dp') {
      const dpFunc = await prisma.dpFuncionario.findUnique({
        where: { id: payload.dpFuncionarioId },
        select: { sessionVersion: true, status: true },
      });
      if (!dpFunc || dpFunc.status === 'DESLIGADO' || dpFunc.sessionVersion !== payload.sessionVersion)
        return res.status(401).json({ erro: 'Sessão expirada' });
      (req as any).dpFuncionarioId = payload.dpFuncionarioId;
      (req as any).empresaId = payload.empresaId;
      return next();
    }

    if (payload.tipo === 'portal_session_lc') {
      const lcFunc = await prisma.lcFuncionario.findUnique({
        where: { id: payload.lcFuncionarioId },
        select: { sessionVersion: true, ativo: true },
      });
      if (!lcFunc || !lcFunc.ativo || lcFunc.sessionVersion !== payload.sessionVersion)
        return res.status(401).json({ erro: 'Sessão expirada' });
      (req as any).lcFuncionarioId = payload.lcFuncionarioId;
      (req as any).empresaId = payload.empresaId;
      return next();
    }

    return res.status(401).json({ erro: 'Token inválido' });
  } catch {
    res.status(401).json({ erro: 'Token inválido ou expirado' });
  }
};

// ─── autenticado ─────────────────────────────────────────────────────────────

// GET /api/p/me/dados
export const getDadosPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const lcFuncionarioId = (req as any).lcFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  // Sessão dpFuncionario (usuário sistema, sem Lina Wash)
  if (!lavadorId && dpFuncionarioId) {
    try {
      const dpFunc = await prisma.dpFuncionario.findUnique({
        where: { id: dpFuncionarioId },
        select: { nome: true, empresa: { select: { nome: true } } },
      });
      if (!dpFunc) return res.status(404).json({ erro: 'Funcionário não encontrado' });
      const sistemaDP = await prisma.empresaSistema.findFirst({
        where: { empresaId, sistema: 'data-point', ativo: true },
      });
      return res.json({
        lavador: {
          nome: dpFunc.nome,
          empresa: dpFunc.empresa.nome,
          tipoRemuneracao: null,
          baseComissao: null,
          comissao: null,
          salario: null,
          telefone: null,
        },
        dataPointAtivo: !!sistemaDP,
        hoje: { ganho: 0, totalOrdens: 0, ordens: [] },
        mes: { ganho: 0, totalOrdens: 0 },
        linaCenterAtivo: false,
        lc: null,
      });
    } catch (error) {
      console.error('[portal] getDadosPortal (dp):', error);
      return res.status(500).json({ erro: 'Erro interno' });
    }
  }

  // Sessão lcFuncionario (Lina Center) — mesmo formato do lavador, pra o portal
  // usar o mesmo hub e a mesma tela de comissões
  if (!lavadorId && !dpFuncionarioId && lcFuncionarioId) {
    try {
      const lcFunc = await prisma.lcFuncionario.findUnique({
        where: { id: lcFuncionarioId },
        select: {
          nome: true, tipoRemuneracao: true, comissao: true, salario: true, wppJid: true,
          empresa: { select: { nome: true } },
        },
      });
      if (!lcFunc) return res.status(404).json({ erro: 'Funcionário não encontrado' });

      const { start: inicioHoje, end: fimHoje } = getTodayRangeBRT();
      const inicioMes = new Date(inicioHoje);
      inicioMes.setDate(1);

      const ordensHojeLc = await prisma.lcOrdemServico.findMany({
        where: {
          funcionarioId: lcFuncionarioId,
          status: { in: ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'] },
          dataFim: { gte: inicioHoje, lte: fimHoje },
        },
        select: {
          comissao: true, valorTotal: true, status: true,
          cliente: { select: { nome: true } },
          veiculo: { select: { placa: true, modelo: true } },
          items: { select: { servico: { select: { nome: true } }, nomeCustom: true } },
        },
        orderBy: { dataFim: 'desc' },
      });

      const mesAggLc = await prisma.lcOrdemServico.aggregate({
        where: { funcionarioId: lcFuncionarioId, status: 'FINALIZADO', dataFim: { gte: inicioMes } },
        _sum: { comissao: true },
        _count: true,
      });

      const ganhoHojeLc = ordensHojeLc.reduce((s, o) => s + (o.comissao ?? 0), 0);

      // Ponto aparece se a empresa usa o Data Point e este funcionário está vinculado nele
      const [sistemaDpLc, dpVinculadoLc] = await Promise.all([
        prisma.empresaSistema.findFirst({ where: { empresaId, sistema: 'data-point', ativo: true } }),
        prisma.dpFuncionario.findFirst({ where: { empresaId, lcFuncionarioId, status: 'ATIVO' }, select: { id: true } }),
      ]);
      const lcComPonto = !!sistemaDpLc && !!dpVinculadoLc;

      return res.json({
        sistema: 'lina-center',
        lavador: {
          nome: lcFunc.nome,
          empresa: lcFunc.empresa.nome,
          tipoRemuneracao: lcFunc.tipoRemuneracao,
          baseComissao: null,
          comissao: lcFunc.comissao,
          salario: lcFunc.salario,
          telefone: lcFunc.wppJid ? lcFunc.wppJid.split('@')[0] : null,
        },
        dataPointAtivo: lcComPonto,
        hoje: {
          ganho: ganhoHojeLc,
          totalOrdens: ordensHojeLc.length,
          ordens: ordensHojeLc.map((o) => ({
            cliente: o.cliente?.nome ?? '—',
            placa: o.veiculo?.placa ?? '—',
            modelo: o.veiculo?.modelo ?? '',
            servicos: o.items.map((i) => i.servico?.nome ?? i.nomeCustom).filter(Boolean).join(', '),
            valorTotal: o.valorTotal,
            ganho: o.comissao ?? 0,
            status: o.status,
          })),
        },
        mes: {
          ganho: mesAggLc._sum.comissao ?? 0,
          totalOrdens: mesAggLc._count ?? 0,
        },
        linaCenterAtivo: false,
        lc: null,
      });
    } catch (error) {
      console.error('[portal] getDadosPortal (lc):', error);
      return res.status(500).json({ erro: 'Erro interno' });
    }
  }

  try {
    const lavador = await prisma.lavador.findUnique({
      where: { id: lavadorId! },
      select: {
        id: true, nome: true, comissao: true,
        tipoRemuneracao: true, baseComissao: true, salario: true,
        telefone: true,
        empresa: { select: { nome: true } },
      },
    });
    if (!lavador) return res.status(404).json({ erro: 'Lavador não encontrado' });

    const sistemaDP = await prisma.empresaSistema.findFirst({
      where: { empresaId, sistema: 'data-point', ativo: true },
    });

    const { start: inicioHoje, end: fimHoje } = getTodayRangeBRT();
    const inicioMes = new Date(inicioHoje);
    inicioMes.setDate(1);

    // Ordens do dia com este lavador
    const ordensHoje = await prisma.ordemServicoLavador.findMany({
      where: {
        lavadorId,
        ordem: {
          empresaId,
          status: { in: ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'] },
          dataFim: { gte: inicioHoje, lte: fimHoje },
        },
      },
      select: {
        ganho: true,
        ordem: {
          select: {
            id: true, valorTotal: true, desconto: true, status: true, dataFim: true,
            tipoOrdem: true, itemAvulso: true,
            cliente: { select: { nome: true } },
            veiculo: { select: { placa: true, modelo: true } },
            items: {
              where: { tipo: 'SERVICO' },
              select: { servico: { select: { nome: true } }, nomeCustom: true },
            },
          },
        },
      },
      orderBy: { ordem: { dataFim: 'desc' } },
    });

    // Resumo do mês (só FINALIZADO conta como faturamento)
    const ordensMes = await prisma.ordemServicoLavador.aggregate({
      where: {
        lavadorId,
        ordem: {
          empresaId,
          status: 'FINALIZADO',
          dataFim: { gte: inicioMes },
        },
      },
      _sum: { ganho: true },
      _count: { ordemId: true },
    });

    const ganhoHoje = ordensHoje.reduce((s, o) => s + (o.ganho ?? 0), 0);

    res.json({
      lavador: {
        nome: lavador.nome,
        empresa: lavador.empresa.nome,
        tipoRemuneracao: lavador.tipoRemuneracao,
        baseComissao: lavador.baseComissao,
        comissao: lavador.comissao,
        salario: lavador.salario,
        telefone: lavador.telefone ?? null,
      },
      dataPointAtivo: !!sistemaDP,
      hoje: {
        ganho: ganhoHoje,
        totalOrdens: ordensHoje.length,
        ordens: ordensHoje.map(o => ({
          id: o.ordem.id,
          cliente: o.ordem.cliente?.nome ?? '—',
          placa: o.ordem.veiculo?.placa ?? '—',
          modelo: o.ordem.veiculo?.modelo ?? ((o.ordem as any).tipoOrdem === 'AVULSO' ? ((o.ordem as any).itemAvulso ?? 'Avulso') : ''),
          itemAvulso: (o.ordem as any).itemAvulso ?? null,
          servicos: o.ordem.items
            .map((i: any) => i.servico?.nome ?? i.nomeCustom)
            .filter(Boolean)
            .join(', '),
          valorTotal: o.ordem.valorTotal,
          valorFinal: o.ordem.valorTotal - (o.ordem.desconto ?? 0),
          ganho: o.ganho ?? 0,
          status: o.ordem.status,
        })),
      },
      mes: {
        ganho: ordensMes._sum?.ganho ?? 0,
        totalOrdens: ordensMes._count?.ordemId ?? 0,
      },
      linaCenterAtivo: false,
      lc: null,
    });
  } catch (error) {
    console.error('[portal] getDadosPortal:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── GET /api/p/me/extrato ───────────────────────────────────────────────────
// Retorna os dados no mesmo shape que getLavadorPublicData,
// mas autenticado pelo session JWT do portal.
export const getExtratoPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string;
  const lcFuncionarioId = (req as any).lcFuncionarioId as string | undefined;

  if (!lavadorId && lcFuncionarioId) return getExtratoLc(req, res, lcFuncionarioId);

  try {
    const trintaDiasAtras = new Date();
    trintaDiasAtras.setDate(trintaDiasAtras.getDate() - 30);
    trintaDiasAtras.setHours(0, 0, 0, 0);

    const lavador = await prisma.lavador.findUnique({
      where: { id: lavadorId },
      select: {
        id: true, nome: true, comissao: true, tipoRemuneracao: true,
        baseComissao: true, salario: true,
        empresa: { select: { nome: true, horarioAbertura: true } },
      },
    });
    if (!lavador) return res.status(404).json({ erro: 'Lavador não encontrado' });

    // Histórico = últimos 30 dias. Comissão em aberto (finalizada e não paga) entra
    // sempre, de qualquer data — mesma regra da tela de Comissões e do bot.
    const includeOrdemExtrato = {
        veiculo: { select: { modelo: true, placa: true } },
        items: {
          include: {
            servico: { select: { nome: true } },
            adicional: { select: { nome: true } },
          },
        },
        lavador: { select: { nome: true, comissao: true } },
        ordemLavadores: {
          include: {
            lavador: { select: { id: true, nome: true, comissao: true } },
          },
        },
      } as const;
    const empresaIdExtrato = (req as any).empresaId as string;
    const [recentes, abertas] = await Promise.all([
      prisma.ordemServico.findMany({
        where: {
          empresaId: empresaIdExtrato,
          OR: [
            { lavadorId },
            { ordemLavadores: { some: { lavadorId } } },
          ],
          createdAt: { gte: trintaDiasAtras },
          status: { in: ['EM_ANDAMENTO', 'FINALIZADO', 'PENDENTE', 'AGUARDANDO_PAGAMENTO'] },
        },
        include: includeOrdemExtrato,
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.ordemServico.findMany({
        where: {
          empresaId: empresaIdExtrato,
          status: 'FINALIZADO',
          OR: [
            { ordemLavadores: { some: { lavadorId, comissaoPaga: false } } },
            { lavadorId, comissaoPaga: false, ordemLavadores: { none: {} } },
          ],
        },
        include: includeOrdemExtrato,
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    const idsRecentes = new Set(recentes.map(o => o.id));
    const ordens = [...recentes, ...abertas.filter(o => !idsRecentes.has(o.id))];

    const fechamentos = await prisma.fechamentoComissao.findMany({
      where: { lavadorId, data: { gte: trintaDiasAtras } },
      include: {
        ordensPagas: {
          include: {
            veiculo: { select: { placa: true, modelo: true } },
            items: { include: { servico: { select: { nome: true } }, adicional: { select: { nome: true } } } },
            lavador: { select: { nome: true, comissao: true } },
            ordemLavadores: { include: { lavador: { select: { id: true, nome: true, comissao: true } } } },
          },
        },
        ordemLavadoresPagos: {
          include: {
            lavador: { select: { id: true, nome: true, comissao: true } },
            ordem: {
              include: {
                veiculo: { select: { placa: true, modelo: true } },
                items: { include: { servico: { select: { nome: true } }, adicional: { select: { nome: true } } } },
                lavador: { select: { nome: true, comissao: true } },
                ordemLavadores: { include: { lavador: { select: { id: true, nome: true, comissao: true } } } },
              },
            },
          },
        },
        adiantamentosQuitados: true,
      },
      orderBy: { data: 'desc' },
    });

    const gorjetas = await (prisma.gorjeta as any).findMany({
      where: { lavadorId, criadoEm: { gte: trintaDiasAtras } },
      orderBy: { criadoEm: 'desc' },
    });

    const adiantamentosNaoQuitados = await prisma.adiantamento.findMany({
      where: { lavadorId, status: { not: 'QUITADO' } },
      include: { caixaRegistro: { select: { descricao: true } } },
      orderBy: { data: 'desc' },
    });

    const sistemaDP = await prisma.empresaSistema.findFirst({
      where: { empresaId: (req as any).empresaId, sistema: 'data-point', ativo: true },
    });

    res.json({
      lavadorId: lavador.id,
      nome: lavador.nome,
      comissao: lavador.comissao,
      tipoRemuneracao: lavador.tipoRemuneracao,
      baseComissao: lavador.baseComissao,
      salario: lavador.salario,
      empresa: lavador.empresa.nome,
      dataPointAtivo: !!sistemaDP,
      // Frota em 2 etapas: finalizada pela equipe e esperando confirmação → "em análise" com o ganho já calculado
      ordens: ordens.map(({ frotaPedido, frotaDevolvida, ...o }: any) => {
        if (!frotaPedido) return o;
        const g = (frotaPedido.ganhos || []).find((x: any) => x.lavadorId === lavador.id);
        return { ...o, emAnalise: true, ganhoEmAnalise: g ? g.ganho : 0 };
      }),
      gorjetas,
      fechamentos,
      adiantamentosNaoQuitados,
      tokenExpiresAt: null, // portal não expira por tempo
    });
  } catch (error) {
    console.error('[portal] extrato:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── Extrato do funcionário do Lina Center (via GET /api/p/me/extrato) ───────
// Mesmo formato do extrato do lavador, pra o portal usar a mesma tela de
// comissões. O LC tem um funcionário por ordem e a comissão já vem calculada
// em LcOrdemServico.comissao; não tem gorjetas, vales nem fechamento.
async function getExtratoLc(req: Request, res: Response, lcFuncionarioId: string) {
  try {
    const trintaDiasAtras = new Date();
    trintaDiasAtras.setDate(trintaDiasAtras.getDate() - 30);
    trintaDiasAtras.setHours(0, 0, 0, 0);

    const funcionario = await prisma.lcFuncionario.findUnique({
      where: { id: lcFuncionarioId },
      select: {
        id: true, nome: true, comissao: true, tipoRemuneracao: true, salario: true,
        empresa: { select: { nome: true } },
      },
    });
    if (!funcionario) return res.status(404).json({ erro: 'Funcionário não encontrado' });

    const ordens = await prisma.lcOrdemServico.findMany({
      where: {
        funcionarioId: lcFuncionarioId,
        createdAt: { gte: trintaDiasAtras },
        status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO', 'FINALIZADO'] },
      },
      include: {
        cliente: { select: { nome: true } },
        veiculo: { select: { modelo: true, placa: true } },
        items: { include: { servico: { select: { nome: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const fechamentos = await prisma.lcFechamentoComissao.findMany({
      where: { funcionarioId: lcFuncionarioId, data: { gte: trintaDiasAtras } },
      include: {
        ordensPagas: {
          include: {
            cliente: { select: { nome: true } },
            veiculo: { select: { modelo: true, placa: true } },
            items: { include: { servico: { select: { nome: true } } } },
          },
        },
      },
      orderBy: { data: 'desc' },
    });

    // A tela de comissões identifica "quem é o funcionário" por lavadorId/lavador
    const funcRef = { id: funcionario.id, nome: funcionario.nome, comissao: funcionario.comissao };
    const noFormatoLavador = (o: typeof ordens[number]) => ({
      ...o,
      lavadorId: funcionario.id,
      lavador: funcRef,
      ordemLavadores: [],
      items: o.items.map(i => ({ ...i, tipo: 'SERVICO' })),
    });

    res.json({
      sistema: 'lina-center',
      lavadorId: funcionario.id,
      nome: funcionario.nome,
      comissao: funcionario.comissao,
      tipoRemuneracao: funcionario.tipoRemuneracao,
      baseComissao: null,
      salario: funcionario.salario,
      empresa: funcionario.empresa.nome,
      dataPointAtivo: false,
      ordens: ordens.map(noFormatoLavador),
      gorjetas: [],
      fechamentos: fechamentos.map(f => ({
        id: f.id,
        data: f.data,
        valorPago: f.valorPago,
        formaPagamento: f.formaPagamento,
        ordensPagas: f.ordensPagas.map(noFormatoLavador),
        ordemLavadoresPagos: [],
        adiantamentosQuitados: [],
      })),
      adiantamentosNaoQuitados: [],
      tokenExpiresAt: null,
    });
  } catch (error) {
    console.error('[portal] extrato Lina Center:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
}

// ─── POST /api/p/:token/wpp/codigo ───────────────────────────────────────────
export const gerarCodigoWpp = async (req: Request, res: Response) => {
  const { token } = req.params as { token: string };

  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const gerarCodigo = () => Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  const expiraEm = new Date(Date.now() + 10 * 60 * 1000);

  try {
    // Tenta lavador primeiro
    const lavador = await buscarLavadorPorToken(token);
    if (lavador && lavador.ativo) {
      const codigo = gerarCodigo();
      await prisma.lavador.update({
        where: { id: lavador.id },
        data: { codigoWpp: codigo, codigoWppExpiraEm: expiraEm },
      });
      const botInst = await prisma.whatsappInstance.findFirst({
        where: { empresaId: null },
        select: { ownerPhone: true },
      });
      return res.json({ codigo, expiraEm, botNumero: botInst?.ownerPhone?.replace(/\D/g, '') ?? null });
    }

    // Funcionário do Lina Center (mesmo fluxo do lavador)
    const lcFunc = await buscarLcFuncionarioPorToken(token);
    if (lcFunc && lcFunc.ativo) {
      const codigo = gerarCodigo();
      await prisma.lcFuncionario.update({
        where: { id: lcFunc.id },
        data: { codigoWpp: codigo, codigoWppExpiraEm: expiraEm },
      });
      const botInst = await prisma.whatsappInstance.findFirst({
        where: { empresaId: null },
        select: { ownerPhone: true },
      });
      return res.json({ codigo, expiraEm, botNumero: botInst?.ownerPhone?.replace(/\D/g, '') ?? null });
    }

    // Fallback: dpFuncionario standalone (sem lavadorId — usa linkToken próprio)
    const dpFunc = await prisma.dpFuncionario.findFirst({
      where: { linkToken: token, status: 'ATIVO', lavadorId: null },
    });
    if (!dpFunc) return res.status(404).json({ erro: 'link_invalido' });

    const codigo = gerarCodigo();
    await prisma.dpFuncionario.update({
      where: { id: dpFunc.id },
      data: { codigoWpp: codigo, codigoWppExpiraEm: expiraEm },
    });
    const botInst = await prisma.whatsappInstance.findFirst({
      where: { empresaId: null },
      select: { ownerPhone: true },
    });
    res.json({ codigo, expiraEm, botNumero: botInst?.ownerPhone?.replace(/\D/g, '') ?? null });
  } catch (error) {
    console.error('[portal] gerarCodigoWpp:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/:token/wpp/desvincular ──────────────────────────────────────
export const desvincularWpp = async (req: Request, res: Response) => {
  const { token } = req.params as { token: string };
  try {
    const lavador = await buscarLavadorPorToken(token);
    if (lavador && lavador.ativo) {
      await prisma.lavador.update({
        where: { id: lavador.id },
        data: { telefone: null, codigoWpp: null, codigoWppExpiraEm: null },
      });
      return res.json({ ok: true });
    }

    const lcFunc = await buscarLcFuncionarioPorToken(token);
    if (lcFunc && lcFunc.ativo) {
      await prisma.lcFuncionario.update({
        where: { id: lcFunc.id },
        data: { wppJid: null, codigoWpp: null, codigoWppExpiraEm: null },
      });
      // O ponto do Data Point usava o mesmo número — desvincula junto
      await prisma.dpFuncionario.updateMany({ where: { lcFuncionarioId: lcFunc.id }, data: { wppJid: null } });
      return res.json({ ok: true });
    }

    // Fallback: dpFuncionario standalone
    const dpFunc = await prisma.dpFuncionario.findFirst({
      where: { linkToken: token, status: 'ATIVO', lavadorId: null },
    });
    if (!dpFunc) return res.status(404).json({ erro: 'link_invalido' });

    await prisma.dpFuncionario.update({
      where: { id: dpFunc.id },
      data: { wppJid: null, codigoWpp: null, codigoWppExpiraEm: null },
    });
    res.json({ ok: true });
  } catch (error) {
    console.error('[portal] desvincularWpp:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── PIN — trocar / remover (self-service, sessão autenticada) ───────────────

type EntidadePin = { id: string; pin: string | null };

async function buscarEntidadePinPorSessao(req: Request): Promise<{ registro: EntidadePin; modelo: 'lavador' | 'dpFuncionario' | 'lcFuncionario' } | null> {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const lcFuncionarioId = (req as any).lcFuncionarioId as string | undefined;

  if (lavadorId) {
    const registro = await prisma.lavador.findUnique({ where: { id: lavadorId }, select: { id: true, pin: true } });
    return registro ? { registro, modelo: 'lavador' } : null;
  }
  if (dpFuncionarioId) {
    const registro = await prisma.dpFuncionario.findUnique({ where: { id: dpFuncionarioId }, select: { id: true, pin: true } });
    return registro ? { registro, modelo: 'dpFuncionario' } : null;
  }
  if (lcFuncionarioId) {
    const registro = await prisma.lcFuncionario.findUnique({ where: { id: lcFuncionarioId }, select: { id: true, pin: true } });
    return registro ? { registro, modelo: 'lcFuncionario' } : null;
  }
  return null;
}

// POST /api/p/me/pin/alterar — troca o PIN mantendo a sessão atual válida
export const alterarPinPortal = async (req: Request, res: Response) => {
  const { pinAtual, pinNovo } = req.body as { pinAtual?: string; pinNovo?: string };

  if (!pinAtual || !pinNovo || !/^\d{4}$/.test(String(pinNovo))) {
    return res.status(400).json({ erro: 'Informe o PIN atual e um novo PIN de 4 dígitos.' });
  }

  try {
    const encontrado = await buscarEntidadePinPorSessao(req);
    if (!encontrado || !encontrado.registro.pin) {
      return res.status(404).json({ erro: 'PIN não encontrado.' });
    }

    const ok = await bcrypt.compare(String(pinAtual), encontrado.registro.pin);
    if (!ok) return res.status(401).json({ erro: 'PIN atual incorreto.' });

    const hash = await bcrypt.hash(String(pinNovo), 10);
    const { id } = encontrado.registro;
    if (encontrado.modelo === 'lavador') await prisma.lavador.update({ where: { id }, data: { pin: hash } });
    if (encontrado.modelo === 'dpFuncionario') await prisma.dpFuncionario.update({ where: { id }, data: { pin: hash } });
    if (encontrado.modelo === 'lcFuncionario') await prisma.lcFuncionario.update({ where: { id }, data: { pin: hash } });

    res.json({ ok: true });
  } catch (error) {
    console.error('[portal] alterarPin:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// POST /api/p/me/pin/remover — apaga o PIN e invalida a sessão (sessionVersion++);
// próximo acesso pelo link cai direto na tela de definir um PIN novo.
export const removerPinPortal = async (req: Request, res: Response) => {
  const { pinAtual } = req.body as { pinAtual?: string };
  if (!pinAtual) return res.status(400).json({ erro: 'Informe o PIN atual para confirmar.' });

  try {
    const encontrado = await buscarEntidadePinPorSessao(req);
    if (!encontrado || !encontrado.registro.pin) {
      return res.status(404).json({ erro: 'PIN não encontrado.' });
    }

    const ok = await bcrypt.compare(String(pinAtual), encontrado.registro.pin);
    if (!ok) return res.status(401).json({ erro: 'PIN atual incorreto.' });

    const { id } = encontrado.registro;
    const data = { pin: null, pinDefinido: false, sessionVersion: { increment: 1 } };
    if (encontrado.modelo === 'lavador') await prisma.lavador.update({ where: { id }, data });
    if (encontrado.modelo === 'dpFuncionario') await prisma.dpFuncionario.update({ where: { id }, data });
    if (encontrado.modelo === 'lcFuncionario') await prisma.lcFuncionario.update({ where: { id }, data });

    res.json({ ok: true });
  } catch (error) {
    console.error('[portal] removerPin:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── helpers ponto ───────────────────────────────────────────────────────────

export function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Reexportado porque o totem importa daqui desde antes de a função virar util
export { horaFormatadaBRT };

// ─── GET /api/p/me/ponto/hoje ─────────────────────────────────────────────────
export const getPontoHoje = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  try {
    const [funcionario, sistema] = await Promise.all([
      buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId),
      prisma.empresaSistema.findFirst({
        where: { empresaId, sistema: 'data-point', ativo: true },
      }),
    ]);

    if (!funcionario) return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });
    if (!sistema) return res.status(404).json({ erro: 'Data Point não ativo' });

    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    const { start, end } = getTodayRangeBRT();
    const now = new Date();

    const marcacoes = await prisma.dpMarcacao.findMany({
      where: { funcionarioId: funcionario.id, timestamp: { gte: start, lte: end }, excluidaEm: null },
      orderBy: { timestamp: 'asc' },
    });

    const cargaEsperadaMin = resolverCargaHorariaDia(
      funcionario.cargaHorariaDia,
      funcionario.cargoRef?.cargaHorariaDia,
      cargaDaJornada(cfg.jornadaEntrada, cfg.jornadaSaida, cfg.intervaloMin),
    ) * 60;
    const jornadaSaida = cfg.jornadaSaida || '17:00';
    const [jsH, jsM] = jornadaSaida.split(':').map(Number);
    const jornadaSaidaMin = (jsH || 0) * 60 + (jsM || 0);
    const nowBrtMin = Math.floor(((now.getTime() - 3 * 3600000) % 86400000) / 60000);
    const minutosHoje = ajustarIntervaloPresumido(
      marcacoes, calcMinutosTrabalhados(marcacoes, now), cargaEsperadaMin, cfg.intervaloMin,
    ).minutos;

    let estado = 'AUSENTE';
    if (marcacoes.length > 0) {
      const ultima = marcacoes[marcacoes.length - 1];
      if (ultima.tipo === 'ENTRADA') {
        estado = 'DENTRO';
      } else {
        estado = (minutosHoje >= cargaEsperadaMin - 30 || nowBrtMin >= jornadaSaidaMin)
          ? 'ENCERROU' : 'FORA_TEMP';
      }
    }

    // Hoje é feriado? O funcionário precisa saber ao abrir a tela — e só no dia.
    const hojeStr = getTodayStrBRT();
    const feriadosEmpresa = await prisma.dpFeriado.findMany({
      where: { empresaId },
      select: { data: true, nome: true, recorrente: true, expediente: true },
    });
    const feriadoResolvido = resolverFeriado(hojeStr, feriadosEmpresa, feriadoNacionalDo(hojeStr));

    res.json({
      feriadoHoje: feriadoResolvido?.fecha ? { nome: feriadoResolvido.nome } : null,
      funcionario: { id: funcionario.id, nome: funcionario.nome, cargo: funcionario.cargo },
      config: {
        jornadaEntrada: cfg.jornadaEntrada || '08:00',
        jornadaSaida,
        raioGps: cfg.raioGps || 80,
        lat: cfg.lat ?? null,
        lng: cfg.lng ?? null,
      },
      estado,
      minutosHoje,
      cargaEsperadaMin,
      temRostoCadastrado: !!funcionario.faceEmbedding,
      proximoTipo: (!marcacoes.length || marcacoes[marcacoes.length - 1].tipo === 'SAIDA') ? 'ENTRADA' : 'SAIDA',
      marcacoes: marcacoes.map(m => ({
        id: m.id,
        tipo: m.tipo,
        horaFormatada: horaFormatadaBRT(m.timestamp),
        gpsPrecisaoSuspeita: m.gpsPrecisaoSuspeita,
        gpsNegado: m.gpsNegado,
      })),
    });
  } catch (error) {
    console.error('[portal] pontoHoje:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/me/face-token ────────────────────────────────────────────────
// Self-service: o próprio funcionário logado no portal gera seu token pessoal
// de cadastro facial (mesmo mecanismo que o gestor usa em funcionarios.html,
// só que disparado por quem já está autenticado — sem precisar de um link à parte).
// Expira em 30min (uso imediato, não precisa da folga de 7 dias do link do gestor).
export const gerarFaceTokenPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  try {
    const funcionario = await buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId);
    if (!funcionario) {
      return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });
    }

    const token = gerarTokenCurto(8);
    const expiraEm = new Date(Date.now() + 30 * 60 * 1000);

    await prisma.dpFuncionario.update({
      where: { id: funcionario.id },
      data: { faceToken: token, faceTokenExpiraEm: expiraEm },
    });

    res.json({ token });
  } catch (error) {
    console.error('[portal] gerarFaceTokenPortal:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── GET /api/p/me/ponto/saldo ───────────────────────────────────────────────
// O funcionário vê o próprio banco de horas. Saldo que a pessoa não consegue conferir
// não é saldo, é recado — e recado ninguém contesta antes de virar folha de pagamento.
export const getSaldoPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  try {
    const [funcionario, sistema] = await Promise.all([
      buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId),
      prisma.empresaSistema.findFirst({ where: { empresaId, sistema: 'data-point', ativo: true }, select: { config: true } }),
    ]);
    if (!funcionario) return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });
    if (!sistema)     return res.status(404).json({ erro: 'Data Point não ativo' });

    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    if (cfg.bancoHorasAtivo !== true) return res.json({ ativo: false, saldo: null });

    const saldo = await saldoDoFuncionario(empresaId, funcionario.id, cfg);
    res.json({ ativo: true, saldo });
  } catch (error) {
    console.error('[portal] getSaldo:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/me/ponto/espelho/assinar ────────────────────────────────────
// Ciência do funcionário sobre o mês. Guarda o snapshot inteiro e o hash dele: é o que
// permite provar depois *o que* foi assinado, e detectar alteração posterior.
export const assinarEspelhoPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;
  const { competencia } = req.body as { competencia?: string };

  if (!competencia || !competenciaValida(competencia)) {
    return res.status(400).json({ erro: 'Competência inválida. Use AAAA-MM.' });
  }

  try {
    const [funcionario, sistema] = await Promise.all([
      buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId),
      prisma.empresaSistema.findFirst({ where: { empresaId, sistema: 'data-point', ativo: true } }),
    ]);
    if (!funcionario) return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });
    if (!sistema)     return res.status(404).json({ erro: 'Data Point não ativo' });

    // Mês em curso ainda vai receber batidas: assinar agora seria dar ciência de um
    // documento que muda amanhã.
    if (!competenciaEncerrada(competencia, getTodayStrBRT())) {
      return res.status(400).json({ erro: 'Este mês ainda não terminou. O espelho poderá ser assinado a partir do primeiro dia do mês seguinte.' });
    }

    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    const cargaEsperadaMin = resolverCargaHorariaDia(
      funcionario.cargaHorariaDia,
      funcionario.cargoRef?.cargaHorariaDia,
      cargaDaJornada(cfg.jornadaEntrada, cfg.jornadaSaida, cfg.intervaloMin),
    ) * 60;

    const snapshot = await montarSnapshot(empresaId, { id: funcionario.id, cargaEsperadaMin }, competencia, cfg);
    const hashConteudo = hashDoSnapshot(snapshot);

    // Assinar de novo o mesmo conteúdo não acrescenta nada — e evita fila de cliques
    const jaAssinado = await estadoDaAssinatura(funcionario.id, competencia, hashConteudo);
    if (jaAssinado?.atual) {
      return res.json({ ok: true, jaAssinado: true, assinadoEm: jaAssinado.assinadoEm });
    }

    const assinatura = await prisma.dpEspelhoAssinatura.create({
      data: {
        empresaId,
        funcionarioId: funcionario.id,
        competencia,
        hashConteudo,
        conteudo: JSON.stringify(snapshot),
        ip: req.ip || null,
        userAgent: (req.headers['user-agent'] as string | undefined)?.slice(0, 255) || null,
      },
      select: { assinadoEm: true },
    });

    res.json({ ok: true, assinadoEm: assinatura.assinadoEm, reassinatura: !!jaAssinado });
  } catch (error) {
    console.error('[portal] assinarEspelho:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/me/ponto ─────────────────────────────────────────────────────
export const registrarPonto = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;
  const { lat, lng, gpsPrecisao, gpsNegado = false } = req.body;

  try {
    const [funcionario, sistema] = await Promise.all([
      buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId),
      prisma.empresaSistema.findFirst({
        where: { empresaId, sistema: 'data-point', ativo: true },
      }),
    ]);

    if (!funcionario) return res.status(404).json({ erro: 'Você não está cadastrado no Data Point.' });
    if (!sistema) return res.status(404).json({ erro: 'Data Point não ativo' });

    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    // 18h para trás: cobre o dia inteiro em qualquer horário e ainda alcança o turno
    // da véspera, para a batida da madrugada ser reconhecida como saída
    const desde = new Date(Date.now() - 18 * 3600000);
    const marcacoesRecentes = await prisma.dpMarcacao.findMany({
      where: { funcionarioId: funcionario.id, timestamp: { gte: desde }, excluidaEm: null },
      orderBy: { timestamp: 'asc' },
    });

    const { tipo, cooldownErro } = determinarTipoEValidarCooldown(marcacoesRecentes);
    if (cooldownErro) return res.status(429).json({ erro: cooldownErro });

    // GPS: validação baseada em nivelGps (BASICO | MEDIO | RIGIDO | MAXIMO)
    let gpsPrecisaoSuspeita = false;
    let gpsForaRaio = false;
    let distanciaM: number | null = null;
    const empLat = parseFloat(cfg.lat);
    const empLng = parseFloat(cfg.lng);
    const raioGps: number = cfg.raioGps || 80;
    const nivelGps: string = cfg.nivelGps || 'BASICO';
    const temLocEmpresa = !isNaN(empLat) && !isNaN(empLng);

    if (!gpsNegado && lat != null && lng != null && temLocEmpresa) {
      distanciaM = Math.round(haversine(empLat, empLng, parseFloat(lat), parseFloat(lng)));
      if (distanciaM > raioGps)     gpsForaRaio = true;
      if (distanciaM > raioGps * 3) gpsPrecisaoSuspeita = true; // muito longe = suspeito
    }
    // Precisão sub-metro é impossível em GPS real — indica mock GPS app
    if (gpsPrecisao != null && gpsPrecisao < 1) gpsPrecisaoSuspeita = true;

    // Aplicar bloqueio conforme nível de restrição
    if (temLocEmpresa) {
      if (nivelGps === 'RIGIDO' && !gpsNegado && gpsForaRaio) {
        return res.status(403).json({ erro: 'Você está fora da área autorizada para registrar ponto.' });
      }
      if (nivelGps === 'MAXIMO') {
        if (gpsNegado) {
          return res.status(403).json({ erro: 'GPS obrigatório para registro de ponto. Ative a localização e tente novamente.' });
        }
        if (gpsForaRaio) {
          return res.status(403).json({ erro: 'Você está fora da área autorizada para registrar ponto.' });
        }
      }
    }

    const marcacao = await prisma.dpMarcacao.create({
      data: {
        empresaId,
        funcionarioId: funcionario.id,
        tipo,
        canal: 'PWA',
        lat: lat != null ? parseFloat(lat) : null,
        lng: lng != null ? parseFloat(lng) : null,
        gpsPrecisao: gpsPrecisao != null ? parseFloat(gpsPrecisao) : null,
        gpsPrecisaoSuspeita,
        gpsNegado: Boolean(gpsNegado),
        distanciaM,
        foraDoRaio: gpsForaRaio,
        ip: req.ip || null,
      },
    });

    const horaFormatada = horaFormatadaBRT(marcacao.timestamp);

    // Confirmação no WhatsApp do funcionário (fire-and-forget)
    const alertaGps = gpsForaRaio ? '\n\n⚠️ Localização fora do raio da empresa.' : '';
    notificarPontoRegistrado(funcionario.id, tipo, horaFormatada, alertaGps).catch(() => {});

    res.json({
      ok: true,
      tipo,
      horaFormatada,
      gpsPrecisaoSuspeita,
    });
  } catch (error: any) {
    // P2002 = índice único por minuto: duas batidas simultâneas do mesmo funcionário
    if (error?.code === 'P2002') {
      return res.status(429).json({ erro: 'Seu ponto já foi registrado agora há pouco.' });
    }
    console.error('[portal] registrarPonto:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── GET /api/p/me/ponto/espelho ─────────────────────────────────────────────
export const getEspelhoPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  const { mes } = req.query as { mes?: string }; // YYYY-MM
  const agora = new Date();
  const anoAtual  = agora.getFullYear();
  const mesAtual  = agora.getMonth() + 1;
  const [ano, m] = mes
    ? mes.split('-').map(Number)
    : [anoAtual, mesAtual];

  try {
    const [funcionario, sistema] = await Promise.all([
      buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId),
      prisma.empresaSistema.findFirst({
        where: { empresaId, sistema: 'data-point', ativo: true },
      }),
    ]);

    if (!funcionario) return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });
    if (!sistema)     return res.status(404).json({ erro: 'Data Point não ativo' });

    // tolerância e dias de funcionamento agora são lidos dentro do service
    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    const cargaEsperadaMin = resolverCargaHorariaDia(
      funcionario.cargaHorariaDia,
      funcionario.cargoRef?.cargaHorariaDia,
      cargaDaJornada(cfg.jornadaEntrada, cfg.jornadaSaida, cfg.intervaloMin),
    ) * 60;

    const espelho = await montarEspelhoMes({
      empresaId,
      funcionarioId: funcionario.id,
      cargaEsperadaMin,
      ano,
      mes: m,
      cfg,
    });
    const { dias, resumo } = espelho;

    // Estado da ciência deste mês: nunca assinado, assinado e válido, ou assinado e
    // desatualizado porque alguém mexeu no ponto depois.
    const hoje = getTodayStrBRT();
    const competencia = `${ano}-${String(m).padStart(2, '0')}`;
    const snapshot = await montarSnapshot(empresaId, { id: funcionario.id, cargaEsperadaMin }, competencia, cfg);
    const assinatura = await estadoDaAssinatura(funcionario.id, competencia, hashDoSnapshot(snapshot));

    res.json({
      mes: { ano, mes: m },
      funcionario: { nome: funcionario.nome, cargo: funcionario.cargo, cargaEsperadaMin },
      resumo,
      dias,
      competencia,
      podeAssinar: competenciaEncerrada(competencia, hoje),
      assinatura,
    });
  } catch (error) {
    console.error('[portal] espelhoPortal:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/me/ajuste ───────────────────────────────────────────────────
export const criarAjustePortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;
  const { data, tipo, descricao } = req.body;

  if (!data || !tipo || !descricao?.trim())
    return res.status(400).json({ erro: 'data, tipo e descricao são obrigatórios' });

  const tiposValidos = ['JUSTIFICAR_FALTA', 'CORRIGIR_HORA', 'OUTRO'];
  if (!tiposValidos.includes(tipo))
    return res.status(400).json({ erro: 'Tipo inválido' });

  try {
    const funcionario = await buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId);
    if (!funcionario)
      return res.status(404).json({ erro: 'Você não está cadastrado no Data Point desta empresa.' });

    const existente = await prisma.dpAjuste.findFirst({
      where: { funcionarioId: funcionario.id, data, status: 'PENDENTE' },
    });
    if (existente)
      return res.status(400).json({ erro: 'Já existe um ajuste pendente para este dia.' });

    const ajuste = await prisma.dpAjuste.create({
      data: {
        empresaId,
        funcionarioId: funcionario.id,
        data,
        tipo,
        descricao: descricao.trim(),
        updatedAt: new Date(),
      },
    });

    res.status(201).json({ ajuste });
  } catch (error) {
    console.error('[portal] criarAjuste:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── GET /api/p/me/ajustes ───────────────────────────────────────────────────
export const getAjustesPortal = async (req: Request, res: Response) => {
  const lavadorId = (req as any).lavadorId as string | undefined;
  const dpFuncionarioId = (req as any).dpFuncionarioId as string | undefined;
  const empresaId = (req as any).empresaId as string;

  try {
    const funcionario = await buscarDpFuncPorSessao(lavadorId, dpFuncionarioId, empresaId, (req as any).lcFuncionarioId);
    if (!funcionario) return res.status(404).json({ erro: 'Não cadastrado no Data Point.' });

    const ajustes = await prisma.dpAjuste.findMany({
      where: { funcionarioId: funcionario.id },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    res.json({ ajustes });
  } catch (error) {
    console.error('[portal] getAjustes:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── legado (/api/public/*) ───────────────────────────────────────────────────

export const getOrdensByLavadorPublic = async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  try {
    const ordens = await prisma.ordemServico.findMany({
      where: { ordemLavadores: { some: { lavadorId: id } }, status: 'FINALIZADO' },
      orderBy: { dataFim: 'desc' },
      take: 50,
      select: {
        id: true, valorTotal: true, desconto: true, dataFim: true,
        cliente: { select: { nome: true } },
        veiculo: { select: { placa: true, modelo: true } },
      },
    });
    res.json({ ordens });
  } catch {
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── GET /api/p/ponto/validar?t=TOKEN ────────────────────────────────────────
export const validarTokenPonto = async (req: Request, res: Response) => {
  const { t } = req.query as { t?: string };
  if (!t) return res.status(400).json({ erro: 'Token obrigatório' });

  try {
    const func = await prisma.dpFuncionario.findUnique({
      where: { pontoToken: t },
      select: {
        id: true, nome: true, empresaId: true,
        pontoTokenExpiraEm: true, pontoTokenUsadoEm: true,
        empresa: { select: { nome: true } },
      },
    });

    if (!func) return res.status(404).json({ erro: 'Link inválido ou expirado' });
    if (func.pontoTokenUsadoEm) return res.status(410).json({ erro: 'Este link já foi utilizado' });
    if (!func.pontoTokenExpiraEm || new Date() > func.pontoTokenExpiraEm)
      return res.status(410).json({ erro: 'Link expirado. Solicite um novo digitando "ponto" no WhatsApp' });

    const { start, end } = getTodayRangeBRT();
    const marcacoes = await prisma.dpMarcacao.findMany({
      where: { funcionarioId: func.id, timestamp: { gte: start, lte: end }, excluidaEm: null },
      orderBy: { timestamp: 'asc' },
      select: { tipo: true },
    });
    const ultima = marcacoes[marcacoes.length - 1];
    const proximoTipo = (!ultima || ultima.tipo === 'SAIDA') ? 'ENTRADA' : 'SAIDA';

    res.json({ nome: func.nome, empresaNome: func.empresa.nome, proximoTipo });
  } catch (error) {
    console.error('[portal] validarTokenPonto:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── Reconhecimento facial ───────────────────────────────────────────────────
// O vetor de 128 números é irreversível: não permite reconstruir o rosto.
// Nenhuma foto ou vídeo trafega — o processamento acontece no aparelho.

// GET /api/p/face/validar?t=TOKEN — valida o link pessoal de cadastro
export const validarTokenFace = async (req: Request, res: Response) => {
  const { t } = req.query as { t?: string };
  if (!t) return res.status(400).json({ erro: 'Token obrigatório' });

  try {
    const func = await prisma.dpFuncionario.findUnique({
      where: { faceToken: t },
      select: {
        nome: true, status: true, faceTokenExpiraEm: true,
        empresa: { select: { nome: true } },
      },
    });

    if (!func) return res.status(404).json({ erro: 'Link inválido' });
    if (func.status === 'DESLIGADO') return res.status(403).json({ erro: 'Funcionário inativo' });
    if (!func.faceTokenExpiraEm || new Date() > func.faceTokenExpiraEm)
      return res.status(410).json({ erro: 'Link expirado. Peça um novo ao seu gestor' });

    res.json({ nome: func.nome, empresaNome: func.empresa.nome });
  } catch (error) {
    console.error('[portal] validarTokenFace:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// POST /api/p/face/confirmar — grava o vetor e queima o token (uso único)
export const confirmarFace = async (req: Request, res: Response) => {
  const { t, embedding, amostras } = req.body as {
    t?: string; embedding?: unknown; amostras?: number;
  };
  if (!t) return res.status(400).json({ erro: 'Token obrigatório' });
  if (!embeddingValido(embedding)) return res.status(400).json({ erro: 'Leitura facial inválida' });

  try {
    const func = await prisma.dpFuncionario.findUnique({
      where: { faceToken: t },
      select: { id: true, nome: true, status: true, faceTokenExpiraEm: true, wppJid: true },
    });

    if (!func) return res.status(404).json({ erro: 'Link inválido' });
    if (func.status === 'DESLIGADO') return res.status(403).json({ erro: 'Funcionário inativo' });
    if (!func.faceTokenExpiraEm || new Date() > func.faceTokenExpiraEm)
      return res.status(410).json({ erro: 'Link expirado. Peça um novo ao seu gestor' });

    await prisma.dpFuncionario.update({
      where: { id: func.id },
      data: {
        faceEmbedding: JSON.stringify(embedding),
        faceCapturadoEm: new Date(),
        faceToken: null,
        faceTokenExpiraEm: null,
      },
    });

    if (func.wppJid) {
      botSend(func.wppJid,
        `✅ *Rosto cadastrado com sucesso!*\n\nA partir de agora o sistema reconhece você ao bater ponto.`, { tipo: 'DP_ROSTO' }
      ).catch(() => {});
    }

    console.log(`[FACE] cadastro concluído: ${func.nome} (${amostras ?? '?'} amostras)`);
    res.json({ ok: true });
  } catch (error) {
    console.error('[portal] confirmarFace:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// GET /api/p/ponto/face?t=PONTO_TOKEN — devolve o vetor do dono do token.
// Verificação é 1:1 (o token já diz quem é a pessoa), então nunca expomos
// os vetores dos outros funcionários da empresa.
export const getFaceDoPonto = async (req: Request, res: Response) => {
  const { t } = req.query as { t?: string };
  if (!t) return res.status(400).json({ erro: 'Token obrigatório' });

  try {
    const func = await prisma.dpFuncionario.findUnique({
      where: { pontoToken: t },
      select: { faceEmbedding: true, pontoTokenExpiraEm: true, pontoTokenUsadoEm: true },
    });

    if (!func) return res.status(404).json({ erro: 'Link inválido' });
    if (func.pontoTokenUsadoEm) return res.status(410).json({ erro: 'Link já utilizado' });
    if (!func.pontoTokenExpiraEm || new Date() > func.pontoTokenExpiraEm)
      return res.status(410).json({ erro: 'Link expirado' });

    // null = funcionário ainda não cadastrou o rosto → a página pula a etapa
    res.json({ embedding: func.faceEmbedding ? JSON.parse(func.faceEmbedding) : null });
  } catch (error) {
    console.error('[portal] getFaceDoPonto:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

// ─── POST /api/p/ponto/confirmar ─────────────────────────────────────────────
export const confirmarPonto = async (req: Request, res: Response) => {
  const { token, lat, lng, accuracy, faceScore } = req.body as {
    token: string; lat?: number; lng?: number; accuracy?: number; faceScore?: number;
  };
  if (!token) return res.status(400).json({ erro: 'Token obrigatório' });

  try {
    const func = await prisma.dpFuncionario.findUnique({
      where: { pontoToken: token },
      select: {
        id: true, nome: true, empresaId: true, wppJid: true,
        pontoTokenExpiraEm: true, pontoTokenUsadoEm: true,
        lavadorId: true, usuarioId: true,
      },
    });

    if (!func) return res.status(404).json({ erro: 'Link inválido' });
    if (func.pontoTokenUsadoEm) return res.status(410).json({ erro: 'Link já utilizado' });
    if (!func.pontoTokenExpiraEm || new Date() > func.pontoTokenExpiraEm)
      return res.status(410).json({ erro: 'Link expirado' });

    const sistema = await prisma.empresaSistema.findFirst({
      where: { empresaId: func.empresaId, sistema: 'data-point', ativo: true },
    });
    if (!sistema) return res.status(404).json({ erro: 'Data Point não ativo' });

    const cfg = sistema.config ? JSON.parse(sistema.config as string) : {};
    // 18h para trás: cobre o dia inteiro em qualquer horário e ainda alcança o turno
    // da véspera, para a batida da madrugada ser reconhecida como saída
    const desde = new Date(Date.now() - 18 * 3600000);
    const marcacoesRecentes = await prisma.dpMarcacao.findMany({
      where: { funcionarioId: func.id, timestamp: { gte: desde }, excluidaEm: null },
      orderBy: { timestamp: 'asc' },
    });

    const { tipo, cooldownErro } = determinarTipoEValidarCooldown(marcacoesRecentes);
    if (cooldownErro) return res.status(429).json({ erro: cooldownErro });

    // GPS — só valida ENTRADA
    let gpsPrecisaoSuspeita = false;
    let gpsForaRaio = false;
    // null = não deu para medir (sem GPS ou sem endereço da empresa); 0 é distância real
    let distanciaM: number | null = null;
    const gpsNegado = tipo === 'ENTRADA' && (lat == null || lng == null);
    const empLat = parseFloat(cfg.lat);
    const empLng = parseFloat(cfg.lng);
    const raioGps: number = cfg.raioGps || 80;
    const nivelGps: string = cfg.nivelGps || 'BASICO';
    const temLocEmpresa = !isNaN(empLat) && !isNaN(empLng);

    // A medição acontece em qualquer tipo de batida; o bloqueio é que continua só na
    // entrada, como antes — a saída nunca deve prender ninguém dentro do estabelecimento.
    if (!gpsNegado && temLocEmpresa && lat != null && lng != null) {
      distanciaM = Math.round(haversine(empLat, empLng, lat, lng));
      if (distanciaM > raioGps)     gpsForaRaio = true;
      if (distanciaM > raioGps * 3) gpsPrecisaoSuspeita = true;
    }
    if (accuracy != null && accuracy < 1) gpsPrecisaoSuspeita = true;

    if (tipo === 'ENTRADA' && temLocEmpresa) {
      // GPS negado só bloqueia no nível MAXIMO
      if (nivelGps === 'MAXIMO' && gpsNegado)
        return res.status(403).json({ erro: 'GPS obrigatório. Ative a localização e tente novamente.' });

      // Fora do raio sempre bloqueia (independente do nível) — notifica no WA com distância
      if (!gpsNegado && gpsForaRaio) {
        if (func.wppJid) {
          botSend(func.wppJid,
            `📍 *Ponto não registrado*\n\nVocê está a *${distanciaM}m* da empresa (raio permitido: ${raioGps}m).\n\nAproxime-se e tente novamente pelo link.`, { tipo: 'DP_FORA_DO_RAIO' }
          ).catch(() => {});
        }
        return res.status(403).json({ erro: 'Fora da área autorizada', distancia: distanciaM, raio: raioGps });
      }
    }

    // Registra marcação e invalida token atomicamente
    const [marcacao] = await prisma.$transaction([
      prisma.dpMarcacao.create({
        data: {
          empresaId: func.empresaId,
          funcionarioId: func.id,
          tipo,
          canal: 'PORTAL_WPP',
          lat: lat ?? null,
          lng: lng ?? null,
          gpsPrecisao: accuracy ?? null,
          gpsPrecisaoSuspeita,
          gpsNegado,
          distanciaM,
          foraDoRaio: gpsForaRaio,
          faceScore: typeof faceScore === 'number' && isFinite(faceScore) ? faceScore : null,
          ip: req.ip || null,
        },
      }),
      prisma.dpFuncionario.update({
        where: { id: func.id },
        data: { pontoTokenUsadoEm: new Date() },
      }),
    ]);

    const horaFormatada = horaFormatadaBRT(marcacao.timestamp);

    // Notifica funcionário no WhatsApp (fire-and-forget)
    const alerta = tipo === 'ENTRADA' && gpsForaRaio ? '\n\n⚠️ Localização fora do raio da empresa.' : '';
    notificarPontoRegistrado(func.id, tipo, horaFormatada, alerta).catch(() => {});

    // redirectUrl baseado no tipo de vínculo
    let redirectUrl: string | null = null;
    if (func.lavadorId) {
      const lavador = await prisma.lavador.findUnique({
        where: { id: func.lavadorId },
        select: { linkTokenCurto: true },
      });
      if (lavador?.linkTokenCurto) redirectUrl = `/p/${lavador.linkTokenCurto}`;
    } else if (func.usuarioId) {
      redirectUrl = '/';
    }

    res.json({ ok: true, tipo, horaFormatada, gpsPrecisaoSuspeita, redirectUrl });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(429).json({ erro: 'Seu ponto já foi registrado agora há pouco.' });
    }
    console.error('[portal] confirmarPonto:', error);
    res.status(500).json({ erro: 'Erro interno' });
  }
};

export const getLavadorPublicData = async (req: Request, res: Response) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token obrigatório' });

  try {
    const payload = jwt.verify(token, JWT_SECRET) as any;
    const lavadorToken = await prisma.lavadorToken.findFirst({
      where: { token, ativo: true, lavadorId: payload.lavadorId },
      include: {
        lavador: {
          select: {
            id: true, nome: true, comissao: true,
            tipoRemuneracao: true, salario: true,
            empresa: { select: { nome: true } },
          },
        },
      },
    });

    if (!lavadorToken) return res.status(401).json({ error: 'Token inválido ou expirado' });
    if (lavadorToken.expiresAt && new Date() > lavadorToken.expiresAt)
      return res.status(401).json({ error: 'Token expirado' });

    res.json({ lavador: lavadorToken.lavador, tokenExpiresAt: lavadorToken.expiresAt });
  } catch {
    res.status(401).json({ error: 'Token inválido ou expirado' });
  }
};
