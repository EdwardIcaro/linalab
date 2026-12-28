// Deploy marker: 2026-07-29 (trigger Railway redeploy dos commits RBAC/comissões)
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import cron from 'node-cron';

import { waitForDatabase } from './waitForDb';
import { getOrdensByLavadorPublic, getLavadorPublicData } from './controllers/publicController';

// Importar rotas
import usuarioRoutes from './routes/usuario';
import empresaRoutes from './routes/empresa';
import clienteRoutes from './routes/cliente';
import veiculoRoutes from './routes/veiculo';
import lavadorRoutes from './routes/lavador';
import servicoRoutes from './routes/servico';
import ordemRoutes from './routes/ordem';
import adicionalRoutes from './routes/adicional';
import caixaRoutes from './routes/caixa';
import fornecedorRoutes from './routes/fornecedor';
import pagamentoRoutes from './routes/pagamento';
import tipoVeiculoRoutes from './routes/tipoVeiculo';
import notificacaoRoutes from './routes/notificacao';
import adminRoutes from './routes/adminRoutes';
import { confirmarTelefoneAdmin } from './controllers/recuperacaoSenhaController';
import subaccountRoutes from './routes/subaccount';
import adminSetupRoutes from './routes/admin';
import themeRoutes from './routes/themeRoutes';
import roleRoutes from './routes/roles';
import subscriptionRoutes from './routes/subscription';
import subscriptionAdminRoutes from './routes/subscriptionAdmin';
import promotionRoutes from './routes/promotionRoutes';
import paymentRoutes from './routes/payment';
import whatsappRoutes from './routes/whatsapp';
import empresaWaRoutes from './routes/empresaWa';
import ocrRoutes from './routes/ocr';
import portalPublicoRoutes from './routes/portalPublico';
import acompanhamentoPublicoRoutes from './routes/acompanhamentoPublico';
import frotaRapidoRoutes from './routes/frotaRapido';
import checklistPublicoRoutes from './routes/checklistPublico';
import { tvPublicoRoutes, tvRelayRoutes } from './routes/tvRelay';
import { cronAcompanhamento } from './services/acompanhamentoService';
import relatorioFinanceiroRoutes from './routes/relatorioFinanceiro';
import gorjetaRoutes from './routes/gorjeta';
import hubRoutes from './routes/hub';
import dataPointRoutes from './routes/dataPoint';
import linaCenterRoutes from './routes/linaCenter';
import contasPagarRoutes from './routes/contasPagar';
import localizaConferenciaRoutes from './routes/localizaConferencia';
import { cronAvisoConferencia } from './services/localizaConferenciaService';
import { cronLembreteContasPagar } from './services/contasPagarService';
import emailRegraRoutes from './routes/emailRegra';
import emailAutomacaoRoutes from './routes/emailAutomacao';
import { solicitacoesPortalRoutes, solicitacoesHubRoutes } from './routes/solicitacoes';
import { apenasDono } from './controllers/solicitacaoController';

import prisma from './db'; // Importa a instância do Prisma
import { chaveConfigurada } from './utils/credCrypto';
import { subscriptionService } from './services/subscriptionService';
import { cronResumoDiario, cronAlertaCaixaAberto, cronOrdensParadas, cronResumoSemanal, cronComissoesSabado } from './services/whatsappNotificationService';
import { cronResumoFrotaPendente } from './controllers/frotaConfirmacaoController';
import { fecharBancoHorasDiario } from './services/bancoHorasService';
import { rodarPontoPendente } from './services/dpEncerramentoService';
import { rodarLembretesAssinatura } from './services/dpLembreteAssinaturaService';
import { flushAvisosPendentes } from './services/lavadorAvisoService';
import { rodarAvisoVencimentoBanco } from './services/dpVencimentoBancoService';
import { iniciarEmailAutomacaoPoller } from './services/emailAutomacaoPoller';

// Importar middleware
import authMiddleware from './middlewares/authMiddleware';
import userAuthMiddleware from './middlewares/userAuthMiddleware';
import adminMiddleware from './middlewares/adminMiddleware';
import { requireActiveSubscription, requireFeatureEmpresa } from './middlewares/subscriptionMiddleware';

