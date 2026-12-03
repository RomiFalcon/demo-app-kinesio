// Respuestas sin IA (cuando no hay clave de OpenRouter o el modelo falla): por palabras clave.
// Sirve para mostrar la app sin costo; con la clave puesta contesta el modelo.
// También agenda: entiende «el martes a la tarde», «mañana temprano», «el primero»…
// Entiende igual «turno» o «cita».
import { findService, isEnglish, minStartFor, money, offerSlots, parsePreference, serviceText, slotForPreference, upcomingFor, when } from './agenda.js';

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

const has = (t, words) => words.some((w) => t.includes(w));

const TAGS = [
  [['lumbar', 'lumbago', 'espalda baja', 'parte baja de la espalda', 'ciatica', 'cintura'], 'Dolor lumbar'],
  [['cuello', 'cervical'], 'Cervicalgia'],
  [['rodilla', 'menisco'], 'Rodilla'],
  [['hombro'], 'Hombro'],
  [['tobillo', 'esguince'], 'Esguince'],
  [['correr', 'corredor', 'running', 'runner', 'maraton', 'padel', 'futbol', 'gimnasio', 'gym', 'crossfit', 'tenis'], 'Deportista'],
  [['embaraz', 'posparto', 'parto', 'suelo pelvico', 'incontinencia'], 'Suelo pélvico'],
  [['operacion', 'operado', 'operada', 'protesis', 'cirugia', 'ligamento'], 'Posquirúrgico'],
  [['domicilio', 'a casa', 'no puedo trasladarme', 'no puedo moverme'], 'Domicilio'],
];
// Obras sociales y prepagas de ejemplo (las de clinic.json) y las palabras genéricas.
const COVERAGE = ['osde', 'swiss medical', 'galeno', 'medife', 'ioma'];
const COVERAGE_WORDS = ['obra social', 'obras sociales', 'prepaga', 'cobertura', 'cartilla', 'mutua', 'seguro medico', ...COVERAGE];
const RED_FLAGS = ['pecho', 'falta de aire', 'no siento', 'perdida de fuerza', 'hormigueo en la zona', 'no controlo', 'esfinter', 'fiebre', 'deformad', 'me cai', 'se cayo', 'golpe fuerte', 'desmay'];
const ENGLISH = ['hello', 'hi ', 'pain', 'price', 'appointment', 'how much', 'opening', 'insurance', 'thanks', 'could i', 'can i'];
const BOOK_WORDS = ['turno', 'cita', 'reservar', 'reserva', 'hueco', 'pedir hora', 'sacar hora', 'agendar', 'que me vean', 'appointment', 'book'];

function serviceFor(s, contact) {
  const tags = contact.tags ?? [];
  const name = tags.includes('Suelo pélvico')
    ? 'Suelo pélvico'
    : tags.includes('Posquirúrgico')
      ? 'Rehabilitación posquirúrgica'
      : contact.stage === 'paciente'
        ? 'Sesión de kinesiología'
        : 'Primera evaluación';
  return findService(s, name)?.nombre ?? s.servicios[0]?.nombre;
}

// «el primero», «la segunda», «3»…
function choiceIndex(t) {
  if (/\b(primer[oa]?|first|1)\b/.test(t)) return 0;
  if (/\b(segund[oa]|second|2)\b/.test(t)) return 1;
  if (/\b(tercer[oa]?|third|ultim[oa]|last|3)\b/.test(t)) return 2;
  return null;
}

const listEs = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} o ${items.at(-1)}` : items[0]);
const listEn = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${items.at(-1)}` : items[0]);

const coverageTag = (m) => `Cobertura ${m === 'osde' || m === 'ioma' ? m.toUpperCase() : m.replace(/\b\w/g, (c) => c.toUpperCase()).replace('Medife', 'Medifé')}`;

function tagsFor(t, current = []) {
  const out = new Set(current);
  for (const [words, tag] of TAGS) if (has(t, words)) out.add(tag);
  for (const m of COVERAGE) if (t.includes(m)) out.add(coverageTag(m));
  return [...out].slice(-4);
}

