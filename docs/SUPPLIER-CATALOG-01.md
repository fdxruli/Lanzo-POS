# SUPPLIER-CATALOG-01 — Fundación local

## Dictamen

La fase agrega un importador local de listas externas para Lanzo Pro. Las ofertas no se escriben en el catálogo, el inventario ni los costos del negocio. La ruta `/proveedores` queda disponible por URL directa, protegida y fuera del menú general. Esta entrega no implementa el comparador, favoritos, recordatorios ni lectura de PDF.

BASE revisada: `c32e717f2c773821a4216e1479ef8f6b181a1229` (`origin/main` al iniciar el trabajo). Rama: `feat/supplier-catalog-01-local-foundation`.

## Contratos locales

- Dexie versión 36 agrega `suppliers`, `supplier_price_lists`, `supplier_price_offers` y `supplier_import_jobs`. La actualización es aditiva. Las ofertas se identifican por lista y fila de origen, sin relacionarlas con menu, SKU, lote ni producto comercial.
- Índices cubren proveedor/estado/vigencia, proveedor/estado/fecha de importación, lista/fila, código exacto y nombre normalizado. Las consultas de ofertas e historial usan paginación indexada; la vista previa retiene hasta 50 filas por página y la revisión de preparación 50.
- Importes se almacenan como decimal canónico de texto, con `big.js` para interpretar cantidades. `valid`, `zero`, `absent`, `unknown` e `invalid` son estados diferentes. Los códigos siguen siendo texto; los códigos numéricos de Excel se marcan inciertos y una corrección necesita evidencia escrita.
- La política de acceso exige licencia Pro vigente según el estado autoritativo existente, autoridad local permitida por las reglas actuales, actor administrador y coincidencia de tenant, base, generación, dispositivo y sesión. Staff no queda habilitado. Cada operación de repositorio vincula la transacción al actor y vuelve a comprobar el contexto en las fronteras asíncronas.
- Las cuatro tablas nuevas son tenant-owned y quedan fuera de `BACKUP_TABLE_NAMES`, exportaciones automáticas y restauraciones. Las restauraciones solo limpian las tablas que el archivo de origen trae expresamente; las tablas de proveedores existentes no se copian ni se borran por una restauración ajena.

## Worker, límites y publicación

- `supplierImport.worker.js` se crea bajo demanda. No importa Supabase, sesión ni Dexie. El cliente transfiere el `ArrayBuffer`, valida `jobId` y `requestId`, y cancela terminando el worker. Si no puede iniciar, informa el error; no analiza en el hilo principal.
- Límites iniciales: 10 MiB, 20.000 filas, 100 columnas, 1.200.000 celdas, 40 MiB expandidos de ZIP, 300 entradas ZIP, 2.000 caracteres por campo y lotes de 200 filas. PDF y XLS se rechazan con mensaje explícito. No se evalúan fórmulas, macros ni vínculos externos; resultados guardados de fórmulas quedan marcados para revisión y fórmulas sin valor quedan desconocidas.
- CSV acepta UTF-8/BOM, coma o punto y coma y comillas. XLSX se analiza en el worker con SheetJS CE fijado a 0.20.3 desde la distribución oficial de SheetJS; `package-lock.json` fija URL e integridad `sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==`. El paquete declara Apache-2.0. El artefacto XLSX se empaqueta localmente, sin CDN en runtime.
- Un lease durable por tenant y dispositivo bloquea trabajos concurrentes entre pestañas. Cada lote se confirma en una transacción corta. El estado `staging` no es visible para consultas normales. Una preparación recuperable necesita conservar el mismo contexto; staging vencido se limpia por lotes y nunca se publica. Una falla o cancelación conserva intacta la versión publicada anterior.
- La publicación es una transacción final que cambia el estado de la lista y concluye el trabajo. Las listas solapadas requieren decisión explícita de conservar ambas o archivar una; una futura no sustituye a la vigente. Reimportar el mismo archivo con el mismo proveedor, mapeo y fechas usa una huella idempotente.
- Las promociones mantienen vigencia separada. La fecha final es inclusiva; periodos no acreditados quedan desconocidos. Diferencias entre fechas de promoción y lista se marcan para revisión. Los grupos con código, precio o presentación en conflicto se conservan y se marcan `conflictState: unresolved`; el contrato puro de utilidad los excluye de uso futuro hasta resolverlos.

