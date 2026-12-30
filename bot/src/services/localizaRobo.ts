/**
 * Robô da Conferência Localiza (28/12/2026).
 *
 * Entra no Portal de Fornecedores da Localiza num Chrome de verdade (o login tem reCAPTCHA
 * invisível, chamada HTTP pura não passa), lê:
 *   - "Envio de Notas Centralizadas": carros que a Localiza FECHOU e esperam nossa nota;
 *   - as notas enviadas (status e valor recebido) e as placas de cada nota;
 * e grava no banco (localizaPortalDados.ts). O backend cruza com as ordens e avisa os admins.
 *
 * Login: documento + senha do `.env` (nunca no banco nem no git). O código que o portal
 * manda por e-mail é lido pela automação de e-mail do backend e guardado em
 * `localiza_portal_codigos`; o robô espera ele chegar ali.
 *
 * Roda nos horários de LOCALIZA_PORTAL_HORARIOS (padrão 7h, 12h e 17h) e quando alguém aperta
 * "Conferir agora" na tela (pedirSyncEm). O perfil do Chrome fica em disco, então a sessão do
 * portal é reaproveitada enquanto o portal deixar.
 */
import path from 'path';
import fs from 'fs';
import prisma from '../db';
import { registrarEvento } from './ownerNotificationService';
import { salvarLeitura, itensGravadosPorNota, NotaPortal, SlPortal } from './localizaPortalDados';

const PORTAL = 'https://fornecedor.localiza.com/portal/#';
const API = 'https://api-hub.localiza.com/op-portalfornecedor-servicos/v1';
const CAMPOS_LOGIN = ['txt-login-new', 'txt-senha', 'txt-login-recovery', 'txt-email-recovery'];

interface Config {
  doc: string; senha: string; usuarioId: string; cnpj: string; fornecedor: string; perfil: string; horarios: number[];
}

function config(): Config | null {
  const doc = (process.env.LOCALIZA_PORTAL_DOC || '').replace(/\D/g, '');
  const senha = process.env.LOCALIZA_PORTAL_SENHA || '';
  const usuarioId = (process.env.LOCALIZA_PORTAL_USUARIO_ID || '').trim();
  const cnpj = (process.env.LOCALIZA_PORTAL_CNPJ || doc).replace(/\D/g, '');
  const fornecedor = (process.env.LOCALIZA_PORTAL_FORNECEDOR || '').trim();
  if (!doc || !senha || !usuarioId || !cnpj || !fornecedor) return null;
  const perfil = process.env.LOCALIZA_PORTAL_PERFIL
    || path.join(process.env.BAILEYS_AUTH_DIR ? path.dirname(process.env.BAILEYS_AUTH_DIR) : process.cwd(), 'localiza-portal');
  const horarios = (process.env.LOCALIZA_PORTAL_HORARIOS || '7,12,17').split(',').map(h => parseInt(h, 10)).filter(h => h >= 0 && h < 24);
  return { doc, senha, usuarioId, cnpj, fornecedor, perfil, horarios };
}

const espera = (ms: number) => new Promise(r => setTimeout(r, ms));
const isoBRT = (d: Date) => new Date(d.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
const horaBRT = (d: Date) => new Date(d.getTime() - 3 * 3600e3).getUTCHours();

let rodando = false;

async function esperarCodigo(usuarioId: string, desde: Date, ms: number): Promise<{ id: string; codigo: string } | null> {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    const c = await prisma.localizaPortalCodigo.findFirst({
      where: { usuarioId, usadoEm: null, recebidoEm: { gte: new Date(desde.getTime() - 30e3) } },
      orderBy: { recebidoEm: 'desc' },
    });
    if (c) return { id: c.id, codigo: c.codigo };
    await espera(5000);
  }
  return null;
}

