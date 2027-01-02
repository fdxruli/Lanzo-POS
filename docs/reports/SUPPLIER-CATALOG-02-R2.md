# SUPPLIER-CATALOG-02 R2 — integridad y rendimiento focalizado

**Dictamen: NO-GO para habilitarlo a negocios.** La garantía de acreditación se recuperó y los contratos focales pasan. Las consultas con importación/publicación real todavía rebasan el objetivo de 200 ms y hay tareas largas atribuibles al ciclo de publicación a 10k/6× y 20k/6×. El PR #781 se mantiene en borrador.

## Base y alcance

- **BASE / Main:** `7d6f1fe7e4bc52fe10f49740998e639daee6167a`. Main no avanzó al volver a consultar el remoto.
- **HEAD de partida R2:** `3acfdb358dc4ef272ebaca2b216617ef9e162a2d`.
- Se corrigieron solo las causas confirmadas de P1 y P2. No se rehízo la comparación comercial ni se cambió el esquema Dexie.
- El HEAD publicado final y el estado exacto de CI quedan en el cuerpo del PR #781 y en la entrega final.
- No hay cambios remotos, llamadas Cloud para precios, tablas, compras automáticas ni vínculo con inventario comercial.

## P1 — acreditación atómica de ofertas

R1 separó la inspección y digest de ofertas de los commits READY/publicación, que luego excluían `supplier_price_offers`. La ventana existía aunque conteos y marcadores siguieran iguales.

La barrera RED corre sobre el código de partida R1 y deja que una segunda conexión Dexie modifique ofertas después de acabar la inspección read-only y antes del commit de metadatos. El cambio de precio y el reemplazo delete/insert conservan dos filas, dejan contenido distinto en READY y hacen que una publicación de reemplazo publique `$0.01` mientras archiva la lista anterior de `$11/$21`. El reporte bruto conserva los cuatro casos: [RED de la implementación dividida](SUPPLIER-CATALOG-02-R2-P1-RED-R1-SPLIT.json).

GREEN restaura la transacción read-write que abarca `lists`, `jobs`, `offers` y `suppliers`, y ejecuta `inspectStagedOffers` y el digest dentro de esa transacción. La segunda conexión queda esperando; cuando obtiene el lock, lee el estado vigente y rechaza editar una revisión READY o una lista ya publicada. La publicación vuelve a inspeccionar filas, conteos, vigencia y digest dentro del límite atómico. Una discrepancia aborta antes de archivar la versión anterior. La corrección legítima sigue invalidando READY a `staging` dentro de su transacción; el siguiente READY usa un digest nuevo. [GREEN Chromium/Dexie](SUPPLIER-CATALOG-02-R2-atomic-accreditation.json).

La integridad tiene prioridad sobre el tiempo de lock. El costo comprobado de esta garantía se mide más abajo; no se alivió excluyendo ofertas del commit.

## P2 — filtros, cursores e invalidación

El RED en el HEAD de partida, usando la regresión añadida sin el arreglo, dejó 7 de 21 pruebas fallidas: cursor/back navigation; paginador oculto con página vacía por filtro; página visible desmontada durante continuación; encabezado de grupo sin ofertas en la página actual; rerenders de administración; y dos respuestas pendientes que sobrevivían una publicación entre pestañas. [Log RED](SUPPLIER-CATALOG-02-R2-P2-RED-BASELINE.log).

GREEN mantiene el paginador aunque el filtro no coincida en la página actual, guarda cursores anteriores, conserva la página visible mientras carga la continuación, filtra grupos vacíos del tramo actual e invalida/reinicia la generación activa incluso si todavía no hay resultado visible. `SupplierOfferExplorer` omite renders administrativos cuando autoridad, scope, revisión y datos de catálogo son idénticos. La suite focal final pasó **89/89** pruebas en dos archivos. [Matriz RED/GREEN](SUPPLIER-CATALOG-02-R2-RED-GREEN.json).

## Rendimiento del comparador

### UI con datos precargados

El bundle de diagnóstico de producción recorrió código, descripción, los tres filtros, paginación y apertura de comparación con tres proveedores de 1.967, 10k y 20k ofertas; cinco muestras por interacción y CPU 4×/6×. Cada punto verificó tres tarjetas exactas, diez resultados de nombre, página 2 y proveedor ganador correcto. El P95 de cinco observaciones equivale al máximo de esa muestra. Los tiempos de interacción en producción son marcas de cambio DOM (`MutationObserver`); no son duración React ni pintura. `Profiler` no emite `onRender` en el build React de producción. Las duraciones React reales provienen de los perfiles de desarrollo con `React.Profiler`.

