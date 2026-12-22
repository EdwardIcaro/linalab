import { Request, Response } from 'express';
import { dividirEmCentavos, arredondarCentavos } from '../utils/dividirCentavos';
import { ErroPublico } from '../utils/erroPublico';
import { Prisma, OrdemServico, PrismaClient } from '@prisma/client';
import prisma from '../db';
import { createNotification } from '../services/notificationService';
import { notifyNovaOrdem, notifyOrdemFinalizada, notifyOrdemCancelada, notifyClienteVip, notifyLavadorNovaOrdem } from '../services/whatsappNotificationService';
import { validateCreateOrder, validateFinalizarOrdem, validateUpdateOrder } from '../utils/validate';
import { gerarQrPixAvulso } from '../services/pixService';
import { getDateRangeBRT } from '../utils/dateUtils';
import { hasPermission } from '../middlewares/permissionMiddleware';
import { avisarSeDuplicadaNaRede } from '../services/ordemDuplicadaRede';
import { clientesFrota, frotaDuplaAtiva, nomeReservadoFrota, MSG_NOME_FROTA } from './ordemEdicaoController';
import { agendarLinkAoCriar, descartarPendentes } from '../services/acompanhamentoService';
import { acharVeiculoPorPlaca, corrigirVeiculoDaPlaca, normalizarPlaca, registrarConfirmacao, Correcao } from '../services/veiculoPlaca';


interface EmpresaRequest extends Request {
  empresaId?: string;
}

interface OrdemItemInput {
  tipo: 'SERVICO' | 'ADICIONAL';
  itemId: string;
  quantidade: number;
}

function formatOrderWithLavadores(order: any) {
  if (!order) return order;
  const ordemLavadores = order.ordemLavadores || [];
  const lavadores = ordemLavadores.map((relation: any) => ({
    id: relation.lavadorId,
    nome: relation.lavador?.nome || null
  }));
  const lavadorIds = lavadores.map((l: any) => l.id);
  const formatted = {
    ...order,
    lavadores,
    lavadorIds
  };
  delete formatted.ordemLavadores;
  return formatted;
}

/**
 * Criar nova ordem de serviço
 * Agora, esta função também pode criar um cliente e/ou veículo se eles não existirem.
 */
