# SUPPLIER-CATALOG-01 — R1.10

## NO-GO. La concesión mejora la paginación al activar, pero sigue por encima del límite

Base bc05430d y main 029dd73e. Se conserva la aplicación de R1.8 con Dexie v38. El [parche de concesiones](../scripts/qa/supplier-catalog/r110-leases.patch) se aplica **solo en QA** sobre el piloto R1.9. No se incorpora una migración, lector, bloqueo ni cambio de interfaz a producción.

### Protocolo ensayado

- Un Web Lock exclusivo por base serializa publicación, archivo y reparación. Antes de verificar se toma una instantánea del manifiesto confirmado en la misma base del tenant. Un único registro en supplier_gate contiene la época, los identificadores de lista y proveedor y los almacenes de lectura. No copia ofertas. El registro de verificación solo sirve mientras el publicador mantenga el Web Lock efímero de ese intento.
- El lector comprueba el alcance, vuelve a leer la época en la transacción de los almacenes publicados y devuelve solo la página. El cliente coteja la época durable, la concesión y la autoridad antes de entregar. El token del lector queda asociado al actor, sesión, dispositivo, tenant, base y generaciones. Un cursor incluye token y época. Se rechaza un cursor anterior y se reinicia el recorrido completo, contando también el intento descartado. No hay concesiones durables por lector ni temporizadores de renovación.
- Tras verificar el digest completo se libera el bloqueo efímero **antes de escribir**, sin salir de la transacción que verifica y activa. La referencia anterior deja de valer. Se comprueban de nuevo autoridad y lease de importación. El cambio de puntero, archivo y activación siguen siendo atómicos. La proyección se vuelve a abrir desde el manifiesto confirmado después del commit o rollback. Un cierre deja un identificador sin bloqueo vivo, que no acredita acceso. Un lector autorizado puede reparar el registro al adquirir el bloqueo exclusivo. Si no lo logra, informa indisponibilidad. No se borran ofertas históricas al reparar.
- La superficie QA con `?leases` identifica la última lista publicada. Relee el estado al volver de suspensión y ante cambios observados. Una pestaña sin autoridad todavía no puede usar esa referencia. Al abrir durante verificación se midieron tres lecturas de arranque de 46 almacenes entre 1.588 y 1.609 ms, incluyendo una espera inducida de 1.200 ms. Se mostró «Actualizando listas y verificando acceso…» sin precios. El control de tenant no se modificó.
- Una variante inicial cerraba el acceso mediante otra escritura en IndexedDB durante la verificación. El ensayo con la pestaña nueva agotó los 45 s esperando confirmación. Se descartó esa dependencia circular potencial. El cierre mediante Web Lock no requiere una segunda escritura durante el digest.

### Evidencia adversarial

[Recuperación real y pestañas](reports/SUPPLIER-CATALOG-01-R110-RECOVERY.json). Dos procesos de Chromium en perfiles temporales distintos recibieron SIGKILL. Se comprobó el PID del perfil antes de interrumpirlo. Antes del commit se recuperaron tres generaciones completas de 1.967 ofertas y la candidata siguió en staging. Después del commit y antes de reabrir la proyección se recuperaron las tres completas con el precio nuevo y la anterior archivada. Se comprobó cardinalidad y el precio de una muestra tras el reinicio. No se simuló un corte eléctrico.

Con la lectura del digest deliberadamente retenida, otra pestaña consultó el precio anterior. Después se rechazó el cursor viejo, se actualizó la consulta abierta y la pestaña congelada por CDP obtuvo la nueva generación al volver. Una respuesta pendiente admin → Staff → admin se rechazó. La política mantuvo bloqueado al actor sintético hasta recargar. No se acreditó recuperación transparente en ese caso ni pérdida forzada de toda notificación con la pestaña activa.

Pasaron 11 pruebas en fake-indexeddb, incluidas cuota simulada, alteración de oferta, cancelación, expiración, generaciones obsoletas, revocación, migración y limpieza interrumpida. Cuatro reemplazos reales dejaron tres versiones activas y cuatro archivadas. La estimación de IndexedDB del perfil persistente pasó de 6.579.704 a 15.009.926 bytes. No se probó purga concurrente de archivos históricos ni agotamiento físico de disco. Los perfiles efímeros de la comparación dieron 19,56 y 26,04 MiB tanto en A como en B. Las estimaciones de Chromium no miden el coste exacto del registro.

El [smoke offline de la aplicación conservada](reports/SUPPLIER-CATALOG-01-R110-OFFLINE.json) pasó con preparación, reinicio, importación, consulta, perfil sin preparar, POS y Caja. Los intentos del arranque contra qa.invalid se registran aparte. No se acredita el piloto para uso offline.

### A–B–B–A en Chromium

A es el piloto R1.9 y B añade concesiones. Tres proveedores con 1.967 ofertas XLSX cada uno, cancelación y sustitución semanal de uno. P95 en ms por código / nombre / recorrido de dos páginas de 10 / recorrido de dos de 50. Los JSON contienen las muestras individuales y los tiempos de cada página. Se excluyen del intervalo activo solo las solicitudes iniciadas tras terminar la acción. Ningún origen HTTP externo observado en las corridas semanales.

| Corrida | CPU | Reposo | Preparación y revisión | Publicación | Grupos en publicación |
|---|---:|---|---|---|---:|
| [A1](reports/SUPPLIER-CATALOG-01-R110-A1.json) | 6× | 30.7 / 40.6 / 123.8 / 153.6 | 145.1 / 145.0 / 233.2 / 308.3 | 55.9 / 55.8 / 103.7 / 1378.9 | 6 |
| [A1](reports/SUPPLIER-CATALOG-01-R110-A1.json) | 4× | 26.2 / 58.2 / 138.5 / 232.8 | 142.9 / 140.0 / 254.6 / 335.2 | 788.4 / 787.6 / 844.7 / 844.8 | 4 |
| [B1](reports/SUPPLIER-CATALOG-01-R110-B1.json) | 6× | 68.6 / 107.2 / 156.2 / 205.9 | 376.9 / 375.2 / 816.7 / 816.8 | 226.8 / 231.1 / 816.5 / 868.3 | 7 |
| [B1](reports/SUPPLIER-CATALOG-01-R110-B1.json) | 4× | 36.9 / 54.4 / 80.4 / 139.3 | 335.6 / 340.0 / 477.4 / 514.4 | 186.4 / 299.8 / 424.2 / 512.1 | 7 |
| [B2](reports/SUPPLIER-CATALOG-01-R110-B2.json) | 6× | 65.7 / 76.2 / 128.5 / 179.4 | 294.2 / 309.8 / 401.8 / 643.0 | 711.7 / 738.5 / 898.1 / 898.1 | 8 |
| [B2](reports/SUPPLIER-CATALOG-01-R110-B2.json) | 4× | 125.6 / 165.5 / 286.5 / 423.4 | 135.0 / 160.4 / 390.0 / 439.7 | 239.0 / 274.8 / 439.8 / 657.9 | 7 |
| [A2](reports/SUPPLIER-CATALOG-01-R110-A2.json) | 6× | 29.1 / 32.7 / 81.3 / 136.2 | 208.9 / 223.9 / 384.1 / 395.8 | 1791.0 / 1865.6 / 1901.5 / 1939.3 | 4 |
| [A2](reports/SUPPLIER-CATALOG-01-R110-A2.json) | 4× | 35.3 / 36.8 / 107.8 / 174.6 | 185.4 / 189.3 / 424.7 / 503.7 | 1226.5 / 1226.4 / 1305.7 / 1383.0 | 4 |

Tiempos en ms. Cancelación visual hasta dos cuadros, durable hasta comprobar job cancelado sin lista ni filas y repetir la comprobación 500 ms después. Teclas en sonda de escritura, clics en la página de React y navegación del historial real. Máximos brutos durante el trabajo, sin descontar el control en reposo. Heap máximo de tres muestras del hilo principal. No se aisló memoria del Worker.

| Corrida | CPU | Preparar / revisar / activar | Cancelar visual / durable | P95 tecla / clic | Navegar | Tarea / cuadro | Tarea control | Heap MiB | IDB inicial / final MiB |
|---|---:|---|---|---|---:|---|---:|---:|---|
| A1 | 6× | 8476 / 1404 / 2394 | 158 / 940 | 140 / 339 | 2942 | 444 / 550 | 124 | 47.0 | 19.56 / 26.04 |
| A1 | 4× | 6112 / 1092 / 1413 | 228 / 1202 | 58 / 228 | 970 | 353 / 367 | 0 | 35.8 | 19.56 / 26.04 |
| B1 | 6× | 10655 / 3023 / 3279 | 192 / 1259 | 86 / 474 | 3398 | 417 / 450 | 65 | 42.7 | 19.56 / 26.04 |
| B1 | 4× | 7239 / 1795 / 2709 | 162 / 1019 | 75 / 192 | 1502 | 260 / 283 | 163 | 44.3 | 19.56 / 26.04 |
| B2 | 6× | 9391 / 3148 / 4028 | 220 / 1177 | 77 / 242 | 2488 | 268 / 317 | 0 | 47.0 | 19.56 / 26.04 |
| B2 | 4× | 6192 / 1774 / 2860 | 208 / 817 | 67 / 208 | 1294 | 156 / 217 | 0 | 30.8 | 19.56 / 26.04 |
| A2 | 6× | 11105 / 2186 / 2828 | 283 / 1578 | 153 / 283 | 3154 | 462 / 483 | 74 | 52.0 | 19.56 / 26.04 |
| A2 | 4× | 7790 / 2335 / 2070 | 102 / 1458 | 57 / 116 | 1329 | 299 / 317 | 146 | 39.0 | 19.56 / 26.04 |

La paginación de 50 al publicar bajó de 845–1.939 ms en A a 512–898 ms en B. Los máximos de B no se explican solo por invalidaciones. En B2 a 6× el recorrido de 898 ms leyó la versión anterior sin reintento. Otro de 870 ms sí se reinició. La comprobación final por página vuelve a pasar por el hilo principal y comparte su cola con la importación. No se aisló su coste exacto. La preparación también incumplió los umbrales. No se habilitó la matriz de 20.000.

[Traza con buffer](reports/SUPPLIER-CATALOG-01-R110-Bdiag.json) y [traza desde disco](reports/SUPPLIER-CATALOG-01-R110-Bdisk.json) a 6×, separadas de aceptación. En la primera se registró una tarea de 580 ms en análisis, con solo 46 ms en change. En disco Long Tasks registró 187 ms máximos y DevTools una tarea de 189 ms. Hubo 118 ms de MajorGC dentro de staging y 107 ms durante activación. Los intervalos anidados se superponen. No se restan pausas. Al volver a seleccionar exactamente la misma ruta tras cancelar, el ensayo inicial no recibió nueva validación en 60 s. La prueba diagnóstica desde disco limpia el input antes de elegir archivo y no acredita ese flujo en la aplicación.

