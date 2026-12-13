# ARCH-PRODUCT-DOMAIN-01 — Aislamiento del dominio Productos e Inventario

## Identificación y dictamen

- Repositorio: `fdxruli/Lanzo-POS`.
- Rama: `codex/arch-product-domain-01`.
- BASE productiva: `00575237a63b401c9ba200c9b50f3493f2e1241f`.
- HEAD de código de producto: `ca29af575b8996c2ca5d6a976bc1ff4915ac6b83`.
- HEAD del ajuste de fixture para autenticación y proyección de dos dispositivos: `25fe163afa204f4f6ef9d28068745c4efffd0b83`.
- HEAD exacto de entrega: el SHA completo del único PR #673; el PR y su estado registran el valor tras cada actualización de esta rama.
- Estado general: **PARTIAL**. Las correcciones de Productos e Inventario pasan las pruebas focalizadas y ambos builds. El auditor PWA interactivo existente quedó bloqueado antes de abrir navegador porque requiere un chunk `AboutPage-*` que el build actual no genera. El estado de CI de GitHub se consulta al abrir el PR.
- Migraciones: ninguna.
- Datos productivos: ninguna escritura, ajuste, movimiento, backfill o reclasificación.

## Diagnóstico inicial

Se confirmó que algunas rutas usaban la ausencia de `mode.cloudEnabled` como señal suficiente para escribir de forma definitiva en Local. Esa condición no distinguía una licencia Free Local verificada de una sesión, clave o conjunto de capacidades Cloud indeterminado. También había respuestas de catálogo cuya proyección no compartía una protección uniforme de versiones por entidad; el producto y sus lotes no deben compararse con una única versión.

Las reglas de formulario y lotes normalizaban rubros en superficies distintas. Un negocio multirrubro podía aportar capacidades de un rubro que no correspondía al producto. Además, `General` explícito y un valor desconocido podían terminar en el mismo fallback.

Se confirmó el coste de materializar todo `MENU` para construir una página de inventario. La resolución de caducidad de lotes, en cambio, ya utilizaba una lectura indexada agrupada `anyOf(productId)`; no se reprodujo una consulta individual de lotes por producto en esa ruta.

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

- `applyCloudCatalog`, `applyCloudProduct` y `applyCloudBatch` pasan por una aplicación protegida. Las versiones de producto y lote se comparan solo con la versión de la misma entidad. Una respuesta vieja, parcial sin versión suficiente o de otro actor/tenant no sustituye una proyección acreditada más reciente.
- Se preservan ediciones/outbox pendientes, tombstones, reservas y conflictos para revisión. Un registro eliminado no reaparece por una respuesta tardía. Campo ausente no equivale a cero; el mapper conserva cantidades y metadatos presentes cuando Cloud entrega una proyección parcial.
- El pull y snapshot revalidan actor, permiso, autoridad y tenant antes de aplicar y antes de avanzar cursor. Si una proyección requerida queda diferida, el cursor no avanza. Los ACK conservan identidad de entidad e idempotencia; la confirmación de categoría y la actualización de su outbox ocurren en la misma transacción IndexedDB.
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
| Consulta N+1 de lotes en elegibilidad POS | **NOT REPRODUCED** | La ruta examinada ya hace una lectura agrupada indexada `anyOf`; la búsqueda de caducidad se limita al conjunto candidato. |
| Diferencias de métrica entre resumen de caducidad y FEFO POS | **EXPECTED BEHAVIOR** | El resumen es informativo; elegibilidad opera sobre lotes disponibles y receta. No se fuerza que ambas superficies muestren una métrica idéntica. |
| Incidente histórico PRODUCT-CLOUD-CONSISTENCY-01 en Muse | **INCONCLUSIVE** | La evidencia posterior coincide, pero no prueba la causa de la reducción ni descarta todos los periodos/actores. No se atribuye a caché, PWA o sincronización. |
| Auditor interactivo `audit-admin-pwa.mjs` | **BLOCKED** | El script termina antes de navegador porque exige `dist/assets/AboutPage-*.js`; el build contiene `AboutPage` en el bundle de `App` y no genera ese chunk. No se cambió el script ni se simuló un chunk. La suite PWA de arquitectura y los postbuild sí pasaron. |

