/**
 * Controle da TV direto na rede de casa — http://<PC>:8765/tv/<token>.
 *
 * Mesma página do link público (DESKTOPV2/tv.html), mas as ações vão direto
 * para o bot, sem Vercel → Railway → SSE. Bem mais rápido em casa.
 * Exige o mesmo token do link; "/" só redireciona quando acessado do próprio PC.
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { executar } from './fireTvRelay';
import { obterLink } from './fireTvService';

const PORTA = Number(process.env.FIRETV_LOCAL_PORTA || 8765);
const ACAO_RE = /^\/api\/tv\/([A-Za-z0-9_-]{20,64})\/([A-Za-z]{2,30})$/;
const PAGINA_RE = /^\/tv\/[A-Za-z0-9_-]{20,64}\/?$/;

function caminhoPagina(): string | null {
  const candidatos = [
    process.env.FIRETV_PAGINA,
    path.resolve(__dirname, '../../../DESKTOPV2/tv.html'),
    path.resolve(process.cwd(), '../DESKTOPV2/tv.html'),
  ].filter(Boolean) as string[];
  return candidatos.find(c => fs.existsSync(c)) ?? null;
}

function tokenAtual(): string {
  return obterLink().split('/tv/')[1];
}

function ehLoopback(req: http.IncomingMessage) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function json(res: http.ServerResponse, status: number, corpo: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(corpo));
}

function lerCorpo(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((ok) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 10_000) req.destroy(); });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { ok({}); } });
    req.on('error', () => ok({}));
  });
}

async function tratar(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && url === '/') {
    if (!ehLoopback(req)) { res.writeHead(404); res.end('Use o link do controle (peça "tv link" para a Lina).'); return; }
    res.writeHead(302, { Location: `/tv/${tokenAtual()}` });
    res.end();
    return;
  }

  if (req.method === 'GET' && PAGINA_RE.test(url)) {
    const arq = caminhoPagina();
    if (!arq) { res.writeHead(500); res.end('tv.html não encontrado'); return; }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    });
    res.end(fs.readFileSync(arq));
    return;
  }

  const m = req.method === 'POST' ? ACAO_RE.exec(url) : null;
  if (m) {
    const args = await lerCorpo(req);
    try {
      const dados = await executar({ id: 'local', token: m[1], acao: m[2], args });
      json(res, 200, dados ?? { ok: true });
    } catch (e: any) {
      if (e?.codigo === 'TOKEN') return json(res, 404, { erro: 'Link inválido.' });
      if (e?.message === 'NAO_CONECTADA') return json(res, 409, { erro: 'Nenhuma TV conectada.', codigo: 'NAO_CONECTADA' });
      if (e?.message === 'ação desconhecida') return json(res, 404, { erro: 'Link inválido.' });
      return json(res, 502, { erro: e?.message || 'erro' });
    }
    return;
  }

  res.writeHead(404);
  res.end();
}

let servidor: http.Server | null = null;

export function iniciarControleLocal() {
  if (servidor || process.env.FIRETV_LOCAL === '0') return;
  servidor = http.createServer((req, res) => {
    tratar(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* já respondido */ } });
  });
  servidor.on('error', (e: any) => {
    console.warn(`[TV-Local] porta ${PORTA} indisponível:`, e?.code || e?.message);
    servidor = null;
  });
  servidor.listen(PORTA, '0.0.0.0', () => console.log(`[TV-Local] ✅ controle em http://localhost:${PORTA}/`));
}
