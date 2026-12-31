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
- Inventario medido: **6.715.585 bytes en 44 entradas** frente al límite vigente de **6.725.000 bytes**; quedan 9.415 bytes. El único worker en el precaché de arranque es `bot.worker-BFgw0Q46.js` (57.400 bytes). La vista (`SupplierCatalogPage-BhDkFdXx.js`, 61.184 bytes, y CSS de 7.523 bytes) y el worker de importación (`supplierImport.worker-05UI0TTr.js`, 374.712 bytes) no están en el precaché inicial. No se cambió el presupuesto ni se retiraron recursos existentes.

## Verificación reproducible

Los datos son sintéticos; no incluyen archivos, precios ni identidades comerciales reales. Para generar muestras repetibles:

```sh
node scripts/qa/supplier-catalog/generate-fixtures.mjs /tmp/supplier-catalog-fixtures
```

Las muestras cubren 1.967 filas tanto en CSV como en XLSX, 10.000 y 20.000 filas en CSV, encabezado desplazado y celdas combinadas, importes formateados, es-MX, acentos, códigos con ceros, promoción ambigua, moneda contradictoria, código numérico XLSX y fórmula con/sin resultado. El benchmark worker→Dexie mide 1.967 filas y registra fases en `/tmp/supplier-catalog-benchmark-final.json` cuando se define `SUPPLIER_BENCH_OUTPUT`.

**Resultados reproducibles observados en esta rama:**

- Vitest focal: 46 pruebas verdes en ocho archivos, incluidas las 3 pruebas del cliente worker, importación XLSX/CSV de 1.967 filas y paginación de historial.
- Comparador global: `node --test scripts/ci/pr127-global-comparison.node-test.mjs`, 29/29 pruebas verdes.
- Arquitectura PWA: 25/25 pruebas verdes. `npm run build` y las auditorías de postbuild pasaron con las variables de compilación locales `http://127.0.0.1:54321` y `local-build-only-placeholder`; el build no lanzó la app ni contactó un servicio remoto. Los avisos existentes de imports compartidos y patrones glob opcionales permanecen.
- `npm run build:store` pasó y su salida `dist-store` no contiene ruta, textos ni módulos de Proveedores.
- Benchmark worker→Dexie con 1.967 filas, Node y `fake-indexeddb`: lectura/generación 19,64 ms; análisis 85,16 ms; normalización 84,00 ms; staging 966,82 ms; resumen 1,27 ms; publicación 1,31 ms; primera consulta 1,17 ms; delta de heap 9.996.000 bytes; 10 lotes de 200 filas. Estos valores no representan Chromium ni un dispositivo móvil.
- No se ha medido todavía P95 en Chromium con ralentización 4x/6x, red del navegador, reinicio offline ni tamaños/temas/teclado en navegador real. No se generaron capturas desktop/móvil en esta sesión. No atribuir como verificadas las garantías de esos escenarios hasta correrlos.

## Límites pendientes

- La cobertura sintética no sustituye una prueba con un Excel real del proveedor ni un navegador móvil de capacidad limitada.
- La importación permite publicar una versión incompleta tras revisión explícita, pero `usable=false` impide su uso comercial futuro. Conflictos se preservan como evidencia y quedan excluidos por el contrato puro de utilidad.
- Comparador, historial analítico de variaciones, favoritos, avisos de vencimiento y PDF quedan para fases posteriores.