## Rendimiento medido

El fixture IndexedDB representa 2,207 productos, con categorías, ingredientes, empates de timestamp y varias páginas. La implementación anterior llamaba `MENU.toArray()` antes de filtrar y paginar: materializaba los 2,207 registros del fixture. La consulta nueva recorre el índice existente `createdAt`, aplica cursor determinista `(createdAt,id)` y limita la lectura a página + lookahead. La prueba mide 51 filas recorridas/materializadas para una página de 50 y verifica que los empates de fecha atraviesen páginas sin duplicados ni omisiones.

No se modificó el esquema IndexedDB. La lectura de lotes en POS ya era una lectura indexada agrupada; no se reclama una mejora allí. No se reporta porcentaje de mejora.

## Archivos implementados

- Autoridad y persistencia: `src/services/auth/productInventoryAuthority.js`; `src/services/inventory/inventoryEntryService.js`; `src/services/pharmacy/activeIngredientRepository.js`; `src/services/pharmacy/laboratoryRepository.js`.
- Catálogo Cloud/Local: `src/services/products/productRepository.js`, `productLocalRepository.js`, `productCloudRepository.js`, `productLocalCatalogRecovery.js`, `productMigrationService.js`, `productSyncHandler.js`, `productCategoryCloudGate.js`, `productIndividualRecoveryService.js` y `productMapper.js`.
- Variantes, lotes y elegibilidad: `src/services/products/productDomainPolicy.js`, `commercialVariants.js`, `apparelSku.js`, `productBatchSummary.js`, `productMenuEligibility.js`, `productCatalogQueryService.js`, `productExpirationDateCorrectionCloudSync.js` y `productExpirationWasteCloudRepository.js`.
- Superficies y alias: `src/hooks/useFeatureConfig.js`; componentes de formularios y lotes bajo `src/components/products/`; `src/store/useInventoryCatalogStore.js`, `src/store/usePosCatalogStore.js`; `src/utils/businessType.js`.
- Se ampliaron pruebas focalizadas de autoridad, formularios, rubros, lotes, sincronización, recuperación, POS/Ecommerce y paginación IndexedDB. La lista y los SHA completos quedan en el diff e historial del único PR #673.

## Validación ejecutada

Las suites focalizadas se solapan; sus conteos no se suman como una única suite.

| Alcance | Resultado |
|---|---|
| Política de rubros, formulario, lotes, alias y capacidades locales | 7 archivos, 158 pruebas aprobadas. |
| Autoridad, inventario, farmacia, repositorios, sync, reader/query, recuperación y categorías | 30 archivos, 328 pruebas aprobadas y 1 omitida. |
| Batch, paginación POS, Ecommerce y flujo de ventas de variantes | 15 archivos, 175 pruebas aprobadas. |
| Lista de Productos, recepción farmacéutica desde la tarjeta y guardado de categoría | 3 archivos, 143 pruebas aprobadas. |
| Paginación real IndexedDB y query service, incluido el fixture de 2,207 filas | 2 archivos, 25 pruebas aprobadas. |
| Proyección de movimiento de inventario entre dispositivos y aplicación a IndexedDB | 1 archivo, 1 prueba aprobada después de representar inicio admin autenticado y autoridad Cloud en el fixture. |
| Sincronización de apartados, caja, lifecycle, deferred reads y outbox | 6 archivos, 120 pruebas aprobadas. El fixture autentica actor admin y marca la sesión lista antes de ejercer el pull Cloud. |
| Contrato Supabase F02: Node | 15 subpruebas aprobadas. |
| Contrato F02 y flujos integrados de farmacia/backup/Ecommerce/sync | 19 archivos Vitest, 268 pruebas aprobadas y 1 omitida. |
| Arquitectura administrativa PWA | 20 pruebas aprobadas. |
| FIN01 Cloud Sync V2 | 7 pruebas de contrato aprobadas. |
| Farmacia F01 | 4 pruebas de contrato aprobadas. |
| Ecommerce reservas, proyección de stock y hold de fulfillment | 4 + 3 + 5 pruebas de contrato aprobadas. |
| ESLint para los archivos JS/JSX afectados y `git diff --check` | Sin errores. |
| `npm run build` | Aprobado. Postbuild: 26 recursos de inicio y 5 recursos bot con 26 dependencias estáticas verificados. |
| `npm run build:store` | Aprobado. |

