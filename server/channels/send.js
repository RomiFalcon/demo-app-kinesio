// Envío por el canal de cada contacto (web, WhatsApp por QR o WhatsApp oficial). Los contactos
// de ejemplo (prefijo demo:) y los que solo tienen teléfono no reciben nada.
// Por WhatsApp solo se escribe a números de WA_ALLOWED_NUMBERS (ver wa-allowlist.js).
import { web } from './web.js';
import { NOT_ALLOWED, destinationPhone, whatsapp } from './whatsapp.js';
import * as cloud from './whatsapp-cloud.js';
import { isAllowed } from './wa-allowlist.js';

export const isDemo = (contact) => String(contact.external_id).startsWith('demo:');
export const canMessage = (contact) =>
  contact && (contact.channel === 'web' || contact.channel === 'whatsapp' || contact.channel === 'whatsapp_oficial');

// El WhatsApp oficial (API de Meta) está apagado salvo WA_CLOUD_ENABLED=1.
export const cloudEnabled = () => process.env.WA_CLOUD_ENABLED === '1';

// ¿Se le puede escribir ahora mismo? null = sí; si no, el motivo.
export async function cannotSend(contact) {
  if (!canMessage(contact)) return 'Este paciente no tiene chat ni WhatsApp';
  if (isDemo(contact)) return null;
  if (contact.channel === 'whatsapp' && !isAllowed(destinationPhone(contact))) return NOT_ALLOWED;
  if (contact.channel === 'whatsapp_oficial') {
    if (!cloudEnabled()) return 'El WhatsApp oficial está desactivado en esta demo.';
    if (!isAllowed(contact.phone)) return NOT_ALLOWED;
    return cloud.cannotSend(contact);
  }
  return null;
}

export async function sendThroughChannel(contact, text, meta) {
  if (isDemo(contact)) return;
  if (contact.channel === 'web') return web.sendText(contact.external_id, text, meta);
  if (contact.channel === 'whatsapp') return whatsapp.sendText(contact, text);
  if (contact.channel === 'whatsapp_oficial') {
    if (!cloudEnabled()) throw new Error('El WhatsApp oficial está desactivado en esta demo.');
    if (!isAllowed(contact.phone)) throw new Error(NOT_ALLOWED);
    return cloud.sendText(contact, text);
  }
}

export async function setChannelTyping(contact, on) {
  if (isDemo(contact)) return;
  if (contact.channel === 'web') await web.typing(contact.external_id, on);
  if (contact.channel === 'whatsapp') await whatsapp.typing(contact, on);
  if (contact.channel === 'whatsapp_oficial' && cloudEnabled() && isAllowed(contact.phone)) await cloud.typing(contact, on).catch(() => {});
}
