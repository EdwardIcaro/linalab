import { Router } from 'express';
import { requirePermission } from '../middlewares/permissionMiddleware';
import {
  obterConferencia, resumoConferencia, pedirConferencia, resolverPendencia, desfazerResolucao,
} from '../controllers/localizaConferenciaController';

const router: Router = Router();

// Conferência é faturamento: dono sempre passa; subconta precisa de ver_financeiro
router.use(requirePermission('ver_financeiro'));

router.get('/', obterConferencia);
router.get('/resumo', resumoConferencia);
router.post('/conferir', pedirConferencia);
router.post('/resolver', resolverPendencia);
router.post('/desfazer', desfazerResolucao);

export default router;
