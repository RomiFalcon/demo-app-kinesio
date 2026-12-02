// Canal «WhatsApp oficial»: la API de WhatsApp Cloud de Meta.
// El WhatsApp por QR (whatsapp.js) sigue funcionando aparte; los dos llevan al mismo asistente.
//
// Cómo funciona:
// - La clínica pega en el panel sus 5 datos de Meta. Se comprueban contra Meta, se guardan
//   cifrados (secrets.js) y se da de alta el webhook en Meta (o se explica cómo hacerlo a mano).
// - Meta avisa de cada mensaje con un POST firmado a /webhooks/whatsapp. Se comprueba la firma,
//   se contesta 200 al momento y el mensaje se procesa después, una sola vez.
// - Las respuestas salen por POST /{phone-number-id}/messages.
// Nunca se escriben en los registros ni el token ni la clave secreta ni los teléfonos.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  deleteStored,
  findCloudContactId,
  forgetOldCloudMessages,
  getConversation,
  getStored,
  lastPatientMessageAt,
  markCloudMessageOnce,
  now,
  renameCloudContact,
  setStored,
} from '../db.js';
import { toPanel } from '../realtime.js';
import { maskPhone } from '../privacy.js';
import { decrypt, dots, encrypt, lastDigits } from '../secrets.js';

// Versión actual de la API de Meta (Graph API v27.0, 4 de noviembre de 2026).
export const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
// META_GRAPH_URL solo sirve para pruebas (un Meta de mentira); en Render no se pone.
const GRAPH = `${process.env.META_GRAPH_URL || 'https://graph.facebook.com'}/${GRAPH_VERSION}`;
export const WEBHOOK_PATH = '/webhooks/whatsapp';
const STORE_KEY = 'whatsapp_cloud';
const WINDOW_MS = 24 * 3600e3;

let cfg = null; // claves descifradas, solo en memoria: { token, phoneNumberId, wabaId, appId, appSecret, verifyToken }
let info = null; // lo que se puede enseñar: estado, nombre, número, webhook…
let onIncoming = null;
const lastInbound = new Map(); // paciente → último mensaje suyo (para «leído» y «escribiendo…»)
const typingTimers = new Map();
const fixedNumbers = new Map(); // números de México/Argentina que funcionan sin el 1 o el 9

// ---------- Llamadas a Meta ----------
class MetaError extends Error {
  constructor(error, status) {
    super(error?.error_user_msg || error?.message || `Meta ha respondido con un error ${status}`);
    this.name = 'MetaError';
    this.code = error?.code;
    this.subcode = error?.error_subcode;
    this.details = error?.error_data?.details;
    this.status = status;
  }
}