**Decisión técnica.** Antes de adoptar, ensayar una sola operación por recorrido en el lector, con validación compartida para solicitudes simultáneas de la misma autoridad y época. Mantener invalidación por commit y validación final del actor. Medir por separado la espera entre respuesta del Worker y entrega en React. Una mejora de la verificación sin resolver la cola de entrega no basta.

### Reproducción

Seguir la configuración QA y el orden de R1.9 descritos abajo. Aplicar el parche R1.9 en ambas copias y después `git apply scripts/qa/supplier-catalog/r110-leases.patch` únicamente en B. Compilar las dos y usar la misma versión de r18-weekly.mjs para todas las corridas, con salidas separadas. Para diagnóstico usar SUPPLIER_MODE=main-trace y SUPPLIER_QA_CPU_RATES=6, añadiendo SUPPLIER_QA_DISK=1 para la variante desde disco. Con B servido en localhost:4178, ejecutar `SUPPLIER_QA_OUTPUT=/tmp/recovery.json node scripts/qa/supplier-catalog/r110-recovery.mjs` en Linux. Este último ensayo lanza e interrumpe exclusivamente sus propios navegadores sintéticos. Para las pruebas de repositorio ejecutar `npx vitest run --maxWorkers=1 supplierGeneration` en B con Node 24.

# SUPPLIER-CATALOG-01 — R1.11

## NO-GO — se conserva R1.10

Base del PR #774: `0999c22b2c67b037e8bdf7cb69013494d7dc97cd`. Main verificado: `029dd73e23732a888b33bc9936d13f8c75ffb507` (#773). El agrupador y su Worker permanecen como experimento de QA. No se trasladaron a `src/`, no se habilitó una ruta nueva y no se cambió el precaché de arranque.

### Hallazgos

- B agrupa hasta ocho mensajes, limita la cola a 32, consulta una vez por término compatible y vuelve a verificar autoridad y generación antes de entregar páginas. Una búsqueda duplicada fue deduplicada: cuatro mensajes, tres consultas únicas. Código distinto y búsqueda por nombre regresaron sus propios resultados. La solicitud reemplazada terminó `AbortError/Superseded`; la nueva devolvió su código.
- El ensayo RED detectó que el Worker devolvía hasta una página por proveedor en lugar de una página global. Se corrigió recortando la mezcla ordenada al límite antes de serializar. B1 pasó esa comprobación a 6×, con orden y precios de los tres proveedores.
- La transición sintética Staff → administrador autorizado → Staff descartó de inmediato la lectura antigua y reactivó el lector sin recarga después del ciclo de autoridad. La pestaña suspendida revalidó al volver, el cursor de otra generación se rechazó y la pestaña nueva durante la activación no mostró precios previos. Estas pruebas usan el `actorRuntimeController`, política Pro/admin y tenant guard reales con sesión sintética. La secuencia A→B→A de tenant tiene cobertura de repositorio, pero no se repitió como cambio de negocio Chromium con consultas pendientes.
- B no pasó el rendimiento: la página completa de 10 resultados en reposo P95 fue 241,2 ms a 6×. Durante preparación y revisión, código/nombre llegaron a 1.402,4/1.403,3 ms y los recorridos paginados a 2.000,5 ms. Durante publicación, los recorridos de 10/50 llegaron a 740,7/740,9 ms. La tarea principal máxima fue 399 ms y la mayor pausa entre cuadros 433,3 ms. B2 también agotó su lectura con `UPDATING` durante la publicación. Se detuvo el experimento; no se ejecutó XLSX de 20.000 ni la matriz completa.

### Comparación ligera A–B–B–A

A es el lector R1.10 y B el lector agrupado R1.11, ambos QA-only. Tres proveedores con 1.967 ofertas XLSX, coincidencias entre listas, cancelación y sustitución semanal; perfiles nuevos; Chromium con ralentización 6× y 4×. P95 en ms: código / nombre / recorrido completo de dos páginas de 10 / recorrido completo de dos páginas de 50. En las corridas fallidas se conserva el error sin completar muestras. Los JSON contienen primera página, continuación, trazas y valores brutos.

| Corrida | CPU | Reposo | Preparación y revisión | Publicación | Tarea máxima / cuadro |
|---|---:|---|---|---|---:|
| [A1](reports/SUPPLIER-CATALOG-01-R111-A1.json) | 6× | 100,2 / 90,3 / 173,4 / 203,5 | 339,3 / 339,4 / 636,2 / 681,4 | 415,4 / 366,2 / 1.081,8 / 1.172,9 | 435 / 750,0 ms |
| A1 | 4× | 88,2 / 68,9 / 122,5 / 169,0 | 390,4 / 397,5 / 582,2 / 735,4 | 429,1 / 413,1 / 441,3 / 587,5 | 220 / 249,9 ms |
| [B1](reports/SUPPLIER-CATALOG-01-R111-B1.json) | 6× | 109,4 / 112,3 / 241,2 / 241,2 | 1.402,4 / 1.403,3 / 2.000,5 / 2.000,5 | 205,1 / 203,4 / 740,7 / 740,9 | 399 / 433,3 ms |
| B1 | 4× | corrida detenida con `UPDATING` durante publicación | — | — | — |
| [B2](reports/SUPPLIER-CATALOG-01-R111-B2-RAW.txt) | 6× | corrida detenida con `UPDATING` durante publicación | — | — | — |
| [A2](reports/SUPPLIER-CATALOG-01-R111-A2-final.json) | 6× | 101,8 / 87,0 / 177,7 / 219,6 | 269,0 / 257,3 / 657,8 / 728,5 | 711,4 / 699,0 / 1.613,5 / 1.681,2 | 302 / 350,1 ms |
| A2 | 4× | 80,4 / 62,4 / 139,7 / 186,0 | 261,7 / 152,3 / 471,3 / 542,0 | 172,9 / 144,3 / 535,9 / 671,5 | 299 / 316,7 ms |

Las mediciones no descuentan pausas. La escritura del campo tuvo P95 de 123,9 ms y los clics 236,1 ms en B a 6×. La cancelación de importación tardó 1.614 ms hasta estado durable estable. El heap medido en B fue 16,9–45,5 MB; el almacenamiento de perfil pasó de 20.508.672 bytes a 27.303.936 en revisión y 27.299.840 tras publicar. A conservó el mismo orden de magnitud. No se observó tráfico externo nuevo en las corridas (`externalOrigins: []`).

Las trazas separan cola de Worker, ida/vuelta de mensaje, lectura indexada y comprobación compartida. En B a 6×, durante preparación, la comprobación de autoridad compartida llegó a 1.076 ms frente a 79 ms de trabajo IndexedDB informado y 90 ms de retorno de mensaje. En reposo, el recorrido paginado seguía sobre 200 ms. `navigator.locks.query()` está agregado con la verificación compartida y no tiene duración independiente; tampoco se obtuvo una atribución React por frame. Por eso el dominante observado es la espera en la comprobación durable del manifiesto/autoridad mientras la publicación escribe, y no el envío de mensajes. La pausa de hilo principal de 399 ms se conserva en bruto y no se atribuye a un callback específico.

### Autoridad, regresiones y archivos

[La recuperación adversarial](reports/SUPPLIER-CATALOG-01-R111-RECOVERY.json) conserva SIGKILL antes/después del commit, tres proveedores, reanudación de pestaña, invalidación de cursor, Staff/admin, deduplicación y supersesión. En Chromium, administrador → Staff devolvió `STALE` y bloqueó el acceso; Staff → admin pasó sin recarga tras completar el ciclo sintético de recuperación. Los tests de repositorio existentes cubren el cambio A→B→A de tenant. Los resultados previos de offline preparado/no preparado, backup y transferencia R1.10 siguen siendo los de la aplicación conservada; B no se adoptó ni se volvió a habilitar offline.

El parche comprimido [R1.11 Worker piloto](../scripts/qa/supplier-catalog/r111-worker-pilot.patch.gz) registra el stack temporal completo para repetir la comparación desde el HEAD base (descomprimir y aplicar solo en una copia desechable de QA). Incluye prototipos anteriores necesarios para el build, no cambios aceptados de producto. [B1 stdout](reports/SUPPLIER-CATALOG-01-R111-B1-RAW.txt) y [B2 stdout](reports/SUPPLIER-CATALOG-01-R111-B2-RAW.txt) conservan los fallos tal cual. [El resumen estructurado](reports/SUPPLIER-CATALOG-01-R111-SUMMARY.json) contiene trazas, memoria, almacenamiento, límites de página y controles de autoridad.

### Protocolo breve para Android real de gama baja

1. Registrar modelo, RAM disponible, Android, versión de Chrome, estado térmico y si la instalación está fría o preparada offline. Usar una build QA local del mismo HEAD y datos sintéticos.
2. Publicar tres proveedores de 1.967 ofertas cada uno. Importar una actualización semanal mientras se hacen búsquedas por código con ceros iniciales, nombre, resultados vacíos y páginas de 10/50; escribir en campos, navegar y cancelar.
3. Con depuración USB y `chrome://inspect`, grabar una traza Performance de cada operación, Long Tasks y gaps de frames; guardar P95, memoria JS, almacenamiento y tiempo desde clic de cancelar hasta estado durable. Repetir diez veces con dispositivo enfriado y conservar todas las muestras.
4. Cerrar Chrome abruptamente antes y después de activar, reabrir sin red y comprobar que solo esté activa la generación anterior o la nueva completa. Guardar trazas, logs, modelo y temperatura junto a los fixtures.

### Presupuesto, builds y dictamen

El build POS limpio (`npm run build`) y Store (`npm run build:store`) terminaron con las variables QA sintéticas. El auditor [R1.11 de precaché](reports/SUPPLIER-CATALOG-01-R111-PRECACHE.json) mide **6.708.600 / 6.725.000 bytes**, margen **16.400 bytes**. Los 44 recursos del precaché conservan `CashCloseReceiptDialog` y su CSS; solo `bot.worker` figura como worker de arranque. Los assets `SupplierCatalogPage` y `supplierImport.worker` están fuera del precaché. Store no emite ningún asset Supplier.

Las regresiones focales del repositorio y tenant pasaron: 3 archivos, 63 tests; esquema, backup y transferencia pasaron: 3 archivos, 58 tests. El lint focal del piloto pasó. Estos resultados no convierten el piloto Worker en producto ni invalidan sus fallos de rendimiento. PR #777 para el fixture de recetas continúa separado, abierto en borrador y con sus checks verdes; no se integró en Main. El CI de #774 se debe leer en el HEAD posterior a esta documentación.

**Dictamen R1.11: NO-GO.** El agrupamiento reduce mensajes duplicados, pero falla P95, tareas de hilo principal y continuidad de consulta en publicación. Se conserva R1.10, no se amplía el lease ni se inicia otra ronda especulativa.

# SUPPLIER-CATALOG-01 — R1.9

## NO-GO por contención durante la activación

Se conserva R1.8 (0d110333, main 029dd73e, Dexie v38). El piloto se distribuye únicamente como [parche experimental](../scripts/qa/supplier-catalog/r19-isolation.patch). No se habilita un lector ni una migración en la aplicación.

