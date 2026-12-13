# ARCH-PRODUCT-DOMAIN-01 — Aislamiento del dominio Productos e Inventario

## Identificación y dictamen

- Repositorio: `fdxruli/Lanzo-POS`.
- Rama: `codex/arch-product-domain-01`.
- BASE productiva: `00575237a63b401c9ba200c9b50f3493f2e1241f`.
- HEAD auditado por la revisión independiente: `0279a8f392b0d2c61ba63f488666140d726d5aba`.
- HEAD de implementación de producto validada: `44986d3e3152e679492a3904caa0727fff5b6b07`.
- HEAD de código/dominio: `44986d3e3152e679492a3904caa0727fff5b6b07`; HEAD de cierre incluye los fixtures y este informe, con SHA exacto en el PR #673.
- Workflow comparativo: referencia contractual `2f3457313b81f09937acab6fe4bac4399e79035f`; no sustituye a la BASE productiva indicada arriba.
- Estado general de este cierre: **PARTIAL hasta que terminen los checks del último HEAD del PR**. Las 195 pruebas focalizadas, los checks PWA, ESLint y los builds locales pasan. El comparador del HEAD auditado reportó 11 observaciones candidato-only; se identificaron y corrigieron sin relajar protecciones ni workflows. Una ejecución posterior detectó otro fixture de catálogo parcial; está corregido y requiere confirmación automática en el último HEAD.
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

Los 38 errores compartidos entre BASE y candidato se mantienen como fallos preexistentes en el artefacto; incluyen el fallo Deno (`Deno is not defined`), que permanece fuera del alcance. Los 8 objetivos de Ecommerce/BFCache del gate focalizado aprobaron 50/50 repeticiones en BASE y candidato. El gate debe volver a ejecutar sobre la actualización publicada; hasta recibir ese resultado, CI diferencial se clasifica **BLOCKED** y el dictamen general permanece **PARTIAL**.

En el primer check de `FREE Local Product Authority Validation` sobre `44986d3`, falló además `inventoryMovementDispatch.integration.test.jsx` porque el fixture inicial entregaba un producto Cloud versionado sin el contrato completo del serializer y la lectura local no lo proyectó. Las funciones backend `private.pos_product_to_jsonb` y `private.pos_product_batch_to_jsonb` incluyen esos campos (F02 añade `laboratory_id`); se completó el fixture y el test ahora pasa 1/1 localmente. Este hallazgo adicional queda **RESOLVED (fixture incompleto)**; el check de GitHub requiere rerun en el siguiente HEAD.

En la ejecución de `focused tests / RBAC contract / lint / build` sobre `129eb3a`, `layawaySync.integration.test.jsx` falló al no encontrar el producto con stock 20 después del pull. La respuesta simulada se generaba con `productToCloudPayload`, cuyo campo derivado `requires_prescription` queda `undefined` para un producto no farmacéutico; el serializer Cloud siempre emite `false`. Se alineó el fixture con `productToCloudPayload`/`batchToCloudPayload` más los campos de fila del serializer (`license_id`, `deleted_at`, versión y `requires_prescription: false`). El caso pasó 6/6 y la repetición conjunta de los seis archivos de sincronización/lectura pasó 87/87. Se clasifica **RESOLVED (fixture incompleto)**; queda pendiente el check automático sobre el nuevo HEAD.

## Rendimiento medido

El fixture IndexedDB representa 2,207 productos, con categorías, ingredientes, empates de timestamp, ids con diferencias de mayúsculas, campos `createdAt` ausentes/nulos y fechas legacy. BASE ejecutaba `MENU.toArray()` y materializaba las 2,207 filas antes de filtrar/paginar. En candidato, una página sin filtro de 50 recorre/materializa 51 filas (página + lookahead). Con filtro restrictivo de categoría, la consulta recorre 2,204 filas indexadas pero materializa solo las 3 elegibles y el lookahead; las 3 filas legacy no indexables se consideran por el fallback. Esto deja explícitos filas recorridas frente a materializadas y no atribuye porcentajes. La prueba verifica que registros visibles en BASE sigan apareciendo y que el cursor determinista `(createdAt,id)` no omita ni duplique empates.

No se modificó el esquema IndexedDB ni se asignaron timestamps históricos. La lectura de lotes en POS reemplaza la consulta previa por producto (`Promise.all` + `equals(productId)`) con `anyOf(productIds)`, verificado en código y en los asserts de consultas agrupadas. No se reporta porcentaje de mejora.

## Archivos implementados