export const createOrdem = async (req: EmpresaRequest, res: Response) => {
  const empresaId = req.empresaId!;
  if (!empresaId) {
    return res.status(401).json({ error: 'Empresa não autenticada' });
  }

  // SECURITY: Validate and sanitize input data
  const validation = validateCreateOrder(req.body);
  if (!validation.isValid) {
    return res.status(400).json({
      error: 'Dados inválidos para criar ordem',
      details: validation.errors,
      code: 'VALIDATION_ERROR'
    });
  }

  // Use sanitized data instead of raw req.body
  const {
    clienteId, novoCliente, veiculoId, novoVeiculo, atualizarVeiculo,
    lavadorId, lavadorIds, itens, forcarCriacao, observacoes,
    tipoOrdem, itemAvulso, telefoneCliente
  } = validation.sanitizedData!;

  const isAvulso = tipoOrdem === 'AVULSO';

  if (!clienteId && novoCliente && nomeReservadoFrota(novoCliente.nome)) {
    return res.status(400).json({ error: MSG_NOME_FROTA, code: 'NOME_RESERVADO_FROTA' });
  }

    const extraLavadores = Array.from(new Set(
      (lavadorIds || []).filter((id: string | null | undefined): id is string => !!id && id !== lavadorId)
    ));
  const normalizedLavadorIds = lavadorId ? [lavadorId, ...extraLavadores] : extraLavadores;
  const primaryLavadorId = normalizedLavadorIds[0] || null;

  // Modelo confirmado na tela da ordem: vai para o histórico da placa depois do commit
  let correcaoVeiculo: Correcao | null = null;
  // Telefone digitado na tela da ordem para um cliente JÁ cadastrado (antes só cliente novo gravava — 26/11/2026)
  let telefoneSalvo: 'salvo' | 'duplicado' | null = null;
  try {
    // Utiliza uma transação para garantir a atomicidade da operação
    // Aumenta timeout para 30 segundos (padrão é 5s) - transação tem múltiplas queries
    const ordem = await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
      let finalClienteId: string | undefined = clienteId;
      let finalVeiculoId: string | undefined = veiculoId;

      // 1. Determina o ID do cliente: usa o existente ou cria um novo.
      if (!finalClienteId && novoCliente) {
        const nomeCliente = novoCliente.nome?.trim() || 'N/A';
        // Primeiro, tenta encontrar um cliente existente com o mesmo nome e telefone
        let clienteExistente = await tx.cliente.findFirst({
          where: {
            nome: nomeCliente,
            telefone: novoCliente.telefone || null,
            empresaId: empresaId,
          },
        });

        if (clienteExistente) {
          finalClienteId = clienteExistente.id;
        } else {
          // Se não encontrar, cria um novo cliente
          const clienteCriado = await tx.cliente.create({
            data: {
              nome: nomeCliente,
              telefone: novoCliente.telefone,
              empresaId,
            },
          });
          finalClienteId = clienteCriado.id;
        }
      }

      // 1b. Cliente já cadastrado + telefone digitado na tela: grava no cadastro (frota não muda por aqui)
      const foneDigitos = typeof telefoneCliente === 'string' ? telefoneCliente.replace(/\D/g, '') : '';
      if (clienteId && foneDigitos.length >= 10 && foneDigitos.length <= 13) {
        const atual = await tx.cliente.findFirst({ where: { id: clienteId, empresaId }, select: { nome: true, telefone: true } });
        if (atual && !nomeReservadoFrota(atual.nome) && (atual.telefone || '').replace(/\D/g, '') !== foneDigitos) {
          const fone = String(telefoneCliente).trim().slice(0, 25);
          const outro = await tx.cliente.findFirst({ where: { empresaId, id: { not: clienteId }, telefone: fone }, select: { id: true } });
          if (outro) telefoneSalvo = 'duplicado';
          else { await tx.cliente.update({ where: { id: clienteId }, data: { telefone: fone } }); telefoneSalvo = 'salvo'; }
        }
      }

      // 2. Cria o veículo se for novo
      if (novoVeiculo && novoVeiculo.placa) {
        // Primeiro, tenta encontrar um veículo com a mesma placa (em qualquer grafia, na rede toda)
        const veiculoExistente = await acharVeiculoPorPlaca(tx, novoVeiculo.placa);

        if (veiculoExistente) {
          finalVeiculoId = veiculoExistente.id;
          // Quem está na frente do carro digitou modelo/cor: vale para todas as empresas
          correcaoVeiculo = await corrigirVeiculoDaPlaca(tx, novoVeiculo.placa, { modelo: novoVeiculo.modelo, cor: novoVeiculo.cor });
        } else {
          // Se não encontrar, cria um novo veículo
          const veiculoCriado = await tx.veiculo.create({
            data: {
              placa: normalizarPlaca(novoVeiculo.placa),
              modelo: novoVeiculo.modelo,
              cor: novoVeiculo.cor,
              tipoVeiculo: novoVeiculo.tipoVeiculo || null,
              subtipoVeiculo: novoVeiculo.subtipoVeiculo || null,
              clienteId: finalClienteId!,
            },
            include: {
              // Inclui o cliente para garantir que os dados retornados estejam completos
              cliente: true
            }
          });
          finalVeiculoId = veiculoCriado.id;
        }
      } else if (finalVeiculoId && atualizarVeiculo && !isAvulso) {
        // Veículo escolhido na busca, com modelo/cor corrigidos na tela da ordem
        const v = await tx.veiculo.findUnique({ where: { id: finalVeiculoId }, select: { placa: true } });
        if (v) correcaoVeiculo = await corrigirVeiculoDaPlaca(tx, v.placa, { modelo: atualizarVeiculo.modelo, cor: atualizarVeiculo.cor });
      }

      // 3. Verifica se já existe uma ordem ativa para o veículo
      // (não se aplica a ordens avulsas, que não têm veículo)
      if (!forcarCriacao && !isAvulso && finalVeiculoId) {
        const ordemAtiva = await tx.ordemServico.findFirst({
          where: {
            veiculoId: finalVeiculoId,
            empresaId,
                        status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any },
          },
        });

        if (ordemAtiva) {
          // Lança um erro para abortar a transação
          throw { code: 'ACTIVE_ORDER_EXISTS' };
        }
      }

      // ✅ OTIMIZAÇÃO: Calcula o valor total e prepara os itens da ordem
      // Busca todos os serviços e adicionais em uma única query ao invés de uma por item
      let calculatedValorTotal = 0;

      // Separar IDs de serviços e adicionais (ignora itens avulsos sem itemId)
      const servicoIds = itens
        .filter((item: any) => item.tipo === 'SERVICO' && item.itemId)
        .map((item: any) => item.itemId);
      const adicionalIds = itens
        .filter((item: any) => item.tipo === 'ADICIONAL' && item.itemId)
        .map((item: any) => item.itemId);

      // Buscar todos de uma vez (paralelo)
      const [servicos, adicionais] = await Promise.all([
        servicoIds.length > 0
          ? tx.servico.findMany({ where: { id: { in: servicoIds } } })
          : Promise.resolve([]),
        adicionalIds.length > 0
          ? tx.adicional.findMany({ where: { id: { in: adicionalIds } } })
          : Promise.resolve([])
      ]);

      // Criar mapa para lookup rápido
      const servicoMap = new Map(servicos.map(s => [s.id, s]));
      const adicionalMap = new Map(adicionais.map(a => [a.id, a]));

      // Preparar items com lookup do mapa
      const ordemItemsData = itens.map((item: any) => {
        let precoUnit = 0;
        let itemData;

        // Item avulso "na hora": sem itemId, preço e nome informados manualmente
        const isCustom = !item.itemId && (item.nomeCustom != null || item.precoManual != null);
        if (isCustom) {
          precoUnit = Number(item.precoManual) || 0;
          const subtotal = precoUnit * item.quantidade;
          calculatedValorTotal += subtotal;
          return {
            tipo: 'SERVICO',
            quantidade: item.quantidade,
            precoUnit,
            subtotal,
            servicoId: null,
            nomeCustom: String(item.nomeCustom || '').trim() || 'Serviço avulso',
          };
        }

        if (item.tipo === 'SERVICO') {
          const servico = servicoMap.get(item.itemId);
          if (!servico) {
            throw new ErroPublico(`Serviço com ID ${item.itemId} não encontrado.`);
          }
          precoUnit = servico.preco;
          const subtotal = precoUnit * item.quantidade;
          calculatedValorTotal += subtotal;
          itemData = {
            tipo: 'SERVICO',
            quantidade: item.quantidade,
            precoUnit,
            subtotal,
            servicoId: item.itemId
          };
        } else if (item.tipo === 'ADICIONAL') {
          const adicional = adicionalMap.get(item.itemId);
          if (!adicional) {
            throw new ErroPublico(`Adicional com ID ${item.itemId} não encontrado.`);
          }
          precoUnit = adicional.preco;
          const subtotal = precoUnit * item.quantidade;
          calculatedValorTotal += subtotal;
          itemData = {
            tipo: 'ADICIONAL',
            quantidade: item.quantidade,
            precoUnit,
            subtotal,
            adicionalId: item.itemId
          };
        } else {
          throw new ErroPublico(`Tipo de item desconhecido: ${item.tipo}`);
        }

        return itemData;
      });

      // Add a final validation check before creating the order
      // Ordem avulsa exige apenas cliente; ordem de veículo exige cliente + veículo.
      if (!finalClienteId) {
        throw new ErroPublico("ID do cliente não pôde ser determinado.");
      }
      if (!isAvulso && !finalVeiculoId) {
        throw new ErroPublico("ID do veículo não pôde ser determinado.");
      }

      // ✅ OTIMIZAÇÃO: Paralelizar lookups dos lavadores e número da ordem
      const [lavadoresData, ultimaOrdem] = await Promise.all([
        normalizedLavadorIds.length > 0
          ? tx.lavador.findMany({ where: { id: { in: normalizedLavadorIds } }, select: { id: true, comissao: true, baseComissao: true, tipoRemuneracao: true } })
          : Promise.resolve([]),
        tx.ordemServico.findFirst({
          where: { empresaId },
          orderBy: { numeroOrdem: 'desc' },
          select: { numeroOrdem: true },
        })
      ]);

      // Mapa lavadorId → % de comissão individual
      const comissaoMap    = new Map(lavadoresData.map((l: any) => [l.id, l.comissao]));
      const baseComissaoMap = new Map(lavadoresData.map((l: any) => [l.id, l.baseComissao ?? 'OS']));
      const tipoRemuneracaoMap = new Map(lavadoresData.map((l: any) => [l.id, l.tipoRemuneracao]));

      // 5. Calcular comissão item a item:
      // - Se o serviço tem comissaoPercentual definida, usa essa % para aquele item
      // - Caso contrário, usa a % padrão do lavador
      // - Exceção: lavador SALARIO_COMISSAO sempre usa a % pessoal dele, nunca o
      //   override do serviço (esse override é pensado pra incentivar lavador
      //   só-comissão; quem já tem salário fixo não deve herdar a % do serviço)
      // - A % de cada lavador é dividida pelo número de lavadores (divisão proporcional)
      // - baseComissao='OS' → calcula sobre todos os itens (serviço + adicionais)
      // - baseComissao='ADICIONAL' → calcula apenas sobre itens do tipo ADICIONAL
      const numLavadores = Math.max(normalizedLavadorIds.length, 1);
      const calcGanhoPorLavador = (lavadorComissaoDefault: number, base: string = 'OS', tipoRemuneracao: string = 'COMISSAO'): number => {
        return ordemItemsData.reduce((sum: number, item: any) => {
          if (base === 'ADICIONAL' && item.tipo !== 'ADICIONAL') return sum;
          let percentual = lavadorComissaoDefault;
          if (item.tipo === 'SERVICO' && item.servicoId && tipoRemuneracao !== 'SALARIO_COMISSAO') {
            const servico = servicoMap.get(item.servicoId);
            if ((servico as any)?.comissaoPercentual != null) {
              percentual = (servico as any).comissaoPercentual;
            }
          }
          return sum + item.subtotal * ((percentual / numLavadores) / 100);
        }, 0);
      };

      const comissaoCalculada = normalizedLavadorIds.reduce((sum, id) => {
        return sum + calcGanhoPorLavador(comissaoMap.get(id) || 0, 'OS', tipoRemuneracaoMap.get(id));
      }, 0);

      // 6. Gerar o número da ordem
      const proximoNumeroOrdem = (ultimaOrdem?.numeroOrdem || 0) + 1;

      // 7. Cria a ordem de serviço
      const novaOrdem = await tx.ordemServico.create({
        data: {
          numeroOrdem: proximoNumeroOrdem,
          empresaId,
          clienteId: finalClienteId,
          veiculoId: isAvulso ? null : finalVeiculoId,
          lavadorId: primaryLavadorId,
          tipoOrdem: (isAvulso ? 'AVULSO' : 'VEICULO') as any,
          itemAvulso: isAvulso ? (itemAvulso || null) : null,
          valorTotal: calculatedValorTotal,
          comissao: arredondarCentavos(comissaoCalculada), // A comissão é calculada, mas só é "devida" ao finalizar
          status: primaryLavadorId ? 'EM_ANDAMENTO' : 'PENDENTE' as any,
          observacoes: observacoes,
          items: { create: ordemItemsData.filter(Boolean) as any },
        },
      });

      if (normalizedLavadorIds.length > 0) {
        // Partes em centavos exatos: a soma bate com o total (o centavo que sobra vai para um deles)
        const ganhosCriacao = dividirEmCentavos(normalizedLavadorIds.map(lavadorIdValue =>
          calcGanhoPorLavador(comissaoMap.get(lavadorIdValue) || 0, baseComissaoMap.get(lavadorIdValue) || 'OS', tipoRemuneracaoMap.get(lavadorIdValue))
        ));
        await tx.ordemServicoLavador.createMany({
          data: normalizedLavadorIds.map((lavadorIdValue, i) => ({
            ordemId: novaOrdem.id,
            lavadorId: lavadorIdValue,
            ganho: ganhosCriacao[i]
          }))
        });
      }

      // ✅ OTIMIZAÇÃO: Usar select() ao invés de include() para apenas campos necessários
      const ordemComLavadores = await tx.ordemServico.findUnique({
        where: { id: novaOrdem.id },
        select: {
          id: true,
          numeroOrdem: true,
          empresaId: true,
          clienteId: true,
          veiculoId: true,
          lavadorId: true,
          valorTotal: true,
          comissao: true,
          status: true,
          observacoes: true,
          createdAt: true,
          updatedAt: true,
          cliente: {
            select: { id: true, nome: true, telefone: true, email: true, empresaId: true }
          },
          veiculo: {
            select: { id: true, placa: true, modelo: true, cor: true, ano: true, clienteId: true }
          },
          lavador: {
            select: { id: true, nome: true, comissao: true, ativo: true, empresaId: true }
          },
          items: {
            select: {
              id: true,
              tipo: true,
              quantidade: true,
              precoUnit: true,
              subtotal: true,
              ordemId: true,
              servicoId: true,
              adicionalId: true,
              servico: {
                select: { id: true, nome: true, descricao: true, preco: true }
              },
              adicional: {
                select: { id: true, nome: true, descricao: true, preco: true }
              }
            }
          },
          ordemLavadores: {
            select: {
              ordemId: true,
              lavadorId: true,
              lavador: {
                select: { id: true, nome: true, comissao: true, ativo: true, empresaId: true }
              }
            }
          }
        }
      });

      return ordemComLavadores!;
      },
      {
        timeout: 30000 // 30 segundos - transação tem múltiplas queries consecutivas
      }
    );
    const ordemFinal = formatOrderWithLavadores(ordem);
    if (correcaoVeiculo) await registrarConfirmacao(correcaoVeiculo, { empresaId, nome: (req as any).usuarioNome, origem: 'nova_ordem' });

    // ✅ Enviar resposta SEM BLOQUEAR
    res.status(201).json({ message: 'Ordem de serviço criada com sucesso!', ordem: ordemFinal, telefoneCliente: telefoneSalvo });

    // ✅ OTIMIZAÇÃO: Enviar notificação em background (não bloqueia a resposta)
    setImmediate(async () => {
      agendarLinkAoCriar(ordem.id); // acompanhamento do veículo (link pelo WhatsApp da empresa)
      try {
        await createNotification({
          empresaId: empresaId,
          mensagem: `Nova ordem #${ordem.numeroOrdem} (${ordemFinal.cliente.nome}) foi criada.`,
          link: `ordens.html?id=${ordem.id}`,
          type: 'ordemCriada'
        });
      } catch (notificationError) {
        console.error('Erro ao criar notificação:', notificationError);
      }

      // Mesmo carro com ordem ativa em outra empresa da rede → admin decide qual cancelar
      avisarSeDuplicadaNaRede(empresaId, ordem.id, ordemFinal.veiculo?.placa).catch(() => {});

      // WhatsApp: notificar nova ordem
      const servicoNome = ordemFinal.items?.[0]?.servico?.nome ?? 'Serviço';
      notifyNovaOrdem(empresaId, {
        numeroOrdem: ordemFinal.numeroOrdem,
        clienteNome: ordemFinal.cliente.nome,
        placa: ordemFinal.veiculo?.placa ?? '',
        servico: servicoNome,
        valor: ordemFinal.valorTotal,
        lavadorNome: ordemFinal.lavador?.nome ?? null,
      }).catch(() => {});

      // WA: notificar lavador(es) atribuídos que uma nova ordem é deles (desativado por padrão).
      // A observação vai junto — quem decide se isso vira mensagem por ordem, aviso agrupado
      // ou silêncio é a configuração da empresa, dentro da função.
      notifyLavadorNovaOrdem(empresaId, normalizedLavadorIds, {
        numeroOrdem: ordemFinal.numeroOrdem,
        clienteNome: ordemFinal.cliente.nome,
        placa: ordemFinal.veiculo?.placa ?? '',
        servico: servicoNome,
        valor: ordemFinal.valorTotal,
        observacao: ordemFinal.observacoes,
      }).catch(() => {});

      // WhatsApp: notificar cliente VIP (10ª visita em diante)
      try {
        const totalVisitas = await prisma.ordemServico.count({
          where: { clienteId: ordemFinal.clienteId, empresaId, status: { not: 'CANCELADO' } },
        });
        if (totalVisitas >= 10 && totalVisitas % 5 === 0) {
          const gastoTotal = await prisma.ordemServico.aggregate({
            where: { clienteId: ordemFinal.clienteId, empresaId, status: 'FINALIZADO' },
            _sum: { valorTotal: true },
          });
          notifyClienteVip(empresaId, {
            clienteNome: ordemFinal.cliente.nome,
            placa: ordemFinal.veiculo?.placa ?? '',
            totalVisitas,
            gastoTotal: gastoTotal._sum.valorTotal ?? 0,
          }).catch(() => {});
        }
      } catch { /* fire-and-forget */ }
    });
  } catch (error: any) {
    if (error.code === 'ACTIVE_ORDER_EXISTS') {
      return res.status(409).json({
        error: 'Já existe uma ordem de serviço ativa para este veículo.',
        code: 'ACTIVE_ORDER_EXISTS',
      });
    }
    console.error('Erro detalhado ao criar ordem de serviço:', error);
    res.status(500).json({
        error: 'Erro interno do servidor ao criar ordem.',
        ...(error instanceof ErroPublico ? { details: error.message } : {})
    });
  }
};

