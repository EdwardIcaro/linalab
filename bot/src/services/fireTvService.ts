/**
 * Controle do Fire TV — usado pelo WhatsApp ("tv netflix") e pelo link do controle (/tv/<token>).
 *
 * Fala com a API local do Fire TV (HTTPS :8080, certificado autoassinado).
 * Essa API fica desligada até ser "lançada" via DIAL em http://IP:8009/apps/FireTVRemote.
 * Descoberta: SSDP (DIAL) na rede do PC do bot, filtrando fabricante Amazon.
 *
 * Estado (TV pareada + token do link) fica em FIRETV_STORE
 * (padrão: <BAILEYS_AUTH_DIR>/firetv.json). Na 1ª vez importa FIRETV_IP/FIRETV_TOKEN do .env.
 *
 * Só o dono usa pelo WhatsApp: OWNER_ALERT_JID (ou FIRETV_NUMEROS, separados por vírgula).
 */

import https from 'https';
import http from 'http';
import dgram from 'dgram';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';

const API_KEY = '0987654321';
const agent = new https.Agent({ rejectUnauthorized: false }); // só para a TV (cert autoassinado)

// ── estado persistido ────────────────────────────────────────────────────────
interface EstadoTv {
  ip?: string;
  token?: string;
  nome?: string;
  modelo?: string;
  linkToken?: string;
}

const STORE = process.env.FIRETV_STORE
  || path.join(process.env.BAILEYS_AUTH_DIR || process.cwd(), 'firetv.json');

let estado: EstadoTv | null = null;

function carregar(): EstadoTv {
  if (estado) return estado;
  try {
    estado = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  } catch {
    estado = {};
    if (process.env.FIRETV_IP && process.env.FIRETV_TOKEN) {
      estado.ip = process.env.FIRETV_IP.trim();
      estado.token = process.env.FIRETV_TOKEN.trim();
    }
    salvar();
  }
  return estado!;
}

function salvar() {
  try {
    fs.mkdirSync(path.dirname(STORE), { recursive: true });
    fs.writeFileSync(STORE, JSON.stringify(estado, null, 2));
  } catch (e: any) {
    console.error('[FireTV] não consegui salvar o estado:', e?.message);
  }
}

// ── link do controle ─────────────────────────────────────────────────────────
function portalUrl(): string {
  return (process.env.PORTAL_URL || 'https://linaforge.vercel.app').replace(/\/$/, '');
}

export function linkTokenValido(token: string): boolean {
  const atual = carregar().linkToken;
  if (!atual || typeof token !== 'string' || token.length !== atual.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(atual));
}

export function obterLink(novo = false): string {
  const e = carregar();
  if (novo || !e.linkToken) {
    e.linkToken = crypto.randomBytes(18).toString('base64url'); // 24 caracteres
    salvar();
  }
  return `${portalUrl()}/tv/${e.linkToken}`;
}

// ── autorização pelo WhatsApp ────────────────────────────────────────────────
// Normaliza telefone BR para DDD + 8 últimos dígitos (ignora 55 e o 9º dígito).
function chaveTelefone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let d = raw.split('@')[0].replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length < 10 || d.length > 11) return null; // @lid (15 dígitos) não é telefone
  return d.slice(0, 2) + d.slice(-8);
}

// FIRETV_NUMEROS aceita telefones e também o @lid do WhatsApp (só dígitos): quando o
// Baileys não consegue traduzir o @lid pro telefone, é só o @lid que chega aqui.
export function podeControlarTv(from: string, telefoneCadastrado?: string): boolean {
  const brutos = `${process.env.FIRETV_NUMEROS || ''},${process.env.OWNER_ALERT_JID || ''}`
    .split(',').map(s => s.split('@')[0].replace(/\D/g, '')).filter(Boolean);
  if (!brutos.length) return false;
  const remetente = [from, telefoneCadastrado].map(s => (s || '').split('@')[0].replace(/\D/g, '')).filter(Boolean);
  if (remetente.some(d => brutos.includes(d))) return true; // @lid ou número exato
  const lista = brutos.map(chaveTelefone).filter(Boolean) as string[];
  return [chaveTelefone(from), chaveTelefone(telefoneCadastrado)].some(k => k && lista.includes(k));
}