// El token va siempre en la cabecera, nunca en la dirección (así no acaba en ningún registro).
async function graph(path, { method = 'GET', token, body, form, query } = {}) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw Object.assign(new Error(err.name === 'TimeoutError' ? 'Meta no ha contestado a tiempo' : 'No se ha podido hablar con Meta'), { network: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new MetaError(data.error, res.status);
  return data;
}

const appToken = (c) => `${c.appId}|${c.appSecret}`;

// Los errores de Meta, explicados en español.
function explain(err, what) {
  if (err.network) return `${err.message}. Revisa la conexión y vuelve a intentarlo.`;
  const c = err.code;
  if (c === 4 || c === 17 || c === 32 || c === 613 || c === 80007 || c === 130429)
    return 'Meta dice que hay demasiadas peticiones seguidas. Espera un minuto y vuelve a probar.';
  if (what === 'app') {
    if (c === 190 || c === 101 || c === 1) return 'El identificador de la app o la clave secreta no son correctos. Cópialos otra vez de «Configuración de la app → Información básica».';
    if (c === 100 || c === 803) return 'No existe ninguna app con ese identificador. Cópialo otra vez de «Configuración de la app → Información básica».';
  }
  if (c === 190) return 'El token no es válido o ha caducado. Genera el token permanente del usuario del sistema (caducidad «Nunca») y pégalo otra vez.';
  if (c === 10 || c === 200 || c === 294 || c === 3)
    return 'El token no tiene permiso para esto. En el usuario del sistema, asígnale la app y la cuenta de WhatsApp con control total, y genera el token con business_management, whatsapp_business_management y whatsapp_business_messaging.';
  if (c === 100 || c === 803) {
    if (what === 'phone') return 'El identificador del número de teléfono no existe o el token no tiene acceso a él. Cópialo de «WhatsApp → Configuración de la API».';
    if (what === 'waba') return 'El identificador de la cuenta de WhatsApp Business no existe o el token no tiene acceso a ella. Cópialo de «WhatsApp → Configuración de la API».';
  }
  return `Meta ha respondido: ${err.message}`;
}

// ---------- Guardar y cargar (cifrado) ----------
async function persist() {
  await setStored(STORE_KEY, {
    enc: {
      token: encrypt(cfg.token),
      phoneNumberId: encrypt(cfg.phoneNumberId),
      wabaId: encrypt(cfg.wabaId),
      appId: encrypt(cfg.appId),
      appSecret: encrypt(cfg.appSecret),
      verifyToken: encrypt(cfg.verifyToken),
    },
    info,
  });
}

export async function load({ onMessage }) {
  onIncoming = onMessage;
  const stored = await getStored(STORE_KEY);
  if (!stored) return;
  info = stored.info ?? {};
  try {
    const e = stored.enc;
    cfg = {
      token: decrypt(e.token),
      phoneNumberId: decrypt(e.phoneNumberId),
      wabaId: decrypt(e.wabaId),
      appId: decrypt(e.appId),
      appSecret: decrypt(e.appSecret),
      verifyToken: decrypt(e.verifyToken),
    };
  } catch {
    cfg = null;
    info = { ...info, status: 'error', error: 'No se pueden leer las claves guardadas (puede que haya cambiado SESSION_SECRET). Desconecta y vuelve a conectar.' };
  }
  setInterval(() => forgetOldCloudMessages().catch(() => {}), 6 * 3600e3).unref();
}

export function publicState() {
  if (!info) return { status: 'desconectado', graph_version: GRAPH_VERSION };
  return {
    status: info.status,
    verified_name: info.verified_name ?? null,
    phone_masked: maskPhone(info.display_phone),
    ids: info.masked ?? {},
    token: dots(),
    app_secret: dots(),
    webhook: info.webhook ?? null,
    warnings: info.warnings ?? [],
    connected_at: info.connected_at ?? null,
    last_inbound_at: info.last_inbound_at ?? null,
    error: info.error ?? null,
    graph_version: GRAPH_VERSION,
  };
}

const pushState = () => toPanel('wa-cloud:status', publicState());
export const isConnected = () => Boolean(cfg && info && (info.status === 'conectado' || info.status === 'falta_webhook'));

// Número de la clínica para el botón de WhatsApp de la web (solo si está conectado de verdad).
export function publicNumber() {
  if (!cfg || info?.status !== 'conectado' || !info.display_phone) return null;
  const digits = String(info.display_phone).replace(/\D/g, '');
  if (digits.length < 8) return null;
  return { display: info.display_phone, link: `https://wa.me/${digits}` };
}

// Para el botón «Copiar» del panel (conexión a mano). Solo para usuarios del panel.
export const getVerifyToken = () => cfg?.verifyToken ?? null;

// ---------- Conectar ----------
const onlyDigits = (v) => String(v ?? '').replace(/\D/g, '');
const clean = (v) => String(v ?? '').trim().replace(/\s+/g, '');

export async function connect(input, baseUrl) {
  const v = {
    token: clean(input.token),
    phoneNumberId: onlyDigits(input.phoneNumberId),
    wabaId: onlyDigits(input.wabaId),
    appId: onlyDigits(input.appId),
    appSecret: clean(input.appSecret),
  };
  const labels = {
    token: 'el token permanente',
    phoneNumberId: 'el identificador del número de teléfono',
    wabaId: 'el identificador de la cuenta de WhatsApp Business',
    appId: 'el identificador de la app',
    appSecret: 'la clave secreta de la app',
  };
  const missing = Object.keys(labels).filter((k) => !v[k]);
  if (missing.length) return { ok: false, error: `Falta ${missing.map((k) => labels[k]).join(', ')}.` };
  if (!/^[a-f0-9]{32}$/i.test(v.appSecret)) return { ok: false, error: 'La clave secreta de la app no tiene el formato de Meta (32 letras y números). Cópiala otra vez con «Mostrar».' };

  const steps = [];
  const warnings = [];
  const fail = (error) => ({ ok: false, error, steps });

  // 1. La app y su clave secreta.
  try {
    const app = await graph(v.appId, { token: appToken(v), query: { fields: 'id,name' } });
    steps.push(`App de Meta: «${app.name}»`);
  } catch (err) {
    return fail(explain(err, 'app'));
  }
  // 2. El token: que valga, que sea de esta app, que tenga los permisos y si caduca.
  try {
    const d = (await graph('debug_token', { token: appToken(v), query: { input_token: v.token } })).data ?? {};
    if (!d.is_valid) return fail('El token no es válido o ha caducado. Genera el token permanente del usuario del sistema y pégalo otra vez.');
    if (String(d.app_id) !== v.appId) return fail('El token es de otra app. Al generarlo en el usuario del sistema, elige esta app.');
    const scopes = d.scopes ?? [];
    const lack = ['whatsapp_business_messaging', 'whatsapp_business_management'].filter((x) => !scopes.includes(x));
    if (lack.length) return fail(`Al token le faltan permisos: ${lack.join(' y ')}. Genéralo otra vez marcándolos.`);
    if (d.expires_at && d.expires_at !== 0) {
      const when = new Date(d.expires_at * 1000).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' });
      warnings.push(`Este token caduca (${when}). Para que no se corte, usa el permanente del usuario del sistema (caducidad «Nunca»).`);
    }
    steps.push(d.expires_at === 0 ? 'Token permanente con los permisos de WhatsApp' : 'Token válido con los permisos de WhatsApp');
  } catch (err) {
    return fail(explain(err, 'token'));
  }
  // 3. El número de teléfono.
  let phone;
  try {
    phone = await graph(v.phoneNumberId, { token: v.token, query: { fields: 'display_phone_number,verified_name,quality_rating' } });
    steps.push(`Número: ${maskPhone(phone.display_phone_number)}${phone.verified_name ? ` («${phone.verified_name}»)` : ''}`);
  } catch (err) {
    return fail(explain(err, 'phone'));
  }
  // 4. La cuenta de WhatsApp Business, y que el número sea suyo.
  try {
    const nums = await graph(`${v.wabaId}/phone_numbers`, { token: v.token, query: { fields: 'id', limit: 100 } });
    if (!(nums.data ?? []).some((n) => String(n.id) === v.phoneNumberId))
      return fail('Ese número no pertenece a esa cuenta de WhatsApp Business. Revisa los dos identificadores en «WhatsApp → Configuración de la API».');
    steps.push('La cuenta de WhatsApp Business es la del número');
  } catch (err) {
    return fail(explain(err, 'waba'));
  }

  // 5. Se guarda todo cifrado antes de dar de alta el webhook: Meta lo comprueba en ese momento.
  const sameAccount = cfg && cfg.phoneNumberId === v.phoneNumberId;
  cfg = { ...v, verifyToken: sameAccount ? cfg.verifyToken : randomBytes(24).toString('base64url') };
  info = {
    status: 'conectando',
    display_phone: phone.display_phone_number,
    verified_name: phone.verified_name ?? null,
    masked: { phoneNumberId: lastDigits(v.phoneNumberId), wabaId: lastDigits(v.wabaId), appId: lastDigits(v.appId) },
    connected_at: now(),
    warnings,
    webhook: null,
    error: null,
  };
  await persist();

  // 6. El webhook.
  const webhook = await registerWebhook(baseUrl);
  info.webhook = webhook;
  info.status = webhook.ok ? 'conectado' : 'falta_webhook';
  await persist();
  pushState();
  steps.push(webhook.ok ? 'Webhook dado de alta en Meta y suscrito a los mensajes' : 'El webhook hay que darlo de alta a mano (abajo tienes los datos)');
  return { ok: true, steps, state: publicState() };
}

// Da de alta el webhook en Meta y comprueba que ha quedado bien.
async function registerWebhook(baseUrl) {
  const url = baseUrl ? `${String(baseUrl).replace(/\/+$/, '')}${WEBHOOK_PATH}` : null;
  const result = { url, ok: false, mode: 'manual', app_level: false, waba_level: false, problem: null, checked_at: now() };
  if (!url || !url.startsWith('https://') || /\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(url)) {
    result.problem = 'La app tiene que estar publicada en internet con https (Render) para que Meta pueda avisarla. Conéctalo desde el panel de la app publicada.';
    return result;
  }
  const problems = [];
  // a) Webhook de la app, suscrito a «messages».
  try {
    await graph(`${cfg.appId}/subscriptions`, {
      method: 'POST',
      token: appToken(cfg),
      form: { object: 'whatsapp_business_account', callback_url: url, verify_token: cfg.verifyToken, fields: 'messages', include_values: 'true' },
    });
  } catch (err) {
    problems.push(err.code === 2200 || /callback|verif/i.test(err.message) ? 'Meta no ha podido verificar la dirección del webhook.' : explain(err, 'webhook'));
  }
  // b) La cuenta de WhatsApp Business manda sus avisos a esta app y a esta dirección.
  try {
    await graph(`${cfg.wabaId}/subscribed_apps`, {
      method: 'POST',
      token: cfg.token,
      body: { override_callback_uri: url, verify_token: cfg.verifyToken },
    });
    result.waba_level = true;
  } catch (err) {
    // Sin dirección propia, al menos que la cuenta quede suscrita a la app.
    try {
      await graph(`${cfg.wabaId}/subscribed_apps`, { method: 'POST', token: cfg.token });
      result.waba_level = true;
    } catch {
      problems.push(explain(err, 'webhook'));
    }
  }
  // c) Comprobación: la app está suscrita a «messages».
  try {
    const subs = await graph(`${cfg.appId}/subscriptions`, { token: appToken(cfg) });
    const w = (subs.data ?? []).find((x) => x.object === 'whatsapp_business_account');
    result.app_level = Boolean(w && w.active !== false && (w.fields ?? []).some((f) => (f.name ?? f) === 'messages'));
    result.app_callback_matches = w?.callback_url === url;
  } catch {
    /* sin comprobación: se queda como a mano */
  }
  result.ok = result.waba_level && result.app_level;
  result.mode = result.ok ? 'auto' : 'manual';
  if (!result.ok) result.problem = problems[0] ?? 'Meta no ha confirmado la suscripción a «messages».';
  return result;
}

// «Comprobar de nuevo» desde el panel (por ejemplo, después de darlo de alta a mano).
export async function recheck(baseUrl) {
  if (!cfg) return { ok: false, error: 'WhatsApp oficial no está conectado.' };
  const webhook = await registerWebhook(baseUrl);
  // Si ya han llegado mensajes por el webhook, está funcionando aunque la comprobación no lo confirme.
  const working = Boolean(info.webhook?.confirmed_at);
  info.webhook = { ...webhook, verified_at: info.webhook?.verified_at, confirmed_at: info.webhook?.confirmed_at };
  info.status = webhook.ok || working ? 'conectado' : 'falta_webhook';
  await persist();
  pushState();
  return { ok: true, state: publicState() };
}

export async function disconnect() {
  if (cfg) {
    // Que Meta deje de mandar los mensajes de esta cuenta a la app.
    await graph(`${cfg.wabaId}/subscribed_apps`, { method: 'DELETE', token: cfg.token }).catch(() => {});
  }
  for (const t of typingTimers.values()) clearInterval(t);
  typingTimers.clear();
  lastInbound.clear();
  cfg = null;
  info = null;
  await deleteStored(STORE_KEY);
  pushState();
  return publicState();
}

// ---------- Webhook: verificación (GET) ----------
const same = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

export function verifyChallenge(query) {
  if (!cfg || query['hub.mode'] !== 'subscribe' || !same(query['hub.verify_token'], cfg.verifyToken)) return null;
  if (info) {
    info.webhook = { ...(info.webhook ?? {}), verified_at: now() };
    persist().catch(() => {});
    pushState();
  }
  return String(query['hub.challenge'] ?? '');
}

// ---------- Webhook: mensajes (POST) ----------
// Devuelve el código para contestar a Meta y, si vale, la tarea para después.
export function acceptWebhook(rawBody, signature) {
  if (!cfg) return { status: 404 };
  const expected = `sha256=${createHmac('sha256', cfg.appSecret).update(rawBody).digest('hex')}`;
  if (!same(signature, expected)) return { status: 401 };
  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400 };
  }
  return { status: 200, process: () => processPayload(body) };
}

