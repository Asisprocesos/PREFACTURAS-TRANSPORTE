-- La base del plan Free (0,5 GB) llegó al 99 % y la Data API dejó de
-- responder. Dos fuentes de crecimiento que no aportan datos de negocio:
--
-- 1. importacion_fila (staging del importador): confirmar_importacion
--    (versión de una sola vez) borraba el staging al terminar, pero
--    confirmar_importacion_lote (que la reemplazó) nunca lo hace, así que
--    cada importación confirmada dejaba todas sus filas (datos crudos +
--    normalizados en jsonb) para siempre. En vez de reescribir la función
--    de confirmación, un trigger borra el staging cuando la importación
--    pasa a CONFIRMADA — lo mismo que hacía la versión anterior. Ya no se
--    necesita: las ODT ya existen y revertir/eliminar no usan el staging.
--
-- 2. cron.job_run_details: pg_cron guarda una fila por cada ejecución del
--    job procesar-envio-correo (cada minuto, ~1 440 filas/día) y nunca
--    las purga. Se programa un job diario que borra el historial de más
--    de 7 días.
--
-- Cada sentencia está en UNA sola línea a propósito (ver migraciones
-- anteriores): el editor/proceso que corre esto ejecuta línea por línea.

create or replace function public.limpiar_staging_importacion_confirmada() returns trigger language plpgsql security definer set search_path = public as $$ begin delete from public.importacion_fila where importacion_id = new.id; return new; end; $$;
comment on function public.limpiar_staging_importacion_confirmada() is 'Trigger: al pasar una importación a CONFIRMADA borra su staging (importacion_fila), que ya no se necesita una vez creadas/actualizadas las ODT. Restituye la limpieza que hacía confirmar_importacion y que confirmar_importacion_lote no hace. SECURITY DEFINER para no depender de una política RLS de DELETE sobre importacion_fila; solo toca las filas de la importación que disparó el trigger.';
drop trigger if exists importacion_confirmada_limpiar_staging on public.importacion;
create trigger importacion_confirmada_limpiar_staging after update of estado on public.importacion for each row when (new.estado = 'CONFIRMADA' and old.estado is distinct from 'CONFIRMADA') execute function public.limpiar_staging_importacion_confirmada();

do $$ begin if exists (select 1 from pg_extension where extname = 'pg_cron') then if exists (select 1 from cron.job where jobname = 'limpiar-historial-cron') then perform cron.unschedule('limpiar-historial-cron'); end if; perform cron.schedule('limpiar-historial-cron', '30 3 * * *', $cron$ delete from cron.job_run_details where end_time < now() - interval '7 days' $cron$); else raise notice 'pg_cron no está habilitado: no se programó limpiar-historial-cron.'; end if; end $$;
