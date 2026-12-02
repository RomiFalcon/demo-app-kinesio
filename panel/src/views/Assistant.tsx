import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, pushToast, setState, useStore, type WaCloudState } from '../store';
import { Icon, WhatsAppLogo, timeAgo } from '../ui';

interface Settings {
  clinica: string; ciudad: string; barrio: string; direccion: string;
  asistente: { nombre: string; tono: string; modelo: string };
  horario: { dias: string; horas: string }[];
  servicios: { nombre: string; duracion: string; precio: number; descripcion: string }[];
  mutuas: string[]; mutuas_nota: string;
  equipo: { nombre: string; rol: string; foco: string; turno?: 'completo' | 'mananas' | 'tardes' }[];
  agenda: {
    apertura: ([string, string] | null)[]; cambio_turno: string; citas_ia: 'confirmada' | 'pendiente';
    antelacion_horas: number; recordatorio: boolean;
  };
  faq: { p: string; r: string }[];
  [k: string]: unknown;
}

const WEEK = [[1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'], [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo']] as const;

const MODELS = [
  ['nvidia/nemotron-3-ultra-550b-a55b:free', 'Nemotron 3 Ultra (gratis) · más lento y con tope diario'],
  ['anthropic/claude-haiku-5.5', 'Claude Haiku 5.5 · rápido y económico'],
  ['anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5 · más fino'],
  ['anthropic/claude-opus-5.5', 'Claude Opus 5.5 · el más capaz'],
];

// ---------- WhatsApp oficial (API de WhatsApp Cloud de Meta) ----------
const CLOUD_FIELDS = [
  ['token', 'Token permanente', 'business.facebook.com → Usuarios del sistema → Generar identificador (caducidad «Nunca»)'],
  ['phoneNumberId', 'Identificador del número de teléfono', 'developers.facebook.com → tu app → WhatsApp → Configuración de la API'],
  ['wabaId', 'Identificador de la cuenta de WhatsApp Business', 'En la misma pantalla, debajo del número'],
  ['appId', 'Identificador de la app', 'Configuración de la app → Información básica'],
  ['appSecret', 'Clave secreta de la app', 'Configuración de la app → Información básica → Mostrar'],
] as const;
type CloudForm = Record<(typeof CLOUD_FIELDS)[number][0], string>;
const EMPTY_CLOUD: CloudForm = { token: '', phoneNumberId: '', wabaId: '', appId: '', appSecret: '' };

const CLOUD_STATUS: Record<WaCloudState['status'], [string, string]> = {
  desconectado: ['Sin conectar', ''],
  conectando: ['Conectando…', ''],
  conectado: ['Conectado', ' pill--ok'],
  falta_webhook: ['Falta el webhook', ' pill--warn'],
  error: ['Error', ' pill--error'],
  desactivado: ['Desactivado', ''],
};

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushToast({ kind: 'info', title: 'Copiado', body: `${what} está en el portapapeles.` });
  } catch {
    pushToast({ kind: 'info', title: 'No se pudo copiar', body: 'Tu navegador no deja copiar desde acá.' });
  }
}

