import express from 'express';
import dotenv from 'dotenv';

dotenv.config();

// Evita crash por promises não tratadas (ex: saveCreds com dir deletado)
process.on('unhandledRejection', (reason) => {
  console.error('[Bot] Unhandled rejection (ignorado para evitar crash):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Bot] Uncaught exception (ignorado para evitar crash):', err);
});

import {
  initBaileys,
  restoreActiveSessions,
  startWatchdog,
  getStatus,
  getQRCode,
  getQrGeneratedAt,
  disconnect,
  sendMessage,
  sendImageBuffer,
  resolvePhoneToJid,
  sendMessageAndCaptureJid,
  listGroups,
} from './services/baileyService';

import { processarFilaEnvios, limparEnviosAntigos } from './services/filaEnvioService';
import { iniciarAgendaConferenciaLocaliza } from './services/localizaRobo';
import { limparLogAntigo } from './services/mensagemLog';
import { carregarEstados } from './services/conversaMemoria';

import {
  connectEmpresa,
  getEmpresaStatus,
  sendEmpresaMessage,
  disconnectEmpresa,
  restoreAllEmpresaSessions,
} from './services/empresaWaService';

import {
  generateCode,
  getCodeEntry,
  cancelCode,
} from './services/pairingCodeStore';

import {
  generateBotUserCode,
  getBotUserCode,
  cancelBotUserCode,
} from './services/botUserCodeStore';

import { botAuth } from './middleware/botAuth';
import { iniciarRelayTv } from './services/fireTvRelay';
import { iniciarControleLocal } from './services/fireTvLocal';
import { scheduleCleanupReports } from './cron/cleanupReports';
import { scheduleRelatorioFinanceiroMensal } from './cron/relatorioFinanceiroMensal';
import { gerarRelatorioMensal } from './services/relatorioFinanceiroService';
import prisma from './db';

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));

// ── Saúde (público) ──────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'OK' }); // público (URL do ngrok): não expõe status do WhatsApp
});

// ── Proteger todas as demais rotas ───────────────────────────────────────────
app.use(botAuth);

// ── Status + QR ──────────────────────────────────────────────────────────────
app.get('/status', (_req, res) => {
  const status       = getStatus();
  const qrCode       = getQRCode();
  const generatedAt  = getQrGeneratedAt();
  const qrExpiresIn  = generatedAt ? Math.max(0, 60 - Math.floor((Date.now() - generatedAt) / 1000)) : null;
  res.json({ status, ...(qrCode && { qrCode, qrExpiresIn }) });
});

// ── Grupos de WhatsApp do bot ────────────────────────────────────────────────
app.get('/grupos', async (_req, res) => {
  try {
    const grupos = await listGroups();
    res.json({ grupos });
  } catch (err) {
    console.error('[Bot] Erro ao listar grupos:', err);
    res.status(500).json({ error: 'Erro ao listar grupos' });
  }
});

// ── Inicializar socket ───────────────────────────────────────────────────────
app.post('/initialize', async (_req, res) => {
  try {
    const current = getStatus();
    if (current === 'connected') {
      return res.json({ status: 'connected', message: 'Bot já conectado' });
    }
    if (current === 'reconnecting') {
      return res.status(409).json({ status: 'reconnecting', message: 'Reconexão em andamento' });
    }

    await initBaileys();

    // Aguardar QR ou conexão (até 30s)
    let tries = 0;
    while (tries < 30) {
      await new Promise(r => setTimeout(r, 1000));
      const s = getStatus();
      if (s === 'connected') return res.json({ status: 'connected' });
      if (s === 'qr_code')   return res.json({ status: 'qr_code', qrCode: getQRCode() });
      tries++;
    }

    return res.json({ status: getStatus(), qrCode: getQRCode() });
  } catch (err) {
    console.error('[Bot] Erro ao inicializar bot:', err);
    return res.status(500).json({ error: 'Erro ao inicializar bot' });
  }
});

// ── Desconectar ──────────────────────────────────────────────────────────────
app.post('/disconnect', async (_req, res) => {
  try {
    await disconnect();
    return res.json({ message: 'Bot desconectado' });
  } catch (err) {
    console.error('[Bot] Erro ao desconectar:', err);
    return res.status(500).json({ error: 'Erro ao desconectar' });
  }
});

// ── Enviar mensagem de texto ─────────────────────────────────────────────────
app.post('/send', async (req, res) => {
  const { to, text, empresaId, tipo } = req.body as { to: string; text: string; empresaId?: string; tipo?: string };
  if (!to || !text) return res.status(400).json({ error: 'to e text são obrigatórios' });

  try {
    await sendMessage(to, text, { empresaId, tipo });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Bot] Erro ao enviar mensagem:', err);
    return res.status(500).json({ error: 'Erro ao enviar mensagem' });
  }
});

