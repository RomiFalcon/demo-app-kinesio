// Servidor: web de la clínica, API del panel, chat en directo, agenda y WhatsApp.
import './tz.js';
import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';

import {
  STAGES,
  addEvent,
  addMessage,
  checkDatabase,
  countUsers,
  findOrCreateContact,
  findUser,
  findWebContact,
  getContact,
  getConversation,
  getConversationByContact,
  getDefaultSettings,
  getMessages,
  getMetrics,
  getSettings,
  listContacts,
  listConversations,
  listEvents,
  loadSettings,
  markRead,
  saveSettings,
  setConversationMode,
  updateContact,
} from './db.js';
import {
  agendaConfig,
  bookAppointment,
  freeTimes,
  getAppointment,
  listAppointments,
  notifyPatient,
  parseLocal,
  sendDueReminders,
  setStatus,
  startOfDay,
  updateAppointment,
} from './agenda.js';
import { emit, pushMetrics, setIO } from './realtime.js';
import { publicContact, publicConversation, publicMessage } from './privacy.js';
import { fullConversation, handleIncoming, hasApiKey, moveStage, previewReply, receiveOrder, sendThroughChannel } from './assistant.js';
import { getOrderFile, listOrders, reviewOrder } from './orders.js';
import * as wa from './channels/whatsapp.js';
import * as cloud from './channels/whatsapp-cloud.js';
import { cannotSend, cloudEnabled } from './channels/send.js';
import { isAllowed } from './channels/wa-allowlist.js';
import {
  allowIpMessage,
  allowNewConversation,
  allowPreview,
  apiRateLimit,
  clientIp,
  closeSocket,
  loginBlocked,
  loginFailed,
  loginSucceeded,
  openSocket,
  waitText,
} from './limits.js';
import { isDemoRunning, runDemo } from './demo.js';
import { seed } from './seed.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3000);

// Base de datos en Supabase: se comprueba que responde, se leen los ajustes y,
// si está vacía (sin usuarios del panel), se cargan los datos de ejemplo.
await checkDatabase();
if (!(await countUsers())) {
  console.log('Base de datos vacía: cargando datos de ejemplo…');
  await seed();
}
await loadSettings();

const app = express();
const http = createServer(app);
// maxHttpBufferSize: ningún mensaje del chat necesita más de 16 KB.
const io = new Server(http, { cors: { origin: false }, maxHttpBufferSize: 16_000 });
setIO(io);

// En Render (y otros alojamientos) la app va detrás de un proxy con HTTPS: así la
// cookie del panel sale marcada como segura cuando se entra por https.
app.set('trust proxy', 1);

// ---------- WhatsApp oficial: webhook de Meta ----------
// Va antes que todo lo demás: la firma de Meta se comprueba sobre el cuerpo tal cual llega.
// Las claves y los mensajes nunca se escriben en los registros.
// Fotos y PDF (órdenes médicas) van por receiveOrder: se descargan recién ahí, ya pasado el filtro de números.
const onWhatsApp = (m) =>
  (m.media
    ? receiveOrder({ channel: m.channel, externalId: m.externalId, phone: m.phone, pushName: m.pushName, kind: m.media.kind, filename: m.media.filename, caption: m.text, getBuffer: m.media.download })
    : handleIncoming(m)
  ).catch((err) => console.error('[whatsapp]', err.message));
// En esta demo el WhatsApp oficial (API de Meta) está apagado: solo se usa la conexión por QR.
// Se vuelve a encender con WA_CLOUD_ENABLED=1 en .env. Apagado, el webhook y su API responden 404.
const CLOUD_ON = cloudEnabled();
// Los mensajes entrantes del WhatsApp oficial también pasan por la lista de números permitidos.
const onCloudMessage = (m) => (isAllowed(m.phone) ? onWhatsApp(m) : undefined);
if (CLOUD_ON) await cloud.load({ onMessage: onCloudMessage });
app.use([cloud.WEBHOOK_PATH, '/api/whatsapp-cloud'], (req, res, next) => (CLOUD_ON ? next() : res.sendStatus(404)));

