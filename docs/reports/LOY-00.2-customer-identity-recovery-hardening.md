# LOY-00.2 · Bloque 01

**Cierre de activación del 1 de diciembre de 2026.** Los PR #614 a #617 completaron la activación de las migraciones `20261129143225`, `20261201110000` y `20261201145040`. El ledger productivo registró 375 versiones. El dictamen histórico de este informe describe el estado observado en su fecha de emisión. El cierre está documentado en [Migraciones canónicas de producción](../SUPABASE_CANONICAL_PRODUCTION_MIGRATIONS.md).


**Actualización 2026-12-01:** PR #612 fue fusionado en `main` mediante el merge commit `919fa1b0544484b47d21e34e10a6676a2738479a`; su HEAD aprobado fue `9e01557dc71e8cea438e97946e97eca21fd6c10b`. La migración `20261129143225` no figura en el ledger productivo consultado. Permanece **ACTIVATION PENDING** porque no hay evidencia de cobertura del build compatible en todas las terminales habilitadas para despacho Cloud ni evidencia local de D05/cliente B. No se aplicó la migración durante LOY-00.3.

BASE `21de9d4cc761161ad7e2961298da92c4371f80d3`. GitHub confirma el merge y el HEAD funcional del PR #611, `6b120f9251581d17a97c9f2ee73b97f15510bccf`. Las ejecuciones 46266849654 y 46266849950 figuran exitosas. Los checks de Vercel para Lanzo POS y Lanzo Store en `main` también figuran exitosos. Dependencias instaladas con `npm ci` a partir del lockfile.

## Evidencia y cambios

- La lectura de catálogo productivo confirma `20261127054627` como última migración y RLS activa en clientes y ventas. Hay 54 ventas Cloud identificadas, todas con una fila de cliente del mismo negocio al momento de la consulta. La consulta fue agregada y omitió datos personales.
- La migración del candidato protege la escritura ordinaria de contado Cloud sin cambiar el contrato del recibo ni las tablas. El error PostgreSQL explícito permite recuperar el pedido vinculado tras una primera transacción rechazada. Un estado indeterminado conserva su protección.
- El borrador encolado y su outbox se persisten de forma atómica. Los ACK del drain deben confirmar el ID pedido. Una versión que el pull ya aplicó o conservó sigue disponible cuando llega un ACK anterior. Las operaciones Cloud de archivado llevan el contexto capturado a la confirmación local.
- El directorio muestra un error recuperable si falla la lectura y conserva una lista parcial visible si falla la paginación.
- El runbook de LOY-00.1 y los diagnósticos FIN01 siguen siendo el punto de entrada de soporte. D05 y cliente B requieren una lectura redactada en sus terminales originales. No se hicieron lecturas puntuales adicionales de las ventas candidatas ni se recreó el cliente.

## Validación y despliegue

El HEAD anterior `c18a410e84ac9986722ef73a702f6d486c8f3941` conserva las 521 pruebas focalizadas y las seis ejecuciones verdes del PR. El cierre agrega pruebas Dexie que leen la fila y el claim antes del RPC de alta, edición, archivado y reconciliación. Cubren fallo de persistencia, reanudación con la misma clave y rechazo de un ACK que llega después de expirar el claim.

El fixture PR338 ejecuta el dispatcher FIN01 v2 real, incluidos el contrato, la admisión de la licencia sintética, el motor de contado y el envoltorio del recibo. Exporta el SQLSTATE, mensaje y detalle capturados para que Vitest pruebe el adaptador Cloud y el ledger Dexie con esa respuesta. Se verifica venta invitada, cliente activo, rechazo de inexistente, archivado o de otra licencia, y el recibo original tras archivar. El transporte al navegador se simula con el error emitido por PostgreSQL. Las lecturas productivas fueron de catálogo.

### Escritores Cloud

| Escritor | Identidad y cobertura |
| --- | --- |
| Contado ordinario FIN01 v1 y v2, con o sin inventario | El dispatcher alcanza `pos_create_cloud_sale_cashier_legacy_r2b`. La migración protege al cliente identificado bajo lock de fila. El invitado sigue con ID nulo. |
| Crédito FIN01 v1 y v2 | El contrato existente valida el cliente activo por licencia bajo `FOR UPDATE` y establece la relación con el ledger de crédito. |
| División Cloud | Los hijos de contado usan los wrappers del motor protegido. El padre tiene su propia reconciliación y queda excluido de una futura acreditación hasta validar la identidad y el recibo por hijo. |
| Conversión ecommerce | Cuando finaliza por el contado ordinario hereda su guard. El contacto ecommerce queda excluido hasta una vinculación canónica explícita. |
| Entrega de apartado | Los escritores especiales consumen la identidad histórica del apartado y producen su propio recibo. Quedan excluidos hasta definir el contrato de elegibilidad correspondiente. |
| Shadow, Free y Local | Shadow sigue el contrato de réplica del PR #611. Free y Local conservan la autoridad IndexedDB. |

