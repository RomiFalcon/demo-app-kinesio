// Modo demo: pacientes simulados que escriben en directo por el mismo flujo real.
// Con clave de OpenRouter contesta el modelo; sin clave, las respuestas del guion
// (que reservan en horarios reales de la agenda en el momento).
// Los pacientes simulados llevan el prefijo demo: y nunca reciben nada por WhatsApp.
import { getMessages, getConversationByContact, getSettings } from './db.js';
import { handleIncoming, hasApiKey } from './assistant.js';
import { minStartFor, offerSlots, parsePreference, slotForPreference, upcomingFor, when } from './agenda.js';

const slotArgs = (slot) => ({ fecha: slot.start.slice(0, 10), hora: slot.start.slice(11, 16), fisio: slot.therapist });

// Paso en el que el paciente dice cuándo le viene bien y el asistente reserva.
function book(text, { nombre, servicio, fisio, motivo, lang, reply }) {
  return {
    text,
    scripted: async () => {
      const s = getSettings();
      const minStart = minStartFor(s);
      const slot = (await slotForPreference(s, parsePreference(text), { servicio, fisio, minStart })) ?? (await offerSlots(s, { servicio, minStart }))[0];
      if (!slot) return { reply: 'Ahora no me quedan horarios esos días. Anoté tu pedido y la recepción te da un turno.', tools: [['solicitar_cita', { nombre, preferencia: text, motivo }]] };
      return {
        reply: reply(when({ starts_at: slot.start, therapist: slot.therapist }, lang)),
        tools: [['agendar_cita', { nombre, servicio, motivo, ...slotArgs(slot) }]],
      };
    },
  };
}

