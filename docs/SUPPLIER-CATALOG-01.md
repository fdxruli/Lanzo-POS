# SUPPLIER-CATALOG-01 — R1.1

## Dictamen

**NO-GO para cerrar la fundación.** Las siete correcciones auditadas pasan las regresiones locales y los recursos opcionales abren en Chromium offline. Faltan la aceptación de la superficie protegida con una sesión Pro/admin real, las pruebas responsive/accesibles indicadas y la comparación BASE/CANDIDATE del tráfico normal. El harness sintético también registró long tasks de hasta 523 ms a CPU 6x; requiere seguimiento en la UI real.

La rama `feat/supplier-catalog-01-local-foundation` conserva el R1 `7f6f5137` e integra `origin/main` `505a3e465bea290dc3804039bc669890b4f0bd74` (#771 Caja). El HEAD exacto y el estado de CI se reportan en PR #774 después del push.

## Contratos locales

- Dexie v37 agrega índices tenant-compound para leases y recuperación. v36 conserva los cuatro almacenes de la fundación: `suppliers`, `supplier_price_lists`, `supplier_price_offers` y `supplier_import_jobs`. No hay migración remota ni tabla de catálogo comercial.
- Una oferta se identifica por lista y fila de origen, y cada fila persistida conserva `importJobId`. Los índices cubren lista/fila, lista/código, código exacto y nombre normalizado. Las consultas de ofertas e historial son paginadas.
- Los importes se guardan como decimal canónico de texto. Código, presentación, moneda, promoción y precio mantienen evidencia y estados explícitos. `0`, ausente, desconocido, inválido y contradictorio no se colapsan. Los códigos de barras permanecen texto.
- Licencia Pro autoritativa, actor admin vigente, negocio/base/generación, dispositivo y sesión se validan en cada frontera. El job fija generación del actor además de la del tenant. El lease es tenant-wide y durable; otra pestaña/sesión no cancela trabajo vigente. Una preparación READY no se adopta desde otra autoridad.
- La publicación calcula un digest SHA-256 de evidencia canónica recorriendo únicamente el índice de la lista. En una transacción comprueba pertenencia, secuencia de filas, conteos, revisión, proveedor activo, lease y confirmación revisada antes de activar la lista. Si cambia una fila o se corrige un código, la revisión previa deja de valer hasta finalizar y revisar otra vez.
- Las tablas nuevas permanecen fuera de respaldos automáticos, recuperación Cloud, transferencias de catálogo y paquetes comerciales. Restauraciones ajenas no las limpian ni las copian. La migración Dexie es aditiva.

## Importación, vigencia y recuperación

- El Worker dedicado recibe `ArrayBuffer` transferido, valida mensajes por `jobId`/`requestId`, analiza CSV/XLSX y normaliza lotes de 200. No accede a Supabase, sesión ni Dexie; no hay fallback de parseo pesado en el hilo principal.
- Se conserva SheetJS CE 0.20.3 local, con integridad fijada por `package-lock.json`; no se usa CDN. PDF y XLS se rechazan. Los límites siguen siendo 10 MiB, 20.000 filas, 100 columnas, 1.200.000 celdas, 40 MiB expandidos ZIP, 300 entradas y 2.000 caracteres por campo.
- `N/A` en promoción y periodo queda como ausencia explícita de promoción y conserva el texto original. `N/A` junto con una fecha sí es contradictorio. Las fórmulas no se evalúan. Se conserva el resultado almacenado con evidencia para revisión, o se marca no disponible.
- Los códigos de moneda ISO y símbolos inequívocos se contrastan antes de aceptar una moneda: `USD €100` y `EUR £100` son contradictorios. `$` solo es contextual y se resuelve contra la moneda confirmada de la lista. No hay conversión.
- La vigencia general de lista y la de promoción son independientes; la fecha final es inclusiva en la zona del negocio. Una vigencia propuesta se confirma, los encabezados discordantes se marcan y los solapamientos requieren elección explícita. No se elige automáticamente el precio más reciente/barato.
- Fallos, cancelaciones, cuota agotada y recuperación no borran datos anteriores ni activan filas parciales. La lista publicada anterior permanece intacta.

## PWA y almacenamiento opcional

- Página, estilos y Worker se cargan bajo demanda. La preparación y la comprobación posterior consultan las entradas reales de `lanzo-admin-static-v1`; no confían en un booleano guardado. La comprobación ignora `Vary` solo para demostrar que existe una entrada; los fetches de script, estilo y Worker se verifican también cargándolos con su destino real.
- `isAdminStaticRequest` conserva el precaché obligatorio actual y permite como Worker opcional únicamente `supplierImport.worker-<hash>.js`. No se agregó Proveedores al precaché de arranque ni se amplió su presupuesto.
- Build POS limpio con las variables sintéticas de CI: **44 entradas únicas, 6.720.162 bytes / 6.725.000**, margen **4.838 bytes**, sin recursos declarados faltantes. El único Worker de arranque es `bot.worker-BFgw0Q46.js`. Assets de Proveedores fuera del arranque: `SupplierCatalogPage-CEhfBYj5.js`, `SupplierCatalogPage-BrXdasau.css` y `supplierImport.worker-B4Q0AcRQ.js`. `CashCloseReceiptDialog-CN2WDhnl.js` y `CashCloseReceiptDialog-B-vcGfo4.css` sí están presentes.
- `npm run build:store` pasó limpio. `dist-store` no contiene assets Supplier/Proveedores.

## RED/GREEN R1.1

La auditoría R1 reprodujo los casos RED. Los tests de regresión añadidos ejecutan GREEN:

1. Eliminar una oferta de READY hace que la publicación rechace conteos/evidencia incoherentes; la lista previa sigue publicada completa.
2. Corregir un código invalida READY y el digest de confirmación. Publicar sin finalizar otra vez se rechaza; una confirmación antigua no se reutiliza.
3. Una generación distinta del actor con el mismo actor/sesión se rechaza. También se rechaza la secuencia tenant A → B → A cuando vuelve con generación nueva.
4. Dos sesiones/admins del mismo tenant no interrumpen un lease vigente. READY ajeno no se adopta ni se recupera automáticamente; la recuperación espera inactividad acreditada.
5. Chromium 156 confirmó JS, CSS y Worker en Cache Storage y, tras cerrar/reabrir el mismo perfil offline, importó el módulo y Worker y leyó la oferta sintética durable `0000000000001` / `17.84`. No hubo errores de página ni requests externos.
6. Worker/reglas rechazan `USD €` y `EUR £` conservando evidencia; controles MXN, USD y EUR válidos pasan. `$` queda contextual.
7. La fila Farmalive `7509546039152;CREMA DENT COLGATE MFP 22 ML;18.20;N/A;N/A;17.84` queda válida con precio final `17.84`, sin inventar promoción ni fechas.

Pruebas locales del estado actual: importador/repositorio **22/22**; suite focal de proveedor, esquema/tenant, backups/restauración/transferencia, autoridad y finanzas **310/310**; arquitectura PWA/lazy routes **53/53**; comparador global PR #127 **29/29**. La corrida paralela inicial tuvo timeouts/fallos bajo carga; el benchmark de repositorio y la suite completa se repitieron de forma aislada/serial y pasaron.

## Rendimiento y evidencia pendiente

El artefacto reproducible [SUPPLIER-CATALOG-01-R11-CHROMIUM.json](reports/SUPPLIER-CATALOG-01-R11-CHROMIUM.json) carga el Worker real del build y usa filas sintéticas Farmalive `N/A/N/A`. Los seis escenarios clasificaron todas las filas como válidas. P95 caliente código/nombre, en ms:

| Filas | CPU 4x | CPU 6x |
| ---: | ---: | ---: |
| 1.967 | 18,0 / 40,7 | 25,1 / 43,9 |
| 10.000 | 24,0 / 90,3 | 37,8 / 134,5 |
| 20.000 | 41,0 / 37,0 | 56,8 / 198,4 |

Todas las búsquedas medidas quedaron bajo 200 ms; el P95 más cercano fue **198,4 ms** por nombre con 20.000 filas a 6x. El máximo de long task observado fue **364 ms** a 6x. Estas cifras miden un harness Chromium con Worker y Native IndexedDB sintético; no prueban la UI autenticada ni sustituyen el benchmark de móvil de baja capacidad. El primer query estuvo entre 1,6 y 7,9 ms. Tras reiniciar el perfil offline, el Worker también analizó y clasificó la fila Farmalive sintética: una fila válida, código `7509546039152`, precio final `17.84`, promoción `not_applicable`.

El test de repositorio real con fake-indexeddb ([SUPPLIER-CATALOG-01-R11-DEXIE.json](reports/SUPPLIER-CATALOG-01-R11-DEXIE.json)) publicó 1.967/1.967 ofertas válidas en diez lotes. Medió 19,58 s para revisar evidencia y 18,62 s para publicar; fake-indexeddb hace esos tiempos no representativos de Chromium/dispositivo y no se presentan como medición móvil.

No se consiguió una sesión autorizada Pro/admin para montar y revisar la superficie protegida. Quedan pendientes tamaños 320/360/390/1024/1280, temas claro/oscuro, teclado/enfoque, importación UI completa, perfil limpio no preparado con POS/Caja, capturas desktop/móvil y comparación BASE/CANDIDATE del tráfico normal de licencia/sincronización. Por eso no se declara GO.

## Ejecución reproducible

```sh
node scripts/qa/supplier-catalog/generate-fixtures.mjs /tmp/supplier-catalog-fixtures
SUPPLIER_QA_OUTPUT=docs/reports/SUPPLIER-CATALOG-01-R11-CHROMIUM.json node scripts/qa/supplier-catalog/r11-chromium-benchmark.mjs
SUPPLIER_BENCH_OUTPUT=docs/reports/SUPPLIER-CATALOG-01-R11-DEXIE.json npx vitest run --maxWorkers=1 src/services/suppliers/__tests__/supplierCatalogRepository.test.js
```

Comparador, favoritos, variaciones analíticas de precios, recordatorios y PDF quedan fuera de R1.1.