// ── Enviar imagem ────────────────────────────────────────────────────────────
app.post('/send-image', async (req, res) => {
  const { to, imageBase64, caption, empresaId, tipo } = req.body as { to: string; imageBase64: string; caption?: string; empresaId?: string; tipo?: string };
  if (!to || !imageBase64) return res.status(400).json({ error: 'to e imageBase64 são obrigatórios' });

  try {
    const buf = Buffer.from(imageBase64, 'base64');
    await sendImageBuffer(to, buf, caption, { empresaId, tipo });
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Bot] Erro ao enviar imagem:', err);
    return res.status(500).json({ error: 'Erro ao enviar imagem' });
  }
});

// ── Gerar/regenerar relatório de saúde financeira de um mês específico ───────
app.post('/gerar-relatorio-financeiro', async (req, res) => {
  const { empresaId, ano, mes } = req.body as { empresaId: string; ano: number; mes: number };
  if (!empresaId || !ano || !mes) return res.status(400).json({ error: 'empresaId, ano e mes são obrigatórios' });

  try {
    const resultado = await gerarRelatorioMensal(empresaId, ano, mes);
    if (!resultado) return res.status(422).json({ error: 'Sem movimentação financeira nesse período' });
    return res.json({ token: resultado.token, hp: resultado.hp });
  } catch (err) {
    console.error('[Bot] Erro ao gerar relatório:', err);
    return res.status(500).json({ error: 'Erro ao gerar relatório' });
  }
});

// ── Resolver phone → JID ─────────────────────────────────────────────────────
app.post('/resolve-jid', async (req, res) => {
  const { phone } = req.body as { phone: string };
  if (!phone) return res.status(400).json({ error: 'phone é obrigatório' });

  try {
    const jid = await resolvePhoneToJid(phone);
    return res.json({ jid });
  } catch (err) {
    console.error('[Bot] Erro ao resolver JID:', err);
    return res.status(500).json({ error: 'Erro ao resolver JID' });
  }
});

// ── Enviar e capturar JID real ───────────────────────────────────────────────
app.post('/send-capture-jid', async (req, res) => {
  const { phone, text } = req.body as { phone: string; text: string };
  if (!phone || !text) return res.status(400).json({ error: 'phone e text são obrigatórios' });

  try {
    const jid = await sendMessageAndCaptureJid(phone, text);
    return res.json({ jid });
  } catch (err) {
    console.error('[Bot] Erro ao enviar/capturar JID:', err);
    return res.status(500).json({ error: 'Erro ao enviar/capturar JID' });
  }
});

// ── Código de pareamento admin ───────────────────────────────────────────────
app.post('/pairing-code', (req, res) => {
  const { userId, empresaId, nome } = req.body as { userId: string; empresaId: string; nome?: string };
  if (!userId || !empresaId) return res.status(400).json({ error: 'userId e empresaId são obrigatórios' });

  try {
    const code = generateCode(userId, empresaId, nome);
    return res.json({ code, expiresInSeconds: 300 });
  } catch (err) {
    console.error('[Bot] Erro ao gerar código:', err);
    return res.status(500).json({ error: 'Erro ao gerar código' });
  }
});

app.get('/pairing-code/:userId', (req, res) => {
  const userId = req.params['userId'] as string;
  const entry = getCodeEntry(userId);
  if (!entry) return res.json({ active: false });
  return res.json({ active: true, claimed: entry.claimed, expiresAt: new Date(entry.expiresAt) });
});

app.delete('/pairing-code/:userId', (req, res) => {
  const userId = req.params['userId'] as string;
  cancelCode(userId);
  return res.json({ ok: true });
});

// ── PIN de bot user ──────────────────────────────────────────────────────────
app.post('/bot-pin/:id', (req, res) => {
  const id = req.params['id'] as string;
  const { empresaId, role, nome, lavadorId } = req.body as {
    empresaId: string; role: string; nome: string; lavadorId?: string;
  };
  if (!empresaId || !role || !nome) return res.status(400).json({ error: 'empresaId, role e nome são obrigatórios' });

  try {
    cancelBotUserCode(id); // cancela PIN anterior se houver
    const code = generateBotUserCode(id, empresaId, role, nome, lavadorId ?? null);
    return res.json({ code, expiresInSeconds: 300 });
  } catch (err) {
    console.error('[Bot] Erro ao gerar PIN:', err);
    return res.status(500).json({ error: 'Erro ao gerar PIN' });
  }
});

app.get('/bot-pin/:id', (req, res) => {
  const id = req.params['id'] as string;
  const entry = getBotUserCode(id);
  if (!entry) return res.json({ active: false });
  return res.json({ active: true, claimed: entry.claimed, expiresAt: entry.expiresAt });
});

app.delete('/bot-pin/:id', (req, res) => {
  const id = req.params['id'] as string;
  cancelBotUserCode(id);
  return res.json({ ok: true });
});

