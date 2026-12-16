-- `auditoria` (310 MB) y `log_ejecucion` (50 MB) resultaron ser, de lejos,
-- las tablas más pesadas de toda la base (juntas, más del 75% de los 455 MB
-- usados en el plan Free) — y como no están ligadas a ningún período,
-- "Purgar período" nunca las tocaba. `auditoria` guarda una copia completa
-- (antes/después en jsonb) de cada INSERT/UPDATE/DELETE en odt, prefactura,
-- documento_pdf, envio_correo, vehiculo, transportista, etc. — con 17 000+
-- ODT por período más sus actualizaciones posteriores, crece muchísimo.
-- `log_ejecucion` guarda una fila por ODT por etapa (importación/
-- validación/PDF/correo), así que puede llegar a varias filas por ODT.
--
-- Política acordada: 30 días de retención (los períodos de carga son
-- mensuales, del 13 al 12 del siguiente mes), suficiente para cualquier
-- revisión del período en curso sin acumular para siempre.
--
-- Cada sentencia está en UNA sola línea a propósito (ver migraciones
-- anteriores): el editor/proceso que corre esto ejecuta línea por línea.
create or replace function public.limpiar_auditoria_antigua() returns table (auditoria_borrada integer, log_ejecucion_borrado integer) language plpgsql security invoker set search_path = public as $$ declare v_auditoria integer := 0; v_log integer := 0; begin delete from public.auditoria where fecha < now() - interval '30 days'; get diagnostics v_auditoria = row_count; delete from public.log_ejecucion where fecha < now() - interval '30 days'; get diagnostics v_log = row_count; return query select v_auditoria, v_log; end; $$;
comment on function public.limpiar_auditoria_antigua() is 'Mantenimiento preventivo (pg_cron diario, job limpiar-auditoria-antigua): borra auditoria y log_ejecucion de más de 30 días — las dos tablas más pesadas de la base, sin relación con ningún período, así que "Purgar período" no las cubre. No toca ningún dato operativo (odt, prefactura, etc.).';
do $$ begin if exists (select 1 from pg_extension where extname = 'pg_cron') then if exists (select 1 from cron.job where jobname = 'limpiar-auditoria-antigua') then perform cron.unschedule('limpiar-auditoria-antigua'); end if; perform cron.schedule('limpiar-auditoria-antigua', '0 7 * * *', $cron$ select public.limpiar_auditoria_antigua(); $cron$); else raise notice 'pg_cron no está habilitado: el job limpiar-auditoria-antigua no se programó. Correlo a mano cuando quieras con: select public.limpiar_auditoria_antigua();'; end if; end $$;