export function ehComandoTv(message: string): boolean {
  return /^\s*tv\b/i.test(message) || /\blink\s+d[oa]\s+(controle|tv)\b/i.test(message);
}

// ── HTTP com a TV ────────────────────────────────────────────────────────────
interface Resp { status: number; body: string }

function req(ip: string, pathUrl: string, opts: { method?: 'GET' | 'POST'; body?: unknown; token?: string; timeout?: number } = {}): Promise<Resp> {
  const data = opts.body === undefined ? '' : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      'X-Api-Key': API_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
    };
    if (opts.token) headers['X-Client-Token'] = opts.token;
    const r = https.request(
      { host: ip, port: 8080, path: pathUrl, method: opts.method ?? 'POST', agent, timeout: opts.timeout ?? 5000, headers },
      res => {
        let txt = '';
        res.on('data', c => (txt += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: txt }));
      },
    );
    r.on('timeout', () => r.destroy(new Error('tempo esgotado')));
    r.on('error', reject);
    r.end(data);
  });
}

function acordar(ip: string): Promise<number | null> {
  return new Promise(resolve => {
    const r = http.request(
      { host: ip, port: 8009, path: '/apps/FireTVRemote', method: 'POST', headers: { 'Content-Length': 0 }, timeout: 8000 },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? null)); },
    );
    r.on('timeout', () => r.destroy());
    r.on('error', () => resolve(null));
    r.end();
  });
}

const espera = (ms: number) => new Promise(r => setTimeout(r, ms));

// Se a API estiver desligada (conexão recusada), acorda via DIAL e tenta de novo.
async function reqAcordando(ip: string, pathUrl: string, opts: Parameters<typeof req>[2] = {}): Promise<Resp> {
  try {
    return await req(ip, pathUrl, opts);
  } catch (e: any) {
    if (!/ECONNREFUSED|ECONNRESET|tempo esgotado/.test(e?.message ?? '')) throw e;
    await acordar(ip);
    for (let i = 0; i < 10; i++) {
      await espera(700);
      try { return await req(ip, pathUrl, opts); } catch { /* ainda subindo */ }
    }
    return req(ip, pathUrl, opts);
  }
}

class TvNaoConectada extends Error { constructor() { super('NAO_CONECTADA'); } }

function pareada(): { ip: string; token: string } {
  const e = carregar();
  if (!e.ip || !e.token) throw new TvNaoConectada();
  return { ip: e.ip, token: e.token };
}

export const TECLAS_PERMITIDAS = new Set(['dpad_up', 'dpad_down', 'dpad_left', 'dpad_right', 'select', 'home', 'back',
  'menu', 'volume_up', 'volume_down', 'mute', 'power', 'sleep', 'wakeup', 'rewind', 'voz_inicio', 'voz_fim']);
export const MIDIA_PERMITIDA = new Set(['play', 'pause']);

// A API HTTP responde "OK" para volume/energia mas não faz nada (isVolumeControlsSupported:false),
// e não tem busca. Essas teclas vão pelo ADB de rede da TV (porta 5555) — é o que o app original
// faz no "modo ADB". Requer autorizar o PC uma vez na TV ("Permitir depuração").
// Obs.: o Fire OS não repassa volume pelo HDMI-CEC (no controle físico o volume é infravermelho),
// e KEYCODE_POWER/SEARCH são ignorados quando injetados. "power" alterna dormir/acordar.
const TECLAS_ADB: Record<string, number> = {
  volume_up: 24, volume_down: 25, mute: 164, sleep: 223, wakeup: 224,
};
const POWER_ALTERNA = 'if dumpsys power | grep -q "Display Power: state=ON"; then input keyevent 223; else input keyevent 224; fi';

