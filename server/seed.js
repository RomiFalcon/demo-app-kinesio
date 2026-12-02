// Datos de ejemplo para mostrar la app. `npm run seed` BORRA la base de datos de Supabase y la vuelve a llenar.
// Todo es inventado: pacientes, conversaciones y teléfonos (+54 9 11…, nunca se les escribe).
import './tz.js';
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';
import { getDefaultSettings, loadSettings, one, pool, transaction } from './db.js';
import { addDays, shortWhen, startOfDay, toLocal, when } from './agenda.js';

// Accesos de demo al panel (cambialos en .env antes de mostrarlo).
const USERS = [
  {
    username: process.env.DEMO_USER || 'recepcion',
    name: 'Paula Ríos',
    role: 'recepcion',
    password: process.env.DEMO_PASSWORD || 'kinesia-demo-2026',
  },
  {
    username: 'lucia',
    name: 'Lucía Ferraro',
    role: 'direccion',
    password: process.env.DEMO_PASSWORD || 'kinesia-demo-2026',
  },
];

// [nombre, canal, etapa, etiquetas, motivo, desde, urgencia, díasAtrás, minutosAtrás, diálogo, turno, modo]
// diálogo: p = paciente, a = asistente (IA), r = recepción. {cita} se cambia por el día y la hora reales.
// turno: texto = pedido sin horario (la recepción lo ubica); objeto = turno en la agenda (wd = día de la semana).
const P = [
  ['María José Benítez', 'whatsapp', 'paciente', ['Cervicalgia'], 'Dolor de cuello y cabeza al final del día', 'Un mes', 'media', 0, 25,
    [['p', 'Hola, buenas. Tengo el cuello re contracturado y me sube dolor a la cabeza a la tarde'], ['a', 'Hola, lamento que estés así. ¿Desde cuándo te pasa y te deja trabajar con normalidad?'], ['p', 'Hace un mes más o menos. Trabajo con la compu'], ['a', 'Gracias. Lo ideal es una primera evaluación (60 min, $40.000) con Lucía. Si querés turno, decime tu nombre y qué días te quedan bien.'], ['p', 'María José Benítez, el miércoles a la tarde'], ['a', 'Listo, María José: te reservé la primera evaluación el {cita}. Si no podés venir, avisanos con 24 horas.']],
    { wd: 3, time: '17:00', fisio: 'Lucía Ferraro', servicio: 'Primera evaluación', status: 'confirmada' }],
  ['Sergio Acosta', 'web', 'interesado', ['Deportista', 'Hombro', 'Precios'], 'Molestia en el hombro jugando al pádel', 'Tres semanas', 'baja', 0, 48,
    [['p', '¿Cuánto sale la kinesiología deportiva?'], ['a', 'La sesión de kinesiología deportiva sale $35.000 (45 min). ¿Qué te pasa, así te oriento?'], ['p', 'Me molesta el hombro derecho cuando remato en pádel, hace tres semanas'], ['a', 'Entiendo. Eso lo ve Andrés, que trabaja mucho con jugadores de pádel. ¿Te busco un turno?'], ['p', 'Lo miro con mi agenda y te aviso']]],
  ['Inés Sánchez', 'whatsapp', 'quiere_cita', ['Posquirúrgico', 'Rodilla', 'Cobertura OSDE'], 'Rehabilitación tras prótesis de rodilla', 'Operada hace 3 semanas', 'media', 0, 75,
    [['p', 'Buen día. Me operaron de prótesis de rodilla y el traumatólogo me indicó rehabilitación. Tengo OSDE'], ['a', 'Buen día, Inés. Trabajamos con OSDE (en esta demo es un ejemplo): necesitás la orden médica y, según tu plan, la autorización. Julián lleva la rehabilitación posquirúrgica. ¿Cuándo te operaron?'], ['p', 'Hace tres semanas. Ya tengo la autorización'], ['a', 'Perfecto. ¿Qué días y a qué hora te queda mejor?'], ['p', 'A la mañana, que me lleva mi hija'], ['a', 'Te reservé el {cita}. Como es por OSDE, la recepción revisa la autorización y te lo confirma hoy.']],
    { wd: 3, time: '10:00', fisio: 'Julián Ortiz', servicio: 'Rehabilitación posquirúrgica', status: 'pendiente' }],
  ['Ale Romero', 'web', 'nuevo', [], null, null, null, 0, 95,
    [['p', 'Hola, ¿abren los sábados?'], ['a', 'Hola. Sí, los sábados de 9:00 a 14:00. ¿Te ayudo con algo más?']]],
  ['Cristina Paz', 'whatsapp', 'interesado', ['Suelo pélvico', 'Posparto'], 'Pérdidas de orina tras el parto', 'Parto hace 4 meses', 'baja', 0, 130,
    [['p', 'Hola, hace 4 meses que tuve a mi bebé y se me escapa un poco de pis cuando estornudo. ¿Eso lo tratan?'], ['a', 'Hola, Cristina. Sí: Martina, nuestra kinesióloga de suelo pélvico, trabaja el posparto. La sesión sale $38.000 (50 min). ¿Querés que te busque un turno?'], ['p', '¿Puedo ir con el bebé?'], ['a', 'Eso te lo confirma mejor la recepción. Les dejo la pregunta y te escriben.'], ['r', 'Hola Cristina, soy Paula. Sí, podés venir con el bebé, tenemos lugar en la sala. 😊']],
    null, 'humano'],
  ['Joaquín Villalba', 'web', 'paciente', ['Dolor lumbar'], 'Lumbalgia recurrente', 'Años, con brotes', 'baja', 0, 170,
    [['p', 'Soy paciente de Lucía, ¿puedo pasar mi turno del jueves al viernes?'], ['a', 'Claro, Joaquín. Te lo pasé al {cita}. Si no podés venir, avisanos con 24 horas.']],
    { wd: 5, time: '09:00', fisio: 'Lucía Ferraro', servicio: 'Sesión de kinesiología', status: 'confirmada' }],
  ['Rocío Benítez', 'whatsapp', 'paciente', ['Esguince', 'Deportista'], 'Esguince de tobillo jugando al básquet', 'Hace 5 días', 'media', 0, 210,
    [['p', 'Me doblé el tobillo jugando al básquet el finde, sigue hinchado'], ['a', 'Uf, lamento lo del tobillo. ¿Podés apoyar el pie y caminar?'], ['p', 'Sí, rengueando un poco'], ['a', 'Bien. Si notás que no podés apoyar o empeora mucho, andá a la guardia. Si querés, te busco un turno: decime tu nombre y cuándo te queda bien.'], ['p', 'Rocío Benítez, mañana temprano si se puede'], ['a', 'Listo, Rocío: te reservé el {cita}, a primera hora. Si empeora mucho o no podés apoyar, andá a la guardia.']],
    { wd: 'manana', time: 'first', fisio: 'Lucía Ferraro', servicio: 'Primera evaluación', status: 'confirmada' }],
  ['Hugo Martínez', 'web', 'interesado', ['Precios', 'Cobertura Swiss Medical'], 'Pregunta por cobertura', null, null, 0, 260,
    [['p', 'Tengo Swiss Medical, ¿me cubre?'], ['a', 'Trabajamos con Swiss Medical (es un ejemplo para esta demo). Necesitás la orden médica y, según tu plan, la autorización; si no, se atiende como particular (sesión $30.000). ¿Qué te pasa?'], ['p', 'Una contractura en la espalda, nada grave creo']]],
  ['Pilar Fernández', 'whatsapp', 'interesado', ['Mayores', 'Ejercicio en grupo'], 'Busca ejercicio terapéutico para su mamá', null, 'baja', 1, 60,
    [['p', 'Hola, mi mamá tiene 74 años y le vendría bien hacer ejercicio guiado. ¿Tienen grupos?'], ['a', 'Hola, Pilar. Sí: grupos de 4 personas, un día por semana, $45.000 por mes, y hay uno para mayores de 60. ¿Querés que le busque lugar?'], ['p', 'Lo hablo con ella y te digo']]],
  ['Marcos Esteban', 'web', 'paciente', ['Deportista', 'Rodilla'], 'Readaptación tras rotura de ligamento cruzado', 'Operado hace 4 meses', 'baja', 1, 180,
    [['p', '¿Andrés me puede ver el lunes a las 19?'], ['a', 'Sí: te reservé el {cita}. ¿Algo más?'], ['p', 'Nada más, gracias!']],
    { wd: 1, time: '19:00', fisio: 'Andrés Medina', servicio: 'Kinesiología deportiva', status: 'confirmada' }],
  ['Natalia Gómez', 'whatsapp', 'quiere_cita', ['Cervicalgia', 'Urgente'], 'Tortícolis, no puede girar el cuello', 'Desde esta mañana', 'alta', 1, 320,
    [['p', 'Me levanté sin poder girar el cuello, me duele muchísimo'], ['a', 'Lo lamento mucho. ¿Tenés hormigueo en los brazos, fiebre o te golpeaste?'], ['p', 'No, nada de eso, solo el dolor'], ['a', 'Gracias. Si aparece alguna de esas cosas, andá a la guardia. Te busco un turno lo antes posible: decime tu nombre y cuándo podés venir.'], ['p', 'Natalia Gómez, cuando sea, hoy o mañana'], ['a', 'Ahora no me quedan horarios hoy ni mañana. Anoté tu pedido como prioritario y la recepción te hace lugar en cuanto abra.']],
    'Hoy o mañana, lo antes posible'],
  ['Diego Ruiz', 'web', 'nuevo', [], null, null, null, 1, 400,
    [['p', '¿Dónde están exactamente?'], ['a', 'Estamos en Palermo, CABA (en esta demo la dirección es de ejemplo). Hay un estacionamiento a dos cuadras. ¿Te ayudo con algo más?']]],
  ['Eugenia Castro', 'whatsapp', 'paciente', ['Suelo pélvico', 'Embarazo'], 'Preparación para el parto', 'Embarazo de 32 semanas', 'baja', 2, 90,
    [['p', 'Hola Martina! Ya tengo el pack, ¿me reservás para el martes?'], ['a', 'Hola, Eugenia. Te reservé el {cita}. ¡Nos vemos el martes!']],
    { wd: 2, time: '10:00', fisio: 'Martina Sosa', servicio: 'Suelo pélvico', status: 'confirmada' }],
  ['Andrea Sosa', 'web', 'interesado', ['Dolor lumbar', 'Precios'], 'Dolor lumbar por trabajar de pie', 'Dos meses', 'baja', 2, 200,
    [['p', 'Trabajo parada todo el día y me duele la cintura, ¿cuánto sale la primera consulta?'], ['a', 'La primera evaluación sale $40.000 (60 min) e incluye la primera sesión. ¿Desde cuándo te pasa?'], ['p', 'Hace un par de meses'], ['a', 'Gracias. ¿Te busco un turno? Decime tu nombre y qué días te quedan bien.']]],
  ['Víctor Peralta', 'whatsapp', 'nuevo', [], null, null, null, 2, 500,
    [['p', 'Buenas'], ['a', 'Hola, soy Vera, la asistente de Kinesia Palermo. ¿En qué te puedo ayudar?']]],
  ['Sophie Laurent', 'web', 'quiere_cita', ['Dolor lumbar'], 'Lower back pain after a long flight', 'Three days', 'media', 3, 120,
    [['p', 'Hello! I have lower back pain since a long flight three days ago. Can I book?'], ['a', "Hi! Sure. What's your name and when would suit you?"], ['p', 'Sophie Laurent, Friday afternoon'], ['a', "Thanks, Sophie. I've booked you in for {cita}; the clinic will confirm it shortly."]],
    { wd: 5, time: '16:30', fisio: 'Lucía Ferraro', servicio: 'Primera evaluación', status: 'pendiente' }],
  ['Raúl Moreno', 'whatsapp', 'interesado', ['Deportista', 'Punción seca'], 'Sobrecarga de gemelos corriendo', 'Una semana', 'baja', 3, 300,
    [['p', '¿Hacen punción seca? Tengo los gemelos destruidos de correr'], ['a', 'Sí, la punción seca sale $25.000 (30 min) y se combina con la sesión. La indica el kinesiólogo después de evaluarte. ¿Desde cuándo te molesta?'], ['p', 'Una semana, desde la carrera del domingo en Palermo']]],
  ['Carla Rubio', 'web', 'paciente', ['Dolor lumbar'], 'Lumbalgia', 'Mejorando', 'baja', 4, 150,
    [['p', 'Solo quería agradecerles, ya duermo de corrido'], ['a', '¡Qué lindo leer eso, Carla! Se lo paso a Lucía. Acá estamos para lo que necesites.']]],
  ['Iván Navarro', 'whatsapp', 'nuevo', ['Precios'], null, null, null, 4, 420,
    [['p', 'Precio del pack?'], ['a', 'El pack de 5 sesiones sale $135.000 y vale 3 meses. ¿Qué te pasa, así te oriento?']]],
  ['Teresa Albornoz', 'whatsapp', 'interesado', ['Domicilio', 'Mayores'], 'Kinesiología a domicilio para su papá', null, 'media', 5, 200,
    [['p', 'Mi papá no puede salir de casa. ¿Van a domicilio?'], ['a', 'Sí, dentro de CABA: $45.000 la sesión de 45 min. ¿Qué le pasa a tu papá, así lo ve el kinesiólogo indicado?'], ['p', 'Se fracturó la cadera hace dos meses y ya está en casa']]],
  ['Pablo Monzón', 'web', 'paciente', ['Deportista'], 'Fascitis plantar', 'Recuperado', 'baja', 5, 600,
    [['p', '¿Tienen lugar con Andrés la semana que viene para un control?'], ['a', 'Sí: te reservé el {cita}.'], ['p', 'Perfecto, gracias']],
    { wd: 3, nextWeek: true, time: '18:30', fisio: 'Andrés Medina', servicio: 'Kinesiología deportiva', status: 'confirmada' }],
  ['Lorena Villar', 'whatsapp', 'quiere_cita', ['Hombro'], 'Hombro congelado, no puede levantar el brazo', 'Tres meses', 'media', 6, 100,
    [['p', 'No puedo levantar el brazo por arriba de la cabeza hace tres meses'], ['a', 'Lamento que estés así. ¿Tuviste algún golpe o caída?'], ['p', 'No, empezó de a poco'], ['a', 'Gracias. Lo mejor es una primera evaluación con Lucía. Decime tu nombre y cuándo te queda bien.'], ['p', 'Lorena Villar. Lunes o miércoles al mediodía'], ['a', 'Al mediodía no me quedan horarios esos días con Lucía. Anoté tu pedido y la recepción te busca un turno.']],
    'Lunes o miércoles al mediodía'],
  ['Juan Ribas', 'web', 'nuevo', [], null, null, null, 6, 300,
    [['p', '¿Tienen estacionamiento?'], ['a', 'No tenemos estacionamiento propio, pero hay uno a dos cuadras y bicicletero en la puerta.']]],
];