async function processPayload(body) {
  if (body?.object !== 'whatsapp_business_account') return;
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const value = change.value ?? {};
      // Solo los mensajes del número conectado. Los avisos de entregado y leído (statuses) se ignoran.
      if (value.metadata?.phone_number_id && String(value.metadata.phone_number_id) !== cfg?.phoneNumberId) continue;
      for (const m of value.messages ?? []) {
        try {
          await handleMessage(m, value.contacts ?? []);
        } catch (err) {
          console.error('[whatsapp oficial] no se pudo procesar un mensaje:', err.message);
        }
      }
    }
  }
}

const MEDIA = { audio: 'un audio', voice: 'un audio', image: 'una foto', video: 'un vídeo', document: 'un documento', sticker: 'un sticker', contacts: 'un contacto' };

function textOf(m) {
  if (m.type === 'text') return m.text?.body ?? '';
  if (m.type === 'button') return m.button?.text ?? '';
  if (m.type === 'interactive') return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '';
  if (m.type === 'location') return '[Ha compartido una ubicación]';
  if (MEDIA[m.type]) {
    const caption = m[m.type]?.caption;
    return `[Ha enviado ${MEDIA[m.type]}${caption ? ` con el texto: «${caption}»` : ''}. Por aquí solo se puede leer texto.]`;
  }
  return '[Ha enviado un mensaje que no se puede leer aquí]';
}

