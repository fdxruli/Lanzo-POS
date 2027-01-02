# SUPPLIER-CATALOG-02 — comparador local de proveedores

**Dictamen: NO-GO para activación comercial.** La experiencia y la comparación están implementadas, pero la paginación y la interacción durante escrituras superan los límites de rendimiento acordados en Chromium con CPU 4×/6×. El PR se conserva en borrador para revisión independiente y para acordar la corrección de rendimiento antes de habilitarlo.

## Base y alcance

- **BASE:** `7d6f1fe7e4bc52fe10f49740998e639daee6167a` (PR1 #774 integrado).
- **HEAD:** pendiente de commit final; `origin/main` no avanzó desde BASE durante esta validación.
- **Rama:** `codex/supplier-catalog-02`.
- Proveedores continúa en Dexie local, con autoridad de actor/sesión/dispositivo/negocio, digest y publicación atómica de PR1. No se añaden tablas, consultas ni sincronización de precios con Supabase.
- No se enlaza con inventario/Productos ni se modifica POS, Caja, ventas o Store.

## Decisiones

1. **Buscar primero.** La ruta protegida abre con una consulta por código o descripción. La importación, historial y administración quedan en una sección secundaria plegada. Los códigos exactos mantienen sus ceros iniciales; las descripciones usan prefijo y páginas acotadas.
2. **Un ganador requiere evidencia.** Solo agrupa códigos verificados idénticos, presentación normalizada idéntica y moneda ISO idéntica. Compara `finalPrice` acreditado con decimal exacto. Empates se muestran como empate. Una oferta vigente incompleta bloquea un ganador artificial. Listas vencidas/futuras y promociones vencidas/futuras/desconocidas se conservan visibles con su causa, fuera de la recomendación actual.
3. **Historial aparte y bajo demanda.** El comparador lee listas publicadas. Al abrir los detalles de una oferta vigente, un cursor indexado busca hasta ocho listas archivadas del mismo proveedor y código. El cambio histórico se calcula solo si identidad, presentación, moneda y precios registrados son comparables; el texto lo identifica como histórico y nunca como precio disponible.
4. **Avisos locales en el módulo.** Se muestran listas vencidas y próximas a vencer dentro de Proveedores. No se conectan al Centro de Mensajes global: sus superficies actuales pueden depender de datos remotos y no añaden valor al aviso local. Los avisos se recalculan al abrir o volver a la pestaña; la PWA cerrada no promete avisos de fondo. La revisión local se consolida por proveedor/lista/versión y se elimina cuando la lista deja de estar publicada.
5. **Sin cargas completas.** Búsqueda por índices compuestos existentes, cursores y páginas de 30; máximo 100 por página exacta y límite de 500 coincidencias por código. Si el código excede ese límite, se oculta la recomendación hasta completar la revisión. El historial se carga al abrir detalles. No se monta la lista completa en DOM.
6. **Aislamiento visual.** Favoritos, búsquedas recientes y avisos revisados viven en `localStorage`, bajo una clave que incluye tenant/generación, base, dispositivo, actor y sesión. La vista descarta resultados al cambiar autoridad y escucha cambios de publicación/archivo entre pestañas.
7. **Sin precarga de Proveedores.** Navbar deriva la visibilidad del actor, licencia y ciclo de vida que Lanzo ya tiene en el shell; no importa la política ni los recursos del catálogo. La ruta mantiene el gate canónico de PR1. La página se importa dentro de la ruta protegida y el Worker se crea al administrar/importar. La ruta y `React.lazy` comparten el importador dinámico para que Vite emita JS/CSS opcionales. La comparación real del arranque BASE/Candidate no encontró requests de assets de Proveedores, requests externos ni nuevas rutas API.

## Recorrido y evidencia visual

En escritorio o móvil: abrir **Proveedores**, escribir o escanear un código y pulsar Enter o **Buscar**, revisar el grupo de ofertas, ver el menor vigente y su ahorro contra la oferta vigente más alta comparable. Abrir **Archivo y datos de origen** para proveedor/archivo/versión/moneda/precios/promoción/vigencias. La misma sección revela variación histórica local si hay una versión archivada comparable. Para descripción, tocar **Siguiente** conserva el prefijo y no mezcla productos por nombre.

La prueba visual usó Chromium Headless 156 con viewport 320, 390 y escritorio, tema claro/oscuro. La fixture registra el caso comercial solicitado: Farmalive $17.84 vencido; Distribuidor Centro $19.00 y Mayoreo Norte $20.00 vigentes; recomendación correcta a Centro. A 320 px no hubo desbordamiento; buscador y filtros miden 44 px; se conservó foco visible. Sin errores de página ni solicitudes externas.

- [Móvil, claro](reports/SUPPLIER-CATALOG-02-SCREENSHOTS/supplier-catalog-pr2-mobile-light.png)
- [Escritorio, claro](reports/SUPPLIER-CATALOG-02-SCREENSHOTS/supplier-catalog-pr2-desktop-light.png)
- [Móvil, oscuro](reports/SUPPLIER-CATALOG-02-SCREENSHOTS/supplier-catalog-pr2-mobile-dark.png)
- [Escritorio, oscuro](reports/SUPPLIER-CATALOG-02-SCREENSHOTS/supplier-catalog-pr2-desktop-dark.png)
- [Resultados verificables del smoke visual](reports/SUPPLIER-CATALOG-02-VISUAL.json)

## Cambios principales

- `src/components/layout/Navbar.jsx`: entrada escritorio y drawer móvil bajo la política Pro/admin.
- `src/pages/SupplierCatalogPage.jsx` y `.css`: consulta primero, administración/historial plegados, listas archivadas consultables sin entrar al comparador y resumen de vigencias.
- `src/components/suppliers/SupplierOfferExplorer.jsx` y `.css`: búsqueda, filtros, paginación, favoritos, recientes, oferta detallada, modo offline y avisos locales.
- `src/services/suppliers/supplierOfferComparison.js`: comparación por identidad exacta, presentación, moneda, estado comercial y fecha; empate, ahorro, bloqueos e historial comparable.
- `src/services/suppliers/supplierCatalogRepository.js`: búsquedas publicadas limitadas a proveedores activos, lecturas por página, resumen de listas sin leer ofertas y consulta por código de las versiones archivadas bajo demanda.
- `scripts/qa/supplier-catalog/pr2-performance.mjs` y cambios al fixture QA: escala de 1.967, 10.000 y 20.000 ofertas por cada uno de tres proveedores; paginación, comparación, DOM/heap, CPU 1×/4×/6× y concurrencia con staging.

## Matriz RED/GREEN y cobertura

| Caso | Cobertura implementada | Evidencia |
|---|---|---|
| Tres proveedores, menor vigente, empate, diferencia real | Comparador decimal exacto y UI | `supplierOfferComparison.test.js`; fixture Chromium |
| Menor vencido; promoción vencida/futura/desconocida; lista futura; fecha final inclusiva | Separación de estado de lista y promoción | `supplierOfferComparison.test.js` |
| Moneda o presentación incompatible; precio ausente/incompleto; código con ceros | Grupos separados, bloqueo de recomendación | Comparador y tests de componente/repositorio |
| A→B→A, filtros, paginación y respuestas obsoletas | Token de generación, identidad de consulta y descarte de respuestas viejas | `SupplierOfferExplorer.test.jsx`, `SupplierCatalogPage.queryFreshness.test.jsx` |
| Archivo/sustitución durante consulta entre pestañas | Invalidación BroadcastChannel, cierre de consulta anterior y recarga de página actual | tests de repositorio y frescura |
| Free/Staff, autoridad, licencia y sesión | Gate de ruta, Navbar y handle del repositorio | tests de política/Navbar; smoke semanal Chromium (`freeDenied` y `staffDenied`) |
| Versiones archivadas | Lectura exacta por proveedor/código, comparación histórica informativa | tests de `getSupplierHistoricalBarcodeOffers` y comparación pura |
| Avisos locales y fechas | Sin producto individual, inclusividad de fecha, ack local por versión | tests de panel/frescura |
| Responsive, accesibilidad, claro/oscuro | 320–1280 px, foco, controles táctiles y dos temas | `SUPPLIER-CATALOG-02-VISUAL.json` y PNG |
| POS/Store, precaché, worker y tráfico externo | Build POS/Store, auditorías y comparación de tráfico pasan | reportes exactos incluidos abajo |

**RED/GREEN:** en BASE, la prueba de comparación falló en RED porque no existe `supplierOfferComparison` (0 tests ejecutados; import sin resolver). Candidate quedó GREEN en los seis archivos focales/de arquitectura con **185 tests aprobados**. El recorrido semanal con el Worker real importó y publicó tres CSV, uno por proveedor, de 1.967 ofertas cada uno: análisis 253–283 ms, preparación/revisión 1.419–1.483 ms y publicación 479–935 ms. Consulta caliente P95: código 7.5–9.4 ms, descripción 7.9–8.0 ms; cancelación 128 ms. Free y Staff quedaron bloqueados. Las diez combinaciones 320–1280 px/claro-oscuro pasaron; no hubo errores ni tráfico externo. [Reporte completo](reports/SUPPLIER-CATALOG-02-WEEKLY.json).

La compilación contra BASE confirmó que BASE ya emite el Worker de importación pero no `SupplierCatalogPage-*.js/css`; por ello el test de assets que espera esos chunks también falla en BASE. No se usó una falsa comparación de build para atribuir el fallo a PR2. El build Candidate emite `SupplierCatalogPage-D9BHFsbi.js` (138.085 bytes) y `SupplierCatalogPage-DN0rXvaE.css` (22.438 bytes) como recursos opcionales; el test de arquitectura confirma que no entran en el arranque.

## Rendimiento

Reporte reproducible: [SUPPLIER-CATALOG-02-PERFORMANCE.json](reports/SUPPLIER-CATALOG-02-PERFORMANCE.json). HeadlessChrome 156, 25 muestras por combinación de tamaño/CPU; cada lista tiene `n` ofertas y los tres proveedores suman `3n`. La búsqueda exacta es indexada; descripción mide primera página y continuación; la UI mide la acción de buscar y tarjetas renderizadas.

| Ofertas por proveedor | CPU | Código P95 ms | Comparación P95 ms | Descripción primera página P95 ms | Continuación P95 ms | UI código ms | UI descripción ms |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.967 | 1× | 40.6 | 1.5 | 17.1 | 68.0 | 229.0 | 336.5 |
| 1.967 | 4× | 36.9 | 3.8 | 48.9 | 210.0 | 1,093.4 | 1,969.8 |
| 1.967 | 6× | 74.1 | 18.3 | 103.9 | 336.6 | 1,138.4 | 2,247.7 |
| 10.000 | 1× | 46.5 | 0.9 | 57.8 | 120.6 | 167.3 | 270.6 |
| 10.000 | 4× | 62.9 | 7.1 | 83.6 | 215.0 | 773.6 | 1,188.7 |
| 10.000 | 6× | 75.9 | 8.4 | 76.7 | 317.1 | 605.7 | 1,359.9 |
| 20.000 | 1× | 38.7 | 1.3 | 39.0 | 68.5 | 213.6 | 306.1 |
| 20.000 | 4× | 25.2 | 9.8 | 31.7 | 242.8 | 457.4 | 810.4 |
| 20.000 | 6× | 79.2 | 12.8 | 66.3 | 230.2 | 599.8 | 1,231.9 |

El P95 de búsqueda indexada exacta y comparación está bajo 200 ms en esos nueve puntos. La continuación por descripción excede 200 ms en CPU 4×/6×. La búsqueda desde UI también excede 200 ms en siete puntos; en 1.967/1× fue 229 ms (código) y 336.5 ms (descripción). Por tanto no se cumple la referencia de interacción.

Durante una escritura staging sintética de 20.000 filas a CPU 6×: la escritura tardó 13.935.5 ms; código/primera página/continuación tardaron 221/304.8/543.5 ms; interacción de código 933.9 ms; tarea larga máxima 351 ms; mayor pausa entre cuadros 350 ms; 3 tarjetas montadas. Es una medición deliberadamente concurrente en IndexedDB, pero el escritor QA sintetiza lotes desde el hilo de la página. No atribuye los 351 ms solo a IndexedDB ni sustituye la prueba del Worker real. El perfil del Worker y el Android físico quedan pendientes.

**NO-GO** por continuación e interacción fuera de objetivo y tarea larga >200 ms bajo staging concurrente. No se ocultan máximos ni se extrapola la tasa de CPU al móvil físico.

## PWA, tráfico y validaciones

- Presupuesto POS: [PRECACHE.json](reports/SUPPLIER-CATALOG-02-PRECACHE.json), **3.941.507 / 6.725.000 bytes**, margen **2.783.493**, 48 entradas; único Worker de arranque `bot.worker`; assets de página y Worker de Proveedores fuera del precaché; `CashCloseReceiptDialog` JS/CSS incluidos. El build terminó con auditorías de arranque (29 recursos y 0 recursos de la ruta local esencial) y de Bot (5 recursos y 30 dependencias estáticas offline).
- Store: `npm run build:store` pasó; `dist-store` no contiene `SupplierCatalogPage`, `supplierImport.worker` ni otros assets de Proveedores.
- Tráfico: [comparación reproducible BASE/Candidate](reports/SUPPLIER-CATALOG-02-TRAFFIC.json) navegó el arranque real en Chromium con un endpoint Supabase de loopback. BASE y Candidate hicieron 55 requests del mismo origen; ambos tuvieron cero rutas API de arranque, cero requests externos bloqueados y cero solicitudes de la página/Worker de Proveedores. Candidate no añadió rutas API. La navegación/importación/consulta del módulo usaron IndexedDB local y en sus smoke no hubo requests externos.
- Offline: [smoke reproducible](reports/SUPPLIER-CATALOG-02-OFFLINE.json) pasó con endpoint de loopback y clave ficticia del build QA, sin conectar a Supabase. El perfil preparado cacheó página, CSS y Worker como recursos opcionales; consultas online/offline P95 de muestra: 8.8/6.8 ms por código y 8.6/4.2 ms por descripción. Tras reiniciar el contexto, ambas consultas siguieron disponibles. En perfil limpio, no se precargó ningún asset de Proveedores y la ruta mostró el gate de módulo no preparado. Las rutas POS y Caja estuvieron disponibles sin conexión. `externalRequests` quedó vacío. Se registra aparte que el primer intento sin variables de entorno falló antes de montar la aplicación, condición del build QA y no de Proveedores.
- Android físico: este entorno no dispone de dispositivo Android. No se declara acreditado; queda el recorrido Chromium de 320 px y el protocolo físico R1.11.
- El lint focal de los archivos tocados pasó (los dos `.css` son ignorados por la configuración ESLint). `npm run lint` global ya había mostrado errores ajenos al módulo.
- `npm run test:ci` sobre el árbol Candidate duró **22 min 31,49 s (1.351,49 s)**: **927 archivos de prueba pasaron, 25 fallaron y 4 se omitieron; 12.295 tests pasaron, 43 fallaron y 52 se omitieron**. Los fallos incluyen suites Node/Deno incluidas por Vitest que no exponen `describe`/Deno o no contienen suite Vitest, paquete faltante `@testing-library/react-hooks`, `publicDeploymentArchitecture` que exige checkout limpio y fallos de store/ventas/AI/contratos ajenos al diff. En BASE se reprodujeron los mismos **9** fallos de `salesProfitabilityHistory.test.js` y **5** de `useOrderStore.test.js`; `scripts/qa/single-instance-f012a/recovery.test.js` pasó en BASE aunque falló durante la corrida completa Candidate. Los 185 tests focales/de arquitectura del módulo sí pasaron. CI global queda **rojo**.

## Pendientes de revisión

1. Reducir la espera de continuación por descripción y el tiempo de la interacción de UI con CPU 4×/6×, y volver a medir durante publicación/importación real por Worker.
2. Adjuntar al HEAD final el resultado focal verde de Proveedores; la suite CI global sigue roja con los fallos enumerados arriba.
3. Completar comparación de tráfico de arranque BASE/Candidate.
4. Ejecutar protocolo Android real si se habilita hardware; el perfil no se sustituye por una emulación de CPU de escritorio.

No se inició PDF/OCR, compras automáticas, despliegue ni cambios en Supabase. El PR queda en borrador hasta revisión independiente.
