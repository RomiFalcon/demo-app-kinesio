# Base de datos de PRUEBA en tu computadora (Postgres en Docker), para probar la app sin Supabase.
#
#   npm run db:local          crea (o vuelve a encender) la base local y pone DATABASE_URL en .env
#   npm run db:local -- -Reset   BORRA la base local de prueba y la crea de cero
#
# Solo toca el contenedor "kinesia-db-local" y su volumen. No toca Supabase.
# Cuando pases a Supabase, reemplaza DATABASE_URL en .env por la de Supabase.
param([switch]$Reset)
# Los errores de docker se revisan con $LASTEXITCODE (en PowerShell 5.1, 'Stop' corta con cualquier aviso de docker).
$ErrorActionPreference = 'Continue'

$root = Split-Path -Parent $PSScriptRoot
$name = 'kinesia-db-local'
$volume = 'kinesia-db-local-data'
$port = 54329
$image = 'postgres:16-alpine'

function Say($t) { Write-Host "  $t" }

docker info *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker no esta encendido. Abri Docker Desktop, espera a que diga "Engine running" y volve a correr esto.' }

if ($Reset) {
  Say "Borrando la base local de prueba ($name)..."
  docker rm -f $name *> $null
  docker volume rm $volume *> $null
}

$exists = docker ps -a --filter "name=^/$name$" --format '{{.Names}}'
if (-not $exists) {
  Say "Creando la base local ($image, puerto $port)..."
  $superPass = -join ((48..57) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
  docker run -d --name $name -e POSTGRES_PASSWORD=$superPass -e TZ=America/Argentina/Buenos_Aires `
    -p "127.0.0.1:${port}:5432" -v "${volume}:/var/lib/postgresql/data" $image | Out-Null
} else {
  docker start $name | Out-Null
}

Say 'Esperando a que la base arranque...'
for ($i = 0; $i -lt 60; $i++) {
  docker exec $name pg_isready -U postgres *> $null
  if ($LASTEXITCODE -eq 0) { break }
  Start-Sleep -Seconds 1
}
if ($LASTEXITCODE -ne 0) { throw 'La base no arranco a tiempo.' }
Start-Sleep -Seconds 2

function Psql([string]$sql) {
  $out = docker exec $name psql -U postgres -d postgres -v ON_ERROR_STOP=1 -tAc $sql
  if ($LASTEXITCODE -ne 0) { throw "Fallo: $sql" }
  return $out
}

$ready = Psql "select to_regclass('public.appointments') is not null"
$envFile = Join-Path $root '.env'
$appPass = $null

if ($ready -ne 't') {
  # Lo que Supabase trae de fabrica y un Postgres comun no: el esquema "extensions" y los roles anon/authenticated.
  Psql "create schema if not exists extensions; do `$`$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end `$`$;" | Out-Null
}

# Migraciones: se anota cuales ya se aplicaron (tabla interna de la base local) y se aplican solo las nuevas.
# Una base local creada antes de esta tabla ya tenia las dos primeras.
Psql "create table if not exists public._migraciones_locales (nombre text primary key, aplicada timestamptz not null default now());" | Out-Null
if ($ready -eq 't') {
  Psql "insert into public._migraciones_locales (nombre) values ('20261118190000_esquema_clinica.sql'), ('20261120190000_whatsapp_oficial.sql') on conflict do nothing;" | Out-Null
}
foreach ($f in Get-ChildItem (Join-Path $root 'supabase\migrations') -Filter *.sql | Sort-Object Name) {
  $done = Psql "select 1 from public._migraciones_locales where nombre = '$($f.Name)'"
  if ($done -eq '1') { continue }
  docker cp $f.FullName "${name}:/tmp/$($f.Name)" | Out-Null
  docker exec $name psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -f "/tmp/$($f.Name)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Fallo la migracion $($f.Name)" }
  Psql "insert into public._migraciones_locales (nombre) values ('$($f.Name)');" | Out-Null
  Say "  aplicada $($f.Name)"
}

if ($ready -ne 't') {
  $appPass = -join ((48..57) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
  Psql "alter role clinica_app with login password '$appPass';" | Out-Null
}

# DATABASE_URL en .env (si .env no existe, se crea desde .env.example).
if (-not (Test-Path $envFile)) { Copy-Item (Join-Path $root '.env.example') $envFile; Say 'Cree .env a partir de .env.example.' }
$lines = [System.IO.File]::ReadAllLines($envFile)
$current = ($lines | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1)
if ($appPass) {
  $url = "DATABASE_URL=postgresql://clinica_app:${appPass}@127.0.0.1:${port}/postgres"
  if ($current -and $current -notmatch '@(127\.0\.0\.1|localhost)' -and $current -ne 'DATABASE_URL=') {
    Say 'Tu .env ya apunta a otra base (Supabase): no la toco. La local queda disponible en:'
    Say "  postgresql://clinica_app:<clave>@127.0.0.1:${port}/postgres  (la clave se cambia con -Reset)"
  } else {
    $new = if ($current) { $lines | ForEach-Object { if ($_ -match '^DATABASE_URL=') { $url } else { $_ } } } else { $lines + $url }
    [System.IO.File]::WriteAllLines($envFile, $new)
    Say 'Listo: DATABASE_URL de .env apunta a la base local de prueba.'
  }
} else {
  Say 'La base local ya estaba creada y encendida.'
}
Say 'Ahora: npm start  ->  http://localhost:3000 (web) y http://localhost:3000/panel'
