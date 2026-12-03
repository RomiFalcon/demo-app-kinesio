// Canal WhatsApp: conexión por QR con Baileys (como WhatsApp Web).
// No es la API oficial de Meta: usalo con un volumen normal de mensajes.
//
// Filtro de números (WA_ALLOWED_NUMBERS, ver wa-allowlist.js):
// - Entrada: un mensaje de un número que no está en la lista (o sin número identificable)
//   se descarta acá mismo, antes de guardarlo o mandarlo a la IA.
// - Salida: sendText y typing se niegan a escribirle a un número que no está en la lista.
//   Por acá pasan las respuestas de la IA, los mensajes del panel, los avisos y los recordatorios.
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  useMultiFileAuthState,
} from 'baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../db.js';
import { toPanel } from '../realtime.js';
import { maskPhone } from '../privacy.js';
import { allowedCount, isAllowed } from './wa-allowlist.js';

const AUTH_DIR = join(DATA_DIR, 'wa-auth');
const logger = pino({ level: 'silent' });

let sock = null;
let onIncoming = null;
let state = { status: 'desconectado', qr: null, phone: null, error: null };
let starting = false;
let ignored = 0; // mensajes descartados por el filtro (solo el número de mensajes, nunca quién)
let failures = 0; // cierres seguidos antes de llegar al QR o a conectar

function setState(patch) {
  state = { ...state, ...patch };
  toPanel('wa:status', publicState());
}

export function publicState() {
  return {
    status: state.status,
    qr: state.qr,
    phone_masked: maskPhone(state.phone),
    error: state.error,
    allowed_count: allowedCount(),
    ignored,
  };
}

const unwrap = (message) => message?.ephemeralMessage?.message ?? message?.viewOnceMessage?.message ?? message;
const toNum = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v || 0));

// Órdenes médicas: fotos y PDF. (Mismos límites que server/orders.js; se repiten acá para no
// importar orders.js, que a su vez usa este canal para avisar.)
const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

// ¿El mensaje trae una foto o un PDF? null = no trae archivo.
export function mediaOf(message) {
  const m = unwrap(message);
  if (m?.imageMessage) {
    return { kind: 'foto', type: 'image', caption: m.imageMessage.caption || null, size: toNum(m.imageMessage.fileLength), filename: null };
  }
  const d = m?.documentMessage ?? m?.documentWithCaptionMessage?.message?.documentMessage;
  if (d) {
    if (!MEDIA_TYPES.includes(d.mimetype)) return { unsupported: true };
    return { kind: d.mimetype === 'application/pdf' ? 'PDF' : 'foto', type: 'document', caption: d.caption || null, size: toNum(d.fileLength), filename: d.fileName ?? null };
  }
  return null;
}

// Descarga el archivo de un mensaje (solo se llama para números permitidos, después del filtro).
async function downloadMedia(msg, media) {
  if (media.size > MEDIA_MAX_BYTES) throw new Error('El archivo pesa más de 8 MB.');
  if (!sock) throw new Error('WhatsApp no está conectado');
  const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
  if (buf.length > MEDIA_MAX_BYTES) throw new Error('El archivo pesa más de 8 MB.');
  return buf;
}

function textOf(message) {
  const m = unwrap(message);
  return (
    m?.conversation ??
    m?.extendedTextMessage?.text ??
    m?.imageMessage?.caption ??
    m?.videoMessage?.caption ??
    (m?.audioMessage ? '[Nota de voz]' : null) ??
    (m?.imageMessage ? '[Imagen]' : null) ??
    null
  );
}

function phoneFrom(...jids) {
  const pn = jids.find((j) => j && isPnUser(j));
  return pn ? pn.split('@')[0].split(':')[0] : null;
}

function noteIgnored() {
  ignored += 1;
  if (ignored === 1 || ignored % 25 === 0) {
    console.log(`[whatsapp] ${ignored} mensaje(s) ignorado(s): remitente fuera de WA_ALLOWED_NUMBERS o sin número identificable`);
  }
  toPanel('wa:status', publicState());
}