app.get(cloud.WEBHOOK_PATH, (req, res) => {
  const challenge = cloud.verifyChallenge(req.query);
  if (challenge === null) return res.sendStatus(403);
  res.type('text/plain').send(challenge);
});
app.post(cloud.WEBHOOK_PATH, express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
  const r = cloud.acceptWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.get('x-hub-signature-256'));
  if (r.status === 401) console.warn('[whatsapp oficial] aviso rechazado: la firma no es de Meta');
  // A Meta se le contesta al momento; el mensaje se procesa después.
  res.sendStatus(r.status);
  if (r.process) setImmediate(() => r.process().catch((err) => console.error('[whatsapp oficial]', err.message)));
});

// Dirección pública de la app (en Render la pone Render en RENDER_EXTERNAL_URL).
const publicBaseUrl = (req) => process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;

if (!process.env.SESSION_SECRET) console.warn('Aviso: SESSION_SECRET no está en .env; las sesiones se pierden al reiniciar.');
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  proxy: true,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 12 },
});
app.use(sessionMiddleware);
app.use(express.json({ limit: '200kb' }));
// Tope de peticiones por IP a la API (panel y web).
app.use('/api', apiRateLimit);

const requireUser = (req, res, next) => (req.session.user ? next() : res.status(401).json({ error: 'No iniciaste sesión' }));
const int = (v) => Number.parseInt(v, 10);

// ---------- Acceso ----------
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body ?? {};
  const user = String(username ?? '').trim().toLowerCase().slice(0, 60);
  const ip = clientIp(req.headers, req.socket.remoteAddress);
  // Contra quien prueba contraseñas una tras otra: tras varios fallos, hay que esperar.
  const lock = loginBlocked(ip, user);
  if (lock.blocked) return res.status(429).json({ error: `Demasiados intentos fallidos. Esperá ${waitText(lock.retryMs)} y volvé a probar.` });
  const u = await findUser(user);
  if (!u || !bcrypt.compareSync(String(password ?? ''), u.password_hash)) {
    loginFailed(ip, user);
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  }
  loginSucceeded(user);
  req.session.regenerate(() => {
    req.session.user = { id: u.id, name: u.name, username: u.username, role: u.role };
    res.json(req.session.user);
  });
});
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', (req, res) => (req.session.user ? res.json(req.session.user) : res.status(401).json(null)));

// ---------- Datos del panel ----------
app.get('/api/bootstrap', requireUser, async (req, res) => {
  const [metrics, conversations, contacts, appointments, events, orders] = await Promise.all([
    getMetrics(),
    listConversations(),
    listContacts(),
    listAppointments(),
    listEvents(),
    listOrders(),
  ]);
  res.json({
    user: req.session.user,
    metrics,
    conversations: conversations.map(publicConversation),
    contacts: contacts.map(publicContact),
    appointments,
    orders,
    agenda: agendaConfig(),
    events,
    whatsapp: wa.publicState(),
    whatsappCloud: cloudEnabled() ? cloud.publicState() : { status: 'desactivado' },
    hasApiKey: hasApiKey(),
    demoRunning: isDemoRunning(),
    clinic: { name: getSettings().clinica, assistant: getSettings().asistente.nombre },
  });
});

app.get('/api/conversations/:id/messages', requireUser, async (req, res) => {
  const conv = await getConversation(int(req.params.id));
  if (!conv) return res.status(404).json({ error: 'No existe' });
  await markRead(conv.id);
  emit.conversation(await fullConversation(conv.id));
  const [messages, contact] = await Promise.all([getMessages(conv.id), getContact(conv.contact_id)]);
  res.json({ messages: messages.map(publicMessage), contact: publicContact(contact) });
});

