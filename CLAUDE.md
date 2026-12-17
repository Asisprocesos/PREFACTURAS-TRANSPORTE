# CLAUDE.md — Memoria de proyecto (Prefacturación de Transporte, LAARCOURIER)

Este archivo es para que una sesión futura de Claude Code retome el trabajo
sin tener que re-derivar todo lo que ya se aprendió operando este sistema en
producción. El `README.md` y `docs/arquitectura.md` describen el diseño
original (fase de construcción); **este archivo describe la realidad actual**
del sistema ya en uso real, con un usuario final (no desarrollador) que
administra la empresa de transporte de LAARCOURIER.

## Quién es el usuario y cómo trabaja

- El usuario **no es programador** y no tiene acceso de administrador en su
  equipo (no puede instalar software). Todo lo hace desde el navegador: la
  app desplegada en Vercel, y el **SQL Editor de Supabase** (copiar/pegar).
- **Toda migración SQL se le entrega como archivo para pegar a mano** en el
  SQL Editor de Supabase — nunca se aplica sola. Tras cada push que incluya
  una migración nueva, hay que **enviarle el archivo** (herramienta
  `SendUserFile`) y decirle explícitamente que la pegue; un push sin
  migración nueva es "solo código, Vercel lo despliega solo".
- El usuario prueba todo en la app real en producción. Los bugs que reporta
  vienen con capturas de pantalla, casi siempre de un flujo real con datos
  reales (archivos de 10 000–17 000 filas, envíos de correo reales). No hay
  entorno de staging.
- Prefiere que se le hagan preguntas aclaratorias antes de implementar
  cambios grandes o decisiones irreversibles (retención de datos, qué se
  purga, qué rol puede hacer qué) — no asumir.

## Convención de migraciones SQL (crítica, no romperla)

Cada archivo de `supabase/migrations/` que se le entrega para pegar en el SQL
Editor de Supabase debe tener **cada sentencia top-level en una sola línea
física** (sin saltos de línea dentro de una misma sentencia, aunque sea
gigante). El editor/proceso que usa el usuario para pegar y ejecutar no
siempre corre el bloque pegado como una sola transacción; una sentencia
partida en varias líneas se ha corrido parcial alguna vez. Los comentarios
`--` sí pueden ir en líneas separadas antes de la sentencia.

Lecciones de Postgres recurrentes en este proyecto:

- **`CREATE OR REPLACE FUNCTION` no puede cambiar el tipo de retorno.** Si una
  función con `RETURNS TABLE (...)` necesita una columna nueva, hay que
  `DROP FUNCTION IF EXISTS` antes de recrearla. Si solo cambia el cuerpo (sin
  tocar la firma de retorno), `CREATE OR REPLACE` basta.
- **No existe `max()`/`min()` para `uuid`.** Usar
  `(array_agg(expr) filter (where expr is not null))[1]`.
- **`ALTER TYPE ... ADD VALUE` + usar ese valor nuevo en una función creada en
  la misma migración SÍ funciona** (ya probado varias veces): el valor se
  usa dentro del _cuerpo_ de la función, que Postgres no valida en el
  momento de `CREATE FUNCTION`, solo cuando se ejecuta después.
