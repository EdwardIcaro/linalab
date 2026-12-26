/**
 * Serviço Baileys — socket único global (Bot Lina, Phase 1)
 * Um único número WhatsApp atende admins e lavadores de todas as empresas.
 */

import type { WASocket } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { AUTH_BASE } from '../utils/authBase';
import { jidParaEnvio, telefoneDoLid, lembrarLid } from '../utils/waJid';
import prisma from '../db';
import { registrarEnvio, ouvirRecibos, type MetaEnvio } from './mensagemLog';
import { handleIncomingMessage, handleIncomingImage, handleIncomingAudio, handleDpPontoKeyword, handleDpLocation, handleDpEspelho } from './whatsappCommandHandler';
import { notificarReconexao } from './ownerNotificationService';
import { validateAndClaimByCode } from './pairingCodeStore';
import { validateAndClaimBotCode } from './botUserCodeStore';
import { tirarImagemPendente } from './fireTvService';

// ==========================================
// CONSTANTES
// ==========================================
const GLOBAL_INSTANCE_NAME = 'lina-global';
const GLOBAL_AUTH_DIR      = join(AUTH_BASE, 'baileys-global');

const BASE_DELAY    = 3000;
const MAX_DELAY     = 60000;
const MAX_RECONNECT = 100;

// ==========================================
// STATE GLOBAL
// ==========================================
let globalSocket:         WASocket | null = null;
let globalQrCode:         string   | null = null;
let globalStatus:         string          = 'disconnected';
let globalStore:          any             = null;
let reconnectCount:       number          = 0;
let reconnectDelay:       number          = BASE_DELAY;
let freshCreds:           boolean         = false;
let isInitializing:       boolean         = false;
let failedCredsAttempts:  number          = 0;
let qrGeneratedAt:        number | null   = null;
let lastProgressAt:       number          = Date.now();

const lidToPhone = new Map<string, string>();

// downloadMediaMessage do Baileys — preenchido após o dynamic import em initBaileys
let _downloadMediaMessage: ((msg: any, type: string, opts: any, meta?: any) => Promise<any>) | null = null;

function nextDelay(): number {
  const d = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 1.5, MAX_DELAY);
  return d;
}
function resetDelay() { reconnectDelay = BASE_DELAY; }

/** Marca que algo avançou (tentativa iniciada, QR gerado, conexão aberta/fechada). */
function markProgress() { lastProgressAt = Date.now(); }

// ==========================================
// AUTH STATE — DB ↔ /tmp
// ==========================================

// Mensagens enviadas recentemente, pra atender pedidos de reenvio (getMessage)
const enviadasRecentes = new Map<string, { msg: any; em: number }>();
const ENVIADAS_MAX = 1000;
const ENVIADAS_TTL = 6 * 60 * 60_000;

function guardarEnviada(id: string, msg: any): void {
  enviadasRecentes.set(id, { msg, em: Date.now() });
  if (enviadasRecentes.size > ENVIADAS_MAX) {
    const limite = Date.now() - ENVIADAS_TTL;
    for (const [k, v] of enviadasRecentes) {
      if (enviadasRecentes.size <= ENVIADAS_MAX && v.em >= limite) break;
      enviadasRecentes.delete(k);
    }
  }
}

async function getGlobalInstance() {
  return prisma.whatsappInstance.findFirst({ where: { instanceName: GLOBAL_INSTANCE_NAME } });
}

function registrationIdDe(credsJson: string | undefined): number | null {
  try { return credsJson ? JSON.parse(credsJson).registrationId ?? null : null; } catch { return null; }
}

async function restoreAuthFromDb(): Promise<void> {
  try {
    const instance = await getGlobalInstance();
    const authFiles = instance?.authState ? JSON.parse(instance.authState) as Record<string, string> : null;

    // O disco é a cópia viva: as chaves de sessão avançam a cada mensagem, e o banco só
    // é atualizado de tempos em tempos. Restaurar o banco por cima de um disco mais novo
    // volta as sessões no tempo e o celular do destinatário não consegue mais decifrar
    // ("Aguardando mensagem"). Só usa o banco se o disco não tem sessão ou é de outro
    // pareamento (registrationId diferente, ex.: depois do scan-local).
    const credsDisco = join(GLOBAL_AUTH_DIR, 'creds.json');
    if (existsSync(credsDisco) && readdirSync(GLOBAL_AUTH_DIR).length > 2) {
      const regDisco = registrationIdDe(readFileSync(credsDisco, 'utf-8'));
      const regBanco = registrationIdDe(authFiles?.['creds.json']);
      if (regDisco !== null && (regBanco === null || regBanco === regDisco)) {
        console.log('[Baileys] Auth state do disco mantido (mais recente que o banco)');
        return;
      }
    }

    if (existsSync(GLOBAL_AUTH_DIR)) {
      rmSync(GLOBAL_AUTH_DIR, { recursive: true, force: true });
    }
    mkdirSync(GLOBAL_AUTH_DIR, { recursive: true });

    if (!authFiles) {
      console.log('[Baileys] Início limpo — sem credenciais salvas');
      return;
    }

    for (const [filename, content] of Object.entries(authFiles)) {
      writeFileSync(join(GLOBAL_AUTH_DIR, filename), content, 'utf-8');
    }
    console.log(`[Baileys] Auth state restaurado do banco (${Object.keys(authFiles).length} arquivos)`);
  } catch (err) {
    console.error('[Baileys] Erro ao restaurar auth state:', err);
  }
}

