# SUPPLIER-CATALOG-02 — estado R2

La actualización R2 de P1 y P2 está implementada en el draft #781. La acreditación de ofertas vuelve a ser atómica; los filtros, cursores y la invalidación de consultas pasan su suite focal. El dictamen de esta ronda permanece **NO-GO** porque las consultas durante publicación exceden 200 ms y los escenarios 10k/6× y 20k/6× todavía producen tareas largas. El detalle R2 con RED/GREEN, CSV/Worker, Chromium, PWA, offline y Store está en [SUPPLIER-CATALOG-02-R2](reports/SUPPLIER-CATALOG-02-R2.md).

**BASE/Main:** `7d6f1fe7e4bc52fe10f49740998e639daee6167a`. **HEAD de partida R2:** `3acfdb358dc4ef272ebaca2b216617ef9e162a2d`. El HEAD exacto publicado se mantiene en el cuerpo del PR #781. Main no avanzó durante la reanudación.

El informe R1 que sigue es histórico. R2 reemplaza su conclusión sobre la transacción de ofertas y complementa sus mediciones de rendimiento; conserva la auditoría comercial y el análisis diferencial de CI anterior.

# SUPPLIER-CATALOG-02 R1 — cierre técnico

**Dictamen: NO-GO para habilitarlo a negocios.** La auditoría comercial no encontró recomendaciones incorrectas y las correcciones focales pasan. Sin embargo, la experiencia aún rebasa el P95 de 200 ms y el máximo de tareas de 200 ms en recorridos reales de filtro, paginación y consulta durante importación. El PR #781 sigue en borrador.

## Base y alcance

