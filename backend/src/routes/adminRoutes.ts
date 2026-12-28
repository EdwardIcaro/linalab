import { Router } from 'express';
import { listarMensagens } from '../controllers/mensagemLogController';
import {
  getGlobalStats,
  listCompanies,
  getCompanyDetails,
  getRiskAlerts,
  getEngagement,
  toggleCompanyStatus,
  clearCache,
} from '../controllers/adminController';
import {
  salvarTelefoneAdmin,
  obterConfigWhatsapp,
  removerTelefoneAdmin,
  aprovarReset,
  rejeitarReset,
  listarTentativasReset,
} from '../controllers/recuperacaoSenhaController';
import {
  listarContas,
  detalharConta,
  atualizarCredenciais,
  gerarLinkReset,
  impersonarConta,
  renomearEmpresa,
  definirSistemaEmpresa,
  estenderAssinatura,
} from '../controllers/ownerContasController';
import { obterNovidades, enviarNovidade } from '../controllers/novidadesController';

const router: Router = Router();

/**
 * Admin Routes
 * All routes are protected by adminMiddleware in index.ts
 * Only users with LINA_OWNER role can access these endpoints
 */

// Global platform statistics
router.get('/stats', getGlobalStats);

// Company management
router.get('/empresas', listCompanies);
router.get('/empresas/:id/details', getCompanyDetails);
router.patch('/empresas/:id/toggle-status', toggleCompanyStatus);
router.patch('/empresas/:id', renomearEmpresa);
router.put('/empresas/:id/sistemas/:sistema', definirSistemaEmpresa);

// Painel owner — contas (acesso, senha, entrar como, assinaturas)
router.get('/contas', listarContas);
router.get('/contas/:id', detalharConta);
router.post('/contas/assinaturas/:id/estender', estenderAssinatura);
router.patch('/usuarios/:id', atualizarCredenciais);
router.post('/usuarios/:id/link-reset', gerarLinkReset);
router.post('/impersonate/:id', impersonarConta);

// Risk and engagement metrics
router.get('/alerts', getRiskAlerts);
router.get('/engagement', getEngagement);

// Cache management
router.delete('/cache', clearCache);

// ========== NOTIFICAÇÕES E RECUPERAÇÃO DE SENHA ==========

// WhatsApp do admin
router.post('/whatsapp-telefone', salvarTelefoneAdmin);
// GET /confirmar-whatsapp-telefone é registrado PÚBLICO em index.ts (link do celular
// não tem JWT); não pode ficar aqui sob adminMiddleware.
router.get('/config/whatsapp', obterConfigWhatsapp);
router.delete('/whatsapp-telefone', removerTelefoneAdmin);

// Aprovação/rejeição de reset de senha
// Log de mensagens enviadas pelo bot (Lina + WhatsApp das empresas)
router.get('/mensagens', listarMensagens);

// Novidades: texto pronto de função nova → cargos/pessoas escolhidos (fila do bot)
router.get('/novidades', obterNovidades);
router.post('/novidades/enviar', enviarNovidade);

router.get('/resetar-senha/tentativas', listarTentativasReset);
router.post('/resetar-senha/aprovar', aprovarReset);
router.post('/resetar-senha/rejeitar', rejeitarReset);

export default router;