// Lo que llega de Baileys → solo lo de números permitidos sigue hacia el asistente.
// Exportada para los tests (test/wa-allowlist.test.js).
export function processUpsert({ messages, type }, deliver = onIncoming) {
  if (type !== 'notify') return 0;
  let delivered = 0;
  for (const msg of messages ?? []) {
    const jid = msg?.key?.remoteJid;
    if (!jid || msg.key.fromMe) continue;
    if (isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) continue;
    if (!isPnUser(jid) && !isLidUser(jid)) continue;
    // Filtro: antes de mirar el texto, de guardar nada o de llamar a la IA.
    const phone = phoneFrom(jid, msg.key.remoteJidAlt);
    if (!phone || !isAllowed(phone)) {
      noteIgnored();
      continue;
    }
    const base = { channel: 'whatsapp', externalId: jid, phone, pushName: msg.pushName ?? null };
    const media = mediaOf(msg.message);
    if (media && !media.unsupported) {
      // Foto o PDF (orden médica): se descarga recién cuando lo pide quien la guarda.
      delivered += 1;
      deliver?.({
        ...base,
        text: media.caption,
        media: { kind: media.kind, size: media.size, filename: media.filename, download: () => downloadMedia(msg, media) },
      });
      continue;
    }
    const text = media?.unsupported ? '[Mandó un archivo que no es foto ni PDF]' : textOf(msg.message);
    if (!text) continue;
    delivered += 1;
    deliver?.({ ...base, text });
  }
  return delivered;
}

// Versión de WhatsApp Web con la que se conecta. Con una versión vieja, WhatsApp corta la conexión
// con «405 Connection Failure» antes de dar el QR. En servidores como Render la consulta a
// web.whatsapp.com puede fallar sin avisar (y Baileys devuelve su versión de fábrica, vieja), así que:
//   1) WA_VERSION en el entorno, si está (por ejemplo 2.3000.1057002372);
//   2) la versión actual de web.whatsapp.com;
//   3) la que publica el proyecto Baileys en GitHub;
//   4) la última que se sabe que funciona.
const KNOWN_GOOD_VERSION = [2, 3000, 1057002372]; // probada el 2 de diciembre de 2026
const withTimeout = (p, ms) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve({ isLatest: false, error: { message: 'timeout' } }), ms))]);

async function waVersion() {
  const fromEnv = String(process.env.WA_VERSION ?? '').split(/[.,\s]+/).filter(Boolean).map(Number);
  if (fromEnv.length === 3 && fromEnv.every(Number.isFinite)) return fromEnv;
  const web = await withTimeout(fetchLatestWaWebVersion(), 8000);
  if (web.isLatest) return web.version;
  console.warn(`[whatsapp] no se pudo leer la versión de web.whatsapp.com (${web.error?.message ?? 'sin detalle'})`);
  const gh = await withTimeout(fetchLatestBaileysVersion(), 8000);
  const best = gh.isLatest && gh.version[2] > KNOWN_GOOD_VERSION[2] ? gh.version : KNOWN_GOOD_VERSION;
  if (!gh.isLatest) console.warn(`[whatsapp] tampoco la de GitHub (${gh.error?.message ?? 'sin detalle'})`);
  return best;
}