// Pacientes que vienen cada semana y reservaron por teléfono o en recepción.
// [nombre, kine, días de la semana, hora, servicio, motivo, etiquetas]
const REGULARS = [
  ['Manuel Ortega', 'Julián Ortiz', [1, 3, 5], '09:00', 'Rehabilitación posquirúrgica', 'Prótesis de cadera', ['Posquirúrgico', 'Mayores']],
  ['Amparo Quiroga', 'Julián Ortiz', [2, 4], '10:30', 'Rehabilitación posquirúrgica', 'Prótesis de rodilla', ['Posquirúrgico', 'Rodilla']],
  ['Rosa Aguirre', 'Martina Sosa', [1, 4], '11:00', 'Suelo pélvico', 'Incontinencia de esfuerzo', ['Suelo pélvico']],
  ['Fernando Gil', 'Andrés Medina', [2, 4], '17:00', 'Kinesiología deportiva', 'Tendinopatía rotuliana', ['Deportista', 'Rodilla']],
  ['Lucas Herrera', 'Andrés Medina', [1, 3], '16:00', 'Kinesiología deportiva', 'Readaptación de isquiotibiales', ['Deportista']],
  ['Belén Salas', 'Lucía Ferraro', [3, 5], '18:00', 'Sesión de kinesiología', 'Cervicalgia', ['Cervicalgia']],
  ['Josefina Mora', 'Julián Ortiz', [1, 4], '12:00', 'Sesión de kinesiología', 'Artrosis de rodilla', ['Mayores', 'Rodilla']],
  ['Tomás Garcés', 'Lucía Ferraro', [2, 4], '13:00', 'Sesión de kinesiología', 'Lumbalgia', ['Dolor lumbar']],
  ['Silvia Navarro', 'Martina Sosa', [3, 6], '10:00', 'Suelo pélvico', 'Recuperación posparto', ['Suelo pélvico', 'Posparto']],
  ['Enrique Pastor', 'Lucía Ferraro', [1, 3], '19:30', 'Sesión de kinesiología', 'Hombro doloroso', ['Hombro']],
  ['Facundo Bermúdez', 'Andrés Medina', [5], '18:00', 'Punción seca', 'Sobrecarga de gemelos', ['Deportista', 'Punción seca']],
  ['Marisa Fontana', 'Lucía Ferraro', [2], '11:00', 'Sesión de kinesiología', 'Dolor crónico de espalda', ['Dolor lumbar']],
];
// Pacientes de las conversaciones que también vienen cada semana.
const SERIES = {
  'Joaquín Villalba': ['Lucía Ferraro', [2, 5], '09:00', 'Sesión de kinesiología'],
  'Marcos Esteban': ['Andrés Medina', [1, 4], '19:00', 'Kinesiología deportiva'],
  'Eugenia Castro': ['Martina Sosa', [2], '10:00', 'Suelo pélvico'],
  'Carla Rubio': ['Lucía Ferraro', [1], '12:00', 'Sesión de kinesiología'],
};