async function handleMessage(m, contacts) {
  if (!m?.id || !cfg) return;
  // Meta reintenta si no le contestamos a tiempo: cada mensaje se procesa una sola vez.
  if (!(await markCloudMessageOnce(m.id))) return;
  if (m.type === 'system') {
    if (m.system?.type === 'user_changed_user_id') await renameCloudContact(m.system.previous_user_id, m.system.user_id);
    return;
  }
  if (m.type === 'reaction' || m.type === 'ephemeral') return;

  // Teléfono (wa_id/from) o, si el usuario usa nombre de usuario, solo su identificador (BSUID).
  const c = contacts.find((x) => (m.from && x.wa_id === m.from) || (m.from_user_id && x.user_id === m.from_user_id)) ?? contacts[0] ?? {};
  const waId = m.from ?? c.wa_id ?? null;
  const bsuid = m.from_user_id ?? c.user_id ?? null;
  const externalId = (await findCloudContactId([waId, bsuid])) ?? waId ?? bsuid;
  if (!externalId) return;
  const text = textOf(m).trim().slice(0, 1500);
  if (!text) return;

  lastInbound.set(externalId, m.id);
  if (info) {
    info.last_inbound_at = now();
    if (info.status !== 'conectado' || !info.webhook?.confirmed_at) {
      // Ha llegado un mensaje: el webhook funciona (aunque se diera de alta a mano).
      info.status = 'conectado';
      info.webhook = { ...(info.webhook ?? {}), ok: true, confirmed_at: now() };
      persist().catch(() => {});
      pushState();
    }
  }

  const r = await onIncoming({
    channel: 'whatsapp_oficial',
    externalId,
    phone: waId ? `+${waId}` : null,
    text,
    pushName: c.profile?.name ?? c.profile?.username ?? null,
  });
  // Leído al momento; y «escribiendo…» si va a contestar el asistente (si no, la recepción).
  const conv = r?.conversationId ? await getConversation(r.conversationId) : null;
  readAndType(m.id, conv?.mode === 'ia' && !r?.blocked);
}

