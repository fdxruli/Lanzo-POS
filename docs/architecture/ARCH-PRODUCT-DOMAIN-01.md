# ARCH-PRODUCT-DOMAIN-01 — Aislamiento del dominio Productos e Inventario

## Identificación y dictamen

- Repositorio: `fdxruli/Lanzo-POS`.
- Rama: `codex/arch-product-domain-01`.
- BASE productiva: `00575237a63b401c9ba200c9b50f3493f2e1241f`.
- HEAD auditado por la revisión independiente: `0279a8f392b0d2c61ba63f488666140d726d5aba`.
- HEAD de la primera implementación de dominio: `44986d3e3152e679492a3904caa0727fff5b6b07`.
- HEAD de CI previo a corregir las observaciones adicionales: `c953134ad1e2702fafdb72d81858175fa27cb21c`.
- HEAD de implementación verificado en CI: `348a6afadc36212ac6d757de0ccbefe1e71df79f`; este cierre añade el informe al mismo PR sin cambiar el árbol de implementación.
- Workflow comparativo: referencia contractual `2f3457313b81f09937acab6fe4bac4399e79035f`; no sustituye a la BASE productiva indicada arriba.
- Estado general de este cierre: **PASS**. Los siete workflows sobre `348a6af` terminaron en verde; los comparadores globales y repetidos no muestran regresiones candidatas. El comparador del HEAD auditado reportó 11 observaciones candidato-only, ya resueltas. El comparador de `c953134` identificó 39 tests candidato-only en ocho suites, revisados uno por uno; se corrigió la comparación Cloud/Local y los fixtures que no representaban el serializer contractual. La repetición local de 10 suites afectadas pasa 274 pruebas y omite 1.
- Migraciones: ninguna.
- Datos productivos: ninguna escritura, ajuste, movimiento, backfill o reclasificación.

## Diagnóstico inicial

Se confirmó que algunas rutas usaban la ausencia de `mode.cloudEnabled` como señal suficiente para escribir de forma definitiva en Local. Esa condición no distinguía una licencia Free Local verificada de una sesión, clave o conjunto de capacidades Cloud indeterminado. También había respuestas de catálogo cuya proyección no compartía una protección uniforme de versiones por entidad; el producto y sus lotes no deben compararse con una única versión.

Las reglas de formulario y lotes normalizaban rubros en superficies distintas. Un negocio multirrubro podía aportar capacidades de un rubro que no correspondía al producto. Además, `General` explícito y un valor desconocido podían terminar en el mismo fallback.

Se confirmó que la BASE materializaba todo `MENU` para construir una página de inventario. También se confirmó que la BASE resolvía lotes con una consulta `equals(productId)` por producto mediante `Promise.all`; el candidato reemplazó ese patrón por una lectura agrupada `anyOf(productIds)`. El reporte previo clasificó incorrectamente este N+1 como no reproducido; queda corregido como **RESOLVED**.

La observación histórica de FARMACIA MUSE QA (stock 8→5, caducidad 31/12/2027→10/01/2027, sin salida de tres unidades en el periodo revisado) no identifica una causa. El QA posterior que encontró Productos, POS y lotes en 5 unidades con fecha 10/01/2027 acredita coincidencia posterior, no explica el cambio original.

## Política de autoridad resultante

La política única reside en `productInventoryAuthority.js` y entrega `dataAuthority: local | cloud | unavailable`. El plan comercial, capacidades, validez de licencia, permiso, actor, tenant, rubro, procedencia y estado de sincronización se verifican por separado.

| Resultado | Evidencia exigida | Efecto |
|---|---|---|
| Local legacy | Plan Free/Trial explícito; licencia identificada y válida; app lista; `cloud_pos_sync`, `cloud_products_sync` y `staff_roles` expresamente desactivadas; contrato de un dispositivo; dispositivo admin sin actor Staff ni identidad admin moderna; licencia vigente o dentro de gracia; tenant IndexedDB listo | Permite únicamente el modo heredado y ligado a esa licencia, dispositivo y tenant. |
| Local con actor | Licencia Free explícita y válida; clave; app lista; expiración/gracia comprobada cuando la licencia expone vencimiento; ambas capacidades Cloud expresamente desactivadas; actor y permiso requeridos vigentes | Escritura definitiva Local. Productos y categorías exigen permiso de Productos; lotes, entradas, ajustes, merma y caducidad exigen permiso de Inventario. |
| Cloud con actor | Licencia válida, clave y app listas; contrato efectivo `cloud_pos_sync` + `cloud_products_sync`; actor, tenant y permisos vigentes | Escritura Cloud confirmada o mutación pendiente en outbox según el contrato existente. La desconexión no la convierte en escritura definitiva Local. |
| No disponible | Clave ausente, licencia o capacidad incompleta/indeterminada, sesión o tenant no acreditados, cambio de actor/tenant, autorización denegada o respuesta incierta | Bloquea escritura definitiva Local y aplicación de respuestas del contexto anterior. |

La validez no concede Pro y la autoridad Cloud no requiere deducir Pro del plan. La captura se vuelve a validar después de lecturas o llamadas asíncronas y antes de aplicar la proyección. El downgrade no reclasifica registros por el plan nuevo; sigue dependiendo del procedimiento de transición y conciliación existente. La recuperación individual y la migración explícita Local→Cloud requieren autoridad Cloud y preservan su idempotencia.

Una mutación Cloud offline se conserva como pendiente: conserva tenant, entidad, actor cuando corresponde, versión esperada y clave idempotente en el outbox. El ACK solo confirma la operación con la misma identidad. Un rechazo, timeout o resultado incierto no se transforma en una escritura Local confirmada.

## Reglas por rubro y producto

`productDomainPolicy.js` consolida las capacidades locales y el grupo operativo de lotes. Formularios, selección de lotes, variantes y SKU consultan la misma normalización. Para productos existentes se usa el rubro persistido (`rubroContext` o sus alias históricos); la unión de rubros del negocio solo sirve para iniciar una creación. Los botones de cambio de rubro se muestran al crear, no al editar un producto persistido.

| Rubro canónico | Reglas locales compartidas principales |
|---|---|
| Abarrotes (`abarrotes`) | Venta por unidad/granel/fraccionada, conversiones, lotes/caducidad, proveedores, mínimos/máximos y mayoreo. Capacidades: `bulk`, `wholesale`, `suppliers`. |
| Farmacia (`farmacia`) | Unidad, campos de laboratorio, proveedores y lotes/caducidad; clasificación sanitaria, composición, receta, recepción documentada y dispensación siguen como reglas de seguridad del producto. Capacidades: `lab_fields`, `suppliers`. |
| Restaurante (`food_service`) | Platillos, bebidas, listos e insumos; receta, modificadores y consumo de ingredientes. El stock de platillos con receta no recibe automáticamente restricciones de un producto comercial. Capacidades: `recipes`, `modifiers`. Estaciones continúan sujetas al contrato comercial explícito. |
| Ferretería (`hardware`) | Unidad, granel y fraccionamiento; SKU, lotes, proveedores, mínimos/máximos y mayoreo. Capacidades: `wholesale`, `suppliers`. |
| Ropa y accesorios (`apparel`) | Talla, color, SKU, variantes y existencia por variante; compatibilidad con lotes/variantes históricos parciales. Capacidad: `variants`. |
| Verdulería y frutería (`verduleria/fruteria`) | Unidad o granel, precio diario, vida útil, lotes y merma. Capacidad: `daily_pricing`. |
| General explícito (`otro`) | Conserva venta por unidad y capacidades locales verificadas existentes; no habilita todo. Actualmente la política conserva granel, caducidad, lotes y proveedores. |

Matriz de las siete capacidades locales conservadas por rubro:

| Rubro | recipes | modifiers | variants | wholesale | suppliers | lab_fields | daily_pricing |
|---|---:|---:|---:|---:|---:|---:|---:|
| Abarrotes | — | — | — | ✓ | ✓ | — | — |
| Farmacia | — | — | — | — | ✓ | ✓ | — |
| Restaurante | ✓ | ✓ | — | — | — | — | — |
| Ferretería | — | — | — | ✓ | ✓ | — | — |
| Ropa y accesorios | — | — | ✓ | — | — | — | — |
| Verdulería y frutería | — | — | — | — | — | — | ✓ |
| General explícito | — | — | — | — | ✓ | — | — |

El alias explícito `general`, junto con `otro`, `otros` y los alias históricos, se resuelve como `explicit_other`. Un rubro faltante o desconocido no se normaliza a General para decisiones de escritura. Se conservan alias históricos de negocio. Para un producto histórico con rubro desconocido, los controles de inventario especializados quedan en revisión y el payload preserva campos, lotes, recetas, variantes y datos farmacéuticos; no se reclasifica silenciosamente.

Farmacia no depende de `hasLabFields` ni del plan para conservar la clasificación, composición o receta obligatoria. Las validaciones y servicios transaccionales siguen imponiendo la clasificación y la recepción documentada. Restaurante conserva recetas, unidades de insumo y modificadores. Ropa y accesorios no hereda granel por multirrubro. Las variantes comerciales locales se resuelven desde el rubro persistido; Ecommerce conserva sus representaciones y contratos propios, sin imponer equivalencia con el catálogo local.

## Consistencia, sincronización e inventario