async function persistAuthToDb(): Promise<void> {
  try {
    const files = readdirSync(GLOBAL_AUTH_DIR);
    if (files.length === 0) return;

    const authFiles: Record<string, string> = {};
    for (const f of files) {
      authFiles[f] = readFileSync(join(GLOBAL_AUTH_DIR, f), 'utf-8');
    }

    const doUpdate = () => prisma.whatsappInstance.updateMany({
      where: { instanceName: GLOBAL_INSTANCE_NAME },
      data: { authState: JSON.stringify(authFiles) },
    });

    try {
      await doUpdate();
    } catch (err: any) {
      // P1017 = Neon fechou conexão por idle timeout — reconectar e tentar de novo
      if (err?.code === 'P1017') {
        await prisma.$disconnect();
        await prisma.$connect();
        await doUpdate();
      } else {
        throw err;
      }
    }
  } catch (err) {
    console.error('[Baileys] Erro ao persistir auth state:', err);
  }
}

// ==========================================
// MAIN: INICIAR SOCKET GLOBAL
// ==========================================

export async function initBaileys(): Promise<void> {
  try {
    if (globalSocket) {
      console.log('[Baileys] Socket global já ativo');
      return;
    }
    if (isInitializing) {
      console.log('[Baileys] Inicialização já em andamento, ignorando chamada duplicada');
      return;
    }
    isInitializing = true;
    markProgress();

    console.log('[Baileys] Iniciando socket global...');

    const dynamicImport = new Function('module', 'return import(module)');
    const baileysMod    = await dynamicImport('@whiskeysockets/baileys') as any;
    const qrcodeMod     = await dynamicImport('qrcode') as any;

    const {
      default: _baileysDefault,
      makeWASocket,
      isJidBroadcast,
      useMultiFileAuthState,
      fetchLatestBaileysVersion,
      Browsers,
      DisconnectReason: BaileysDisconnectReason,
      makeInMemoryStore,
      downloadMediaMessage,
    } = baileysMod;

    _downloadMediaMessage = downloadMediaMessage;

    const _makeWASocket: typeof makeWASocket =
      makeWASocket ?? _baileysDefault?.makeWASocket ?? _baileysDefault;
    const QRCode = qrcodeMod.default || qrcodeMod;

    if (!globalStore && makeInMemoryStore) {
      globalStore = makeInMemoryStore({ logger: pino({ level: 'silent' }) });
    }

    await restoreAuthFromDb();
    mkdirSync(GLOBAL_AUTH_DIR, { recursive: true });

    const instance = await getGlobalInstance();
    if (instance?.authState) {
      globalStatus = 'reconnecting';
      console.log('[Baileys] Reconectando com credenciais salvas...');
    }

    const { state, saveCreds } = await useMultiFileAuthState(GLOBAL_AUTH_DIR);

    let version: number[] = [2, 3000, 1023000166];
    try {
      const v = await fetchLatestBaileysVersion();
      if (v?.version?.length === 3) {
        version = v.version;
        console.log(`[Baileys] Versão WA obtida: ${version.join('.')}`);
      }
    } catch {
      console.log(`[Baileys] Usando versão fallback: ${version.join('.')}`);
    }

    const sock = _makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: Browsers.macOS('Safari'),
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: 15000,
      // undefined = "não tenho essa mensagem pra reenviar". Antes devolvia um texto
      // fixo ({ conversation: 'Mensagem de contexto' }) que o WhatsApp chegou a exibir
      // como se fosse uma mensagem real nossa durante retries de sessão (visto em
      // produção em 21/09 durante instabilidade de rede).
      // Quando o celular do destinatário não consegue decifrar, ele pede reenvio e o
      // Baileys chama getMessage. Sem a mensagem aqui, ela fica "Aguardando mensagem" pra sempre.
      getMessage: async (key: any) => enviadasRecentes.get(key?.id)?.msg,
    });

    const enviarOriginal = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args: any[]) => {
      const r = await (enviarOriginal as any)(...args);
      if (r?.key?.id && r.message) guardarEnviada(r.key.id, r.message);
      return r;
    };

    let credsJustUpdated = false;
    // Sessão real = múltiplos arquivos (creds.json sozinho = só noise keys, sem sessão)
    const authFilesOnStart = existsSync(GLOBAL_AUTH_DIR) ? readdirSync(GLOBAL_AUTH_DIR) : [];
    let hadCredsOnStart  = authFilesOnStart.length > 2;
    console.log(`[Baileys] Arquivos de auth no disco: ${authFilesOnStart.length} (sessão real: ${hadCredsOnStart})`);
    if (globalStore) globalStore.bind(sock.ev);
    ouvirRecibos(sock);

    sock.ev.on('creds.update', async () => {
      credsJustUpdated = true;
      freshCreds = true;
      try {
        mkdirSync(GLOBAL_AUTH_DIR, { recursive: true });
        await saveCreds(); // await garante que os arquivos estão escritos antes de persistir no Neon
      } catch (e) {
        console.error('[Baileys] Erro ao salvar creds localmente:', e);
        return; // não persistir se a escrita local falhou
      }
      await persistAuthToDb();
    });

    sock.ev.on('connection.update', async (update: any) => {
      const { connection, lastDisconnect, qr } = update;
      markProgress();

      if (qr) {
        try {
          qrGeneratedAt = Date.now();
          globalQrCode  = await QRCode.toDataURL(qr);
          globalStatus  = 'qr_code';
          const expiresIn = 60;
          await prisma.whatsappInstance.updateMany({
            where: { instanceName: GLOBAL_INSTANCE_NAME },
            data: { status: 'qr_code', qrCode: globalQrCode },
          });
          console.log(`[Baileys] QR code gerado — você tem ${expiresIn}s para escanear`);
          // Temporizador visual no log
          let remaining = expiresIn;
          const timer = setInterval(() => {
            remaining -= 10;
            if (remaining > 0 && globalStatus === 'qr_code') {
              console.log(`[Baileys] ⏳ ${remaining}s restantes para escanear o QR`);
            } else {
              clearInterval(timer);
            }
          }, 10000);
        } catch (err) {
          console.error('[Baileys] Erro ao gerar QR:', err);
        }
      }

      if (connection === 'open') {
        globalSocket       = sock;
        globalQrCode       = null;
        globalStatus       = 'connected';
        reconnectCount     = 0;
        failedCredsAttempts = 0;
        resetDelay();
        freshCreds     = false;
        isInitializing = false;

        const phone = sock.user?.id?.split(':')[0] ?? null;
        await prisma.whatsappInstance.updateMany({
          where: { instanceName: GLOBAL_INSTANCE_NAME },
          data: { status: 'connected', qrCode: null, ownerPhone: phone },
        });
        console.log('[Baileys] ✅ Conectado:', phone);
        notificarReconexao(phone).catch(e => console.error('[OwnerNotify] Erro ao notificar reconexão:', e));
      }

      if (connection === 'close') {
        const statusCode    = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const errorMsg      = (lastDisconnect?.error as any)?.message || 'sem mensagem';
        console.log(`[Baileys] Conexão fechada — status: ${statusCode}, motivo: ${errorMsg}`);
        const loggedOutCode  = BaileysDisconnectReason?.loggedOut ?? 401;
        const restartCode    = BaileysDisconnectReason?.restartRequired ?? 515;
        const wasConnected   = globalStatus === 'connected';
        const isRealLogout   = statusCode === loggedOutCode && wasConnected;
        const isStreamError  = statusCode === restartCode;
        const shouldRetry    = !isRealLogout && reconnectCount < MAX_RECONNECT;

        globalSocket   = null;
        isInitializing = false;

        if (shouldRetry) {
          reconnectCount++;
          let delay: number;
          if (isStreamError) {
            // 515 = "restart required" — WA pede reconexão imediata, não espera longa
            delay = 2000;
            console.log('[Baileys] ⚠️ Stream error 515 — reiniciando em 2s (restart required)');
          } else if (wasConnected) {
            delay = credsJustUpdated ? 5000 : nextDelay();
          } else {
            delay = credsJustUpdated ? 30000 : 45000;
          }
          credsJustUpdated = false;
          console.log(`[Baileys] Reconectando em ${delay / 1000}s (tentativa ${reconnectCount}/${MAX_RECONNECT})`);
          setTimeout(() => initBaileys().catch(console.error), delay);
        } else {
          globalStatus = 'disconnected';
          globalQrCode = null;
          freshCreds   = false;

          if (isRealLogout) {
            console.log('[Baileys] ⚠️ Logout real — limpando credenciais');
            rmSync(GLOBAL_AUTH_DIR, { recursive: true, force: true });
            await prisma.whatsappInstance.updateMany({
              where: { instanceName: GLOBAL_INSTANCE_NAME },
              data: { status: 'disconnected', authState: null, qrCode: null },
            });
          } else {
            console.log(`[Baileys] ⚠️ Max tentativas — preservando credenciais`);
            await prisma.whatsappInstance.updateMany({
              where: { instanceName: GLOBAL_INSTANCE_NAME },
              data: { status: 'disconnected', qrCode: null },
            });
          }
        }
      }
    });

    // Mapear @lid → telefone
    const processContacts = (contacts: any[]) => {
      let added = 0;
      for (const c of contacts) {
        const id  = c.id  || '';
        const lid = c.lid || '';
        if (id.endsWith('@s.whatsapp.net') && lid) {
          const phone  = id.split('@')[0];
          const lidNum = lid.split('@')[0].replace(/\D/g, '');
          if (phone && lidNum) { lidToPhone.set(lidNum, phone); added++; }
        }
        if (id.endsWith('@lid') && c.phoneNumber) {
          lidToPhone.set(id.split('@')[0], c.phoneNumber.replace(/\D/g, ''));
          added++;
        }
      }
      return added;
    };

    sock.ev.on('contacts.set',    (d: any) => { const cs = Array.isArray(d) ? d : (d?.contacts || []); processContacts(cs); });
    sock.ev.on('contacts.upsert', (d: any) => { const cs = Array.isArray(d) ? d : (d?.contacts || []); processContacts(cs); });

    // ==========================================
    // MENSAGENS RECEBIDAS
    // ==========================================
    sock.ev.on('messages.upsert', async (m: any) => {
      try {
        const message = m.messages[0];
        if (message.key.fromMe || isJidBroadcast(message.key.remoteJid!)) return;

        const rawFrom = message.key.remoteJid!;
        // v7: quem chega por @lid traz o telefone em key.remoteJidAlt — alimenta o mapa
        if (rawFrom.endsWith('@lid') && !lidToPhone.has(rawFrom.split('@')[0])) {
          const tel = await telefoneDoLid(sock, message.key);
          if (tel) lidToPhone.set(rawFrom.split('@')[0], tel);
        }
        if (rawFrom.endsWith('@lid')) {
          const telConhecido = lidToPhone.get(rawFrom.split('@')[0]);
          if (telConhecido) lembrarLid(telConhecido, rawFrom);
        }
        const text    =
          message.message?.conversation ||
          message.message?.extendedTextMessage?.text || '';

        // Capturar imagens para o fluxo de report de avaria
        const hasImage = !!message.message?.imageMessage;
        if (hasImage && _downloadMediaMessage) {
          let from = rawFrom;
          if (rawFrom.endsWith('@lid')) {
            const lidNum = rawFrom.split('@')[0];
            const resolved = lidToPhone.get(lidNum);
            if (resolved) from = `${resolved}@s.whatsapp.net`;
          }
          try {
            const buf = await _downloadMediaMessage(message, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
            const reply = await handleIncomingImage(from, buf as Buffer);
            if (reply?.trim()) await sock.sendMessage(rawFrom, { text: reply });
          } catch (err) {
            console.error('[Baileys] Erro ao baixar imagem:', err);
          }
          return;
        }

        // Capturar áudios/mensagens de voz — transcreve via Groq e processa como texto
        const hasAudio = !!message.message?.audioMessage;
        if (hasAudio && _downloadMediaMessage) {
          let from = rawFrom;
          if (rawFrom.endsWith('@lid')) {
            const lidNum = rawFrom.split('@')[0];
            const resolved = lidToPhone.get(lidNum);
            if (resolved) from = `${resolved}@s.whatsapp.net`;
          }
          try {
            const buf = await _downloadMediaMessage(message, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
            const senderName = message.pushName || 'Usuário';
            const reply = await handleIncomingAudio(from, senderName, buf as Buffer);
            if (reply?.trim()) await sock.sendMessage(rawFrom, { text: reply });
          } catch (err) {
            console.error('[Baileys] Erro ao baixar áudio:', err);
          }
          return;
        }

        // Localização → fluxo de ponto Data Point
        const hasLocation = !!message.message?.locationMessage;
        if (hasLocation) {
          let from = rawFrom;
          if (rawFrom.endsWith('@lid')) {
            const lidNum = rawFrom.split('@')[0];
            const resolved = lidToPhone.get(lidNum);
            if (resolved) from = `${resolved}@s.whatsapp.net`;
          }
          const loc = message.message!.locationMessage!;
          // contextInfo de localização encaminhada fica dentro de locationMessage no Baileys
          const forwardScore = Math.max(
            (message.message?.contextInfo?.forwardingScore ?? 0),
            ((loc as any)?.contextInfo?.forwardingScore ?? 0),
          );
          const isForwarded = forwardScore > 0;
          const msgTimestampMs = ((message.messageTimestamp as number) ?? 0) * 1000;
          const reply = await handleDpLocation(
            from,
            loc.degreesLatitude ?? 0,
            loc.degreesLongitude ?? 0,
            loc.accuracyInMeters ?? null,
            isForwarded,
            msgTimestampMs,
          );
          if (reply?.trim()) await sock.sendMessage(rawFrom, { text: reply });
          return;
        }

        if (!text.trim()) return;

        // Resolver @lid
        let from = rawFrom;
        if (rawFrom.endsWith('@lid')) {
          const lidNum = rawFrom.split('@')[0];
          let resolved = lidToPhone.get(lidNum);
          if (!resolved && globalStore?.contacts) {
            const contact = globalStore.contacts[rawFrom] as any;
            if (contact?.phoneNumber) {
              resolved = String(contact.phoneNumber).replace(/\D/g, '');
              lidToPhone.set(lidNum, resolved);
            } else {
              for (const [jid, c] of Object.entries(globalStore.contacts as Record<string, any>)) {
                if (jid.endsWith('@s.whatsapp.net') && (c as any)?.lid === rawFrom) {
                  resolved = jid.split('@')[0];
                  lidToPhone.set(lidNum, resolved!);
                  break;
                }
              }
            }
          }
          if (resolved) {
            from = `${resolved}@s.whatsapp.net`;
            lembrarLid(resolved, rawFrom);
            // Atualizar registro com lid não resolvido
            prisma.whatsappAdminPhone.updateMany({
              where: { jid: rawFrom, telefone: `lid_${lidNum}` },
              data: { telefone: resolved },
            }).catch(() => {});
          }
        }

        const senderName = message.pushName || 'Usuário';
        const trimmed    = text.trim();

        // ── Código de pareamento (4 dígitos) ──────────────────────────────────
        if (/^\d{4}$/.test(trimmed)) {
          const claimed = validateAndClaimByCode(trimmed);
          if (claimed) {
            const globalInst = await getGlobalInstance();
            if (!globalInst) return;

            // Buscar todas as empresas do userId que gerou o código
            const empresas = await prisma.empresa.findMany({
              where: { usuarioId: claimed.userId },
              select: { id: true, nome: true },
            });

            const lidOrPhone = rawFrom.split('@')[0];
            const phoneToStore =
              rawFrom.endsWith('@lid') && from !== rawFrom ? from.split('@')[0]
              : rawFrom.endsWith('@lid') ? `lid_${lidOrPhone}`
              : lidOrPhone;

            const nomeAdmin = claimed.nome || senderName;
            let vinculadas = 0;

            for (const empresa of empresas) {
              try {
                // empresaId_telefone compound key disponível após prisma generate
                await (prisma.whatsappAdminPhone as any).upsert({
                  where: { empresaId_telefone: { empresaId: empresa.id, telefone: phoneToStore } },
                  create: { instanceId: globalInst.id, empresaId: empresa.id, telefone: phoneToStore, jid: rawFrom, nome: nomeAdmin, ativo: true },
                  update: { jid: rawFrom, nome: nomeAdmin, ativo: true },
                });
                vinculadas++;
              } catch (err) {
                console.error(`[Baileys] Erro ao vincular admin na empresa ${empresa.id}:`, err);
              }
            }

            console.log(`[Baileys] ✅ Admin ${nomeAdmin} vinculado em ${vinculadas} empresa(s)`);
            const empresasNomes = empresas.map(e => `• ${e.nome}`).join('\n');
            await sock.sendMessage(rawFrom, {
              text: `Oi, *${nomeAdmin}*! 👋 Sou a Lina!\n\nTá tudo certo — você tá cadastrado como admin em ${vinculadas} empresa(s):\n\n${empresasNomes}\n\nQualquer coisa é só me chamar aqui. Manda um *ajuda* pra ver o que eu faço por você, viu?`,
            });
            return;
          }
        }

        // ── PIN de usuário do bot (LAVADOR / CAIXA / FINANCEIRO) ─────────────
        if (/^\d{4}$/.test(trimmed)) {
          const botClaimed = validateAndClaimBotCode(trimmed);
          if (botClaimed) {
            const lidOrPhone = rawFrom.split('@')[0];
            const phoneToStore =
              rawFrom.endsWith('@lid') && from !== rawFrom ? from.split('@')[0]
              : rawFrom.endsWith('@lid') ? `lid_${lidOrPhone}`
              : lidOrPhone;

            await (prisma as any).whatsappBotUser.update({
              where: { id: botClaimed.botUserId },
              data: { jid: rawFrom, telefone: phoneToStore, ativo: true },
            });

            // O bot identifica lavadores pelo telefone cadastrado (não pelo jid do WhatsappBotUser).
            if (botClaimed.role === 'LAVADOR' && botClaimed.lavadorId) {
              await prisma.lavador.update({
                where: { id: botClaimed.lavadorId },
                data: { telefone: phoneToStore },
              }).catch(() => {});
            }

            const roleLabel: Record<string, string> = { LAVADOR: 'Lavador', CAIXA: 'Caixa', FINANCEIRO: 'Financeiro' };
            await sock.sendMessage(rawFrom, {
              text: `Oi, *${botClaimed.nome}*! 👋 Sou a Lina!\n\nTá cadastrado aqui como *${roleLabel[botClaimed.role] ?? botClaimed.role}*. Qualquer coisa é só me chamar — manda *ajuda* pra ver o que eu consigo fazer por você, viu?`,
            });
            return;
          }
        }

        // ── Modo de pareamento legado (pairingMode) ────────────────────────────
        const globalInst = await getGlobalInstance();
        if (globalInst?.pairingMode) {
          const lidOrPhone  = rawFrom.split('@')[0];
          const nomeAdmin   = globalInst.pairingNome || senderName;
          const phoneToStore =
            rawFrom.endsWith('@lid') && from !== rawFrom ? from.split('@')[0]
            : rawFrom.endsWith('@lid') ? `lid_${lidOrPhone}`
            : lidOrPhone;

          // Vincula à empresa do pairingMode (armazenada em pairingNome como "nome|empresaId")
          const [nome, empId] = (globalInst.pairingNome || '').split('|');
          if (empId) {
            try {
              await (prisma.whatsappAdminPhone as any).upsert({
                where: { empresaId_telefone: { empresaId: empId, telefone: phoneToStore } },
                create: { instanceId: globalInst.id, empresaId: empId, telefone: phoneToStore, jid: rawFrom, nome: nome || senderName, ativo: true },
                update: { jid: rawFrom, nome: nome || senderName, ativo: true },
              });
            } catch (err) {
              console.error(`[Baileys] Erro ao vincular admin (pairingMode legado) na empresa ${empId}:`, err);
            }
          }

          await prisma.whatsappInstance.updateMany({
            where: { instanceName: GLOBAL_INSTANCE_NAME },
            data: { pairingMode: false, pairingNome: null },
          });

          await sock.sendMessage(rawFrom, {
            text: `Oi, *${nome || senderName}*! 👋 Sou a Lina!\n\nVocê tá cadastrado como administrador agora. Qualquer coisa é só me chamar aqui — manda um *ajuda* pra ver o que eu consigo fazer por você, tá?`,
          });
          return;
        }

        // ── Data Point: intercepta keywords de ponto e espelho antes do fluxo principal ──
        const wppSend = async (jid: string, msg: string) => { await sock.sendMessage(jid, { text: msg }); };
        const pontoReply = await handleDpPontoKeyword(from, trimmed, wppSend);
        if (pontoReply !== null) {
          await sock.sendMessage(rawFrom, { text: pontoReply });
          return;
        }

        const espelhoReply = await handleDpEspelho(from, trimmed);
        if (espelhoReply !== null) {
          await sock.sendMessage(rawFrom, { text: espelhoReply });
          return;
        }

        // ── Processar comando ──────────────────────────────────────────────────
        const response = await handleIncomingMessage(from, senderName, text);

        // Registrar mensagem (empresaId vem do contexto interno do handler)
        if (globalInst) {
          await prisma.whatsappMessage.create({
            data: {
              instanceId: globalInst.id,
              direction: 'INCOMING',
              phoneNumber: from,
              senderName,
              message: text,
              response,
              status: 'processed',
            },
          }).catch(() => {});
        }

        if (response?.trim()) {
          // Responde sempre pro rawFrom (JID exato de onde a mensagem chegou), igual
          // aos outros ramos (imagem/áudio/localização) acima. Usar `from` aqui é
          // arriscado: quando o @lid resolve pro telefone só a partir da 2ª mensagem
          // da conversa, o Baileys não tem sessão Signal estabelecida com esse JID
          // "novo" e o send falha com "not-acceptable" — silenciosamente, porque cai
          // no catch do handler. É exatamente isso que fazia o menu do lavador (ex:
          // responder "1" depois de "ajuda") não voltar nenhuma resposta.
          const imagemTv = tirarImagemPendente(from); // "tv print" devolve a foto da tela
          if (imagemTv) await sock.sendMessage(rawFrom, { image: imagemTv, caption: response, mimetype: 'image/png' });
          else await sock.sendMessage(rawFrom, { text: response });
        }
      } catch (err) {
        console.error('[Baileys] Erro ao processar mensagem:', err);
      }
    });

  } catch (err) {
    console.error('[Baileys] Erro fatal ao iniciar socket global:', err);
    globalStatus   = 'disconnected';
    isInitializing = false;
    throw err;
  }
}