function nameFrom(text) {
  const m =
    text.match(/(?:me llamo|soy|mi nombre es|my name is|i'm|i am)\s+([A-ZÁÉÍÓÚÑ][\wáéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+)?)/i) ??
    text.match(/^([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)?)\s*[,.]/);
  return m ? m[1].trim() : null;
}

export async function fallbackTurn(messages, contact, s) {
  const patient = messages.filter((m) => m.author === 'paciente');
  const lastRaw = patient.at(-1)?.text ?? '';
  const t = norm(lastRaw);
  const lastBot = norm(messages.filter((m) => m.author !== 'paciente').at(-1)?.text ?? '');
  const tools = [];
  const precio = (n) => s.servicios.find((x) => norm(x.nombre).includes(n))?.precio;
  const pesos = (n) => money(precio(n));

  // Orden médica (foto o PDF): el aviso lo pone el servidor en la conversación.
  if (lastRaw.startsWith('[Orden médica enviada')) {
    return {
      reply: isEnglish(contact.language)
        ? "Thanks! We've received your medical order. The clinic will review it and let you know here once it's authorised."
        : '¡Gracias! Recibimos tu orden médica. El centro la revisa y te avisamos por acá cuando esté autorizada.',
      tools,
    };
  }
  if (lastRaw.startsWith('[Mandó un archivo')) {
    const why = lastRaw.match(/no se pudo guardar: (.+)\]$/)?.[1];
    return {
      reply: `No pude guardar ese archivo${why ? `: ${why.replace(/\.$/, '')}` : ''}. Mandame la orden médica como foto o PDF de hasta 8 MB, por favor.`,
      tools,
    };
  }

  const en = isEnglish(contact.language) || (has(t, ENGLISH) && !has(t, ['hola']));
  const bookingContext =
    has(t, BOOK_WORDS) ||
    (lastBot.includes('nombre') && (lastBot.includes('cuando') || lastBot.includes('dia'))) ||
    lastBot.includes('te queda bien') ||
    lastBot.includes('which suits you') ||
    lastBot.includes('your name') ||
    // «¿Te busco un turno?» → «sí, dale»
    (/busco (un )?turno|busque (un )?turno|book you/.test(lastBot) && /\b(si|dale|claro|bueno|porfa|perfecto|joya|yes|ok|sure|please)\b/.test(t));

  if (has(t, RED_FLAGS)) {
    tools.push(['actualizar_contacto', { urgencia: 'alta', motivo: lastRaw.slice(0, 120), etiquetas: tagsFor(t, contact.tags) }]);
    return {
      reply: en
        ? 'What you describe needs a doctor right now. Please call 107 (SAME, medical emergencies in Buenos Aires) or 911, or go to the nearest ER. Once you have been seen, we are here for whatever you need.'
        : 'Lo que me contás necesita que te vea un médico ya. Por favor, llamá al 107 (SAME) o al 911, o andá a la guardia más cercana ahora. Cuando te hayan atendido, acá estamos para lo que necesites.',
      tools,
    };
  }

  if (en && !bookingContext) {
    return {
      reply: `Hi! I'm ${s.asistente.nombre}, the assistant at ${s.clinica}. A first assessment is ${pesos('evaluacion')} (Argentine pesos) and a session ${pesos('sesion de')}. We're open ${s.horario[0].dias.toLowerCase()} ${s.horario[0].horas}. Tell me what's going on and since when, and I'll book you in.`,
      tools: [['actualizar_contacto', { idioma: 'inglés', etiquetas: tagsFor(t, contact.tags) }]],
    };
  }

  if (has(t, ['que tengo', 'que puede ser', 'sera una', 'es una hernia', 'diagnost', 'que me pasa', 'que me recomendas tomar', 'que tomo', 'pastilla', 'ibuprofeno'])) {
    return {
      reply: 'Entiendo que quieras saberlo, pero no puedo decirte qué es ni recomendarte tratamientos por chat: eso lo evalúa el kinesiólogo en la primera consulta. Si querés, te busco un turno para la evaluación.',
      tools,
    };
  }

  // ---------- Agenda ----------
  const minStart = minStartFor(s);
  const upcoming = contact.id ? (await upcomingFor(contact.id)).filter((a) => a.starts_at) : [];
  const pref = parsePreference(lastRaw);
  const first = (n) => String(n ?? '').split(' ')[0];
  const offerText = (offers, intro = '') => {
    const items = offers.map((o) => when({ starts_at: o.start, therapist: o.therapist }, contact.language));
    return en
      ? `${intro}I have ${listEn(items.map((x) => `${x}`))}. Which suits you?`
      : `${intro}Tengo libre ${listEs(items.map((x) => `el ${x}`))}. ¿Cuál te queda bien?`;
  };

  if (upcoming.length && has(t, ['cancelar', 'anular', 'cancela', 'cancel'])) {
    tools.push(['cancelar_cita', {}]);
    return {
      reply: en
        ? `Done, I've cancelled your appointment on ${when(upcoming[0], 'en')}. Would you like me to find you another day?`
        : `Listo, cancelé tu turno del ${when(upcoming[0])}. ¿Querés que te busque otro día?`,
      tools,
    };
  }

  if (upcoming.length && has(t, ['cambiar', 'mover', 'pasar', 'pasame', 'otro dia', 'otra hora', 'otro horario', 'en vez de', 'reschedule', 'move'])) {
    const servicio = upcoming[0].service ?? serviceFor(s, contact);
    const slot = pref.any ? await slotForPreference(s, pref, { servicio, minStart }) : null;
    if (slot) {
      tools.push(['cambiar_cita', { fecha: slot.start.slice(0, 10), hora: slot.start.slice(11, 16), fisio: slot.therapist }]);
      const w = when({ starts_at: slot.start, therapist: slot.therapist }, contact.language);
      return { reply: en ? `Done: I've moved your appointment to ${w}.` : `Listo: te pasé el turno al ${w}.`, tools };
    }
    const offers = await offerSlots(s, { servicio, minStart });
    if (offers.length) return { reply: offerText(offers, en ? 'Sure. ' : 'Dale. '), tools };
  }

  if (bookingContext) {
    const name = nameFrom(lastRaw) ?? contact.name;
    if (!name) {
      tools.push(['mover_etapa', { etapa: 'interesado' }]);
      return {
        reply: en ? "Sure, I'll find you a slot. What's your name, and which days or times suit you best?" : 'Dale, te busco un turno. ¿Me decís tu nombre y qué días u horarios te quedan mejor?',
        tools,
      };
    }
    if (!contact.name) tools.push(['actualizar_contacto', { nombre: name }]);
    const servicio = serviceFor(s, contact);
    let slot = null;
    if (lastBot.includes('te queda bien') || lastBot.includes('which suits you')) {
      const idx = choiceIndex(t);
      if (idx != null) slot = (await offerSlots(s, { servicio, minStart }))[idx] ?? null;
    }
    if (!slot && pref.any) slot = await slotForPreference(s, pref, { servicio, minStart });
    if (slot) {
      tools.push(['agendar_cita', { nombre: name, fecha: slot.start.slice(0, 10), hora: slot.start.slice(11, 16), fisio: slot.therapist, servicio, motivo: contact.reason ?? undefined }]);
      const w = when({ starts_at: slot.start, therapist: slot.therapist }, contact.language);
      const pending = s.agenda?.citas_ia === 'pendiente';
      return {
        reply: en
          ? `Done, ${first(name)}: you're booked for ${w}.${pending ? ' The clinic will confirm it shortly.' : ''} If you can't make it, please let us know 24 hours ahead.`
          : `Listo, ${first(name)}: te reservé ${serviceText(servicio)} el ${w}.${pending ? ' El centro te lo confirma en breve.' : ''} Si no podés venir, avisanos con 24 horas.`,
        tools,
      };
    }
    const offers = await offerSlots(s, { servicio, minStart });
    if (!offers.length) {
      tools.push(['solicitar_cita', { nombre: name, preferencia: lastRaw.slice(0, 80) || 'Sin preferencia', motivo: contact.reason ?? undefined }]);
      return {
        reply: 'Ahora mismo no veo horarios libres en la agenda de los próximos días. Anoté tu pedido y la recepción te da un turno.',
        tools,
      };
    }
    return { reply: offerText(offers, pref.any ? (en ? "I don't have anything then. " : 'Para ese momento no me queda lugar. ') : ''), tools };
  }

  if (has(t, COVERAGE_WORDS)) {
    tools.push(['actualizar_contacto', { etiquetas: tagsFor(t, contact.tags) }]);
    tools.push(['mover_etapa', { etapa: 'interesado' }]);
    return {
      reply: `Trabajamos con ${s.mutuas.join(', ')}. ${s.mutuas_nota ?? ''} Podés mandarnos por acá una foto o un PDF de la orden médica${contact.channel === 'web' ? ' (con el clip, al lado de donde escribís)' : ''}. ¿Te busco un turno?`,
      tools,
    };
  }

  if (has(t, ['precio', 'cuesta', 'cuanto', 'tarifa', 'pack', 'bono', 'pesos', 'arancel'])) {
    tools.push(['actualizar_contacto', { etiquetas: tagsFor(t, [...contact.tags, 'Precios']) }]);
    tools.push(['mover_etapa', { etapa: 'interesado' }]);
    return {
      reply: `La primera evaluación sale ${pesos('evaluacion')} (60 min, incluye la primera sesión), cada sesión ${pesos('sesion de')} y el pack de 5 sesiones ${pesos('pack')}. Son precios de ejemplo. Se paga con transferencia, Mercado Pago, tarjeta o efectivo. ¿Qué te pasa, así te oriento mejor?`,
      tools,
    };
  }

  if (has(t, ['pago', 'pagar', 'mercado pago', 'transferencia', 'tarjeta', 'efectivo'])) {
    return {
      reply: 'Podés pagar con transferencia, Mercado Pago, tarjeta o efectivo, al terminar la sesión. ¿Te busco un turno?',
      tools,
    };
  }

  if (has(t, ['horario', 'abr', 'cierr', 'a que hora', 'sabado', 'domingo', 'feriado'])) {
    return {
      reply: `Abrimos ${s.horario.map((h) => `${h.dias.toLowerCase()} de ${h.horas}`).slice(0, 2).join(' y ')}. Yo contesto a cualquier hora. ¿Querés que te busque un turno?`,
      tools,
    };
  }

  if (has(t, ['dolor', 'duele', 'lesion', 'molest', 'contractura', 'tiron', 'esguince', 'operad', 'embaraz', 'posparto'])) {
    tools.push(['actualizar_contacto', { motivo: lastRaw.slice(0, 120), etiquetas: tagsFor(t, contact.tags), urgencia: has(t, ['no puedo', 'muchisimo', 'insoportable']) ? 'media' : undefined }]);
    return {
      reply: 'Lamento que estés así. Para orientarte: ¿desde cuándo te pasa y te impide hacer tu vida normal (dormir, trabajar, caminar)?',
      tools,
    };
  }

  if (has(t, ['semana', 'dias', 'mes', 'ayer', 'desde', 'ano'])) {
    tools.push(['actualizar_contacto', { desde_cuando: lastRaw.slice(0, 60), urgencia: has(t, ['no puedo', 'no duermo', 'mucho']) ? 'media' : 'baja' }]);
    return {
      reply: 'Gracias por contarme. Lo mejor es empezar con una primera evaluación (60 min), donde el kinesiólogo te evalúa y te explica el plan. ¿Te paso el precio o te busco un turno directamente?',
      tools,
    };
  }

  if (has(t, ['gracias', 'perfecto', 'genial', 'dale', 'joya', 'buenisimo'])) {
    return { reply: '¡De nada! Acá estoy para lo que necesites, a cualquier hora.', tools };
  }

  return {
    reply: `Hola, soy ${s.asistente.nombre}, la asistente de ${s.clinica}. Te ayudo con precios, horarios, tratamientos, obras sociales y prepagas, y te busco un turno en la agenda. ¿Qué te pasa?`,
    tools,
  };
}
