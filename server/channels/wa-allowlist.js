// Lista de números de WhatsApp permitidos (WA_ALLOWED_NUMBERS en .env).
//
// Reglas:
// - Solo se procesan, guardan y responden mensajes de estos números.
// - Nada sale por WhatsApp hacia un número que no esté en la lista.
// - Lista vacía, o remitente sin número identificable → no se atiende a nadie.
//
// Formato en .env: números separados por coma, con o sin +, espacios o guiones.
//   WA_ALLOWED_NUMBERS=+54 9 11 1234-5678, +54 11 15 8765-4321
// Los números argentinos se comparan sin el 9 de celulares, sin el 0 del código de área y
// sin el 15, así que «+54 9 11 1234 5678», «54 11 15 1234 5678» y «5491112345678» son el mismo.
// Los números nunca se escriben enteros en los registros.

const digits = (v) => String(v ?? '').replace(/\D/g, '');

// Forma canónica para comparar. null = no parece un número.
export function canonical(value) {
  let d = digits(value);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length < 8 || d.length > 15) return null;
  if (!d.startsWith('54')) return d; // otros países: tal cual, con su prefijo
  let rest = d.slice(2);
  if (rest.length === 11 && rest.startsWith('9')) rest = rest.slice(1); // 9 de celulares
  if (rest.startsWith('0')) rest = rest.slice(1); // 0 del código de área
  if (rest.length === 11 && rest.startsWith('9')) rest = rest.slice(1);
  if (rest.length === 12) {
    // «15» después del código de área (2, 3 o 4 cifras)
    for (const i of [2, 3, 4]) {
      if (rest.slice(i, i + 2) === '15') {
        rest = rest.slice(0, i) + rest.slice(i + 2);
        break;
      }
    }
  }
  if (rest.length !== 10) return null;
  return `54${rest}`;
}

let cachedRaw = null;
let cachedSet = new Set();

export function allowedSet() {
  const raw = process.env.WA_ALLOWED_NUMBERS ?? '';
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedSet = new Set(
      raw
        .split(/[,;\n]/)
        .map((x) => canonical(x))
        .filter(Boolean),
    );
  }
  return cachedSet;
}

export const allowedCount = () => allowedSet().size;

// ¿Se puede hablar con este número? Sin número o con la lista vacía: no.
export function isAllowed(phone) {
  const set = allowedSet();
  if (!set.size) return false;
  const c = canonical(phone);
  return Boolean(c && set.has(c));
}