// ==========================================
// API PÚBLICA
// ==========================================

export function getQRCode(): string | null  { return globalQrCode; }
export function getStatus(): string         { return globalStatus; }
export function getQrGeneratedAt(): number | null { return qrGeneratedAt; }

// ==========================================
// WATCHDOG — detecta travamento silencioso e força restart do processo
// ==========================================
// Cobre o caso visto em produção: a promise de alguma etapa de initBaileys()
// (ex.: query ao Neon numa conexão TCP meio-aberta, sem timeout) nunca resolve
// nem rejeita. Nem o loop de retry nem o cron diário (05:00) percebem isso —
// o processo fica "online" no PM2, mas sem nenhum progresso de conexão.
// Aqui, "progresso" = início de tentativa, QR gerado, ou conexão aberta/fechada.
// Se ficar sem nenhum desses eventos por tempo demais, é sinal inequívoco de
// travamento (o ciclo normal de retry nunca fica mais de ~60s em silêncio) —
// então derrubamos o processo com process.exit(1) e deixamos o PM2 reiniciar
// do zero (autorestart), o que limpa qualquer conexão/estado pendurado.
const WATCHDOG_CHECK_INTERVAL_MS = 60_000;
const WATCHDOG_STUCK_THRESHOLD_MS = 5 * 60_000;
let watchdogStarted = false;