/** Campos visíveis da tela que não são os do formulário de login (= o do código). */
async function camposCodigo(page: any): Promise<any[]> {
  const todos = await page.locator('input:visible').all();
  const out: any[] = [];
  for (const el of todos) {
    const id = (await el.getAttribute('id')) || '';
    const tipo = ((await el.getAttribute('type')) || 'text').toLowerCase();
    if (CAMPOS_LOGIN.includes(id) || ['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(tipo)) continue;
    out.push(el);
  }
  return out;
}

async function fazerLogin(page: any, cfg: Config): Promise<void> {
  await page.goto(`${PORTAL}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('#txt-login-new').waitFor({ state: 'visible', timeout: 30000 });
  await page.fill('#txt-login-new', cfg.doc);
  await page.fill('#txt-senha', cfg.senha);
  const pedidoEm = new Date();
  await page.locator('button[type="submit"]', { hasText: 'Acessar Portal Localiza' }).click();

  // Depois da senha o portal mostra o campo #mfa-code (abaixo da senha) e um aviso
  // "Confirmação de envio" por cima dele, com o botão "Fechar".
  let campo: any = null;
  for (let i = 0; i < 30 && !campo; i++) {
    await espera(1000);
    if (!page.url().includes('#/login')) return; // entrou sem pedir código
    const mfa = page.locator('#mfa-code');
    if (await mfa.isVisible().catch(() => false)) campo = mfa;
    else { const c = await camposCodigo(page); if (c.length) campo = c[0]; }
  }
  if (!campo) throw new Error('O portal não mostrou o campo do código depois da senha (senha errada ou reCAPTCHA bloqueou).');
  await fecharAvisos(page);

  const cod = await esperarCodigo(cfg.usuarioId, pedidoEm, 4 * 60e3);
  if (!cod) throw new Error('O código do e-mail não chegou em 4 minutos (automação de e-mail do código está ativa?).');
  await prisma.localizaPortalCodigo.update({ where: { id: cod.id }, data: { usadoEm: new Date() } });

  await fecharAvisos(page);
  await campo.click();
  await campo.fill('');
  await campo.pressSequentially(cod.codigo, { delay: 60 }); // tecla a tecla: o formulário (React) precisa dos eventos
  await espera(500);
  // O mesmo botão da senha confirma o código. Nunca "Solicitar código novamente": invalida o código.
  // Enter no campo envia o formulário; a faixa de cookies às vezes tampa o botão, então
  // a reserva é o clique direto no elemento (sem depender do que está por cima).
  if (page.url().includes('#/login')) await campo.press('Enter').catch(() => {});
  for (let i = 0; i < 4 && page.url().includes('#/login'); i++) await espera(1000);
  if (page.url().includes('#/login')) {
    await fecharAvisos(page);
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button[type="submit"]'))
        .find(x => /Acessar Portal Localiza/.test((x as HTMLElement).innerText)) as HTMLButtonElement | undefined;
      b?.click();
    });
  }
  for (let i = 0; i < 30; i++) {
    await espera(1000);
    if (!page.url().includes('#/login')) return;
  }
  await fotoErro(page, 'codigo');
  throw new Error('O portal não aceitou o código.');
}

/** Fecha o aviso "Confirmação de envio" e a faixa de cookies, que tampam o formulário. */
async function fecharAvisos(page: any): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const fechar = page.locator('[role="presentation"] button:visible', { hasText: /^\s*Fechar\s*$/ });
    if (!(await fechar.count())) break;
    await fechar.first().click().catch(() => {});
    await espera(400);
  }
  // Faixa de cookies (não é <button>): acha pelo texto
  const cookies = page.getByText('Rejeitar', { exact: true });
  if (await cookies.first().isVisible().catch(() => false)) await cookies.first().click({ timeout: 3000 }).catch(() => {});
}

/** Foto da tela quando o login falha, na pasta do perfil (para diagnóstico). */
async function fotoErro(page: any, nome: string): Promise<void> {
  try {
    const cfg = config();
    if (cfg) await page.screenshot({ path: path.join(cfg.perfil, `erro-${nome}.png`), fullPage: true });
  } catch { /* sem foto */ }
}

async function lerPortal(cfg: Config): Promise<{ sls: number; notas: number }> {
  // playwright-core usa o Chrome instalado no PC (channel 'chrome'), sem baixar navegador
  const { chromium } = await import('playwright-core');
  fs.mkdirSync(cfg.perfil, { recursive: true });
  const ctx = await chromium.launchPersistentContext(cfg.perfil, {
    channel: 'chrome', headless: false, viewport: { width: 1280, height: 800 }, args: ['--start-minimized'],
  });
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    let cab: Record<string, string> | null = null;
    page.on('request', (r: any) => {
      if (!r.url().startsWith(API)) return;
      const h = r.headers();
      if (h['authorization'] && h['authorization_app']) {
        cab = { authorization: h['authorization'], client_id: h['client_id'] || '', authorization_app: h['authorization_app'] };
      }
    });

    const abrirNotas = async () => {
      await page.goto(`${PORTAL}/financeiro/notas-centralizadas`, { waitUntil: 'domcontentloaded' });
      for (let i = 0; i < 20 && !cab; i++) {
        await espera(1000);
        if (page.url().includes('#/login')) return;
      }
    };
    await abrirNotas();
    if (!cab) {
      await fazerLogin(page, cfg);
      await abrirNotas();
    }
    if (!cab) throw new Error('Entrou no portal, mas não conseguiu ler a sessão.');

    const get = async (caminho: string): Promise<any> => page.evaluate(async ({ url, h }: { url: string; h: Record<string, string> }) => {
      const r = await fetch(url, { headers: h });
      if (r.status === 204) return [];
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }, { url: API + caminho, h: cab as Record<string, string> });

    const hoje = new Date();
    const ini = new Date(hoje.getTime() - 30 * 864e5);
    const aguardando: SlPortal[] = await get(`/solicitacoes/${cfg.fornecedor}/2`);
    const notas: NotaPortal[] = [];
    for (const status of [1, 2]) {
      const lote = await get(`/centralizacao/${cfg.cnpj}/fornecedor?status=${status}&termoPesquisa=&dataInicio=${isoBRT(ini)}&dataFim=${isoBRT(hoje)}`);
      if (Array.isArray(lote)) notas.push(...lote);
    }
    const gravados = await itensGravadosPorNota(cfg.usuarioId);
    const itens: Record<string, SlPortal[]> = {};
    for (const n of notas) {
      const id = String(n.idCentralizacaoRac);
      if ((gravados.get(id) || 0) >= (Number(n.placas) || 0) && n.placas) continue;
      const lista = await get(`/centralizacao/${n.tipoCentralizada ?? 2}/${id}/itens`);
      itens[id] = Array.isArray(lista) ? lista : [];
      await espera(400);
    }
    if (!Array.isArray(aguardando)) throw new Error('Resposta inesperada do portal na lista de solicitações.');
    return salvarLeitura(cfg.usuarioId, { aguardando, notas, itens });
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function rodarConferenciaLocaliza(motivo: string): Promise<void> {
  const cfg = config();
  if (!cfg || rodando) return;
  rodando = true;
  const inicio = new Date();
  try {
    await prisma.localizaConferencia.upsert({
      where: { usuarioId: cfg.usuarioId },
      create: { usuarioId: cfg.usuarioId, ultimaTentativa: inicio },
      update: { ultimaTentativa: inicio },
    });
    console.log(`[ConfLocaliza] Lendo o portal (${motivo})...`);
    const r = await lerPortal(cfg);
    console.log(`[ConfLocaliza] Portal lido: ${r.sls} SL(s), ${r.notas} nota(s) em ${Math.round((Date.now() - inicio.getTime()) / 1000)}s.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[ConfLocaliza] Falhou:', msg);
    await prisma.localizaConferencia.update({
      where: { usuarioId: cfg.usuarioId },
      data: { ultimoErro: msg.slice(0, 300), pedirSyncEm: null },
    }).catch(() => {});
    registrarEvento('LOCALIZA_ROBO', `Conferência Localiza não conseguiu ler o portal: ${msg.slice(0, 200)}`).catch(() => {});
  } finally {
    rodando = false;
  }
}

/** A cada minuto: horário marcado (uma vez por horário) ou pedido "Conferir agora". */
export function iniciarAgendaConferenciaLocaliza(): void {
  const cfg = config();
  if (!cfg) {
    console.log('[ConfLocaliza] Desativado (faltam LOCALIZA_PORTAL_* no .env).');
    return;
  }
  console.log(`[ConfLocaliza] Agenda ligada: ${cfg.horarios.map(h => h + 'h').join(', ')} + "Conferir agora".`);
  setInterval(async () => {
    if (rodando) return;
    try {
      const e = await prisma.localizaConferencia.findUnique({ where: { usuarioId: cfg.usuarioId } });
      const agora = new Date();
      const ultima = e?.ultimaTentativa?.getTime() ?? 0;
      if (e?.pedirSyncEm && e.pedirSyncEm.getTime() > ultima) return void rodarConferenciaLocaliza('pedido na tela');
      const h = horaBRT(agora);
      if (!cfg.horarios.includes(h)) return;
      const inicioHora = new Date(agora); inicioHora.setUTCMinutes(0, 0, 0);
      if (ultima < inicioHora.getTime()) return void rodarConferenciaLocaliza(`horário ${h}h`);
    } catch (err) {
      console.error('[ConfLocaliza] agenda:', err instanceof Error ? err.message : err);
    }
  }, 60e3);
}