// Carregar variáveis de ambiente
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// CORS Configuration - Allow frontend domain
const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    // In development, allow localhost
    const allowedOrigins = [
      'http://localhost:3000',
      'http://localhost:3001',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3001'
    ];

    // In production on Railway, Vercel, or custom domain
    if (process.env.FRONTEND_URL) {
      allowedOrigins.push(process.env.FRONTEND_URL.replace(/\/$/, '')); // remove trailing slash
    }

    // Also allow the app's own domain on Vercel
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
      allowedOrigins.push(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);
    }

    const isAllowed =
      !origin ||
      allowedOrigins.some((o) => origin === o || origin === `${o}/` || origin.startsWith(`${o}-`)); // handles vercel previews

    if (isAllowed) {
      callback(null, true);
    } else {
      console.warn(`CORS blocked origin: ${origin}`);
      callback(null, false);
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
};

// Middleware
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' })); // Limite aumentado para suportar imagens base64 (OCR)

// Rotas públicas (cadastro e login de usuário)
app.use('/api/usuarios', usuarioRoutes);

// Rotas públicas para visualização
app.get('/api/public/lavador/:id/ordens', getOrdensByLavadorPublic);
app.post('/api/public/lavador-data', getLavadorPublicData);

// Portal público do funcionário (resolve token curto sem autenticação)
app.use('/api/p', portalPublicoRoutes);
app.use('/api/v', acompanhamentoPublicoRoutes); // acompanhamento do veículo (página pública do cliente)
app.use('/api/frota-rapido', frotaRapidoRoutes); // confirmação de frota: link pessoal + senha
app.use('/api/c', checklistPublicoRoutes); // checklist da Localiza (página pública do responsável)
app.use('/api/tv', tvPublicoRoutes);        // link não listado do controle da TV (token validado pelo bot)
app.use('/api/tv-relay', tvRelayRoutes);    // canal SSE aberto pelo bot (X-Bot-Secret)

// Relatório de Saúde Financeira (leitura pública por token + geração autenticada)
app.use('/api/relatorio-financeiro', relatorioFinanceiroRoutes);

// Endpoints públicos de subscriptions (para ver planos e promoções antes de fazer login)
app.get('/api/subscriptions/plans', async (_req, _res) => {
  try {
    const plans = await prisma.subscriptionPlan.findMany({
      where: { ativo: true },
      orderBy: { ordem: 'asc' }
    });
    _res.json(plans);
  } catch (error) {
    console.error('Erro ao buscar planos:', error);
    _res.status(500).json({ error: 'Erro ao buscar planos' });
  }
});

app.get('/api/promotions/active', async (_req, _res) => {
  try {
    const now = new Date();
    const promotions = await prisma.promotion.findMany({
      where: {
        ativo: true,
        dataInicio: { lte: now },
        dataFim: { gte: now }
      },
      include: {
        plan: {
          select: {
            id: true,
            nome: true,
            preco: true
          }
        }
      },
      orderBy: { valor: 'desc' }
    });
    _res.json(promotions);
  } catch (error) {
    console.error('Erro ao buscar promoções ativas:', error);
    _res.status(500).json({ error: 'Erro ao buscar promoções' });
  }
});

// Admin setup routes (seed/init/debug do banco) — só LINA_OWNER. Ficaram abertas
// sem login até 07/10/2026; qualquer pessoa conseguia chamar seed/init em produção.
app.use('/api/admin-setup', adminMiddleware, adminSetupRoutes);

// Confirmação de WhatsApp do admin — PÚBLICA: o admin clica no link recebido no
// celular (sem JWT); o token na query string é a própria credencial. Registrada
// ANTES do adminMiddleware para não exigir autenticação.
app.get('/api/admin/confirmar-whatsapp-telefone', confirmarTelefoneAdmin);