export function startWatchdog(): void {
  if (watchdogStarted) return;
  watchdogStarted = true;

  setInterval(() => {
    if (globalStatus === 'connected') {
      markProgress();
      return;
    }
    const stuckForMs = Date.now() - lastProgressAt;
    if (stuckForMs > WATCHDOG_STUCK_THRESHOLD_MS) {
      console.error(
        `[Baileys][Watchdog] Sem nenhum progresso há ${Math.round(stuckForMs / 1000)}s ` +
        `(status atual: ${globalStatus}) — processo travado, forçando restart.`
      );
      process.exit(1);
    }
  }, WATCHDOG_CHECK_INTERVAL_MS);

  console.log(`[Baileys][Watchdog] Ativo — checa a cada ${WATCHDOG_CHECK_INTERVAL_MS / 1000}s, limite de ${WATCHDOG_STUCK_THRESHOLD_MS / 60_000}min sem progresso.`);
}

export async function sendMessage(to: string, text: string, meta?: MetaEnvio): Promise<void> {
  try {
    const r = await enviarTexto(to, text);
    await registrarEnvio({ canal: 'LINA', meta, destino: r?.key?.remoteJid || to, texto: text, waMessageId: r?.key?.id });
  } catch (err) {
    await registrarEnvio({ canal: 'LINA', meta, destino: to, texto: text, erro: err });
    throw err;
  }
}

