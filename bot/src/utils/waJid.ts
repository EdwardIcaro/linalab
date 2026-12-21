/**
 * Endereçamento por LID (Baileys 7).
 *
 * Desde 13/12/2026 o WhatsApp recusa (bad-request) a busca de chaves quando o envio vai
 * pelo JID de telefone (@s.whatsapp.net) de quem já migrou para LID. A v7 guarda o par
 * telefone ↔ LID em `signalRepository.lidMapping`; aqui o envio passa a ir pelo LID
 * sempre que ele é conhecido (ou descoberto na hora) e só cai no telefone se não houver.
 */

/** JID final para enviar: o @lid do telefone quando existir, senão o próprio JID. */
export async function jidParaEnvio(sock: any, jid: string): Promise<string> {
  if (!jid.endsWith('@s.whatsapp.net')) return jid; // @lid, grupo, broadcast: já servem
  const repo = sock?.signalRepository?.lidMapping;
  if (!repo?.getLIDForPN) return jid;
  try {
    const lid = await repo.getLIDForPN(jid);
    if (typeof lid === 'string' && lid.endsWith('@lid')) return lid;
  } catch { /* sem mapeamento: segue pelo telefone */ }
  return jid;
}

/**
 * Telefone (só dígitos) de quem mandou uma mensagem que chegou por @lid.
 * Usa `key.remoteJidAlt` (v7) e, sem ele, o cache de mapeamentos do Baileys.
 */
export async function telefoneDoLid(sock: any, key: any): Promise<string | null> {
  const alt = key?.remoteJidAlt as string | undefined;
  if (alt?.endsWith('@s.whatsapp.net')) return alt.split('@')[0].split(':')[0];
  const remote = key?.remoteJid as string | undefined;
  const repo = sock?.signalRepository?.lidMapping;
  if (remote?.endsWith('@lid') && repo?.getPNForLID) {
    try {
      const pn = await repo.getPNForLID(remote);
      if (typeof pn === 'string' && pn) return pn.split('@')[0].split(':')[0];
    } catch { /* não conhecido ainda */ }
  }
  return null;
}