- **BASE:** `7d6f1fe7e4bc52fe10f49740998e639daee6167a` (Main/PR1 #774). Main no avanzó durante esta ronda.
- **HEAD de implementación antes del cierre de evidencias:** `2aaaaccf4dbce9db468b4c0a9065d4f7db8cd1a9`.
- Commits focales de R1: `e1933486` reduce la contención de publicación y corrige la paginación global; `05a8fecc` evita renders por tecla y mide 20 muestras en cada modo; `c60b7a75` deja el campo móvil listo para descripciones y pasa a teclado numérico al reconocer códigos.
- La autoridad de actor, sesión, dispositivo y negocio, Dexie, digest y publicación atómica siguen siendo locales. No se agregaron tablas ni llamadas/sincronización de precios con Supabase.
- No hay vínculo con inventario comercial, POS, ventas, Caja, crédito, monedero o FIN01. Store no incluye Proveedores. No se implementó PDF/OCR ni compra automatizada.

## Auditoría comercial y seguridad

La comparación y sus reglas no cambiaron: la auditoría no encontró defecto comercial. El código de barras exacto y validado conserva ceros iniciales y es la identidad de comparación; descripciones parecidas no fusionan productos. Las presentaciones y monedas distintas se separan. Se compara el precio final acreditado, se conservan empates y solo se calcula ahorro entre ofertas comparables vigentes.

Se revisaron precio menor vencido, lista futura o sin vigencia confirmada, promoción vencida/futura/desconocida con lista vigente, precio final ausente, moneda contradictoria, oferta incompleta, coexistencia de versiones, varias ofertas del proveedor y límites de página. El historial archivado queda como antecedente. Las fechas finales son inclusivas en la zona horaria del negocio.

Las búsquedas y cambios de autoridad descartan respuestas obsoletas; una publicación en otra pestaña invalida la consulta. Favoritos y recientes usan una clave local por negocio/generación, base, dispositivo, actor y sesión. Los avisos se deduplican por proveedor/lista/versión y se recalculan al reabrir. El gate Pro/admin de PR1 sigue protegiendo navbar, ruta y operaciones. El navbar no carga el chunk ni el Worker ni hace lecturas adicionales.

## Correcciones RED/GREEN

- **Publicación y staging:** sobre BASE `2aaaacc`, 3 contratos quedaron RED (3 fallidos/68) al leer y calcular digest de ofertas dentro de transacciones `rw` largas. En Candidate las inspecciones pasan a transacciones read-only; los commits de metadatos son breves y vuelven a comprobar autoridad, lease, conteos, digest y revisión. La activación continúa atómica. Staging usa lotes de 100.
- **Paginación global:** RED 13/14. Con 40 ofertas en dos grupos de presentación/moneda, la página 1 anunciaba `1–30 de 40` pero montaba las 40 y perdía el límite global. GREEN 14/14 al cortar una ventana de 30 filas sobre todos los grupos; página 2 expone las 10 restantes. No se modificó la regla comercial.
- **Teclado móvil:** RED sobre `05a8fecc`, 14/15. El campo vacío iniciaba en `inputmode=numeric` y no permitía comenzar una descripción con teclado móvil. GREEN en `c60b7a75`, 15/15: vacío/texto usa `search`, código usa `numeric` y los ceros iniciales se conservan.
- **Suite focal final:** 11 archivos y 157 pruebas, 157 pasaron. Comando exacto y casos: [RED/GREEN](reports/SUPPLIER-CATALOG-02-R1-RED-GREEN.json).

## Rendimiento de consulta e interfaz

Chromium 156, 3 proveedores con 1.967, 10.000 o 20.000 ofertas cada uno, CPU 4×/6×. Antes/después usa 20 muestras por modo en todos los puntos y 10 muestras de repositorio. `UI` mide el recorrido visible; la consulta de repositorio mide IDB/procesamiento sin el tiempo de escritura humana. El evento de teclado a siguiente cuadro separa la entrada física del submit y el commit React.

| Ofertas/proveedor | CPU | Código UI P95 antes→después | Descripción submit P95 antes→después | Filtro máx. P95 antes→después | Página P95 antes→después | Comparación P95 antes→después | Tarea larga máx. antes→después | Pausa cuadro máx. antes→después |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.967 | 4× | 105.7→160.5 | 146.1→203.7 | 49.9→31.9 | 237.1→146.8 | 128.3→91.1 | 144→147 | 150→250 |
| 1.967 | 6× | 208.9→203.8 | 296.8→264.7 | 24.4→31.3 | 181.8→208.9 | 138.5→181.3 | 185→147 | 266.7→233.3 |
| 10.000 | 4× | 111.1→113.8 | 148.7→168.9 | 24.9→15.8 | 114.6→200.8 | 136.5→129.9 | 185→147 | 199.9→150 |
| 10.000 | 6× | 189.2→137.4 | 224.6→191.4 | 25.1→35.4 | 191.6→284.3 | 134.1→144.5 | 185→605 | 183.2→650 |
| 20.000 | 4× | 132.4→143.2 | 171.7→166.7 | 23.4→17.0 | 115.8→142.6 | 120.1→151.7 | 379→160 | 416.6→183.4 |
| 20.000 | 6× | 206.4→247.9 | 268.6→274.2 | 42.9→38.9 | 285.7→323.1 | 195.2→220.7 | 219→188 | 216.7→233.3 |

Después del ajuste, los P95 del repositorio de código/comparación/continuación descriptiva permanecen bajo 120 ms: 1.967/4× `49.9/39.3/28.8`, 1.967/6× `28.6/3.4/44.5`, 10k/4× `55.5/3.6/67.5`, 10k/6× `25.3/4.3/37.6`, 20k/4× `69.6/35.0/85.4` y 20k/6× `42.7/10.5/67.3`. El P95 del evento de teclado a cuadro fue 13.3–45.3 ms. Eso no resuelve los commits, paginación ni concurrencia que exceden el límite.

La instrumentación registró para 10k/6× un commit de `SupplierOfferExplorer` de 454.6 ms y una tarea larga de 605 ms después de restablecer un filtro; la petición individual más lenta de `supplier_price_offers` en esa corrida fue 30.6 ms. El máximo React no fue una espera IDB. El detector de GC no estuvo disponible en Chromium. El heap se guardó antes/después en los reportes brutos.

### Consulta durante análisis, staging y publicación

Matriz final con importación real por Worker de un cuarto proveedor, cinco consultas visibles por fase y cinco muestras de repositorio. El P95 de cinco muestras corresponde al máximo observado.

| Ofertas/proveedor | CPU | Código repo P95 | Continuación repo P95 | UI análisis P95 | UI staging P95 | UI publicación P95 | Tarea larga máx. | Pausa cuadro máx. | Transacción read-only de publicación |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.967 | 4× | 41.3 | 45.7 | 234.3 | 206.7 | 512.6 | 206 | 233.3 | 1.803 s |
| 1.967 | 6× | 74.3 | 97.2 | 279.5 | 314.8 | 519.6 | 315 | 316.7 | 1.206 s |
| 10.000 | 4× | 71.7 | 131.2 | 423.6 | 266.6 | 323.5 | 188 | 183.4 | 3.379 s |
| 10.000 | 6× | 40.8 | 82.5 | 539.9 | 386.2 | 596.5 | 189 | 200 | 4.414 s |
| 20.000 | 4× | 95.6 | 161.7 | 317.2 | 620.8 | 604.5 | 188 | 200 | 5.283 s |
| 20.000 | 6× | 84.9 | 45.6 | 569.0 | 447.6 | 701.9 | 277 | 316.7 | 8.187 s |

El Worker permanece separado del hilo principal y los mensajes se midieron aparte. Las peticiones individuales a ofertas tuvieron P95 de 29–56 ms y máximos de hasta 338 ms; la transacción read-only final de publicación llegó a 8.187 s en 20k/6×. No se cambió la integridad para acelerar. Los resultados detallados conservan request/transaction, mensajes Worker, Profiler, heap, tareas/cuadros y resultados comerciales: [UI antes](reports/SUPPLIER-CATALOG-02-R1-UI-PERFORMANCE-FINAL-PRODUCTION.json.gz), [UI después](reports/SUPPLIER-CATALOG-02-R1-UI-PERFORMANCE-AFTER-INPUT.json.gz), [comparación](reports/SUPPLIER-CATALOG-02-R1-UI-PERFORMANCE-COMPARISON.json), [Worker concurrente](reports/SUPPLIER-CATALOG-02-R1-WORKER-CONCURRENCY-AFTER-INPUT.json.gz).

**NO-GO:** el ajuste de entrada no normaliza todos los P95. La siguiente decisión debe perfilar el commit React tras cambiar/restablecer filtros y la ruta de renderizado durante publicación; solo después se justifica una optimización de render/planificación acotada que conserve consultas y publicación actuales. No se deben abrir más ciclos exploratorios sin una causa medida. No se declara Android físico: el equipo no estuvo disponible.

## PWA, offline, tráfico y pantallas

- **Workbox exacto:** BASE 44 recursos / 6.708.600 bytes; candidato final 44 / **6.709.148 bytes**, delta `+548`, margen **15.852** del presupuesto fijo `6.725.000`. Mismo perfil sintético de CI: `VITE_SUPABASE_URL=https://qa.invalid`, `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa`, `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`.
- `CashCloseReceiptDialog` JS/CSS sigue precargado (15.733/10.274 bytes); `bot.worker` de 57.400 bytes es el único Worker precargado. `SupplierCatalogPage` JS/CSS y `supplierImport.worker` son chunks opcionales fuera de Workbox.
- El build sin variables da 3.941.507 bytes (`−2.767.641`), pero cambia el grafo: `App` baja 2.896.194→653.248, `vendor_supabase` 192.013→1 y `vendor_charts` 312.668→36 bytes; no es una optimización comparable ni conserva el perfil offline. [Inventarios y comparación exactos](reports/SUPPLIER-CATALOG-02-PRECACHE.json).
- **Offline:** la preparación local permite buscar por código y descripción y publicar; al reiniciar, la consulta sigue disponible. El perfil limpio conserva POS/Caja y muestra “Proveedores no preparado”; sus chunks no se agregan al precaché obligatorio. Las solicitudes que fallan allí son recursos locales no preparados y el RPC sintético desconectado; `externalRequests` queda vacío. [Reporte](reports/SUPPLIER-CATALOG-02-R1-OFFLINE.json).
- **Tráfico de arranque:** BASE/Candidate, 55 solicitudes locales cada uno; cero requests externos, cero assets de Proveedores y ninguna ruta API nueva. [Comparación](reports/SUPPLIER-CATALOG-02-R1-TRAFFIC.json).
- **Experiencia visual:** Chromium Headless 156, 320/390/1440 px, claro/oscuro; 3 ofertas y recomendación correcta: Centro $19.00 vigente frente a Farmalive $17.84 vencido y Norte $20.00. No hay overflow a 320 px; foco visible y controles de 44 px. [Capturas y smoke](reports/SUPPLIER-CATALOG-02-VISUAL.json).
- **Store:** builds limpios pasan; `dist-store` 11 archivos/1.056.773 bytes, `store/dist` 12/1.056.799. Ningún output tiene assets o referencias a Proveedores. [Auditoría](reports/SUPPLIER-CATALOG-02-R1-STORE-ASSET-AUDIT-FINAL.json).

## Diferencial CI y cierre

El reporte de `b07564b8` (`23` archivos/`40` tests fallidos) no coincide exactamente con la comparación limpia. A nivel de entradas de archivo de Vitest, BASE `7d6f1fe7` tuvo 24 archivos fallidos/41 tests fallidos y Candidate `2aaaaccf` 25/41. El contador del reporter `numTotalTestSuites` da 2.101/2.106; no coincide con las entradas de archivo del JSON (954/956), así que el resumen usa explícitamente el conteo por archivo. 51 firmas fueron compartidas; cuatro cambios solo alteraron el stack de Vitest/React. El archivo adicional de Candidate, `adminDeploymentPackage.test.js`, requiere `dist`: falla por el mismo artefacto ausente en ambos checkout limpios y pasa en ambos al ejecutar los mismos builds.

La corrida global de referencia del HEAD `5885dded` terminó con 956 archivos: 929 pasaron, 23 fallaron y 4 se omitieron; de 12.397 tests, 12.309 pasaron, 36 fallaron y 52 se omitieron. No falló ningún test de Proveedores. Las 35 fallas de aserción de aplicación coinciden con BASE/Candidate. La falla adicional está en `inventoryFlow.commercialVariants.test.js`, intacto en este PR: el test fija `now` para cargar lotes, pero no para calcular deducciones; al pasar la fecha local de negocio de 2027-01-01 a 2027-01-02, su lote FEFO del 1 de enero ya está vencido. Ese test pasó en las corridas limpias anteriores. Las otras fallas son suites Node/Deno/legacy descubiertas bajo Vitest, la dependencia ausente `@testing-library/react-hooks` y el ejecutable `vercel` faltante. Los artefactos de POS/Store existentes hicieron pasar las suites de arquitectura dependientes de builds. La corrida completa tardó 1.287,73 s y no es un CI verde.

La suite focal de 157 pruebas está GREEN en la implementación. El rendimiento UI y la publicación concurrente siguen fuera de objetivo, por lo que el dictamen es NO-GO. Store y POS se compilaron con el perfil sintético; el smoke offline y el tráfico se verificaron sobre el build candidato. [Diferencial limpio y resultados exactos](reports/SUPPLIER-CATALOG-02-R1-CI-SUMMARY.json).

El PR se mantiene draft para revisión independiente. Sin merge, despliegue manual, llamadas de escritura o cambios SQL/Supabase.