// ── WhatsApp por empresa (passivo) ───────────────────────────────────────────
app.post('/empresa-wa/connect/:empresaId', async (req, res) => {
  const empresaId = req.params['empresaId'] as string;
  try {
    const cur = getEmpresaStatus(empresaId);
    if (cur.status === 'CONECTADO') return res.json({ status: 'CONECTADO' });
    // Fire-and-forget: inicia conexão e retorna imediatamente.
    // O QR é salvo no banco pelo empresaWaService para o backend servir sem ngrok.
    connectEmpresa(empresaId).catch(console.error);
    return res.json({ status: 'CONECTANDO' });
  } catch (err) {
    console.error('[Bot] Erro ao conectar empresa:', err);
    return res.status(500).json({ error: 'Erro ao conectar empresa' });
  }
});

app.get('/empresa-wa/status/:empresaId', (req, res) => {
  const empresaId = req.params['empresaId'] as string;
  return res.json(getEmpresaStatus(empresaId));
});

app.post('/empresa-wa/send/:empresaId', async (req, res) => {
  const empresaId = req.params['empresaId'] as string;
  const { telefone, texto, tipo } = req.body as { telefone: string; texto: string; tipo?: string };
  if (!telefone || !texto) return res.status(400).json({ error: 'telefone e texto são obrigatórios' });
  try {
    await sendEmpresaMessage(empresaId, telefone, texto, tipo);
    return res.json({ ok: true });
  } catch (err) {
    // Só um código conhecido sai do bot; o texto cru (com o telefone) fica no log
    const msg  = String((err as Error)?.message ?? err);
    const code = msg.includes('não está conectado')         ? 'NAO_CONECTADO'
               : msg.includes('não encontrado no WhatsApp') ? 'NUMERO_NAO_ENCONTRADO'
               : 'ERRO_ENVIO';
    if (code === 'ERRO_ENVIO') console.error('[Bot] Erro ao enviar mensagem da empresa:', err);
    return res.status(code === 'ERRO_ENVIO' ? 500 : 422).json({ error: 'Erro ao enviar mensagem', code });
  }
});

app.post('/empresa-wa/disconnect/:empresaId', async (req, res) => {
  const empresaId = req.params['empresaId'] as string;
  try {
    await disconnectEmpresa(empresaId);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Bot] Erro ao desconectar empresa:', err);
    return res.status(500).json({ error: 'Erro ao desconectar' });
  }
});

// ── Iniciar servidor ─────────────────────────────────────────────────────────
async function startBot() {
  try {
    console.log('🤖 Bot Lina X iniciando...');

    app.listen(PORT, () => {
      console.log(`🚀 Bot service rodando na porta ${PORT}`);
    });

    scheduleCleanupReports();
    scheduleRelatorioFinanceiroMensal();
    iniciarControleLocal(); // mesmo controle direto na rede de casa (:8765)
    iniciarRelayTv(); // link do controle da TV (canal de saída com o backend, sem ngrok)
    iniciarAgendaConferenciaLocaliza(); // robô do portal da Localiza (7h, 12h, 17h + "Conferir agora")

    // Restaurar sessão WhatsApp salva no banco
    console.log('🔄 Restaurando sessão WhatsApp...');
    startWatchdog();
    await new Promise(resolve => setTimeout(resolve, 3000)); // aguarda estabilização
    await restoreActiveSessions();
    // Restaurar sessões WhatsApp das empresas
    await restoreAllEmpresaSessions();

    // Polling: detecta PENDENTE_CONNECT no banco a cada 5s (sem depender de ngrok)
    setInterval(async () => {
      try {
        const pendentes = await (prisma as any).whatsappEmpresaSession.findMany({
          where:  { status: 'PENDENTE_CONNECT' },
          select: { empresaId: true },
        });
        for (const { empresaId } of pendentes) {
          const cur = getEmpresaStatus(empresaId);
          if (cur.status === 'CONECTADO' || cur.status === 'QR' || cur.status === 'CONECTANDO') continue;
          // Marca CONECTANDO ANTES de conectar para o poll NÃO re-disparar a cada 5s
          // (re-disparo no meio do pareamento derrubava o vínculo → loggedOut/badSession).
          await (prisma as any).whatsappEmpresaSession.updateMany({
            where: { empresaId, status: 'PENDENTE_CONNECT' },
            data:  { status: 'CONECTANDO' },
          });
          console.log(`[EmpresaWA:${empresaId}] Pedido de conexão detectado no banco, iniciando...`);
          connectEmpresa(empresaId).catch(console.error);
        }
      } catch {}

      // Fila de envio da automação de email (backend enfileira aqui, bot envia)
      await processarFilaEnvios();
    }, 5000);

    // Fila de envio: remove os já enviados/com erro depois de 7 dias
    // Menus numerados que estavam abertos antes do restart
    carregarEstados().catch(() => {});
    limparEnviosAntigos().catch(() => {});
    limparLogAntigo().catch(() => {});
    setInterval(() => { limparEnviosAntigos().catch(() => {}); limparLogAntigo().catch(() => {}); }, 24 * 60 * 60 * 1000);
  } catch (err) {
    console.error('❌ Erro ao iniciar bot:', err);
    process.exit(1);
  }
}

startBot();
