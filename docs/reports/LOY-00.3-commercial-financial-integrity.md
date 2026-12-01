# LOY-00.3 · Integridad comercial y financiera

## Estado de esta intervención

- **Dictamen:** CONDITIONAL READY FOR MERGE — BLOCK 02. Los gates automáticos aplicables al HEAD de implementación pasaron y no hay fallos nuevos frente al BASE. La activación LOY-00.2 permanece pendiente por la condición operativa documentada.
- **BASE:** `919fa1b0544484b47d21e34e10a6676a2738479a` (`origin/main`, merge de PR #612).
- **HEAD de implementación:** `2896ddd98f9132d7538a0a4eeb3c01e92887da88` (el informe y roadmap se consolidan en un commit documental posterior de este mismo PR).
- **PR:** #613, abierto contra `main`; la rama incluye el cierre documental y permanece sin fusionar.
- **PR #612:** merged; su HEAD aprobado fue `9e01557dc71e8cea438e97946e97eca21fd6c10b`.
- **LOY-00.2:** `20261129143225` no aparece aplicada en el ledger productivo consultado. ACTIVATION PENDING: no se obtuvo evidencia de que todas las terminales que pueden despachar operaciones Cloud hayan cargado el frontend compatible ni evidencia local de D05/cliente B. No se aplicó esa migración ni ninguna migración posterior durante esta intervención.
- **Migración LOY-00.3:** `20261201110000_loy_00_3_sale_discount_reporting_allocation.sql` preparada y cubierta por contrato estático; no aplicada. Modifica únicamente la definición del RPC de reporte bajo hash/anchors; no modifica filas, permisos ni datos históricos.
- **Auditoría manual de Muse:** pendiente por instrucción. No se hizo aceptación física de terminal.

No se encontró AUD-PROD-01 en los destinos revisados. Las referencias de este informe son contratos LOY-00.1/00.2, PR #610–#612 y rutas/fixtures del repositorio. D05 y cliente B mantienen los identificadores y el estado PENDING LOCAL EVIDENCE, sin inferir equivalencias.

## Resumen de implementación

1. El total autorizado y `abono + saldo` en checkout se cotejan por centavos, sin tolerancias monetarias de varios centavos. Los pagos Local inválidos o que no concuerdan se rechazan antes del commit. Se conserva la tolerancia existente para pequeñas variaciones de precio unitario; no se altera el precio comercial.
2. Las filas Local conservan el importe aplicado, el efectivo recibido y el cambio como valores separados. El cambio solo puede acompañar efectivo y debe cumplir `recibido = aplicado + cambio`. Una fila electrónica no crea cambio ni efectivo físico.
3. Local/Free comprueba el estado activo y no archivado en el snapshot local recién leído, incluso si el producto no controla stock. Un producto activo sin control de stock no se rechaza solo por estar en cero; las líneas con inventario controlado respetan su validación existente. Cloud deja esta comprobación al escritor PostgreSQL y no usa un estado Local posiblemente desactualizado como autoridad.
4. Costo cero solo se considera conocido cuando el snapshot aporta evidencia explícita de captura, como `inventoryCostTotal`, `costCapturedAtSale` o una procedencia registrada de recepción/lote/catálogo en la autoridad Local. Una etiqueta genérica `inventory_movement` sin evidencia de captura no convierte un cero en conocido. Un cero legado sin esa evidencia permanece desconocido. `inventoryCostTotal` es el costo total de la partida capturado del movimiento; no se multiplica otra vez por cantidad. Falta de costo queda desconocida, incluso si el catálogo actual muestra otro valor. `inventoryFlow` conserva nulo y la fuente del costo al reservar lotes.
5. Los descuentos globales se atribuyen por partida para estadísticas y margen con aritmética de centavos, prorrateo proporcional al importe de partida después del descuento individual, mayores restos y desempate estable por ID de línea. La suma coincide con el descuento global cuando el snapshot concilia. No se distribuyen impuestos, envío ni cargos ajenos al importe de mercancía.
6. El reporte de utilidad Local no presenta utilidad por partida cuando el historial no permite separar el descuento global. El RPC Cloud preparado conserva `line_total` original y agrega `sale_discount_allocated`, `attributed_line_total` y `discount_allocation_status`; el estado de utilidad se vuelve incompleto ante evidencia insuficiente.
7. No se cambió el motor de recuperaciones FIN01 ni se creó una segunda autoridad, bus, ledger de recompensas o fallback Local. Cloud continúa dependiendo del recibo original e idempotencia PostgreSQL; Local/Free de Dexie; Shadow replica hechos Local confirmados.

## Defectos demostrados y causa raíz

| Hallazgo | Causa raíz | Corrección | Evidencia y riesgo residual |
| --- | --- | --- | --- |
| Una línea obsoleta podía vender un producto inactivo sin control de stock | El checkout revalidaba precio desde el registro Local, pero no `isActive`/archivado; la validación de stock solo comprobaba estado para productos con requisitos de inventario. | La validación de precio Local rechaza un producto inactivo o archivado con independencia del seguimiento de stock. Cloud omite ese filtro local y conserva la validación autoritativa PostgreSQL. | Casos activos/inactivos/archivados y excepción Cloud en `priceSecurity.test.js`; productos activos no controlados conservan su configuración de venta. El writer Cloud mantiene su propia validación; no se probó una transacción remota. |
| Descuadre de total dentro de cinco a diez centavos | `priceSecurity` y `processSaleCore` tenían tolerancias de total distintas; un checkout desactualizado podía pasar hasta el commit Local. | Comparación exacta de centavos, manteniendo la regla vigente de precio unitario. | Pruebas `priceSecurity.test.js` y `processSaleCore.test.js`. Cloud mantiene el recálculo autoritativo SQL; no se cobró remotamente en esta intervención. |
| Breakdown de pago incompleto y cambio no trazable uniformemente | Validación Local no comprobaba que todas las filas explícitas fueran válidas y el snapshot no conservaba tender recibido/cambio en todas las rutas. | Rechazo antes del commit si la fuente explícita pierde filas o si aplicado/recibido/cambio no concuerdan; campos separados en el snapshot Local. | `processSaleCore.test.js`, `paymentMethodContract.test.js`, `cashLocalRepository.test.js`; dashboard rechaza diferencias por centavos. |
| Un centavo extra podía aparecer como pago completo en el dashboard | Resumen financiero permitía desviación `0.01` al conciliar una fila contra la venta. | Comparación entera por centavos y métrica incompleta ante discrepancia. | `dashboardFinancialSummary.test.js`. |
| Costos históricos no confiables | El reporte Local reutilizaba un predicado genérico que descartaba como desconocido un cero con evidencia de snapshot; la reserva de lote convertía costo ausente a cero y no preservaba su fuente; algunos agregados interpretaban `inventoryCostTotal` como costo unitario. | Cero solo es conocido con evidencia explícita del snapshot/movimiento; cero sin procedencia sigue desconocido para reportes y análisis. La reserva conserva costo nulo/registrado y su fuente; `inventoryCostTotal` se interpreta como total de partida; nunca se completa con el catálogo actual. | `financialPolicy.test.js`, `financialStats.test.js`, `inventoryFlow.test.js`, `inventoryEntryService.freeLocalAuthority.test.js`, suites de rentabilidad AI y reportes. Cero explícito de recepción probado como conocido; cero legado sin fuente probado como desconocido. No se reescribieron ventas ni costos históricos. |
| Margen por producto no conciliaba con descuento global | `line_total` contiene descuento individual, mientras el descuento global se guarda a nivel venta; la suma por producto lo omitía. | Atribución determinista para agregados Local; migración Cloud aditiva preparada; filas sin evidencia quedan incompletas. | Tests JS, contrato estático y consulta Postgres sintética de mayores restos. El RPC desplegado mantiene el contrato previo hasta aplicar la migración después del merge. |

## Matriz mínima de autoridad y escritores

| Operación / modalidad | Autoridad financiera | Inventario | Caja / crédito | Identidad / recibo | Límite y recuperación | Cancelación / cobertura |
| --- | --- | --- | --- | --- | --- | --- |
| Local y Free, venta POS ordinaria | IndexedDB por `executeSaleTransactionSafe` | Repositorio Local/Dexie y snapshots de lote | Repositorio Local de caja y ledger local según el writer | `saleId`, snapshot de líneas y recibo Local | Transacción Dexie y recuperación por identidad de venta; no se cambia con estos commits | `cancelSaleCore` local idempotente y restauración vinculada. Fixtures de commit/cancel y pruebas focalizadas. |
| Farmacia Pro Cloud, contado y mixto | PostgreSQL por `salesCloudCashierService` y RPC de checkout | Validación y deducción del writer Cloud, incluidos lote y movimiento | Solo efectivo aplicado entra a la sesión; tarjeta/transferencia separados | `saleId`/intención FIN01; cliente nulo para invitado o validado por negocio; recibo PostgreSQL | Claim, lease, idempotency key y recibo FIN01; resultado incierto no cambia a Local | `salesCloudCancellationService`/RPC Cloud vincula compensación y estado original. Se ejercita en fixtures de transporte, no en cobro productivo. |
| Crédito Cloud y abonos | Writer de crédito y ledger PostgreSQL; no se asume que sea idéntico al de contado | Según modalidad/escritor | Abono reduce ledger; solo el tender recibido aplicable afecta caja | Cliente canónico, sale ID y ledger charge/payment | Claves y ledger de crédito existentes; identidad protegida por LOY-00.2 | Reversión por el contrato de crédito existente. Abonos no son venta nueva ni decisión de puntos. |
| Shadow | Local es autoridad; Shadow solo replica | La réplica no vuelve a descontar inventario Cloud | No crea segundo movimiento financiero | Conserva identidad y recibo Local | Outbox inmutable y replay existente | No hay compensación Cloud de venta Shadow replicada en Bloque 02; queda en Bloque 04. |
| Apartados, split/división, ecommerce y devoluciones parciales | Writers separados con contratos propios | Se conserva la autoridad de cada writer | Límites de sesión y payment específicos | IDs/comprobantes varían por contrato | No se infiere el límite del checkout común | Excluidos de la preparación LOY-01 hasta certificar reversión, permisos e idempotencia por writer. |

La autoridad de la tabla identifica contratos del repo; los tests de transporte simulado no prueban una transacción productiva. La función Cloud nueva de reporte no cambia el writer de ventas ni el comprobante.

## Contrato monetario, inventario, pagos, caja y reversión

- Checkout rechaza totales, desgloses y saldo que no concuerdan a centavos. Total de venta, importe aplicado, tender recibido, cambio, saldo pendiente y reembolso permanecen como magnitudes distintas.
- Las líneas guardan cantidad, producto/variante, precio, descuento individual, `lineTotal`, lote/distribución cuando existe y relación con la venta. El descuento global se conserva a nivel venta; para métricas de mercancía se deriva la porción con centavos y orden de línea estable. No se usa catálogo actual para reconstruir precio o costo histórico.
- `inventoryCostTotal` es costo total de movimiento de la línea. Si algún componente de costo no tiene evidencia, el costo total de farmacia permanece `null`; costo cero requiere evidencia de recepción/captura, y cero legado sin fuente permanece desconocido. El writer Cloud FAR-001 ya deja `unit_cost` incompleto cuando al menos un movimiento de farmacia no aporta `total_cost`; la etiqueta genérica de fuente no basta para probar costo cero en el analizador AI. No se decide FIFO/FEFO aquí: se respeta selección y contrato vigente.
- La lectura del snapshot usa el `cashSessionId`, estación, dispositivo y actor originales. Los pagos electrónicos no se suman al efectivo físico. No se cambió cierre de caja ni se conciliaron sesiones diferentes.
- `cancelSaleCore` local y los writers Cloud existentes conservan recibo original, vínculo, permisos, inventario, caja y ledger conforme a su contrato. La repetición retorna la cancelación/recibo previo; la pérdida de respuesta no autoriza compensación paralela. El registro interno de reembolso no afirma una devolución por proveedor externo.
- No se modificaron grants/RLS/roles ni se hicieron escrituras remotas. La migración LOY-00.3 solo ajusta el resultado de lectura del reporte y está pendiente.

## Migración / producción

| Objeto | Estado observado | Acción de esta rama |
| --- | --- | --- |
| LOY-00.2 `20261129143225` | No registrada; el ledger consultado terminaba en `20261127054627`. La función objetivo coincidía con el hash/ancla protegidos de la migración. Vercel Production estaba READY en el commit de merge de #612, pero esto no prueba cobertura de todas las terminales. | No aplicada. Cobertura/build de terminales y evidencia D05/cliente B no disponibles. ACTIVATION PENDING. |
| LOY-00.3 `20261201110000` | RPC de reporte verificado read-only; columnas necesarias existen (`discount_total`, `discount_amount`, `line_total`) y los importes son `numeric`. | Migración compatible preparada; ancla por hash de la definición desplegada, chequeos de anchors y reemplazo transaccional de `CREATE OR REPLACE`. No ejecutada porque el PR no está fusionado. No modifica filas ni grants. |
| Migraciones posteriores | No requeridas por esta rama. | Ninguna aplicada. |

No se ejecutaron cargos, ventas, cambios de saldo, inventario, cancelaciones, cambios de caja, DDL ni escrituras remotas. La consulta Postgres de prueba fue solo una CTE sintética de lectura.

## Pruebas y gates

- **Vitest focalizado tras la corrección de procedencia de costos:** 195 pruebas aprobadas en 10 archivos, incluidos checkout, pagos, costo/snapshots, stock/lotes, rentabilidad AI fail-closed, reportes Local/Cloud y mapeadores. No representa un RPC real de producción.
- **Arquitectura PWA:** 19 pruebas aprobadas; build POS y Store pasan y las auditorías postbuild verifican 29 recursos de arranque y 5 assets más 27 dependencias del Bot offline.
- **Vitest completo local:** `npm run test:ci` se interrumpió después de más de ocho minutos, con fallos observados en suites de navegación, single-flight, stores, límite OSS y recuperación F012. La comparación PR127 sí completó las suites globales en candidato y BASE: 63 firmas exactas compartidas, cero candidato-only, cero cambios semánticos y cero identidades sin resolver. Las fallas compartidas no se reportan como resultado exitoso de esas pruebas ni como regresiones de este cambio.
- **Contrato SQL de migración:** 3 pruebas Node aprobadas; verifican hash/anchors, ausencia de DML histórico, mayor resto y campos aditivos.
- **Postgres:** consulta sintética read-only probó reparto `1¢` con empate por ID y reparto proporcional `60¢/40¢`; no ejecutó el RPC alterado.
- **ESLint:** `npm run lint` global falla con 165 errores en archivos no modificados; targeted ESLint de todos los archivos fuente y tests de esta rama pasa sin errores.
- **Build POS:** `npm run build` pasa. Workbox declara 48 entradas precacheadas (3520.34 KiB), incluidas 37 JavaScript; el presupuesto permanece en 6,510,000 bytes. Las auditorías postbuild verifican 29 recursos de arranque y 5 assets más 27 dependencias del Bot offline.
- **Build Store:** `npm run build:store` pasa.
- **Git:** `git diff --check` pasa; `package.json` parsea correctamente.
- **CI remoto en el HEAD de implementación `2896ddd9`:** aprobaron Financial Checkout Recovery (Postgres fixture, navegador offline y Local), FREE Local Product Authority, HOTFIX Dexie, Customer Messaging, Store Git Runtime, Ecommerce Public Phase 4, Vercel y PR127 Global Comparison. Este último ejecutó candidato y BASE y clasificó 63 firmas exactas compartidas, cero candidato-only, cero cambios semánticos y cero identidades sin resolver. Los workflows Shared Terminal Actor Runtime/Scoped Storage, Incident Recovery y PWA Update tienen filtros de rutas; sus rutas no cambiaron en esta rama, por lo que no se activaron ni se forzaron suites adicionales. No se modificaron filtros ni comparadores. [Estado actual de PR #613](https://github.com/fdxruli/Lanzo-POS/pull/613).

El build muestra avisos de dependencias/chunks de Rollup y globs Workbox sin coincidencia. Los gates locales de build y precache pasaron; no se cambió configuración ni presupuesto para silenciarlos.

## Cobertura de los casos TX

| Caso | Evidencia disponible en esta rama | Estado operativo |
| --- | --- | --- |
| TX-01 venta Cloud cash, cliente, descuento y lote | Contratos SQL existentes; pruebas locales de atribución/precio y fixtures Cloud. | Sin transacción remota ni aceptación de terminal. |
| TX-02 pago electrónico sin efectivo indebido | Contratos de writer/reportes; validación de pago y cambio Local. | Confirmar cobro/caja con CI y Muse. |
| TX-03 venta invitada | SQL fixture LOY-00.2 y checkout Local. | Migración y terminales aún pendientes. |
| TX-04 pago mixto/crédito | `paymentMethodContract`, ledger existente y tests Cloud con transporte simulado. | No se escribió crédito de QA en producción. |
| TX-05 inventario insuficiente sin parcialidad | Tests `inventoryFlow`; autoridad Cloud permanece en SQL. | Revisar gate Cloud. |
| TX-06 dos terminales consumen mismo stock/lote | Garantías RPC existentes revisadas en repo. | No se ejecutó carrera remota; Muse/CI debe cubrirla. |
| TX-07 respuesta perdida recupera recibo original | `salesCloudFinancialRetry.integration` simulado + Dexie lease/claim tests. | Sin caída/recuperación en terminal física. |
| TX-08/09 cancelación Cloud/Local | Pruebas `cancelSaleCore`, repositorio Cloud y restauración local existentes ejecutadas. | Sin cancelación productiva. |
| TX-10 cancelación repetida | Pruebas de idempotencia y contrato existente. | Validación manual queda pendiente. |
| TX-11/12 venta/cancelación concurrente con cierre | Repositorios de caja y límites transactionales revisados. | No se corrió carrera entre cajas en entorno remoto. |
| TX-13 actor/dispositivo/estación | ActorRuntime y campos de sesión existentes preservados; los workflows aplicables de sesión/recuperación pasaron. | Sin cambios de autoridad ni reasignación. |
| TX-14 permiso no autorizado | Grants/RLS no se tocaron; workflows y fixtures existentes de autoridad/permisos pasaron. | Gate remoto aprobado. |
| TX-15 reportes con alcance equivalente | Agregados Local corregidos; migración Cloud aditiva preparada. | RPC no aplicado ni comparado después del cambio. |
| TX-16 costo desconocido/margen | Pruebas de cero capturado, cero legado sin procedencia, fuente genérica de movimiento no probatoria, costo desconocido, total de movimiento y margen por producto; validadores AI fail-closed. | Cubierto local; SQL de reporte sin aplicar. |
| TX-17 operaciones históricas | Lectura de snapshots sin catálogo actual y tests legacy existentes. | No se mutó historial productivo. |
| TX-18 Free, Local, Pro Cloud, Shadow | Tests focales y guardas previas no cambiadas; FREE Local, checkout Cloud, Dexie, Ecommerce, Messaging, Store, Vercel y PR127 aprobaron en el HEAD de implementación. | 63 firmas compartidas con BASE; 0 candidato-only, 0 cambios semánticos y 0 identidades sin resolver. Shadow Cloud cancel continúa bloqueado a Bloque 04. |

## PWA e impacto por modalidad

Los cambios de reportes/estadísticas reutilizan `financialPolicy` y no agregan dependencias ni recursos estáticos nuevos. POS precache 48 entradas/3520.34 KiB (37 JavaScript), bajo 6,510,000 bytes y el límite de 48 archivos JS; no se aumentó el límite individual Workbox. Free/Local, Bot offline, escáner, rutas públicas, IndexedDB y actualizaciones no se tocaron. El build Store pasó.

Local/Free ganan validación estricta de importes y tender, costo snapshot confiable y atribución de descuento en reportes. Cloud conserva autoridad PostgreSQL; el nuevo dato de atribución solo aparece tras aplicar el RPC después del merge. Shadow sigue como réplica Local y se mantiene excluido de compensación Cloud.

## Riesgo residual y aceptación de Muse

- Activación LOY-00.2 sigue pendiente de cobertura del build en terminales Cloud y de evidencia local de D05/cliente B. El merge #612 y el PASS de Vercel no acreditan los terminales.
- Migración de reporte LOY-00.3 sigue sin aplicar; por tanto el RPC productivo todavía no ofrece los campos atribuidos. La migración usa una ancla sobre definición observada y aborta ante drift. Aplicarla requiere que el PR esté fusionado y volver a comprobar definición/orden.
- Los writers de apartado, split, ecommerce y reversión parcial continúan excluidos hasta certificar sus contratos. No se decide elegibilidad futura ni regla fiscal.
- La transacción PostgreSQL real y las carreras de dos terminales/cierre no se ejecutaron de forma remota. No se presentan mocks ni consulta SQL sintética como prueba de esas garantías.
- Las pruebas manuales de Muse ocurren después del bloque de estabilización, no en este cierre.

Casos focalizados para Muse: (1) terminal Farmacia Cloud con descuento individual + global y lote; (2) efectivo con cambio y pago mixto que mantenga efectivo y pago electrónico separados; (3) cliente Cloud válido, invitado y cliente archivado sin mutar pedido protegido; (4) carrera de dos terminales por el mismo lote y por cierre de sesión; (5) respuesta perdida recuperando recibo FIN01 original; (6) cancelación Local/Cloud y repetición, con restauración vinculada y sin reclamo de reembolso externo; (7) costo de lote cero, desconocido y costo total de movimiento; (8) dos reportes del mismo negocio/periodo/estaciones que concilien neto, efectivo, electrónico, crédito y cancelación; (9) pruebas previas del Bloque 01 en D05/cliente B sin recrearlos; (10) arranque offline POS/Free/Local y Bot.

## Dependencias y preparación LOY-01

El Bloque 04 conserva la futura compensación Cloud de ventas Shadow replicadas y la admisión FIN01 v2 de Shadow. LOY-00.3 no implementa ninguna.

Preparación técnica futura: venta ordinaria Cloud identificada tras activar LOY-00.2; invitado sin identidad de cliente queda excluido de beneficios por cliente; Local/Free conserva IDs y snapshots; Shadow queda excluido al Bloque 04; crédito/abono y writers especiales requieren decisión contractual por modalidad. No se aprueban productos elegibles, puntos, porcentajes, canje, campañas, vigencias, membresías, impuestos ni acumulación por abono; quedan reservados para LOY-01.

**Dictamen:** CONDITIONAL READY FOR MERGE — BLOCK 02. Los gates automáticos aplicables aprobaron en el HEAD de implementación; PR127 registró cero fallos exclusivos del candidato. La condición operativa exacta de activación LOY-00.2 queda registrada y no oculta un defecto funcional de esta rama. No se ejecutó merge, migración, despliegue ni aceptación final de Muse.