// Paso en el que el paciente pide cambiar el turno que acaba de reservar.
function move(text, { reply, lang }) {
  return {
    text,
    scripted: async (contact) => {
      const s = getSettings();
      const current = (await upcomingFor(contact.id)).find((a) => a.starts_at);
      if (!current) return { reply: 'No encuentro ningún turno a tu nombre. ¿Te busco uno?', tools: [] };
      const pref = parsePreference(text);
      if (/misma hora|same time/.test(text.toLowerCase())) pref.hour = current.starts_at.slice(11, 16);
      // Primero con el mismo kine; si no puede, con quien esté libre.
      const slot =
        (await slotForPreference(s, pref, { servicio: current.service, fisio: current.therapist, minStart: minStartFor(s) })) ??
        (await slotForPreference(s, pref, { servicio: current.service, minStart: minStartFor(s) }));
      if (!slot) return { reply: 'Ese día no me queda lugar a esa hora. ¿Te sirve otro?', tools: [] };
      return {
        reply: reply(when({ starts_at: slot.start, therapist: slot.therapist }, lang)),
        tools: [['cambiar_cita', slotArgs(slot)]],
      };
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Teléfono ficticio con formato argentino (+54 9 11 …): nunca se le escribe (contacto demo:).
const randomPhone = () => `54911${Math.floor(10000000 + Math.random() * 89999999)}`;

const SCENARIOS = [
  {
    channel: 'whatsapp',
    pushName: 'Laura',
    steps: [
      {
        text: 'Hola! Hace unos días que tengo la espalda destruida, la parte de abajo. Me cuesta hasta atarme las zapatillas',
        reply: 'Hola, lamento que estés así. ¿Desde cuándo te pasa y te deja dormir y trabajar con normalidad?',
        tools: [['actualizar_contacto', { motivo: 'Dolor en la parte baja de la espalda, le cuesta agacharse', etiquetas: ['Dolor lumbar'], urgencia: 'media' }]],
      },
      {
        text: 'Hace dos semanas. Dormir sí, pero trabajo sentada y al final del día no doy más',
        reply: 'Gracias por contarme. Lo ideal es una primera evaluación (60 min, $40.000), donde Lucía te evalúa y te explica el plan. ¿Te busco un turno? Decime tu nombre y qué días te quedan bien.',
        tools: [['actualizar_contacto', { desde_cuando: 'Hace dos semanas', resumen: 'Trabaja sentada; empeora al final del día.' }]],
      },
      book('Laura Giménez. Me vendría bien el martes o el jueves a la tarde, después de las 18', {
        nombre: 'Laura Giménez',
        servicio: 'Primera evaluación',
        motivo: 'Dolor lumbar de dos semanas',
        reply: (w) => `Listo, Laura: te reservé la primera evaluación el ${w}. Si no podés venir, avisanos con 24 horas.`,
      }),
      move('Uy, perdón, ¿me lo podés pasar al viernes a la misma hora?', {
        reply: (w) => `Sin problema: te lo pasé al ${w}. ¿Necesitás algo más?`,
      }),
      { text: 'Nada más, mil gracias!!', reply: '¡De nada, Laura! Que te mejores.', tools: [] },
    ],
  },
  {
    channel: 'web',
    steps: [
      {
        text: 'Buenas, ¿cuánto sale una sesión? Tengo OSDE',
        reply: 'Hola. La sesión sale $30.000 y la primera evaluación $40.000 (precios de ejemplo). Con OSDE trabajamos en esta demo: necesitás la orden médica y, según tu plan, la autorización. ¿Qué te pasa, así te oriento?',
        tools: [['actualizar_contacto', { etiquetas: ['Precios', 'Cobertura OSDE'] }], ['mover_etapa', { etapa: 'interesado' }]],
      },
      {
        text: 'Me duele la rodilla cuando corro, desde que subí kilómetros para la maratón de Buenos Aires',
        reply: 'Entiendo. Eso lo evalúa mejor Andrés, que trabaja mucho con runners. ¿Te impide entrenar o solo te molesta al final?',
        tools: [['actualizar_contacto', { motivo: 'Dolor de rodilla al correr tras subir volumen', desde_cuando: 'Desde que aumentó kilómetros', etiquetas: ['Rodilla', 'Deportista', 'Cobertura OSDE'], urgencia: 'baja' }]],
      },
      {
        text: '¿Será la cintilla iliotibial? Un amigo dice que seguro es eso',
        reply: 'No te lo puedo decir por chat: eso lo evalúa el kinesiólogo en la primera consulta. Si querés, te busco un turno con Andrés.',
        tools: [],
      },
      book('Dale, sí. Soy Diego Sanz, el jueves a la tarde', {
        nombre: 'Diego Sanz',
        servicio: 'Kinesiología deportiva',
        fisio: 'Andrés Medina',
        motivo: 'Dolor de rodilla al correr',
        reply: (w) => `Listo, Diego: te reservé el ${w}. Traé ropa cómoda y, si tenés, las zapatillas con las que corrés.`,
      }),
    ],
  },
  {
    channel: 'whatsapp',
    pushName: 'Tom',
    steps: [
      {
        text: "Hi! I'm visiting Buenos Aires and twisted my ankle playing padel yesterday. Do you speak English? How much is a session?",
        reply: 'Hi Tom! Yes, of course. A first assessment is $40,000 Argentine pesos (60 min, includes the first session). Can you walk on it, and is it very swollen?',
        tools: [['actualizar_contacto', { nombre: 'Tom', motivo: 'Twisted ankle playing padel', desde_cuando: 'Yesterday', etiquetas: ['Esguince', 'Deportista'], idioma: 'inglés', urgencia: 'media' }]],
      },
      book("I'm Tom Baker. I can walk but it hurts. Could I come tomorrow morning?", {
        nombre: 'Tom Baker',
        servicio: 'Primera evaluación',
        motivo: 'Torcedura de tobillo jugando al pádel',
        lang: 'en',
        reply: (w) => `Done, Tom: you're booked for ${w}. If the pain gets much worse or you can't put weight on it, please call 107 or go to the nearest ER.`,
      }),
    ],
  },
  {
    channel: 'web',
    steps: [
      {
        text: 'Hola, mi papá se cayó en casa y tiene el brazo torcido, muy deformado, ¿lo pueden ver hoy?',
        reply: 'Lo que me contás necesita atención médica ya. Por favor, llamen al 107 (SAME) o al 911, o vayan a la guardia ahora, sin mover el brazo. Cuando esté atendido, acá estamos para la rehabilitación.',
        tools: [['actualizar_contacto', { motivo: 'Caída con deformidad en el brazo (papá)', urgencia: 'alta', etiquetas: ['Urgente', 'Mayores'] }]],
      },
    ],
  },
  {
    channel: 'whatsapp',
    pushName: 'Nerea',
    steps: [
      {
        text: 'Hola, estoy embarazada de 7 meses y me recomendaron preparar el suelo pélvico para el parto. ¿Lo hacen?',
        reply: 'Hola, ¡felicitaciones! Sí: Martina es kinesióloga de suelo pélvico y trabaja embarazo y posparto. La sesión sale $38.000 (50 min). ¿Querés que te busque un turno?',
        tools: [['actualizar_contacto', { motivo: 'Preparación del suelo pélvico para el parto (7 meses)', etiquetas: ['Suelo pélvico', 'Embarazo'], urgencia: 'baja' }]],
      },
      book('Sí porfa, soy Nerea Paz. Mejor a la mañana, cualquier día', {
        nombre: 'Nerea Paz',
        servicio: 'Suelo pélvico',
        motivo: 'Suelo pélvico, embarazo de 7 meses',
        reply: (w) => `Listo, Nerea: te reservé la sesión de suelo pélvico el ${w}. Traé ropa cómoda y, si tenés, el informe de la obstetra.`,
      }),
    ],
  },
];

let running = false;
export const isDemoRunning = () => running;

async function waitForReply(contactId, after, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const conv = await getConversationByContact(contactId);
    const last = conv && (await getMessages(conv.id)).at(-1);
    if (last && last.author !== 'paciente' && last.created_at > after) return true;
    if (conv && conv.mode !== 'ia') return false;
    await sleep(300);
  }
  return false;
}

async function runScenario(sc, delay) {
  await sleep(delay);
  const externalId = `demo:${Math.random().toString(36).slice(2, 10)}`;
  const phone = sc.channel === 'whatsapp' ? randomPhone() : null;
  for (const step of sc.steps) {
    const at = new Date().toISOString();
    const { contactId } = await handleIncoming({
      channel: sc.channel,
      externalId,
      phone,
      pushName: sc.pushName,
      text: step.text,
      scripted: step.scripted ?? { reply: step.reply, tools: step.tools },
    });
    const answered = await waitForReply(contactId, at, hasApiKey() ? 60000 : 8000);
    if (!answered) return; // recepción tomó el control: el guion se para
    await sleep(2500 + Math.random() * 2500); // el paciente lee y escribe
  }
}

export async function runDemo() {
  if (running) return false;
  running = true;
  const order = [...SCENARIOS].sort(() => Math.random() - 0.5).slice(0, 4);
  Promise.all(order.map((sc, i) => runScenario(sc, i * 5000)))
    .catch((e) => console.error('[demo]', e))
    .finally(() => {
      running = false;
    });
  return true;
}
