// Revisa una conexión de Supabase SIN mostrar la contraseña.
// Uso: agregá en .env una línea PRUEBA_DATABASE_URL=<la misma que pegaste en Render> y corré
//   npm run probar:conexion
// Después podés borrar esa línea de .env.
import 'dotenv/config';
import pg from 'pg';
import { readFileSync } from 'node:fs';

const raw = process.env.PRUEBA_DATABASE_URL ?? '';
const out = (ok, t) => console.log(`  ${ok ? 'OK ' : 'MAL'} ${t}`);
if (!raw.trim()) {
  console.log('Falta PRUEBA_DATABASE_URL en .env.');
  process.exit(1);
}

let u;
try {
  u = new URL(raw.trim());
} catch {
  console.log('  MAL La dirección no tiene un formato válido (¿quedaron espacios, comillas o saltos de línea?).');
  process.exit(1);
}
const pass = decodeURIComponent(u.password);
const [role, ref] = decodeURIComponent(u.username).split('.');

console.log('Revisando la dirección (la contraseña no se muestra):');
out(raw === raw.trim(), 'Sin espacios al principio ni al final');
out(!/^["']|["']$/.test(raw.trim()), 'Sin comillas alrededor');
out(u.protocol === 'postgresql:' || u.protocol === 'postgres:', `Empieza con postgresql:// (${u.protocol}//)`);
out(role === 'clinica_app', `Usuario: «${role}» (tiene que ser clinica_app, no postgres)`);
out(Boolean(ref) && /^[a-z0-9]{20}$/.test(ref), `Id del proyecto después del punto: ${ref ? `${ref.slice(0, 4)}…${ref.slice(-4)} (${ref.length} letras)` : 'falta'}`);
out(/pooler\.supabase\.com$/.test(u.hostname), `Servidor: ${u.hostname} (tiene que ser el *pooler*)`);
out(u.port === '5432', `Puerto: ${u.port || '(sin puerto)'} (tiene que ser 5432, Session pooler)`);
out(u.pathname === '/postgres', `Base: ${u.pathname}`);
out(pass.length >= 12, `Largo de la contraseña: ${pass.length} caracteres`);
out(!/[[\]]/.test(pass) && pass !== 'YOUR-PASSWORD', 'La contraseña no tiene corchetes ni dice YOUR-PASSWORD');
out(/^[A-Za-z0-9]+$/.test(pass), 'La contraseña es solo letras y números');

console.log('\nProbando la conexión...');
const client = new pg.Client({
  connectionString: raw.trim(),
  ssl: { ca: readFileSync(new URL('../certs/supabase-ca-2021.crt', import.meta.url), 'utf8') },
  connectionTimeoutMillis: 15000,
});
try {
  await client.connect();
  const r = await client.query("select current_user, current_setting('TimeZone') tz, to_regclass('public.appointments') is not null tablas");
  out(true, `Conectó como ${r.rows[0].current_user}`);
  out(r.rows[0].tz === 'America/Argentina/Buenos_Aires', `Zona horaria: ${r.rows[0].tz}`);
  out(r.rows[0].tablas, 'Están las tablas del centro (migraciones aplicadas)');
} catch (err) {
  out(false, `${err.code ?? ''} ${err.message}`);
  if (err.code === '28P01') console.log('\n  La contraseña no coincide con la de clinica_app EN ESE PROYECTO (el del id de arriba).');
  if (err.code === 'XX000' && /tenant|not found/i.test(err.message)) console.log('\n  El id del proyecto después de «clinica_app.» no corresponde a ese servidor.');
} finally {
  await client.end().catch(() => {});
}
