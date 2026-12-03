-- "Purgar período": a diferencia de "Archivar" (que NUNCA borra odt/
-- prefactura, solo sube un snapshot de respaldo), esto SÍ borra de verdad
-- las ODT, prefacturas, documentos PDF, envíos y novedades de un período
-- CERRADO o ARCHIVADO — pensado para liberar espacio real en el plan Free
-- de Supabase sin poder subir de plan. Es irreversible: a diferencia de
-- ARCHIVADO, no existe "restaurar" desde PURGADO. El respaldo completo
-- (Excel + todos los PDF) se descarga ANTES de purgar, desde
-- /api/periodos/{id}/respaldo (Route Handler, no esta migración) — esta
-- función solo hace la parte de borrado en BD; el borrado de los archivos
-- en Storage (PDF + Excel originales de importación) lo hace
-- purgarPeriodoAction después, porque Storage no es manejable desde SQL.
--
-- Antes de borrar `odt`, construye (si no existe ya) el índice liviano
-- `odt_indice_historico` para que la búsqueda de guías/placas siga
-- funcionando después de purgar (mismo índice que ya usa "Archivar").
--
-- Orden de borrado (respeta las llaves foráneas sin "on delete cascade"):
-- prefactura_detalle y envio_correo primero (no cascadean), luego
-- prefactura (cascada a documento_pdf/descuento/factura_transportista),
-- luego odt (ya sin prefactura_detalle que la referencie), luego
-- importacion (ya sin odt que la referencie; cascada a importacion_fila).
--
-- Cada sentencia está en UNA sola línea a propósito (ver migraciones
-- anteriores): el editor/proceso que corre esto ejecuta línea por línea.
alter type public.estado_periodo add value if not exists 'PURGADO';
create or replace function public.purgar_periodo(p_periodo_id uuid) returns void language plpgsql security invoker set search_path = public as $$ declare v_estado public.estado_periodo; begin select estado into v_estado from public.periodo where id = p_periodo_id; if v_estado is null then raise exception 'Período no encontrado.'; end if; if v_estado not in ('CERRADO', 'ARCHIVADO') then raise exception 'Solo se pueden purgar períodos CERRADO o ARCHIVADO (este está %).', v_estado; end if; insert into public.odt_indice_historico (guia, placa, periodo_id, valor) select o.guia, o.placa_normalizada, o.periodo_id, coalesce(o.valor_final, o.valor) from public.odt o where o.periodo_id = p_periodo_id and not exists (select 1 from public.odt_indice_historico h where h.periodo_id = p_periodo_id and h.guia = o.guia); delete from public.prefactura_detalle where odt_id in (select id from public.odt where periodo_id = p_periodo_id); delete from public.envio_correo where prefactura_id in (select id from public.prefactura where periodo_id = p_periodo_id); delete from public.novedad where periodo_id = p_periodo_id; delete from public.prefactura where periodo_id = p_periodo_id; delete from public.odt where periodo_id = p_periodo_id; delete from public.importacion where periodo_id = p_periodo_id; update public.periodo set estado = 'PURGADO' where id = p_periodo_id; end; $$;
comment on function public.purgar_periodo(uuid) is 'Borra POR COMPLETO un período CERRADO/ARCHIVADO: ODT, prefacturas (cascada a documento_pdf/descuento/factura_transportista), envíos de correo, novedades e importaciones (cascada a importacion_fila) — ya no hay restaurar. Construye antes el índice liviano odt_indice_historico para que la búsqueda histórica siga funcionando. El respaldo (Excel + PDF) se descarga aparte, ANTES de llamar a esto, desde /api/periodos/{id}/respaldo. El borrado de Storage (PDF + Excel de importación) lo hace purgarPeriodoAction en TypeScript, después de que esta función termine con éxito.';