app.post('/api/conversations/:id/takeover', requireUser, async (req, res) => {
  const conv = await getConversation(int(req.params.id));
  if (!conv) return res.status(404).json({ error: 'No existe' });
  await setConversationMode(conv.id, 'humano', req.session.user.name);
  const contact = await getContact(conv.contact_id);
  emit.event(await addEvent({ type: 'takeover', contactId: contact.id, text: `${req.session.user.name} toma el control de la conversación con ${contact.name ?? 'un contacto'}` }));
  const full = await fullConversation(conv.id);
  emit.conversation(full);
  if (contact.channel === 'web') io.to(`visitor:${contact.external_id}`).emit('chat:agent', { name: req.session.user.name });
  res.json(publicConversation(full));
});

app.post('/api/conversations/:id/release', requireUser, async (req, res) => {
  const conv = await getConversation(int(req.params.id));
  if (!conv) return res.status(404).json({ error: 'No existe' });
  await setConversationMode(conv.id, 'ia', null);
  const contact = await getContact(conv.contact_id);
  emit.event(await addEvent({ type: 'release', contactId: contact.id, text: `${req.session.user.name} devuelve la conversación al asistente` }));
  const full = await fullConversation(conv.id);
  emit.conversation(full);
  if (contact.channel === 'web') io.to(`visitor:${contact.external_id}`).emit('chat:agent', { name: null });
  res.json(publicConversation(full));
});

app.post('/api/conversations/:id/messages', requireUser, async (req, res) => {
  const conv = await getConversation(int(req.params.id));
  const text = String(req.body?.text ?? '').trim().slice(0, 2000);
  if (!conv || !text) return res.status(400).json({ error: 'Falta el mensaje' });
  const contact = await getContact(conv.contact_id);
  // WhatsApp fuera de WA_ALLOWED_NUMBERS (o el oficial fuera de las 24 horas): no se envía, así que ni se guarda.
  const blocked = await cannotSend(contact);
  if (blocked && (contact.channel === 'whatsapp' || contact.channel === 'whatsapp_oficial')) return res.status(409).json({ error: blocked });
  // Escribir desde el panel toma el control automáticamente.
  if (conv.mode !== 'humano') {
    await setConversationMode(conv.id, 'humano', req.session.user.name);
    if (contact.channel === 'web') io.to(`visitor:${contact.external_id}`).emit('chat:agent', { name: req.session.user.name });
  }
  const msg = await addMessage({ conversationId: conv.id, author: 'recepcion', authorName: req.session.user.name, text });
  await markRead(conv.id);
  emit.message(conv.id, msg);
  emit.conversation(await fullConversation(conv.id));
  pushMetrics();
  try {
    await sendThroughChannel(contact, text, { author: 'recepcion', authorName: req.session.user.name });
  } catch (err) {
    return res.status(502).json({ error: `Guardado, pero no se pudo enviar: ${err.message}` });
  }
  res.json(publicMessage(msg));
});

app.patch('/api/contacts/:id', requireUser, async (req, res) => {
  let contact = await getContact(int(req.params.id));
  if (!contact) return res.status(404).json({ error: 'No existe' });
  const b = req.body ?? {};
  // Texto opcional: si viene, se limpia y se recorta; vacío = borrar el dato.
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) || null : undefined);
  if (b.urgency !== undefined && b.urgency !== null && b.urgency !== '' && !['baja', 'media', 'alta'].includes(b.urgency))
    return res.status(400).json({ error: 'La urgencia tiene que ser baja, media o alta' });
  if (b.stage !== undefined && !STAGES.includes(b.stage)) return res.status(400).json({ error: 'Etapa no válida' });
  if (typeof b.name === 'string' && !b.name.trim() && contact.name) return res.status(400).json({ error: 'El nombre no puede quedar vacío' });
  // El teléfono solo se escribe (nunca vuelve completo al panel). Vacío = no cambiarlo.
  let phone;
  if (typeof b.phone === 'string' && b.phone.trim()) {
    phone = b.phone.replace(/[^\d+]/g, '').slice(0, 20);
    if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'El teléfono tiene que tener al menos 10 cifras (por ejemplo, +54 9 11 1234-5678)' });
  }

  const fields = {
    name: text(b.name, 80),
    reason: text(b.reason, 200),
    since: text(b.since, 80),
    summary: text(b.summary, 500),
    language: text(b.language, 30),
    urgency: b.urgency === undefined ? undefined : b.urgency || null,
    tags: Array.isArray(b.tags) ? [...new Set(b.tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, 8) : undefined,
    phone,
  };
  const changed = Object.entries(fields).filter(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(contact[k]));

  if (b.stage && b.stage !== contact.stage) contact = await moveStage(contact, b.stage, { manual: true });
  if (changed.length) {
    contact = await updateContact(contact.id, Object.fromEntries(changed));
    emit.contact(contact);
    // Los cambios de etiquetas sueltas (quitar o añadir una) no llenan la actividad; editar la ficha, sí.
    if (changed.some(([k]) => k !== 'tags')) {
      emit.event(await addEvent({ type: 'contact', contactId: contact.id, text: `${req.session.user.name} edita la ficha de ${contact.name ?? 'un contacto'}` }));
    }
  }
  pushMetrics();
  res.json(publicContact(contact));
});