async function enviarTexto(to: string, text: string): Promise<any> {
  if (!globalSocket) throw new Error('Bot Lina não está conectado');
  let jid: string;
  if (to.includes('@')) {
    jid = to;
  } else {
    // Sanitiza (remove '+', espaços, parênteses) e resolve o JID real via onWhatsApp.
    // Evita JID inválido (com '+') e a variação do 9º dígito no Brasil — se não
    // resolver, cai no fallback de JID direto (dígitos limpos).
    const cleanPhone = to.replace(/\D/g, '');
    const resolved = await resolvePhoneToJid(cleanPhone);
    if (resolved) {
      jid = resolved;
    } else if (cleanPhone.length > 13) {
      // Não existe telefone real com mais de 13 dígitos (BR = 55+DD+9 dígitos).
      // Isso indica que o número salvo veio de um JID @lid (WhatsApp "Linked ID")
      // não resolvido no momento do "conectar CODIGO" — o valor em si é válido,
      // só faltou o sufixo certo. Tenta como LID antes de desistir.
      jid = `${cleanPhone}@lid`;
    } else {
      jid = `${cleanPhone}@s.whatsapp.net`;
    }
  }
  return globalSocket.sendMessage(await jidParaEnvio(globalSocket, jid), { text });
}

export async function sendImageBuffer(to: string, imageBuffer: Buffer, caption?: string, meta?: MetaEnvio): Promise<void> {
  const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;
  const texto = `🖼️ Imagem${caption ? ' — ' + caption : ''}`;
  try {
    if (!globalSocket) throw new Error('Bot Lina não está conectado');
    const r = await globalSocket.sendMessage(await jidParaEnvio(globalSocket, jid), { image: imageBuffer, caption: caption ?? '', mimetype: 'image/png' });
    await registrarEnvio({ canal: 'LINA', meta, destino: jid, texto, midia: true, waMessageId: r?.key?.id });
  } catch (err) {
    await registrarEnvio({ canal: 'LINA', meta, destino: jid, texto, midia: true, erro: err });
    throw err;
  }
}