**A** usa los almacenes de R1.8 con su lector experimental. **B** usa ese mismo lector adaptado a cuatro almacenes físicos de ofertas en la base del tenant, tres activos y uno libre para preparar la siguiente generación. Cada lista tiene su propio ID. El manifiesto indica el almacén y la lista publicados. Una lectura inicial permite determinar el alcance de la transacción de consulta. El lector comprueba de nuevo el manifiesto en la misma instantánea que las ofertas y reintenta si falta algún almacén. La activación verifica las filas y el digest dentro de la transacción que reemplaza el puntero y archiva la versión anterior. Las ofertas no se copian. Una versión archivada puede compartir almacén con una generación posterior, con rangos de índice distintos.

La separación reduce la espera por preparación, pero falla durante la publicación. En el [diagnóstico B a 6×](reports/SUPPLIER-CATALOG-01-R19-Bdiag.json), la lectura inicial de supplier_heads tardó 1.865,8 ms. Coincidió durante 1.609,8 ms con la ventana entre el primer getAll observado sobre supplier_bank_3 y el evento complete de la transacción que también escribe supplier_heads. IndexedDB serializa esos accesos por almacén. Los tiempos incluyen entrega de eventos y no permiten atribuir toda la espera a CPU ni explicar cada tarea larga.

**Decisión siguiente.** Evaluar la verificación transaccional en un Worker dedicado con autoridad revocable, conservando una sola base. Para evitar el bloqueo del manifiesto, probar un protocolo de lectura de la generación anterior mediante una concesión de lectura adquirida antes de iniciar la activación. Debe garantizar que cada consulta se pueda ordenar respecto del commit, invalidar la concesión entre pestañas antes de confirmar la sustitución y bloquear la reutilización de la generación mientras haya lectores. Exigir pruebas de cierre y revocación antes de aceptarlo. Mover solo el lector a un Worker deja intacta la espera del manifiesto.

### Caso semanal en Chromium

Tres XLSX de 1.967 ofertas. Se cancela una preparación, se comprueba el precio anterior y se sustituye el primer proveedor por una versión de 14,84 en lugar de 11,84. Las páginas comprueban empates, orden por PK, códigos, precios y proveedores. Si cambia la generación entre páginas se reintenta la pareja, incluyendo el tiempo del reintento. Se verifican tres listas completas publicadas y una archivada. Cada grupo lanza cuatro consultas concurrentes. P95 en ms por código / nombre / dos páginas de 10 / dos de 50. Se cuentan solo las iniciadas dentro de cada ventana de actividad. La publicación incluye desde la acción de usuario hasta el mensaje de éxito, con pocas muestras por corrida. Los JSON conservan primera página, continuación y tiempo conjunto. Los ceros en next para consultas de una sola página significan que no se pidió continuación.

| Corrida | CPU | Reposo | Preparación y revisión | Publicación | Grupos en publicación |
|---|---:|---|---|---|---:|
| [A1](reports/SUPPLIER-CATALOG-01-R19-A1.json) | 6× | 43.7 / 53.9 / 96.9 / 164.3 | 1630.2 / 1656.1 / 1782.6 / 2333.6 | 1759.7 / 1761.1 / 1841.8 / 1933.1 | 5 |
| [A1](reports/SUPPLIER-CATALOG-01-R19-A1.json) | 4× | 26.2 / 25.1 / 67.1 / 113.0 | 919.0 / 920.8 / 969.6 / 1082.5 | 42.9 / 44.0 / 1098.1 / 1117.9 | 9 |
| [B1](reports/SUPPLIER-CATALOG-01-R19-B1.json) | 6× | 33.8 / 58.6 / 112.2 / 151.0 | 90.8 / 88.6 / 198.5 / 214.4 | 20.7 / 93.7 / 1429.9 / 1480.8 | 4 |
| [B1](reports/SUPPLIER-CATALOG-01-R19-B1.json) | 4× | 32.0 / 33.6 / 80.3 / 110.7 | 123.4 / 146.2 / 374.3 / 461.2 | 71.0 / 72.9 / 146.1 / 1261.2 | 5 |
| [B2](reports/SUPPLIER-CATALOG-01-R19-B2.json) | 6× | 44.8 / 44.4 / 97.6 / 172.8 | 178.4 / 174.0 / 360.7 / 467.4 | 1619.8 / 1641.8 / 1764.7 / 1820.4 | 5 |
| [B2](reports/SUPPLIER-CATALOG-01-R19-B2.json) | 4× | 22.3 / 24.5 / 70.8 / 99.4 | 89.1 / 191.0 / 255.3 / 345.7 | 30.8 / 38.2 / 1357.5 / 1401.1 | 8 |
| [A2](reports/SUPPLIER-CATALOG-01-R19-A2.json) | 6× | 49.2 / 58.2 / 142.4 / 235.8 | 2157.0 / 2157.0 / 2178.0 / 2407.9 | 1504.2 / 1504.1 / 1558.9 / 1632.1 | 6 |
| [A2](reports/SUPPLIER-CATALOG-01-R19-A2.json) | 4× | 37.8 / 37.5 / 129.1 / 160.6 | 531.4 / 531.2 / 1351.8 / 1431.2 | 1038.1 / 1074.2 / 1102.4 / 1154.3 | 6 |

Tiempos de interfaz en ms. Preparación desde antes del clic hasta observar la última fila, revisión hasta mostrar el resumen, activación hasta confirmar publicación. Cancelar mide desde el evento hasta dos cuadros y hasta comprobar job cancelado sin filas ni lista, con nueva comprobación 500 ms después. Escritura usa una sonda de teclado externa al formulario. Navegación usa la página siguiente del historial. Se conservan los máximos brutos de tareas y cuadros durante el trabajo sin restar el control de cinco segundos. Heap máximo de tres muestras del hilo principal en MiB, sin medición separada del Worker.

| Corrida | CPU | Preparar / revisar / activar | Cancelar visual / durable | P95 tecla / clic | Navegar | Tarea / cuadro | Tarea control | Heap |
|---|---:|---|---|---|---:|---|---:|---:|
| A1 | 6 × | 9352 / 2093 / 3693 | 212 / 1207 | 99 / 596 | 1985 | 505 / 567 | 0 | 39.0 |
| A1 | 4 × | 5418 / 1055 / 1963 | 109 / 607 | 64 / 165 | 1247 | 244 / 250 | 0 | 45.3 |
| B1 | 6 × | 7401 / 1295 / 2155 | 164 / 808 | 95 / 164 | 1404 | 402 / 433 | 72 | 35.5 |
| B1 | 4 × | 7349 / 1147 / 1950 | 110 / 815 | 86 / 110 | 2324 | 230 / 233 | 83 | 46.6 |
| B2 | 6 × | 11875 / 2372 / 2754 | 552 / 2315 | 168 / 552 | 2238 | 382 / 550 | 0 | 38.0 |
| B2 | 4 × | 6400 / 1536 / 2010 | 151 / 585 | 92 / 157 | 1373 | 360 / 367 | 0 | 48.8 |
| A2 | 6 × | 10033 / 2495 / 2688 | 347 / 1762 | 218 / 347 | 2182 | 660 / 683 | 128 | 46.3 |
| A2 | 4 × | 4386 / 1054 / 2025 | 86 / 868 | 48 / 255 | 786 | 183 / 200 | 0 | 47.5 |

### Integridad, almacenamiento y límites

- RED. La preparación de A retuvo consultas por encima de 200 ms en las cuatro ejecuciones. GREEN parcial. En B código y nombre durante preparación/revisión quedaron por debajo de 200 ms en las cuatro, pero la paginación, la activación y las tareas largas siguen en rojo. Se detuvo la matriz antes del XLSX de 20.000.
- En B, navigator.storage.estimate informó 20.508.672 bytes de IndexedDB antes del reemplazo, 27.303.936 en revisión y 27.299.840 después, incluyendo la versión archivada. En A el total final fue de 23.699.456 a 23.744.512. El coste adicional observado de B fue de 3.555.328 a 3.600.384 bytes finales. La estimación de Chromium no identifica la causa física por índice.
- El parche incluye 11 pruebas con fake-indexeddb. Pasaron migración v38, dos conexiones en competencia, abandono y recuperación tras vencer el lease, reapertura de READY, cambio de oferta, generaciones de actor y tenant obsoletas, revocación, cuota simulada al escribir el puntero, interrupción de limpieza y protección de la versión anterior. No equivalen a matar un proceso durante el commit, dos pestañas reales o agotar el disco. El piloto tiene cuatro almacenes fijos y solo adapta el camino de lectura del ensayo. No está aprobado para perfiles reales, restauración, transferencia ni uso offline.
- En las pruebas semanales no se observaron orígenes HTTP externos. El [smoke offline](reports/SUPPLIER-CATALOG-01-R19-OFFLINE.json) corresponde a la ruta de la aplicación conservada, preparada y sin preparar, POS y Caja. Registra por separado los intentos de arranque del POS contra qa.invalid. No se añadió tráfico de aplicación.

### Reproducción

Crear dos copias desechables de este commit con dependencias instaladas y perfiles sintéticos sin datos comerciales. Aplicar solo en B con `git apply scripts/qa/supplier-catalog/r19-isolation.patch` y ejecutar allí `npx vitest run --maxWorkers=1 supplierGeneration`. Usar Chromium en /usr/bin/chromium y definir UPDATE_QA_PLAYWRIGHT con la ruta absoluta al módulo de Playwright. Compilar en ambas copias y servir una a la vez en el mismo puerto.

```sh
export VITE_SUPABASE_URL=https://qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa
export VITE_QA_SUPPLIER_READER=1
npx vite build --config vite.r12-qa.config.mjs --outDir dist-r12-qa
npx vite preview --outDir dist-r12-qa --port 4178 --strictPort
```

En otra terminal ejecutar desde A para cada servidor en orden A1, B1, B2 y A2 con un archivo distinto. El fixture requiere una fecha de negocio entre 2026-12-28 y 2030-01-03. Para diagnóstico separado servir B y cambiar SUPPLIER_QA_CPU_RATES a 6 y SUPPLIER_MODE a diagnostic.

```sh
export SUPPLIER_QA_BASE_URL=http://localhost:4178 SUPPLIER_GENERATION_QA=1
export SUPPLIER_QA_CPU_RATES=6,4 SUPPLIER_QA_OUTPUT=/tmp/A1.json
node scripts/qa/supplier-catalog/r18-weekly.mjs
```

# SUPPLIER-CATALOG-01 — R1.8

## NO-GO por esperas concurrentes y pausas

Base 09516b68 y main 029dd73e. Se mantuvieron v38, los tamaños de lote, todas las verificaciones de autoridad, el digest y la publicación atómica. Las pruebas integradas no habilitan la función en el menú.

### Método y alcance