// Middleware de autenticação para rotas protegidas
app.use('/api/admin', adminMiddleware, adminRoutes); // Admin routes (LINA_OWNER only)
app.use('/api/admin/subscriptions', adminMiddleware, subscriptionAdminRoutes); // Admin subscription routes (LINA_OWNER only)
app.use('/api/admin/subscriptions/promotions', adminMiddleware, promotionRoutes); // Promotion admin routes (LINA_OWNER only)
app.use('/api/theme', authMiddleware, themeRoutes); // Theme routes (requires empresa scope)
app.use('/api/subscriptions', userAuthMiddleware, subscriptionRoutes); // Subscription routes (user authenticated)
app.use('/api/promotions', promotionRoutes); // Public promotion routes (get active only)
app.use('/api/payments', paymentRoutes); // Payment routes (webhooks + user auth endpoints)
app.use('/api/empresas', userAuthMiddleware, empresaRoutes); // User authenticated
app.use('/api/clientes', authMiddleware, clienteRoutes); // Usa middleware de empresa
app.use('/api/veiculos', authMiddleware, veiculoRoutes); // Usa middleware de empresa
app.use('/api/lavadores', authMiddleware, lavadorRoutes); // Usa middleware de empresa
app.use('/api/servicos', authMiddleware, servicoRoutes); // Usa middleware de empresa
app.use('/api/adicionais', authMiddleware, adicionalRoutes); // Usa middleware de empresa
app.use('/api/ordens', authMiddleware, ordemRoutes); // Usa middleware de empresa
app.use('/api/caixa', authMiddleware, caixaRoutes); // Usa middleware de empresa
app.use('/api/fornecedores', authMiddleware, fornecedorRoutes); // Usa middleware de empresa
app.use('/api/pagamentos', authMiddleware, pagamentoRoutes); // Usa middleware de empresa
app.use('/api/tipos-veiculo', authMiddleware, tipoVeiculoRoutes); // Usa middleware de empresa
app.use('/api/notificacoes', authMiddleware, notificacaoRoutes); // Usa middleware de empresa
app.use('/api/roles', authMiddleware, roleRoutes); // Usa middleware de empresa
app.use('/api/gorjeta', authMiddleware, gorjetaRoutes); // Gorjetas de lavadores
app.use('/api/conferencia-localiza', authMiddleware, localizaConferenciaRoutes); // Conferência com o portal da Localiza
app.use('/api/hub/solicitacoes', userAuthMiddleware, apenasDono, solicitacoesHubRoutes); // fila Localiza — config da conta (só o dono)
app.use('/api/hub', userAuthMiddleware, hubRoutes);
app.use('/api/subaccount', userAuthMiddleware, subaccountRoutes);
app.use('/api/dp', userAuthMiddleware, dataPointRoutes);
app.use('/api/contas-pagar', authMiddleware, contasPagarRoutes); // Contas a pagar (Lina Wash e Lina Center, empresa scoped)
app.use('/api/lc', authMiddleware, linaCenterRoutes); // Lina Center — sistema separado do ecossistema (empresa scoped)

// Bot Lina — setup/disconnect apenas LINA_OWNER; status qualquer token válido
import { setupWhatsapp, getWhatsappStatus, disconnectWhatsapp } from './controllers/whatsappController';
app.post('/api/whatsapp/setup', adminMiddleware, setupWhatsapp);
app.get('/api/whatsapp/status', userAuthMiddleware, getWhatsappStatus);
app.delete('/api/whatsapp/disconnect', adminMiddleware, disconnectWhatsapp);
// Demais rotas WhatsApp (empresa-scoped)
app.use('/api/whatsapp', authMiddleware, whatsappRoutes);
app.use('/api/whatsapp-empresa', empresaWaRoutes);
app.use('/api/ocr', userAuthMiddleware, ocrRoutes); // OCR de placa (apenas autenticação de usuário)
app.use('/api/email-regras', userAuthMiddleware, emailRegraRoutes); // Regras de leitura de email (config global)
// Automação de email por empresa: plano Premium (lina_whatsapp) + permissão de cargo nas rotas
app.use('/api/email-automacao', authMiddleware, requireFeatureEmpresa('lina_whatsapp'), emailAutomacaoRoutes);
app.use('/api/solicitacoes', authMiddleware, solicitacoesPortalRoutes); // fila Localiza — portal