### Precache del arranque administrativo

El Preview de Vercel para `424eac79` emitió `assets/customerSyncHandler-TTdSDmI4.js` como recurso independiente requerido por el arranque. El patrón de precache cubría `posSyncBootstrapAutoCoordinator`, que registra el handler durante el arranque, pero omitía el nombre independiente. El Preview local anterior agrupó el handler dentro de ese coordinador, por lo que su manifiesto sí cubrió la dependencia. El log remoto establece la diferencia de agrupación. El factor ambiental que llevó a Rollup a elegir esa agrupación sigue sin aislarse.

`vite.config.js` incluye el patrón específico `assets/customerSyncHandler-*.js` para cubrir ambas formas de salida. Los límites de caché y las comprobaciones del Service Worker conservan sus valores. [Build de Vercel que detectó la omisión](https://vercel.com/fdxrulis-projects/lanzo-pos/AcmeNJCM8bR6hqzH8NHgdBzWqY8S)

### Activación

1. Completar los checks del HEAD y obtener autorización para el merge.
2. Desplegar el frontend compatible. Verificar el SHA activo y que las terminales que pueden despachar Cloud hayan cargado ese build. La previsualización de Vercel acredita el artefacto, mientras la cobertura de terminales se acredita por separado.
3. Antes de aplicar, guardar en el destino autorizado la salida de `pg_get_functiondef` y el catálogo del objeto. En la lectura del cierre, el escritor tenía OID `111339`, owner `postgres`, `SECURITY DEFINER`, `search_path` vacío, EXECUTE para `postgres` y `service_role`, y hash normalizado `cfe622050f457697e93f1dbb3c415360`. La última migración productiva seguía siendo `20261127054627`.
4. Aplicar únicamente `20261129143225`. El ancla y el hash impiden reemplazar una definición distinta. El lock timeout acota la espera de DDL a cinco segundos. El `FOR SHARE` del cliente serializa la validación y un archivado concurrente.
5. Confirmar OID, owner, grants, RLS, posición del guard, detalle del rechazo y registro de migración. Conservar los recibos existentes. Si se necesita revertir, usar una migración correctiva que restaure la definición respaldada mediante `CREATE OR REPLACE` y comprobar de nuevo el catálogo.

La activación productiva está pendiente de esta secuencia. Si un build antiguo recibe el rechazo, puede conservar el pedido protegido sin ofrecer recuperación guiada. Ese comportamiento exige esperar la cobertura del build compatible. Las mutaciones del directorio que agoten el presupuesto automático de reintentos conservan su mensaje, clave y propuesta para que el operador de origen pueda reanudar la misma operación desde el directorio.

## Aceptación final de Muse

1. En D05, comparar pedido, intento, dispositivo y recibo en la terminal original. Aplicar el runbook si se establece coincidencia. Un importe o lote común no acredita identidad.
2. En cliente B, conservar solo ID abreviado, estado de fila, estado del outbox, versión Cloud, cursor y coincidencia de negocio y actor. Usar una copia autorizada o lectura no destructiva.
3. Con dos terminales del mismo negocio, crear un cliente QA offline, reiniciar, reconectar y verificar confirmación y un único ID. Editar en paralelo y observar la conciliación o el conflicto.
4. Probar en un build habilitado cliente Cloud vigente, cliente todavía pendiente en Local y venta invitada. En el rechazo, verificar el pedido y corregir la selección. Ante una respuesta perdida, comprobar el recibo original y una sola aplicación de efectos.
5. Cambiar de actor o dispositivo con un resultado indeterminado y comprobar que la nueva sesión no se atribuya la operación ni pueda modificar el pedido protegido.

[Roadmap](../loyalty/ROADMAP.md) · [Hallazgos](../loyalty/FINDINGS-REGISTER.md) · [Contratos](../loyalty/TRANSACTIONAL-CONTRACTS.md)

## Cierre de presupuesto PWA y regresión diferencial · PR #612

La comparación reproducible con Node 24, el lockfile del PR y configuración Supabase sintética separa el problema previo del cambio del PR. La BASE `21de9d4cc761161ad7e2961298da92c4371f80d3` precargaba 6 915 518 bytes; el HEAD previo `117a466f4bedf915cc686498923fd86124308d87` precargaba 6 919 225 bytes. Ambos superaban el tope vigente de 6 510 000; el delta del PR era de 3 707 bytes. El fallo de presupuesto ya existía en BASE.

La causa principal era el arranque administrativo: `main.jsx` importaba las rutas públicas de forma estática, aunque sus solicitudes usan `NetworkOnly`. Eso arrastraba código y estilos de tienda al precache POS. El lector de cámara también importaba el barrel raíz de ZXing, que mantenía las familias de decodificadores no solicitadas por los escáneres productivos.

La primera comparación PR127 detectó que `publicCutoverArchitecture.test.js` todavía exigía el import estático del router público. Se actualizó el contrato para comprobar la carga dinámica dentro de la rama pública y su aislamiento del arranque administrativo. La prueba de corte público pasó 12/12 y la arquitectura PWA con builds requeridos pasó 21/21. La nueva comparación PR127 `46529954652` pasó: 64 firmas compartidas exactas, cero firmas exclusivas del candidato, cero fallos nuevos y cero objetivos estables exclusivos.

La corrección carga `publicStoreRoutes` solo en la rama pública y conserva una alerta accesible cuando no puede cargar esa ruta. El lector del POS toma de ZXing solo UPC/EAN, Code 39, Code 128, ITF, RSS-14 y QR; conserva el modo `TRY_HARDER` y la lectura offline. La auditoría de arranque identificó tres chunks compartidos necesarios (`big`, `businessType`, `ecommerceWholesalePricing`), que quedaron en el cierre estático precacheado.

El build administrativo precarga 43 recursos (32 JavaScript) por **6 311 477 bytes**, con **198 523 bytes** bajo el límite. La reducción respecto al HEAD previo del PR es de 607 748 bytes. En el HEAD `0e34fd215b37d48badcabbfc956504c692e5f588`, el workflow PWA `46529954709` pasó: 34 archivos/367 pruebas, dos builds, dos pruebas de navegador y 23 pruebas PWA/arquitectura; precache de 43 recursos (6163.55 KiB), auditoría de 31 recursos de arranque y auditoría offline del bot (4 assets/28 dependencias). El Preview Vercel POS también pasó. En local ya habían pasado 102 pruebas focalizadas (ocho archivos). ESLint no encontró errores; conserva dos warnings `no-unused-vars` preexistentes en `ScannerModal.jsx`.

El comparador Shared Terminal `46513351203` tuvo un timeout aislado de 15 segundos en el test de ciclo de vida del modal de producto ecommerce, archivo y componentes no modificados por el PR. La repetición completa siguiente del candidato pasó; las dos repeticiones de BASE y 350 repeticiones enfocadas del candidato también pasaron. No se cambió el timeout ni el test. En el HEAD `0e34fd215b37d48badcabbfc956504c692e5f588`, el Vercel Preview y los workflows PWA, Incident Recovery, Customer Messaging, Financial Checkout, HOTFIX Dexie, FREE Local Product Authority, PR127, Shared Terminal Actor Runtime (`46529954645`) y Actor Scoped Storage (`46529954658`) pasan. Cada comparador Shared Terminal obtuvo cero regresiones nuevas: 57 firmas de falla preexistentes fueron compartidas con BASE; las dos ejecuciones completas de BASE tuvieron 9 454 pruebas aprobadas, 50 fallidas y 51 omitidas, y las dos del candidato 9 468 aprobadas, las mismas 50 fallidas y 51 omitidas. Los 350 ensayos focalizados por lado en cada workflow pasaron; el análisis de siete objetivos halló cero fallas solo del candidato y cero regresiones de tasa.

En el cierre histórico del PR no se aplicaron migraciones ni se modificó la base de datos. El estado anterior de borrador quedó reemplazado por la fusión descrita al inicio de esta actualización. QA manual de Muse sigue pendiente: arranque POS instalado sin red y rutas Local, acceso público con el worker administrativo ya activo y lectura de EAN-13/QR con el paquete offline. La activación de LOY-00.2 requiere completar su runbook; el merge no acredita la cobertura en terminales.
