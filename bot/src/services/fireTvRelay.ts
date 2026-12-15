/**
 * Canal bot ⇄ backend para o link do controle da TV (/tv/<token>).
 *
 * O bot ABRE uma conexão de saída (SSE) com o backend e fica ouvindo comandos.
 * Assim a página pública funciona de qualquer lugar sem depender do ngrok:
 *   celular → site (Vercel) → backend (/api/tv/:token/:acao) → [SSE] → bot → Fire TV na rede de casa
 * O bot responde em POST /api/tv-relay/resposta.
 *
 * O token do link é validado AQUI (o backend só repassa).
 */

import {
  saudeTv, listarAutomacoes, salvarAutomacao, removerAutomacao, alternarAutomacao, iniciarAutomacoesTv,
  digitarTexto, oQueEstaTocando, tocarYoutube, idYoutube,
  linkTokenValido, statusTv, enviarTecla, enviarMidia, listarApps, abrirApp,
  descobrirTvs, pedirPin, confirmarPin, desconectarTv,
} from './fireTvService';

const BACKEND = (process.env.BACKEND_URL || 'https://linacraft.up.railway.app').replace(/\/$/, '');
const SECRET = process.env.BOT_SECRET || '';
const SILENCIO_MAX_MS = 45_000; // backend manda ping a cada 15s; sem nada por 45s = conexão morta

export interface Pedido { id: string; token: string; acao: string; args?: Record<string, any> }

export async function executar(p: Pedido): Promise<unknown> {
  if (!linkTokenValido(p.token)) throw Object.assign(new Error('Link inválido ou trocado.'), { codigo: 'TOKEN' });
  const a = p.args ?? {};
  const ok = (r: { status: number }) => {
    if (r.status !== 200) throw new Error(`A TV respondeu ${r.status}.`);
    return { ok: true };
  };
  switch (p.acao) {
    case 'status':      return statusTv();
    case 'tecla':       return ok(await enviarTecla(String(a.nome)));
    case 'midia':       return ok(await enviarMidia(String(a.nome)));
    case 'apps':        return listarApps();
    case 'abrir':       return ok(await abrirApp(String(a.id)));
    case 'descobrir':   return descobrirTvs();
    case 'pedirPin':    await pedirPin(String(a.ip)); return { ok: true };
    case 'confirmarPin':return confirmarPin(String(a.ip), String(a.pin ?? ''));
    case 'desconectar': desconectarTv(); return { ok: true };
    case 'saude':       return saudeTv();
    case 'automacoes':  return listarAutomacoes();
    case 'salvarAutomacao':   return salvarAutomacao(a as any);
    case 'removerAutomacao':  return removerAutomacao(String(a.id));
    case 'alternarAutomacao': return alternarAutomacao(String(a.id), !!a.ativo);
    case 'texto':       return { enviado: await digitarTexto(String(a.texto ?? '')) };
    case 'tocando':     return { tocando: await oQueEstaTocando() };
    case 'youtube': {
      const id = idYoutube(String(a.url ?? ''));
      if (!id) throw new Error('Cole um link do YouTube (youtube.com ou youtu.be).');
      await tocarYoutube(id);
      return { ok: true };
    }
    default: throw new Error('ação desconhecida');
  }
}

async function responder(id: string, corpo: Record<string, unknown>) {
  try {
    await fetch(`${BACKEND}/api/tv-relay/resposta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bot-Secret': SECRET },
      body: JSON.stringify({ id, ...corpo }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e: any) {
    console.error('[TV-Relay] falha ao responder:', e?.message);
  }
}

async function tratar(p: Pedido) {
  try {
    const dados = await executar(p);
    await responder(p.id, { ok: true, dados });
  } catch (e: any) {
    const msg = e?.message === 'NAO_CONECTADA' ? 'Nenhuma TV conectada.' : (e?.message || 'erro');
    await responder(p.id, { ok: false, erro: msg, codigo: e?.codigo ?? (e?.message === 'NAO_CONECTADA' ? 'NAO_CONECTADA' : undefined) });
  }
}

async function conectarUmaVez(): Promise<void> {
  const ctrl = new AbortController();
  let vigia: NodeJS.Timeout | undefined;
  const reVigiar = () => {
    if (vigia) clearTimeout(vigia);
    vigia = setTimeout(() => ctrl.abort(), SILENCIO_MAX_MS);
  };

  try {
    const res = await fetch(`${BACKEND}/api/tv-relay/stream`, {
      headers: { 'X-Bot-Secret': SECRET, Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    console.log('[TV-Relay] ✅ conectado ao backend');
    reVigiar();

    const leitor = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await leitor.read();
      if (done) break;
      reVigiar();
      buf += dec.decode(value, { stream: true });
      let fim: number;
      while ((fim = buf.indexOf('\n\n')) >= 0) {
        const bloco = buf.slice(0, fim);
        buf = buf.slice(fim + 2);
        const dados = bloco.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
        if (!dados) continue; // ping
        try { tratar(JSON.parse(dados)); } catch { /* evento malformado */ }
      }
    }
  } finally {
    if (vigia) clearTimeout(vigia);
  }
}

let iniciado = false;

export function iniciarRelayTv() {
  iniciarAutomacoesTv(); // agendador das automações da TV roda junto com o canal
  if (iniciado) return;
  if (!SECRET) {
    console.warn('[TV-Relay] BOT_SECRET ausente — link do controle desativado');
    return;
  }
  iniciado = true;
  (async () => {
    let espera = 2_000;
    for (;;) {
      const inicio = Date.now();
      try {
        await conectarUmaVez();
      } catch (e: any) {
        if (e?.name !== 'AbortError') console.warn('[TV-Relay] conexão caiu:', e?.message);
      }
      // conexão que durou bastante = queda normal → volta rápido; senão, recua até 60s
      espera = Date.now() - inicio > 60_000 ? 2_000 : Math.min(espera * 2, 60_000);
      await new Promise(r => setTimeout(r, espera));
    }
  })();
}