export async function sendMessageAndCaptureJid(toPhone: string, text: string): Promise<string | null> {
  if (!globalSocket) return null;
  try {
    const cleanPhone = toPhone.replace(/\D/g, '');
    const jid        = `${cleanPhone}@s.whatsapp.net`;
    const result     = await globalSocket.sendMessage(await jidParaEnvio(globalSocket, jid), { text });
    const actualJid  = result?.key?.remoteJid;
    await registrarEnvio({ canal: 'LINA', meta: { tipo: 'CONFIRMAR_NUMERO' }, destino: actualJid || jid, texto: text, waMessageId: result?.key?.id });
    if (actualJid?.endsWith('@lid')) {
      lidToPhone.set(actualJid.split('@')[0], cleanPhone);
    }
    return actualJid || jid;
  } catch { return null; }
}

export async function resolvePhoneToJid(phone: string): Promise<string | null> {
  if (!globalSocket) return null;
  try {
    const cleanPhone = phone.replace(/\D/g, '');
    const results    = await globalSocket.onWhatsApp(cleanPhone);
    const result     = Array.isArray(results) ? results[0] : results;
    return result?.exists ? result.jid : null;
  } catch { return null; }
}

// Lista os grupos em que o bot participa, para o usuário escolher o destino (JID).
export async function listGroups(): Promise<{ jid: string; subject: string }[]> {
  if (!globalSocket) throw new Error('Bot Lina não está conectado');
  const groups = await globalSocket.groupFetchAllParticipating();
  return Object.values(groups)
    .map((g: any) => ({ jid: g.id, subject: g.subject || '(sem nome)' }))
    .sort((a, b) => a.subject.localeCompare(b.subject));
}

