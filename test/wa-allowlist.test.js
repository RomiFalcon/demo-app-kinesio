// Pruebas del filtro de WhatsApp (WA_ALLOWED_NUMBERS). No necesitan Supabase, ni OpenRouter,
// ni escanear un QR: se simulan los mensajes que manda Baileys y un WhatsApp conectado falso.
// Correr con: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

// db.js exige DATABASE_URL al importarse; acá no se conecta nunca a nada.
process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
process.env.DATA_DIR ||= new URL('../data-test', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');

const { canonical, isAllowed } = await import('../server/channels/wa-allowlist.js');
const wa = await import('../server/channels/whatsapp.js');
const send = await import('../server/channels/send.js');

// Números ficticios (los reales van solo en .env).
const PERMITIDO = '5491100000001'; // +54 9 11 0000-0001
const OTRO_PERMITIDO = '5492230000002'; // +54 9 223 000-0002 (Mar del Plata)
const NO_PERMITIDO = '5491199999999';
const jid = (n) => `${n}@s.whatsapp.net`;
const lid = '123456789012345@lid';

function setList(v) {
  process.env.WA_ALLOWED_NUMBERS = v;
}
const msg = (remoteJid, text, extra = {}) => ({ key: { remoteJid, fromMe: false, ...extra }, message: { conversation: text }, pushName: 'Prueba' });

function fakeSocket() {
  const sent = [];
  const presence = [];
  return {
    sent,
    presence,
    sendMessage: async (to, body) => sent.push({ to, body }),
    sendPresenceUpdate: async (kind, to) => presence.push({ kind, to }),
  };
}

test('normaliza los formatos argentinos al mismo número', () => {
  const forms = ['+54 9 11 0000-0001', '54 11 15 0000 0001', '5491100000001', '+54 011 15 0000-0001', '0054 9 11 0000 0001'];
  for (const f of forms) assert.equal(canonical(f), '541100000001', f);
  assert.equal(canonical('+54 9 223 000-0002'), '542230000002');
  assert.equal(canonical('+54 223 15 000-0002'), '542230000002');
  assert.equal(canonical('abc'), null);
});

test('lista vacía: no se procesa ni se envía nada', async () => {
  setList('');
  const delivered = [];
  const n = wa.processUpsert({ type: 'notify', messages: [msg(jid(PERMITIDO), 'hola')] }, (m) => delivered.push(m));
  assert.equal(n, 0);
  assert.equal(delivered.length, 0);
  assert.equal(isAllowed(PERMITIDO), false);

  const sock = fakeSocket();
  wa.__setTestSocket(sock);
  await assert.rejects(wa.whatsapp.sendText(jid(PERMITIDO), 'hola'), /no autorizado/);
  assert.equal(sock.sent.length, 0);
  wa.__setTestSocket(null);
});

test('entrada: solo pasan los números de la lista', () => {
  setList(`+54 9 11 0000-0001, +54 223 15 000-0002`);
  const delivered = [];
  const n = wa.processUpsert(
    {
      type: 'notify',
      messages: [
        msg(jid(PERMITIDO), 'quiero un turno'), // permitido
        msg(jid(OTRO_PERMITIDO), 'hola'), // permitido (escrito con 15 en .env)
        msg(jid(NO_PERMITIDO), 'hola, ¿atienden hoy?'), // NO permitido
        msg(lid, 'hola desde un @lid sin número'), // sin número identificable
        msg(lid, 'hola desde un @lid con número permitido', { remoteJidAlt: jid(PERMITIDO) }), // @lid con número alternativo permitido
        msg(lid, 'hola desde un @lid con número no permitido', { remoteJidAlt: jid(NO_PERMITIDO) }),
        msg('120363000000000000@g.us', 'grupo'), // grupos: nunca
        { key: { remoteJid: jid(PERMITIDO), fromMe: true }, message: { conversation: 'mío' } }, // mensajes propios: nunca
      ],
    },
    (m) => delivered.push(m),
  );
  assert.equal(n, 3);
  assert.deepEqual(
    delivered.map((d) => d.text),
    ['quiero un turno', 'hola', 'hola desde un @lid con número permitido'],
  );
  assert.ok(delivered.every((d) => isAllowed(d.phone)));
});

test('entrada: tipo distinto de notify (historial) se ignora', () => {
  setList(PERMITIDO);
  const delivered = [];
  wa.processUpsert({ type: 'append', messages: [msg(jid(PERMITIDO), 'viejo')] }, (m) => delivered.push(m));
  assert.equal(delivered.length, 0);
});

test('salida: sendText y typing solo a números de la lista', async () => {
  setList(PERMITIDO);
  const sock = fakeSocket();
  wa.__setTestSocket(sock);

  await wa.whatsapp.sendText(jid(PERMITIDO), 'ok');
  await assert.rejects(wa.whatsapp.sendText(jid(NO_PERMITIDO), 'no'), /no autorizado/);
  // @lid: se mira el teléfono guardado del contacto; sin teléfono no se envía.
  await wa.whatsapp.sendText({ external_id: lid, phone: PERMITIDO }, 'ok lid');
  await assert.rejects(wa.whatsapp.sendText({ external_id: lid, phone: null }, 'no'), /no autorizado/);
  await assert.rejects(wa.whatsapp.sendText({ external_id: lid, phone: NO_PERMITIDO }, 'no'), /no autorizado/);
  // JID de un número no permitido aunque el teléfono guardado sí lo esté: manda el JID.
  await assert.rejects(wa.whatsapp.sendText({ external_id: jid(NO_PERMITIDO), phone: PERMITIDO }, 'no'), /no autorizado/);

  await wa.whatsapp.typing(jid(NO_PERMITIDO), true);
  await wa.whatsapp.typing(jid(PERMITIDO), true);

  assert.deepEqual(sock.sent.map((x) => x.to), [jid(PERMITIDO), lid]);
  assert.deepEqual(sock.presence.map((x) => x.to), [jid(PERMITIDO)]);
  wa.__setTestSocket(null);
});

test('salida por el camino común (IA, panel, avisos y recordatorios usan sendThroughChannel)', async () => {
  setList(PERMITIDO);
  const sock = fakeSocket();
  wa.__setTestSocket(sock);
  const ok = { channel: 'whatsapp', external_id: jid(PERMITIDO), phone: PERMITIDO };
  const bad = { channel: 'whatsapp', external_id: jid(NO_PERMITIDO), phone: NO_PERMITIDO };
  const demo = { channel: 'whatsapp', external_id: 'demo:abc', phone: NO_PERMITIDO };

  assert.equal(await send.cannotSend(ok), null);
  assert.match(await send.cannotSend(bad), /no autorizado/); // el panel y los avisos se frenan acá, sin guardar nada
  await send.sendThroughChannel(ok, 'turno confirmado');
  await assert.rejects(send.sendThroughChannel(bad, 'recordatorio'), /no autorizado/);
  await send.sendThroughChannel(demo, 'simulación'); // las simulaciones nunca salen por WhatsApp
  await send.setChannelTyping(bad, true);

  assert.deepEqual(sock.sent.map((x) => x.to), [jid(PERMITIDO)]);
  assert.equal(sock.presence.length, 0);
  wa.__setTestSocket(null);
});

test('WhatsApp oficial apagado por defecto: no envía a nadie', async () => {
  setList(PERMITIDO);
  delete process.env.WA_CLOUD_ENABLED;
  const c = { channel: 'whatsapp_oficial', external_id: PERMITIDO, phone: `+${PERMITIDO}` };
  assert.match(await send.cannotSend(c), /desactivado/);
  await assert.rejects(send.sendThroughChannel(c, 'hola'), /desactivado/);
});

// ---------- Órdenes médicas (fotos y PDF) ----------
const img = (remoteJid, extra = {}) => ({
  key: { remoteJid, fromMe: false, ...extra },
  message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 120000, caption: 'mi orden' } },
  pushName: 'Prueba',
});
const doc = (remoteJid, mimetype, fileLength = 50000) => ({
  key: { remoteJid, fromMe: false },
  message: { documentMessage: { mimetype, fileLength, fileName: 'orden.pdf' } },
  pushName: 'Prueba',
});

