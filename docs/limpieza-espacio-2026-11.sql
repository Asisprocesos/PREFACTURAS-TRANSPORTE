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
-- VACUUM FULL no sirve desde el SQL Editor de Supabase (lo envuelve en una
-- transacción: "VACUUM cannot run inside a transaction block"). CLUSTER con
-- tabla e índice explícitos sí se permite dentro de una transacción y
-- reescribe la tabla igual que VACUUM FULL, liberando el espacio. Bloquea
-- la tabla unos segundos: correrlo cuando nadie esté importando.
cluster public.importacion_fila using importacion_fila_importacion_idx;
-- El historial de pg_cron no hace falta compactarlo: autovacuum reutiliza
-- el espacio liberado para las ejecuciones nuevas.

-- ── PASO 4: comprobar el tamaño final ──────────────────────────────────────
select pg_size_pretty(pg_database_size(current_database())) as tamano_base;