// ---------- Agenda ----------
const actorOf = (req) => ({ kind: 'recepcion', name: req.session.user.name });
const today0 = () => startOfDay(new Date());

// Avisa al paciente por su canal; si falla, la cita queda guardada igual.
async function tryNotify(req, id, kind) {
  try {
    const r = await notifyPatient(id, kind, { author: 'recepcion', authorName: req.session.user.name });
    return r.sent ? null : r.reason;
  } catch (err) {
    return `No se pudo enviar el aviso: ${err.message}`;
  }
}

app.get('/api/agenda/slots', requireUser, async (req, res) => {
  const date = parseLocal(String(req.query.date ?? ''));
  if (!date) return res.status(400).json({ error: 'Falta el día' });
  const duration = Math.min(240, Math.max(10, int(req.query.duration) || 45));
  const slots = await freeTimes(getSettings(), {
    date,
    therapist: req.query.therapist ? String(req.query.therapist) : null,
    service: req.query.service ? String(req.query.service) : null,
    duration,
    excludeId: int(req.query.exclude) || null,
    minStart: new Date(),
  });
  res.json({ slots });
});

app.post('/api/appointments', requireUser, async (req, res) => {
  const b = req.body ?? {};
  let contactId = int(b.contact_id);
  // Paciente nuevo que llama o viene en persona: se crea el contacto (canal «teléfono»).
  if (!contactId && typeof b.new_contact?.name === 'string' && b.new_contact.name.trim()) {
    const phone = String(b.new_contact.phone ?? '').replace(/[^\d+]/g, '').slice(0, 20) || null;
    const { contact } = await findOrCreateContact({ channel: 'telefono', externalId: `tel:${randomUUID()}`, phone, name: b.new_contact.name.trim().slice(0, 80) });
    contactId = contact.id;
    emit.event(await addEvent({ type: 'contact', contactId, text: `${req.session.user.name} agrega a ${contact.name} (por teléfono)` }));
    emit.contact(contact);
  }
  if (!contactId || !(await getContact(contactId))) return res.status(400).json({ error: 'Elegí un paciente' });
  const start = parseLocal(String(b.starts_at ?? ''));
  if (!start) return res.status(400).json({ error: 'Elegí día y hora' });
  const r = await bookAppointment({
    contactId,
    start,
    duration: b.duration,
    therapist: b.therapist || null,
    service: b.service || null,
    reason: typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) || null : null,
    notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 500) || null : null,
    status: b.status === 'pendiente' ? 'pendiente' : 'confirmada',
    actor: actorOf(req),
    requestId: int(b.request_id) || null,
    minStart: today0(),
  });
  if (!r.ok) return res.status(409).json({ error: r.motivo });
  const warning = b.notify ? await tryNotify(req, r.appointment.id, r.appointment.status === 'pendiente' ? 'pendiente' : 'reservada') : null;
  res.json({ appointment: r.appointment, warning });
});