| Ofertas/proveedor | CPU | Código (pesado / mínimo) | Descripción submit (pesado / mínimo) | Paginación (pesado / mínimo) | Abrir comparación (pesado / mínimo) |
|---:|---:|---:|---:|---:|---:|
| 1.967 | 4× | 128,7 / 105,7 ms | 123,3 / 80,7 ms | 159,7 / 102,4 ms | 64,3 / 77,7 ms |
| 1.967 | 6× | 160,9 / 135,5 ms | 214,3 / 104,7 ms | 251,8 / 195,8 ms | 155,2 / 145,9 ms |
| 10.000 | 4× | 90,4 / 128,7 ms | 144,8 / 93,7 ms | 141,1 / 136,2 ms | 88,2 / 88,6 ms |
| 10.000 | 6× | 146,0 / 94,5 ms | 155,4 / 88,9 ms | 180,9 / 181,4 ms | 126,3 / 92,2 ms |
| 20.000 | 4× | 88,6 / 109,7 ms | 78,8 / 64,2 ms | 114,6 / 92,8 ms | 83,1 / 84,5 ms |
| 20.000 | 6× | 171,6 / 107,9 ms | 87,1 / 130,7 ms | 234,3 / 322,0 ms | 185,6 / 153,5 ms |

“Pesado” incluye observadores de long tasks, frames y parches de solicitudes IndexedDB. “Mínimo” deja marcadores de interacción y Profiler solamente; por eso no informa long tasks ni frames como ceros medidos. Los resultados muestran variación de arranque/instrumentación, no una tendencia uniforme. El perfil pesado vio como máximo 164 ms de tarea larga en estas interacciones aisladas; eso no cubre una escritura concurrente.

En el perfil de desarrollo anterior/posterior de 20 muestras, el cambio de memoización y retención de la página redujo el P95 de descripción de 266,3 a 185,6 ms en 4× y de 267,1 a 178,5 ms en 6×; el `actualDuration` React de descripción bajó de 136,7 a 94,6 ms y de 124,0 a 87,4 ms. Paginación quedó en 171,9 ms a 4×, pero **249,7 ms a 6×**; el run mínimo tuvo 245,8/228,6 ms. La mejora visual aislada no cierra el objetivo de paginación.

R1 reportó `284,3 ms` en paginación a 10k/6× y `144,5 ms` al abrir la comparación: son superficies distintas. En el run de producción R2 de cinco muestras dieron 180,9/181,4 ms en paginación y 126,3/92,2 ms al abrir comparación (pesado/mínimo). No presento ese cambio como comparación estadística directa: cambian build, instrumentación y tamaño de muestra.

Los JSON brutos mantienen resultados por muestra, DOM, repositorio, heap, observadores y Profiler: [producción pesado](SUPPLIER-CATALOG-02-R2-PRODUCTION-UI-1967-10K-20K-4X6X-heavy.json.gz), [producción mínimo](SUPPLIER-CATALOG-02-R2-PRODUCTION-UI-1967-10K-20K-4X6X-minimal.json.gz), [desarrollo antes](SUPPLIER-CATALOG-02-R2-UI-1967-4X6X.json.gz), [desarrollo después](SUPPLIER-CATALOG-02-R2-UI-1967-4X6X-after.json.gz), [desarrollo mínimo](SUPPLIER-CATALOG-02-R2-UI-1967-4X6X-minimal.json.gz) y [muestras V8/Chromium](SUPPLIER-CATALOG-02-R2-CPU-SAMPLING.json.gz).

### Importación/publicación real mientras se consulta

Se sembraron 3 proveedores y se importó/publicó un cuarto archivo CSV real mediante Worker; cinco consultas visibles exactas por fase y cinco mediciones de repositorio. El P95 por fase con `n=5` es el máximo observado.

| Ofertas/proveedor | CPU | UI durante análisis | UI durante staging | UI durante publicación | Tx RW de publicación | Máx. tarea de página | Máx. gap de frame |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.967 | 4× | 750,8 ms | 435,0 ms | 1.043,9 ms | 748 ms | 169 ms | 233,3 ms |
| 1.967 | 6× | 475,6 ms | 454,0 ms | 1.205,3 ms | 940,2 ms | 195 ms | 200 ms |
| 10.000 | 4× | 277,6 ms | 267,8 ms | 1.968,9 ms | 2.034,9 ms | 177 ms | 183,4 ms |
| 10.000 | 6× | 913,8 ms | 526,7 ms | 3.575,5 ms | 3.132,9 ms | **270 ms** | **383,3 ms** |
| 20.000 | 4× | 453,7 ms | 684,0 ms | 5.793,0 ms | 5.796,7 ms | 215 ms (`idle`) | 283,3 ms |
| 20.000 | 6× | 650,3 ms | 621,1 ms | **5.994,0 ms** | **5.967,8 ms** | **211 ms**, `worker-publication` | 266,6 ms |

La medición del Worker conserva los tiempos de requests y transacciones IndexedDB, mensajes Worker, React Profiler, heap, tareas, frames y conteos esperados: [reporte bruto](SUPPLIER-CATALOG-02-R2-WORKER-1967-10K-20K-4X6X.json.gz).