- **`VACUUM FULL` no corre en el SQL Editor de Supabase** ("cannot run inside
  a transaction block"). Usar `CLUSTER tabla USING algun_indice;` en su
  lugar — hace lo mismo (reescribe la tabla y libera espacio al disco) y sí
  está permitido dentro de una transacción. Un `DELETE` por sí solo nunca
  reduce el tamaño reportado por Supabase; siempre hace falta `CLUSTER`
  después si se quiere ver el número bajar de inmediato.
- Tablas con triggers de auditoría (`registrar_auditoria`, ver abajo)
  disparan en cascada: borrar en bloque una tabla auditada genera además
  filas en `auditoria`.

## Arquitectura de datos construida sobre el diseño original

El diseño original (`docs/arquitectura.md`) asumía que una ODT siempre tiene
vehículo y transportista ya registrados antes de generar la prefactura. En
producción no es así, y esto llevó a un rediseño real:

- **`prefactura` admite `vehiculo_id`/`transportista_id` nulos.** La llave de
  identidad real es `placa_normalizada` (no el vehículo). Si no hay
  transportista asignado, `nombre_pendiente` (tomado del campo Chofer de la
  ODT) se usa como nombre de respaldo en pantalla y en el PDF. Esto permite
  generar la prefactura "mínima" con lo mínimo indispensable y completarla
  después sin perder el número ya asignado.
- **Reconciliación automática en `generar_prefacturas_periodo`.** Esta
  función (la de botón "Generar prefacturas del período") no solo crea/
  actualiza prefacturas: también re-vincula ODT huérfanas a vehículos recién
  registrados, revierte `ENVIADA_ZIP` a `PDF_GENERADO` en cuanto aparece un
  correo real, y sincroniza las novedades de "ODT sin centro de costo". Es el
  punto central de reconciliación del sistema — cualquier "esto debería
  arreglarse solo la próxima vez que generes prefacturas" pasa por aquí.
- **`ENVIADA_ZIP`** distingue "se mandó por el ZIP de respaldo a un correo
  interno porque el transportista no tenía correo registrado" de `ENVIADA`
  de verdad (correo real del transportista). Importa para no dar por hecho
  que algo "enviado" llegó a destino.
- **Jornada Completa (centro de costo) se reparte 50/50** entre Distribución
  y Recolección _solo en el resumen de facturación_ (PDF y pantalla), nunca
  en el Detalle de ODT crudo — ver `src/lib/prefacturas/resumen.ts`
  (`repartirJornadaCompleta`, función pura con tests).
- **"Revertir importación" ≠ "Eliminar importación" ≠ "Purgar período".** Son
  tres niveles de borrado, de menos a más destructivo:
  1. _Revertir_ (`revertir_importacion`): borra las ODT/prefacturas que esa
     importación generó, pero conserva la fila `importacion` (queda
     REVERTIDA) — callejón sin salida si se re-sube el mismo archivo (el
     hash ya existe y no hay paso siguiente para REVERTIDA en la UI).
  2. _Eliminar importación_ (`eliminar_importacion`): todo lo de Revertir +
     borra la fila `importacion` y el archivo original en Storage — permite
     reintentar limpio. Solo ADMIN.
  3. _Purgar período_ (`purgar_periodo`): borra TODO un período completo
     (ODT, prefacturas, PDF —en Storage también—, envíos, novedades,
     importaciones), solo para períodos CERRADO/ARCHIVADO, nunca el
     ABIERTO. Irreversible (no hay "Restaurar" como sí tiene "Archivar").
     Antes de purgar se descarga un respaldo completo (Excel + ZIP de PDF)
     sin ningún tope de filas (a diferencia de los exports normales, que sí
     tienen un límite de seguridad) — es el único registro que queda.
     "Archivar" (el original) nunca borra nada; solo sube un snapshot y marca
     el período, por eso no sirve para liberar espacio real.

## Almacenamiento: plan Free de Supabase (0,5 GB) — el usuario no puede pagar

Esta es la limitación operativa más importante del proyecto ahora mismo. El
usuario **no tiene opción de subir de plan**. Hubo un incidente real
(noviembre 2026): la base llegó al 99% y la Data API dejó de responder. Se
diagnosticó con consultas de solo lectura contra `pg_class`/`pg_total_relation_size`
(ver `docs/diagnostico-espacio-2026-12.sql` como plantilla reutilizable).

**Las tablas que de verdad pesan, de mayor a menor impacto observado:**

1. **`auditoria`** — con mucho la más pesada (310 MB en un momento dado, más
   del 68% de toda la base). Guarda copia completa antes/después (jsonb) de
   cada INSERT/UPDATE/DELETE en `odt`, `prefactura`, `documento_pdf`,
   `envio_correo`, `vehiculo`, `transportista`, etc. (trigger
   `registrar_auditoria`, ver `20260918090012_triggers_negocio.sql` y
   `20261002090000_auditoria_tablas_faltantes.sql`). Con 17 000+ ODT por
   período más sus actualizaciones posteriores, crece muy rápido.
2. **`log_ejecucion`** — segunda más pesada (50 MB). Una fila por ODT por
   etapa (importación/validación/PDF/correo).
3. **`importacion_fila`** (staging del importador) — guarda el archivo
   crudo completo en jsonb por fila. Ya NO se acumula sin control: un
   trigger la borra automáticamente al pasar la importación a CONFIRMADA
   (`20261127090000_limpiar_staging_y_historial_cron.sql`); antes de eso,
   `confirmar_importacion_lote` había dejado de limpiarla y esa fue la
   causa raíz del incidente de noviembre.
4. **`cron.job_run_details`** (interno de pg_cron, una fila por minuto del
   worker de correo) — se purga solo cada 7 días.
5. `odt`/`prefactura`/`novedad`/`odt_indice_historico` — crecimiento normal
   de negocio, mucho menor que lo anterior.

**Limpiezas automáticas ya en marcha (pg_cron diario, todas defensivas: si
`pg_cron` no está habilitado, solo avisan con `raise notice` y no fallan):**

| Job (`cron.job`)             | Qué borra                     | Retención |
| ---------------------------- | ----------------------------- | --------- |
| `limpiar-historial-cron`     | `cron.job_run_details`        | 7 días    |
| `limpiar-novedades-antiguas` | `novedad` RESUELTA/IGNORADA   | 180 días  |
| `limpiar-auditoria-antigua`  | `auditoria` + `log_ejecucion` | 30 días   |

El de 30 días para auditoría/log_ejecucion fue decisión explícita del
usuario (sus períodos de carga son mensuales, 13→12); **ojo**: en un mes de
uso intenso esas dos tablas solas llegaron a ~360 MB — es decir, ese
"colchón" de 30 días por sí solo puede consumir la mayoría del plan Free. Si
el espacio se vuelve a ajustar, la retención de 30 días es el primer
parámetro a revisar (acortarla), junto con purgar períodos CERRADO con
regularidad (acción manual, a propósito no automatizada por ser
irreversible).

**Nada de esto "garantiza" espacio para siempre** en un plan con techo fijo
— ralentiza muchísimo el crecimiento, pero la única garantía real es subir
de plan (no disponible) o purgar periódicamente. Ya se le explicó esto
directamente al usuario; no prometer "nunca más se llenará".

## Patrones de resiliencia ya establecidos (reutilizar, no reinventar)

- **Lotes paralelos con tope de concurrencia, nunca secuenciales**, para
  cualquier operación que haga N llamadas a Supabase/Storage por fila
  (`enLotes` + `Promise.all` con una constante `CONCURRENCIA_*` ~10-20). Un
  bucle secuencial de cientos/miles de llamadas revienta el límite de
  tiempo de la función serverless a mitad de camino, y como la función
  muere sin responder, en pantalla se ve como "se queda cargando y no pasa
  nada" sin ningún mensaje de error — este síntoma exacto se repitió en
  varias features (envío masivo, ZIP de repositorio, validar importación).
- **Recuperarse de un corte de conexión, no ignorarlo.** Con archivos/lotes
  grandes, el servidor puede terminar bien aunque la respuesta nunca llegue
  al navegador. Patrón ya usado en "Confirmar importación" y en "Validar":
  si la función tarda mucho y luego falla, no asumir que no pasó nada —
  recargar o re-consultar el estado real antes de reintentar a ciegas (y
  mostrar el error real en vez de taparlo, ver el bug de
  `20261118_mostrar_error_validar` donde "recargar a ciegas" escondió un
  bug real de un `UPDATE` que fallaba en silencio).
- **Doble confirmación para todo lo irreversible**
  (`src/components/ui/boton-accion-confirmada.tsx`, `BotonAccionConfirmada`):
  eliminar, purgar, revertir. Nunca un solo `confirm()`.
- **Paginar con `.range()` sin tope cuando el resultado es la única copia
  que va a quedar** (ej. el respaldo antes de purgar un período) — los
  exports "normales" (reportes, archivar) sí tienen un límite de seguridad
  documentado (son solo conveniencia, los datos siguen vivos); el respaldo
  de purgar no puede permitirse truncar en silencio.
- **Combobox con búsqueda** (`src/components/ui/combobox.tsx`): Radix
  Popover + filtro por texto, sin depender de ningún ancho de CSS
  automático de Radix — mide el trigger con un `ref` y lo aplica al
  contenido. Ojo: este proyecto **no tiene el token Tailwind `popover`**
  definido (solo `card`), así que cualquier componente nuevo tipo overlay
  debe usar `bg-card`/`text-card-foreground`, nunca `bg-popover`.
- **Ordenar listas de transportista por el nombre que se muestra
  (`nombreTransportista()`), no por `razon_social`** — son campos distintos
  y ordenar por el que no se muestra se ve como una lista desordenada.

## Convenciones de código (ya establecidas, seguir el estilo existente)

- Identificadores y comentarios en español, consistente con el resto del
  código; nombres de archivo/carpeta en español donde ya es la convención
  (`prefacturas`, `vehiculos`, `transportistas`, etc.).
- Comentarios solo quando explican un POR QUÉ no obvio (una restricción
  oculta, un bug real ya corregido, una decisión de negocio) — nunca qué
  hace el código.
- Server Actions (`"use server"`) para mutaciones desde formularios/botones;
  Route Handlers (`runtime = "nodejs"`, a veces `maxDuration` elevado) para
  descargas de archivo (ZIP, Excel, PDF) — nunca subir un archivo grande
  por el body de una Server Action/Route Handler (límite de Vercel), usar
  URL firmada de Storage directo desde el navegador.
- `import "server-only"` en todo archivo de `lib/*/queries.ts` o `actions.ts`
  que toque Supabase — y OJO: si una función pura (sin I/O) necesita
  probarse con Vitest, debe vivir en un archivo SEPARADO sin ese import
  (ver `src/lib/prefacturas/resumen.ts` vs `queries.ts`), porque
  `server-only` rompe la carga en el entorno de test.
- Antes de cada commit: `npm run typecheck && npm run lint && npm run
format:check && npm run test && npm run build`, en ese orden. El entorno
  de ejecución a veces se recicla entre turnos de conversación larga —si
  aparecen errores masivos de "Cannot find module" al typechequear algo que
  antes compilaba, correr `npm install` antes de asumir que algo se rompió.
- Atribución de commits: usar exactamente la que indique el system prompt
  de la sesión activa (el nombre del modelo/Co-Authored-By cambia entre
  sesiones) — no copiar un valor viejo de un commit anterior sin
  verificarlo.
- **Esta rama (`claude/laarcourier-prefacturacion-rdiyhy`) la han tocado
  varias sesiones de Claude en paralelo.** Hacer SIEMPRE `git fetch` antes
  de empezar a trabajar y antes de cada `push` — más de una vez otra sesión
  ya había corregido o extendido lo mismo que se estaba por tocar (ver
  historial: dos sesiones distintas llegaron a la causa raíz de
  "Validar se queda colgado" por caminos distintos y se tuvieron que
  fusionar).

## Dónde mirar primero según el tema

| Tema                                           | Archivo/carpeta                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------- |
| Importador (subir, mapear, validar, confirmar) | `src/lib/importador/`, `src/app/(app)/importar/`                        |
| Generar prefacturas / reconciliación           | `generar_prefacturas_periodo` (migraciones), `src/lib/prefacturas/`     |
| Novedades (avisos, categorías)                 | `src/lib/novedades/categorias.ts`, tabla `novedad`                      |
| Archivar / Purgar período                      | `src/lib/periodos/actions.ts`, `src/app/api/periodos/[id]/respaldo/`    |
| Limpieza automática de espacio                 | migraciones `2026112*`/`2026120*`/`2026121*` con "limpiar" en el nombre |
| Envío de correo                                | `src/lib/correo/`, `src/app/api/jobs/email/`                            |
| PDF                                            | `src/pdf/`                                                              |
| Roles y permisos                               | `src/lib/auth/roles.ts`, políticas RLS en las migraciones               |

Para el diseño original completo (modelo entidad-relación, decisiones
técnicas de la fase de construcción) seguir en `docs/arquitectura.md`. Para
el estado "fase por fase" del build inicial (hoy desactualizado en varios
puntos: el sistema ya está en producción real, no "pendiente de probar
contra un Supabase real"), ver `README.md` — tomar sus afirmaciones de
"no probado" con pinzas si contradicen lo descrito arriba.
