-- Mantenimiento preventivo: evita que la base crezca sin control con datos
-- que ya cumplieron su función y solo quedan como historial.
--
-- `importacion_fila` es el mayor sospechoso de crecimiento descontrolado:
-- guarda el archivo original fila por fila en jsonb (datos_crudos +
-- datos_normalizados) — un solo corte grande ya dejó 14 000+ filas ahí (ver
-- 20261118_mostrar_error_validar). Una vez que la importación llegó a
-- CONFIRMADA (los datos reales ya viven en `odt`) o a REVERTIDA (se
-- deshizo), ese staging no tiene más uso que auditoría puntual — se
-- conserva igual unos meses por si hace falta revisar algo, y después se
-- borra sola.
--
-- `novedad` resuelta/ignorada hace mucho tiempo igual: una vez resuelta no
-- bloquea ni avisa nada en pantalla, solo ocupa espacio.
--
-- Deliberadamente NO toca `documento_pdf`/Storage (versiones viejas de PDF
-- reemplazadas): son documentos de facturación real, con un posible valor
-- de auditoría distinto al de este staging interno — se deja para una
-- decisión aparte, explícita, sobre cuánto tiempo conservarlas.
-- Cada sentencia está en UNA sola línea a propósito (ver migraciones
-- anteriores): el editor/proceso que corre esto ejecuta línea por línea.
create or replace function public.limpiar_datos_antiguos() returns table (filas_staging_borradas integer, novedades_borradas integer) language plpgsql security invoker set search_path = public as $$ declare v_staging integer := 0; v_novedades integer := 0; begin with viejas as (select id from public.importacion where estado in ('CONFIRMADA', 'REVERTIDA') and updated_at < now() - interval '90 days') delete from public.importacion_fila where importacion_id in (select id from viejas); get diagnostics v_staging = row_count; delete from public.novedad where estado in ('RESUELTA', 'IGNORADA') and updated_at < now() - interval '180 days'; get diagnostics v_novedades = row_count; return query select v_staging, v_novedades; end; $$;
comment on function public.limpiar_datos_antiguos() is 'Mantenimiento preventivo (pg_cron diario, job limpiar-datos-antiguos): borra el staging (importacion_fila) de importaciones CONFIRMADA/REVERTIDA hace más de 90 días, y novedades RESUELTA/IGNORADA hace más de 180 días. No toca documento_pdf/Storage ni ningún dato operativo vigente.';
do $$ begin if exists (select 1 from pg_extension where extname = 'pg_cron') then if exists (select 1 from cron.job where jobname = 'limpiar-datos-antiguos') then perform cron.unschedule('limpiar-datos-antiguos'); end if; perform cron.schedule('limpiar-datos-antiguos', '0 7 * * *', $cron$ select public.limpiar_datos_antiguos(); $cron$); else raise notice 'pg_cron no está habilitado: el job limpiar-datos-antiguos no se programó. Correlo a mano cuando quieras con: select public.limpiar_datos_antiguos();'; end if; end $$;
