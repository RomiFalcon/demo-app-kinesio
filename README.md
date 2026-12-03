# Kinesia Palermo · centro de kinesiología atendido por IA (demo Argentina)

Demo de un centro de kinesiología **ficticio** en Palermo (CABA) que atiende a sus pacientes con IA, de día y de noche. El nombre, la dirección, el equipo, las opiniones, los precios y las obras sociales y prepagas son **de ejemplo**.

- **Web del centro** (`/`): servicios, precios en pesos, equipo, horario, obras sociales y prepagas y opiniones, con un chat donde la asistente contesta al toque.
- **Asistente** («Vera»): habla en español rioplatense con voseo. Resuelve precios, horarios, tratamientos y coberturas; pregunta qué le pasa a la persona, desde cuándo y si es urgente; si quiere turno (o «cita»), **busca horarios libres y lo agenda ella misma**. También cambia o cancela el turno. Nunca da diagnósticos y ante señales de alarma manda al **107 (SAME) o al 911**. Contesta igual por la web y por WhatsApp.
- **Panel del centro** (`/panel`): Inicio, Conversaciones (con «Tomar el control»), **Agenda**, Contactos, Tablero (Nuevo · Interesado · Quiere turno · Paciente) y Asistente (configuración, horario de la agenda y WhatsApp por QR). Todo en vivo. Los teléfonos se muestran ocultos (solo los 3 últimos números).
- **Pagos**: se informa transferencia, Mercado Pago, tarjeta o efectivo. No hay cobros integrados.
- **Legales**: `/privacidad` y `/condiciones` están adaptadas a la Ley 25.326 y marcadas como **BORRADOR para revisar con un abogado**.

## Levantarla en tu computadora (Windows), paso a paso