function readAndType(messageId, typing) {
  if (!cfg) return Promise.resolve();
  return graph(`${cfg.phoneNumberId}/messages`, {
    method: 'POST',
    token: cfg.token,
    body: { messaging_product: 'whatsapp', status: 'read', message_id: messageId, ...(typing ? { typing_indicator: { type: 'text' } } : {}) },
  }).catch(() => {});
}

// ---------- Enviar ----------
const WINDOW_TEXT =
  'Han pasado más de 24 horas desde el último mensaje de este paciente. Meta no deja escribirle por WhatsApp oficial sin una plantilla aprobada: llámale o espera a que vuelva a escribir.';

// ¿Se le puede escribir ahora? (null = sí; si no, el motivo en español)
export async function cannotSend(contact) {
  if (!isConnected()) return 'WhatsApp oficial no está conectado. Conéctalo en Asistente → WhatsApp oficial.';
  const last = await lastPatientMessageAt(contact.id);
  if (!last || Date.now() - new Date(last).getTime() > WINDOW_MS) return WINDOW_TEXT;
  return null;
}

// México (521…) y Argentina (549…): Meta a veces quiere el número sin el 1 o el 9.
function alternativeNumber(n) {
  if (/^521\d{10}$/.test(n)) return `52${n.slice(3)}`;
  if (/^549\d{10}$/.test(n)) return `54${n.slice(3)}`;
  return null;
}
const NO_RETRY = new Set([131047, 190, 4, 17, 32, 613, 80007, 130429, 131048, 131056]);