app.patch('/api/appointments/:id', requireUser, async (req, res) => {
  const b = req.body ?? {};
  const before = await getAppointment(int(req.params.id));
  if (!before) return res.status(404).json({ error: 'No existe ese turno' });
  const start = b.starts_at !== undefined ? parseLocal(String(b.starts_at)) : null;
  if (b.starts_at !== undefined && !start) return res.status(400).json({ error: 'Elegí día y hora' });
  const r = await updateAppointment(
    before.id,
    {
      start,
      therapist: b.therapist || null,
      duration: b.duration,
      service: b.service,
      reason: typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) : undefined,
      notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 500) : undefined,
    },
    actorOf(req),
    { minStart: today0() },
  );
  if (!r.ok) return res.status(409).json({ error: r.motivo });
  let appointment = r.appointment;
  if (b.status && b.status !== appointment.status) {
    const st = await setStatus(appointment.id, b.status, actorOf(req));
    if (!st.ok) return res.status(409).json({ error: st.motivo });
    appointment = st.appointment;
  }
  let warning = null;
  if (b.notify && (r.moved || r.scheduled)) warning = await tryNotify(req, appointment.id, r.moved ? 'movida' : appointment.status === 'pendiente' ? 'pendiente' : 'reservada');
  res.json({ appointment, moved: r.moved, warning });
});

app.post('/api/appointments/:id/status', requireUser, async (req, res) => {
  const status = String(req.body?.status ?? '');
  const r = await setStatus(int(req.params.id), status, actorOf(req));
  if (!r.ok) return res.status(r.motivo === 'No existe esa cita' ? 404 : 409).json({ error: r.motivo });
  let warning = null;
  if (req.body?.notify && (status === 'confirmada' || status === 'cancelada')) warning = await tryNotify(req, r.appointment.id, status);
  res.json({ appointment: r.appointment, warning });
});

app.post('/api/appointments/:id/notify', requireUser, async (req, res) => {
  const kind = ['reservada', 'confirmada', 'movida', 'cancelada', 'recordatorio'].includes(req.body?.kind) ? req.body.kind : 'movida';
  if (!(await getAppointment(int(req.params.id)))) return res.status(404).json({ error: 'No existe ese turno' });
  const warning = await tryNotify(req, int(req.params.id), kind);
  if (warning) return res.status(409).json({ error: warning });
  res.json({ ok: true });
});