## Almacenamiento y PWA

- Antes de importar se consulta `storageManager`. Un `QuotaExceededError` se muestra como falta de espacio; no se borran listas anteriores ni datos comerciales automáticamente. El binario fuente no se conserva.
- La ruta/página y SheetJS son carga diferida. El worker no está en el precaché inicial. `adminRuntimeCache` permite únicamente el asset hash del worker `supplierImport.worker-*.js` cuando se prepara en línea; no habilita workers genéricos. POS principal, Caja y Bot no dependen de estos recursos.
- Inventario del build local actual: **46 entradas, 3.909.198 bytes** frente al límite vigente de **6.725.000 bytes**; quedan 2.815.802 bytes. El único worker en el precaché de arranque es `bot.worker-BFgw0Q46.js` (57.400 bytes). Los chunks de Proveedores (`SupplierCatalogPage-Dtu_Xj3o.js`, `SupplierCatalogPage-CcWZOz_e.css`, `supplierImport.worker-BjGCDOXQ.js`) no están en el precaché inicial. No se cambió el presupuesto ni se retiraron recursos existentes.

## Verificación reproducible

Los datos son sintéticos; no incluyen archivos, precios ni identidades comerciales reales. Para generar muestras repetibles:

```sh
node scripts/qa/supplier-catalog/generate-fixtures.mjs /tmp/supplier-catalog-fixtures
```

Las muestras cubren 1.967 filas tanto en CSV como en XLSX, 10.000 y 20.000 filas en CSV, encabezado desplazado y celdas combinadas, importes formateados, es-MX, acentos, códigos con ceros, promoción ambigua, moneda contradictoria, código numérico XLSX y fórmula con/sin resultado.

### Correcciones R1 (D01–D08)

- **RED** en el HEAD anterior: 11 fallos focales reprodujeron publicación/cancelación destructiva, contexto de otra pestaña, huecos de staging, moneda contradictoria, mapeo Farmalive, sustitución de una lista vigente, promoción N/A y worker sin timeout/settlement de cancelación.
- **GREEN**: 40/40 pruebas en seis archivos de `src/services/suppliers/__tests__`. D01 hace atómica la carrera publicación/cancelación y protege cada lote de limpieza; D02 ata jobs al runtime de origen y permite solo la limpieza explícita de una preparación abandonada; D03 exige continuidad exacta y reconciliación durable antes de READY; D04 conserva evidencia de moneda; D05 prueba `barcode=0`, `description=1`, `listPrice=2`, `promotion=3`, `promotionPeriod=4`, `finalPrice=5`; D06 bloquea que una lista futura archive la vigente; D07 conserva N/A como `not_applicable` y deja periodos promocionales ambiguos como desconocidos; D08 cubre timeout desde construcción, cancelación durante lectura y retry tras error.
- Comparador global: `node --test scripts/ci/pr127-global-comparison.node-test.mjs`, 29/29 pruebas verdes. ESLint focal pasó.
- Regresión local de esquema/tenant: `databaseSchemaRegistration` y `tenantRuntimeRouter`, 66/66. Alcance de respaldos, restauración y transferencia de catálogo: 67/67.
- `npm run build` POS pasó y el postbuild verificó 29 assets de arranque y cero assets de rutas Local esenciales dentro de ese cierre. `npm run build:store` pasó; `dist-store` no contiene assets de Proveedores.
- PWA: el test focal de Proveedores confirma que el chunk y CSS de la vista y el worker se emiten, pero no entran al precaché de arranque. La suite de arquitectura queda en 50/51 porque falla el test de `CashCloseReceiptDialog` (asset esperado en el precaché, ausente en el build limpio); no se modificó Caja. Los otros 50 tests pasan.
- Inventario real del build POS actual: **46 entradas, 3.909.198 bytes** de **6.725.000**; quedan **2.815.802 bytes**. El único worker precargado es `bot.worker-BFgw0Q46.js` (57.400 bytes). `SupplierCatalogPage-Dtu_Xj3o.js`, `SupplierCatalogPage-CcWZOz_e.css` y `supplierImport.worker-BjGCDOXQ.js` quedan fuera. No se cambió el límite ni se retiraron assets existentes.

