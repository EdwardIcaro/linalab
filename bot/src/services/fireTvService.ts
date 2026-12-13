/**
 * Controle do Fire TV pelo WhatsApp — só para o dono (OWNER_ALERT_JID).
 *
 * Fala com a API local do Fire TV (HTTPS :8080, certificado autoassinado).
 * Essa API fica desligada até ser "lançada" via DIAL em http://IP:8009/apps/FireTVRemote.
 * Pareamento (PIN → token) é feito uma vez com o script D:\REA-APKs\firetv-remote\firetv.mjs.
 *
 * .env do bot:
 *   FIRETV_IP=192.168.x.x
 *   FIRETV_TOKEN=<token do pareamento>
 *   FIRETV_NUMEROS=5599...        (opcional, vírgula; padrão = OWNER_ALERT_JID)
 *
 * Comandos: mensagens que começam com "tv" (ex: "tv netflix", "tv pausa", "tv direita 3").
 */

import https from 'https';
import http from 'http';

const API_KEY = '0987654321';
const agent = new https.Agent({ rejectUnauthorized: false }); // só para a TV (cert autoassinado)

function config() {
  return { ip: process.env.FIRETV_IP?.trim(), token: process.env.FIRETV_TOKEN?.trim() };
}

// ── autorização ──────────────────────────────────────────────────────────────
// Normaliza telefone BR para DDD + 8 últimos dígitos (ignora 55 e o 9º dígito).
function chaveTelefone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let d = raw.split('@')[0].replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length < 10) return null;
  return d.slice(0, 2) + d.slice(-8);
}

export function podeControlarTv(from: string, telefoneCadastrado?: string): boolean {
  const lista = (process.env.FIRETV_NUMEROS || process.env.OWNER_ALERT_JID || '')
    .split(',').map(chaveTelefone).filter(Boolean) as string[];
  if (!lista.length) return false;
  return [chaveTelefone(from), chaveTelefone(telefoneCadastrado)].some(k => k && lista.includes(k));
}

export function ehComandoTv(message: string): boolean {
  return /^\s*tv\b/i.test(message);
}

// ── HTTP com a TV ────────────────────────────────────────────────────────────
interface Resp { status: number; body: string }

function req(path: string, method: 'GET' | 'POST' = 'POST'): Promise<Resp> {
  const { ip, token } = config();
  return new Promise((resolve, reject) => {
    const r = https.request(
      {
        host: ip, port: 8080, path, method, agent, timeout: 5000,
        headers: { 'X-Api-Key': API_KEY, 'X-Client-Token': token!, 'Content-Type': 'application/json', 'Content-Length': 0 },
      },
      res => {
        let txt = '';
        res.on('data', c => (txt += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: txt }));
      },
    );
    r.on('timeout', () => r.destroy(new Error('tempo esgotado')));
    r.on('error', reject);
    r.end();
  });
}

function acordar(): Promise<number | null> {
  const { ip } = config();
  return new Promise(resolve => {
    const r = http.request(
      { host: ip, port: 8009, path: '/apps/FireTVRemote', method: 'POST', headers: { 'Content-Length': 0 }, timeout: 10000 },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? null)); },
    );
    r.on('timeout', () => r.destroy());
    r.on('error', () => resolve(null));
    r.end();
  });
}

const espera = (ms: number) => new Promise(r => setTimeout(r, ms));

// Se a API estiver desligada (conexão recusada), acorda via DIAL e tenta de novo.
async function reqAcordando(path: string, method: 'GET' | 'POST' = 'POST'): Promise<Resp> {
  try {
    return await req(path, method);
  } catch (e: any) {
    if (!/ECONNREFUSED|ECONNRESET|tempo esgotado/.test(e?.message ?? '')) throw e;
    await acordar();
    for (let i = 0; i < 10; i++) {
      await espera(700);
      try { return await req(path, method); } catch { /* ainda subindo */ }
    }
    return req(path, method);
  }
}

const tecla = (nome: string) => reqAcordando(`/v1/FireTV?action=${encodeURIComponent(nome)}`);
const midia = (nome: string) => reqAcordando(`/v1/media?action=${encodeURIComponent(nome)}`);

interface AppTv { id: string; nome: string }
let cacheApps: { em: number; lista: AppTv[] } = { em: 0, lista: [] };

async function listarApps(): Promise<AppTv[]> {
  if (Date.now() - cacheApps.em < 10 * 60 * 1000 && cacheApps.lista.length) return cacheApps.lista;
  const r = await reqAcordando('/v1/FireTV/apps', 'GET');
  const lista = (JSON.parse(r.body) as any[])
    .filter(a => a.isInstalled !== false)
    .map(a => ({ id: String(a.appId), nome: String(a.name) }));
  cacheApps = { em: Date.now(), lista };
  return lista;
}