// ---------- Órdenes médicas ----------
// El archivo solo se ve con sesión del panel; nunca se cachea.
app.get('/api/orders/:id/file', requireUser, async (req, res) => {
  const f = await getOrderFile(int(req.params.id));
  if (!f) return res.status(404).json({ error: 'No existe esa orden' });
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[f.mime] ?? 'bin';
  res.set({
    'Content-Type': f.mime,
    'Content-Disposition': `inline; filename="orden-${int(req.params.id)}.${ext}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(f.data);
});

app.post('/api/orders/:id/review', requireUser, async (req, res) => {
  const status = String(req.body?.status ?? '');
  const r = await reviewOrder(int(req.params.id), status, { note: req.body?.note, actor: actorOf(req), notify: req.body?.notify !== false });
  if (!r.ok) return res.status(r.motivo === 'No existe esa orden' ? 404 : 400).json({ error: r.motivo });
  res.json({ order: r.order, warning: r.warning });
});

// ---------- Asistente ----------
app.get('/api/settings', requireUser, (req, res) => res.json({ settings: getSettings(), hasApiKey: hasApiKey() }));

function validSettings(s) {
  const okAgenda =
    s?.agenda === undefined ||
    (typeof s.agenda === 'object' &&
      Array.isArray(s.agenda.apertura) &&
      s.agenda.apertura.length === 7 &&
      s.agenda.apertura.every((d) => d === null || (Array.isArray(d) && d.length === 2 && d.every((x) => /^\d{1,2}:\d{2}$/.test(x)))));
  return (
    s && typeof s === 'object' && typeof s.clinica === 'string' && s.asistente && typeof s.asistente.nombre === 'string' &&
    Array.isArray(s.servicios) && Array.isArray(s.horario) && Array.isArray(s.faq) && Array.isArray(s.mutuas) && Array.isArray(s.equipo) && okAgenda
  );
}
app.put('/api/settings', requireUser, async (req, res) => {
  const s = req.body?.settings;
  if (!validSettings(s)) return res.status(400).json({ error: 'Faltan campos del asistente' });
  await saveSettings(s);
  io.to('panel').emit('settings:updated', s);
  emit.agendaConfig(agendaConfig());
  emit.event(await addEvent({ type: 'settings', text: `${req.session.user.name} actualiza la configuración del asistente` }));
  res.json({ settings: getSettings() });
});
app.post('/api/settings/reset', requireUser, async (req, res) => {
  const s = getDefaultSettings();
  await saveSettings(s);
  io.to('panel').emit('settings:updated', s);
  emit.agendaConfig(agendaConfig());
  res.json({ settings: getSettings() });
});
app.post('/api/assistant/preview', requireUser, async (req, res) => {
  const lim = allowPreview(req.session.user.id);
  if (!lim.ok) return res.status(429).json({ error: `Hiciste muchas pruebas seguidas. Esperá ${waitText(lim.retryMs)}.` });
  const history = (req.body?.history ?? [])
    .filter((h) => (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .slice(-20);
  const s = validSettings(req.body?.settings) ? { ...getSettings(), ...req.body.settings } : undefined;
  try {
    res.json({ reply: await previewReply(history, s) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------- WhatsApp (por QR) ----------
app.get('/api/whatsapp', requireUser, (req, res) => res.json(wa.publicState()));
app.post('/api/whatsapp/connect', requireUser, async (req, res) => res.json(await wa.start({ onMessage: onWhatsApp })));
app.post('/api/whatsapp/logout', requireUser, async (req, res) => res.json(await wa.logout()));

// ---------- WhatsApp oficial (API de WhatsApp Cloud) ----------
app.get('/api/whatsapp-cloud', requireUser, (req, res) => res.json(cloud.publicState()));
app.post('/api/whatsapp-cloud/connect', requireUser, async (req, res) => {
  // Lo que se pega en el formulario no se guarda en ningún registro.
  const b = req.body ?? {};
  try {
    const r = await cloud.connect(
      { token: b.token, phoneNumberId: b.phoneNumberId, wabaId: b.wabaId, appId: b.appId, appSecret: b.appSecret },
      publicBaseUrl(req),
    );
    if (!r.ok) return res.status(400).json({ error: r.error, steps: r.steps ?? [] });
    emit.event(await addEvent({ type: 'settings', text: `${req.session.user.name} conecta el WhatsApp oficial${r.state.verified_name ? ` (${r.state.verified_name})` : ''}` }));
    res.json(r);
  } catch (err) {
    console.error('[whatsapp oficial] error al conectar:', err.message);
    res.status(500).json({ error: err.message?.startsWith('Falta SESSION_SECRET') ? err.message : 'No se pudo terminar la conexión. Volvé a intentar en un momento.' });
  }
});
app.post('/api/whatsapp-cloud/recheck', requireUser, async (req, res) => {
  const r = await cloud.recheck(publicBaseUrl(req));
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json(r);
});
app.get('/api/whatsapp-cloud/verify-token', requireUser, (req, res) => {
  const token = cloud.getVerifyToken();
  if (!token) return res.status(404).json({ error: 'WhatsApp oficial no está conectado.' });
  res.set('Cache-Control', 'no-store').json({ token });
});
app.post('/api/whatsapp-cloud/disconnect', requireUser, async (req, res) => {
  const state = await cloud.disconnect();
  emit.event(await addEvent({ type: 'settings', text: `${req.session.user.name} desconecta el WhatsApp oficial` }));
  res.json(state);
});

// ---------- Demo ----------
app.post('/api/demo', requireUser, async (req, res) => {
  const started = await runDemo();
  if (started) emit.event(await addEvent({ type: 'demo', text: 'Modo demo: entran pacientes simulados' }));
  io.to('panel').emit('demo:status', { running: true });
  res.json({ started });
});

// ---------- Comprobación de salud (Render la usa para saber si la app está viva) ----------
app.get('/healthz', async (req, res) => {
  try {
    await checkDatabase();
    res.json({ ok: true });
  } catch (err) {
    res.status(503).json({ ok: false, error: 'Sin conexión con la base de datos' });
  }
});

// ---------- Público: datos para el widget ----------
const VISITOR_RE = /^[a-z0-9-]{12,64}$/i;
app.get('/api/public/clinic', (req, res) => {
  const s = getSettings();
  // whatsapp: el número oficial de la clínica, solo si está conectado (para el botón de la web).
  res.json({ clinic: s.clinica, assistant: s.asistente.nombre, whatsapp: cloudEnabled() ? cloud.publicNumber() : null });
});
app.get('/api/public/chat', async (req, res) => {
  const visitor = String(req.query.visitor ?? '');
  if (!VISITOR_RE.test(visitor)) return res.json({ messages: [], agent: null });
  const c = await findWebContact(visitor);
  if (!c) return res.json({ messages: [], agent: null });
  const conv = await getConversationByContact(c.id);
  res.json({
    messages: conv ? (await getMessages(conv.id)).map(({ author, author_name, text, created_at }) => ({ author, authorName: author_name, text, created_at })) : [],
    agent: conv?.mode === 'humano' ? conv.handled_by : null,
  });
});

// Chat de la web: el paciente adjunta la orden médica (foto o PDF, hasta 8 MB).
app.post('/api/public/orden', express.raw({ type: () => true, limit: '9mb' }), async (req, res) => {
  const visitor = String(req.query.visitor ?? '');
  if (!VISITOR_RE.test(visitor)) return res.status(400).json({ error: 'Falta el chat' });
  const ip = clientIp(req.headers, req.socket.remoteAddress);
  const byIp = allowIpMessage(ip);
  if (!byIp.ok) return res.status(429).json({ error: `Mandaste muchos mensajes seguidos. Esperá ${waitText(byIp.retryMs)}.` });
  if (!(await findWebContact(visitor))) {
    const fresh = allowNewConversation(ip);
    if (!fresh.ok) return res.status(429).json({ error: `Se abrieron muchas conversaciones desde tu conexión. Esperá ${waitText(fresh.retryMs)}.` });
  }
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const filename = (() => {
    try {
      return decodeURIComponent(String(req.get('x-filename') ?? '')).slice(0, 120) || null;
    } catch {
      return null;
    }
  })();
  const kind = body.toString('latin1', 0, 5) === '%PDF-' ? 'PDF' : 'foto';
  const r = await receiveOrder({ channel: 'web', externalId: visitor, kind, filename, getBuffer: async () => body });
  if (r.blocked) return res.status(429).json({ error: `Mandaste muchos archivos seguidos. Esperá ${waitText(r.retryMs)}.` });
  if (!r.ok) return res.status(400).json({ error: r.motivo });
  res.json({ ok: true });
});
// Archivo de más de 9 MB: Express corta antes y se contesta claro.
app.use('/api/public/orden', (err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'El archivo pesa más de 8 MB.' });
  next(err);
});

// ---------- Sockets ----------
io.engine.use(sessionMiddleware);
// Visitantes de la web que ya tienen conversación (para no contar dos veces una conversación nueva).
const knownVisitors = new Set();
const busyText = (ms) => `Escribiste muchos mensajes seguidos. Esperá ${waitText(ms)} y volvé a escribirnos, por favor.`;

io.on('connection', (socket) => {
  const user = socket.request.session?.user;
  if (user) socket.join('panel');
  const ip = clientIp(socket.handshake.headers, socket.handshake.address);

  // Demasiadas conexiones abiertas desde la misma IP: se corta (el panel no cuenta).
  if (!user) {
    if (!openSocket(ip)) {
      socket.emit('chat:error', { error: 'Hay demasiadas conexiones abiertas desde tu red. Cerrá alguna pestaña y volvé a intentar.' });
      return socket.disconnect(true);
    }
    socket.on('disconnect', () => closeSocket(ip));
  }

  let visitorId = null;
  socket.on('chat:join', ({ visitorId: id } = {}) => {
    if (!VISITOR_RE.test(String(id))) return;
    visitorId = String(id);
    socket.join(`visitor:${visitorId}`);
  });
  socket.on('chat:send', async ({ text } = {}) => {
    if (!visitorId) return;
    const clean = String(text ?? '').trim().slice(0, 1500);
    if (!clean) return;
    try {
      // Límite por IP (aunque cambie de navegador o borre sus datos).
      const byIp = allowIpMessage(ip);
      if (!byIp.ok) return socket.emit('chat:error', { error: busyText(byIp.retryMs) });
      // Conversaciones nuevas desde la misma IP.
      if (!knownVisitors.has(visitorId)) {
        if (!(await findWebContact(visitorId))) {
          const fresh = allowNewConversation(ip);
          if (!fresh.ok) return socket.emit('chat:error', { error: `Se abrieron muchas conversaciones nuevas desde tu conexión. Esperá ${waitText(fresh.retryMs)}, por favor.` });
        }
        if (knownVisitors.size > 50_000) knownVisitors.clear();
        knownVisitors.add(visitorId);
      }
      // Límite por persona (dentro de handleIncoming).
      const r = await handleIncoming({ channel: 'web', externalId: visitorId, text: clean });
      if (r.blocked) return socket.emit('chat:error', { error: busyText(r.retryMs) });
      // Eco a otras pestañas del mismo visitante.
      socket.to(`visitor:${visitorId}`).emit('chat:message', { author: 'paciente', text: clean, created_at: new Date().toISOString() });
    } catch (err) {
      console.error('[chat web]', err);
      socket.emit('chat:error', { error: 'No pudimos guardar tu mensaje. Intentá de nuevo en un momento.' });
    }
  });
});


// Si algo falla al hablar con la base de datos, el panel recibe un error claro en vez de colgarse.
app.use('/api', (err, req, res, next) => {
  console.error('[api]', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Algo falló en el servidor. Intentá de nuevo en un momento.' });
});

// ---------- Archivos estáticos ----------
const panelDist = join(root, 'server', 'public', 'panel');
if (existsSync(panelDist)) {
  app.use('/panel', express.static(panelDist));
  app.get(/^\/panel(\/.*)?$/, (req, res) => res.sendFile(join(panelDist, 'index.html')));
} else {
  app.get(/^\/panel(\/.*)?$/, (req, res) =>
    res.redirect(`http://localhost:${process.env.PANEL_DEV_PORT || 5173}${req.originalUrl}`),
  );
}
app.use(express.static(join(root, 'web'), { extensions: ['html'] }));

http.listen(PORT, () => {
  console.log(`\n  Web del centro:     http://localhost:${PORT}`);
  console.log(`  Panel:              http://localhost:${PORT}/panel`);
  console.log(`  IA:                 ${hasApiKey() ? 'OpenRouter (' + getSettings().asistente.modelo + ')' : 'sin clave → respuestas de ejemplo'}\n`);
  if (wa.hasSavedSession()) wa.start({ onMessage: onWhatsApp });
});

// Recordatorios de turno el día antes (cada 5 minutos se mira si toca alguno).
// DESACTIVAR_RECORDATORIOS=1 es para probar en local contra la misma base de datos sin mandar nada.
if (process.env.DESACTIVAR_RECORDATORIOS !== '1') {
  setInterval(() => sendDueReminders().catch((e) => console.error('[recordatorios]', e)), 5 * 60 * 1000);
  setTimeout(() => sendDueReminders().catch((e) => console.error('[recordatorios]', e)), 15 * 1000);
}

// Evita que una excepción suelta tire el servidor durante una demo.
process.on('unhandledRejection', (e) => console.error('[sin capturar]', e));