En el mismo runner se alternaron compilaciones ligeras A–B–B–A, con perfiles nuevos. A corresponde al código funcional de R1.7 con la medición corregida. B incorpora el progreso durable de R1.8 y, solo en QA, un Worker de lectura de las dos tiendas de Proveedores. Los informes FINAL contienen la comparación final. Los informes WEEK y XLSX sin FINAL conservan la exploración previa que aisló el lector antes de cambiar la importación. TRACE se ejecutó aparte. Ninguna comparación descuenta el reposo.

El recorrido paginado anterior medía desde el inicio de la primera consulta hasta la respuesta de la segunda. Los 204,3 ms históricos son del recorrido. Las nuevas muestras guardan primera página, continuación y suma. Se calcula el percentil de cada serie por separado. No se suman percentiles ni se sustituye el límite conjunto por el individual.

### Tres proveedores de 1.967 ofertas

Se publicaron tres XLSX en React antes de aplicar la ralentización. Todos los códigos coinciden entre proveedores, con ceros iniciales, nombres empatados de tres en tres y precios finales 11.84, 12.84 y 13.84. Se cancela una actualización durante preparación y se vuelve a importar con precio 14.84 hasta revisión. Luego se descarta y se comprueba que las tres publicaciones y sus 5.901 filas siguen intactas. Se verifica el estado durable de ambos trabajos y se repite la consulta 500 ms después.

Cada serie incluye 20 muestras. Durante la preparación se lanza una secuencia de consultas sobre los precios anteriores. El primer acceso puede incluir arranque y la secuencia puede terminar ya en revisión. Para la revisión se miden además consultas exactas, fallidas y dos páginas por nombre. El código exacto devuelve tres ofertas. Las páginas de 10 y 50 usan prefijos para abarcar hasta 100 filas, con comprobación de orden, precio, proveedor, ausencia de duplicados y cursor. Tiempos en ms. C y N representan código y nombre.


|Caso|CPU|Durante C|Durante N|Exacta C|Exacta N|Fallo C|Fallo N|10 primera|10 segunda|10 total|50 primera|50 segunda|50 total|
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
|A1|6|1466|1724.5|89.7|98.2|121.6|90.6|173.1|178.6|322.6|488.6|997.2|1314.2|
|A1|4|687.5|555.4|48.9|84.9|70.3|105.5|60.9|139.2|198.6|231.6|349.5|535.2|
|B1|6|1511.9|575|23.9|21.5|20.1|21.4|32.2|29.5|61.6|46.3|161.7|195.8|
|B1|4|914.1|103.3|15.9|16|28.6|18.7|18.3|30.8|47.7|29|84.5|121.7|
|B2|6|1559.9|94.3|20.7|19.4|16.2|24.8|30.3|44.5|67|32.6|118.1|146.5|
|B2|4|727.8|113.4|19.9|13.8|21.7|19.1|35.2|20.5|55.2|26.9|104.7|127|
|A2|6|1349.6|925|85.7|102.5|88.4|90.8|101.2|188.1|277.9|466.2|809.3|1233.5|
|A2|4|1382.3|462.4|105.6|62.5|71.4|92.4|80.9|100.9|165|257.6|596.6|760.7|

El formulario no admite edición durante la importación. Se escribió en una sonda independiente sin alterar los bloqueos de la aplicación. Los P95 de escritura y clic miden desde el evento hasta dos callbacks de animación, una aproximación a respuesta visual. Las navegaciones son tiempos de extremo a extremo de Playwright sobre los botones reales. La cancelación incluye la confirmación por lectura de estado. El heap es el mayor de cuatro muestreos de la página en MB decimales, sin memoria del Worker. La pausa entre cuadros y la tarea máxima son brutas en actividad. El reposo dura cinco segundos.


|Caso|CPU|Escritura|Clic|Historial|Revisión|Cancelar importación|Descartar revisión|Tareas largas|Máx.|Reposo máx.|Pausa cuadros|Heap MB|
|---|---|---|---|---|---|---|---|---|---|---|---|---|
|A1|6|141.1|266.6|2856.4|639.1|1776.6|2008.2|104|409|71|549.9|42.4|
|A1|4|82.9|107|811.6|278.3|1209.7|1793.5|28|256|77|300|42.3|
|B1|6|108.4|375.3|1887.4|493.1|1544.7|3547.5|66|494|0|566.7|42.7|
|B1|4|115|188.8|1131.9|307.1|858.2|1341.3|16|169|0|166.7|41.1|
|B2|6|77.3|397|1899.9|582.9|1886.5|2559.4|57|354|59|416.6|45.7|
|B2|4|96.5|166.9|944.4|198.5|826|2098.4|14|278|101|299.9|41.3|
|A2|6|185.3|300.2|3681.6|595.1|1312.3|2987.8|87|382|0|449.9|44.1|
|A2|4|137.3|348.8|2239.2|607.8|1000|1753.1|40|212|154|233.4|44.3|

### Escenario extremo XLSX de 20.000 a CPU 6×

|Caso|P95 C|P95 N|C primera|C segunda|C total|N primera|N segunda|N total|Análisis|Preparar y revisar|Publicar|Largas|Máx.|Reposo máx.|Pausa cuadros|Heap final MB|
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
|A1|177.7|152.5|130.7|107.3|245|85.7|93.3|152.5|2698|71656|13975|195|290|0|433.4|14.2|
|B1|36.7|33.9|17.3|17.2|31.7|19.4|16.7|33.9|3280|87002|14422|270|309|55|400|36.0|
|B2|47.4|32.4|33.6|40.1|140.1|42.6|19.4|56.2|2685|87818|28775|384|416|0|666.6|28.8|
|A2|114.1|122.7|57.8|65.7|117.3|63.8|93.7|121.3|2674|77919|14827|225|354|64|433.4|20.5|

La serie extrema agrega consultas sobre importados, coincidencias de tres proveedores, fallidas y recorridos de dos páginas de tamaño dos. Los JSON desglosan los subgrupos. No se ejecutó la matriz completa porque el caso semanal y el extremo incumplen los criterios.

### Cambios y límites

La interfaz usa el progreso confirmado por Dexie. RED registró dos mensajes de preparación redundantes para dos lotes. GREEN registró cero, conservó 250 filas y rechazó una vista previa tardía. La opción de progreso durable libera el libro y las estructuras de duplicados al terminar el último lote. Antes de abrir la escritura se cede al planificador cuando está disponible y se vuelven a comprobar contexto y cancelación. No se cede dentro de la transacción.

El piloto se limita al harness sintético con VITE_QA_SUPPLIER_READER=1. Cada solicitud lleva un identificador y un nonce asociado a actor, sesión, dispositivo, tenant, base de datos y ambas generaciones. Se revalida antes de entregar y se invalida el Worker al cambiar el actor. El piloto acepta hasta 32 listas y páginas de hasta 50 filas. Solo devuelve la proyección necesaria para la prueba, sin credenciales ni permisos de escritura. No reemplaza el contrato completo del repositorio. Las pruebas cubren respuestas ajenas, autoridad revocada y A→B→A. La mejora de paginación se repite y justifica conservar el experimento en QA. Los números de B no representan la disponibilidad de ese lector en producción.


### Diagnóstico de la espera

En TRACE-WEEK el instrumento colocado sobre IDBDatabase.transaction no capturó escrituras. No se interpreta el vector vacío como ausencia de escrituras. Se repitió solo ese diagnóstico en TRACE-OVERLAP. El segundo instrumento observa la primera operación add o getAll de cada transacción de escritura sobre las ofertas y su evento complete. Para comparar ambos hilos se usa performance.timeOrigin + performance.now(). La hora de complete incluye el tiempo hasta la entrega del evento.

En la repetición de 6×, las 11 lecturas que esperaron más de 200 ms hasta la respuesta inicial de listas coincidieron con ventanas de escritura en las mismas tiendas. La espera más larga fue de 1.809 ms y estuvo enteramente dentro de una ventana de inserción de 1.988 ms. Una vez entregadas las listas, recuperar y proyectar las ofertas de esa consulta tardó otros 4 ms. Hay contención entre las transacciones readonly del lector y readwrite de preparación, que comparten el almacén de ofertas. La desigualdad entre código y nombre durante la carga también depende del orden fijo de la prueba, que consulta primero el código. La coincidencia temporal no permite descomponer con exactitud la espera de bloqueo, la programación del navegador y la CPU de cada continuación.

En TRACE-XLSX las 100 transacciones de inserción acumularon 56.353 ms de pared desde la primera inserción. El despacho de add con clonación sumó 15.778 ms, el acceso inicial a result 3.676 ms y postMessage 3.262 ms. El Worker de evidencia acumuló 786 ms de serialización y 195 ms de hash. React Profiler registró 350 ms de renderizado. La espera explícita de Dexie fue 274 ms. Son ventanas solapadas. El acumulador de mensajes etiquetado undefined corresponde al piloto de lectura que no usa el campo type de importación. La traza de código fuente identifica 202 ms en la finalización de la solicitud de escritura agrupada (dexie.js, línea 3416), incluyendo continuaciones, y 197 ms en el propio observador. No hay atribución unívoca para la pausa ligera de 494 ms durante el análisis semanal. No se descontó ninguna pausa.

### Decisión propuesta

Evaluar una separación física por generación de datos dentro de la misma base de tenant, con dos grupos de almacenes de ofertas y un manifiesto de lectura. Preparar la generación siguiente sin adquirir escrituras sobre las tiendas consultadas por el lector activo. La activación debe validar en su transacción todas las filas preparadas, el digest, el lease y la autoridad, y cambiar atómicamente el manifiesto. El lector debe verificar el identificador del manifiesto en la misma lectura que las ofertas y reiniciar si cambió. Antes de adoptar este diseño hay que cuantificar espacio, coste de mantener el resto de las versiones aún visibles y recuperación ante interrupción. No se introdujo esa evolución en v38. Mover las mismas consultas a otro hilo por sí solo no resuelve el bloqueo de almacenes.

### Reproducción

Usar el entorno sintético documentado en R1.4. Para A aplicar al código 09516b68 únicamente las modificaciones del harness de medición y dejar VITE_QA_SUPPLIER_READER sin definir. Para B usar el candidato con VITE_QA_SUPPLIER_READER=1 exclusivamente en la compilación de QA. Compilar con vite.r12-qa.config.mjs, servir cada variante sucesivamente en localhost:4178 y ejecutar en serie los comandos siguientes con un nombre de salida distinto por repetición. El harness de lectura se activa solo en su documento de QA. El smoke en /proveedores sigue usando la política y el lector normales.

```sh
export SUPPLIER_QA_BASE_URL=http://localhost:4178 SUPPLIER_MODE=light
export SUPPLIER_QA_SCREENSHOT_DIR=/tmp/shots18
SUPPLIER_QA_CPU_RATES=6,4 SUPPLIER_QA_OUTPUT=/tmp/week.json node scripts/qa/supplier-catalog/r18-weekly.mjs
SUPPLIER_QA_CPU_RATES=6 SUPPLIER_QA_ROWS=20000 SUPPLIER_XLSX=1 SUPPLIER_QA_OUTPUT=/tmp/extreme.json node scripts/qa/supplier-catalog/r12-react-acceptance.mjs
```