Build administrativo: el precache contiene 43 entradas y mide **3,671,572 bytes (3,585.52 KiB)** frente al límite sin cambios de **6,600,000 bytes**; margen medido: **2,928,428 bytes**. El postbuild encontró 0 archivos separados bajo los patrones de rutas Local principales; las rutas se sirven desde bundles iniciales/estáticos. Vite avisó que varios patrones históricos `glob` no coinciden y que el bundle `useAppStore` supera 1 MB. No se modificaron esos patrones, el presupuesto ni recursos offline.

La suite de navegador `node scripts/audit-admin-pwa.mjs` no completó por el chunk `AboutPage-*` ausente descrito arriba. No se abrió preview desde el entorno ni se contactó un servicio remoto. Supabase se verificó mediante contratos estáticos existentes; no se requirió migración ni lectura/escritura directa del proyecto productivo.

La primera ejecución de CI de PR #673 detectó dos huecos de fixtures: la proyección de inventario entre dos dispositivos no representaba admin autenticado; tras corregirlo, la siguiente ejecución alcanzó el bloque de sincronización de apartados y mostró que su fixture tampoco acreditaba `currentAdminUser` ni `appStatus: ready`. La barrera Cloud rechazó el pull de Productos, como debía bajo ese contexto indeterminado, y por eso la expectativa indirecta de movimiento en caja falló. Se actualizaron ambos fixtures para representar la sesión Cloud admin válida. El comando completo de CI de lifecycle, lecturas diferidas, outbox, realtime y apartados pasó localmente: 6 archivos, 120 pruebas. La integración de dos dispositivos también pasó: 1/1. Las ejecuciones BASE y candidato observacionales de GitHub seguían en curso al preparar esta actualización; el estado final se informa con los checks del HEAD exacto del PR #673.

## QA diferencial para Nexo y Muse

1. **Nexo — Free Local:** validar permiso de Productos y permiso independiente de Inventario; alta/edición Local, categoría, lote, recepción documentada, stock total/comprometido/disponible y operación offline. Confirmar que no aparezca outbox Cloud para una escritura Local definitiva autorizada.
2. **Muse — Pro Cloud:** con datos QA existentes y sin crear movimientos, comparar el producto, lotes activos, versiones separadas, caducidad y resultados de POS. En entorno de prueba autorizado, comprobar desconexión con mutación pendiente, pull concurrente, ACK repetido y respuesta Cloud antigua. Verificar que una consulta fallida no muestre catálogo vacío.
3. Si se repite la discrepancia histórica, registrar tenant, dispositivo/actor, versiones de producto y lote, idempotency key, estado outbox, cursor y resultado de recepción/venta; preservar los registros para revisión. No inferir causa solo por coincidencia visual.

## Riesgos residuales

- La causa del incidente histórico Muse sigue **INCONCLUSIVE** hasta disponer de una secuencia de operaciones y versiones que la pruebe.
- El auditor PWA interactivo existente no es ejecutable contra el output actual por su supuesto de chunk `AboutPage`; los checks de arquitectura, presupuesto y postbuild sí son evidencia disponible.
- No hubo backend aislado/Docker para una ejecución live de Supabase. No se hicieron escrituras productivas; los contratos Cloud, Ecommerce, FIN01 y farmacia se validaron con sus suites de compatibilidad.
- El build conserva warnings de glob y tamaño de bundle descritos arriba; este trabajo no aumenta el precache ni cambia la política offline.
