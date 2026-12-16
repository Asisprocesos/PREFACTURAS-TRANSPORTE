-- Limpieza puntual de espacio (diciembre 2026) — se corre UNA vez, a mano,
-- en el SQL Editor de Supabase, idealmente ANTES de una carga masiva grande.
-- Ver la migración 20261216090000_limpiar_auditoria_antigua.sql, que evita
-- que esto vuelva a acumularse (retención de 30 días, acordada porque los
-- períodos de carga son mensuales).
--
-- `auditoria` (310 MB) y `log_ejecucion` (50 MB) resultaron ser las tablas
-- más pesadas de toda la base — juntas, más del 75% del espacio usado — y
-- como no están ligadas a ningún período, "Purgar período" nunca las tocó.
-- No toca ningún otro dato (odt, prefactura, novedad, etc.).

-- ── PASO 1: ver cuánto se va a borrar (solo lectura) ───────────────────────
select 'auditoria de más de 30 días' as que, count(*) as filas
from public.auditoria
where fecha < now() - interval '30 days'
union all
select 'log_ejecucion de más de 30 días', count(*)
from public.log_ejecucion
where fecha < now() - interval '30 days';

-- ── PASO 2: borrar (ejecutar este bloque completo) ─────────────────────────
delete from public.auditoria
where fecha < now() - interval '30 days';

delete from public.log_ejecucion
where fecha < now() - interval '30 days';

-- ── PASO 3: devolver el espacio al disco ───────────────────────────────────
-- VACUUM FULL no sirve desde el SQL Editor de Supabase (lo envuelve en una
-- transacción: "VACUUM cannot run inside a transaction block"). CLUSTER con
-- tabla e índice explícitos sí se permite dentro de una transacción y
-- reescribe la tabla igual que VACUUM FULL, liberando el espacio. Bloquea
-- cada tabla unos segundos: correrlo cuando nadie esté importando/generando
-- PDF/enviando correos.
cluster public.auditoria using auditoria_fecha_idx;
cluster public.log_ejecucion using log_ejecucion_ejecucion_idx;

-- ── PASO 4: comprobar el tamaño final ──────────────────────────────────────
select pg_size_pretty(pg_database_size(current_database())) as tamano_base;
