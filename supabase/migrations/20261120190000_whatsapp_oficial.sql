-- WhatsApp oficial (API de WhatsApp Cloud de Meta).
--
-- 1. Un canal nuevo para los contactos: 'whatsapp_oficial' (el de QR sigue siendo 'whatsapp').
-- 2. Los mensajes de Meta ya procesados: Meta reintenta si tarda la respuesta, y con esta tabla
--    nunca se contesta dos veces al mismo mensaje (aunque el servidor se reinicie entre medias).
-- Las claves de Meta NO van en una tabla aparte: se guardan cifradas en settings (clave 'whatsapp_cloud').

alter table public.contacts drop constraint contacts_channel_check;
alter table public.contacts add constraint contacts_channel_check
  check (channel in ('web', 'whatsapp', 'whatsapp_oficial', 'telefono'));

create table public.whatsapp_cloud_inbound (
  message_id text primary key,
  received_at timestamptz not null default now()
);
create index whatsapp_cloud_inbound_received_idx on public.whatsapp_cloud_inbound (received_at);

alter table public.whatsapp_cloud_inbound enable row level security;
revoke all on public.whatsapp_cloud_inbound from anon, authenticated;
grant select, insert, delete on public.whatsapp_cloud_inbound to clinica_app;
create policy "servidor de la clinica" on public.whatsapp_cloud_inbound for all to clinica_app using (true) with check (true);