test('órdenes: una foto de un número NO permitido no se entrega ni se descarga', () => {
  setList(PERMITIDO);
  const delivered = [];
  wa.processUpsert({ type: 'notify', messages: [img(jid(NO_PERMITIDO)), img(lid)] }, (m) => delivered.push(m));
  assert.equal(delivered.length, 0);
});

test('órdenes: foto y PDF de un número permitido llegan como archivo (sin descargarse todavía)', () => {
  setList(PERMITIDO);
  const delivered = [];
  wa.processUpsert(
    { type: 'notify', messages: [img(jid(PERMITIDO)), doc(jid(PERMITIDO), 'application/pdf'), doc(jid(PERMITIDO), 'application/msword')] },
    (m) => delivered.push(m),
  );
  assert.equal(delivered.length, 3);
  assert.equal(delivered[0].media.kind, 'foto');
  assert.equal(delivered[0].text, 'mi orden');
  assert.equal(typeof delivered[0].media.download, 'function');
  assert.equal(delivered[1].media.kind, 'PDF');
  // Un Word no se acepta: llega solo como aviso de texto, sin archivo.
  assert.equal(delivered[2].media, undefined);
  assert.match(delivered[2].text, /no es foto ni PDF/);
});

test('órdenes: un archivo de más de 8 MB no se descarga', async () => {
  setList(PERMITIDO);
  const delivered = [];
  wa.__setTestSocket(fakeSocket());
  wa.processUpsert({ type: 'notify', messages: [doc(jid(PERMITIDO), 'application/pdf', 9 * 1024 * 1024)] }, (m) => delivered.push(m));
  await assert.rejects(delivered[0].media.download(), /8 MB/);
  wa.__setTestSocket(null);
});