// Rota de saúde
// `commit` vem das variáveis que o Railway injeta no build — serve para conferir
// QUAL versão está de fato no ar (deploys ficam bloqueados 9h–21h BRT no free
// tier, então nem todo push chega ao servidor na hora). Se um push cair bem na
// borda da janela de bloqueio, o deploy pode não disparar sozinho depois que
// ela libera — nesse caso, um novo commit (como este) força o redeploy.
// (Mais um caso: ef10b40 foi enviado às 13:48 BRT, dentro da janela bloqueada.)
// (E commit vazio NÃO serve: Railway pula por "No changes to watched files" — precisa tocar arquivo em backend/. Caso 94a2bfa/bf83146, 13/09.)
// (Deploy 17/11 04h: Railway parado em 1851456, sem acompanhamento fases 1-2 e acesso rapido da frota.)
// (Deploy 15/09 22h: correções de segurança do commit e6c4dad — push das 10h caiu na janela bloqueada.)
app.get('/health', (_req: express.Request, res: express.Response) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    deployedAt: process.env.RAILWAY_DEPLOYMENT_CREATED_AT ?? null,
    // Só diz SE a chave de criptografia das senhas de email está configurada — nunca o valor
    emailCredKey: chaveConfigurada(),
  });
});

// Tratamento de erros
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Corpo JSON malformado é erro do cliente (400), não falha do servidor: o
  // express.json() lança antes de qualquer rota, então caía no 500 genérico.
  if ((err as any)?.type === 'entity.parse.failed' || (err instanceof SyntaxError && (err as any)?.status === 400)) {
    return res.status(400).json({ error: 'Corpo da requisição inválido (JSON malformado)' });
  }
  console.error(err.stack);
  res.status(500).json({ error: 'Algo deu errado!' });
});

// Cron job para verificar assinaturas expiradas (1x ao dia às 03:00)
cron.schedule('0 3 * * *', () => {
  console.log(`[${new Date().toISOString()}] Verificando assinaturas expiradas...`);
  subscriptionService.checkExpiredSubscriptions();
}, {
  timezone: "America/Sao_Paulo"
});

// Cron job para verificar trials próximos de expirar (1x ao dia às 09:00)
cron.schedule('0 9 * * *', () => {
  console.log(`[${new Date().toISOString()}] Verificando trials próximos de expirar...`);
  subscriptionService.checkTrialExpirationWarnings();
}, {
  timezone: "America/Sao_Paulo"
});

// WhatsApp: Resumo diário às 20h (+ retries às 20:30 e 22:00 caso bot esteja offline)
cron.schedule('0 20 * * *',  () => { cronResumoDiario(); }, { timezone: "America/Sao_Paulo" });
cron.schedule('30 20 * * *', () => { cronResumoDiario(); }, { timezone: "America/Sao_Paulo" });
cron.schedule('0 22 * * *',  () => { cronResumoDiario(); }, { timezone: "America/Sao_Paulo" });

// Contas a pagar: lembrete às 08:00 (+ retries 09:30 e 11:00 se o bot estiver offline; dedup no banco)
cron.schedule('0 8 * * *',  () => { cronLembreteContasPagar(); }, { timezone: "America/Sao_Paulo" });
cron.schedule('30 9 * * *', () => { cronLembreteContasPagar(); }, { timezone: "America/Sao_Paulo" });
cron.schedule('0 11 * * *', () => { cronLembreteContasPagar(); }, { timezone: "America/Sao_Paulo" });

// WhatsApp: Resumo semanal aos sábados às 19h (+ retry às 19:30 caso bot esteja offline)
cron.schedule('0 19 * * 6',  () => { cronResumoSemanal(); }, { timezone: "America/Sao_Paulo" });
cron.schedule('30 19 * * 6', () => { cronResumoSemanal(); }, { timezone: "America/Sao_Paulo" });

// WhatsApp: Comissões em aberto aos sábados às 13h e 18h (+ retry 30 min depois; trava por horário no banco)
cron.schedule('0 13 * * 6',  () => { cronComissoesSabado('13h'); }, { timezone: "America/Sao_Paulo" });
cron.schedule('30 13 * * 6', () => { cronComissoesSabado('13h'); }, { timezone: "America/Sao_Paulo" });
cron.schedule('0 18 * * 6',  () => { cronComissoesSabado('18h'); }, { timezone: "America/Sao_Paulo" });
cron.schedule('30 18 * * 6', () => { cronComissoesSabado('18h'); }, { timezone: "America/Sao_Paulo" });