Para diagnóstico de B compilar con vite.r16-profile.config.mjs y VITE_QA_SUPPLIER_TRACE=1 además del lector. Ejecutar con SUPPLIER_MODE=diagnostic y solo CPU 6×. r17-attribution.mjs acepta directorio de build, prefijo de salida y JSON de diagnóstico. No publicar mapas ni perfiles de QA. Los JSON contienen las series de tiempos. Las rutas de capturas que apuntan a /tmp son temporales.

### Validación local

El primer HEAD 1cff530d falló la comparación de Shared Terminal Actor Runtime en una repetición de la renovación READY. RED reproducido con Date.now fijo durante preparación y renovación, que dejaba ambas expiraciones iguales. La prueba ahora avanza el reloj un segundo antes de renovar, mantiene la desigualdad estricta y verifica tanto la diferencia exacta como el vencimiento persistido. El comportamiento de producción sigue intacto.

Pasaron 203 pruebas de 14 archivos, ESLint y los builds POS y Store. El smoke verificó importación y consulta tras reinicio preparado, bloqueo específico sin preparación y disponibilidad de POS y Caja. El precaché de 44 entradas conserva 6.708.600 bytes sobre 6.725.000, con margen de 16.400. Se conservaron JS y CSS de Caja. El Bot es el único Worker precargado. El lector piloto no está en los builds de producción y Store no contiene el módulo.

# SUPPLIER-CATALOG-01 — R1.7

## NO-GO por pausas y paginación

