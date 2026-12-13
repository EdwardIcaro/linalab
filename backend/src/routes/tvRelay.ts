import { Router, Request, Response } from 'express';
import crypto from 'crypto';

/**
 * Link do controle da TV (/tv/<token>) — repasse em tempo real entre a página pública e o bot.
 *
 *   página → POST /api/tv/:token/:acao ──▶ [SSE aberto pelo bot] ──▶ bot (rede de casa) ──▶ Fire TV
 *   bot    → POST /api/tv-relay/resposta  (resultado volta pra quem pediu)
 *
 * O bot é quem abre a conexão (GET /api/tv-relay/stream), então nada depende do ngrok.
 * O backend não guarda nem valida o token do link: só repassa; quem valida é o bot.
 * Estado só em memória — uma instância do backend.
 */

const ACOES = new Set(['status', 'tecla', 'midia', 'apps', 'abrir', 'descobrir', 'pedirPin', 'confirmarPin', 'desconectar', 'tocando', 'youtube', 'texto',
  'saude', 'automacoes', 'salvarAutomacao', 'removerAutomacao', 'alternarAutomacao']);
const TIMEOUT_MS: Record<string, number> = { descobrir: 12_000, pedirPin: 20_000, confirmarPin: 12_000 };
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

let canalBot: Response | null = null;
const pendentes = new Map<string, { resolver: (r: any) => void; timer: NodeJS.Timeout }>();

function ehBot(req: Request): boolean {
  const segredo = process.env.BOT_SECRET;
  const enviado = req.get('X-Bot-Secret') || '';
  if (!segredo || enviado.length !== segredo.length) return false;
  return crypto.timingSafeEqual(Buffer.from(enviado), Buffer.from(segredo));
}

// ── limite simples por IP (abuso / chute de token) ──────────────────────────
const janela = new Map<string, { inicio: number; total: number; falhas: number }>();
function ipDe(req: Request): string {
  return (req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim();
}
function limitado(ip: string): boolean {
  const agora = Date.now();
  let j = janela.get(ip);
  if (!j || agora - j.inicio > 60_000) { j = { inicio: agora, total: 0, falhas: j && agora - j.inicio < 600_000 ? j.falhas : 0 }; janela.set(ip, j); }
  j.total++;
  return j.total > 600 || j.falhas >= 20;
}
function registrarFalhaToken(ip: string) {
  const j = janela.get(ip);
  if (j) j.falhas++;
}
setInterval(() => {
  const agora = Date.now();
  for (const [ip, j] of janela) if (agora - j.inicio > 600_000) janela.delete(ip);
}, 300_000).unref();

// ── canal do bot ─────────────────────────────────────────────────────────────
export const tvRelayRoutes: Router = Router();

tvRelayRoutes.get('/stream', (req: Request, res: Response) => {
  if (!ehBot(req)) { res.status(401).json({ error: 'não autorizado' }); return; }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': conectado\n\n');

  if (canalBot && canalBot !== res) { try { canalBot.end(); } catch { /* já fechado */ } }
  canalBot = res;
  console.log('[TV-Relay] bot conectado');

  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* fechado */ } }, 15_000);
  req.on('close', () => {
    clearInterval(ping);
    if (canalBot === res) { canalBot = null; console.log('[TV-Relay] bot desconectado'); }
  });
});

tvRelayRoutes.post('/resposta', (req: Request, res: Response) => {
  if (!ehBot(req)) { res.status(401).json({ error: 'não autorizado' }); return; }
  const { id, ...resto } = req.body ?? {};
  const p = pendentes.get(String(id));
  if (p) {
    clearTimeout(p.timer);
    pendentes.delete(String(id));
    p.resolver(resto);
  }
  res.json({ ok: true });
});

// ── rota pública da página ───────────────────────────────────────────────────
export const tvPublicoRoutes: Router = Router();

tvPublicoRoutes.post('/:token/:acao', async (req: Request, res: Response) => {
  const token = req.params.token as string;
  const acao = req.params.acao as string;
  const ip = ipDe(req);

  if (limitado(ip)) { res.status(429).json({ erro: 'Muitas tentativas. Espere um pouco.' }); return; }
  if (!TOKEN_RE.test(token) || !ACOES.has(acao)) { res.status(404).json({ erro: 'Link inválido.' }); return; }
  if (!canalBot) { res.status(503).json({ erro: 'A Lina está offline agora (PC de casa desligado ou sem internet).', codigo: 'BOT_OFFLINE' }); return; }

  const id = crypto.randomUUID();
  const resposta = new Promise<any>(resolver => {
    const timer = setTimeout(() => {
      pendentes.delete(id);
      resolver({ ok: false, erro: 'A TV demorou demais para responder.', codigo: 'TIMEOUT' });
    }, TIMEOUT_MS[acao] ?? 10_000);
    pendentes.set(id, { resolver, timer });
  });

  const args = req.body && typeof req.body === 'object' ? req.body : {};
  canalBot.write(`data: ${JSON.stringify({ id, token, acao, args })}\n\n`);

  const r = await resposta;
  if (r.ok) { res.json(r.dados ?? { ok: true }); return; }
  if (r.codigo === 'TOKEN') { registrarFalhaToken(ip); res.status(404).json({ erro: 'Link inválido.' }); return; }
  const status = r.codigo === 'TIMEOUT' ? 504 : r.codigo === 'NAO_CONECTADA' ? 409 : 502;
  res.status(status).json({ erro: r.erro, codigo: r.codigo });
});