// Teléfonos ficticios con formato argentino (+54 9 11 …). Son contactos demo: y nunca reciben nada.
const fakePhone = (n) => `54911${String(10000000 + (n % 89999999))}`;

function at(daysAgo, minutesAgo) {
  const d = new Date();
  const startToday = new Date();
  startToday.setHours(0, 5, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  d.setMinutes(d.getMinutes() - minutesAgo);
  if (daysAgo === 0 && d < startToday) return startToday;
  return d;
}

// Próximo día de la semana (siempre a partir de mañana); «manana» = mañana, o el lunes si mañana es domingo.
function nextDate(wd, nextWeek = false) {
  const today = startOfDay(new Date());
  if (wd === 'manana') {
    const d = addDays(today, 1);
    return d.getDay() === 0 ? addDays(d, 1) : d;
  }
  let diff = (wd - today.getDay() + 7) % 7;
  if (diff === 0) diff = 7;
  return addDays(today, diff + (nextWeek ? 7 : 0));
}

const DURATION = {};
function duration(settings, servicio) {
  if (!DURATION[servicio]) {
    const svc = settings.servicios.find((x) => x.nombre === servicio);
    const n = [...String(svc?.duracion ?? '').matchAll(/(\d+)\s*min/g)].map((m) => Number(m[1])).at(-1);
    DURATION[servicio] = n || 45;
  }
  return DURATION[servicio];
}

// Inserta muchas filas de una vez (en bloques), para no hacer cientos de viajes a Supabase.
async function insertMany(client, table, cols, rows) {
  for (let i = 0; i < rows.length; i += 300) {
    const chunk = rows.slice(i, i + 300);
    const params = [];
    const values = chunk.map((r) => `(${r.map((v) => `$${params.push(v)}`).join(', ')})`);
    await client.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${values.join(', ')}`, params);
  }
}

export async function seed() {
  const settings = getDefaultSettings();
  const users = USERS.map((u) => [u.username, u.name, u.role, bcrypt.hashSync(u.password, 10)]);

  await transaction(async (db) => {
    // Vacía las tablas y deja los contadores de id en 1.
    await db.query('TRUNCATE events, appointments, messages, conversations, contacts, users, settings CASCADE');
    for (const t of ['users', 'contacts', 'conversations', 'messages', 'events', 'appointments'])
      await db.query(`SELECT setval(pg_get_serial_sequence('public.${t}', 'id'), 1, false)`);
    await db.query('INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)', ['clinic', JSON.stringify(settings)]);
    await insertMany(db, 'users', ['username', 'name', 'role', 'password_hash'], users);

    const insContact = async (row) =>
      (
        await db.query(
          `INSERT INTO contacts (name, channel, external_id, phone, reason, since, urgency, tags, stage, summary, language, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13) RETURNING id`,
          row,
        )
      ).rows[0].id;
    const appts = [];
    const requests = [];
    const msgRows = [];
    const events = [];
    const insEvent = (type, contactId, text, createdAt) => events.push([type, contactId, text, createdAt]);

    // Ocupación por kine y día, para no solapar turnos al generar los datos.
    const busy = new Map();
    const taken = new Set();
    function addAppointment({ contactId, name, reason, status, createdAt, start, servicio, fisio, source, bookedBy }) {
      const dur = duration(settings, servicio);
      const key = `${fisio}|${toLocal(start).slice(0, 10)}`;
      const a = start.getHours() * 60 + start.getMinutes();
      const list = busy.get(key) ?? [];
      if (taken.has(`${contactId}|${toLocal(start)}`) || list.some(([x, y]) => a < y && x < a + dur)) return null;
      list.push([a, a + dur]);
      busy.set(key, list);
      taken.add(`${contactId}|${toLocal(start)}`);
      appts.push([contactId, name, null, reason, status, createdAt, toLocal(start), dur, fisio, servicio, source, bookedBy, createdAt]);
      return { starts_at: toLocal(start), therapist: fisio };
    }

    const contactIds = {};
    for (const [i, [name, channel, stage, tags, reason, since, urgency, daysAgo, minutesAgo, dialog, appt, mode]] of P.entries()) {
      const start = at(daysAgo, minutesAgo + dialog.length * 2);
      const phone = channel === 'whatsapp' ? fakePhone((i + 3) * 7919321) : null;
      const english = /^(Sophie)/.test(name);
      let tMsg = new Date(start);
      const msgs = dialog.map(([who, text], k) => {
        // El paciente tarda 1–3 min en contestar; la IA, unos segundos.
        tMsg = new Date(tMsg.getTime() + (who === 'p' ? (k === 0 ? 0 : 60000 + ((i * 37 + k * 53) % 120000)) : who === 'a' ? 3000 + ((i + k) % 5) * 1200 : 240000));
        return [who, text, tMsg.toISOString()];
      });
      const last = msgs.at(-1)[2];
      const contactId = await insContact([
        name, channel, `demo:seed-${i}`, phone, reason, since, urgency, JSON.stringify(tags), stage,
        reason ? `${reason}${since ? ` · ${since}` : ''}` : null, english ? 'inglés' : 'español', start.toISOString(), last,
      ]);
      contactIds[name] = contactId;

      // Turno en la agenda reservado por la IA durante la conversación.
      let booked = null;
      const bookedAt = msgs.findLast((m) => m[1].includes('{cita}'))?.[2] ?? last;
      if (appt && typeof appt === 'object') {
        const day = nextDate(appt.wd, appt.nextWeek);
        const open = settings.agenda.apertura[day.getDay()];
        const time = appt.time === 'first' ? open[0] : appt.time;
        const [h, m] = time.split(':').map(Number);
        const when0 = new Date(day);
        when0.setHours(h, m, 0, 0);
        booked = addAppointment({ contactId, name, reason, status: appt.status, createdAt: bookedAt, start: when0, servicio: appt.servicio, fisio: appt.fisio, source: 'ia', bookedBy: settings.asistente.nombre });
        if (booked) {
          insEvent('appointment', contactId, `${settings.asistente.nombre} agenda a ${name}: ${shortWhen(booked)} con ${appt.fisio.split(' ')[0]}${appt.status === 'pendiente' ? ' (por confirmar)' : ''}`, bookedAt);
        }
      }
      const fill = (text) => (booked ? text.replace('{cita}', when(booked, english ? 'en' : 'es')) : text);

      const unread = msgs.at(-1)[0] === 'p' ? 1 : 0;
      const conv = await db.query(
        'INSERT INTO conversations (contact_id, channel, mode, handled_by, unread, last_message_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
        [contactId, channel, mode ?? 'ia', mode === 'humano' ? 'Paula Ríos' : null, unread, last, start.toISOString()],
      );
      const convId = conv.rows[0].id;
      for (const [who, text, ts] of msgs)
        msgRows.push([convId, who === 'p' ? 'paciente' : who === 'a' ? 'ia' : 'recepcion', who === 'r' ? 'Paula Ríos' : null, fill(text), ts]);

      insEvent('contact', contactId, `Nuevo contacto por ${channel === 'whatsapp' ? 'WhatsApp' : 'la web'}`, start.toISOString());
      if (tags.length) insEvent('tag', contactId, `La IA etiqueta a ${name}: ${tags.join(', ')}`, msgs[Math.min(1, msgs.length - 1)][2]);
      if (typeof appt === 'string') {
        // Pedido sin horario: queda «por agendar» para la recepción.
        requests.push([contactId, name, appt, reason, 'pendiente', 'ia', settings.asistente.nombre, last, last]);
        insEvent('appointment', contactId, `${name} pide turno sin hora · ${appt}`, last);
      }
      if (urgency === 'alta') insEvent('urgent', contactId, `Caso urgente: ${name}`, msgs[0][2]);
    }

    // Pacientes habituales: contactos que reservaron por teléfono (sin chat).
    for (const [i, [name, fisio, days, time, servicio, reason, tags]] of REGULARS.entries()) {
      const created = at(25 + (i % 10), 30 * i);
      contactIds[name] = await insContact([
        name, 'telefono', `demo:tel-${i}`, fakePhone(20000000 + (i + 11) * 6151), reason, null, 'baja', JSON.stringify(tags), 'paciente',
        `${reason} · viene ${days.length} ${days.length === 1 ? 'vez' : 'veces'} por semana`, 'español', created.toISOString(), created.toISOString(),
      ]);
      SERIES[name] = [fisio, days, time, servicio, reason];
    }

    // Sesiones de cada semana: desde hace dos semanas hasta dentro de tres.
    const today = startOfDay(new Date());
    const seriesCreated = at(21, 0).toISOString();
    for (const [name, [fisio, days, time, servicio, reason]] of Object.entries(SERIES)) {
      const contactId = contactIds[name];
      if (!contactId) continue;
      for (let k = -14; k <= 21; k++) {
        const day = addDays(today, k);
        if (!days.includes(day.getDay())) continue;
        const [h, m] = time.split(':').map(Number);
        const start = new Date(day);
        start.setHours(h, m, 0, 0);
        addAppointment({ contactId, name, reason: reason ?? null, status: 'confirmada', createdAt: seriesCreated, start, servicio, fisio, source: 'recepcion', bookedBy: 'Paula Ríos' });
      }
    }

    await insertMany(db, 'messages', ['conversation_id', 'author', 'author_name', 'text', 'created_at'], msgRows);
    await insertMany(
      db,
      'appointments',
      ['contact_id', 'name', 'preference', 'reason', 'status', 'created_at', 'starts_at', 'duration', 'therapist', 'service', 'source', 'booked_by', 'updated_at'],
      appts,
    );
    await insertMany(db, 'appointments', ['contact_id', 'name', 'preference', 'reason', 'status', 'source', 'booked_by', 'created_at', 'updated_at'], requests);
    await insertMany(db, 'events', ['type', 'contact_id', 'text', 'created_at'], events);
  });

  await loadSettings();
  // Los contactos de ejemplo llevan el prefijo demo: y nunca reciben nada por WhatsApp ni por la web.
  const n = (await one('SELECT COUNT(*) AS n FROM appointments')).n;
  console.log(`Datos de ejemplo cargados en la base de datos: ${P.length + REGULARS.length} contactos, ${n} turnos, ${USERS.length} usuarios del panel.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await seed();
  await pool.end();
}