Base del PR 2cc15bc1 e integración de main 029dd73e (#773) en 659ec091. La integración automática conservó la recuperación FIN01 y las optimizaciones PWA. En el test de intención financiera solo cambió la referencia a la versión vigente de Dexie.

### Consultas sobre publicaciones

La versión 38 añade [listId+normalizedName]. La prueba desde v37 verifica que una oferta existente con código y precio conservados queda indexada sin reescritura. El código usa [listId+barcode]. Se lee el estado publicado en la misma transacción de lectura que las ofertas. Hasta 32 listas se aprovechan sus metadatos directamente. Con más historial se obtienen las claves publicadas y se recuperan los padres faltantes de la página.

Se mezclan hasta cuatro rangos por turno, con hasta 32 ofertas por rango. Solo se retiene el mejor prefijo ordenado por clave y PK para continuar, además de la página solicitada. Si muchos empates cruzan el límite se busca por clave y PK. Las consultas con page pueden descartar varias páginas, por lo que conviene continuar con nextCursor. El coste depende del número de listas publicadas. Las listas legacy aún requieren una proyección por lista visible y consulta. No hay caché entre transacciones.

RED en la base integrada con 1.967 filas ocultas al abrir el índice global. GREEN con rangos de la lista publicada. Se cubren tres proveedores, precios, ceros iniciales, páginas de 45 filas, empates y archivo entre llamadas. En Chromium 6× se midieron 50 búsquedas por índice y tamaño tras calentamiento. Una consulta adicional instrumentada confirmó un rango de ofertas por índice sobre la única lista publicada. La siembra reparte las filas entre staging y archivo.

|Filas ocultas|P95 código ms|P95 nombre ms|
|---:|---:|---:|
|1.967|76,5|81,4|
|10.000|58,8|66,2|
|20.000|43,4|57,4|

En el flujo con publicación anterior real del entorno sintético, buscar Control al cancelar la activación pasó de 9.938,4 ms en R16-CANCEL a 38,4 ms en R17-CANCEL. Es una observación individual. La cancelación se midió hasta mensaje y estado local durable, verificado otra vez 500 ms después. Preparación 762,8 ms y revisión 1.606,3 ms, ambas sin filas residuales. Publicación 202,5 ms, conservando 1.967 filas preparadas invisibles y el estado READY. En los tres casos se comprobó que la lista anterior seguía publicada y consultable.

### XLSX de 20.000 a CPU 6× en Chromium

Ejecuciones ligeras en serie, perfil nuevo y el mismo fixture. A incorpora el índice y la mezcla por lista. B además acumulaba los contadores durante la validación, evitaba la colección de 200 referencias y trasladaba la selección ordenada de campos del digest al Worker. Se mantuvieron las 100 transacciones, los grupos de 25, las lecturas de 50, el digest por bloques de 100, la autoridad y los leases. Se descartó B porque aumentaron las tareas largas en ambas parejas, con peor paginación por nombre en B2. A conserva la implementación de integridad de R1.6.

|Variante|Análisis ms|Preparación y revisión ms|Publicación ms|P95 código ms|P95 nombre ms|Largas|Máxima ms|Pausa de cuadro ms|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|R1.6 histórica|2676|81867|15504|180,7|172,0|245|294|367|
|A1|3571|80579|16892|152,6|109,8|222|498|633|
|B1|2513|84681|25244|178,7|149,5|309|476|600|
|B2|3095|77611|15609|123,4|163,9|242|290|317|
|A2|3223|75489|16387|141,4|135,0|216|313|333|

|Subgrupo ligero|A1 código|A1 nombre|A2 código|A2 nombre|
|---|---:|---:|---:|---:|
|Importados|82,8|101,3|79,7|75,4|
|Tres proveedores|87,2|82,6|141,4|106,8|
|Sin resultado|116,8|87,4|102,0|75,8|
|Dos páginas|186,0|149,3|175,2|204,3|

Cada repetición de A tuvo cinco tareas superiores a 200 ms. La mayor de A1 ocurrió durante análisis y la de A2 durante preparación y revisión. Hubo también tareas largas en reposo. No se descontaron ni se extrapoló una causa para cada pausa ligera a partir de otra ejecución. El umbral por subgrupo se incumplió en A2. Se detuvo la validación antes de la matriz completa.

### Atribución separada

R17-ATTRIBUTION contiene tiempos y ubicaciones resueltas con los mapas de Vite y Dexie. El diagnóstico de A registró 266 ms en la finalización de la transacción de búsqueda (dexie.js línea 992, envoltorio de callbacks), 226 ms en la entrega de getAll (línea 3552) y 225 ms al recibir el mensaje de Worker (supplierImportWorkerClient.js línea 84). La duración incluye las continuaciones del callback. No prueba que esos tiempos completos correspondan al coste interno de IndexedDB. La máxima instrumentada fue de 612 ms durante análisis, sin atribución completa a un solo script.

El tiempo acumulado de pared en inserciones fue 57.545 ms. El despacho de add con clonación sumó 16.511 ms. El acceso inicial a result para observar deserialización sumó 4.744 ms y el despacho postMessage 3.298 ms. En el Worker se midieron 977 ms de serialización y 252 ms de hash. La espera explícita de Dexie sumó 460 ms, los controles de autoridad 3.912 ms y el render React 492 ms. Son ventanas superpuestas y algunas incluyen instrumentación. El trabajo pendiente se concentra en las entregas y continuaciones de IDB y Worker en el hilo principal. No se justifica ampliar el lease ni retirar controles de integridad.

### Reproducción del candidato

Usar el entorno sintético de R1.4 y las variables del escenario ligero de R1.6. En copia de trabajo, compilar vite.r12-qa.config.mjs y servir por localhost:4178. Desde la raíz ejecutar con Node los scripts de scripts/qa/supplier-catalog, con salidas separadas del histórico.

- r12-react-acceptance.mjs con SUPPLIER_MODE=light, SUPPLIER_XLSX=1, SUPPLIER_QA_CPU_RATES=6, SUPPLIER_QA_ROWS=20000 y SUPPLIER_QA_OUTPUT distinto en cada repetición.
- r17-hidden.mjs, r16-cancel.mjs con SUPPLIER_QA_CANCEL_OUTPUT y r12-offline-react-acceptance.mjs con SUPPLIER_QA_OFFLINE_OUTPUT. El smoke preparado tras reinicio verificó consulta e importación. El perfil sin preparación mostró el bloqueo local y permitió POS y Caja. Se conservan los fallos sintéticos contra qa.invalid.
- Para diagnóstico compilar vite.r16-profile.config.mjs en otro directorio, servirlo en el mismo puerto y ejecutar r12-react-acceptance.mjs con SUPPLIER_MODE=diagnostic y salida docs/reports/SUPPLIER-CATALOG-01-R17-DIAGNOSTIC.json. Pasar el directorio compilado a r17-attribution.mjs. Los mapas ocultos pertenecen solo al build de diagnóstico.

### Integración

Pasaron 200 pruebas focales de 13 archivos, ESLint, POS y Store. Las auditorías del build integrado confirmaron 44 entradas y 6.708.600 bytes de precaché sobre 6.725.000, con margen de 16.400 bytes. Caja conserva JS y CSS. El Bot es el único Worker precargado. No se encontraron assets de Proveedores en el arranque ni en Store.

# SUPPLIER-CATALOG-01 — R1.6

## NO-GO por tareas largas

Base ba7fbda7, main 505a3e46. Intervención local sobre consultas, pruebas y mediciones. Se mantienen el digest dentro de la transacción, los límites de lease, la autorización y el aislamiento.

### A/B intercalada antes del ajuste de consultas

Chromium, XLSX de 20.000 ofertas, CPU 6×. Mismo escenario sintético y perfil nuevo en cada ejecución. A usa 100 filas por lectura y grupos de 50 por inserción. B usa 50 y 25. Ambas mantienen 200 filas por transacción de staging y 100 por bloque de digest. Tiempos en ms. Total suma análisis, preparación con revisión y publicación.

|Orden|Análisis|Preparación|Publicación|Total|Tareas largas|Máxima|Pausa entre cuadros|
|---|---:|---:|---:|---:|---:|---:|---:|
|A1|3671|60114|17355|81140|251|348|533|
|B1|2359|75261|14317|91937|206|276|333|
|B2|2562|73334|15962|91858|199|404|450|
|A2|3210|68734|14345|86289|287|413|467|

Se mantiene B. En promedio, 202,5 frente a 269 tareas largas y 391,5 frente a 500 ms de pausa máxima entre cuadros. El coste medio adicional fue de 8.183 ms (+9,8 %). Dos repeticiones por variante permiten orientar la elección, sin asegurar que la diferencia sea estable.

### Consultas y regresiones

RED de lista legacy de 500 filas y página de diez resultados reproducido con 60 lecturas del índice compuesto tanto por código como por nombre. GREEN con seis por consulta, incluida la lectura que comprueba el fin del índice. El mapa por listId vive solo durante la proyección de esa página. La prueba verifica evidencia intacta y exclusión al archivar. El prefijo de nombre con hasta 128 coincidencias reutiliza la lectura de claves y los dos grupos de solicitudes de la búsqueda exacta. Las continuaciones de nombre y conjuntos mayores conservan el cursor. Se probó el orden al eliminar la fila del cursor.

Además de 20 consultas sobre filas distintas de la importación, la entrada QA crea 20 códigos con ceros iniciales en cinco listas sintéticas. Se comprueban tres proveedores publicados con precios finales 11.84, 13.84 y 14.84 MXN y se excluyen una lista archivada y otra en preparación. Las búsquedas de nombre usan tildes. Se mide cada continuación junto con la primera página. Cada grupo tiene 20 muestras por índice. Los informes conservan las muestras individuales.

|P95 ligero a 6×, ms|Código|Nombre|
|---|---:|---:|
|Importación XLSX|133,1|108,3|
|Tres proveedores|195,6|172,0|
|Sin coincidencias|73,8|57,5|
|Dos páginas|189,4|199,3|
|Conjunto antes de agrupar prefijos|134,0|260,0|
|Conjunto final|180,7|172,0|

El P95 de código aumentó en esta repetición. La variabilidad impide asegurar que el resultado se mantenga. El modo ligero final registró 2.676 ms de análisis, 81.867 de preparación y revisión, 15.504 de publicación, 245 tareas largas y un intervalo máximo de 367 ms entre cuadros. Seis tareas superaron 200 ms, con máximos de 294 en análisis, 266 en consultas y 252 en preparación. La matriz completa quedó condicionada a superar este escenario.

### Diagnóstico independiente

Antes del ajuste se observó un callback de cursor de nombre de 236 ms. En la compilación final instrumentada, las respuestas de Dexie tras inserciones alcanzaron 331 y 222 ms, la lectura de evidencia durante publicación 228 ms y el cierre de una transacción de consulta 226 ms. El callback de medición de cuadros también alcanzó 264 ms. El reposo de cinco segundos del modo ligero final no registró tareas largas. No se descontaron pausas ni se atribuyó la totalidad de cada callback a CPU propia de la aplicación.

En el diagnóstico final las 100 transacciones de inserción acumularon 59.314 ms desde la primera inserción. El despacho síncrono de add, incluida la clonación, sumó 17.160 ms. Las lecturas de índice tardaron 18.171 ms hasta la respuesta. Dexie.waitFor acumuló 409 ms y 63 lecturas internas. Se midieron 2.746 ms en postMessage con serialización, 3.802 en verificaciones de autoridad y 284 en render React con Profiler. Son ventanas superpuestas, no medidas puras de CPU ni sumandos. No se aisló la serialización interna del navegador del resto del despacho. El diagnóstico tuvo un P95 de nombre de 316,5 ms en búsquedas fallidas. La aceptación usa el modo ligero.

### Cancelación y recuperación

Con una publicación anterior del mismo proveedor y CSV de 1.967 filas a 6×, se midió desde el clic hasta observar mensaje y estado durable. Preparación 747 ms y revisión 2.381,9 ms, ambas con trabajo cancelado, lista eliminada y cero filas preparadas. Publicación 472,2 ms, con reversión a READY y 1.967 filas ocultas. Se repitió la lectura 500 ms después y se verificaron la publicación anterior y cero coincidencias parciales. El tiempo incluye la detección y lectura del estado. El smoke offline verificó reinicio preparado con consulta e importación, bloqueo específico sin preparación y acceso a POS y Caja. Los fallos de arranque sintético contra qa.invalid se conservan en el informe.

### Reproducción

Informes en docs/reports/SUPPLIER-CATALOG-01-R16-*.json. Usar directorios de salida independientes para preservar el histórico. Para A/B partir de ba7fbda7, cambiar exclusivamente limit(50) de inspectStagedOffers a 100 y ambos pasos de 25 en stageSupplierImportBatch a 50 para A. Compilar cada variante con vite.r12-qa.config.mjs y servirlas sucesivamente en el puerto 4178 en el orden indicado. Para las consultas finales usar el HEAD de R1.6. El perfil sintético y el ejecutable Chromium son los de R1.4.

```sh
export SUPPLIER_QA_BASE_URL=http://localhost:4178 SUPPLIER_QA_SCREENSHOT_DIR=/tmp/shots16
export SUPPLIER_QA_ROWS=20000 SUPPLIER_QA_CPU_RATES=6 SUPPLIER_XLSX=1
# Con el servidor de vista previa de vite.r12-qa.config.mjs
SUPPLIER_MODE=light SUPPLIER_QA_OUTPUT=/tmp/light.json node scripts/qa/supplier-catalog/r12-react-acceptance.mjs
SUPPLIER_QA_OFFLINE_OUTPUT=/tmp/offline.json node scripts/qa/supplier-catalog/r12-offline-react-acceptance.mjs
node scripts/qa/supplier-catalog/r16-cancel.mjs
# Servir en su lugar la compilación de vite.r16-profile.config.mjs
SUPPLIER_MODE=diagnostic SUPPLIER_QA_OUTPUT=/tmp/diagnostic.json node scripts/qa/supplier-catalog/r12-react-acceptance.mjs
```

Pasaron 123 pruebas focales de nueve archivos, ESLint y los builds POS y Store. Precaché de 44 entradas, 6.720.461 de 6.725.000 bytes. Margen de 4.539 bytes. Caja conserva JS y CSS y Proveedores sigue fuera del arranque.

# SUPPLIER-CATALOG-01 — R1.5

## NO-GO por rendimiento

Base d2d3c77f con main 505a3e46. En RED fallaron cuatro controles de promoción desconocida, recuento mixto, promoción vencida y publicación futura. En GREEN pasaron las 120 pruebas focales en nueve archivos, incluidos los controles de R1.4, contenido mutado, filas sobrantes, medianoche del negocio y último día inclusivo.

### Disponibilidad y consulta

El digest incluye la base estructural, el recuento y la bandera de calidad. La clasificación común exige evidencia de ausencia de promoción (N/A) o una promoción confirmada compatible. La publicación vuelve a inspeccionar las filas en su transacción y solo admite sustituciones con oferta disponible ese día. El calendario cambia al llegar la medianoche local y al recuperar la vista. Las listas anteriores a R1.5 se proyectan al leerlas, sin reescribir el digest. Esto puede requerir recorrer sus ofertas por páginas de 100.

La consulta exacta lee hasta 129 claves. Con hasta 128 coincidencias agrupa las lecturas de listas y recupera únicamente las ofertas publicadas de la página en la misma transacción. Con más coincidencias conserva el cursor anterior. El índice y la paginación por nombre siguen iguales.

### Chromium a 6× con datos sintéticos

Tiempos en ms. Cada par ligero y diagnóstico usa la misma compilación. R1.4 tenía instrumentación. BASELINE identifica la primera prueba de R1.5 con búsqueda agrupada, antes de ajustar el trabajo por turno. Reposo muestra el número de tareas largas en cinco segundos antes de la carga. Las ventanas tienen duraciones distintas.

|Versión y modo|Formato|Filas|Análisis|Preparación y revisión|Publicación|P95 código|P95 nombre|Largas|Máxima|Pausa entre cuadros|Reposo|
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|R14|CSV|10000|1286|35849|10802|267.1|196.4|111|228|417|—|
|R14|CSV|20000|1665|71574|17913|221.2|143.7|204|574|583|—|
|R14|XLSX|10000|2375|35071|9779|226.4|181.6|97|268|400|—|
|R14|XLSX|20000|3068|79141|15674|211.4|117.8|244|319|583|—|
|R15-BASELINE-LIGHT|CSV|10000|1155|27905|8285|85.6|100.3|97|332|317|3|
|R15-BASELINE-LIGHT|CSV|20000|693|59088|12593|162.1|128.7|174|302|350|1|
|R15-BASELINE-LIGHT|XLSX|10000|2810|29566|8774|130.4|127.2|103|336|583|1|
|R15-BASELINE-LIGHT|XLSX|20000|3510|67796|17379|196.7|167.8|232|398|550|2|
|R15-BASELINE-DIAGNOSTIC|CSV|10000|1723|35853|9071|139.3|106.1|137|384|567|2|
|R15-BASELINE-DIAGNOSTIC|CSV|20000|1183|77274|18211|157.5|135.1|294|589|650|1|
|R15-BASELINE-DIAGNOSTIC|XLSX|10000|2416|36638|9271|161.4|171.9|150|543|933|0|
|R15-BASELINE-DIAGNOSTIC|XLSX|20000|2887|67456|17297|140.7|106.2|245|380|517|1|
|R15-LIGHT|CSV|10000|1928|42910|11044|153.8|125.3|153|347|467|1|
|R15-LIGHT|CSV|20000|1413|92781|21842|155.3|161.3|289|519|550|0|
|R15-LIGHT|XLSX|10000|2050|46559|11924|171.4|176.8|180|419|467|1|
|R15-LIGHT|XLSX|20000|2709|93977|19154|227|200.7|317|352|367|0|
|R15-DIAGNOSTIC|CSV|10000|1951|44368|9538|131.6|121.6|155|349|550|1|
|R15-DIAGNOSTIC|CSV|20000|1520|95043|18374|136.8|141.4|295|557|567|0|
|R15-DIAGNOSTIC|XLSX|10000|2163|52367|10570|100.1|116.3|201|376|433|1|
|R15-DIAGNOSTIC|XLSX|20000|2900|97939|18402|177.3|222.3|309|426|567|1|

### Atribución y límites

El modo ligero observa tareas largas y fotogramas sin intervenir IndexedDB ni Worker. El diagnóstico añade interceptores, medición CDP y atribución de scripts por fotograma. En la primera ronda se observaron callbacks de IndexedDB y espera de Dexie durante preparación y publicación, además de un clic de React de 416 ms en CSV de 20.000. Se redujo el trabajo de validación e inserción a grupos de 25 dentro de la transacción de 200 y las lecturas a 50 por turno manteniendo bloques de digest de 100. Se memoizaron vista previa y opciones de columnas.

Persisten pausas en ambos modos. En CSV de 20.000 el diagnóstico registró una tarea de 557 ms durante consultas y un callback de IndexedDB de 511 ms. En reposo también hubo pausas, incluso un intervalo de 217 ms entre cuadros en XLSX ligero de 20.000. El control no permite descontarlas de la carga ni atribuir cada tarea a una función. La primera ronda ligera sí cumplió los cuatro P95 por código, pero la repetición XLSX de 20.000 incumplió ambos P95. No hay evidencia de mejora estable de la interfaz. Se detuvo la validación antes de la matriz completa.

Para repetir, usar la compilación QA de R1.4 en el puerto 4178 y ejecutar `node scripts/qa/supplier-catalog/r15-critical.mjs` en una copia de trabajo para preservar los JSON. El script solo inicia la matriz completa si pasan los ocho casos críticos. Los informes R15-CANCEL registran 0,8 y 2 ms de despacho de clic al cancelar importación y publicación y cero coincidencias visibles. Estos tiempos no miden la duración del rollback.

### Offline y builds

POS y Store compilaron. El precaché conserva 44 entradas y 6.720.461 de 6.725.000 bytes, con Caja y sin Proveedores. R15-OFFLINE acredita consulta e importación tras reinicio preparado, bloqueo específico sin preparación y acceso a POS y Caja. El informe conserva los fallos de arranque contra qa.invalid y de recursos ausentes en el perfil sin preparar.

# SUPPLIER-CATALOG-01 — R1.4

## Dictamen NO-GO

Sobre 41ddc51d y main 505a3e46. Se corrigió la sustitución. Quedan tiempos de búsqueda y pausas por encima de 200 ms.

### Disponibilidad y seguridad

La revisión conserva counts.valid como calidad estructural y acredita por separado usableOfferCount y usable. Se inspeccionan las ofertas persistidas, incluidos importes, moneda, conflictos, código, descripción y compatibilidad promocional. Se compara el día del negocio al sustituir. La activación vuelve a derivar la disponibilidad dentro de su transacción, comprueba el resumen incluido en el digest y conserva las restricciones de vigencia. Una lista incompleta puede mantenerse separada. Una nueva revisión vuelve a derivar la disponibilidad si cambió el contexto comercial.

En RED se publicaron indebidamente cinco sustituciones con conflictos, bandera manipulada, precio ausente, promoción de vigencia desconocida o moneda distinta. GREEN incluye esos casos, cero contradictorio, lista inválida y sustitución válida. Las 113 pruebas focales pasaron, incluidas las mutaciones de contenido, los excedentes tras READY y la paginación con empates y cambios de estado. Lint focalizado y builds POS/Store aprobados. Precaché de 44 entradas, 6.720.461 de 6.725.000 bytes. Proveedores queda fuera del precaché.

La búsqueda recorre claves de índice en una transacción de lectura con autoridad. El campo opcional after recibe nextCursor de la página anterior para continuar por clave y clave primaria. Si se usa solo page se cuentan desde el inicio las claves visibles, sin cargar el contenido descartado. El estado se lee en cada consulta. Cuando solo hay listas ocultas se consulta el índice de estado antes de continuar. Las coincidencias ocultas con muchos nombres distintos aún pueden requerir recorrer muchas claves si hay otras listas publicadas.

### Alternativas reducidas

El archivo R14-COMPARE conserva la exploración inicial. R14-ALTERNATIVES registra la comparación reproducible final en una base sintética aislada. En 20.000 filas a 6×, los lotes de 100, 200 y 200 divididos en cuatro grupos de 50 dieron respectivamente 22.434, 19.651 y 19.169 ms, con 103, 95 y 70 tareas largas. Se eligieron 200 por mensaje y transacción con grupos de 50 y progreso visual como máximo cada 150 ms salvo el cierre.

En la misma muestra, esperar al Worker por página consumió 5.067 ms y 232 lecturas internas. El SHA-256 síncrono en porciones de 25 consumió 16.881 ms y cero lecturas internas. Solapar el Worker con una lectura real del índice consumió 3.868 ms y 33 lecturas internas. Se eligió esta última alternativa con una sola petición en vuelo. La última respuesta se incorpora antes de activar. Dexie.waitFor sigue siendo necesario si la lectura termina primero. Las cifras aisladas no son las del flujo completo. En particular el solapamiento no redujo las lecturas internas en todos los escenarios.

### Matriz integrada en Chromium

Cada fila incluye análisis, preparación con revisión, publicación, transacciones de inserción, tiempo acumulado de esas transacciones, tiempo de CPU del hilo medido por CDP durante preparación, lecturas internas de espera de ambas inspecciones, mayor P95 entre código y nombre, número de tareas largas, tarea máxima, pausa máxima entre fotogramas y heap JS final. Tiempos en ms y memoria en MB decimales. El tiempo de transacción es de pared e incluye trabajo y espera. CPU e IndexedDB se superponen y no se suman. El heap final no es un pico. El observador incluye al entorno de prueba, sin atribución concluyente por tarea.

|Formato|CPU|Filas|Análisis|Prep.|Publ.|Tx|Tx ms|CPU ms|Espera lecturas|P95|Largas|Máx.|Pausa|MB|
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|CSV|4|1967|859|4858|2113|10|2016|4384|57|59.8|18|216|300|25.2|
|CSV|4|10000|665|18241|6677|50|8394|15432|244|160.4|38|213|450|15.9|
|CSV|4|20000|1153|49157|9656|100|31231|37674|337|184.2|117|322|383|21.2|
|CSV|6|1967|911|10081|3934|10|4380|8813|39|179.9|37|346|433|15.6|
|CSV|6|10000|1286|35849|10802|50|18514|30386|157|267.1|111|228|417|24.3|
|CSV|6|20000|1665|71574|17913|100|40845|57526|334|221.2|204|574|583|14.4|
|XLSX|4|1967|1268|5589|2273|10|2259|4884|60|56.4|20|180|300|24.9|
|XLSX|4|10000|2190|20526|4965|50|11665|17199|182|55|44|152|367|35.4|
|XLSX|4|20000|1608|51778|10959|100|31253|38728|334|91|115|226|250|42.4|
|XLSX|6|1967|903|12892|4007|10|6139|11069|50|149|50|250|350|27.2|
|XLSX|6|10000|2375|35071|9779|50|18813|28977|183|226.4|97|268|400|36.6|
|XLSX|6|20000|3068|79141|15674|100|47351|62565|368|211.4|244|319|583|14.5|

La referencia CSV R1.3 de 20.000 filas a 6× registró 87.685 ms de preparación, 17.536 de publicación, 249 tareas largas, 425 ms de tarea máxima y 220,6 ms de P95. R1.4 reduce la preparación y la cantidad de tareas, pero el máximo empeora a 574 ms y el P95 sigue fuera del objetivo. No se acredita que todas las pausas pertenezcan al módulo. No hay referencia histórica XLSX completa.

Los informes R14-CSV y R14-XLSX incluyen fases de FileReader, postMessage, ANALYZE, BATCH, HASH_EVIDENCE_BATCH y renderizado de fotogramas lentos. Los tiempos de mensajes incluyen ida y vuelta. La cancelación de staging ocultó el control en 140 y 117 ms respectivamente. R14-CANCEL pulsa el control durante el hash de revisión y publicación y comprueba cero resultados visibles. clickMs mide despacho, no duración del rollback. R14-OFFLINE acredita reinicio preparado con consulta e importación y perfil autorizado sin preparación con fallback y navegación a Caja y POS. Las peticiones fallidas a qa.invalid pertenecen al arranque sintético y se conservan en el informe.

### Reproducción

Con Chromium y UPDATE_QA_PLAYWRIGHT apuntando al módulo index.mjs de Playwright, ejecutar desde la raíz en una copia de trabajo. Usar el perfil sintético de CI. La matriz corre en serie sin compilaciones paralelas. El servidor de vista previa se ejecuta en otra terminal.

```sh
export VITE_SUPABASE_URL=https://qa.invalid
export VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa
node scripts/qa/supplier-catalog/r14-compare.mjs
npm run build
npm run build:store
SUPPLIER_QA_PRECACHE_OUTPUT=docs/reports/SUPPLIER-CATALOG-01-R14-PRECACHE.json node scripts/qa/supplier-catalog/r12-precache-report.mjs
npx vite build --config vite.r12-qa.config.mjs
npx vite preview --outDir dist-r12-qa --port 4178 --strictPort
# Segunda terminal
node scripts/qa/supplier-catalog/r14-matrix.mjs
```

## R1.3 — Publicación

En el flujo normal se leen las ofertas dos veces. La finalización genera la revisión en su propia transacción. La publicación vuelve a calcular la evidencia desde las filas persistidas dentro de la transacción de activación. Una revisión solicitada por separado, por ejemplo al reanudar, vuelve a inspeccionar la lista.

Cada inspección contrasta la cardinalidad del índice simple de lista con la secuencia completa del índice compuesto. Verifica identidad y orden hasta una página vacía. El Worker recibe hasta 100 registros de evidencia y calcula SHA-256 sobre su JSON. Dexie.waitFor mantiene la transacción abierta hasta recibir la respuesta. El Worker carece de acceso a la base y al actor. La revisión anterior al cambio de formato del digest no sirve para publicar una preparación de R1.2. Debe descartarse y volver a prepararse. Las listas publicadas no se reescriben.

Los cuatro cambios de contenido y los excedentes de 200, 400 y 20.000 fallaron en 204ca0d7 y pasan con la verificación transaccional. Los controles de 199 y 201 ya rechazaban el excedente.

Para repetir la medición, compilar con vite.r12-qa.config.mjs, servir dist-r12-qa y ejecutar r12-react-acceptance.mjs con SUPPLIER_QA_BASE_URL, SUPPLIER_QA_OUTPUT y SUPPLIER_QA_SCREENSHOT_DIR separados de los informes históricos. SUPPLIER_XLSX=1 selecciona Excel. El perfilador CDP se activa solo con SUPPLIER_PROFILE=1. Los tiempos de mensajes incluyen ida y vuelta. Las medidas de fotogramas lentos se superponen con las de operaciones. La memoria informada corresponde al heap JS al terminar cada escenario.


## Dictamen

**NO-GO para cerrar la fundación.** Los escenarios UI pasan publicación y consulta local con 1.967, 10.000 y 20.000 ofertas. Sin embargo, bajo CPU 4x/6x se observan long tasks del hilo de ventana de hasta 3.174 ms (sin atribución fiable a un frame JS concreto); la condición de evitar bloqueos de interfaz no queda satisfecha. Los P95 calientes de búsqueda quedan bajo 200 ms. El tráfico anónimo de arranque/navegación BASE/CANDIDATE y el flujo Supplier Pro/admin sintético no presentan requests externos nuevos; la comparación del tráfico real de licencia/sync con una sesión autorizada queda pendiente.

La rama `feat/supplier-catalog-01-local-foundation` conserva el R1.2 sobre `ba5ab7d0` e integra `origin/main` `505a3e465bea290dc3804039bc669890b4f0bd74` (#771 Caja), que es ancestro de la rama. Consultar el PR #774 para el HEAD y CI finales.

## R1.2 — RED/GREEN y aceptación

- **Evidencia de publicación:** RED de oferta eliminada después de READY y de corrección/cambios de lista después de revisar; GREEN rechaza conteos/evidencia obsoletos y conserva la lista anterior. El digest incluye identidad del proveedor/lista, ofertas, moneda, vigencia, zona, mapeo/revisión y snapshot de solapamientos; la decisión del operador se comprueba dentro de la transacción.
- **Lease y autoridad:** GREEN para expiración durante el cursor de publicación, rechazo sin publicación parcial, actor generation, dueño, sesión, tenant y lease vigente. No se renueva un lease vencido ni se adopta READY desde otra autoridad.
- **Offline:** Chromium 156 preparó JS, dependencias, estilos y Worker, cerró el contexto, reabrió el mismo perfil sin red, consultó datos durables e importó/publicó CSV mediante el Worker cacheado. La comprobación usa Cache Storage real. El reporte offline registra además RPC sintéticas normales de arranque del harness (`get_business_profile_anon`, `get_legal_policy_state`) a `qa.invalid`; no son tráfico de Proveedores.
- **Perfil limpio sin preparar:** el Service Worker tomó control y el caché no contenía assets de Proveedores. Al entrar offline a `/proveedores` sin licencia/admin, la app cayó en la vista local de recuperación con texto de modo offline; no hubo `pageerror` ni requests fallidos. Ese perfil no tenía autoridad para atravesar `SupplierCatalogRouteGate`, así que no demuestra el mensaje específico de preparación ni que POS/Caja funcionen con una sesión autorizada; esos dos puntos quedan pendientes.
- **Autorización/UI:** el componente React se montó con `actorRuntimeController`, política y tenant runtime reales más licencia/admin sintéticos; Pro/admin pasó y Free/Staff fueron bloqueados. Diez capturas cubren 320, 360, 390, 1024 y 1280 px, tema claro/oscuro; no se observó overflow de página y el enfoque por teclado tiene outline sólido de 3 px.
- **Moneda/promoción:** pasan USD/€, EUR/£ como contradicciones con evidencia conservada; MXN, USD, EUR válidos y `$` contextual. La fila Farmalive `7509546039152;CREMA DENT COLGATE MFP 22 ML;18.20;N/A;N/A;17.84` es utilizable a 17.84 y conserva N/A sin inventar fechas.
- **Importación real en React (ms):**

  | CPU | Ofertas | Análisis | Staging + revisión | Publicación | P95 código/nombre | Long task máx. |
  | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
  | 4x | 1.967 | 1.400 | 6.105 | 3.120 | 44,7 / 44,9 | 485 |
  | 4x | 10.000 | 2.757 | 26.969 | 9.999 | 37,1 / 46,7 | 1.916 |
  | 4x | 20.000 | 3.918 | 53.137 | 18.423 | 65,5 / 36,3 | 2.650 |
  | 6x | 1.967 | 947 | 8.350 | 4.093 | 156,2 / 141,1 | 686 |
  | 6x | 10.000 | 5.001 | 48.821 | 17.339 | 147,1 / 165,0 | 2.979 |
  | 6x | 20.000 | 4.451 | 104.658 | 28.888 | 105,6 / 104,9 | 3.174 |

  Todas las búsquedas P95 medidas quedaron debajo de 200 ms. El observer informa `containerType: window` y `name: unknown`; el perfil de publicación muestra coste en callbacks Dexie/IndexedDB, política/runtime y consultas del harness. Por ello no atribuyo la tarea de análisis a un archivo sin evidencia. Los máximos y gaps de frame sí son bloqueantes para GO hasta aislar y resolver su causa. Artefacto: [SUPPLIER-CATALOG-01-R12-REACT.json](reports/SUPPLIER-CATALOG-01-R12-REACT.json).
- **Offline y capturas:** [SUPPLIER-CATALOG-01-R12-OFFLINE.json](reports/SUPPLIER-CATALOG-01-R12-OFFLINE.json); diez PNG en `reports/SUPPLIER-CATALOG-01-R12-SCREENSHOTS/`.
- **PWA/builds:** POS y Store compilaron limpios con las variables sintéticas de CI. El Service Worker tiene exactamente 44 URLs únicas y **6.720.461 / 6.725.000 bytes**, margen **4.539 bytes**. Ningún asset Supplier entra al precaché; `bot.worker` es el único worker de arranque. JS y CSS de `CashCloseReceiptDialog` están presentes. Store no emite assets de Proveedores. Inventario: [SUPPLIER-CATALOG-01-R12-PRECACHE.json](reports/SUPPLIER-CATALOG-01-R12-PRECACHE.json).
- **Caja BASE/CANDIDATE:** `CajaPage.closedMovements.integration.test.jsx` pasó 26/26 en ambos worktrees con el mismo comando y carga serial. No se reprodujo regresión en los dos casos intermitentes; no se modificó lógica financiera.
- **PR127 Global Comparison:** los dos tests históricos fallan en BASE (`505a3e46`) y CANDIDATE por el mismo assert: `verify-dry-run` encuentra 16 ocurrencias globales y espera 2. Los archivos de esos workflows/tests no cambian en esta rama. La corrección necesaria es acotar la aserción al bloque/comando del overlay probado y contar sus dos modos; requiere trabajo separado en pruebas históricas. No se tocaron workflows de liberación ni SQL.
- **Red BASE/CANDIDATE:** builds POS con el mismo perfil sintético, Chromium aislado, arranque y navegación a `/caja`: 0 intentos externos por perfil y ninguna diferencia. El flujo React Supplier Pro/admin también registró 0 externos. El harness offline que monta el App shell registra RPC sintéticas normales de licencia/estado legal a `qa.invalid`; el tráfico de una sesión autorizada no se ejercitó. Evidencia: [SUPPLIER-CATALOG-01-R12-TRAFFIC.json](reports/SUPPLIER-CATALOG-01-R12-TRAFFIC.json).
- **Suites locales:** suite de proveedores/PWA/layout/arquitectura focal: 93/93; suites de proveedores, DB, tenant, backup/restore/transfer y auth: 952 pasaron, 1 omitida. El comparador PR127: 29/31 tanto en BASE como CANDIDATE por los dos fallos compartidos descritos arriba.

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

Pruebas locales del estado actual: importador/repositorio **22/22**; suite focal de proveedor, esquema/tenant, backups/restauración/transferencia, autoridad y finanzas **310/310**; arquitectura PWA/lazy routes **56/56**; comparador global PR #127 **29/29**. La corrida paralela inicial tuvo timeouts/fallos bajo carga; el benchmark de repositorio y la suite completa se repitieron de forma aislada/serial y pasaron.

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

## R1.12 — Identidad de consultas e historial paginado

Esta iteración parte del HEAD `4cf78e38f3f8d55ec1f2588cb0d1aef141a8b8b5` y conserva Dexie v38 y la implementación operativa descrita arriba. No reincorpora los pilotos experimentales de R1.8–R1.11.

- Las consultas de ofertas quedan ligadas a proveedor, lista, página y clave del contexto autorizado. La UI vacía precios, encabezados, paginación y errores incompatibles al cambiar de proveedor o autoridad; un contador de solicitud descarta éxitos, errores y estados de carga tardíos, incluso en A → B → A. La lectura durable comprueba en una transacción de solo lectura que el proveedor sigue activo y que la lista publicada pertenece a ese proveedor.
- Las publicaciones, sustituciones y archivos emiten invalidaciones locales entre pestañas con `BroadcastChannel`; el canal solo acelera la revalidación y no concede autoridad. `pageshow`, `focus` y el retorno a visibilidad vuelven a validar la lista y sus ofertas, por lo que una pestaña suspendida no depende de haber recibido la notificación.
- Proveedores activos y proveedores de historial se consultan por ventanas indexadas de hasta 31 filas para mostrar 30. Las versiones publicadas y archivadas se recorren con cursores estables por `importedAt` e id; no se materializan todas las versiones. La interfaz permite recorrer páginas y conserva la identidad del proveedor seleccionado aunque no esté en la ventana visible. No se cambia el esquema Dexie v38.
- Pruebas de comportamiento focalizadas cubren cambio A/B/A y respuestas fuera de orden, páginas invertidas y cierre durante lectura, archivo/sustitución local y entre pestañas, retorno tras suspensión, pérdida de autoridad, coexistencia de versiones y más de 30 proveedores/más de 20 versiones. Las pruebas de repositorio comprueban invalidación acotada por tenant, listas con fechas de importación empatadas y consultas de ofertas ocultas tras archivar.
- **D04 sigue pendiente:** no hay medición en un Android físico; Chromium de escritorio no acredita ese criterio. Conservar los límites de rendimiento vigentes hasta obtener evidencia del dispositivo.
- **D05 sigue sin causalidad confirmada:** el caso de Caja señalado por Shared Terminal Actor Runtime produjo un timeout intermitente de 15 s en el candidato (una repetición falla y otra pasa); el BASE pasó las dos repeticiones informadas. La repetición focalizada local volvió a observar el timeout una vez y luego pasó; el BASE local pasó. No se encontró diferencia en `CajaPage`, su prueba, `useCaja` ni servicios de Caja, y el error no incluyó una aserción fallida. No se modificó Caja ni se debilitó el test; el workflow final debe decidir si el delta queda 10/10.
- POS y Store compilaron con las variables sintéticas del perfil CI. POS conserva **44 recursos / 6.708.600 de 6.725.000 bytes**, margen **16.400 bytes**; JS/CSS de `CashCloseReceiptDialog` están presentes, `bot.worker` es el único Worker de arranque y Proveedores queda fuera del precaché. Store no emite assets de Proveedores. Inventario: [SUPPLIER-CATALOG-01-R12-PRECACHE-FINAL.json](reports/SUPPLIER-CATALOG-01-R12-PRECACHE-FINAL.json).

## R1.12.1 — Concurrencia de selección e invalidación

- Cada decisión de selección incrementa una generación propia, aun cuando vuelva a elegirse el mismo proveedor. `refresh()` captura esa generación, proveedor y página activa; valida el snapshot después de cada frontera asíncrona antes de actualizar proveedores, historial, preparación READY, mensajes, errores o carga. Un cambio de página o selección invalida el refresco pendiente y apaga su indicador de carga.
- La identidad de la consulta de ofertas se registra antes de iniciar IndexedDB y permanece identificable mientras la lectura está pendiente o visible. Un archivo de la lista consultada, su sustitución, el archivo del proveedor o el retorno de una pestaña invalidan la solicitud antes de releer. Los eventos de otra lista coexistente no cancelan esa consulta. Respuestas tardías de éxito o error no restauran contenido ni estados de una solicitud obsoleta.
- No hubo cambios de esquema, repositorio, Dexie v38 ni política de autoridad. Se conserva la validación transaccional existente y `BroadcastChannel` sigue siendo solo una señal de revalidación.
- La prueba real de página incluye **17 casos**: refresco tardío tras B, A→B→A, adopción READY, cambio de página, rechazo tardío, lectura inicial retenida durante archivo/sustitución/archivo de proveedor, retorno tras suspensión y coexistencia. La suite conjunta página/repositorio/política/runtime de actor terminó **103/103**. La aceptación Chromium usa dos pestañas del mismo perfil, IndexedDB real y `BroadcastChannel`; el precio sintético desaparece en la pestaña abierta y las búsquedas durables por código/nombre devuelven cero.
- Build POS limpio con el mismo perfil sintético de CI: **44 recursos / 6.708.600 de 6.725.000 bytes**, margen **16.400 bytes**. `CashCloseReceiptDialog` JS/CSS están presentes, el Worker de arranque sigue siendo solo Bot y los assets de Proveedores quedan fuera del precaché. ESLint focal y `git diff --check` pasan.
- **D04 permanece abierto** hasta validar con Android físico. No se infiere rendimiento Android desde Chromium.
- **D05 quedó aprobado en el HEAD auditado `4a08a810`:** Shared Terminal Actor Runtime Validation y el resto de workflows terminaron **10/10 PASS** en la ejecución [53173659632](https://github.com/fdxruli/Lanzo-POS/actions/runs/53173659632); la repetición observacional BASE/CANDIDATE también pasó. No se cambió Caja ni su prueba. La aprobación del CI del nuevo HEAD de R1.12.1 queda pendiente de la corrida exacta posterior al push.