export async function start({ onMessage } = {}) {
  if (onMessage) onIncoming = onMessage;
  if (starting || sock) return publicState();
  starting = true;
  setState({ status: 'conectando', error: null });
  if (!allowedCount()) {
    console.warn('[whatsapp] WA_ALLOWED_NUMBERS está vacía: no se va a responder a nadie por WhatsApp.');
  }
  try {
    const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await waVersion();
    console.log(`[whatsapp] conectando (versión ${version.join('.')})…`);
    sock = makeWASocket({
      auth,
      version,
      logger,
      browser: Browsers.macOS('Kinesia Panel (demo)'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (u) => {
      if (u.qr) {
        failures = 0;
        if (state.status !== 'qr') console.log('[whatsapp] código QR listo para escanear');
        const qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
        setState({ status: 'qr', qr });
      }
      if (u.connection === 'open') {
        failures = 0;
        console.log('[whatsapp] conectado');
        const me = sock?.user?.id ?? '';
        setState({ status: 'conectado', qr: null, phone: me.split('@')[0].split(':')[0], error: null });
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const reason = u.lastDisconnect?.error?.message ?? 'sin detalle';
        console.warn(`[whatsapp] conexión cerrada: código ${code ?? '?'} (${reason})`);
        sock = null;
        // Si WhatsApp rechaza la conexión una y otra vez antes de dar el QR, se para y se avisa en el panel
        // en vez de quedar «Generando código…» para siempre.
        if (code !== DisconnectReason.restartRequired && state.status === 'conectando' && ++failures >= 5) {
          failures = 0;
          setState({ status: 'error', qr: null, error: `WhatsApp rechazó la conexión (código ${code ?? '?'}: ${reason}). Probá de nuevo en unos minutos.` });
          return;
        }
        if (code === DisconnectReason.loggedOut) {
          rmSync(AUTH_DIR, { recursive: true, force: true });
          setState({ status: 'desconectado', qr: null, phone: null });
        } else if (code === DisconnectReason.timedOut && state.status === 'qr') {
          // Nadie escaneó el código a tiempo: se para hasta que lo vuelvan a pedir.
          setState({ status: 'desconectado', qr: null, error: 'El código venció. Pedí uno nuevo para vincular el celular.' });
        } else if (code === DisconnectReason.restartRequired || state.status !== 'desconectado') {
          // Reconexión automática (pasa justo después de escanear el QR).
          starting = false;
          setTimeout(() => start(), 1500);
          return;
        }
      }
    });

    sock.ev.on('messages.upsert', (upsert) => {
      try {
        processUpsert(upsert);
      } catch (err) {
        console.error('[whatsapp] error al leer un mensaje:', err.message);
      }
    });
  } catch (err) {
    sock = null;
    setState({ status: 'error', error: String(err?.message ?? err) });
  } finally {
    starting = false;
  }
  return publicState();
}

export async function logout() {
  try {
    await sock?.logout();
  } catch {
    /* ya estaba cerrada */
  }
  sock = null;
  rmSync(AUTH_DIR, { recursive: true, force: true });
  setState({ status: 'desconectado', qr: null, phone: null, error: null });
  return publicState();
}

// A qué número va de verdad un envío: el del JID si es un número; si es un id anónimo (@lid),
// el teléfono guardado del contacto. Sin número → null (y no se envía).
export function destinationPhone(target) {
  const jid = typeof target === 'string' ? target : target?.external_id;
  if (jid && isPnUser(jid)) return phoneFrom(jid);
  if (typeof target === 'object' && target?.phone) return target.phone;
  return null;
}

export const NOT_ALLOWED = 'Número no autorizado en WA_ALLOWED_NUMBERS: no se envía por WhatsApp.';

// Para tests: permite simular la conexión sin escanear un QR.
export function __setTestSocket(fake) {
  sock = fake;
  state = { ...state, status: fake ? 'conectado' : 'desconectado' };
}

export const whatsapp = {
  // target: el contacto (con external_id y phone) o directamente el JID.
  async sendText(target, text) {
    if (!isAllowed(destinationPhone(target))) throw new Error(NOT_ALLOWED);
    if (!sock || state.status !== 'conectado') throw new Error('WhatsApp no está conectado');
    const jid = typeof target === 'string' ? target : target.external_id;
    await sock.sendMessage(jid, { text });
  },
  async typing(target, on) {
    if (!isAllowed(destinationPhone(target))) return;
    if (!sock || state.status !== 'conectado') return;
    const jid = typeof target === 'string' ? target : target.external_id;
    try {
      await sock.sendPresenceUpdate(on ? 'composing' : 'paused', jid);
    } catch {
      /* no pasa nada */
    }
  },
};

export function hasSavedSession() {
  return existsSync(join(AUTH_DIR, 'creds.json'));
}