- Autoridad y persistencia: `src/services/auth/productInventoryAuthority.js`; `src/services/inventory/inventoryEntryService.js`; `src/services/pharmacy/activeIngredientRepository.js`; `src/services/pharmacy/laboratoryRepository.js`.
- Catálogo Cloud/Local: `src/services/products/productRepository.js`, `productLocalRepository.js`, `productCloudRepository.js`, `productLocalCatalogRecovery.js`, `productMigrationService.js`, `productSyncHandler.js`, `productCategoryCloudGate.js`, `productIndividualRecoveryService.js` y `productMapper.js`.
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
| `npm run build` | Aprobado; postbuild verificó 26 recursos de inicio, 5 recursos bot y 26 dependencias estáticas. |
| `npm run build:store` | Aprobado. |
| `npm run build:store:vercel` | Aprobado; staging local equivalente `dist-store` (11 archivos)→`store/dist` (12 archivos), copias idénticas byte a byte y sin violaciones de cumplimiento. No se desplegó. |
| Contratos de compatibilidad FIN01 V2, Farmacia F01 y reservas/hold/proyección Ecommerce | 23/23 subpruebas Node aprobadas. |
| Integración de dos dispositivos para movimiento de inventario y pull | 1/1 prueba aprobada tras alinear su respuesta simulada al contrato completo del serializer Cloud; incluye receipt, pull y verifica que no se repitan escrituras. |
| Repetición de integración de apartados, movimiento de inventario y orquestador después del fallo del check enfocado | 6 archivos, 87/87 pruebas aprobadas; `layawaySync.integration` quedó en 6/6. |
| Presupuesto offline administrativo | 43 entradas únicas, **3,688,558 bytes** de **6,600,000**; margen **2,911,442 bytes**. Medido sobre el build final con Node 24.22.3 y el mismo procedimiento de `adminPwaArchitecture.test.js`; no se compara con builds no equivalentes. |

El postbuild encontró 0 archivos separados bajo los patrones de rutas Local principales; las rutas se sirven desde bundles iniciales/estáticos. Vite conserva warnings de patrones históricos `glob` sin archivos coincidentes y tamaño del bundle `useAppStore`; no se modificaron esos patrones, el presupuesto, lazy loading ni recursos offline.

La suite de navegador `node scripts/audit-admin-pwa.mjs` no completó por el chunk `AboutPage-*` ausente descrito arriba, un supuesto anterior a esta intervención y confirmado en BASE. No se restauró lazy loading ni se abrió preview desde el entorno. Supabase se verificó con contratos estáticos y evidencia de solo lectura ya disponible; no se requirió migración, consulta adicional ni escritura al proyecto productivo.

Las suites globales no se repitieron manualmente porque los artefactos BASE/candidato solicitados ya identificaban las observaciones. Se corrigieron solamente los dos asserts de consultas agrupadas, ocho esquemas de fixtures Dexie y un mock de autoridad. El estado final de los workflows automáticos del PR #673 se actualizará aquí después de su ejecución sobre el HEAD publicado; Deno permanece preexistente y fuera del alcance.

## QA diferencial para Nexo y Muse

1. **Nexo — Free Local:** validar permiso de Productos y permiso independiente de Inventario; alta/edición Local, categoría, lote, recepción documentada, stock total/comprometido/disponible y operación offline. Confirmar que no aparezca outbox Cloud para una escritura Local definitiva autorizada.
2. **Muse — Pro Cloud:** con datos QA existentes y sin crear movimientos, comparar el producto, lotes activos, versiones separadas, caducidad y resultados de POS. En entorno de prueba autorizado, comprobar desconexión con mutación pendiente, pull concurrente, ACK repetido y respuesta Cloud antigua. Verificar que una consulta fallida no muestre catálogo vacío.
3. Si se repite la discrepancia histórica, registrar tenant, dispositivo/actor, versiones de producto y lote, idempotency key, estado outbox, cursor y resultado de recepción/venta; preservar los registros para revisión. No inferir causa solo por coincidencia visual.

## Riesgos residuales

- La causa del incidente histórico Muse sigue **INCONCLUSIVE** hasta disponer de una secuencia de operaciones y versiones que la pruebe.
- El auditor PWA interactivo existente no es ejecutable contra el output actual por su supuesto de chunk `AboutPage`; los checks de arquitectura, presupuesto y postbuild sí son evidencia disponible.
- No hubo backend aislado/Docker para una ejecución live de Supabase. No se hicieron escrituras productivas; los contratos Cloud, Ecommerce, FIN01 y farmacia se validaron con sus suites de compatibilidad.
- El build conserva warnings de glob y tamaño de bundle descritos arriba; este trabajo no aumenta el precache ni cambia la política offline.
