# Capacidades y autoridad operativa

Base `05aebe47b327bece855c7766417628fa41bc98b2`; HEAD revisado al iniciar el cierre `a01fc30c5dfd38604b446b979896606b15089deb`. El HEAD final verificable figura en el PR #670 y en Git; no se incrusta en el propio commit para evitar una referencia autorreferencial.

Continuación KITCHEN-05/06: HEAD auditado `559fc82ff5f8c505f42d9de95d11f25980b3ab71`; el HEAD final figura en el PR #670.

## Licencia, rubro y capacidades

La validez no determina el plan ni concede capacidades. `commercialTier` reconoce `free_trial`/`free`, `pro_monthly`/`pro` y `basic_monthly`/`basic`; otros códigos son desconocidos. `useFeatureConfig` resuelve por rubro las siete prestaciones locales sin contrato comercial inequívoco (recetas, modificadores, variantes, mayoreo, proveedores, campos de laboratorio y precios diarios). Se conserva su disponibilidad local por rubro; queda pendiente una decisión comercial verificable. Las estaciones de preparación requieren `preparation_stations` explícita y licencia válida; la cocina fija no la requiere. Ecommerce y los permisos conservan sus propios contratos.

Las migraciones `20260701205851` y `20260702014017` establecen explícitamente `restaurant_orders_cloud` para los planes existentes; las migraciones posteriores de Free la establecen en falso. No hay evidencia de que la ausencia autorice Cloud. Se aceptan únicamente `true` y `'true'`. No se modifican otros gates Cloud ni los datos de planes.

## Procedencia de cocina

La autoridad disponible se resuelve separadamente del origen persistido. Restaurante Free explícito, válido y sin capacidades parciales de sincronización de cocina usa Local; Cloud requiere clave y las tres capacidades explícitas. Si solo hay capacidades Cloud parciales, el plan es desconocido o falta contexto, la autoridad operativa queda no disponible; no se convierte en Cloud ni en Local. La ruta conserva la consulta protegida cuando la autoridad operativa es indeterminada.

El clasificador excluye ecommerce y exige un estado de preparación reconocido para operar; cuando hay evidencia explícita de comanda con estado ausente o inválido, solo permite revisión. Una marca `kitchenOrigin: local` sin evidencia Cloud es Local; una hidratación, identidad, versión o estado terminal Cloud admitidos por `isRestaurantCloudTableSettlementRequired` o una confirmación explícita de despacho es Cloud. Una marca Local contradicha por evidencia o intención Cloud queda en revisión. Una intención Cloud durable sin confirmación también queda en revisión; no se deduce que haya fallado por un timeout o por ausencia de resultados remotos. `orderType: table` junto con un estado histórico explícito `pending`, `ready` o `cancelled` identifica una posible comanda para revisión, pero no demuestra autoridad; `open` sin otra evidencia puede ser un borrador y no entra a cocina. No se infiere origen a partir de la ubicación Dexie, plan actual, estado financiero o sincronización genérica. Los registros sin evidencia de comanda no se muestran.

Solo los registros Local comprobados pueden actualizarse, incluidos los que tengan el estado legacy `open`. El servicio revalida licencia, rubro, actor y tenant antes y después de lecturas y dentro de la transacción que modifica únicamente `fulfillmentStatus`. El monitor evita publicar respuestas tardías de otro contexto. La bandeja «Comandas por verificar» es una consulta protegida, bajo demanda y sin acciones para preparar, rechazar, enviar o reclasificar. Las comandas Cloud confirmadas conservan sus mecanismos Cloud existentes. La clasificación no modifica registros históricos ni infiere su origen por backfill.

En una mesa nueva se captura una decisión de autoridad y se revalida durante la transacción. Una comanda Local nueva obtiene la marca Local al persistirse. Para Cloud se registra primero una intención durable; solo una respuesta exitosa confirmada bajo el mismo contexto registra la confirmación Cloud. Si cambia el contexto o el resultado es incierto permanece la intención y no se habilita un fallback local. Una mesa histórica sin origen no recibe uno al editarse o cobrarse, ni se reenvía automáticamente. La autoridad financiera no demuestra la autoridad de cocina. Una venta ordinaria puede continuar sin fabricar una comanda si no hay autoridad de cocina.

### Compatibilidad histórica KITCHEN-05/06

En BASE, `processSaleCore` generaba ventas directas de restaurante con `status: closed`, `salesChannel: local` y `fulfillmentStatus: pending`; también persistía identificador, fecha, líneas, total, método de pago y `postEffectsCompleted`. Esta combinación identifica la forma de venta directa enviada a preparación aun sin `orderType: table`. Se incorpora a la bandeja de revisión, nunca como prueba de autoridad Local. Las ventas completadas y ecommerce no entran; los marcadores Cloud y los conflictos conservan precedencia. `pending` o el estado financiero por sí solos no prueban procedencia.

Una edición expresa de mesa Cloud existente no exige el marcador `kitchenDispatch` creado posteriormente. Requiere una lectura remota forzada, identidad de mesa y tenant coherentes, versión persistida equivalente a la versión remota con precisión de microsegundos, estado vigente y equivalencia comercial de la cuenta previa. La edición propuesta también se valida con el contrato comercial existente. Luego se llama una sola vez a `pos_upsert_restaurant_order_versioned_v1` con `expectedParentVersion` y una clave idempotente nueva; el servidor valida actor, permiso POS y dispositivo de origen y comprueba la versión bajo bloqueo. El recibo debe confirmar identidad, versión, clave y contenido comercial antes de modificar mesa o reservas locales. El proyecto Lanzo confirmó la existencia de este RPC mediante consultas de catálogo de solo lectura; no se realizó ninguna llamada de escritura para verificarlo.

