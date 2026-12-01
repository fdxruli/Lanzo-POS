# LOY-00.3 · Integridad comercial y financiera

**Cierre de activación del 1 de diciembre de 2026.** Los PR #614 a #617 completaron la activación de las migraciones `20261129143225`, `20261201110000` y `20261201145040`. El ledger productivo registró 375 versiones. El dictamen histórico de este informe describe el estado observado en su fecha de emisión. El cierre está documentado en [Migraciones canónicas de producción](../SUPABASE_CANONICAL_PRODUCTION_MIGRATIONS.md).


## Estado de esta intervención

- **Dictamen:** CONDITIONAL READY FOR MERGE — BLOCK 02. Los checks focalizados y los workflows aplicables pasaron; PR127 y el diferencial repetido de BASE/candidato no encontraron regresiones nuevas. La activación LOY-00.2 permanece pendiente por la condición operativa documentada.
- **BASE:** `919fa1b0544484b47d21e34e10a6676a2738479a` (`origin/main`, merge de PR #612).
- **HEAD de implementación validado:** `19fa57cba081bf50a92d21a85d2954a269207873`. El commit de cierre documental del mismo PR conserva intacto el código validado.
- **PR:** #613, abierto contra `main`; la rama incluye el cierre documental y permanece sin fusionar.
- **PR #612:** merged; su HEAD aprobado fue `9e01557dc71e8cea438e97946e97eca21fd6c10b`.
- **LOY-00.2:** `20261129143225` no aparece aplicada en el ledger productivo consultado. ACTIVATION PENDING: no se obtuvo evidencia de que todas las terminales que pueden despachar operaciones Cloud hayan cargado el frontend compatible ni evidencia local de D05/cliente B. No se aplicó esa migración ni ninguna migración posterior durante esta intervención.
- **Migración LOY-00.3:** `20261201110000_loy_00_3_sale_discount_reporting_allocation.sql` sigue sin aplicarse en producción. La transformación candidata se ejecutó completa en el fixture PostgreSQL 17 desechable y no cambió filas históricas, propiedad, grants ni privilegios efectivos.
- **Auditoría manual de Muse:** pendiente por instrucción. No se hizo aceptación física de terminal.

No se encontró AUD-PROD-01 en los destinos revisados. Las referencias de este informe son contratos LOY-00.1/00.2, PR #610–#612 y rutas/fixtures del repositorio. D05 y cliente B mantienen los identificadores y el estado PENDING LOCAL EVIDENCE, sin inferir equivalencias.

## Cierre residual de PR #613

La causa raíz fue que `getSaleLineRevenueAllocations()` devolvía `status: 'unknown'` junto con importes base, y algunos agregadores tomaban esos importes sin comprobar el estado. Así calculaban ingresos y márgenes por producto como confirmados aunque pudiera faltar la asignación de un descuento global. Además, la falta de campos históricos de descuento se interpretaba como descuento cero.

La corrección devuelve importes atribuidos nulos cuando la asignación es indeterminada y conserva la evidencia de cero explícito como conocida. `getSaleFinancialSnapshot()` concentra el contrato compartido: ingreso de venta registrado, estado de asignación, costo por partida, costo total y utilidad global. De este modo, una venta con total y costos capturados puede conservar utilidad global conciliada mientras sus márgenes por producto quedan incompletos. La incertidumbre de atribución no cuenta como costo ausente. Los agregados de descuento también quedan parciales si falta evidencia histórica del descuento; no se interpreta como cero. Si tampoco existe total registrado, el ingreso agregado queda marcado como parcial/desconocido; dashboard, analítica y Bot no presentan esa cifra como cero confirmado.

`financialStats` es la fuente compartida tanto para la actualización incremental como para la reconstrucción de caché y mantenimiento. Reportes por producto, Dashboard, Bot, analítica de rentabilidad y mapeadores distinguen atribución desconocida y costo desconocido. Cloud y el fallback Local conservan `line_total` registrado y exponen `attributed_line_total` por separado; producto, utilidad y margen quedan nulos cuando su total no se puede atribuir.

La verificación SQL aplicó el RPC candidato dentro de PostgreSQL 17 aislado usando datos sintéticos, el fixture y las protecciones farmacéuticas vigentes. El RPC conservó la firma `jsonb`, propietario, ACL y acceso efectivo (`anon=false`, `authenticated=false`, `service_role=true`); devolvió 9 filas. Comprobó reparto de `$10` como `$6/$4` (`$54/$36` netos; beneficios `$24/$26`), empate por residuo de un centavo, descuento desconocido con `line_total` original y rentabilidad incompleta, cero explícito, y costo desconocido con descuento distribuido. Los filtros por producto/categoría y cada página conservaron exactamente el importe de partida completo; se rechazaron permisos y negocio ajenos, y los registros anteriores al fixture quedaron sin cambios. No se tocó producción.

La PWA se construyó con las variables sintéticas del gate existente: 43 entradas precacheadas, 6,333,711 bytes frente al límite de 6,510,000 (176,289 bytes de margen) y 32 JavaScript frente al máximo 48. La auditoría verificó 31 recursos de arranque, 4 del Bot y 28 dependencias estáticas. Las 25 pruebas arquitectónicas pasaron con ambos builds obligatorios, incluido arranque offline, rutas Local/Free y aislamiento de tienda pública/QA; el build Store independiente pasó y no incorpora PWA. Los presupuestos no aumentaron.

## Resumen de implementación

1. El total autorizado y `abono + saldo` en checkout se cotejan por centavos, sin tolerancias monetarias de varios centavos. Los pagos Local inválidos o que no concuerdan se rechazan antes del commit. Se conserva la tolerancia existente para pequeñas variaciones de precio unitario; no se altera el precio comercial.
2. Las filas Local conservan el importe aplicado, el efectivo recibido y el cambio como valores separados. El cambio solo puede acompañar efectivo y debe cumplir `recibido = aplicado + cambio`. Una fila electrónica no crea cambio ni efectivo físico.
3. Local/Free comprueba el estado activo y no archivado en el snapshot local recién leído, incluso si el producto no controla stock. Un producto activo sin control de stock no se rechaza solo por estar en cero; las líneas con inventario controlado respetan su validación existente. Cloud deja esta comprobación al escritor PostgreSQL y no usa un estado Local posiblemente desactualizado como autoridad.
4. Costo cero solo se considera conocido cuando el snapshot aporta evidencia explícita de captura, como `inventoryCostTotal`, `costCapturedAtSale` o una procedencia registrada de recepción/lote/catálogo en la autoridad Local. Una etiqueta genérica `inventory_movement` sin evidencia de captura no convierte un cero en conocido. Un cero legado sin esa evidencia permanece desconocido. `inventoryCostTotal` es el costo total de la partida capturado del movimiento; no se multiplica otra vez por cantidad. Falta de costo queda desconocida, incluso si el catálogo actual muestra otro valor. `inventoryFlow` conserva nulo y la fuente del costo al reservar lotes.
5. Los descuentos globales se atribuyen por partida para estadísticas y margen con aritmética de centavos, prorrateo proporcional al importe de partida después del descuento individual, mayores restos y desempate estable por ID de línea. La suma coincide con el descuento global cuando el snapshot concilia. La falta de evidencia no se interpreta como cero; en esos casos los importes atribuidos quedan desconocidos. No se distribuyen impuestos, envío ni cargos ajenos al importe de mercancía.
6. El reporte de utilidad Local no presenta utilidad por partida cuando el historial no permite separar el descuento global. El RPC Cloud conserva `line_total` original, agrega `sale_discount_allocated`, `attributed_line_total` y `discount_allocation_status`, y se ejecutó en fixture aislado; el estado de utilidad se vuelve incompleto ante evidencia insuficiente. Producción no se modificó.
7. No se cambió el motor de recuperaciones FIN01 ni se creó una segunda autoridad, bus, ledger de recompensas o fallback Local. Cloud continúa dependiendo del recibo original e idempotencia PostgreSQL; Local/Free de Dexie; Shadow replica hechos Local confirmados.

## Defectos demostrados y causa raíz

| Hallazgo | Causa raíz | Corrección | Evidencia y riesgo residual |
| --- | --- | --- | --- |
| Una línea obsoleta podía vender un producto inactivo sin control de stock | El checkout revalidaba precio desde el registro Local, pero no `isActive`/archivado; la validación de stock solo comprobaba estado para productos con requisitos de inventario. | La validación de precio Local rechaza un producto inactivo o archivado con independencia del seguimiento de stock. Cloud omite ese filtro local y conserva la validación autoritativa PostgreSQL. | Casos activos/inactivos/archivados y excepción Cloud en `priceSecurity.test.js`; productos activos no controlados conservan su configuración de venta. El writer Cloud mantiene su propia validación; no se probó una transacción remota. |
| Descuadre de total dentro de cinco a diez centavos | `priceSecurity` y `processSaleCore` tenían tolerancias de total distintas; un checkout desactualizado podía pasar hasta el commit Local. | Comparación exacta de centavos, manteniendo la regla vigente de precio unitario. | Pruebas `priceSecurity.test.js` y `processSaleCore.test.js`. Cloud mantiene el recálculo autoritativo SQL; no se cobró remotamente en esta intervención. |
| Breakdown de pago incompleto y cambio no trazable uniformemente | Validación Local no comprobaba que todas las filas explícitas fueran válidas y el snapshot no conservaba tender recibido/cambio en todas las rutas. | Rechazo antes del commit si la fuente explícita pierde filas o si aplicado/recibido/cambio no concuerdan; campos separados en el snapshot Local. | `processSaleCore.test.js`, `paymentMethodContract.test.js`, `cashLocalRepository.test.js`; dashboard rechaza diferencias por centavos. |
| Un centavo extra podía aparecer como pago completo en el dashboard | Resumen financiero permitía desviación `0.01` al conciliar una fila contra la venta. | Comparación entera por centavos y métrica incompleta ante discrepancia. | `dashboardFinancialSummary.test.js`. |
| Costos históricos no confiables | El reporte Local reutilizaba un predicado genérico que descartaba como desconocido un cero con evidencia de snapshot; la reserva de lote convertía costo ausente a cero y no preservaba su fuente; algunos agregados interpretaban `inventoryCostTotal` como costo unitario. | Cero solo es conocido con evidencia explícita del snapshot/movimiento; cero sin procedencia sigue desconocido para reportes y análisis. La reserva conserva costo nulo/registrado y su fuente; `inventoryCostTotal` se interpreta como total de partida; nunca se completa con el catálogo actual. | `financialPolicy.test.js`, `financialStats.test.js`, `inventoryFlow.test.js`, `inventoryEntryService.freeLocalAuthority.test.js`, suites de rentabilidad AI y reportes. Cero explícito de recepción probado como conocido; cero legado sin fuente probado como desconocido. No se reescribieron ventas ni costos históricos. |
| Margen por producto no conciliaba con descuento global | `line_total` contiene descuento individual, mientras el descuento global se guarda a nivel venta; algunos consumidores ignoraban `status: 'unknown'` y la ausencia de evidencia se asumía como cero. | Asignación desconocida produce importes atribuidos nulos; el total de venta y los costos se conservan de forma independiente; el RPC candidato añade campos de atribución sin reemplazar `line_total`. | Pruebas focalizadas y ejecución real del RPC candidato en PostgreSQL 17 aislado, con filtros, paginación, tenant, permisos y filas históricas comprobados. En producción el RPC permanece anterior hasta activar la migración después del merge. |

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
| LOY-00.3 `20261201110000` | RPC candidato ejecutado en PostgreSQL 17 desechable desde la definición/base de fixture y con su identidad, permisos y filas previas capturados. | La migración compatible se aplicó solo en esa base temporal. Producción no se modificó; aplicar requiere merge y verificación de definición/orden. |
| Migraciones posteriores | No requeridas por esta rama. | Ninguna aplicada. |

No se ejecutaron cargos, ventas, cambios de saldo, inventario, cancelaciones, cambios de caja ni DDL en producción. El DDL candidato y las filas de reporte sintéticas se ejecutaron exclusivamente en la base PostgreSQL desechable; no hubo escrituras remotas.

## Pruebas y gates

- **Vitest focalizado:** 114 pruebas aprobadas en 14 archivos para asignación conocida/desconocida, calidad de costos, utilidad global, consumidores de reporte, analítica, Bot, dashboard y conciliación incremental/reconstruida. No se repitieron las 195 pruebas anteriores.
- **Arquitectura PWA:** 25 pruebas aprobadas con los requisitos de build administrativo y Store habilitados; cubren presupuesto, arranque offline, rutas Local/Free, recursos públicos/QA excluidos y el build Store sin PWA.
- **Vitest completo local:** `npm run test:ci` se interrumpió después de más de ocho minutos, con fallos observados en suites de navegación, single-flight, stores, límite OSS y recuperación F012. La comparación PR127 completó las suites globales en candidato y BASE: 63 firmas exactas compartidas, cero candidato-only, cero cambios semánticos y cero identidades sin resolver. Las fallas compartidas no se reportan como resultado exitoso de esas pruebas ni como regresiones de este cambio.
- **Contrato SQL de migración:** 3 pruebas Node aprobadas; verifican hash/anchors, ausencia de DML histórico, mayor resto y campos aditivos.
- **Postgres:** ejecución completa del RPC candidato en fixture aislado PostgreSQL 17, incluida firma/ACL, forma JSON, asignación exacta, indeterminación, filtros, categoría, paginación, tenant, permisos e inmutabilidad de filas anteriores. El job de CI conserva la evidencia estructurada de la base sintética.
- **ESLint:** `npm run lint` global falla con 165 errores en archivos no modificados; targeted ESLint de todos los archivos fuente y tests de esta rama pasa sin errores.
- **Build POS:** `npm run build` pasa con configuración sintética equivalente al gate PWA. Workbox emite 43 entradas; la suma exacta del manifiesto es 6,333,711 bytes, 32 JavaScript, cero archivos ausentes y 176,289 bytes bajo el límite.
- **Build Store:** `npm run build:store` pasa.
- **Git:** `git diff --check` pasa; `package.json` parsea correctamente.
- **CI remoto del HEAD de implementación `19fa57cba081bf50a92d21a85d2954a269207873`:** todos los workflows y checks aplicables aprobaron, incluidos Financial Checkout Recovery, FREE Local Product Authority, HOTFIX Dexie, Customer Messaging, Store Git Runtime, Ecommerce Public Phase 4, Vercel, PWA update, PostgreSQL fixture, los tests focalizados y PR127. PR127 registró 63 firmas compartidas, cero candidato-only, cero cambios semánticos y cero identidades sin resolver.
- **Shared Terminal Actor Runtime:** las 50 repeticiones de cada uno de ocho casos PublicStore finalizaron; siete casos pasaron 50/50 en ambos refs, y el caso de navegación del borrador pasó 50/50 en candidato frente a 49/50 en BASE. Las dos repeticiones de `npm run test:ci` completaron en ambos refs y el diferencial pasó: BASE tuvo 9,468 aprobadas, 50 fallidas y 51 omitidas (9,569 totales); candidato tuvo 9,512 aprobadas, 49 fallidas y 51 omitidas (9,612 totales), idéntico en ambas repeticiones. Los comandos raw de ambas refs terminaron con código 1 debido a firmas de fallos ya reproducidas en BASE; el comparador no encontró regresiones semánticas candidato-only ni regresiones en tasa de falla.
- **Clasificación del fallo BASE-only en el alcance:** `financialStats.test.js` esperaba igualdad exacta con siete campos, aunque la salida ya contenía catorce por el contrato de calidad financiera. Se clasifica como fixture obsoleto (no como resultado positivo de la suite). La prueba se sustituyó por aserciones semánticas sobre costo ausente, costo cero capturado, descuento global, atribución desconocida y conciliación global. El diferencial registró cero observaciones candidato-only y cero identidades sin resolver. [Ejecución diferencial repetida](https://github.com/fdxruli/Lanzo-POS/actions/runs/46594736195) · [Estado de PR #613](https://github.com/fdxruli/Lanzo-POS/pull/613).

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
| TX-15 reportes con alcance equivalente | Agregados Local corregidos; RPC candidato ejecutado con mismo tenant, alcance, fechas y páginas sintéticas. | RPC productivo sigue anterior hasta activar la migración después del merge. |
| TX-16 costo desconocido/margen | Pruebas de cero capturado, cero legado sin procedencia, fuente genérica de movimiento no probatoria, costo desconocido, total de movimiento y margen por producto; validadores AI fail-closed. | Cubierto en JS y RPC candidato aislado; migración de reporte productiva pendiente. |
| TX-17 operaciones históricas | Lectura de snapshots sin catálogo actual y tests legacy existentes. | No se mutó historial productivo. |
| TX-18 Free, Local, Pro Cloud, Shadow | Tests focales y guardas previas no cambiadas; FREE Local, checkout Cloud, Dexie, Ecommerce, Messaging, Store, Vercel y PR127 aprobaron en el HEAD de implementación. | 63 firmas compartidas con BASE; 0 candidato-only, 0 cambios semánticos y 0 identidades sin resolver. Shadow Cloud cancel continúa bloqueado a Bloque 04. |

## PWA e impacto por modalidad

Los cambios de reportes/estadísticas reutilizan `financialPolicy` y no agregan dependencias ni recursos estáticos nuevos. La verificación equivalente al gate mide el precache del POS bajo 6,510,000 bytes y el límite de 48 JavaScript; no se aumentó el límite individual Workbox. Los tests arquitectónicos comprueban arranque administrativo offline, recursos esenciales, recursos públicos/QA fuera del precache y build Store sin PWA.

Local/Free ganan validación estricta de importes y tender, costo snapshot confiable y atribución de descuento en reportes. Cloud conserva autoridad PostgreSQL; el nuevo dato de atribución solo aparece tras aplicar el RPC después del merge. Shadow sigue como réplica Local y se mantiene excluido de compensación Cloud.

## Riesgo residual y aceptación de Muse

- Activación LOY-00.2 sigue pendiente de cobertura del build en terminales Cloud y de evidencia local de D05/cliente B. El merge #612 y el PASS de Vercel no acreditan los terminales.
- Migración de reporte LOY-00.3 sigue sin aplicar; por tanto el RPC productivo todavía no ofrece los campos atribuidos. La migración usa una ancla sobre definición observada y aborta ante drift. Aplicarla requiere que el PR esté fusionado y volver a comprobar definición/orden.
- Los writers de apartado, split, ecommerce y reversión parcial continúan excluidos hasta certificar sus contratos. No se decide elegibilidad futura ni regla fiscal.
- El RPC se ejecutó en PostgreSQL aislado con datos sintéticos; esto valida la transformación SQL y sus filtros/ACL, no una consulta ni escritura productiva. Las carreras de dos terminales/cierre no se ejecutaron de forma remota.
- Las pruebas manuales de Muse ocurren después del bloque de estabilización, no en este cierre.

Casos focalizados para Muse: (1) terminal Farmacia Cloud con descuento individual + global y lote; (2) efectivo con cambio y pago mixto que mantenga efectivo y pago electrónico separados; (3) cliente Cloud válido, invitado y cliente archivado sin mutar pedido protegido; (4) carrera de dos terminales por el mismo lote y por cierre de sesión; (5) respuesta perdida recuperando recibo FIN01 original; (6) cancelación Local/Cloud y repetición, con restauración vinculada y sin reclamo de reembolso externo; (7) costo de lote cero, desconocido y costo total de movimiento; (8) dos reportes del mismo negocio/periodo/estaciones que concilien neto, efectivo, electrónico, crédito y cancelación; (9) pruebas previas del Bloque 01 en D05/cliente B sin recrearlos; (10) arranque offline POS/Free/Local y Bot.

## Dependencias y preparación LOY-01

El Bloque 04 conserva la futura compensación Cloud de ventas Shadow replicadas y la admisión FIN01 v2 de Shadow. LOY-00.3 no implementa ninguna.

Preparación técnica futura: venta ordinaria Cloud identificada tras activar LOY-00.2; invitado sin identidad de cliente queda excluido de beneficios por cliente; Local/Free conserva IDs y snapshots; Shadow queda excluido al Bloque 04; crédito/abono y writers especiales requieren decisión contractual por modalidad. No se aprueban productos elegibles, puntos, porcentajes, canje, campañas, vigencias, membresías, impuestos ni acumulación por abono; quedan reservados para LOY-01.

**Dictamen:** CONDITIONAL READY FOR MERGE — BLOCK 02. Los checks focalizados, PostgreSQL aislado, PWA y workflows aplicables aprobaron; PR127 y el diferencial repetido no encontraron regresiones semánticas candidato-only. Los fallos de las suites completas se reprodujeron en BASE, con una única prueba de igualdad exacta obsoleta y BASE-only que quedó corregida por aserciones de contrato. La condición operativa exacta de activación LOY-00.2 queda registrada y no oculta un defecto funcional pendiente. No se ejecutó merge, migración productiva, despliegue ni aceptación final de Muse.
