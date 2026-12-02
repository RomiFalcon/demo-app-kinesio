// Cifrado de las claves delicadas (las de Meta) antes de guardarlas en la base de datos.
// AES-256-GCM con una llave sacada de SESSION_SECRET, que ya está en .env y en Render:
// no hace falta ninguna variable nueva. Si alguien copiara la base de datos sin SESSION_SECRET,
// no podría leer las claves. Ojo: si se cambia SESSION_SECRET, hay que volver a conectar.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

let key = null;
function getKey() {
  if (key) return key;
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error('Falta SESSION_SECRET (un texto largo y aleatorio) en .env o en Render: sin él no se pueden guardar las claves cifradas.');
  }
  key = Buffer.from(hkdfSync('sha256', secret, 'clinica-fisio', 'claves-whatsapp-oficial', 32));
  return key;
}

// Devuelve 'v1:<iv>:<etiqueta>:<cifrado>' en base64url.
export function encrypt(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join(':');
}

export function decrypt(value) {
  const [v, iv, tag, data] = String(value ?? '').split(':');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Clave cifrada con un formato desconocido');
  const decipher = createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

// Para enseñar en el panel: nunca el valor entero.
export const dots = () => '•••••';
export const lastDigits = (v, n = 4) => (v ? `•••• ${String(v).slice(-n)}` : null);