La versión consultada del contrato de restaurante en Lanzo era `1`; la función versionada estaba presente, con ejecución para `anon`, y su definición incluía la verificación de actor y versión. Esta evidencia es de lectura y no garantiza disponibilidad futura: si falta el RPC o la respuesta no se puede acreditar, la edición se bloquea sin recurrir al RPC antiguo. El preflight también exige snapshot comercial completo; las mesas antiguas que no lo conserven requieren revisión, aunque su identificador remoto exista.

Ante un rechazo, desconexión o respuesta incierta no se modifican la mesa ni las reservas locales y no hay reenvío automático. Una respuesta perdida puede ocultar una edición ya confirmada en Cloud: la versión anterior conservada localmente impide reintentar a ciegas, y la interfaz solicita actualizar y revisar. Si Cloud confirma pero la transacción local falla, se informa explícitamente la discrepancia y se exige revisión; no existe una transacción distribuida entre ambos almacenes. Una mesa sin versión o snapshot comercial suficiente, una sombra de otro dispositivo, una comanda contradictoria o sin autoridad vigente permanece bloqueada antes de modificar reservas. Las escrituras de cocina y los flujos financieros siguen siendo independientes.

## Compatibilidad legacy

Las licencias legacy con `free_trial`/`free` se reconocen como Local cuando existe un actor autorizado con permiso `orders`, también sin conexión según el contrato de sesión vigente. Bootstrap establece expresamente que una bandera de dispositivo Free legacy no autentica al propietario: la excepción acotada de propietario Local para Productos no concede por sí sola acceso a cocina. `basic_monthly` y otros planes sin autoridad inequívoca permanecen en consulta informativa, sin operaciones de cocina; un actor no autorizado no accede a la consulta.

## Farmacia y validación

Farmacia se evalúa individualmente por producto sin depender de `hasLabFields`; el procesamiento y la transacción local revalidan catálogo, receta, lote y balance. Se conservan los gates de autoridad Cloud. No hay cambios SQL, de datos productivos ni de prestaciones comerciales.

En el worktree separado de BASE `05aebe47b327bece855c7766417628fa41bc98b2`, `npm test -- --run --maxWorkers=1 supabase/functions/lanzo-ai-agent/index.test.ts` falla antes de ejecutar pruebas con `ReferenceError: Deno is not defined` en la línea 460. El mismo fallo se observó en la rama; la suite general no se declara aprobada.

## Validación del cierre

- KITCHEN-05/06: 8 archivos focalizados y 163 pruebas aprobadas; incluyen ventas directas históricas, IndexedDB simulado, edición Cloud histórica confirmada, conflicto de versión, actor no autorizado, cambio de actor o licencia, error de red, recibo inconsistente, líneas duplicadas y fallo de reserva local tras confirmación Cloud. El build final y ambos controles postbuild aprobaron; ESLint de los cinco archivos de producción afectados terminó sin errores ni avisos.
- Cocina, acceso, recuperación de actor, repositorios y liquidación: 12 archivos Vitest y 179 pruebas aprobadas, con IndexedDB simulado para comprobar la actualización restringida y el rollback por cambio de contexto.
- Regresiones focalizadas de licencia, farmacia, checkout, ecommerce, productos, caja y ledger: 11 archivos y 175 pruebas aprobadas; una ejecución posterior de 9 archivos y 130 pruebas cubrió farmacia, checkout y los últimos cambios de procedencia. Estas ejecuciones se solapan.
- El comando general no se declara aprobado: la ejecución previa se interrumpió y el fallo Deno se reprodujo también en BASE como se indica arriba.
- `npm run build`: aprobado con ambos controles postbuild. Se emitieron avisos por patrones de precarga sin coincidencias; las rutas Local principales son importaciones estáticas de `App`.
- `npm run test:fin01-cloud-sync-v2-contract`: 7 pruebas aprobadas.
- CI del HEAD anterior `559fc82f`: varias pruebas focalizadas, integración local, aceptación offline y comparación global informaron PASS; las ejecuciones observacionales BASE/CANDIDATE aún estaban pendientes en la última consulta. La integración Vercel de ese HEAD fue cancelada deliberadamente y su check figura como fallido. El estado del nuevo HEAD y su integración Git se registra en el PR.

## QA manual sugerido

- Nexo Free Local: actor autorizado, cocina local y `open` histórico comprobado; revisar una mesa histórica sin origen sin ejecutar acciones; venta, producto y caja sin red.
- Muse Pro Cloud: confirmar envío y pérdida de contexto sin fallback; consultar intención incierta y evidencia contradictoria; verificar permiso denegado y recuperación de checkout/ecommerce/HOLD.
- KITCHEN-05/06: revisar una venta directa histórica pendiente sin clasificarla; editar expresamente una mesa Cloud histórica desde su dispositivo de origen y comprobar bloqueo por versión obsoleta o desconexión.

Riesgo residual: los registros históricos que carecen de evidencia inequívoca requieren investigación fuera de la bandeja; esta no los reclasifica ni recupera automáticamente. El estado del dispositivo Free antiguo no sustituye una sesión de actor autorizada.