- `applyCloudCatalog`, `applyCloudProduct` y `applyCloudBatch` pasan por una aplicación protegida. Las versiones de producto y lote se comparan solo con la versión de la misma entidad. Una respuesta vieja, incompleta o de otro actor/tenant no sustituye una proyección acreditada más reciente.
- El mapper distingue campo omitido, `null` explícito, cero, `false`, vacío legítimo, valor inválido y proyección completa/parcial. Se preservan campos omitidos solo en proyecciones parciales bajo el contrato existente; los `null` anulables sí limpian el valor anterior. Proyecciones inválidas o incompletas se difieren, no avanzan `serverVersion` ni se marcan sincronizadas.
- Se preservan ediciones/outbox pendientes, tombstones, reservas y conflictos para revisión. Un registro eliminado no reaparece por una respuesta tardía. La confirmación remota se separa del estado de su proyección local: una respuesta Cloud exacta conserva su recibo e idempotencia, pero queda indicada como conciliación local pendiente y no se reenvía a ciegas.
- Cuando una recepción exige producto y lote, la transacción IndexedDB revierte ambas proyecciones si una falta, se difiere o se rechaza. Un ACK antiguo no confirma una mutación nueva. Las versiones independientes de producto y lote no se comparan entre sí; una respuesta de lote puede aplicarse con padre pendiente solo cuando no contradice la mutación del padre.
- El pull y snapshot revalidan actor, permiso, autoridad y tenant antes de aplicar y antes de avanzar cursor. Si una proyección requerida queda diferida, el cursor no avanza. Los ACK conservan identidad de entidad e idempotencia; la confirmación de categoría solo se comunica como aplicada cuando su proyección efectiva quedó guardada.
- El estado de imagen permanece separado del estado de sincronización del producto.
- El resumen de caducidad de Productos describe lotes activos y su próxima fecha informativa. La elegibilidad de POS usa lotes activos con stock disponible y fecha vigente cuando el producto está gestionado por lote; las recetas y caducidades directas de productos sin lotes mantienen sus reglas. Stock total, comprometido y disponible conservan significados distintos.
- La selección de FEFO, receta, disponibilidad y reservas sigue en los servicios transaccionales; una tarjeta o caché visual no autoriza una venta. No se suman o ajustan automáticamente existencias padre y lotes, no se cambia redondeo global y no se hace backfill de origen.
- El resumen distingue cantidades de lotes activos, disponibles, vigentes, caducados, agotados, archivados, comprometidos y pendientes de verificación. Los lotes archivados y las recepciones pendientes conservan sus protecciones farmacéuticas.

### Clasificación de hallazgos

| Hallazgo | Estado | Evidencia/decisión |
|---|---|---|
| Ausencia de capacidad Cloud usada como autoridad Local | **RESOLVED** | Autoridad explícita `local/cloud/unavailable`, permisos separados y revalidación por contexto. |
| Mutación Cloud offline autorizada | **EXPECTED BEHAVIOR** | Se conserva la mutación pendiente en outbox con versión, actor/tenant e idempotencia; no se declara escritura definitiva Local. |
| Aplicación tardía o parcial sobre catálogo y lotes | **RESOLVED** | Guardas por versión de cada entidad, protección de cambios/tombstones pendientes y pruebas fuera de orden. |
| Consulta N+1 de lotes por producto en elegibilidad POS | **RESOLVED** | BASE: `Promise.all` con una consulta `equals(productId)` por producto. Candidato: consulta indexada agrupada `anyOf(productIds)`. La prueba focalizada y el cambio de aserciones verifican una consulta por bloque, no una por producto. |
| Diferencias de métrica entre resumen de caducidad y FEFO POS | **EXPECTED BEHAVIOR** | El resumen es informativo; elegibilidad opera sobre lotes disponibles y receta. No se fuerza que ambas superficies muestren una métrica idéntica. |
| Incidente histórico PRODUCT-CLOUD-CONSISTENCY-01 en Muse | **INCONCLUSIVE** | La evidencia posterior coincide, pero no prueba la causa de la reducción ni descarta todos los periodos/actores. No se atribuye a caché, PWA o sincronización. |
| Supuesto del auditor `audit-admin-pwa.mjs` sobre chunk `AboutPage-*` | **EXPECTED BEHAVIOR (limitación preexistente)** | Verificado en la BASE productiva: `AboutPage` se importa estáticamente en `src/App.jsx`; el build actual no genera ese chunk. El auditor termina antes de abrir navegador. No se restauró lazy loading ni se alteró la arquitectura PWA. Los checks PWA, updater, offline y postbuild sí pasan. |

## Cierre focalizado PROD-06 a PROD-10

| Hallazgo | Causa confirmada y resolución | Estado |
|---|---|---|
| PROD-06 — autoridad después de `prepareProduct` | `saveProduct` capturaba la identidad tras lecturas asíncronas y escritura auxiliar de imagen. Ahora captura actor, generación, tenant, licencia y autoridad antes de preparar; exige Productos de entrada y calcula Inventario antes de preparación para stock inicial/variantes. La preparación valida el mismo handle antes/después de cada acceso asíncrono y antes/después de guardar imagen. Las mutaciones Cloud además exigen autoridad efectiva Cloud, licencia igual al payload y revalidación antes y después del RPC. | **RESOLVED** |
| PROD-07 — `null` confundido con campo omitido | El mapper nuevo usaba `?? existing`, que conservaba valores viejos ante `null` explícito. Ahora separa ausencia, `null`, cero, `false`, vacío, inválido y proyección parcial/completa. Los anulables permitidos se limpian; valores obligatorios inválidos y proyecciones versionadas incompletas se rechazan/difieren sin avanzar versión ni marcar sync. | **RESOLVED** |
| PROD-08 — ACK sin aplicación efectiva | El ACK Cloud podía coexistir con proyección local diferida; una recepción también podía aceptar una mitad del producto/lote. El resultado ahora separa recibo remoto, proyección aplicada, obsoleta descartada y conciliación pendiente. Los recibos confirmados se conservan para evitar reenvío ciego, pero el ACK de categoría solo se informa aplicado si su proyección quedó guardada. La recepción requerida revierte ambas entidades en la misma transacción si falta o se difiere alguna; ACK antiguos conservan la mutación nueva. | **RESOLVED** |
| PROD-09 — productos históricos sin `createdAt` | La consulta indexada no encontraba registros ausentes/nulos en el índice. Se añadió un recorrido de respaldo acotado a filas legacy cuando el índice se agota; orden determinista por `(createdAt,id)` y cursores existentes se mantienen, sin `MENU.toArray()` por página ni timestamps artificiales. Fixtures IndexedDB real cubren ausencia, `null`, fechas legacy, empates, ids con mayúsculas y filtros. | **RESOLVED** |
| PROD-10 — rubro persistido con representaciones históricas | BatchManager, ProductFormV2, `commercialVariants`, `apparelSku` y mapper podían resolver aliases de forma distinta. Se consolidó la lectura de `rubroContext`, `rubro_context`, metadatos y alias usando `productDomainPolicy`, preservando evidencia histórica farmacéutica y de variantes. No se usa el rubro actual del negocio para reclasificar productos existentes. | **RESOLVED** |

### Observaciones candidato-only del gate comparativo previo