Necesitás **Node 22.13 o superior** (`node --version`). Si no lo tenés: [nodejs.org](https://nodejs.org) → versión LTS.

1. Abrí PowerShell en esta carpeta e instalá las dependencias:
   ```powershell
   npm install
   ```
2. Creá tu `.env` a partir del ejemplo:
   ```powershell
   Copy-Item .env.example .env
   ```
3. Prepará Supabase (abajo) y completá `DATABASE_URL` en `.env`.
4. (Opcional) Pegá tu clave de OpenRouter en `OPENROUTER_API_KEY` (abajo). Sin clave funciona igual, con respuestas de ejemplo.
5. Poné cualquier texto largo y aleatorio en `SESSION_SECRET` y cambiá `DEMO_PASSWORD`.
6. Arrancá:
   ```powershell
   npm start
   ```
   - Web: http://localhost:3000
   - Panel: http://localhost:3000/panel — usuario `DEMO_USER` y contraseña `DEMO_PASSWORD` de tu `.env`.

La primera vez que arranca con la base vacía, carga sola los datos de ejemplo.

Para desarrollar el panel con recarga en caliente: `npm run dev` (abre http://localhost:5173/panel).

## Prueba en local, sin Supabase (opcional)

Con **Docker Desktop** encendido podés probar todo con un Postgres en tu computadora:

```powershell
npm run db:local
```

Crea el contenedor `kinesia-db-local` (Postgres 16, solo accesible desde tu PC), le aplica las mismas migraciones y pone su `DATABASE_URL` en `.env`. Después `npm start` y, en otra terminal, `npm run prueba:turnos`: un paciente escribe por el chat y se comprueba en la base que el turno se agenda, se cambia y se cancela (también pidiendo «cita»). `npm run db:local -- -Reset` borra esa base de prueba y la crea de cero. Para pasar a Supabase, reemplazá `DATABASE_URL` en `.env`.

## Prepará tu base de datos en Supabase

1. Creá una cuenta y un **proyecto nuevo** en [supabase.com](https://supabase.com) (el plan gratuito alcanza). Región: si vas a publicar la app en Render, **East US (North Virginia)**, al lado del servidor de Render (cada mensaje hace varias consultas a la base, así que conviene que estén cerca). Si solo la vas a usar en tu computadora, South America (São Paulo).
2. En el proyecto, abrí **SQL Editor**, pegá todo el contenido de `supabase/migrations/20261118190000_esquema_clinica.sql` y tocá **Run**. Crea las tablas, la seguridad, el usuario `clinica_app` y deja la zona horaria en `America/Argentina/Buenos_Aires`.
3. En una consulta nueva del SQL Editor, pegá y corré `supabase/migrations/20261120190000_whatsapp_oficial.sql` (agrega un canal y una tabla que la app necesita aunque el WhatsApp oficial esté apagado).
4. En el mismo SQL Editor, ponele una contraseña al usuario de la app (inventá una larga, solo letras y números):
   ```sql
   alter role clinica_app with login password 'poné-acá-una-contraseña-larga';
   ```
5. Tocá **Connect** (arriba en el proyecto) → **Session pooler** y copiá el servidor (algo como `aws-0-sa-east-1.pooler.supabase.com`) y el id del proyecto (lo que va después de `postgres.`).
6. En tu `.env`:
   ```
   DATABASE_URL=postgresql://clinica_app.<id-del-proyecto>:<la-contraseña-del-paso-4>@<servidor-del-pooler>:5432/postgres
   ```

## Clave de OpenRouter

1. Creá una cuenta en [openrouter.ai](https://openrouter.ai) y cargá un saldo chico.
2. En [openrouter.ai/keys](https://openrouter.ai/keys) creá una clave y **ponele un límite de gasto**.
3. Pegala en `OPENROUTER_API_KEY` de tu `.env` y reiniciá la app. El modelo por defecto es `anthropic/claude-haiku-5.5` y se cambia desde **Asistente**.

## WhatsApp por QR y números permitidos

En esta demo se usa **solo la conexión por QR** (Baileys, como WhatsApp Web). La API oficial de Meta está apagada (`WA_CLOUD_ENABLED` vacío): su webhook responde 404 y su tarjeta no aparece en el panel.

**Antes de escanear el QR**, completá `WA_ALLOWED_NUMBERS` en `.env` con los números de prueba, separados por coma:

```
WA_ALLOWED_NUMBERS=+54 9 11 1234-5678, +54 9 11 8765-4321
```

- Solo se procesan, guardan y responden mensajes de esos números. Todo lo demás se descarta **antes** de guardarlo o mandarlo a la IA.
- Si la lista está vacía, o no se puede identificar el número del remitente, no se responde a nadie.
- Nada sale por WhatsApp hacia un número que no esté en la lista: ni respuestas de la IA, ni mensajes del panel, ni avisos, ni recordatorios. Las simulaciones nunca salen por WhatsApp.
- Los mensajes que te mandás a vos mismo se ignoran siempre: para probar, escribí desde **otro celular** cuyo número esté en la lista.
- Al cambiar la lista, reiniciá la app.

Para comprobar el filtro sin conectar nada:

```powershell
npm test
```

Después, en **Asistente → WhatsApp por QR**, tocá «Mostrar código QR» y escanealo desde WhatsApp → ⋮ (Android) o Configuración (iPhone) → Dispositivos vinculados. La sesión se guarda en `data/wa-auth` y se reconecta sola. No es la API oficial: volumen normal y nada de envíos masivos.

## Órdenes médicas

El paciente puede mandar la **orden médica** como foto (JPG, PNG o WebP) o PDF de hasta 8 MB, por WhatsApp o con el clip del chat de la web. En el panel aparece en **Inicio → Órdenes**, en la conversación y en la ficha del turno: **Autorizar** confirma el turno y le avisa al paciente por su canal; **Rechazar** le pide un motivo y también le avisa.

- La foto de un número que no está en `WA_ALLOWED_NUMBERS` ni se descarga.
- La IA nunca ve el archivo: solo sabe que llegó una orden.
- El archivo se ve solo con sesión del panel (`/api/orders/:id/file`).
- La tabla está en `supabase/migrations/20261203120000_ordenes_medicas.sql`: en Supabase hay que correrla en el SQL Editor (no borra nada). En la base local de Docker, `npm run db:local` aplica solo las migraciones nuevas.
- Prueba de punta a punta: `npm run prueba:ordenes` (con la app encendida).

## Mostrarla

1. Abrí la web y el panel en dos ventanas, una al lado de la otra.
2. En el chat de la web: «Me duele la espalda hace dos semanas», después «quiero un turno, soy …» y un día («el jueves a la tarde»). En el panel vas a ver llegar la conversación, crearse el contacto con etiquetas, moverse la tarjeta y **aparecer el turno en la Agenda**. Probá después «pasámelo al viernes» o «cancelalo».
3. En **Inicio**, tocá **Simular pacientes**: entran 4 conversaciones (web y WhatsApp simulado, una en inglés y un caso urgente) y los turnos se agendan solos.
4. En **Conversaciones**, tocá **Tomar el control** y contestá: el mensaje llega al chat como «Paula, de recepción» y la IA se calla hasta que toques **Devolver a la IA**.
5. En **Agenda**, tocá un horario libre para agendar a alguien que llama por teléfono, o arrastrá un turno a otra hora.
6. En **Asistente**, cambiá un precio y probalo en «Probalo» antes de guardar.

`npm run seed` vuelve a dejar los datos de ejemplo como al principio. **Ojo: borra todo lo que haya en la base de datos de Supabase.**

## Publicarla en internet (Render)

El repositorio trae `render.yaml`, que configura todo:

1. Subí el código a un repositorio **privado** de GitHub (`.env` y `data/` no se suben).
2. En [render.com](https://render.com) → **New → Blueprint**, conectá GitHub y elegí el repositorio.
3. Render te pide los valores que no van en git: `DATABASE_URL` (la de Supabase), `OPENROUTER_API_KEY`, `WA_ALLOWED_NUMBERS` y `DEMO_PASSWORD` (la contraseña del panel publicado). `SESSION_SECRET` lo genera Render solo.
4. Creá el servicio. Usa el plan **gratuito**: se duerme a los 15 minutos sin visitas (la primera visita tarda alrededor de un minuto) y no tiene disco, así que **la sesión de WhatsApp se pierde cada vez que se duerme, se reinicia o publicás una versión nueva** (hay que volver a escanear el QR) y, mientras duerme, no recibe WhatsApp ni manda recordatorios. El chat de la web y el panel andan bien. Para un WhatsApp estable: plan Starter (unos USD 7 por mes) con un disco en `/var/data` y la variable `DATA_DIR=/var/data`.
5. Cuando diga *Live*, entrá a `https://<tu-servicio>.onrender.com/panel` y vinculá WhatsApp desde Asistente. **Antes, desvinculá el de tu computadora** (o apagá la app local): si el mismo WhatsApp queda vinculado a los dos, cada mensaje recibe dos respuestas.

Para cambiar los números permitidos: Render → tu servicio → **Environment** → `WA_ALLOWED_NUMBERS` → guardar (Render reinicia solo).

## Límites de uso

Hay topes por persona, por IP y para todo el centro (respuestas con IA por hora y por día), y un bloqueo temporal después de varias contraseñas incorrectas. Están en `server/limits.js`.

## Cómo está hecha

| Carpeta | Qué hay |
|---|---|
| `server/` | Express + Socket.IO + Supabase (Postgres, con `pg`). `assistant.js` es el cerebro común de web y WhatsApp (prompt y herramientas). `agenda.js` calcula horarios libres, reserva sin solapes, avisa al paciente y manda recordatorios. `fallback.js` contesta (y agenda) sin clave. `demo.js` simula pacientes. `seed.js` crea los datos de ejemplo. `clinic.json` es la ficha del centro. `channels/wa-allowlist.js` es el filtro de números de WhatsApp. |
| `web/` | La web pública (HTML estático) y `widget.js`, el chat. |
| `panel/` | El panel en React + Vite; `npm run build` lo compila en `server/public/panel`. |
| `test/` | Pruebas del filtro de WhatsApp (`npm test`). |
| `data/` | La sesión de WhatsApp (fuera de git). |
| `supabase/` | El esquema de la base de datos. |

Los nombres internos (tablas, funciones y herramientas como `agendar_cita`) se mantienen; lo que ve el usuario dice «turno».