function sendTo(id, text) {
  const isPhone = /^\d+$/.test(id);
  return graph(`${cfg.phoneNumberId}/messages`, {
    method: 'POST',
    token: cfg.token,
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      // Con teléfono, «to»; si Meta solo nos dio su identificador de usuario (BSUID), «recipient».
      ...(isPhone ? { to: id } : { recipient: id }),
      type: 'text',
      text: { preview_url: false, body: String(text).slice(0, 4096) },
    },
  });
}

export async function sendText(contact, text) {
  const why = await cannotSend(contact);
  if (why) throw new Error(why);
  const id = fixedNumbers.get(contact.external_id) ?? contact.external_id;
  try {
    return await sendTo(id, text);
  } catch (err) {
    if (err.code === 131047) throw new Error(WINDOW_TEXT);
    const alt = alternativeNumber(id);
    if (alt && !NO_RETRY.has(err.code)) {
      try {
        const r = await sendTo(alt, text);
        fixedNumbers.set(contact.external_id, alt);
        return r;
      } catch (err2) {
        throw new Error(explain(err2, 'send'));
      }
    }
    if (err.code === 131030) throw new Error('Con el número de prueba de Meta solo se puede escribir a los celulares agregados en «Para» (hasta 5). Añade este número en WhatsApp → Configuración de la API.');
    throw new Error(explain(err, 'send'));
  }
}

// «Escribiendo…» mientras piensa el asistente. Meta lo quita a los 25 s o al contestar: se renueva.
export async function typing(contact, on) {
  const key = contact.external_id;
  clearInterval(typingTimers.get(key));
  typingTimers.delete(key);
  const messageId = lastInbound.get(key);
  if (!on || !messageId || !cfg) return;
  await readAndType(messageId, true);
  const t = setInterval(() => readAndType(messageId, true), 20_000);
  t.unref();
  typingTimers.set(key, t);
  setTimeout(() => {
    clearInterval(t);
    if (typingTimers.get(key) === t) typingTimers.delete(key);
  }, 120_000).unref();
}
