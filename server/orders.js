// Órdenes médicas: el paciente manda una foto o un PDF (por WhatsApp o por el chat de la web),
// la recepción la revisa en el panel y la autoriza o la rechaza. Al autorizar, el turno queda
// confirmado y al paciente le llega el aviso por su mismo canal.
// El archivo nunca se manda a la IA: el modelo solo sabe que llegó una orden.
import { addEvent, addMessage, all, getContact, getConversationByContact, getFullConversation, getSettings, now, one, query } from './db.js';
import { emit } from './realtime.js';
import { cannotSend, sendThroughChannel } from './channels/send.js';
import { getPublicAppointment, setStatus, upcomingFor, when } from './agenda.js';

export const ORDER_MAX_BYTES = 8 * 1024 * 1024;
export const ORDER_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

// El tipo real se mira en los primeros bytes (no se confía en lo que dice el archivo).
export function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

// null si se puede guardar; si no, el motivo para el paciente.
export function orderProblem(buf) {
  if (!buf?.length) return 'El archivo llegó vacío.';
  if (buf.length > ORDER_MAX_BYTES) return 'El archivo pesa más de 8 MB.';
  if (!sniffMime(buf)) return 'Solo se aceptan fotos (JPG, PNG o WebP) o PDF.';
  return null;
}

const COLS = `o.id, o.contact_id, o.appointment_id, o.channel, o.mime, o.size, o.filename, o.status, o.review_note,
  o.reviewed_by, o.reviewed_at, o.created_at, c.name AS contact_name`;
const FROM = 'FROM medical_orders o JOIN contacts c ON c.id = o.contact_id';

export const listOrders = () => all(`SELECT ${COLS} ${FROM} ORDER BY o.created_at DESC LIMIT 200`);
export const getOrder = (id) => one(`SELECT ${COLS} ${FROM} WHERE o.id = $1`, [id]);
export const getOrderFile = (id) => one('SELECT mime, data, filename FROM medical_orders WHERE id = $1', [id]);

// Guarda la orden y la asocia al próximo turno del paciente (si tiene).
export async function saveOrder({ contactId, channel, buffer, filename = null }) {
  const problem = orderProblem(buffer);
  if (problem) return { ok: false, motivo: problem };
  const mime = sniffMime(buffer);
  const next = (await upcomingFor(contactId))[0] ?? null;
  const row = await one(
    `INSERT INTO medical_orders (contact_id, appointment_id, channel, mime, size, data, filename, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [contactId, next?.id ?? null, channel, mime, buffer.length, buffer, filename ? String(filename).slice(0, 120) : null, now()],
  );
  const order = await getOrder(row.id);
  emit.order(order);
  emit.event(await addEvent({ type: 'order', contactId, text: `${order.contact_name ?? 'Un paciente'} mandó una orden médica para revisar` }));
  return { ok: true, order };
}

function reviewText(kind, { contact, appt, note, s }) {
  const name = String(contact?.name ?? '').split(' ')[0];
  const hi = `Hola${name ? `, ${name}` : ''}`;
  if (kind === 'autorizada') {
    return appt?.starts_at
      ? `${hi}. Te escribimos de ${s.clinica}: tu orden médica fue autorizada y tu turno del ${when(appt)} quedó confirmado. ¡Te esperamos!`
      : `${hi}. Te escribimos de ${s.clinica}: tu orden médica fue autorizada. Cuando quieras, escribinos por acá y te damos un turno.`;
  }
  return `${hi}. Te escribimos de ${s.clinica}: revisamos tu orden médica y no la pudimos aprobar${note ? `: ${note}` : ''}. Podés mandarnos una nueva foto o PDF por acá.`;
}

// Autorizar o rechazar. Al autorizar, confirma el turno asociado (o el próximo) y avisa al paciente.
export async function reviewOrder(id, status, { note = null, actor, notify = true } = {}) {
  if (!['autorizada', 'rechazada'].includes(status)) return { ok: false, motivo: 'Estado no válido' };
  const order = await getOrder(id);
  if (!order) return { ok: false, motivo: 'No existe esa orden' };
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 300) || null : null;
  await query('UPDATE medical_orders SET status = $1, review_note = $2, reviewed_by = $3, reviewed_at = $4 WHERE id = $5', [
    status,
    cleanNote,
    actor.name,
    now(),
    id,
  ]);

  // El turno: el que tenía la orden si sigue activo; si no, el próximo del paciente.
  const upcoming = await upcomingFor(order.contact_id);
  let appt = upcoming.find((a) => a.id === order.appointment_id) ?? upcoming.find((a) => a.starts_at) ?? null;
  if (status === 'autorizada' && appt?.starts_at && appt.status === 'pendiente') {
    const r = await setStatus(appt.id, 'confirmada', actor);
    if (r.ok) appt = r.appointment ?? appt;
  }
  if (appt && appt.id !== order.appointment_id) await query('UPDATE medical_orders SET appointment_id = $1 WHERE id = $2', [appt.id, id]);

  const updated = await getOrder(id);
  emit.orderUpdated(updated);
  if (appt) emit.appointmentUpdated(await getPublicAppointment(appt.id));
  emit.event(
    await addEvent({
      type: 'order',
      contactId: order.contact_id,
      text: `${actor.name} ${status === 'autorizada' ? 'autoriza' : 'rechaza'} la orden médica de ${order.contact_name ?? 'un paciente'}`,
    }),
  );

  let warning = null;
  if (notify) {
    const contact = await getContact(order.contact_id);
    const conv = await getConversationByContact(contact.id);
    const blocked = conv ? await cannotSend(contact) : 'Este paciente no tiene chat ni WhatsApp';
    if (blocked) warning = `No se avisó al paciente: ${blocked}`;
    else {
      const text = reviewText(status, { contact, appt, note: cleanNote, s: getSettings() });
      const msg = await addMessage({ conversationId: conv.id, author: 'recepcion', authorName: actor.name, text });
      emit.message(conv.id, msg);
      emit.conversation(await getFullConversation(conv.id));
      try {
        await sendThroughChannel(contact, text, { author: 'recepcion', authorName: actor.name });
      } catch (err) {
        warning = `Guardado, pero no se pudo enviar el aviso: ${err.message}`;
      }
    }
  }
  return { ok: true, order: updated, warning };
}

// Para el prompt: el estado de las órdenes de esta persona.
export async function ordersSummary(contactId) {
  if (!contactId) return 'ninguna';
  const rows = await all('SELECT status, created_at FROM medical_orders WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 5', [contactId]);
  if (!rows.length) return 'ninguna';
  return rows.map((r) => r.status).join(', ');
}