function adb(args: string[]): Promise<string> {
  const exe = process.env.FIRETV_ADB || 'adb';
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      const saida = `${stdout}${stderr}`;
      if (err) reject(new Error(saida.trim() || err.message)); else resolve(saida);
    });
  });
}

async function teclaAdb(ip: string, codigo: number | 'power'): Promise<Resp> {
  const alvo = `${ip}:5555`;
  const enviar = () => adb(['-s', alvo, 'shell', codigo === 'power' ? POWER_ALTERNA : `input keyevent ${codigo}`]);
  try {
    await enviar();
  } catch {
    const r = await adb(['connect', alvo]).catch((e: Error) => e.message);
    if (/unauthorized|failed to authenticate/i.test(r)) {
      throw new Error('Autorize este PC na TV: aparece "Permitir depuração?" — marque "Sempre permitir" e OK.');
    }
    await enviar();
  }
  return { status: 200, body: '{"description":"OK"}' };
}

export async function enviarTecla(nome: string): Promise<Resp> {
  if (!TECLAS_PERMITIDAS.has(nome)) throw new Error('tecla inválida');
  const { ip, token } = pareada();
  if (nome === 'power') return teclaAdb(ip, 'power');
  if (nome in TECLAS_ADB) return teclaAdb(ip, TECLAS_ADB[nome]);
  // Microfone da Alexa: abre/fecha a escuta na TV (igual ao botão do app original)
  if (nome === 'voz_inicio' || nome === 'voz_fim') {
    return reqAcordando(ip, `/v1/FireTV/voiceCommand?action=${nome === 'voz_inicio' ? 'start' : 'stop'}`, { token });
  }
  return reqAcordando(ip, `/v1/FireTV?action=${encodeURIComponent(nome)}`, { token });
}

export async function enviarMidia(nome: string): Promise<Resp> {
  if (!MIDIA_PERMITIDA.has(nome)) throw new Error('ação de mídia inválida');
  const { ip, token } = pareada();
  return reqAcordando(ip, `/v1/media?action=${encodeURIComponent(nome)}`, { token });
}

export interface AppTv { id: string; nome: string; icone?: string }
let cacheApps: { em: number; ip: string; lista: AppTv[] } = { em: 0, ip: '', lista: [] };

export async function listarApps(): Promise<AppTv[]> {
  const { ip, token } = pareada();
  if (cacheApps.ip === ip && Date.now() - cacheApps.em < 10 * 60 * 1000 && cacheApps.lista.length) return cacheApps.lista;
  const r = await reqAcordando(ip, '/v1/FireTV/apps', { token, method: 'GET' });
  if (r.status === 401 || r.status === 403) throw new Error('TOKEN_RECUSADO');
  const lista = (JSON.parse(r.body) as any[])
    .filter(a => a.isInstalled !== false)
    .map(a => ({ id: String(a.appId), nome: String(a.name), icone: a.iconArtSmallUri ? String(a.iconArtSmallUri) : undefined }));
  cacheApps = { em: Date.now(), ip, lista };
  return lista;
}

export async function abrirApp(appId: string): Promise<Resp> {
  const { ip, token } = pareada();
  if (!(await listarApps()).some(a => a.id === appId)) throw new Error('app não instalado');
  return reqAcordando(ip, `/v1/FireTV/app/${encodeURIComponent(appId)}`, { token });
}

// ── status / descoberta / pareamento ─────────────────────────────────────────
export interface StatusTv {
  conectada: boolean;
  online?: boolean;
  tv?: { ip: string; nome?: string; modelo?: string };
}

export async function statusTv(): Promise<StatusTv> {
  const e = carregar();
  if (!e.ip || !e.token) return { conectada: false };
  let online = false;
  try {
    const r = await reqAcordando(e.ip, '/v1/FireTV', { token: e.token, method: 'GET', timeout: 3000 });
    online = r.status === 200;
  } catch { /* fora do ar */ }
  return { conectada: true, online, tv: { ip: e.ip, nome: e.nome, modelo: e.modelo } };
}

