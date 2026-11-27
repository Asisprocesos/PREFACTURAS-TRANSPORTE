-- Limpieza puntual de espacio (noviembre 2026) — se corre UNA vez, a mano,
-- en el SQL Editor de Supabase. Ver la migración
-- 20261127090000_limpiar_staging_y_historial_cron.sql, que evita que esto
-- vuelva a acumularse.
--
-- No toca datos de negocio (odt, prefactura, novedad, auditoria, etc.).

-- ── PASO 1: ver cuánto se va a borrar (solo lectura) ───────────────────────
select 'importacion_fila de importaciones CONFIRMADAS' as que, count(*) as filas
from public.importacion_fila f
join public.importacion i on i.id = f.importacion_id
where i.estado = 'CONFIRMADA'
union all
select 'historial pg_cron de más de 7 días', count(*)
from cron.job_run_details
where end_time < now() - interval '7 days';

-- ── PASO 2: borrar (ejecutar este bloque completo) ─────────────────────────
delete from public.importacion_fila f
using public.importacion i
where i.id = f.importacion_id
  and i.estado = 'CONFIRMADA';

delete from cron.job_run_details
where end_time < now() - interval '7 days';

-- ── PASO 3: devolver el espacio al disco ───────────────────────────────────
-- VACUUM no puede ir junto con otras sentencias: ejecutar cada línea SOLA
-- (seleccionarla y pulsar Run). Bloquea la tabla unos segundos; correrlo
-- cuando nadie esté importando.
vacuum full public.importacion_fila;
vacuum cron.job_run_details;

-- ── PASO 4: comprobar el tamaño final ──────────────────────────────────────
select pg_size_pretty(pg_database_size(current_database())) as tamano_base;