La atribución es clara en los casos mayores: la transacción read-write que acredita filas y publica dura 3,13 s a 10k/6× y casi 5,97 s a 20k/6×. Una búsqueda exacta del repositorio sigue en 77,1 y 142,7 ms P95; comparación, 11,9 y 10,9 ms. El UI tarda 3,58/5,99 s durante publicación y el máximo `actualDuration` React fue 253,6/166,5 ms. Las peticiones sueltas IndexedDB llegan a 232,5/258,1 ms en publicación, pero la transacción espera mucho más por el lock/serialización. Mensajes `BATCH` y `HASH_EVIDENCE_BATCH` del Worker se miden aparte: no son tareas del hilo principal.

El script de CPU V8/Chromium no mostró ordenamiento global ni evaluación de todo el catálogo en cada filtro como hotspot dominante. El problema demostrado que permanece es la competencia de la transacción atómica de IndexedDB con consultas interactivas; al priorizar la garantía P1, se prolonga esa ventana. A 10k/6× hay tareas >200 ms dentro de staging/publicación; a 20k/6× se registró una tarea de 211 ms durante `worker-publication`. Esto incumple el límite aunque las búsquedas aisladas sean rápidas. El detector de GC no está disponible en este Chromium. No hay Android físico en este entorno, así que no declaro PASS físico.

**Siguiente decisión:** mantener el draft y evaluar un diseño de snapshot/generación inmutable con cambio atómico de referencia, en un trabajo separado con una prueba formal equivalente de digest/rollback y la misma matriz de importación concurrente. El evidence actual no justifica relajar el lock ni reintroducir un piloto de PR1; tampoco alcanza para habilitarlo a negocios.

## PWA, offline y Store

La build BASE limpia y la candidata limpia usan el mismo perfil: `VITE_SUPABASE_URL=https://qa.invalid`, `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa`, `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`, Node `v24.22.3`, npm `11.19.1`, Workbox `7.4.0`. El inventario candidato final se reconstruyó limpiamente desde el commit de código `109052f9da12e4f06eb2c61848d4e31840982fd7`; el commit final de evidencia solo agrega documentación y logs, sin tocar fuentes del build.

- BASE: 44 entradas, **6.708.600 B**, margen 16.400 B.
- Candidate: 44 entradas, **6.709.148 B**, delta +548 B, margen **15.852 B** del techo fijo de 6.725.000 B.
- `CashCloseReceiptDialog` JS/CSS sigue presente (15.733/10.274 B); `bot.worker` (57.400 B) es el único Worker precargado. No aparecen `SupplierCatalogPage` ni `supplierImport.worker` en el manifiesto.
- Las auditorías postbuild pasaron: 32 assets de arranque, cero assets de rutas Local core, Worker Bot y 30 dependencias estáticas offline. El build Store pasó con 11 archivos/1.056.773 B y ninguna referencia/recurso de Proveedores.
- En perfil preparado, búsqueda, publicación y reconsulta local funcionan offline; los datos siguen tras reiniciar. El perfil limpio sin preparación mantiene Caja offline y bloquea Proveedores con el estado “no preparado”. Los avisos de vigencia se recalculan al abrir, no se prometen en segundo plano.
- La medición previa de **3.941.507 B** no representa una optimización: omitió el perfil sintético y cambió el grafo de Workbox (App 2.896.194→653.248 B; `vendor_supabase` 192.013→1 B; `vendor_charts` 312.668→36 B). Se conserva el presupuesto original.

[Manifiesto BASE](SUPPLIER-CATALOG-02-R2-PRECACHE-BASE.json), [manifiesto candidato final](SUPPLIER-CATALOG-02-R2-PRECACHE-CANDIDATE.json), [log de build POS/Workbox final](SUPPLIER-CATALOG-02-R2-PWA-FINAL-BUILD.log), [offline Chromium](SUPPLIER-CATALOG-02-R2-OFFLINE.json), [auditoría Store](SUPPLIER-CATALOG-02-R2-STORE-ASSET-AUDIT.json) y [log de build Store final](SUPPLIER-CATALOG-02-R2-STORE-FINAL-BUILD.log).

## CI y validación final

La comparación global anterior de PR #781 sigue siendo la referencia diferencial: 51 firmas compartidas; la prueba extra de `adminDeploymentPackage` desaparece al construir ambos árboles; FEFO no se toca. El conteo de suites/tests de BASE y Candidate no coincide entre el reporter Vitest y sus archivos JSON, así que el informe previo conserva la clasificación explícita por archivo. Ver [resumen diferencial R1](SUPPLIER-CATALOG-02-R1-CI-SUMMARY.json).

La validación `npm run test:ci` se ejecuta sobre el HEAD final publicado y su conteo exacto se registra en el cuerpo/checks del PR #781. No se desactivan suites ni se ajustan gates. El dictamen se mantiene NO-GO por rendimiento incluso si CI termina con el diferencial histórico solamente.