export interface TvEncontrada { ip: string; nome: string; modelo?: string }
const ultimasEncontradas = new Map<string, TvEncontrada>();

export function descobrirTvs(ms = 3500): Promise<TvEncontrada[]> {
  return new Promise(resolve => {
    const achadas = new Map<string, TvEncontrada>();
    const consultas: Promise<void>[] = [];
    const msg = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\n' +
      'ST: urn:dial-multiscreen-org:service:dial:1\r\n\r\n',
    );
    const vistos = new Set<string>();
    const aoReceber = (m: Buffer, rinfo: dgram.RemoteInfo) => {
      const loc = (m.toString().match(/LOCATION:\s*(\S+)/i) || [])[1];
      if (!loc || vistos.has(loc)) return;
      vistos.add(loc);
      consultas.push(new Promise<void>(fim => {
        http.get(loc, { timeout: 2500 }, res => {
          let t = '';
          res.on('data', c => (t += c));
          res.on('end', () => {
            const tag = (n: string) => (t.match(new RegExp(`<${n}>([^<]*)`)) || [])[1];
            if (/amazon/i.test(tag('manufacturer') || '')) {
              achadas.set(rinfo.address, { ip: rinfo.address, nome: tag('friendlyName') || 'Fire TV', modelo: tag('modelName') });
            }
            fim();
          });
        }).on('error', () => fim()).on('timeout', function (this: any) { this.destroy(); fim(); });
      }));
    };
    // Um socket por placa de rede: sem isso o Windows manda o multicast pela placa
    // "padrão" (Hamachi/WSL no PC da Lina) e a TV nunca recebe a busca.
    const ips = Object.values(os.networkInterfaces()).flat()
      .filter((a): a is os.NetworkInterfaceInfo => !!a && a.family === 'IPv4' && !a.internal)
      .map(a => a.address);
    const socks = (ips.length ? ips : [undefined]).map(ip => {
      const sock = dgram.createSocket('udp4');
      sock.on('message', aoReceber);
      sock.on('error', () => { /* placa sem multicast */ });
      sock.bind(0, ip, () => {
        try { if (ip) sock.setMulticastInterface(ip); } catch { /* ignora */ }
        const enviar = () => { try { sock.send(msg, 1900, '239.255.255.250'); } catch { /* fechado */ } };
        enviar();
        setTimeout(enviar, 600);
      });
      return sock;
    });
    setTimeout(async () => {
      for (const sock of socks) { try { sock.close(); } catch { /* já fechado */ } }
      await Promise.all(consultas);
      ultimasEncontradas.clear();
      for (const tv of achadas.values()) ultimasEncontradas.set(tv.ip, tv);
      resolve([...achadas.values()]);
    }, ms);
  });
}

// Só deixa parear com IPs que a própria descoberta encontrou (não vira proxy pra qualquer host da rede).
function tvDescoberta(ip: string): TvEncontrada {
  const tv = ultimasEncontradas.get(ip);
  if (!tv) throw new Error('Procure as TVs de novo antes de conectar.');
  return tv;
}

export async function pedirPin(ip: string): Promise<void> {
  tvDescoberta(ip);
  const r = await reqAcordando(ip, '/v1/FireTV/pin/display', { body: { friendlyName: 'Lina' }, timeout: 6000 });
  if (r.status !== 200) throw new Error(`A TV recusou o pedido de PIN (HTTP ${r.status}).`);
}