function WhatsAppCloudCard() {
  const st = useStore((s) => s.waCloud);
  const [form, setForm] = useState<CloudForm>(EMPTY_CLOUD);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [steps, setSteps] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const connected = st.status === 'conectado' || st.status === 'falta_webhook';
  const showForm = !connected || editing;

  async function connect(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setSteps([]);
    try {
      const r = await api<{ steps: string[]; state: WaCloudState }>('/whatsapp-cloud/connect', { body: form });
      setSteps(r.steps);
      setForm(EMPTY_CLOUD);
      setEditing(false);
      setState({ waCloud: r.state });
      pushToast({
        kind: 'info',
        title: r.state.status === 'conectado' ? 'WhatsApp oficial conectado' : 'Datos correctos: falta el webhook',
        body: r.state.status === 'conectado' ? 'El asistente ya contesta por el WhatsApp oficial.' : 'Dalo de alta a mano en Meta con los datos de la tarjeta.',
      });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function recheck() {
    setBusy(true);
    try {
      const r = await api<{ state: WaCloudState }>('/whatsapp-cloud/recheck', { method: 'POST' });
      setState({ waCloud: r.state });
      pushToast({ kind: 'info', title: r.state.status === 'conectado' ? 'Todo en orden' : 'Aún falta el webhook', body: r.state.status === 'conectado' ? 'Meta ya manda los mensajes a la app.' : r.state.webhook?.problem ?? 'Meta no lo confirma todavía.' });
    } catch (err: any) {
      pushToast({ kind: 'info', title: 'No se pudo comprobar', body: err.message });
    } finally {
      setBusy(false);
    }
  }
  async function copyVerifyToken() {
    try {
      const r = await api<{ token: string }>('/whatsapp-cloud/verify-token');
      await copy(r.token, 'El token de verificación');
    } catch (err: any) {
      pushToast({ kind: 'info', title: 'No se pudo copiar', body: err.message });
    }
  }
  async function disconnect() {
    if (!confirm('¿Desconectar el WhatsApp oficial? Se borran las claves guardadas y el asistente deja de contestar por ese número hasta que lo vuelvas a conectar.')) return;
    setBusy(true);
    try {
      const state = await api<WaCloudState>('/whatsapp-cloud/disconnect', { method: 'POST' });
      setState({ waCloud: state });
      setSteps([]);
    } finally {
      setBusy(false);
    }
  }

  const [label, tone] = CLOUD_STATUS[st.status] ?? CLOUD_STATUS.desconectado;
  const hook = st.webhook;
  return (
    <section className="card wa-card" id="whatsapp-oficial">
      <div className="card__head">
        <h2><WhatsAppLogo size={18} /> WhatsApp oficial</h2>
        <span className={`pill${tone}`}>{label}</span>
      </div>

      {connected && (
        <div className="cloud">
          <p>
            El asistente contesta los WhatsApp que llegan al número <span className="mono">{st.phone_masked ?? '—'}</span>
            {st.verified_name ? <> («{st.verified_name}»)</> : null}, con los mismos contactos, conversaciones y agenda.
          </p>
          <dl className="cloud__facts">
            <div><dt>Token</dt><dd className="mono">{st.token}</dd></div>
            <div><dt>Clave secreta</dt><dd className="mono">{st.app_secret}</dd></div>
            <div><dt>Número (id)</dt><dd className="mono">{st.ids?.phoneNumberId}</dd></div>
            <div><dt>Cuenta (id)</dt><dd className="mono">{st.ids?.wabaId}</dd></div>
            <div><dt>App (id)</dt><dd className="mono">{st.ids?.appId}</dd></div>
            <div><dt>API de Meta</dt><dd className="mono">{st.graph_version}</dd></div>
          </dl>
          {st.status === 'conectado' && (
            <p className="cloud__ok">
              <Icon name="check" size={14} /> Webhook dado de alta en Meta{hook?.mode === 'manual' ? ' (a mano)' : ''}.
              {st.last_inbound_at ? <> Último mensaje recibido: {timeAgo(st.last_inbound_at)}.</> : <> Escribí al número para probarlo.</>}
            </p>
          )}
          {st.status === 'falta_webhook' && (
            <div className="callout callout--warn">
              <strong>Los datos están bien, pero falta dar de alta el webhook en Meta.</strong>
              {hook?.problem && <span>{hook.problem}</span>}
              {hook?.url && (
                <>
                  <span>En developers.facebook.com → tu app → WhatsApp → Configuración → Webhook, pega esto, pulsa «Verificar y guardar» y suscríbete a «messages»:</span>
                  <div className="copy-row"><span className="label">URL</span><code className="mono">{hook.url}</code><button className="btn btn--sm" onClick={() => copy(hook.url!, 'La URL del webhook')}>Copiar</button></div>
                  <div className="copy-row"><span className="label">Token de verificación</span><code className="mono">•••••</code><button className="btn btn--sm" onClick={copyVerifyToken}>Copiar</button></div>
                </>
              )}
              {hook?.verified_at && <span className="muted small">Meta ya ha verificado la dirección ({timeAgo(hook.verified_at)}). Falta suscribirse a «messages».</span>}
              <button className="btn btn--primary btn--sm" onClick={recheck} disabled={busy}>Comprobar de nuevo</button>
            </div>
          )}
          {(st.warnings ?? []).map((w) => <p key={w} className="form-error">{w}</p>)}
          {!editing && (
            <div className="cloud__actions">
              <button className="btn btn--ghost" onClick={() => setEditing(true)}>Cambiar datos</button>
              <button className="btn btn--ghost btn--danger" onClick={disconnect} disabled={busy}>Desconectar</button>
            </div>
          )}
        </div>
      )}

      {st.status === 'error' && st.error && <p className="form-error">{st.error}</p>}

      {showForm && (
        <form className="cloud__form" onSubmit={connect} autoComplete="off">
          {!connected && <p className="muted small">Pega los 5 datos que te da Meta y pulsa «Conectar». Se comprueban, se guardan cifrados y el webhook se da de alta solo.</p>}
          {CLOUD_FIELDS.map(([key, name, where]) => (
            <label key={key} className="field">
              <span>{name}</span>
              <input
                type="password" name={`meta-${key}`} autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true"
                value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} placeholder="Pega aquí" required
              />
              <small className="hint">{where}</small>
            </label>
          ))}
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="cloud__actions">
            <button className="btn btn--primary" disabled={busy}>{busy ? 'Comprobando con Meta…' : connected ? 'Guardar y volver a conectar' : 'Conectar'}</button>
            {editing && <button type="button" className="btn btn--ghost" onClick={() => { setEditing(false); setForm(EMPTY_CLOUD); setError(''); }}>Cancelar</button>}
          </div>
        </form>
      )}

      {steps.length > 0 && (
        <ul className="cloud__steps">
          {steps.map((x) => <li key={x}><Icon name="check" size={13} /> {x}</li>)}
        </ul>
      )}

      <p className="fineprint">
        Es la API oficial de Meta. Las claves se guardan cifradas y nunca se enseñan enteras. Pasadas 24 horas desde el último mensaje del paciente, Meta solo deja escribirle con plantillas aprobadas: por eso los recordatorios de la agenda por esta vía se avisan aquí, en el panel.
      </p>
    </section>
  );
}

// Lista de números permitidos (WA_ALLOWED_NUMBERS en .env): el panel solo muestra cuántos hay.
function AllowList({ wa }: { wa: { allowed_count?: number; ignored?: number } }) {
  const n = wa.allowed_count ?? 0;
  return n === 0 ? (
    <p className="form-error">WA_ALLOWED_NUMBERS está vacía en .env: no se va a responder a nadie por WhatsApp. Agregá los números de prueba y reiniciá la app.</p>
  ) : (
    <p className="muted small">
      Solo se atienden {n === 1 ? '1 número permitido' : `${n} números permitidos`} (WA_ALLOWED_NUMBERS en .env). El resto de los mensajes se ignora sin guardarse.
      {wa.ignored ? ` Ignorados desde que arrancó: ${wa.ignored}.` : ''}
    </p>
  );
}

function WhatsAppCard() {
  const wa = useStore((s) => s.wa);
  const [busy, setBusy] = useState(false);
  async function connect() {
    setBusy(true);
    try { await api('/whatsapp/connect', { method: 'POST' }); } finally { setBusy(false); }
  }
  async function logout() {
    if (!confirm('¿Desconectar WhatsApp? La asistente va a dejar de contestar por WhatsApp hasta que vuelvas a escanear el código.')) return;
    await api('/whatsapp/logout', { method: 'POST' });
  }
  return (
    <section className="card wa-card" id="whatsapp">
      <div className="card__head">
        <h2><WhatsAppLogo size={18} /> WhatsApp por QR</h2>
        <span className={`pill${wa.status === 'conectado' ? ' pill--ok' : ''}`}>
          {{ desconectado: 'Sin conectar', conectando: 'Conectando…', qr: 'Esperando escaneo', conectado: 'Conectado', error: 'Error' }[wa.status]}
        </span>
      </div>
      {wa.status === 'conectado' ? (
        <div className="wa-connected">
          <p>La asistente contesta los WhatsApp que llegan al número <span className="mono">{wa.phone_masked}</span>, pero solo de los números permitidos.</p>
          <button className="btn btn--ghost" onClick={logout}>Desconectar</button>
        </div>
      ) : wa.status === 'qr' && wa.qr ? (
        <div className="wa-qr">
          <img src={wa.qr} alt="Código QR para vincular WhatsApp" width={240} height={240} />
          <ol className="steps">
            <li>Abrí WhatsApp en el celular que vas a vincular.</li>
            <li>Tocá <b>⋮</b> (Android) o <b>Configuración</b> (iPhone) → <b>Dispositivos vinculados</b> → <b>Vincular un dispositivo</b>.</li>
            <li>Apuntá la cámara a este código. Se renueva solo cada pocos segundos.</li>
          </ol>
        </div>
      ) : (
        <div className="wa-start">
          <p>Escaneá un código QR con el celular y la asistente va a contestar los WhatsApp de los números permitidos, de día y de noche.</p>
          {wa.error && <p className="form-error">{wa.error}</p>}
          <button className="btn btn--primary" onClick={connect} disabled={busy || wa.status === 'conectando'}>
            <Icon name="qr" size={15} /> {wa.status === 'conectando' ? 'Generando código…' : 'Mostrar código QR'}
          </button>
        </div>
      )}
      <AllowList wa={wa} />
      <p className="fineprint">La conexión funciona como WhatsApp Web (no es la API oficial de Meta). Usala con el volumen normal de un centro y sin envíos masivos.</p>
    </section>
  );
}

function Preview({ settings }: { settings: Settings }) {
  const [history, setHistory] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [history.length, busy]);
  async function send(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    const h = [...history, { role: 'user' as const, content: text.trim() }];
    setHistory(h);
    setText('');
    setBusy(true);
    try {
      const r = await api('/assistant/preview', { body: { history: h, settings } });
      setHistory([...h, { role: 'assistant', content: r.reply }]);
    } catch (err: any) {
      setHistory([...h, { role: 'assistant', content: `(Error: ${err.message})` }]);
    } finally { setBusy(false); }
  }
  return (
    <section className="card preview">
      <div className="card__head">
        <h2>Probalo</h2>
        {history.length > 0 && <button className="link" onClick={() => setHistory([])}>Empezar de nuevo</button>}
      </div>
      <p className="muted small">Usa la configuración de esta página, aunque no la hayas guardado. Ve los horarios reales de la agenda, pero no crea contactos ni turnos.</p>
      <div className="preview__body">
        {history.length === 0 && <p className="empty">Escribí como si fueras un paciente: «¿Cuánto sale una sesión?»</p>}
        {history.map((m, i) => (
          <div key={i} className={`msg ${m.role === 'user' ? 'msg--paciente' : 'msg--ia'}`}><p>{m.content}</p></div>
        ))}
        {busy && <div className="msg msg--ia msg--typing"><span /><span /><span /></div>}
        <div ref={endRef} />
      </div>
      <form className="composer composer--inline" onSubmit={send}>
        <div className="composer__row">
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Escribí un mensaje de prueba" aria-label="Mensaje de prueba" />
          <button className="btn btn--primary" disabled={busy} aria-label="Enviar"><Icon name="send" size={16} /></button>
        </div>
      </form>
    </section>
  );
}

