// Prueba de punta a punta de las órdenes médicas, con la app encendida (npm start):
// un paciente de la web pide turno, manda la orden (foto), la recepción la autoriza (el turno se
// confirma y al paciente le llega el aviso) y otra orden se rechaza con motivo.
//   npm run prueba:ordenes
// Crea un contacto de prueba («Orden Prueba») y deja su turno cancelado.
import 'dotenv/config';
import '../server/tz.js';
import { io } from 'socket.io-client';
import { pool } from '../server/db.js';

const BASE = process.env.PRUEBA_URL || `http://localhost:${process.env.PORT || 3000}`;
// PNG de 1×1 (una foto real mínima).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let failures = 0;
const check = (ok, text) => {
  console.log(`  ${ok ? 'OK ' : 'MAL'} ${text}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chat(visitorId) {
  const socket = io(BASE, { transports: ['websocket'] });
  const inbox = [];
  socket.on('connect', () => socket.emit('chat:join', { visitorId }));
  socket.on('chat:message', (m) => m.author !== 'paciente' && inbox.push(m));
  const waitNew = async (from, ms = 90000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (inbox.length > from) {
        await sleep(1500);
        return inbox.slice(from).map((m) => m.text).join(' / ');
      }
      await sleep(300);
    }
    throw new Error('No llegó respuesta a tiempo');
  };
  return {
    ready: new Promise((r) => socket.on('connect', r)),
    count: () => inbox.length,
    waitNew,
    async say(text) {
      console.log(`\n  Paciente: ${text}`);
      const n = inbox.length;
      socket.emit('chat:send', { text });
      const r = await waitNew(n);
      console.log(`  Vera:     ${r}`);
      return r;
    },
    close: () => socket.close(),
  };
}

async function upload(visitor, body, type = 'image/png') {
  const r = await fetch(`${BASE}/api/public/orden?visitor=${visitor}`, { method: 'POST', headers: { 'Content-Type': type, 'X-Filename': 'orden.png' }, body });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function login() {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: process.env.DEMO_USER || 'recepcion', password: process.env.DEMO_PASSWORD }),
  });
  if (!r.ok) throw new Error(`No se pudo entrar al panel (${r.status}). Revisá DEMO_USER y DEMO_PASSWORD en .env.`);
  return r.headers.get('set-cookie').split(';')[0];
}

const orderRows = (visitor) =>
  pool
    .query(
      `SELECT o.id, o.status, o.mime, o.size, o.appointment_id, o.review_note FROM medical_orders o
       JOIN contacts c ON c.id = o.contact_id WHERE c.channel = 'web' AND c.external_id = $1 ORDER BY o.id`,
      [visitor],
    )
    .then((r) => r.rows);

async function main() {
  const health = await fetch(`${BASE}/healthz`).then((r) => r.json()).catch(() => null);
  if (!health?.ok) throw new Error(`La app no responde en ${BASE}.`);
  const visitor = `prueba-orden-${Date.now()}`;
  const c = chat(visitor);
  await c.ready;

  console.log('1) Pide turno y manda la orden');
  await c.say('Hola, quiero un turno para el jueves a la tarde. Soy Orden Prueba y tengo OSDE');
  const n = c.count();
  const up = await upload(visitor, PNG);
  check(up.status === 200, `La web acepta la foto (${up.status})`);
  const reply = await c.waitNew(n);
  console.log(`  Vera:     ${reply}`);
  check(/recib/i.test(reply), 'Vera confirma que la recibió');
  let rows = await orderRows(visitor);
  check(rows.length === 1 && rows[0].status === 'pendiente' && rows[0].mime === 'image/png', 'Quedó guardada como «por revisar» (image/png)');
  check(Boolean(rows[0]?.appointment_id), 'Quedó asociada a su turno');

  console.log('\n2) Archivos que no se aceptan');
  const bad = await upload(visitor, Buffer.from('esto no es una foto ni un pdf, es texto'), 'text/plain');
  check(bad.status === 400, `Texto con otra extensión: rechazado (${bad.status}: ${bad.body.error})`);
  const big = await upload(visitor, Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(9 * 1024 * 1024)]), 'application/pdf');
  check(big.status === 413, `PDF de 9 MB: rechazado (${big.status}: ${big.body.error})`);
  check((await orderRows(visitor)).length === 1, 'No se guardó nada de esos dos');

  console.log('\n3) La recepción la ve y la autoriza');
  const cookie = await login();
  const anon = await fetch(`${BASE}/api/orders/${rows[0].id}/file`);
  check(anon.status === 401, `Sin sesión no se puede ver el archivo (${anon.status})`);
  const file = await fetch(`${BASE}/api/orders/${rows[0].id}/file`, { headers: { cookie } });
  check(file.status === 200 && file.headers.get('content-type') === 'image/png', 'Con sesión del panel se ve la foto');
  // Para probar que se confirma, el turno se deja «por confirmar».
  await fetch(`${BASE}/api/appointments/${rows[0].appointment_id}/status`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'pendiente' }) });
  const before = c.count();
  const rev = await fetch(`${BASE}/api/orders/${rows[0].id}/review`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'autorizada' }) });
  const revBody = await rev.json();
  check(rev.status === 200 && !revBody.warning, `Autorizada (${rev.status}${revBody.warning ? `, aviso: ${revBody.warning}` : ''})`);
  const notice = await c.waitNew(before, 15000);
  console.log(`  Aviso:    ${notice}`);
  check(/autorizada/i.test(notice) && /confirmado/i.test(notice), 'Al paciente le llegó el aviso con el turno confirmado');
  const appt = (await pool.query('SELECT status FROM appointments WHERE id = $1', [rows[0].appointment_id])).rows[0];
  check(appt?.status === 'confirmada', `El turno quedó confirmado en la base (${appt?.status})`);

  console.log('\n4) Otra orden, rechazada con motivo');
  const n2 = c.count();
  await upload(visitor, PNG);
  await c.waitNew(n2);
  rows = await orderRows(visitor);
  const second = rows.at(-1);
  const before2 = c.count();
  await fetch(`${BASE}/api/orders/${second.id}/review`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'rechazada', note: 'falta la firma del médico' }) });
  const notice2 = await c.waitNew(before2, 15000);
  console.log(`  Aviso:    ${notice2}`);
  check(/no la pudimos aprobar/i.test(notice2) && /firma/i.test(notice2), 'Al paciente le llegó el rechazo con el motivo');
  check((await orderRows(visitor)).at(-1).status === 'rechazada', 'Quedó rechazada en la base');

  // Limpieza: se cancela el turno de prueba.
  await fetch(`${BASE}/api/appointments/${rows[0].appointment_id}/status`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'cancelada' }) });
  c.close();
  console.log(failures ? `\n${failures} comprobación(es) fallaron.` : '\nTodo bien: se recibió, se autorizó (con turno confirmado) y se rechazó con aviso.');
  await pool.end();
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`\nError: ${err.message}`);
  await pool.end().catch(() => {});
  process.exit(1);
});