// WhatsApp: Alerta de caixa aberto às 21h
cron.schedule('0 21 * * *', () => {
  cronAlertaCaixaAberto();
}, { timezone: "America/Sao_Paulo" });

// Frota em 2 etapas: aviso de hora em hora (8h-21h) quando chegam pedidos de finalização novos
cron.schedule('0 8-21 * * *', () => { cronResumoFrotaPendente(); }, { timezone: "America/Sao_Paulo" });
// Acompanhamento do veículo: aviso de pronto + descarta link de ordem encerrada
cron.schedule('* * * * *', () => { cronAcompanhamento(); }, { timezone: "America/Sao_Paulo" });

// Conferência Localiza: depois de cada leitura do portal (robô do PC), avisa o que mudou
cron.schedule('*/5 * * * *', () => { cronAvisoConferencia(); }, { timezone: "America/Sao_Paulo" });

// WhatsApp: Ordens paradas há 1h+ (a cada 2 horas)
cron.schedule('0 */2 * * *', () => {
  cronOrdensParadas();
}, { timezone: "America/Sao_Paulo" });

// Fecha as levas de aviso da página do lavador que já esperaram o tempo configurado.
// De 10 em 10 min porque a janela padrão é de 30: um passo maior faria a "meia hora"
// virar uma hora na prática. A faixa 7h-22h é o expediente — ordem lançada de madrugada
// espera o dia começar em vez de acordar alguém.
cron.schedule('*/10 7-22 * * *', () => {
  flushAvisosPendentes().catch(e => console.error('[lav-aviso] cron:', e));
}, { timezone: "America/Sao_Paulo" });

// Data Point: lembrete gentil de ponto + encerramento do turno que ficou aberto.
// A cada 30 min porque os horários são relativos à jornada de cada empresa; a janela
// 6h-22h evita acordar o banco de madrugada à toa.
cron.schedule('*/30 6-22 * * *', () => {
  rodarPontoPendente().catch(e => console.error('[dp-ponto] cron:', e));
}, { timezone: "America/Sao_Paulo" });

// Data Point: lembra o funcionário de conferir e assinar o espelho do mês anterior.
// 10h da manhã: cedo o bastante pra ver no começo do expediente, tarde o bastante
// pra não chegar junto com o despertador.
cron.schedule('0 10 * * *', () => {
  rodarLembretesAssinatura().catch(e => console.error('[dp-assinatura] cron:', e));
}, { timezone: "America/Sao_Paulo" });

// Data Point: horas do banco perto de vencer (segunda, 9h). Semanal porque o prazo é
// de meses — alerta diário sobre isso vira ruído e some.
cron.schedule('0 9 * * 1', () => {
  rodarAvisoVencimentoBanco().catch(e => console.error('[dp-banco] cron:', e));
}, { timezone: "America/Sao_Paulo" });

// Data Point: fecha o ciclo de 30 dias do banco de horas de quem venceu hoje (1x ao dia às 02:00)
cron.schedule('0 2 * * *', () => {
  console.log(`[${new Date().toISOString()}] Fechando banco de horas...`);
  fecharBancoHorasDiario();
}, { timezone: "America/Sao_Paulo" });

// Automação de email: lê as caixas dos clientes aqui no servidor (a chave das senhas
// nunca sai daqui) e enfileira o que casar com uma regra para o bot enviar.
iniciarEmailAutomacaoPoller();


// Iniciar servidor com aguardo do banco de dados
async function startServer() {
  try {
    // Aguardar banco de dados estar pronto
    await waitForDatabase();

    // Iniciar servidor
    app.listen(PORT, () => {
      console.log(`🚀 Servidor Lina X rodando na porta ${PORT}`);
      console.log(`📊 Health check: http://localhost:${PORT}/health`);
      console.log('🕒 Agendador de finalização de ordens ativado para rodar a cada 15 minutos.');
    });
  } catch (error) {
    console.error('❌ Erro ao iniciar servidor:', error);
    process.exit(1);
  }
}

startServer();