// ── interpretação do comando ─────────────────────────────────────────────────
const sem = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// palavra → tecla da API
const TECLAS: Array<[RegExp, string, string]> = [
  [/^(cima|sobe|subir|up)$/,                 'dpad_up',     '⬆️'],
  [/^(baixo|desce|descer|down)$/,            'dpad_down',   '⬇️'],
  [/^(esquerda|esq|left)$/,                  'dpad_left',   '⬅️'],
  [/^(direita|dir|right)$/,                  'dpad_right',  '➡️'],
  [/^(ok|enter|seleciona|selecionar|confirma)$/, 'select',  '🆗'],
  [/^(volta|voltar|back|retorna)$/,          'back',        '↩️ Voltar'],
  [/^(home|inicio|tela inicial)$/,           'home',        '🏠 Início'],
  [/^(menu|opcoes)$/,                        'menu',        '☰ Menu'],
  [/^(desliga|desligar|dormir|dorme|sleep)$/,'sleep',       '😴 Desligando'],
  [/^(liga|ligar|acorda|acordar)$/,          'wakeup',      '⏻ Ligando'],
  [/^(volume\s*\+|aumenta|aumentar|mais alto|vol\s*\+)$/, 'volume_up',   '🔊 Volume +'],
  [/^(volume\s*-|abaixa|abaixar|mais baixo|vol\s*-)$/,    'volume_down', '🔉 Volume −'],
  [/^(mudo|muta|mute|silencio)$/,            'mute',        '🔇 Mudo'],
  [/^(retrocede|retroceder|rebobina|rewind)$/, 'rewind',    '⏪'],
];
const MIDIA: Array<[RegExp, string, string]> = [
  [/^(play|continua|continuar|despausa|toca|tocar)$/, 'play',  '▶️ Play'],
  [/^(pausa|pause|pausar|para|parar)$/,               'pause', '⏸️ Pausa'],
];

function ajuda(apps: AppTv[]): string {
  const nomesApps = apps.slice(0, 12).map(a => a.nome.split(/[\s:–-]+/)[0]).join(', ');
  const linhas = ['📺 *Controle da TV*', '', '*Apps:* tv netflix · tv youtube · tv disney…'];
  if (nomesApps) linhas.push(`_Instalados: ${nomesApps}_`);
  linhas.push(
    '',
    '*Mídia:* tv pausa · tv play',
    '*Navegar:* tv cima/baixo/esquerda/direita (pode pôr número: _tv direita 3_) · tv ok · tv volta · tv home · tv menu',
    '*Outros:* tv volume + · tv volume - · tv mudo · tv desliga · tv liga',
  );
  return linhas.join('\n');
}

function falhou(r: Resp): boolean {
  return r.status !== 200;
}

export async function handleComandoTv(message: string): Promise<string> {
  const { ip, token } = config();
  if (!ip || !token) {
    return '📺 TV não configurada. Coloque FIRETV_IP e FIRETV_TOKEN no .env do bot e reinicie.';
  }

  const resto = sem(message.replace(/^\s*tv\b/i, ''));

  try {
    if (!resto || resto === 'ajuda' || resto === 'menu de comandos' || resto === 'comandos') {
      let apps: AppTv[] = [];
      try { apps = await listarApps(); } catch { /* ajuda sem lista */ }
      return ajuda(apps);
    }

    if (resto === 'apps' || resto === 'aplicativos') {
      const apps = await listarApps();
      return '📺 *Apps na TV:*\n' + apps.map(a => `• ${a.nome}`).join('\n') + '\n\n_Mande "tv <nome>" pra abrir._';
    }

    // navegação com repetição opcional: "tv direita 3"
    const rep = resto.match(/^(.+?)\s+(\d{1,2})x?$/);
    const palavra = rep ? rep[1] : resto;
    const vezes = rep ? Math.min(parseInt(rep[2], 10), 15) : 1;

    for (const [re, acao, rotulo] of MIDIA) {
      if (re.test(palavra)) {
        const r = await midia(acao);
        return falhou(r) ? `⚠️ A TV respondeu ${r.status} ao ${acao}.` : rotulo;
      }
    }
    for (const [re, acao, rotulo] of TECLAS) {
      if (re.test(palavra)) {
        let r: Resp | null = null;
        for (let i = 0; i < vezes; i++) {
          r = await tecla(acao);
          if (falhou(r)) return `⚠️ A TV respondeu ${r.status} na tecla ${acao}.`;
          if (vezes > 1) await espera(250);
        }
        return vezes > 1 ? `${rotulo} ×${vezes}` : rotulo;
      }
    }

    // abrir app: "tv netflix", "tv abre youtube", "tv abrir disney plus"
    const alvo = sem(palavra.replace(/^(abre|abrir|abra|coloca|poe|bota)\s+(o\s+|a\s+)?/, ''))
      .replace(/\s*\+\s*/g, ' plus').replace(/\s+/g, ' ');
    if (alvo.length >= 2) {
      const apps = await listarApps();
      const norm = (s: string) => sem(s).replace(/\+/g, ' plus').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
      const achado =
        apps.find(a => norm(a.nome) === alvo) ||
        apps.find(a => norm(a.nome).startsWith(alvo)) ||
        apps.find(a => norm(a.nome).split(' ').includes(alvo)) ||
        apps.find(a => norm(a.nome).includes(alvo)) ||
        apps.find(a => a.id.toLowerCase().includes(alvo.replace(/\s/g, '')));
      if (achado) {
        const r = await reqAcordando(`/v1/FireTV/app/${encodeURIComponent(achado.id)}`);
        return falhou(r) ? `⚠️ A TV respondeu ${r.status} ao abrir ${achado.nome}.` : `📺 Abrindo *${achado.nome}*`;
      }
      return `🤔 Não achei "${palavra}" na TV. Mande *tv apps* pra ver a lista ou *tv* pra ajuda.`;
    }

    return ajuda(await listarApps().catch(() => []));
  } catch (e: any) {
    console.error('[FireTV] erro:', e?.message);
    return '📺 Não consegui falar com a TV. Ela está ligada e na mesma rede do PC do bot?';
  }
}
