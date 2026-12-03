// Órdenes médicas que mandan los pacientes (foto o PDF): verlas y autorizarlas o rechazarlas.
// Al autorizar, el servidor confirma el turno y le avisa al paciente por su canal.
import { useMemo, useState } from 'react';
import { api, pushToast, useStore, type Order } from './store';
import { navigate } from './App';
import { Icon, channelName, timeAgo } from './ui';

const STATUS: Record<Order['status'], string> = { pendiente: 'Por revisar', autorizada: 'Autorizada', rechazada: 'Rechazada' };
const fileUrl = (o: Order) => `/api/orders/${o.id}/file`;
const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function OrderCard({ order, showName = false }: { order: Order; showName?: boolean }) {
  const [busy, setBusy] = useState(false);
  const isPdf = order.mime === 'application/pdf';

  async function review(status: 'autorizada' | 'rechazada') {
    let note: string | null = null;
    if (status === 'rechazada') {
      note = prompt('¿Por qué se rechaza? (le llega al paciente)', 'Falta la firma o el sello del médico');
      if (note === null) return;
    }
    setBusy(true);
    try {
      const r = await api<{ order: Order; warning: string | null }>(`/orders/${order.id}/review`, { body: { status, note } });
      pushToast({
        kind: 'info',
        title: status === 'autorizada' ? 'Orden autorizada' : 'Orden rechazada',
        body: r.warning ?? (status === 'autorizada' ? `Turno confirmado y aviso enviado a ${order.contact_name ?? 'el paciente'}` : `Aviso enviado a ${order.contact_name ?? 'el paciente'}`),
        contactId: order.contact_id,
      });
    } catch (e: any) {
      pushToast({ kind: 'info', title: 'No se pudo guardar', body: e.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`order order--${order.status}`}>
      <a className="order__thumb" href={fileUrl(order)} target="_blank" rel="noopener" title="Abrir la orden en una pestaña nueva">
        {isPdf ? <span className="order__pdf">PDF</span> : <img src={fileUrl(order)} alt={`Orden médica de ${order.contact_name ?? 'un paciente'}`} loading="lazy" />}
      </a>
      <div className="order__body">
        {showName && (
          <button className="link order__name" onClick={() => navigate('contactos', order.contact_id)}>{order.contact_name ?? 'Paciente sin nombre'}</button>
        )}
        <span className={`order__status order__status--${order.status}`}>{STATUS[order.status]}</span>
        <span className="muted small">
          {isPdf ? 'PDF' : 'Foto'} · {kb(order.size)} · por {channelName(order.channel, 'la web')} · {timeAgo(order.created_at)}
        </span>
        {order.status !== 'pendiente' && (
          <span className="muted small">
            {order.status === 'autorizada' ? 'Autorizó' : 'Rechazó'} {order.reviewed_by ?? 'la recepción'}
            {order.review_note ? ` · «${order.review_note}»` : ''}
          </span>
        )}
        {order.status === 'pendiente' && (
          <div className="order__actions">
            <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => review('autorizada')}><Icon name="check" size={14} /> Autorizar</button>
            <button className="btn btn--ghost btn--sm btn--danger" disabled={busy} onClick={() => review('rechazada')}>Rechazar</button>
          </div>
        )}
      </div>
    </div>
  );
}

// Órdenes de un contacto (bandeja, ficha del turno).
export function ContactOrders({ contactId }: { contactId: number }) {
  const all = useStore((s) => s.orders);
  const list = useMemo(() => all.filter((o) => o.contact_id === contactId), [all, contactId]);
  return (
    <div className="profile__block">
      <span className="label">Orden médica</span>
      {list.length === 0 ? (
        <span className="muted small">Todavía no mandó ninguna. Puede mandarla como foto o PDF por el mismo chat.</span>
      ) : (
        <div className="orders">{list.slice(0, 3).map((o) => <OrderCard key={o.id} order={o} />)}</div>
      )}
    </div>
  );
}

export const usePendingOrders = () => {
  const all = useStore((s) => s.orders);
  return useMemo(() => all.filter((o) => o.status === 'pendiente'), [all]);
};
