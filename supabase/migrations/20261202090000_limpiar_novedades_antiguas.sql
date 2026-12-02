-- Complemento a 20261127090000_limpiar_staging_y_historial_cron.sql (el
-- incidente real del plan Free al 99 %): ese fix ya cubre importacion_fila
-- (trigger al pasar a CONFIRMADA) y cron.job_run_details (purga diaria).
-- No cubre `novedad` resuelta/ignorada hace mucho tiempo: una vez resuelta
-- no bloquea ni avisa nada en pantalla, solo queda como historial y crece
-- sin límite. Es un aporte menor comparado con importacion_fila (texto
-- plano, no jsonb del archivo completo), pero sigue sumando con el tiempo.
-- Cada sentencia está en UNA sola línea a propósito (ver migraciones
-- anteriores): el editor/proceso que corre esto ejecuta línea por línea.
create or replace function public.limpiar_novedades_antiguas() returns integer language plpgsql security invoker set search_path = public as $$ declare v_borradas integer := 0; begin delete from public.novedad where estado in ('RESUELTA', 'IGNORADA') and updated_at < now() - interval '180 days'; get diagnostics v_borradas = row_count; return v_borradas; end; $$;
comment on function public.limpiar_novedades_antiguas() is 'Mantenimiento preventivo (pg_cron diario, job limpiar-novedades-antiguas): borra novedades RESUELTA/IGNORADA hace más de 180 días. Complementa 20261127090000_limpiar_staging_y_historial_cron.sql (importacion_fila + cron.job_run_details), que cubre el grueso del incidente de espacio de noviembre 2026.';
do $$ begin if exists (select 1 from pg_extension where extname = 'pg_cron') then if exists (select 1 from cron.job where jobname = 'limpiar-novedades-antiguas') then perform cron.unschedule('limpiar-novedades-antiguas'); end if; perform cron.schedule('limpiar-novedades-antiguas', '0 7 * * *', $cron$ select public.limpiar_novedades_antiguas(); $cron$); else raise notice 'pg_cron no está habilitado: el job limpiar-novedades-antiguas no se programó. Correlo a mano cuando quieras con: select public.limpiar_novedades_antiguas();'; end if; end $$;