export async function disconnect(): Promise<void> {
  try {
    if (globalSocket) {
      await globalSocket.logout();
      globalSocket = null;
    }
    globalQrCode   = null;
    globalStatus   = 'disconnected';
    reconnectCount = 0;
    freshCreds     = false;

    if (existsSync(GLOBAL_AUTH_DIR)) {
      rmSync(GLOBAL_AUTH_DIR, { recursive: true, force: true });
    }

    await prisma.whatsappInstance.updateMany({
      where: { instanceName: GLOBAL_INSTANCE_NAME },
      data: { status: 'disconnected', authState: null, qrCode: null },
    });
    console.log('[Baileys] Socket global desconectado');
  } catch (err) {
    console.error('[Baileys] Erro ao desconectar:', err);
    throw err;
  }
}

/** Chamado no startup do servidor para restaurar sessão salva. */
export async function restoreActiveSessions(): Promise<void> {
  try {
    const instance = await getGlobalInstance();
    if (!instance) {
      console.log('[Baileys] Nenhuma instância global — aguardando setup');
      return;
    }
    if (!instance.authState) {
      console.log('[Baileys] Instância global sem credenciais salvas');
      return;
    }
    console.log('[Baileys] Restaurando sessão global...');
    await initBaileys();
  } catch (err) {
    console.error('[Baileys] Erro ao restaurar sessão global:', err);
  }
}