export async function confirmarPin(ip: string, pin: string): Promise<StatusTv> {
  const tv = tvDescoberta(ip);
  if (!/^\d{4,8}$/.test(pin)) throw new Error('PIN inválido.');
  const r = await req(ip, '/v1/FireTV/pin/verify', { body: { pin } });
  let token: string | undefined;
  try { token = JSON.parse(r.body).description; } catch { /* corpo inesperado */ }
  if (r.status !== 200 || !token || token === 'OK') throw new Error('PIN não confere. Peça um novo PIN.');
  const e = carregar();
  e.ip = tv.ip; e.token = token; e.nome = tv.nome; e.modelo = tv.modelo;
  salvar();
  cacheApps = { em: 0, ip: '', lista: [] };
  return statusTv();
}

export function desconectarTv(): void {
  const e = carregar();
  delete e.ip; delete e.token; delete e.nome; delete e.modelo;
  salvar();
  cacheApps = { em: 0, ip: '', lista: [] };
}

// ── comandos do WhatsApp ─────────────────────────────────────────────────────
const sem = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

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
    '*Controle no celular:* tv link · tv novo link _(o antigo para de funcionar)_',
  );
  return linhas.join('\n');
}

const falhou = (r: Resp) => r.status !== 200;

export async function handleComandoTv(message: string): Promise<string> {
  // "me manda o link do controle" também cai aqui
  if (!/^\s*tv\b/i.test(message)) return linkResposta(false);

  const resto = sem(message.replace(/^\s*tv\b/i, ''));

  if (resto === 'link' || resto === 'controle' || resto === 'link do controle') return linkResposta(false);
  if (resto === 'novo link' || resto === 'trocar link' || resto === 'link novo') return linkResposta(true);

  try {
    if (!resto || resto === 'ajuda' || resto === 'comandos') {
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
        const r = await enviarMidia(acao);
        return falhou(r) ? `⚠️ A TV respondeu ${r.status} ao ${acao}.` : rotulo;
      }
    }
    for (const [re, acao, rotulo] of TECLAS) {
      if (re.test(palavra)) {
        for (let i = 0; i < vezes; i++) {
          const r = await enviarTecla(acao);
          if (falhou(r)) return `⚠️ A TV respondeu ${r.status} na tecla ${acao}.`;
          if (vezes > 1) await espera(250);
        }
        return vezes > 1 ? `${rotulo} ×${vezes}` : rotulo;
      }
    }

    // abrir app: "tv netflix", "tv abre youtube", "tv disney+"
    const alvo = sem(palavra.replace(/^(abre|abrir|abra|coloca|poe|bota)\s+(o\s+|a\s+)?/, ''))
      .replace(/\s*\+\s*/g, ' plus').replace(/\s+/g, ' ').trim();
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
        const r = await abrirApp(achado.id);
        return falhou(r) ? `⚠️ A TV respondeu ${r.status} ao abrir ${achado.nome}.` : `📺 Abrindo *${achado.nome}*`;
      }
      return `🤔 Não achei "${palavra}" na TV. Mande *tv apps* pra ver a lista ou *tv* pra ajuda.`;
    }

    return ajuda(await listarApps().catch(() => []));
  } catch (e: any) {
    if (e instanceof TvNaoConectada) {
      return `📺 Nenhuma TV conectada. Abra o controle e conecte em ⚙️:\n${obterLink(false)}`;
    }
    if (e?.message === 'TOKEN_RECUSADO') {
      return `📺 A TV não aceita mais o pareamento. Conecte de novo pelo controle (⚙️):\n${obterLink(false)}`;
    }
    console.error('[FireTV] erro:', e?.message);
    return '📺 Não consegui falar com a TV. Ela está ligada e na mesma rede do PC do bot?';
  }
}

function linkResposta(novo: boolean): string {
  const url = obterLink(novo);
  return novo
    ? `🔄 *Novo link do controle* (o anterior parou de funcionar):\n${url}\n\n_Quem tiver esse link controla a TV — mande só pra quem você quiser._`
    : `📺 *Controle da TV:*\n${url}\n\n_Quem tiver esse link controla a TV — mande só pra quem você quiser. Pra invalidar: "tv novo link"._`;
}