### Chromium y rendimiento

- Chromium `156.0.8078.79`, con solicitudes fuera de `127.0.0.1:4177` bloqueadas: cero orígenes externos observados en la prueba del Worker.
- CSV y XLSX con 1.967 ofertas sintéticas, encabezado en fila 5 y diez lotes de 200: **1.967/1.967 válidas** en ambos formatos. El primer registro conserva código `0000000000001`, precio de lista `52.50` como decimal exacto `52.5`, precio final `49.88` y promoción `3%`. El periodo `01 al 26` permanece como texto y vigencia promocional desconocida. CSV y XLSX midieron 150.512 y 125.844 bytes.
- En el pase headless anterior con la ruta real del repositorio Dexie, los P95 calientes de búsqueda por código/nombre fueron: CSV 4x 15,4/98,9 ms; XLSX 4x 18,6/55,6 ms; CSV 6x 28,2/92,1 ms; XLSX 6x 54,2/115,7 ms. Todos quedaron bajo 200 ms. Primera consulta: 12,2–39,2 ms; staging: 0,95–2,15 s; publicación: 24–143 ms. Los deltas observados de heap fueron −4,0, +35,5, −4,5 y −13,1 MB, sensibles a GC y no concluyentes; el máximo de long task fue 519 ms. La semilla de ese pase de repositorio quedó clasificada incompleta por usar un índice de precio equivocado, por lo que estos valores describen paginación y rendimiento, no la clasificación de ofertas. La clasificación válida queda cubierta por el pase Worker CSV/XLSX de arriba y las pruebas de repositorio.
- Prueba de dos páginas Chromium en la misma base: una pestaña no reanudó un job READY de otro runtime; la limpieza abandonada dejó cero ofertas y una publicación confirmada permaneció completa frente a una limpieza tardía.
- Sin pruebas manuales del módulo completo a 320/360/390/1024/1280 px, temas claro/oscuro, teclado/enfoque, reinicio offline con Service Worker ni capturas desktop/móvil. Tampoco se hizo comparación BASE/CANDIDATE del tráfico normal de licencia/sincronización.

## Límites pendientes

- La cobertura sintética no sustituye una prueba con un Excel real del proveedor ni un navegador móvil de capacidad limitada.
- CI observado para HEAD `5f85f6fe945fa7446ea4a7c73f9741d70e78ec17`: PWA update validation, POS boot in Chromium, License admin onboarding, Store Git Runtime Validation, Ecommerce Public Phase 4 Validation y HOTFIX Dexie Recovery Validation terminaron en verde. Al registrar este resultado seguían en curso PR127 Global Comparison, Shared Terminal Actor Runtime Validation, Shared Terminal Actor Scoped Storage Validation y Financial Checkout Recovery Acceptance. La arquitectura PWA local conserva el fallo de Caja descrito arriba.
- Un job READY de un runtime anterior no se puede reanudar tras recargar la pestaña; se ofrece limpieza segura y explícita. Esto mantiene D02: otro runtime no obtiene la autoridad de publicación.
- La importación permite publicar una versión incompleta tras revisión explícita, pero `usable=false` impide su uso comercial futuro. Conflictos se preservan como evidencia y quedan excluidos por el contrato puro de utilidad.
- Comparador, historial analítico de variaciones, favoritos, avisos de vencimiento y PDF quedan para fases posteriores.