Artefactos revisados antes de ejecutar suites nuevas: [comparación global run 49080425388](https://github.com/fdxruli/Lanzo-POS/actions/runs/49080425388/job/150973951833) y [gate diferencial run 49080425365](https://github.com/fdxruli/Lanzo-POS/actions/runs/49080425365/job/150985381719). El HEAD auditado tuvo 10,526 PASS / 30 FAIL / 52 SKIP en cada repetición BASE y 10,546 PASS / 41 FAIL / 52 SKIP en cada repetición candidata. El comparador detectó 11 observaciones nuevas; estas se revisaron y se corrigieron las pruebas/fixtures correspondientes, no las protecciones del producto.

| # | Observación estable del candidato `0279a8f` | Clasificación y corrección focalizada |
|---:|---|---|
| 1 | `usePosSearch.f04`: “stops at 50 eligible results and does not repeat batch lookups across index routes” (esperaba 50 consultas, observó 1). | **EXPECTED BEHAVIOR**: la prueba suponía N+1; se actualizó para verificar una lectura `anyOf` agrupada. Se conserva la optimización. |
| 2 | `usePosSearch.f04`: “continues past 60 batch-expired products without querying the same lots twice” (esperaba 65 consultas, observó 2 bloques). | **EXPECTED BEHAVIOR**: la prueba ahora comprueba dos consultas agrupadas, una por bloque candidato. |
| 3 | `useTableManagement.cloudReservations.integration`: `applyCloudProduct preserves one reservation and cancellation releases exactly once`. | **RESOLVED (fixture incompleto)**: el esquema falso omitía `DELETED_MENU`; se agregaron tablas de tombstones que la transacción real requiere. |
| 4 | Mismo archivo: `applyCloudBatch preserves batches and their parent for two tables`. | **RESOLVED (fixture incompleto)**: mismo esquema sin `DELETED_MENU`/`DELETED_CATEGORIES`; se completó el esquema de la prueba. |
| 5 | Mismo archivo: `pull after Cloud settlement does not restore A and still preserves B`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; prueba focalizada pasa con las tablas requeridas. |
| 6 | Mismo archivo: `does not rebuild origin-device holds after explicit Cloud payment evidence`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; no se relajó la protección de reservas. |
| 7 | Mismo archivo: `rebuilds both known holds during pull when the old local value is already zero`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; se agregaron los stores de tombstones. |
| 8 | Mismo archivo: `a catalog pull concurrent with cancellation cannot restore the cancelled hold`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; el test actualizado pasa y mantiene la carrera de cancelación. |
| 9 | Mismo archivo: `recipe snapshots survive a recipe edit in the Cloud catalog before cancellation`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; no se cambió el contrato de snapshots. |
| 10 | Mismo archivo: `Cloud settlement reconciles recipe components once and pull does not resurrect them`. | **RESOLVED (fixture incompleto)**: mismo esquema Dexie incompleto; el test ahora declara los stores que usa la transacción. |
| 11 | `activeIngredientRepository`: variantes simultáneas de nombre con caso, espacios, acento y Unicode esperaban una identidad local; el mock omitía la autoridad Cloud/Local capturada. | **RESOLVED (fixture incompleto)**: el mock ahora deriva autoridad/licencia del contexto del test. El caso local vuelve a ejercitar la ruta Local y pasa. No se modificó la deduplicación productiva. |

El gate global final `PR127` sobre `348a6af` quedó **RESOLVED** con 0 firmas candidato-only frente a su referencia contractual `2f3457313b81f09937acab6fe4bac4399e79035f`. Los comparadores repetidos de Actor Runtime y Scoped Storage contra la BASE productiva `00575237a63b401c9ba200c9b50f3493f2e1241f` también quedaron **RESOLVED**: 38 firmas de fallo compartidas/preexistentes, 0 nuevas. Deno (`Deno is not defined`) sigue preexistente y fuera del alcance. Los 8 objetivos de Ecommerce/BFCache pasaron 50/50 repeticiones en BASE y candidato.

En el primer check de `FREE Local Product Authority Validation` sobre `44986d3`, `inventoryMovementDispatch.integration.test.jsx` falló porque el fixture entregaba un producto Cloud versionado sin el contrato completo del serializer. Se completó la proyección simulada según `private.pos_product_to_jsonb` y `private.pos_product_batch_to_jsonb` (incluido `laboratory_id` de F02). El test pasó localmente 1/1 y el job de GitHub del HEAD `348a6af` volvió a aprobar la proyección de inventario en dos dispositivos; hallazgo **RESOLVED (fixture incompleto)**.

En la ejecución de `focused tests / RBAC contract / lint / build` sobre `129eb3a`, `layawaySync.integration.test.jsx` falló porque una respuesta simulada convertía la ausencia de `requires_prescription` en `false` y omitía otros campos del serializer. El contrato SQL nullable confirma que la ausencia se proyecta como `NULL`, no como `false`. El fixture conserva ahora `NULL` y los campos emitidos por el serializer; el caso pasó 6/6, la repetición de seis archivos pasó 87/87 y el job `FREE Local Product Authority Validation` del HEAD `348a6af` aprobó. Hallazgo **RESOLVED (fixture no contractual)**.

### Revisión del comparador automático en `c953134`

Se descargó y analizó el artefacto `16682689143` del run `49129862579` antes de ejecutar suites globales manualmente. La comparación de ese workflow registró 45 firmas de fallo compartidas entre su referencia y el candidato, 39 observaciones candidato-only y límite de enfoque de 10 targets. Esa referencia contractual no es la BASE productiva `00575237`. Las 39 observaciones se reprodujeron localmente en ocho suites; las correcciones fueron focalizadas y la repetición conjunta terminó en 256 aprobadas y 1 omitida.

| Suite / cantidad | Observaciones candidato-only del artefacto | Clasificación y corrección comprobada localmente |
|---|---|---|
| `ProductFormV2.test.jsx` / 1 | `ProductFormV2 normalizes existing produce unit sales to pieces` | **EXPECTED BEHAVIOR**: la edición de prueba omitía el rubro persistido y solo pasaba el contexto visual de verdulería. El fixture ahora acredita `rubroContext` del producto y comprueba la normalización a piezas sin clasificar por el rubro actual del negocio. |
| `productMapper.test.js` / 1 | `cloudProductToLocal modifiers normaliza NULL cloud a la representacion canónica local sin perder datos de sync` | **EXPECTED BEHAVIOR**: un payload parcial sin versión esperaba ser marcado como `synced`. El fixture ahora usa el serializer completo con versión nueva; los `null` permitidos se aplican y solo la proyección completa limpia el estado pendiente y avanza la versión. |
| `productCatalogQueryService.test.js` / 18 | `computes inventory hasMore exactly for 0/12/50/51/120 eligible records`; `does not invent a third page when the total is an exact multiple`; `excludes deleted products and fills a selected inventory category`; `fills inventory pages with eligible sellable products before limiting raw records`; `filters inactive, deleted, ingredients, stock and category before filling the page`; `filters uncategorized records across every inventory page without treating the filter as an ID`; `keeps administrative status filters and product types in inventory`; `keeps the ingredient inventory view independent`; `loads 50 eligible products, requests 51, and exposes a stable cursor`; `paginates dynamic out-of-stock and expired views independently`; `paginates inventory deterministically when all createdAt values are equal`; `reads a deterministic inventory page through a bounded indexed cursor`; `returns 35 and stops when the total is smaller than the page`; `uses id as the tie breaker when createdAt values are equal`. | **EXPECTED BEHAVIOR**: el doble de IndexedDB omitía `table.count()` y `collection.count()`, APIs que usa Dexie para contar el índice. El mock implementa ambos conteos sobre las filas y predicados; no se alteró la consulta productiva ni la paginación. |
| `productCatalogSyncRecovery.test.js` / 3 | `commits valid records and identifies one invalid legacy record without hiding it`; `does not overwrite local-only Free receipts lacking any outbox row`; `does not overwrite locally pending pharmacy inventory during a pull` | **EXPECTED BEHAVIOR**: las respuestas versionadas simuladas omitían campos emitidos por el serializer Cloud. Los fixtures ahora incluyen la proyección completa de producto/lote; las protecciones de recibos locales pendientes siguen vigentes. |
| `productIndividualRecoveryService.test.js` / 1 | `accepts a complete concurrent catalog pull without applying the Cloud response twice` | **RESOLVED (fixture no contractual)**: el mock colocaba `requires_prescription: false` donde la fila Local omitía el dato. El serializer SQL devuelve el `NULL` nullable almacenado y no inventa `false`. El mock ahora usa `NULL`; la comparación solo normaliza `laboratory_id` (relación nullable que el serializer F02 sí emite) y deja ausente el indicador farmacéutico desconocido. La prueba también verifica que un `false` Cloud explícito no coincida con un indicador Local omitido. |
| `productLocalCatalogRecovery.cutover.test.js` / 5 | `preserves active local reservations even if their cached commitment is missing`; `recovers all safe groups with 13 already confirmed, conflict = false`; `recovers all safe groups with 13 already confirmed, conflict = true`; `recovers unrelated Apparel while the original pharmacy receipt is still outstanding`; `retains pending data after an uncertain response and reuses the exact request` | **EXPECTED BEHAVIOR**: los recibos simulados de recuperación no eran proyecciones completas de producto/lote. Se alinearon con `productToCloudPayload`/`batchToCloudPayload` y los campos del serializer. Reservas, conflicto por SKU, recibo farmacéutico pendiente e idempotencia permanecen protegidos. |
| `productRepository.events.test.js` / 1 | `aplica la comprobación Cloud a Apparel histórico por perfil único sin rubroContext` | **EXPECTED BEHAVIOR**: el caso suponía que un perfil Apparel del negocio bastaba para clasificar el producto. El fixture conserva evidencia histórica de talla/color y variante, pero usa un contexto de negocio Restaurante. |
| `productSyncHandler.cursorSafety.test.jsx` / 9 | `does not let out-of-order write ACKs move the cursor and applies each record once on pull`; `keeps a remote change before a write ACK reachable from the old cursor`; `keeps the pull cursor monotonic when older pull responses finish last`; `leaves the cursor unchanged when a downloaded page cannot be applied`; `preserves a pending local catalog edit while applying a pull page`; `replays every delta page from the snapshot reference while retaining a higher legacy cursor`; los tres casos `retoma los eventos de reserva y liberación desde su cursor` (terminal al día antes de la reserva, compromiso histórico sin procedencia, terminal que se conecta después). | **EXPECTED BEHAVIOR**: los pull/ACK simulados eran proyecciones parciales, y dos llamadas directas a `pushOperation` no creaban la fila outbox cuya identidad exige el contrato de ACK. Los fixtures ahora usan serializer completo y una operación outbox pendiente con la misma licencia, entidad e idempotency key; los nueve casos pasan sin debilitar la protección de cursor/ACK. |

En el check enfocado de `c953134`, los dos fallos fueron el caso de recuperación individual descrito arriba y el fixture Apparel sin evidencia individual; el log informó 158 aprobadas y 2 fallidas. Las ocho suites de los 39 targets se reprodujeron después de las correcciones con **256 aprobadas, 1 omitida**. La repetición actual incluye esas ocho suites más los tests específicos de identidad de recuperación y validación de proyecciones, para un total de **274 aprobadas, 1 omitida**.

En el HEAD `348a6af`, `FREE Local Product Authority Validation` aprobó todas sus etapas: pruebas enfocadas, contrato RBAC, lint, build de producción, recuperación de catálogo con pérdida de respuesta sobre PostgreSQL aislado y replay financiero con protección contra duplicados. La falla de `66f08c9` quedó localizada en el fixture descartable que no incluía `laboratory_id` del serializer F02; se corrigió el fixture para usar la columna y función serializer vigentes, sin cambiar el contrato productivo. El job repetido de `348a6af` confirma el caso de recuperación.

`Financial Checkout Recovery Acceptance` aprobó sus tres jobs (`local-integration`, `postgres-fixture`, `browser-offline-acceptance`) en `348a6af`. El fixture PostgreSQL ejecutó ecommerce, FAR/FEFO, recibos, checkout, reservas y FIN01 sobre servicios aislados. `PWA update validation` y `HOTFIX Dexie Recovery Validation` también aprobaron en ese HEAD.

La comparación global `PR127` de `348a6af` (run `49135716531`, artefacto `16685508753`) terminó correctamente: la suite candidata y la referencia contractual `2f3457313b81f09937acab6fe4bac4399e79035f` pasaron; el comparador encontró **45 firmas exactas compartidas, 0 fallos candidato-only, 0 targets estables nuevos, 0 cambios semánticos sin revisar y 0 identidades semánticas sin resolver**. Las 45 firmas compartidas incluyen condiciones preexistentes como `Deno is not defined`, artefactos `dist` ausentes tras fallar un subcomando, dependencias de testing no instaladas y `No test suite found` cuando Vitest recibe scripts como archivos. No se cambiaron workflows, referencias, umbrales ni exclusiones. La referencia de ese gate no reemplaza la BASE productiva indicada arriba.

El workflow `Shared Terminal Actor Runtime Validation` terminó en verde (run `49135716517`, artefacto diferencial `16687141177`) en `348a6af`: ambas suites completas se repitieron dos veces (BASE: 10,526 aprobadas/30 fallidas/52 omitidas; candidato: 10,604/30/52). Clasificó las 38 firmas de error como preexistentes, sin regresiones nuevas; las 8 pruebas de foco aprobaron 50/50 por objetivo. Su job de build/auth/tenant/lint también pasó. `Shared Terminal Actor Scoped Storage Validation` también terminó en verde (run `49135716471`, artefacto diferencial `16687286377`): suite completa BASE y candidato 10,526/30/52 y 10,604/30/52 (aprobadas/fallidas/omitidas) en ambas repeticiones; las 38 firmas son preexistentes y hubo 0 regresiones nuevas. Sus ocho objetivos de PublicStore/Ecommerce aprobaron 50/50 cada uno, el test de doble envío aprobó 50/50 y los controles negativos NEG-02/03 detectaron sus mutaciones deliberadas. Los logs confirman que estas comparaciones usaron la BASE productiva `00575237a63b401c9ba200c9b50f3493f2e1241f` y el candidato `348a6afadc36212ac6d757de0ccbefe1e71df79f`.

## Rendimiento medido

El fixture IndexedDB representa 2,207 productos, con categorías, ingredientes, empates de timestamp, ids con diferencias de mayúsculas, campos `createdAt` ausentes/nulos y fechas legacy. BASE ejecutaba `MENU.toArray()` y materializaba las 2,207 filas antes de filtrar/paginar. En candidato, una página sin filtro de 50 recorre/materializa 51 filas (página + lookahead). Con filtro restrictivo de categoría, la consulta recorre 2,204 filas indexadas pero materializa solo las 3 elegibles y el lookahead; las 3 filas legacy no indexables se consideran por el fallback. Esto deja explícitos filas recorridas frente a materializadas y no atribuye porcentajes. La prueba verifica que registros visibles en BASE sigan apareciendo y que el cursor determinista `(createdAt,id)` no omita ni duplique empates.

No se modificó el esquema IndexedDB ni se asignaron timestamps históricos. La lectura de lotes en POS reemplaza la consulta previa por producto (`Promise.all` + `equals(productId)`) con `anyOf(productIds)`, verificado en código y en los asserts de consultas agrupadas. No se reporta porcentaje de mejora.

## Archivos implementados

- Autoridad y persistencia: `src/services/auth/productInventoryAuthority.js`; `src/services/inventory/inventoryEntryService.js`; `src/services/pharmacy/activeIngredientRepository.js`; `src/services/pharmacy/laboratoryRepository.js`.
- Catálogo Cloud/Local: `src/services/products/productRepository.js`, `productLocalRepository.js`, `productCloudRepository.js`, `productLocalCatalogRecovery.js`, `productMigrationService.js`, `productSyncHandler.js`, `productCategoryCloudGate.js`, `productIndividualRecoveryService.js` y `productMapper.js`; fixture PostgreSQL descartable `scripts/supabase/catalog_recovery_pg_regression.py` alineado al serializer F02 vigente.
- Variantes, lotes y elegibilidad: `src/services/products/productDomainPolicy.js`, `commercialVariants.js`, `apparelSku.js`, `productBatchSummary.js`, `productMenuEligibility.js`, `productCatalogQueryService.js`, `productExpirationDateCorrectionCloudSync.js` y `productExpirationWasteCloudRepository.js`.
- Superficies y alias: `src/hooks/useFeatureConfig.js`; componentes de formularios y lotes bajo `src/components/products/`; `src/store/useInventoryCatalogStore.js`, `src/store/usePosCatalogStore.js`; `src/utils/businessType.js`.
- Cierre PROD-06—10: `src/services/products/productRepository.js`, `productLocalRepository.js`, `productCloudRepository.js`, `productMapper.js`, `productSyncHandler.js`, `productCategoryCloudGate.js`, `productCatalogQueryService.js`, `src/services/db/index.js`, `src/services/inventory/inventoryEntryService.js`, `src/services/sync/syncOutboxService.js`, `posSyncOrchestrator.js`, `src/services/products/productDomainPolicy.js`, `apparelSku.js`, `commercialVariants.js`, los componentes de rubro/formulario/lote enumerados arriba, más pruebas focalizadas de autoridad, campos Cloud, atomicidad, ACK, rubro y paginación real IndexedDB.
- Los ajustes al `usePosSearch.f04`, `useTableManagement.cloudReservations.integration` y `activeIngredientRepository` actualizan expectativas o fixtures de prueba para que representen las lecturas agrupadas y los contratos de contexto/tablas actuales; no rebajan protecciones productivas.

## Validación ejecutada

Las suites focalizadas se solapan; sus conteos no se suman como una única suite. Las filas históricas siguientes proceden de validaciones de la primera fase del PR; la tabla posterior muestra los checks repetidos sobre este cierre.

| Alcance | Resultado |
|---|---|
| Política de rubros, formulario, lotes, alias y capacidades locales | 7 archivos, 158 pruebas aprobadas. |
| Autoridad, inventario, farmacia, repositorios, sync, reader/query, recuperación y categorías | 30 archivos, 328 pruebas aprobadas y 1 omitida. |
| Batch, paginación POS, Ecommerce y flujo de ventas de variantes | 15 archivos, 175 pruebas aprobadas. |
| Lista de Productos, recepción farmacéutica desde la tarjeta y guardado de categoría | 3 archivos, 143 pruebas aprobadas. |
| Paginación real IndexedDB y query service, incluido el fixture de 2,207 filas | 2 archivos, 25 pruebas aprobadas. |
| Proyección de movimiento de inventario entre dispositivos y aplicación a IndexedDB | 1 archivo, 1 prueba aprobada con sesión admin/Cloud y campos completos del serializer producto/lote F02 en el fixture. El RPC usa `private.pos_product_to_jsonb` y `private.pos_product_batch_to_jsonb`, que proyectan los campos completos. |
| Integración de apartados, movimiento de inventario entre dispositivos y cuatro flujos del orquestador (lifecycle, deferred read, outbox y realtime) | 6 archivos, 87 pruebas aprobadas en la repetición focalizada posterior al ajuste de fixture. La respuesta de catálogo usa los campos del serializer Cloud. |
| Contrato Supabase F02: Node | 15 subpruebas aprobadas. |
| Contrato F02 y flujos integrados de farmacia/backup/Ecommerce/sync | 19 archivos Vitest, 268 pruebas aprobadas y 1 omitida. |
| Arquitectura administrativa PWA (primera fase) | 20 pruebas aprobadas. |
| FIN01 Cloud Sync V2 | 7 pruebas de contrato aprobadas. |
| Farmacia F01 | 4 pruebas de contrato aprobadas. |
| Ecommerce reservas, proyección de stock y hold de fulfillment | 4 + 3 + 5 pruebas de contrato aprobadas. |
| ESLint para los archivos JS/JSX afectados y `git diff --check` | Sin errores. |
| Builds de la primera fase: `npm run build`, `npm run build:store` | Aprobados. |

### Verificación del cierre focalizado

| Check sobre el árbol de implementación de este cierre | Resultado |
|---|---|
| 13 suites focalizadas: autoridad durante preparación/imágenes, mappers y proyecciones, applyCloudCatalog/ACK/recibos, paginación IndexedDB, rubros, farmacia, reservas, POS agrupado y outbox | 195/195 pruebas aprobadas. |
| Arquitectura PWA, recuperación de rutas lazy, salida Vercel prebuilt, PWA/updater/offline y slice PWA (variables `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`, `LANZO_STORE_PWA_BUILD_REQUIRED=1`) | 17 archivos, 190/190 pruebas aprobadas. |
| ESLint de todos los JS/JSX afectados y `git diff --check` | Sin errores ni warnings. |
| `npm run build` | Aprobado; build equivalente al workflow `pwa-update-validation` con `VITE_SUPABASE_URL=https://update-qa.invalid` y clave pública sintética; postbuild verificó 28 recursos de inicio, 4 recursos bot y 27 dependencias estáticas. |
| `npm run build:store` | Aprobado. |
| `npm run build:store:vercel` | Aprobado; staging local equivalente `dist-store` (11 archivos)→`store/dist` (12 archivos), copias idénticas byte a byte y sin violaciones de cumplimiento. No se desplegó. |
| Contratos de compatibilidad FIN01 V2, Farmacia F01 y reservas/hold/proyección Ecommerce | 23/23 subpruebas Node aprobadas. |
| Integración de dos dispositivos para movimiento de inventario y pull | 1/1 prueba aprobada tras alinear su respuesta simulada al contrato completo del serializer Cloud; incluye receipt, pull y verifica que no se repitan escrituras. |
| Repetición de integración de apartados, movimiento de inventario y orquestador después del fallo del check enfocado | 6 archivos, 87/87 pruebas aprobadas; `layawaySync.integration` quedó en 6/6. |
| Reproducción de las 8 suites del artefacto de `c953134` más pruebas de PROD-07 | 10 archivos, **274 pruebas aprobadas y 1 omitida** en la repetición local actual. Incluye casos de versión nueva con campo omitido, `NULL` válido para producto legado no clasificado, `NULL` inválido en una clasificación farmacéutica confirmada, cero/false válidos y comparación de indicador omitido frente a `false` Cloud explícito. |
| `FREE Local Product Authority Validation` en `348a6af` | Todo el job aprobó, incluido recuperación PostgreSQL tras pérdida de respuesta, replay sin duplicados, contrato RBAC, lint y build. Confirma el fixture F02 corregido (`laboratory_id` + serializer vigente). |
| `Financial Checkout Recovery Acceptance` en `348a6af` | Los tres jobs (`local-integration`, `postgres-fixture`, `browser-offline-acceptance`) aprobaron. |
| `PWA update validation` y `HOTFIX Dexie Recovery Validation` en `348a6af` | Ambos checks aprobados. |
| `Shared Terminal Actor Runtime Validation` en `348a6af` | Run `49135716517`, artefacto `16687141177`; jobs aprobados. Suites completas repetidas: BASE 10,526/30/52 y candidato 10,604/30/52 (aprobadas/fallidas/omitidas); 38 firmas coincidentes y 0 regresiones nuevas. Las 8 pruebas focalizadas pasan 50/50 cada una. |
| `Shared Terminal Actor Scoped Storage Validation` en `348a6af` | Run `49135716471`, artefacto `16687286377`; aprobada: BASE y candidato repitieron las suites completas con las mismas 30 fallas preexistentes/52 omitidas; 38 firmas coincidentes y 0 nuevas. Ocho objetivos PublicStore/Ecommerce 50/50; prueba de doble envío 50/50; NEG-02/03 detectan las mutaciones deliberadas. BASE exacta `00575237`, candidato `348a6af`. |
| Comparación global `PR127` en `348a6af` | Aprobada: 45 firmas compartidas, 0 candidato-only, 0 targets estables nuevos, 0 cambios semánticos pendientes, 0 identidades sin resolver. Run `49135716531`, artefacto `16685508753`. |
| Contrato de Cloud para `requires_prescription` y laboratorio | Los serializers SQL verificados devuelven el valor nullable persistido y el `laboratory_id` nullable. Los mocks que convertían la ausencia de `requires_prescription` a `false` se cambiaron a `NULL`; el comparador Local/Cloud no infiere estado farmacéutico cuando falta evidencia. |
| ESLint de archivos afectados y `git diff --check` | Aprobados localmente tras PROD-07; ESLint afectado también aprobó en `FREE Local Product Authority Validation` para `348a6af`. |
| Builds del último árbol local | `npm run build`, `npm run build:store` y `npm run build:store:vercel` aprobados. El staging público registra 801,910 bytes en `dist-store`, 801,936 en `store/dist`; los archivos copiados son byte idénticos, compliance sin violaciones y no hubo despliegue. |
| Arquitectura PWA con builds requeridos | 22/22 pruebas aprobadas con `LANZO_ADMIN_PWA_BUILD_REQUIRED=1` y `LANZO_STORE_PWA_BUILD_REQUIRED=1`. |
| Presupuesto offline administrativo del build equivalente al workflow | 38 entradas únicas, **6,593,607 bytes** de **6,600,000**; margen **6,393 bytes**. Build con las dos variables `VITE_*` sintéticas del workflow y Node 24.22.3; arquitectura PWA 22/22 aprobada. La holgura es reducida y queda registrada; no se aumentó el presupuesto ni se atribuye reducción frente a builds no equivalentes. |

El postbuild encontró 0 archivos separados bajo los patrones de rutas Local principales; las rutas se sirven desde bundles iniciales/estáticos. Vite conserva warnings de patrones históricos `glob` sin archivos coincidentes, imports mixtos y chunks grandes; no se modificaron esos patrones, el presupuesto, lazy loading ni recursos offline.

La suite de navegador `node scripts/audit-admin-pwa.mjs` no completó por el chunk `AboutPage-*` ausente descrito arriba, un supuesto anterior a esta intervención y confirmado en BASE. No se restauró lazy loading ni se abrió preview desde el entorno. Supabase se verificó con contratos estáticos y evidencia de solo lectura ya disponible; no se requirió migración, consulta adicional ni escritura al proyecto productivo.

Las suites globales no se repitieron manualmente; se analizó el artefacto disponible y solo se reprodujeron los 39 tests candidato-only de `c953134`. El gate global actual se ejecutó automáticamente sobre `348a6af` y no detectó nuevas fallas candidato-only. No se cambiaron workflows, umbrales, referencias ni exclusiones. Deno permanece preexistente y fuera del alcance.

## QA diferencial para Nexo y Muse

1. **Nexo — Free Local:** validar permiso de Productos y permiso independiente de Inventario; alta/edición Local, categoría, lote, recepción documentada, stock total/comprometido/disponible y operación offline. Confirmar que no aparezca outbox Cloud para una escritura Local definitiva autorizada.
2. **Muse — Pro Cloud:** con datos QA existentes y sin crear movimientos, comparar el producto, lotes activos, versiones separadas, caducidad y resultados de POS. En entorno de prueba autorizado, comprobar desconexión con mutación pendiente, pull concurrente, ACK repetido y respuesta Cloud antigua. Verificar que una consulta fallida no muestre catálogo vacío.
3. Si se repite la discrepancia histórica, registrar tenant, dispositivo/actor, versiones de producto y lote, idempotency key, estado outbox, cursor y resultado de recepción/venta; preservar los registros para revisión. No inferir causa solo por coincidencia visual.

## Riesgos residuales

- La causa del incidente histórico Muse sigue **INCONCLUSIVE** hasta disponer de una secuencia de operaciones y versiones que la pruebe.
- El auditor PWA interactivo existente no es ejecutable contra el output actual por su supuesto de chunk `AboutPage`; los checks de arquitectura, presupuesto y postbuild sí son evidencia disponible.
- No hubo Docker local ni ejecución live contra Supabase productivo. Las integraciones necesarias pasaron contra PostgreSQL aislado en GitHub; no se hicieron escrituras productivas. Los contratos Cloud, Ecommerce, FIN01 y farmacia se validaron con sus suites de compatibilidad.
- El build conserva warnings de glob y tamaño de bundle descritos arriba; este trabajo no aumenta el precache ni cambia la política offline.

## Cierre focalizado PROD-11 / PROD-12

**BASE productiva:** `00575237a63b401c9ba200c9b50f3493f2e1241f`

**HEAD auditado:** `b84f03d48a6715c6b068fc4e8a1d38cce1498f43`

**CI del HEAD auditado:** 27 aprobados, 1 omitido, 0 fallidos.

**HEAD de código validado para PROD-11/12:** `9588301702c632ed462b73a17d03267a2161f879`.

**Estado de CI del cierre:** **PASS — 7/7 workflows aprobados** en el HEAD de código indicado. El commit que registra este cierre cambia únicamente esta documentación.

| Hallazgo | Causa y resolución | Estado |
|---|---|---|
| PROD-11 — confirmación Cloud sin aplicación local recuperable | El outbox podía quedar `SYNCED` y `remoteConfirmed` con `localReconciliationPending`, mientras el pull protegía el registro y los flujos de recuperación rechazaban su `pendingOperationId`. Se agregó un recorrido de los mismos recibos/outbox confirmados, verificado por tenant, actor, licencia Cloud, entidad, idempotencia, versión y operación local. Lee una proyección Cloud completa mediante el reader autorizado y la aplica sin repetir el RPC. Recibos incompletos, contexto distinto, operación local posterior o evidencia de versión insuficiente permanecen para revisión. | **RESOLVED** |
| PROD-11 — categoría respondida como efectiva aunque su proyección quedó diferida | El gate ahora exige que la reconciliación local termine antes de presentar una categoría confirmada como aplicada. Una respuesta pendiente se informa como conciliación pendiente; no se reencola ni se reenvía. | **RESOLVED** |
| PROD-11 — recepción confirmada sin conciliación coherente de evento/producto/lote | La proyección de producto y lote, el evento de inventario y su recibo/outbox se resuelven dentro de la misma transacción IndexedDB. Si una entidad requerida falta, se difiere, se rechaza o contradice una operación local posterior, la transacción revierte y conserva el recibo. Una proyección local posterior solo se acepta si está sincronizada y su versión acredita que es más nueva. El movimiento Cloud no se repite. | **RESOLVED** |
| PROD-12 — cursor POS histórico vacío tratado como ausente | El validador descartaba `sortValue: ''`, valor que el propio cursor genera para `createdAt` ausente/nulo. Ahora diferencia cursor inexistente de cursor con fecha histórica vacía y exige un identificador válido. | **RESOLVED** |
| Observaciones CI en `097dcf06` — recibo simulado y lectura outbox del fixture cursor | PR127 y los dos gates actor detectaron nueve observaciones candidato-only en `productSyncHandler.cursorSafety.test.jsx`. Se reprodujeron localmente: el lector de recibos nuevos no estaba aislado en una suite de seguridad de cursor y los ACK simulados omitían `idempotency_key`, obligatoria por contrato. El fixture ahora stubbea únicamente la consulta de conciliación no cubierta por esa suite y conserva el contrato de recibo; el archivo pasa 13/13 y PR127 pasa con 0 candidato-only. | **RESOLVED** |

La conciliación Cloud se carga bajo demanda al entrar en una ruta autorizada online. No se incorporó al shell offline: el build conserva los recursos offline previos, y las mutaciones Cloud pendientes siguen esperando conectividad para su lectura/reconciliación.

### Evidencia de cierre

| Check | Resultado |
|---|---|
| Reproducción PROD-12 antes del arreglo | La navegación POS de `legacy-history` con páginas de 2 registros reiniciaba la paginación y vencía por loop; después del cambio recorre 6 registros exactamente una vez en 3 páginas y termina con `hasMore: false`. |
| Suites focalizadas de outbox, recuperación, gate de categoría, pull, recibo y paginación IndexedDB | 6 archivos: **126 aprobadas, 1 omitida**. Incluyen conciliación de categoría desde lectura Cloud completa sin RPC, operación local posterior preservada, producto/lote diferidos y conciliados en un segundo pull sin duplicar movimiento, tenant/actor ajenos rechazados, recibo incompleto protegido y filtro de outbox por tenant/estado. |
| Cursor de catálogo y recuperación programada | `productSyncHandler.cursorSafety.test.jsx`: **13/13 aprobadas** con el lector de recibos vacíos aislado y todos los ACK simulados asociados a su clave idempotente. `posSyncOrchestrator.realHandlers.test.js`: **19/19 aprobadas** después de esperar la llamada observable tras la importación dinámica de Cloud. |
| Arquitectura PWA y recuperación de rutas | 2 archivos, **26/26 aprobadas** con ambos builds requeridos y artefactos presentes. |
| ESLint de archivos afectados y `git diff --check` | Aprobados, sin errores. |
| Build administrativo equivalente al workflow | `npm run build` aprobado con Node 24.22.3, `VITE_SUPABASE_URL=https://update-qa.invalid` y `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key`. Postbuild: 28 recursos de inicio, 0 recursos de rutas Local dentro del shell, 4 recursos de bot y 27 dependencias estáticas verificadas. |
| Build de tienda | `npm run build:store` aprobado. |
| Presupuesto PWA comparable | BASE `b84f03d` bajo las mismas variables: 38 recursos, **6,593,607 bytes**. El build administrativo equivalente al workflow mide 38 recursos, **6,598,695 bytes** de 6,600,000; margen **1,305 bytes**. Los commits posteriores `097dcf06` y `95883017` solo tocaron fixtures de prueba, por lo que el árbol de aplicación medido es el mismo. El chunk online de conciliación no se precachea. No se cambió el presupuesto ni los patrones. |
| PR127 Global Comparison — run [49161438639](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438639), artefacto `16696084818` | **Aprobado**: 45 firmas exactas compartidas por referencia y candidato, 0 candidato-only, 0 fallos nuevos y 0 identidades semánticas pendientes. El artefacto del SHA intermedio `097dcf06` tenía 9 candidato-only; todas correspondían al fixture de cursor resuelto arriba. |
| Shared Terminal Actor Runtime — run [49161438659](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438659), artefacto `16696879194` | **Aprobado**: gate diferencial BASE/candidato; 400 repeticiones enfocadas del candidato y ninguna regresión bloqueante repetida. |
| Shared Terminal Actor Scoped Storage — run [49161438760](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438760), artefacto `16697826944` | **Aprobado**: gate diferencial BASE/candidato; los fallos candidatos restantes se reprodujeron en BASE o quedaron limpiados con evidencia focalizada. |
| FREE Local Product Authority — run [49161438611](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438611) | **Aprobado**. |
| Financial Checkout Recovery Acceptance — run [49161438716](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438716) | **Aprobado**, incluidos los jobs de integración local, fixture PostgreSQL y navegador offline. |
| PWA update validation — run [49161438650](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438650); HOTFIX Dexie Recovery Validation — run [49161438722](https://github.com/fdxruli/Lanzo-POS/actions/runs/49161438722) | Ambos **aprobados**. |

No hubo escrituras productivas, cambios de inventario, movimientos, migraciones ni nuevas consultas a Supabase. PRODUCT-CLOUD-CONSISTENCY-01 de Muse continúa **INCONCLUSIVE** con la evidencia previamente verificada; no se modificó ni se volvió a investigar. El margen de precache final es de 1,305 bytes y se mantiene como riesgo operativo a vigilar en builds posteriores.

## Cierre focalizado PROD-11A / PROD-11B

| Hallazgo | Causa y resolución | Estado |
|---|---|---|
| PROD-11A — recepción Cloud que crea un lote nuevo | La solicitud conserva `batchId: null` y su `requestHash`; la conciliación ahora obtiene el lote canónico del recibo confirmado, verifica identidad de producto, movimiento, recibo, lote solicitado/definitivo, versiones, clasificación farmacéutica y caducidad. Si el contrato requiere lote, la lectura Cloud debe incluirlo. Producto, lote, evento y outbox se aplican en una única transacción IndexedDB; el evento recibe el ID canónico solo al confirmar el conjunto. Una respuesta incompleta conserva el recibo pendiente y no reenvía el movimiento. | **RESOLVED** |
| PROD-11B — operación pendiente de otro actor | Un error de autorización de una operación ahora conserva esa fila y continúa con operaciones autorizadas, después de revalidar el contexto general. Los recibos confirmados permiten la restauración de la misma identidad estable de actor con permisos actuales, sin reasignar el origen ni relajar la generación para operaciones de otros actores. Un cambio de tenant, licencia o contexto general sigue abortando el recorrido. | **RESOLVED** |

### Validación PROD-11A / PROD-11B

- IndexedDB: suites de recuperación/conciliación, recepción de inventario, repositorio Cloud y handlers: **128 aprobadas, 1 omitida**. Incluyen aplicación inicial fallida, lectura sin lote, conciliación completa, preservación de `requestHash`, no reenvío/no movimiento duplicado, actor ajeno protegido, actor restaurado y detención al cambiar tenant.
- ESLint de archivos afectados y `git diff --check`: aprobados.
- `npm run build` con Node 24.22.3 y las variables sintéticas del workflow: aprobado; postbuild verificó 28 recursos iniciales y 27 dependencias estáticas del bot.
- `npm run build:store`: aprobado.
- Arquitectura PWA y recuperación de rutas con builds requeridos: **26/26 aprobadas**. Precache administrativo: 38 recursos, **6,598,695 / 6,600,000 bytes**, margen **1,305 bytes** (sin cambio frente a la medición comparable previa).
- GitHub Actions del nuevo HEAD: se ejecutan al publicar la actualización del PR; no se declara resultado antes de su finalización.

No hubo escrituras productivas ni migraciones. PROD-12 y las aprobaciones previas de PROD-06 a PROD-10 no se reabrieron.

## Cierre de hallazgos QA posteriores a PR #673 — PROD-13 a PROD-18

**Fecha de esta validación:** 2026-12-14.
**Repositorio:** `fdxruli/Lanzo-POS`.
**Rama correctiva:** `codex/arch-product-domain-qa-findings-01`.
**BASE productiva exacta:** `ea74d483c8fe6d35fe12c86d12769d6628596a30`.
**BASE anterior a PR #673:** `00575237a63b401c9ba200c9b50f3493f2e1241f`.
**HEAD aprobado de PR #673:** `600fe557ba9d1b4d3884a93cab00ce2764421a6d`.
**Deployment observado:** `dpl_4BsBdBDQE8Yx9MmsLTsNN99N9xD3`.
**HEAD de implementación validada:** `aedf5284b645e682dbcb315149c965e7e0a00466`.
**PR correctivo:** [#674](https://github.com/fdxruli/Lanzo-POS/pull/674), borrador; HEAD observado para CI `19e07cef43bebc1b50d3320845a0d89b3ca2318d`.
**Estado del cierre:** **PARTIAL**. Las correcciones de dominio pasan las pruebas focalizadas; el build administrativo sobrepasa el presupuesto PWA vigente y su prueba de arquitectura falla. El PR queda sujeto a revisión de ChatGPT, CI y QA diferencial; no se cierra el dominio.

| Hallazgo | Causa confirmada y resolución en esta rama | Estado |
|---|---|---|
| PROD-13 — alta/cancelación rompe React | `getPersistedProductRubro` recibía `null` explícito desde `productToEdit`; el default `{}` no cubría ese caso. El helper compartido ahora normaliza `null`/`undefined`. La navegación de Productos protege los cambios explícitos de pestaña frente a un efecto de URL obsoleto y descarta callbacks de borrador de un formulario desmontado. Pruebas de integración montan `ProductFormV2` real bajo Lanzo Local y Lanzo Nube y recorren alta, URL directa, edición, secciones farmacéuticas, cancelación limpia, descarte, retorno, nueva alta y restauración de borrador. | **RESOLVED en código; QA diferencial pendiente** |
| PROD-16 — edición farmacéutica incompleta | `ProductFormV2` resolvía el rubro activo con discriminadores persistidos mientras defaults, validación y payload podían reconocer evidencia histórica. El formulario, defaults, hook, validación y payload comparten `resolveProductFormRubro`, basado en `resolveEffectiveProductRubro`. La evidencia farmacéutica de producto recupera sus controles aunque el rubro falte o sea contradictorio; un producto indeterminado sigue protegido. El payload no escribe el rubro inferido ni borra metadatos contradictorios. Se preservan clasificación, receta, laboratorios, composición, presentación, caducidad, lotes, estado activo/inactivo y campos históricos no editables. | **RESOLVED en código; QA diferencial pendiente** |
| PROD-14 — procedencia de recepciones | El fallback antiguo rotulaba como “Pendiente de sincronizar” registros sin procedencia local acreditada. La nueva presentación separa guardado local, operación Cloud pendiente, confirmación Cloud, proyección local pendiente de conciliación, rechazo e indeterminado histórico. No modifica outbox, recibos ni estados. | **RESOLVED en código** |
| PROD-15 — resumen de lotes confuso | Las métricas de lotes activos se presentaban como inventario total. La tabla ahora acota los títulos a lotes registrados, distingue producto sin lotes y control requerido sin registros, advierte conciliaciones pendientes y señala diferencias producto/lotes sin imputar pérdidas. | **RESOLVED en código** |
| PROD-17 — vencidas contadas como vendibles | Productos y POS mostraban disponibilidad aritmética del producto padre. La lista reutiliza la consulta agrupada existente, y POS conserva el guard y FEFO existentes. Ambas superficies diferencian físico, comprometido, aritmético, vigente para venta, vencido y pendiente de verificación. Un producto estricto sin lotes o sin datos cargados no se presenta como agotado ni vendible; el guard sigue bloqueando productos sin lote vigente, fallos de lectura y vencimiento total. No se añade N+1 ni se cambia inventario. | **RESOLVED en código; QA diferencial pendiente** |
| PROD-18 — precio `$10` vs `$9.96` | La proyección productiva confirmada es `$9.96` en producto y lotes; ambas superficies usan formato de dos decimales. Pruebas sintéticas verifican `$9.96` en Productos/POS. La discrepancia observada no se reprodujo en código ni datos confirmados y no justifica cambiar precios o reglas globales. | **INCONCLUSIVE** |
| QA histórico RONDA | Se conserva `PRODUCT-CLOUD-CONSISTENCY-01` como **INCONCLUSIVE**. No se reabre la investigación ni se alteran producto, lote, stock o caducidad. | **INCONCLUSIVE** |

### Evidencia focalizada de esta rama

| Check | Resultado |
|---|---|
| Formularios/dominio y navegación real `ProductsPage.categorySave` | 4 archivos, **225/225 pruebas aprobadas**. Incluye montajes de formulario real con `null`/`undefined`, Lanzo Local/Nube, transición de edición/cancelación/reapertura y borrador. |
| Presentación de stock, recepciones, tablas y POS | 8 archivos, **143/143 pruebas aprobadas**. Incluye existencia mixta vigente/vencida, lote obligatorio sin registros, valor `$9.96`, selección y bloqueo en tarjeta POS. |
| Consultas de lotes, FEFO, selección de lotes y precio de tabla | 6 archivos, **45/45 pruebas aprobadas**. |
| ESLint de archivos JS/JSX afectados y `git diff --check` | Aprobados sin errores ni warnings después del último ajuste. |
| `npm run build` equivalente a `pwa-update-validation` | Build y postbuild aprobados con Node 24.22.3, `VITE_SUPABASE_URL=https://update-qa.invalid` y `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key`; verificó 28 recursos de inicio y 4 recursos/27 dependencias estáticas del bot. |
| `npm run build:store` | Aprobado. |
| Arquitectura PWA y recuperación de rutas | Recuperación de rutas aprobada. El archivo de arquitectura PWA reporta **23 aprobadas, 1 omitida y 1 fallida**: el presupuesto offline excedido. |
| Presupuesto PWA comparable | BASE productiva: 38 recursos, **6,598,695 / 6,600,000 bytes** (margen 1,305). Candidato: 38 recursos, **6,607,461 / 6,600,000 bytes** (exceso 7,461; aumento neto 8,766). Ambos builds usaron el mismo Node, Vite y variables sintéticas. Las diferencias de assets son `App-*.js` **+7,851**, `App-*.css` **+510**, `pharmacyComposition-*.js` **+403** y `useAppStore-*.js` **+2**. Una pasada adicional de Terser sobre el bundle compilado recuperó 904 bytes, insuficiente; no se adoptó un cambio global de compresión, no se amplió el límite y no se excluyeron recursos offline. |
| CI de PR #674 (snapshot consultado 2026-12-14 03:42 UTC) | `focused tests / RBAC contract / lint / build`: **success**; `local-integration`: **success**; `browser-offline-acceptance`: **success**; `updater`: **failure** únicamente por la aserción PWA `6,607,461 > 6,600,000`; `postgres-fixture` y `compare-global-suite`: **in progress**. Vercel Preview Comments: **success**. No se repitieron manualmente las suites globales. El criterio de presupuesto/CI no se cumple. |

No hubo escrituras productivas, ventas, dispensaciones, recepciones, ajustes, migraciones, borrado de IndexedDB/caché, cambios de licencias/rubros/permisos ni nueva investigación de RONDA. No se ejecutó QA manual general de Nexo/Muse desde Codex.

### Checklist breve para QA diferencial posterior

1. En Lanzo Local y Lanzo Nube, abrir Productos → Agregar y `/productos?tab=add`; crear borrador sintético, expandir/cerrar campos farmacéuticos, cancelar limpio, descartar con confirmación, volver al catálogo, abrir de nuevo y restaurar solo el borrador legítimo.
2. Editar en entorno QA el fixture sintético `MUSE-POSTFAR MED IV A`: confirmar fracción IV, receta obligatoria, laboratorio/composición, presentación, caducidad y lotes visibles; guardar una edición no comercial y comparar payload/estado original sin persistir rubro inferido ni eliminar metadata.
3. En entorno QA, inspeccionar `QA-CAD-MED-B`: distinguir 42 físicos/aritméticos de 24 vigentes y 18 vencidos; verificar selección FEFO de lote vigente y bloqueo cuando no haya lote válido. No hacer ventas ni dispensaciones productivas.
4. Revisar las recepciones históricas de QA650 y el producto sin lotes `Apósito flexible Nexo 0019`; confirmar textos respaldados por procedencia y que ausencia de lotes no se muestre como agotamiento.
5. Confirmar `$9.96` en Productos, POS y lotes con fixture sintético; mantener PROD-18 como inconcluso si QA no reproduce la discrepancia. Mantener RONDA intacto.

### Auditoría residual — PR #674 / PWA-PRECACHE-BUDGET-02

**Fecha:** 2026-12-14. **PR:** [#674](https://github.com/fdxruli/Lanzo-POS/pull/674), abierto en borrador sobre `ea74d483c8fe6d35fe12c86d12769d6628596a30`.
**HEAD remoto auditado antes de esta actualización:** `f3dd3c758a418255f28dee483477d848e0c035c4`. Esta actualización incorpora PROD-17A y PROD-14A al mismo PR; el presupuesto PWA continúa como bloqueo obligatorio. No se fusiona ni se despliega.

| Hallazgo | Causa y corrección local | Estado |
|---|---|---|
| PROD-17A — alertas STRICT omitidas | Los retornos anticipados de POS cortaban la evaluación de caducidad próxima/stock bajo y Productos excluía los registros STRICT. POS y Productos ahora reutilizan una presentación compacta basada en el guard STRICT y el lote FEFO recomendado. Se conservan los datos físicos, comprometidos y aritméticos; los lotes vigentes y vencidos; avisos de caducidad próxima y stock bajo; bloqueo sin lote vigente; y advertencias de lectura/proyección pendiente sin convertir conteos incompletos en cero. | **RESOLVED en código; QA diferencial pendiente** |
| PROD-14A — conciliación local ocultada | La fila Cloud reemplazaba la fila Local de la misma operación. La combinación conserva identidad y datos confirmados por Cloud y traslada únicamente la advertencia local de conciliación a la vista combinada. Muestra confirmación completa cuando la evidencia local posterior indica conciliación terminada. No escribe recibos, outbox ni eventos y no reenvía operaciones. | **RESOLVED en código; QA diferencial pendiente** |
| PWA-PRECACHE-BUDGET-02 | Se consolidó la derivación de alertas STRICT y se redujeron estilos duplicados de estado. No se halló una dependencia grande duplicada que pudiera retirarse sin afectar la operación offline o el alcance autorizado. | **BLOCKED: excede el límite** |

**Validación del árbol local:** 4 archivos focalizados, **101/101 pruebas aprobadas** (POS `ProductCard`, Productos `ProductList`, historial integrado de recepciones y presentación de procedencia); ESLint de archivos afectados y `git diff --check` aprobados. El build administrativo equivalente usó Node **24.22.3**, Vite **7.3.7** y las variables sintéticas del workflow; build y postbuild aprobaron (28 recursos de inicio y 4 recursos/27 dependencias estáticas del bot). La arquitectura PWA/recuperación de rutas obtuvo **24/25**: la única falla es el presupuesto.

| Medición comparable | Bytes | Diferencia |
|---|---:|---:|
| BASE productiva | 6,598,695 / 6,600,000 | margen 1,305 |
| Candidato auditado antes de esta auditoría (`f3dd3c7`) | 6,607,461 / 6,600,000 | exceso 7,461; +8,766 frente a BASE |
| Árbol local tras PROD-17A/PROD-14A | 6,608,345 / 6,600,000 | **exceso 8,345; +9,650 frente a BASE** |

El bundle local conserva 38 recursos y sus recursos precargados completos. No se elevó el límite, no se cambiaron exclusiones/workflows, no se reintentó la pasada adicional de Terser, no se restauró AboutPage como chunk ni se alteró la distribución ES2015 de ZXing. La prueba de arquitectura confirma el bloqueo: `6608345 > 6600000`.

El perfil de sourcemap comparable de `App-*.js` confirma que el chunk crece **8,661 bytes** respecto de BASE. Los módulos de Productos/POS modificados explican **8,581 bytes** de ese delta: `ProductCard` +1,671, `ProductList` +1,299, `BatchTable` +1,139 y `strictExpirySaleGuards` +1,172, entre los principales. La compactación del helper compartido y de sus estilos redujo **335 bytes** frente a la primera medición local (6,608,680 → 6,608,345); el resultado aún supera en **884 bytes** el candidato auditado `f3dd3c7` y en **8,345 bytes** el límite. No se identificó duplicación de dependencia removible; recortar los módulos modificados para recuperar el déficit eliminaría las reglas o alertas que esta corrección debe conservar.

**CI remoto antes de esta actualización:** en `f3dd3c7`, PR #674 estaba abierto/en borrador; 6 checks reportados aprobados, `PWA update validation` fallido y ninguno pendiente. El push de este commit inicia la validación habitual del HEAD actualizado; el presupuesto medido localmente sigue excedido y es probable que el updater continúe bloqueando aceptación.

**Checklist diferencial tras resolver el bloqueo y actualizar el mismo PR:**

1. En Nexo Local/Nube, revisar ProductCard/ProductList con lote vigente próximo a caducar, stock bajo, 24 vigentes/18 vencidas, sin lote vigente y lectura/proyección pendiente. Confirmar que el lote vigente sigue seleccionable y que las unidades vencidas no lo están.
2. En entorno QA, abrir el historial con la misma recepción en Local y Cloud y `localReconciliationPending: true`; confirmar una sola fila Cloud con aviso local, y retirar el aviso solo después de registrar evidencia local de conciliación completada.
3. Confirmar montajes de ProductForm y edición farmacéutica previamente aprobados, sin escribir datos comerciales productivos.

**Dictamen de esta intervención: BLOCKED.** Los dos defectos de presentación están corregidos y se actualizan en el mismo PR, pero el presupuesto PWA sigue excedido. El dominio permanece abierto para revisión de ChatGPT y QA diferencial; no se fusiona ni se despliega.

### Autorización y validación de presupuesto — PWA-PRECACHE-BUDGET-02

El propietario autorizó el aumento acotado del presupuesto administrativo PWA de **6,600,000** a **6,650,000 bytes**: **50,000 bytes (0.758%)**. El precaché candidato comparable mide **6,608,345 bytes**, con **41,655 bytes** disponibles. La autorización cubre el crecimiento asociado a correcciones funcionales, seguridad farmacéutica, consistencia de inventario y preservación de alertas.

Se conserva `MAX_ADMIN_OFFLINE_JAVASCRIPT = 48`, el límite individual de **3 MiB**, el manifiesto completo de recursos offline y todas las auditorías/assertions de integridad. No se modificó código funcional, workflows, exclusiones ni configuración de compresión; no se hicieron más optimizaciones de tamaño. La evidencia funcional previamente aprobada se reutiliza. PROD-13–17A y PROD-14A conservan sus estados anteriores, y PROD-18 y QA RONDA siguen **INCONCLUSIVE**.

| Validación local | Resultado |
|---|---|
| Build administrativo comparable con Node 24.22.3, Vite 7.3.7 y variables sintéticas del workflow | **PASS** |
| Postbuild | **PASS**: 28 recursos de inicio; 4 recursos de bot y 27 dependencias estáticas |
| Arquitectura PWA (`LANZO_ADMIN_PWA_BUILD_REQUIRED=1`) | **PASS**: 20 pruebas aprobadas, 1 omitida |
| Medición del manifiesto generado | **38 recursos**, 6,608,345 / 6,650,000 bytes; margen 41,655; 30 archivos JavaScript |
| `git diff --check` | **PASS** |

La validación local ya no falla por presupuesto. **CI del commit de implementación `8f64908b27b44cf89a5e3f8df1b26e7a3f51abb0`: PASS.** `PWA update validation` (run `49301911726`), `PR127 Global Comparison` (`49301911769`), `HOTFIX Dexie Recovery Validation` (`49301911727`), `FREE Local Product Authority Validation` (`49301911770`), `Financial Checkout Recovery Acceptance` (`49301911743`) y Vercel Preview aprobaron. Los dos primeros intentos del updater encontraron un `403` temporal del mirror apt de Chromium; el tercer intento completó el browser acceptance y la arquitectura PWA sin fallos del presupuesto.

Las suites globales no se repitieron manualmente; la comparación global reportada fue ejecutada por CI. El registro documental de este addendum se publicará en el mismo PR y permitirá que CI verifique el HEAD final. No se escribieron datos productivos, no se ejecutaron migraciones y no se fusionó ni desplegó.

**Dictamen de la implementación validada en `8f64908b`: PASS.** El HEAD documental posterior queda sujeto a su validación automática final; PROD-18 y QA RONDA siguen INCONCLUSIVE y el cierre funcional previo no se reabre.

### PROD-14B — procedencia histórica vinculada a actor

**BASE productiva:** `3b77b65335d208d6b40c929c61355462a4731718` (deployment `dpl_DdRe3Y1oYq4j8Wf4F33W6rsuu7R3`). En la BASE histórica `00575237a63b401c9ba200c9b50f3493f2e1241f`, `localOnly` dependía de `isLegacyLocalOwnerProductInventoryAuthority`: una recepción Free podía quedar como `actor_bound` con outbox sin acreditar autoridad Cloud. La presentación equiparaba ese valor a `cloud_authoritative` pendiente. No se ha acreditado el contenido individual de QA650-01, -02 ni -03.

Se muestra **Procedencia histórica indeterminada** para `actor_bound` sin evidencia suficiente; `cloud_authoritative` pendiente conserva su etiqueta. Se mantienen los precedentes de rechazo, guardado local, confirmación y conciliación, así como la combinación por identidad de operación. El cambio solo afecta presentación; no modifica el servicio de recepción, datos, outbox, inventario ni autoridad. No se ejecutaron migraciones, sincronizaciones ni recuperaciones.

**Validación local:** procedencia e historial integrado **PASS 24/24**, incluida la conciliación de PROD-14A; ESLint de archivos modificados **PASS**. ESLint global **FAIL** con 164 errores y 157 advertencias en el árbol existente fuera de este alcance. Build administrativo con variables sintéticas del workflow y postbuild **PASS** (28 recursos de inicio; 4 del bot y 27 dependencias). Arquitectura PWA **PASS 24, 1 omitida**; precaché **38 recursos, 6,608,320 / 6,650,000 bytes**, margen **41,680**, 30 JavaScript. El build conserva advertencias de glob y tamaño de chunks. CI y QA manual quedan pendientes sobre el HEAD del PR.

**QA para Muse:** verificar un registro histórico `actor_bound` con documentación y sin evidencia Cloud como indeterminado; comprobar pendiente y confirmación Cloud acreditados, rechazo, guardado local y una sola fila combinada con conciliación pendiente hasta su resolución. No inferir el contenido de QA650-01, -02 o -03 ni generar operaciones productivas para estas comprobaciones.
