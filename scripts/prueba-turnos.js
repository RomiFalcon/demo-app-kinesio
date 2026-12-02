// Prueba de punta a punta: un paciente escribe por el chat de la web (como en el navegador) y se
// comprueba en la base de datos que el turno se agenda, se cambia y se cancela.
// Necesita la app encendida (npm start) y la misma DATABASE_URL de .env.
//   npm run prueba:turnos
// Crea 2 contactos de prueba («Prueba Local» y «Cita Prueba») y deja sus turnos cancelados.
import 'dotenv/config';
import '../server/tz.js';
import { io } from 'socket.io-client';
import { pool } from '../server/db.js';

const BASE = process.env.PRUEBA_URL || `http://localhost:${process.env.PORT || 3000}`;
const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
let failures = 0;

function check(ok, text) {
  console.log(`  ${ok ? 'OK ' : 'MAL'} ${text}`);
  if (!ok) failures += 1;
}

function chat(visitorId) {
  const socket = io(BASE, { transports: ['websocket'] });
  const replies = [];
  let waiter = null;
  socket.on('connect', () => socket.emit('chat:join', { visitorId }));
  socket.on('chat:message', (m) => {
    if (m.author === 'paciente') return;
    replies.push(m.text);
    waiter?.();
  });
  socket.on('chat:error', (e) => {
    replies.push(`[error] ${e.error}`);
    waiter?.();
  });
  return {
    async say(text, timeoutMs = 90_000) {
      console.log(`\n  Paciente: ${text}`);
      const before = replies.length;
      const got = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('La asistente no contestó a tiempo')), timeoutMs);
        waiter = () => {
          if (replies.length > before) {
            clearTimeout(t);
            resolve();
          }
        };
      });
      socket.emit('chat:send', { text });
      await got;
      await new Promise((r) => setTimeout(r, 1500)); // por si contesta en dos mensajes
      const answer = replies.slice(before).join(' / ');
      console.log(`  Vera:     ${answer}`);
      return answer;
    },
    ready: new Promise((r) => socket.on('connect', r)),
    close: () => socket.close(),
  };
}

async function appointmentsOf(visitorId) {
  const { rows } = await pool.query(
    `SELECT a.id, a.status, a.starts_at, a.therapist, a.service FROM appointments a
     JOIN contacts c ON c.id = a.contact_id WHERE c.channel = 'web' AND c.external_id = $1 ORDER BY a.id`,
    [visitorId],
  );
  return rows;
}
const dayOf = (startsAt) => new Date(`${startsAt}:00`).getDay();
const hourOf = (startsAt) => Number(startsAt.slice(11, 13));
const show = (a) => (a ? `#${a.id} ${DAYS[dayOf(a.starts_at)]} ${a.starts_at.replace('T', ' ')} con ${a.therapist} (${a.service}) · ${a.status}` : 'ninguno');

async function main() {
  const health = await fetch(`${BASE}/healthz`).then((r) => r.json()).catch(() => null);
  if (!health?.ok) throw new Error(`La app no responde en ${BASE}. Encendela con «npm start» en otra terminal.`);
  const tz = (await pool.query('SHOW timezone')).rows[0].TimeZone;
  console.log(`App: ${BASE} · zona horaria de la base: ${tz} · IA: ${process.env.OPENROUTER_API_KEY ? 'OpenRouter' : 'respuestas sin IA'}`);
  check(tz === 'America/Argentina/Buenos_Aires', 'La base usa la hora de Buenos Aires');

  // ---------- 1. Agendar, cambiar y cancelar («turno») ----------
  console.log('\n1) Agendar, cambiar y cancelar un turno');
  const v1 = `prueba-${Date.now()}`;
  const c1 = chat(v1);
  await c1.ready;
  await c1.say('Hola, me duele la espalda hace dos semanas');
  const r1 = await c1.say('Quiero un turno, soy Prueba Local. El jueves a la tarde');
  let list = await appointmentsOf(v1);
  const booked = list.find((a) => a.status !== 'cancelada' && a.starts_at);
  console.log(`  Base:     ${show(booked)}`);
  check(Boolean(booked), 'Se agendó un turno en la base');
  check(booked && dayOf(booked.starts_at) === 4, 'Es un jueves');
  check(booked && hourOf(booked.starts_at) >= 15, 'Es a la tarde (desde las 15)');
  check(/turno|reserv/i.test(r1) && !/€|cita/i.test(r1), 'La respuesta habla de «turno» y no usa € ni «cita»');

  const r2 = await c1.say('Pasame el turno al viernes a las 18');
  list = await appointmentsOf(v1);
  const moved = list.find((a) => booked && a.id === booked.id);
  console.log(`  Base:     ${show(moved)}`);
  check(list.filter((a) => a.status !== 'cancelada').length === 1, 'Sigue habiendo un solo turno (se cambió, no se duplicó)');
  check(moved && dayOf(moved.starts_at) === 5, 'Ahora es un viernes');
  check(/pas|cambi|viernes/i.test(r2), 'La respuesta confirma el cambio');

  await c1.say('Quiero cancelar el turno');
  list = await appointmentsOf(v1);
  console.log(`  Base:     ${list.map(show).join('; ')}`);
  check(list.length > 0 && list.every((a) => a.status === 'cancelada'), 'El turno quedó cancelado');
  c1.close();

  // ---------- 2. El paciente dice «cita» en vez de «turno» ----------
  console.log('\n2) El paciente pide una «cita»');
  const v2 = `prueba-cita-${Date.now()}`;
  const c2 = chat(v2);
  await c2.ready;
  const r3 = await c2.say('Hola, quiero pedir una cita, me llamo Cita Prueba, el lunes a la mañana');
  list = await appointmentsOf(v2);
  const b2 = list.find((a) => a.status !== 'cancelada' && a.starts_at);
  console.log(`  Base:     ${show(b2)}`);
  check(Boolean(b2), 'Entendió «cita» y agendó un turno');
  check(b2 && dayOf(b2.starts_at) === 1 && hourOf(b2.starts_at) < 15, 'Es un lunes a la mañana');
  check(/turno|reserv/i.test(r3), 'Contesta hablando de turno');
  await c2.say('Cancelalo, porfa');
  list = await appointmentsOf(v2);
  check(list.length > 0 && list.every((a) => a.status === 'cancelada'), 'Se canceló');
  c2.close();

  console.log(failures ? `\n${failures} comprobación(es) fallaron.` : '\nTodo bien: se agendó, se cambió y se canceló.');
  await pool.end();
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`\nError: ${err.message}`);
  await pool.end().catch(() => {});
  process.exit(1);
});