export default function Assistant() {
  const [s, setS] = useState<Settings | null>(null);
  const [saved, setSaved] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const hasApiKey = useStore((x) => x.hasApiKey);
  const cloudStatus = useStore((x) => x.waCloud.status);

  useEffect(() => { api('/settings').then((d) => { setS(d.settings); setSaved(JSON.stringify(d.settings)); }); }, []);
  if (!s) return <div className="page"><p className="empty">Cargando…</p></div>;
  const dirty = JSON.stringify(s) !== saved;

  const set = (patch: Partial<Settings>) => setS({ ...s, ...patch });
  const setAsis = (patch: Partial<Settings['asistente']>) => set({ asistente: { ...s.asistente, ...patch } });
  const setAgenda = (patch: Partial<Settings['agenda']>) => set({ agenda: { ...s.agenda, ...patch } });
  function updateRow<K extends 'horario' | 'servicios' | 'faq' | 'equipo'>(key: K, i: number, patch: Partial<Settings[K][number]>) {
    const list = [...(s![key] as any[])];
    list[i] = { ...list[i], ...patch };
    set({ [key]: list } as any);
  }
  const removeRow = (key: 'horario' | 'servicios' | 'faq' | 'equipo', i: number) => set({ [key]: (s[key] as any[]).filter((_, j) => j !== i) } as any);
  const addRow = (key: 'horario' | 'servicios' | 'faq' | 'equipo', row: object) => set({ [key]: [...(s[key] as any[]), row] } as any);

  async function save() {
    setSaving(true);
    try {
      const d = await api('/settings', { method: 'PUT', body: { settings: s } });
      setSaved(JSON.stringify(d.settings));
      pushToast({ kind: 'info', title: 'Asistente actualizado', body: 'Ya contesta con la nueva configuración, en la web y en WhatsApp.' });
    } catch (e: any) {
      pushToast({ kind: 'info', title: 'No se pudo guardar', body: e.message });
    } finally { setSaving(false); }
  }

  return (
    <div className="page page--assistant">
      <header className="page__head">
        <div>
          <h1>Asistente</h1>
          <p className="muted">Lo que sabe y cómo habla {s.asistente.nombre}. Contesta igual en la web y en WhatsApp, y nunca da diagnósticos.</p>
        </div>
        <div className="page__actions">
          {dirty && <span className="muted small">Cambios sin guardar</span>}
          <button className="btn btn--primary" onClick={save} disabled={!dirty || saving}>{saving ? 'Guardando…' : 'Guardar cambios'}</button>
        </div>
      </header>

      <div className="assistant-grid">
        <div className="assistant-main">
          <section className="card">
            <div className="card__head"><h2>Identidad</h2></div>
            <div className="form-grid">
              <label className="field"><span>Nombre de la asistente</span>
                <input value={s.asistente.nombre} onChange={(e) => setAsis({ nombre: e.target.value })} /></label>
              <label className="field"><span>Nombre del centro</span>
                <input value={s.clinica} onChange={(e) => set({ clinica: e.target.value })} /></label>
              <label className="field field--wide"><span>Cómo habla</span>
                <textarea rows={3} value={s.asistente.tono} onChange={(e) => setAsis({ tono: e.target.value })} /></label>
              <label className="field field--wide"><span>Dirección (sin número)</span>
                <input value={s.direccion} onChange={(e) => set({ direccion: e.target.value })} /></label>
              <label className="field field--wide"><span>Modelo de IA (OpenRouter)</span>
                <select className="select" value={s.asistente.modelo} onChange={(e) => setAsis({ modelo: e.target.value })}>
                  {MODELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  {!MODELS.some(([v]) => v === s.asistente.modelo) && <option value={s.asistente.modelo}>{s.asistente.modelo}</option>}
                </select>
                {!hasApiKey && <small className="hint">Sin OPENROUTER_API_KEY en .env la asistente usa respuestas de ejemplo.</small>}
              </label>
            </div>
          </section>

          <section className="card">
            <div className="card__head"><h2>Servicios y precios</h2>
              <button className="link" onClick={() => addRow('servicios', { nombre: '', duracion: '45 min', precio: 0, descripcion: '' })}><Icon name="plus" size={13} /> Agregar servicio</button></div>
            <div className="rows">
              {s.servicios.map((x, i) => (
                <div key={i} className="row row--service">
                  <input aria-label="Servicio" value={x.nombre} onChange={(e) => updateRow('servicios', i, { nombre: e.target.value })} placeholder="Servicio" />
                  <input aria-label="Duración" value={x.duracion} onChange={(e) => updateRow('servicios', i, { duracion: e.target.value })} placeholder="Duración" />
                  <label className="money"><input aria-label="Precio en pesos" type="number" min={0} value={x.precio} onChange={(e) => updateRow('servicios', i, { precio: Number(e.target.value) })} /><span>$</span></label>
                  <input aria-label="Descripción" className="row__wide" value={x.descripcion} onChange={(e) => updateRow('servicios', i, { descripcion: e.target.value })} placeholder="Qué incluye" />
                  <button className="icon-btn" aria-label={`Quitar ${x.nombre}`} onClick={() => removeRow('servicios', i)}><Icon name="x" size={14} /></button>
                </div>
              ))}
            </div>
          </section>

          <section className="card">
            <div className="card__head"><h2>Horario</h2>
              <button className="link" onClick={() => addRow('horario', { dias: '', horas: '' })}><Icon name="plus" size={13} /> Agregar franja</button></div>
            <div className="rows">
              {s.horario.map((h, i) => (
                <div key={i} className="row row--two">
                  <input aria-label="Días" value={h.dias} onChange={(e) => updateRow('horario', i, { dias: e.target.value })} placeholder="Días" />
                  <input aria-label="Horas" value={h.horas} onChange={(e) => updateRow('horario', i, { horas: e.target.value })} placeholder="Horas" />
                  <button className="icon-btn" aria-label="Quitar franja" onClick={() => removeRow('horario', i)}><Icon name="x" size={14} /></button>
                </div>
              ))}
            </div>
          </section>

          <section className="card" id="agenda">
            <div className="card__head"><h2>Agenda</h2><span className="muted small">Con esto {s.asistente.nombre} busca horarios y agenda</span></div>
            <div className="agenda-hours">
              {WEEK.map(([wd, label]) => {
                const day = s.agenda.apertura[wd];
                const setDay = (v: [string, string] | null) => {
                  const apertura = [...s.agenda.apertura];
                  apertura[wd] = v;
                  setAgenda({ apertura });
                };
                return (
                  <div key={wd} className={`agenda-hours__row${day ? '' : ' is-closed'}`}>
                    <label className="check check--inline"><input type="checkbox" checked={Boolean(day)} onChange={(e) => setDay(e.target.checked ? ['09:00', '14:00'] : null)} /> <span>{label}</span></label>
                    {day ? (
                      <span className="agenda-hours__times">
                        <input type="time" step={900} aria-label={`${label}: abre`} value={day[0]} onChange={(e) => setDay([e.target.value, day[1]])} />
                        <span className="muted">a</span>
                        <input type="time" step={900} aria-label={`${label}: cierra`} value={day[1]} onChange={(e) => setDay([day[0], e.target.value])} />
                      </span>
                    ) : <span className="muted small">Cerrado</span>}
                  </div>
                );
              })}
            </div>
            <div className="form-grid">
              <label className="field"><span>Cambio de franja (mañanas / tardes)</span>
                <input type="time" step={900} value={s.agenda.cambio_turno} onChange={(e) => setAgenda({ cambio_turno: e.target.value })} /></label>
              <label className="field"><span>Antelación mínima para reservar</span>
                <span className="suffix"><input type="number" min={0} max={72} value={s.agenda.antelacion_horas} onChange={(e) => setAgenda({ antelacion_horas: Number(e.target.value) })} /><span>horas</span></span></label>
              <label className="field field--wide"><span>Los turnos que agenda {s.asistente.nombre}</span>
                <select className="select" value={s.agenda.citas_ia} onChange={(e) => setAgenda({ citas_ia: e.target.value as 'confirmada' | 'pendiente' })}>
                  <option value="confirmada">Quedan confirmados al momento</option>
                  <option value="pendiente">Quedan reservados y la recepción los confirma</option>
                </select></label>
            </div>
            <label className="check">
              <input type="checkbox" checked={s.agenda.recordatorio} onChange={(e) => setAgenda({ recordatorio: e.target.checked })} />
              <span>Recordar el turno el día antes por WhatsApp (solo a números permitidos) o por el chat de la web</span>
            </label>
            <p className="fineprint">La franja de cada kinesiólogo (mañanas, tardes o todo el día) está en «Equipo». La duración de cada turno sale de la duración del servicio.</p>
          </section>

          <section className="card">
            <div className="card__head"><h2>Obras sociales y prepagas</h2><span className="muted small">De ejemplo en esta demo</span></div>
            <label className="field"><span>Obras sociales y prepagas con las que trabajan (separadas por comas)</span>
              <input value={s.mutuas.join(', ')} onChange={(e) => set({ mutuas: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} /></label>
            <label className="field"><span>Condiciones</span>
              <textarea rows={2} value={s.mutuas_nota} onChange={(e) => set({ mutuas_nota: e.target.value })} /></label>
          </section>

          <section className="card">
            <div className="card__head"><h2>Preguntas frecuentes</h2>
              <button className="link" onClick={() => addRow('faq', { p: '', r: '' })}><Icon name="plus" size={13} /> Agregar pregunta</button></div>
            <div className="rows">
              {s.faq.map((f, i) => (
                <div key={i} className="row row--faq">
                  <input aria-label="Pregunta" value={f.p} onChange={(e) => updateRow('faq', i, { p: e.target.value })} placeholder="Pregunta" />
                  <textarea aria-label="Respuesta" rows={2} value={f.r} onChange={(e) => updateRow('faq', i, { r: e.target.value })} placeholder="Respuesta" />
                  <button className="icon-btn" aria-label="Quitar pregunta" onClick={() => removeRow('faq', i)}><Icon name="x" size={14} /></button>
                </div>
              ))}
            </div>
          </section>

          <section className="card">
            <div className="card__head"><h2>Equipo</h2>
              <button className="link" onClick={() => addRow('equipo', { nombre: '', rol: '', foco: '', turno: 'completo' })}><Icon name="plus" size={13} /> Agregar persona</button></div>
            <div className="rows">
              {s.equipo.map((p, i) => (
                <div key={i} className="row row--team">
                  <input aria-label="Nombre" value={p.nombre} onChange={(e) => updateRow('equipo', i, { nombre: e.target.value })} placeholder="Nombre" />
                  <input aria-label="Puesto" value={p.rol} onChange={(e) => updateRow('equipo', i, { rol: e.target.value })} placeholder="Puesto" />
                  <input aria-label="Especialidad" value={p.foco} onChange={(e) => updateRow('equipo', i, { foco: e.target.value })} placeholder="Especialidad" />
                  <select className="select" aria-label="Franja horaria en la agenda" value={p.turno ?? 'completo'} onChange={(e) => updateRow('equipo', i, { turno: e.target.value as 'completo' | 'mananas' | 'tardes' })}>
                    <option value="completo">Todo el día</option>
                    <option value="mananas">Mañanas</option>
                    <option value="tardes">Tardes</option>
                  </select>
                  <button className="icon-btn" aria-label="Quitar persona" onClick={() => removeRow('equipo', i)}><Icon name="x" size={14} /></button>
                </div>
              ))}
            </div>
          </section>

          <section className="card card--rules">
            <div className="card__head"><h2>Reglas fijas</h2></div>
            <ul className="rules">
              <li>Nunca da diagnósticos ni recomienda medicamentos o ejercicios.</li>
              <li>Ante señales de alarma manda al 107 (SAME) o al 911, o a la guardia, y marca el caso como urgente.</li>
              <li>Pregunta qué le pasa, desde cuándo y si es urgente.</li>
              <li>Busca horarios libres en la agenda y agenda el turno; si ya tiene uno, lo cambia o lo cancela.</li>
              <li>Nunca ofrece un día u hora que no esté libre en la agenda.</li>
              <li>Contesta en el idioma en el que le escriben (en español, con voseo).</li>
            </ul>
          </section>
        </div>

        <div className="assistant-side">
          {cloudStatus !== 'desactivado' && <WhatsAppCloudCard />}
          <WhatsAppCard />
          <Preview settings={s} />
        </div>
      </div>
    </div>
  );
}