/**
 * Listar ordens de serviço da empresa
 * ✅ OTIMIZADO: Usa select ao invés de include, Promise.all() para queries independentes
 */
export const getOrdens = async (req: EmpresaRequest, res: Response) => {
  try {
    const {
      page: pageQuery,
      limit: limitQuery,
      search,
      status,
      clienteId,
      lavadorId,
      dataInicio,
      dataFim,
      metodoPagamento,
      tipo,
    } = req.query;

    const page = Number(pageQuery) || 1;
    const limit = Number(limitQuery) || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.OrdemServicoWhereInput = {
      empresaId: req.empresaId,
    };

    // ✅ OTIMIZAÇÃO: Se há search, primeiro busca na tabela de clientes/veiculos
    // Isso evita JOINs complexos na query principal
    let clienteIds: string[] = [];
    let veiculoIds: string[] = [];

    if (search) {
      const searchString = search as string;

      // Busca paralela em clientes e veiculos
      const [clientesEncontrados, veiculosEncontrados] = await Promise.all([
        prisma.cliente.findMany({
          where: {
            empresaId: req.empresaId,
            nome: { contains: searchString, mode: 'insensitive' }
          },
          select: { id: true },
          take: 100
        }),
        prisma.veiculo.findMany({
          where: {
            placa: { contains: searchString, mode: 'insensitive' }
          },
          select: { id: true },
          take: 100
        })
      ]);

      clienteIds = clientesEncontrados.map(c => c.id);
      veiculoIds = veiculosEncontrados.map(v => v.id);

      // Se encontrou resultados, adiciona ao filtro
      if (clienteIds.length > 0 || veiculoIds.length > 0) {
        where.OR = [
          ...(clienteIds.length > 0 ? [{ clienteId: { in: clienteIds } }] : []),
          ...(veiculoIds.length > 0 ? [{ veiculoId: { in: veiculoIds } }] : [])
        ];
      } else {
        // Nenhum cliente ou veículo encontrado, retorna vazio
        return res.json({
          ordens: [],
          pagination: {
            page,
            limit,
            total: 0,
            pages: 0
          }
        });
      }
    }

    if (status) {
      const statusString = status as string;
      if (statusString === 'ACTIVE') {
        where.status = { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any };
      } else if (statusString.includes(',')) {
        where.status = { in: statusString.split(',') as any };
      } else {
        where.status = statusString as any;
      }
    }

    if (clienteId) {
      where.clienteId = clienteId as string;
    }

    if (lavadorId) {
      const washerFilterId = lavadorId as string;
      const washerFilterCondition: Prisma.OrdemServicoWhereInput = {
        OR: [
          { lavadorId: washerFilterId },
          { ordemLavadores: { some: { lavadorId: washerFilterId } } }
        ]
      };
      const existingAnd = Array.isArray(where.AND)
        ? [...where.AND]
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...existingAnd, washerFilterCondition];
    }

    if (dataInicio && dataFim && dataInicio !== 'null' && dataFim !== 'null') {
      const start = new Date(dataInicio as string);
      start.setUTCHours(0, 0, 0, 0);

      const end = new Date(dataFim as string);
      end.setUTCHours(23, 59, 59, 999);
      end.setDate(end.getDate() + 1);

      const range = { gte: start, lte: end };

      // historico filtra por dataFim (quando o serviço foi concluído)
      // demais contextos filtram por createdAt (quando a ordem foi criada)
      if (tipo === 'historico') {
        where.dataFim = range;
      } else {
        where.createdAt = range;
      }
    }

    // ✅ OTIMIZAÇÃO: Filtro de metodoPagamento também busca as IDs primeiro
    if (metodoPagamento) {
      const pagamentosEncontrados = await prisma.pagamento.findMany({
        where: {
          empresaId: req.empresaId,
          metodo: metodoPagamento as any
        },
        distinct: ['ordemId'],
        select: { ordemId: true },
        take: 10000
      });

      const ordemIds = pagamentosEncontrados.map(p => p.ordemId);

      if (ordemIds.length === 0) {
        return res.json({
          ordens: [],
          pagination: {
            page,
            limit,
            total: 0,
            pages: 0
          }
        });
      }

      // Adiciona ao filtro
      if (where.AND && Array.isArray(where.AND)) {
        where.AND.push({ id: { in: ordemIds } });
      } else if (where.AND) {
        where.AND = [where.AND, { id: { in: ordemIds } }];
      } else {
        where.id = { in: ordemIds };
      }
    }

    // Frota em 2 etapas: quem não confirma não vê mais a ordem que já mandou finalizar
    if (!(await hasPermission(req, 'confirmar_frota'))) where.frotaPedido = { equals: Prisma.DbNull };

    // ✅ OTIMIZAÇÃO: Usar select ao invés de include para melhor performance
    const [ordens, total] = await Promise.all([
      prisma.ordemServico.findMany({
        where,
        select: {
          id: true,
          numeroOrdem: true,
          status: true,
          tipoOrdem: true,
          itemAvulso: true,
          createdAt: true,
          updatedAt: true,
          dataFim: true,
          valorTotal: true,
          comissao: true,
          observacoes: true,
          frotaPedido: true,
          frotaDevolvida: true,
          // Cliente - apenas campos necessários
          cliente: {
            select: {
              id: true,
              nome: true,
              telefone: true
            }
          },
          // Veículo - apenas campos necessários
          veiculo: {
            select: {
              id: true,
              placa: true,
              modelo: true,
              cor: true
            }
          },
          // Lavador principal
          lavador: {
            select: {
              id: true,
              nome: true,
              comissao: true
            }
          },
          // Items - otimizado
          items: {
            select: {
              id: true,
              quantidade: true,
              precoUnit: true,
              nomeCustom: true,
              servico: {
                select: {
                  id: true,
                  nome: true
                }
              },
              adicional: {
                select: {
                  id: true,
                  nome: true
                }
              }
            }
          },
          // OrdemLavadores - otimizado
          ordemLavadores: {
            select: {
              lavadorId: true,
              lavador: {
                select: {
                  id: true,
                  nome: true
                }
              }
            }
          },
          // Pagamentos - apenas o essencial
          pagamentos: {
            select: {
              id: true,
              status: true,
              valor: true,
              metodo: true,
              pagoEm: true,
              createdAt: true
            },
            orderBy: {
              createdAt: 'asc'
            }
          }
        },
        orderBy: {
          createdAt: 'desc'
        },
        skip,
        take: Number(limit)
      }),
      // ✅ Count rodando em paralelo (com índice otimizado)
      prisma.ordemServico.count({ where })
    ]);

    // frota: ordem do cliente vinculado (Localiza) — a tela pinta a borda de verde
    const frotaIds = await clientesFrota(req.empresaId!).catch(() => new Set<string>());
    const enrichedOrders = ordens.map((order: any) => ({ ...formatOrderWithLavadores(order), frota: frotaIds.has(order.clienteId ?? order.cliente?.id) }));
    const result = {
      ordens: enrichedOrders,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit))
      }
    };

    res.json(result);
  } catch (error) {
    console.error('Erro ao listar ordens de serviço:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
};

/**
 * Buscar ordem de serviço por ID
 */
export const getOrdemById = async (req: EmpresaRequest, res: Response) => {
  try {
    const { id } = req.params as { id: string };

    // ✅ OTIMIZAÇÃO: Usar select ao invés de include para evitar N+1 queries
    const ordem = await prisma.ordemServico.findFirst({
      where: {
        id,
        empresaId: req.empresaId
      },
      select: {
        id: true,
        numeroOrdem: true,
        status: true,
        tipoOrdem: true,
        itemAvulso: true,
        createdAt: true,
        updatedAt: true,
        dataFim: true,
        valorTotal: true,
        comissao: true,
        observacoes: true,
        pago: true,
        // Cliente - apenas campos necessários
        cliente: {
          select: {
            id: true,
            nome: true,
            telefone: true,
            email: true
          }
        },
        // Veículo - apenas campos necessários
        veiculo: {
          select: {
            id: true,
            placa: true,
            modelo: true,
            cor: true,
            ano: true
          }
        },
        // Lavador principal
        lavador: {
          select: {
            id: true,
            nome: true,
            comissao: true
          }
        },
        // Items - otimizado com select
        items: {
          select: {
            id: true,
            tipo: true,
            quantidade: true,
            precoUnit: true,
            subtotal: true,
            nomeCustom: true,
            servico: {
              select: {
                id: true,
                nome: true
              }
            },
            adicional: {
              select: {
                id: true,
                nome: true
              }
            }
          }
        },
        // OrdemLavadores - otimizado com select
        ordemLavadores: {
          select: {
            lavadorId: true,
            lavador: {
              select: {
                id: true,
                nome: true
              }
            }
          }
        },
        // Pagamentos - otimizado
        pagamentos: {
          select: {
            id: true,
            status: true,
            valor: true,
            metodo: true,
            pagoEm: true,
            createdAt: true
          },
          orderBy: {
            createdAt: 'asc'
          }
        }
      }
    });
    if (!ordem) {
      return res.status(404).json({ error: 'Ordem de serviço não encontrada' });
    }

    const frotaIds = await clientesFrota(req.empresaId!).catch(() => new Set<string>());
    res.json({ ...formatOrderWithLavadores(ordem), frota: frotaIds.has((ordem as any).clienteId ?? (ordem as any).cliente?.id) });
  } catch (error) {
    console.error('Erro ao buscar ordem de serviço:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
};

/**
 * Atualizar ordem de serviço
 */
export const updateOrdem = async (req: EmpresaRequest, res: Response) => {
  const validation = validateUpdateOrder(req.body);
  if (!validation.isValid) {
    return res.status(400).json({
      error: 'Dados inválidos para atualizar ordem',
      details: validation.errors,
      code: 'VALIDATION_ERROR'
    });
  }

  try {
    // Editar ordem FINALIZADA/CANCELADA exige permissão específica (supervisor)
    const { id: ordemIdCheck } = req.params as { id: string };
    const atual = await prisma.ordemServico.findFirst({
      where: { id: ordemIdCheck, empresaId: req.empresaId },
      select: { status: true },
    });
    if (atual && (atual.status === 'FINALIZADO' || atual.status === 'CANCELADO')) {
      if (!(await hasPermission(req, 'editar_ordem_finalizada'))) {
        return res.status(403).json({
          error: 'Sem permissão para editar uma ordem finalizada.',
          code: 'FORBIDDEN',
        });
      }
    }

    const updatedOrdemResultRaw = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const { id } = req.params as { id: string };
      const { status, lavadorId, lavadorIds, observacoes, itens } = validation.sanitizedData!;

      const existingOrdem = await tx.ordemServico.findFirst({
        where: { id, empresaId: req.empresaId },
        include: { ordemLavadores: { select: { lavadorId: true } } },
      });

      if (!existingOrdem) {
        throw new Error('Ordem de serviço não encontrada'); // Lança um erro para ser pego pelo catch
      }

      const extraLavadores = Array.from(new Set(
        (lavadorIds || []).filter((id: string | null | undefined): id is string => !!id && id !== lavadorId)
      ));
      const normalizedLavadorIds = lavadorId ? [lavadorId, ...extraLavadores] : extraLavadores;
      const primaryLavadorId = normalizedLavadorIds[0] || null;

      // Buscar % de comissão de todos os lavadores envolvidos (um único query)
      const updateLavadoresData = normalizedLavadorIds.length > 0
        ? await tx.lavador.findMany({ where: { id: { in: normalizedLavadorIds } }, select: { id: true, comissao: true, baseComissao: true, tipoRemuneracao: true } })
        : [];
      const updateComissaoMap    = new Map(updateLavadoresData.map((l: any) => [l.id, l.comissao]));
      const updateBaseComissaoMap = new Map(updateLavadoresData.map((l: any) => [l.id, l.baseComissao ?? 'OS']));
      const updateTipoRemuneracaoMap = new Map(updateLavadoresData.map((l: any) => [l.id, l.tipoRemuneracao]));

      let valorTotal = existingOrdem.valorTotal;

      // Auto-muda status para EM_ANDAMENTO quando lavador é atribuído a uma ordem PENDENTE
      const autoStatus =
        primaryLavadorId && existingOrdem.status === 'PENDENTE' && !status
          ? 'EM_ANDAMENTO'
          : status;

      const dataToUpdate: Prisma.OrdemServicoUpdateInput = {
        observacoes,
        status: autoStatus,
        lavador: primaryLavadorId ? { connect: { id: primaryLavadorId } } : undefined,
      };

      // servicoComissaoMap: servicoId → comissaoPercentual (para calcular ganho com override do serviço)
      const servicoComissaoUpdateMap = new Map<string, number | null>();

      if (itens && Array.isArray(itens)) {
        await tx.ordemServicoItem.deleteMany({ where: { ordemId: id } });

        valorTotal = 0;
        const itensData = [];

        for (const item of itens) {
          const { tipo, itemId, quantidade } = item;
          if (!tipo || !itemId || !quantidade || quantidade <= 0) {
            throw new Error('Cada item deve ter tipo, ID e quantidade válida');
          }

          let itemData;
          let precoUnitario = 0;

          if (tipo === 'SERVICO') {
            const servico = await tx.servico.findUnique({ where: { id: itemId, empresaId: req.empresaId! } });
            if (!servico) throw new Error(`Serviço com ID ${itemId} não encontrado`);
            precoUnitario = servico.preco;
            servicoComissaoUpdateMap.set(itemId, (servico as any).comissaoPercentual ?? null);
            itemData = { tipo: 'SERVICO' as any, servico: { connect: { id: itemId } }, quantidade, precoUnit: precoUnitario, subtotal: precoUnitario * quantidade };
          } else if (tipo === 'ADICIONAL') {
            const adicional = await tx.adicional.findUnique({ where: { id: itemId, empresaId: req.empresaId! } });
            if (!adicional) throw new Error(`Adicional com ID ${itemId} não encontrado`);
            precoUnitario = adicional.preco;
            itemData = { tipo: 'ADICIONAL' as any, adicional: { connect: { id: itemId } }, quantidade, precoUnit: precoUnitario, subtotal: precoUnitario * quantidade };
          } else {
            throw new Error('Tipo de item inválido. Use SERVICO ou ADICIONAL');
          }

          itensData.push(itemData);
          valorTotal += itemData.subtotal;
        }
        dataToUpdate.items = { create: itensData };
        dataToUpdate.valorTotal = valorTotal;
      }

      // Recalcular comissão total (soma das % individuais de cada lavador) quando itens ou lavadores mudam
      if (itens || lavadorId !== existingOrdem.lavadorId || lavadorIds !== undefined) {
        const valorParaCalculo = Number(dataToUpdate.valorTotal?.toString() || existingOrdem.valorTotal.toString());
        dataToUpdate.comissao = normalizedLavadorIds.reduce((sum, id) => {
          return sum + valorParaCalculo * ((updateComissaoMap.get(id) || 0) / 100);
        }, 0);
      }

      // Se o status está sendo mudado para FINALIZADO, garante que a comissão final está correta
      if (status === 'FINALIZADO' && existingOrdem.status !== 'FINALIZADO') {
        const valorFinal = Number(dataToUpdate.valorTotal?.toString() || existingOrdem.valorTotal.toString());
        const idsParaCalculo = normalizedLavadorIds.length > 0 ? normalizedLavadorIds : (existingOrdem.lavadorId ? [existingOrdem.lavadorId] : []);
        if (idsParaCalculo.length > 0) {
          // Buscar lavadores do existente se não mudaram
          const finalLavadoresData = normalizedLavadorIds.length > 0
            ? updateLavadoresData
            : await tx.lavador.findMany({ where: { id: { in: idsParaCalculo } }, select: { id: true, comissao: true } });
          const finalComissaoMap = new Map(finalLavadoresData.map((l: any) => [l.id, l.comissao]));
          dataToUpdate.comissao = idsParaCalculo.reduce((sum, id) => {
            return sum + valorFinal * ((finalComissaoMap.get(id) || 0) / 100);
          }, 0);
        }
      }

      if (status && ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'].includes(status) && !existingOrdem.dataFim) {
        dataToUpdate.dataFim = new Date();
      }

      const ordemAtualizada = await tx.ordemServico.update({
        where: { id },
        data: dataToUpdate,
        include: {
          cliente: { select: { id: true, nome: true, telefone: true } },
          veiculo: { select: { id: true, placa: true, modelo: true, cor: true } },
          lavador: { select: { id: true, nome: true, comissao: true } },
          items: { include: { servico: { select: { id: true, nome: true } }, adicional: { select: { id: true, nome: true } } } }
        },
      });

      const valorFinalParaGanho = Number(dataToUpdate.valorTotal?.toString() || existingOrdem.valorTotal.toString());

      // Só atualizar ordemLavadores se lavadores foram explicitamente enviados
      // Evita apagar multi-wash ao mudar apenas status/observacoes
      const lavadoresForamEspecificados = lavadorIds !== undefined || lavadorId !== undefined;
      if (lavadoresForamEspecificados) {
        await tx.ordemServicoLavador.deleteMany({ where: { ordemId: id } });
        if (normalizedLavadorIds.length > 0) {
          // Função que calcula ganho por lavador respeitando comissaoPercentual do serviço
          // Se itens foram enviados no update, usa servicoComissaoUpdateMap
          // Caso contrário, busca itens existentes da ordem
          let calcGanhoUpdate: (lavadorComissaoPct: number, base: string, tipoRemuneracao: string) => number;

          const numLavadoresUpdate = Math.max(normalizedLavadorIds.length, 1);

          if (servicoComissaoUpdateMap.size > 0 && dataToUpdate.items) {
            // Itens foram recriados — usar os novos itens já calculados em itensData
            const itensParaCalculo = (dataToUpdate.items as any).create || [];
            calcGanhoUpdate = (pctDefault: number, base: string, tipoRemuneracao: string) =>
              itensParaCalculo.reduce((sum: number, item: any) => {
                if (base === 'ADICIONAL' && item.tipo !== 'ADICIONAL') return sum;
                let pct = pctDefault;
                const servicoId = item.servico?.connect?.id;
                if (servicoId && tipoRemuneracao !== 'SALARIO_COMISSAO' && servicoComissaoUpdateMap.has(servicoId)) {
                  const override = servicoComissaoUpdateMap.get(servicoId);
                  if (override != null) pct = override;
                }
                return sum + (item.subtotal || 0) * ((pct / numLavadoresUpdate) / 100);
              }, 0);
          } else {
            // Itens não mudaram — buscar itens existentes com comissaoPercentual
            const existingItems = await tx.ordemServicoItem.findMany({
              where: { ordemId: id },
              include: { servico: { select: { id: true, comissaoPercentual: true } } }
            });
            calcGanhoUpdate = (pctDefault: number, base: string, tipoRemuneracao: string) =>
              existingItems.reduce((sum: number, item: any) => {
                if (base === 'ADICIONAL' && (item as any).tipo !== 'ADICIONAL') return sum;
                let pct = pctDefault;
                if (tipoRemuneracao !== 'SALARIO_COMISSAO' && item.servico?.comissaoPercentual != null) pct = item.servico.comissaoPercentual;
                return sum + (item.subtotal || 0) * ((pct / numLavadoresUpdate) / 100);
              }, 0);
          }

          const ganhosUpdate = dividirEmCentavos(normalizedLavadorIds.map(lavadorIdValue =>
            calcGanhoUpdate(updateComissaoMap.get(lavadorIdValue) || 0, updateBaseComissaoMap.get(lavadorIdValue) || 'OS', updateTipoRemuneracaoMap.get(lavadorIdValue) || 'COMISSAO')
          ));
          await tx.ordemServicoLavador.createMany({
            data: normalizedLavadorIds.map((lavadorIdValue, i) => ({
              ordemId: id,
              lavadorId: lavadorIdValue,
              ganho: ganhosUpdate[i]
            }))
          });
        }
      }

      const ordemComLavadores = await tx.ordemServico.findUnique({
        where: { id },
        include: {
          cliente: { select: { id: true, nome: true, telefone: true } },
          veiculo: { select: { id: true, placa: true, modelo: true, cor: true } },
          lavador: { select: { id: true, nome: true, comissao: true } },
          items: { include: { servico: { select: { id: true, nome: true } }, adicional: { select: { id: true, nome: true } } } },
          ordemLavadores: { include: { lavador: true } }
        }
      });

      const oldLavadorIds = ((existingOrdem as any).ordemLavadores || []).map((r: any) => r.lavadorId as string);
      const newlyAddedIds: string[] = lavadoresForamEspecificados
        ? normalizedLavadorIds.filter((lid: string) => !oldLavadorIds.includes(lid))
        : [];

      return { ordem: ordemComLavadores!, newlyAddedIds };
    });

    const { ordem: updatedOrdemResult, newlyAddedIds: newlyAddedLavadorIds } = updatedOrdemResultRaw;
    const ordemFinal = formatOrderWithLavadores(updatedOrdemResult);
    res.json({ message: 'Ordem de serviço atualizada com sucesso', ordem: ordemFinal });

    setImmediate(async () => {
      try {
        await createNotification({
          empresaId: req.empresaId!,
          mensagem: `A ordem #${ordemFinal.numeroOrdem} (${ordemFinal.cliente.nome}) foi atualizada.`,
          link: `ordens.html?id=${ordemFinal.id}`,
          type: 'ordemEditada'
        });
      } catch {}

      // WA: notificar lavador(es) recém-atribuídos que uma ordem é deles (desativado por padrão)
      if (newlyAddedLavadorIds.length > 0) {
        const servicoNomeEdit = (ordemFinal as any).items?.[0]?.servico?.nome ?? 'Serviço';
        notifyLavadorNovaOrdem(req.empresaId!, newlyAddedLavadorIds, {
          numeroOrdem: ordemFinal.numeroOrdem,
          clienteNome: ordemFinal.cliente.nome,
          placa: (ordemFinal as any).veiculo?.placa ?? '',
          servico: servicoNomeEdit,
          valor: ordemFinal.valorTotal,
          observacao: ordemFinal.observacoes,
        }).catch(() => {});
      }
    });
  } catch (error: any) {
    console.error('Erro ao atualizar ordem de serviço:', error);
    res.status(error.message === 'Ordem de serviço não encontrada' ? 404 : 500).json({ error: error.message || 'Erro interno do servidor' });
  }
};

/**
 * Cancelar ordem de serviço
 */
export const cancelOrdem = async (req: EmpresaRequest, res: Response) => {
  try {
    const { id } = req.params as { id: string };

    // Verificar se ordem existe e pertence à empresa
    const ordem = await prisma.ordemServico.findFirst({
      where: {
        id,
        empresaId: req.empresaId
      }
    });

    if (!ordem) {
      return res.status(404).json({ error: 'Ordem de serviço não encontrada' });
    }

    // Não permitir cancelar ordem já finalizada ou cancelada
    if (ordem.status === 'FINALIZADO' || ordem.status === 'CANCELADO') {
      return res.status(400).json({ 
        error: 'Não é possível cancelar ordem já finalizada ou cancelada' 
      });
    }

    const updatedOrdem = await prisma.ordemServico.update({
      where: { id },
      data: {
        frotaPedido: Prisma.DbNull,
        status: 'CANCELADO'
      },
      include: {
        cliente: {
          select: {
            id: true,
            nome: true,
            telefone: true
          }
        },
        veiculo: {
          select: {
            id: true,
            placa: true,
            modelo: true,
            cor: true
          }
        },
        lavador: {
          select: {
            id: true,
            nome: true,
            comissao: true
          }
        },
        items: {
          include: {
            servico: {
              select: {
                id: true,
                nome: true
              }
            },
            adicional: {
              select: {
                id: true,
                nome: true
              }
            }
          }
        }
      }
    });

    descartarPendentes(id);
    notifyOrdemCancelada(req.empresaId!, {
      numeroOrdem: updatedOrdem.numeroOrdem,
      clienteNome: updatedOrdem.cliente?.nome ?? 'Cliente',
      placa: updatedOrdem.veiculo?.placa ?? '',
      valor: updatedOrdem.valorTotal,
    });

    res.json({
      message: 'Ordem de serviço cancelada com sucesso',
      ordem: updatedOrdem
    });
  } catch (error) {
    console.error('Erro ao cancelar ordem de serviço:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
};

/**
 * Obter estatísticas de ordens de serviço
 */
// Resumo do painel do funcionário: os 4 números do topo em UMA requisição
// (antes o front fazia 4 chamadas — 2x getOrdens + 2x getOrdensStats pesado).
export const getDashboardResumo = async (req: EmpresaRequest, res: Response) => {
  try {
    const empresaId = req.empresaId;
    // Aceita ?data=YYYY-MM-DD (BRT); default = hoje em BRT (UTC-3)
    const dataParam = (req.query.data as string) || new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().split('T')[0];
    const { start, end } = getDateRangeBRT(dataParam);

    const [ordensAtivas, aguardandoPagamento, fatFiltrado, fatBruto, cortesiaFiltrado, cortesiaBruto] = await Promise.all([
      prisma.ordemServico.count({
        where: { empresaId, status: { in: ['PENDENTE', 'EM_ANDAMENTO', 'AGUARDANDO_PAGAMENTO'] as any } },
      }),
      prisma.ordemServico.count({
        where: { empresaId, status: 'AGUARDANDO_PAGAMENTO' as any },
      }),
      prisma.ordemServico.aggregate({
        where: { empresaId, status: { in: ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'] as any }, dataFim: { gte: start, lte: end } },
        _sum: { valorTotal: true },
      }),
      prisma.ordemServico.aggregate({
        where: { empresaId, status: { not: 'CANCELADO' as any }, createdAt: { gte: start, lte: end } },
        _sum: { valorTotal: true },
      }),
      // Cortesia não conta como faturamento: subtrai a parcela paga como cortesia de cada agregado acima
      prisma.pagamento.aggregate({
        where: { empresaId, metodo: 'CORTESIA' as any, ordem: { status: { in: ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'] as any }, dataFim: { gte: start, lte: end } } },
        _sum: { valor: true },
      }),
      prisma.pagamento.aggregate({
        where: { empresaId, metodo: 'CORTESIA' as any, ordem: { status: { not: 'CANCELADO' as any }, createdAt: { gte: start, lte: end } } },
        _sum: { valor: true },
      }),
    ]);

    return res.json({
      ordensAtivas,
      aguardandoPagamento,
      faturamentoHoje: (fatFiltrado._sum.valorTotal || 0) - (cortesiaFiltrado._sum.valor || 0),
      faturamentoBrutoHoje: (fatBruto._sum.valorTotal || 0) - (cortesiaBruto._sum.valor || 0),
    });
  } catch (error) {
    console.error('Erro ao carregar resumo do painel:', error);
    return res.status(500).json({ error: 'Erro ao carregar resumo do painel' });
  }
};

export const getOrdensStats = async (req: EmpresaRequest, res: Response) => {
  try {
    const { dataInicio, dataFim, lavadorId, servicoId, todosStatus } = req.query;
    const usarTodosStatus = todosStatus === 'true';

    const where: Prisma.OrdemServicoWhereInput = {
      empresaId: req.empresaId,
    };

    if (!usarTodosStatus) {
      // Inclui AGUARDANDO_PAGAMENTO: o serviço foi concluído, apenas o pagamento está pendente
      where.status = { in: ['FINALIZADO', 'AGUARDANDO_PAGAMENTO'] as any };
    } else {
      // todosStatus=true: todos exceto CANCELADO (Total Bruto)
      where.status = { not: 'CANCELADO' as any };
    }

    if (dataInicio || dataFim) {
      // todosStatus usa createdAt (ordens em aberto não têm dataFim)
      const filtroData: { gte?: Date; lte?: Date } = {};
      if (dataInicio && dataInicio !== '') {
        filtroData.gte = getDateRangeBRT(dataInicio as string).start;
      }
      if (dataFim && dataFim !== '') {
        filtroData.lte = getDateRangeBRT(dataFim as string).end;
      }
      if (usarTodosStatus) {
        where.createdAt = filtroData;
      } else {
        where.dataFim = filtroData;
      }
    }

    if (lavadorId) {
      const washerFilterId = lavadorId as string;
      const washerFilterCondition: Prisma.OrdemServicoWhereInput = {
        OR: [
          { lavadorId: washerFilterId },
          { ordemLavadores: { some: { lavadorId: washerFilterId } } }
        ]
      };
      const existingAnd: Prisma.OrdemServicoWhereInput[] = Array.isArray(where.AND)
        ? [...where.AND]
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...existingAnd, washerFilterCondition];
    }

    if (servicoId) {
      where.items = {
        some: {
          servicoId: servicoId as string,
          tipo: 'SERVICO'
        }
      };
    }

    // Primeiro, obter os IDs das ordens que atendem aos critérios
    const ordensIds = await prisma.ordemServico.findMany({
      where,
      select: { id: true }
    });

    const ordensIdsList = ordensIds.map((o: { id: string }) => o.id);

    const [
      ordensPorStatus,
      valorTotal,
      ordensFinalizadas,
      topServicos,
      topLavadores
    ] = await Promise.all([
      prisma.ordemServico.groupBy({
        by: ['status'],
        where,
        _count: {
          status: true
        }
      }),
      prisma.ordemServico.aggregate({
        where,
        _sum: {
          valorTotal: true
        }
      }),
      prisma.ordemServico.count({
        where: where // O status já está no 'where' principal
      }),
      
      // Corrigido: usar ordemId em vez de relação aninhada
      prisma.ordemServicoItem.groupBy({
        by: ['servicoId'],
        where: {
          ordemId: { in: ordensIdsList },
          servicoId: { not: null },
          tipo: 'SERVICO'
        },
        _sum: {
          quantidade: true
        },
        _count: {
          id: true
        },
        orderBy: {
          _sum: {
            quantidade: 'desc'
          }
        },
        take: 5
      }),
      prisma.ordemServico.groupBy({
        by: ['lavadorId'],
        where: {
          ...where,
          lavadorId: { not: null } // Correção definitiva aqui
        },
        _count: {
          id: true
        },
        _sum: {
          valorTotal: true
        },
        orderBy: {
          _count: {
            id: 'desc'
          }
        },
        take: 5
      })
    ]);

    // Buscar detalhes dos serviços e lavadores
    const [servicosDetalhes, lavadoresDetalhes] = await Promise.all([
      prisma.servico.findMany({
        where: {
          id: { in: (topServicos as any[]).map((s: { servicoId: string | null }) => s.servicoId!).filter(Boolean) as string[] }
        },
        select: {
          id: true,
          nome: true
        }
      }),
      
      prisma.lavador.findMany({
        where: {
          id: { in: (topLavadores as any[]).map((l: { lavadorId: string | null }) => l.lavadorId!).filter(Boolean) as string[] }
        },
        select: {
          id: true,
          nome: true,
          comissao: true
        }
      })
    ]);

    // Estatísticas de pagamentos
    const pagamentosStats = await prisma.pagamento.groupBy({
      by: ['metodo'],
      where: {
        empresaId: req.empresaId,
        status: 'PAGO',
        ordemId: { in: ordensIdsList }
      },
      _sum: {
        valor: true
      },
      _count: {
        _all: true
      }
    });

    // Calcular estatísticas adicionais.
    // Cortesia não conta como faturamento (valor cedido, não recebido) — subtrai a
    // parcela paga como cortesia do total bruto de OrdemServico.valorTotal.
    const cortesiaStat = pagamentosStats.find((p: any) => p.metodo === 'CORTESIA');
    const valorTotalFormatado = (valorTotal._sum.valorTotal || 0) - (cortesiaStat?._sum.valor || 0);
    const totalOrdensCount = ordensIdsList.length;
    const taxaConclusao = totalOrdensCount > 0 ? (ordensFinalizadas / totalOrdensCount) * 100 : 0;
    const ticketMedio = ordensFinalizadas > 0 ? valorTotalFormatado / ordensFinalizadas : 0;

    const pagamentosPendentes = await prisma.pagamento.aggregate({
        where: {
            empresaId: req.empresaId!,
            status: 'PENDENTE',
            ordemId: { in: ordensIdsList }
        },
        _sum: {
            valor: true
        }
    });

    type TopServico = { servicoId: string | null; _sum: { quantidade: number | null; }; _count: { id: number; }; };
    type TopLavador = { lavadorId: string | null; _sum: { valorTotal: number | null; }; _count: { id: number; }; };

    res.json({
      // Estatísticas gerais (compatibilidade com frontend)
      totalOrdens: totalOrdensCount,
      ordensPorStatus,
      valorTotal: valorTotalFormatado,
      ordensFinalizadas,
      taxaConclusao: Math.round(taxaConclusao * 100) / 100,
      ticketMedio: Math.round(ticketMedio * 100) / 100,
      
      // Top serviços (formato compatível com frontend)
      topServicos: (topServicos as TopServico[]).map((ts: TopServico) => ({
        ...ts,
        _sum: {
          quantidade: ts._sum.quantidade || 0
        },
        _count: {
          id: ts._count.id
        },
        servico: servicosDetalhes.find(s => s.id === ts.servicoId)
      })),
      
      // Top lavadores (formato compatível com frontend)
      topLavadores: (topLavadores as TopLavador[]).map((tl: TopLavador) => ({
        ...tl,
        _sum: {
          valorTotal: tl._sum.valorTotal || 0
        },
        _count: {
          id: tl._count.id
        },
        lavador: lavadoresDetalhes.find(l => l.id === tl.lavadorId)
      })),
      
      // Estatísticas de pagamentos
      pagamentosPorMetodo: pagamentosStats,
      valorPendente: pagamentosPendentes._sum.valor || 0,
    });
  } catch (error) {
    console.error('Erro ao obter estatísticas:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
};

/**
 * Deletar ordem de serviço permanentemente
 */
export const deleteOrdem = async (req: EmpresaRequest, res: Response) => {
  try {
    const { id } = req.params as { id: string };

    // Verificar se ordem existe e pertence à empresa, incluindo dados para a notificação
    const ordem = await prisma.ordemServico.findFirst({
      where: {
        id,
        empresaId: req.empresaId
      },
      include: {
        cliente: { select: { nome: true } }
      }
    });

    if (!ordem) {
      return res.status(404).json({ error: 'Ordem de serviço não encontrada' });
    }

    // Deletar pagamentos associados
    await prisma.pagamento.deleteMany({
      where: {
        ordemId: id
      }
    });

    // Deletar os itens da ordem primeiro (devido à restrição de chave estrangeira)
    await prisma.ordemServicoItem.deleteMany({
      where: {
        ordemId: id
      }
    });

    // Deletar a ordem
    await prisma.ordemServico.delete({
      where: {
        id
      }
    });

    res.json({ message: 'Ordem de serviço deletada com sucesso' });
    descartarPendentes(id);

    setImmediate(async () => {
      try {
        await createNotification({
          empresaId: req.empresaId!,
          mensagem: `A ordem #${ordem.numeroOrdem} (${ordem.cliente.nome}) foi excluída.`,
          type: 'ordemDeletada'
        });
      } catch {}
    });
  } catch (error) {
    console.error('Erro ao deletar ordem de serviço:', error);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
};

/**
 * Finalizar ordem de serviço manualmente
 * Processa pagamento, atualiza status e calcula comissão
 */
export const finalizarOrdem = async (req: EmpresaRequest, res: Response) => {
  const empresaId = req.empresaId!;
  const subaccountId = (req as any).subaccountId as string | undefined;
  const { id } = req.params as { id: string };

  // Validação de entrada
  if (!empresaId) {
    return res.status(401).json({ error: 'Empresa não autenticada' });
  }

  // SECURITY: Validate and sanitize payment data
  const validation = validateFinalizarOrdem(req.body);
  if (!validation.isValid) {
    return res.status(400).json({
      error: 'Dados de pagamento inválidos',
      details: validation.errors,
      code: 'VALIDATION_ERROR'
    });
  }

  // Use sanitized data
  const { pagamentos, lavadorDebitoId } = validation.sanitizedData!;
  const descontoRaw = Number(req.body.desconto) || 0;

  try {
    // Buscar a ordem e verificar se existe e pertence à empresa
    const ordem = await prisma.ordemServico.findFirst({
      where: {
        id,
        empresaId
      },
      include: {
        lavador: true,
        cliente: true,
        veiculo: true,
        items: {
          include: { servico: true }
        },
        ordemLavadores: {
          include: { lavador: { select: { id: true, nome: true, comissao: true, baseComissao: true, tipoRemuneracao: true } } }
        },
        pagamentos: {
          where: { status: 'PAGO' },
          select: { valor: true }
        }
      }
    });

    if (!ordem) {
      return res.status(404).json({
        error: 'Ordem de serviço não encontrada',
        code: 'ORDER_NOT_FOUND'
      });
    }

    // Verificar se a ordem já foi finalizada
    if (ordem.status === 'FINALIZADO') {
      return res.status(409).json({
        error: 'Esta ordem já foi finalizada',
        code: 'ORDER_ALREADY_FINALIZED'
      });
    }

    // Verificar se a ordem foi cancelada
    if (ordem.status === 'CANCELADO') {
      return res.status(409).json({
        error: 'Não é possível finalizar uma ordem cancelada',
        code: 'ORDER_CANCELLED'
      });
    }

    // ── Validar e aplicar desconto ────────────────────────────────────────
    let desconto = 0;
    if (descontoRaw > 0) {
      // Se for subaccount, busca o limite de desconto configurado
      if (subaccountId) {
        const sub = await prisma.subaccount.findUnique({
          where: { id: subaccountId },
          select: { maxDesconto: true }
        });
        const limitePerc = sub?.maxDesconto ?? 0;
        const limiteValor = (ordem.valorTotal * limitePerc) / 100;
        if (descontoRaw > limiteValor + 0.01) {
          return res.status(403).json({
            error: `Desconto excede o limite permitido de ${limitePerc}% (máx. R$ ${limiteValor.toFixed(2)}).`,
            code: 'DISCOUNT_LIMIT_EXCEEDED'
          });
        }
      }
      // OWNER: sem restrição de desconto
      desconto = Math.min(descontoRaw, ordem.valorTotal);
    }

    const valorFinal = Math.max(0, ordem.valorTotal - desconto);

    // Pagamentos já registrados para essa ordem antes desta chamada (ex: ordem que
    // ficou "presa" em AGUARDANDO_PAGAMENTO já totalmente paga) — os novos pagamentos
    // só precisam cobrir o que ainda falta, podendo ser um array vazio.
    const valorJaPago = ordem.pagamentos.reduce((sum: number, pag: { valor: number }) => sum + pag.valor, 0);
    const valorRestanteParaPagar = Math.max(0, valorFinal - valorJaPago);

    // Calcular valor total dos NOVOS pagamentos enviados nesta chamada
    const valorTotalPagamentos = pagamentos.reduce((sum: number, pag: any) => sum + pag.valor, 0);

    if (Math.abs(valorTotalPagamentos - valorRestanteParaPagar) > 0.01) {
      return res.status(400).json({
        error: `Valor total dos pagamentos (R$ ${valorTotalPagamentos.toFixed(2)}) não corresponde ao valor restante da ordem (R$ ${valorRestanteParaPagar.toFixed(2)})`,
        code: 'PAYMENT_VALUE_MISMATCH'
      });
    }

    // Calcular comissão com desconto proporcional e divisão entre lavadores.
    // descontoFator reduz cada subtotal na mesma proporção do desconto total.
    const descontoFator = ordem.valorTotal > 0 ? valorFinal / ordem.valorTotal : 1;
    const ordemLavadoresData = (ordem as any).ordemLavadores ?? [];
    const numLavadores = Math.max(ordemLavadoresData.length, 1);

    // Ganho individual de cada lavador com desconto e divisão proporcional
    const ganhosPorLavador: { lavadorId: string; ganho: number }[] = [];
    let comissaoCalculada = 0;

    if (ordemLavadoresData.length > 0 && ordem.items && ordem.items.length > 0) {
      for (const rel of ordemLavadoresData) {
        const pctPadrao = rel.lavador.comissao;
        const base = (rel.lavador as any).baseComissao || 'OS';
        const tipoRemuneracao = (rel.lavador as any).tipoRemuneracao;
        const ganho = (ordem.items as any[]).reduce((sum: number, item: any) => {
          if (base === 'ADICIONAL' && item.tipo !== 'ADICIONAL') return sum;
          let pct = pctPadrao;
          if (item.tipo === 'SERVICO' && item.servico?.comissaoPercentual != null && tipoRemuneracao !== 'SALARIO_COMISSAO') {
            pct = item.servico.comissaoPercentual;
          }
          return sum + item.subtotal * descontoFator * ((pct / numLavadores) / 100);
        }, 0);
        ganhosPorLavador.push({ lavadorId: rel.lavadorId, ganho });
      }
      // Centavos exatos: a soma das partes é exatamente a comissão da ordem
      const ganhosArredondados = dividirEmCentavos(ganhosPorLavador.map(g => g.ganho));
      ganhosPorLavador.forEach((g, i) => { g.ganho = ganhosArredondados[i]; });
      comissaoCalculada = arredondarCentavos(ganhosArredondados.reduce((s, g) => s + g, 0));
    } else if (ordem.lavador && ordem.items && ordem.items.length > 0) {
      // fallback: apenas lavador primário
      const pctPadrao = ordem.lavador.comissao;
      const base = (ordem.lavador as any).baseComissao || 'OS';
      const tipoRemuneracao = (ordem.lavador as any).tipoRemuneracao;
      const ganho = (ordem.items as any[]).reduce((sum: number, item: any) => {
        if (base === 'ADICIONAL' && item.tipo !== 'ADICIONAL') return sum;
        let pct = pctPadrao;
        if (item.tipo === 'SERVICO' && item.servico?.comissaoPercentual != null && tipoRemuneracao !== 'SALARIO_COMISSAO') {
          pct = item.servico.comissaoPercentual;
        }
        return sum + item.subtotal * descontoFator * (pct / 100);
      }, 0);
      comissaoCalculada = arredondarCentavos(ganho);
    } else if (ordem.lavador) {
      const base = (ordem.lavador as any).baseComissao || 'OS';
      comissaoCalculada = base === 'ADICIONAL' ? 0 : arredondarCentavos((valorFinal * ordem.lavador.comissao) / 100);
    }

    // ── Frota vinculada (Localiza): finalização em 2 etapas (12/11/2026) ──
    // Quem não pode confirmar só deixa o pedido guardado; caixa, comissão e relatórios
    // só mudam quando o dono (ou cargo com confirmar_frota) confirma — e a confirmação
    // roda esta mesma função com o pedido salvo (confirmandoFrota = true).
    // Cada empresa liga/desliga em Configurações › Preferências (config.frotaConfirmacaoDupla).
    if (!(req as any).confirmandoFrota && (await clientesFrota(empresaId)).has(ordem.clienteId) && !(await hasPermission(req, 'confirmar_frota')) && (await frotaDuplaAtiva(empresaId))) {
      const ganhos = ganhosPorLavador.length
        ? ganhosPorLavador
        : (ordem.lavadorId ? [{ lavadorId: ordem.lavadorId, ganho: comissaoCalculada }] : []);
      const pedido = {
        body: req.body,
        porNome: (req as any).usuarioNome || null,
        porSubaccountId: subaccountId || null,
        em: new Date().toISOString(),
        valorFinal, desconto, comissao: comissaoCalculada,
        pagamentos: pagamentos.map((p: any) => ({ metodo: p.metodo, valor: p.valor })),
        ganhos,
        avisadoEm: null,
      };
      await prisma.ordemServico.update({ where: { id }, data: { frotaPedido: pedido as any, frotaDevolvida: Prisma.DbNull } });
      // Para a equipe a resposta é a de sempre: a ordem some da lista como finalizada
      return res.status(200).json({ message: 'Ordem finalizada com sucesso', ordem: { ...ordem, status: 'FINALIZADO' }, pagamentos: [], comissao: null, pendenteConfirmacao: true });
    }

    // Fiado (método PENDENTE) não é dinheiro recebido: o pagamento nasce PENDENTE, sem pagoEm,
    // e a ordem não fica "paga" — só vira PAGO quando a pendência é quitada (quitarPendencia*).
    // Antes nascia PAGO e entrava no faturamento/caixa do dia como se tivesse sido recebido.
    const temFiado = pagamentos.some((pag: any) => pag.metodo === 'PENDENTE');

    // Executar tudo em uma transação atômica
    const resultado = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // 1. Atualizar status da ordem para FINALIZADO
      const ordemAtualizada = await tx.ordemServico.update({
        where: { id },
        data: {
          status: 'FINALIZADO',
          // Confirmação de frota: a ordem fica no dia em que a equipe finalizou (pedido.em);
          // pagamento/caixa seguem no dia da confirmação (decisão do dono, 28/11/2026).
          dataFim: (req as any).dataFimFrota instanceof Date ? (req as any).dataFimFrota : new Date(),
          valorTotal: valorFinal,
          desconto,
          comissao: comissaoCalculada,
          comissaoPaga: false,
          pago: !temFiado,
          // Nome de quem fechou, vindo do token — serve para o extrato do
          // financeiro mostrar "Finalizado por" no detalhe do pagamento.
          finalizadoPor: (req as any).finalizadoPorFrota || (req as any).usuarioNome || null,
          frotaPedido: Prisma.DbNull,
          frotaDevolvida: Prisma.DbNull,
        },
        include: {
          cliente: true,
          veiculo: true,
          lavador: true,
          items: {
            include: {
              servico: true,
              adicional: true
            }
          }
        }
      });

      // 2. Criar registros de pagamento
      // ✅ Validar métodos de pagamento permitidos
      const METODOS_VALIDOS = ['DINHEIRO', 'CARTAO', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'PIX', 'NFE', 'OUTRO', 'PENDENTE', 'DEBITO_FUNCIONARIO', 'CORTESIA'];

      // Validar cada pagamento antes de criar
      for (const pag of pagamentos) {
        if (!pag.metodo || !METODOS_VALIDOS.includes(pag.metodo)) {
          throw new ErroPublico(`Método de pagamento inválido: "${pag.metodo}". Valores válidos: ${METODOS_VALIDOS.join(', ')}`);
        }
        if (!pag.valor || pag.valor <= 0) {
          throw new ErroPublico(`Valor de pagamento inválido: ${pag.valor}. Deve ser maior que zero.`);
        }
      }

      const pagamentosCriados = await Promise.all(
        pagamentos.map((pag: any) =>
          tx.pagamento.create({
            data: {
              empresaId,
              ordemId: id,
              metodo: pag.metodo as any, // ✅ Type assertion com validação anterior
              valor: pag.valor,
              status: pag.metodo === 'PENDENTE' ? 'PENDENTE' : 'PAGO',
              pagoEm: pag.metodo === 'PENDENTE' ? null : new Date(),
              observacoes: pag.observacoes || null
            }
          })
        )
      );

      // 3. Atualizar ganho individual de cada lavador com o valor já descontado
      if (ganhosPorLavador.length > 0) {
        await Promise.all(
          ganhosPorLavador.map(({ lavadorId, ganho }) =>
            tx.ordemServicoLavador.update({
              where: { ordemId_lavadorId: { ordemId: id, lavadorId } },
              data: { ganho }
            })
          )
        );
      }

      // 4. Se houver débito de lavador, criar registro de adiantamento
      if (lavadorDebitoId && ordem.lavador) {
        await tx.adiantamento.create({
          data: {
            empresaId,
            lavadorId: lavadorDebitoId,
            valor: comissaoCalculada,
            status: 'QUITADO'
          }
        });
      }

      return {
        ordem: ordemAtualizada,
        pagamentos: pagamentosCriados
      };
    });

    // WhatsApp: notificar ordem finalizada (fire-and-forget)
    const metodoPrincipal = pagamentos[0]?.metodo ?? 'OUTRO';
    notifyOrdemFinalizada(empresaId, {
      numeroOrdem: ordem.numeroOrdem,
      clienteNome: ordem.cliente.nome,
      placa: ordem.veiculo?.placa ?? '',
      valor: valorFinal,
      metodoPagamento: metodoPrincipal,
    }).catch(() => {});

    setImmediate(async () => {
      try {
        await createNotification({
          empresaId,
          mensagem: `Ordem #${ordem.numeroOrdem} (${ordem.cliente.nome} - ${ordem.veiculo?.placa ?? ordem.itemAvulso ?? 'Avulso'}) foi finalizada. Valor: R$ ${valorFinal.toFixed(2)}${desconto > 0 ? ` (desconto: R$ ${desconto.toFixed(2)})` : ''}`,
          link: `ordens.html?id=${ordem.id}`,
          type: 'ordemEditada'
        });
      } catch {}
    });

    // Resposta de sucesso
    res.status(200).json({
      message: 'Ordem finalizada com sucesso',
      ordem: resultado.ordem,
      pagamentos: resultado.pagamentos,
      comissao: comissaoCalculada > 0 ? {
        valor: comissaoCalculada,
        porcentagem: ordem.lavador?.comissao,
        lavador: ordem.lavador?.nome
      } : null
    });

  } catch (error: any) {
    console.error('Erro ao finalizar ordem de serviço:', error);
    res.status(500).json({
      error: 'Erro interno do servidor ao finalizar ordem',
      ...(error instanceof ErroPublico ? { details: error.message } : {})
    });
  }
};

/**
 * Itera sobre as empresas para finalizar ordens do dia conforme o horário de fechamento.
 * Esta função é chamada pelo cron job a cada 15 minutos.
 */
/**
 * POST /ordens/:id/pix
 * Gera QR Code PIX para o valor informado no body (não o valorTotal do DB).
 * Usado no modal de pagamento para refletir valor com descontos/ajustes.
 */
export const gerarPixQr = async (req: EmpresaRequest, res: Response) => {
  try {
    const { id: ordemId } = req.params;
    const { valor } = req.body;

    if (!valor || isNaN(Number(valor)) || Number(valor) <= 0) {
      return res.status(400).json({ error: 'Valor inválido para gerar PIX.' });
    }

    // Verifica que a ordem pertence à empresa
    const ordem = await prisma.ordemServico.findFirst({
      where: { id: ordemId as string, empresaId: req.empresaId as string },
      select: { id: true, numeroOrdem: true },
    });
    if (!ordem) return res.status(404).json({ error: 'Ordem não encontrada.' });

    const result = await gerarQrPixAvulso(req.empresaId!, Number(valor));

    return res.json(result);
  } catch (error: any) {
    const msg = error?.message || 'Erro ao gerar QR PIX';
    const status = msg.includes('não configurado') ? 422 : 500;
    return res.status(status).json({ error: msg });
  }
};
