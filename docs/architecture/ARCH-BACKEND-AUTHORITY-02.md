# ARCH-BACKEND-AUTHORITY-02 — Ciclo de vida de imágenes, autorización e integración

## A. Resumen ejecutivo

La base vigente al iniciar fue `9fb095bb916526f326a82e28f97b1d21fa8c65ee`, igual a `origin/main` y al commit histórico que cerró ARCH-BACKEND-AUTHORITY-01. La rama de trabajo es `codex/arch-backend-authority-02`. El commit de implementación y pruebas locales es `ab3bf532dc5c76243a32aa3960d47c1aac6ebba4`. El PR único es [#690](https://github.com/fdxruli/Lanzo-POS/pull/690); el HEAD vigente, incluido este cambio documental, se verifica en sus metadatos y en el SHA de candidato que imprimen los checks.

Se confirmaron tres causas principales:

1. El formulario V2 revocaba la vista previa anterior antes de saber si la imagen nueva podía comprimirse. La promesa de selección también podía rechazarse sin un mensaje visible. En Configuración general, el error de compresión se escribía solo en el log. La validación estaba repartida entre componentes.
2. La personalización comercial subía logo y portada al elegirlos, antes de guardar. Cancelar o salir podía dejar objetos sin referencia. El guardado del portal tampoco persistía el logo o portada Pro en el flujo de diseño que ya tenía un portal.
3. Las pruebas existentes cubrían la política aislada y una comprobación estática del orden del código, pero no ejecutaban el handler HTTP con dependencias observables; no acreditaban por efectos que una denegación evitara emitir la credencial.

Se implementó validación común de selección, vistas previas locales transitorias para el diseño comercial, pruebas del handler completo mediante `Request`/`Response`, y un registro de ciclo de vida limitado a objetos recién emitidos por el backend. El reconciliador usa referencias canónicas y la API de Storage; no acepta URLs de borrado de clientes. Las imágenes de producto quedan protegidas desde la autorización porque dispositivos desconectados pueden mantener referencias locales que el servidor no observa. Esa protección conservadora puede retener objetos sin referencia server-side indefinidamente; se documenta como límite pendiente de una autoridad distribuida de referencias.

**Dictamen:** el candidato está preparado para auditoría independiente de código. La migración y las Edge Functions nuevas/modificadas no están desplegadas; no se aplicaron cambios a producción. La reconciliación es oportunista: se ejecuta al entrar a Productos o al portal comercial y al volver la conexión. Sin una ejecución autenticada futura de esos flujos, no existe un planificador de limpieza de objetos. Esa limitación queda explícita; no se presenta como limpieza productiva verificada.

## B. Matriz de hallazgos

| ID | Severidad | Evidencia y causa raíz | Impacto | Corrección | Estado / pruebas |
|---|---|---|---|---|---|
| UX-IMG-01 | Alta | El selector V2 soltaba rechazos de compresión y revocaba la vista previa anterior antes de completar la sustitución. Configuración general solo registraba errores. | Rechazo silencioso, pérdida de vista previa y posibilidad de estados UI confusos. | Validación común MIME/extensión/tamaño; avisos visibles en español; preservación de preview y selección previa; cierre de promesas; limpieza de Blob URLs; input reusable. | Implementado. Pruebas focalizadas de UI y servicios; ESLint. |
| STORAGE-LIFECYCLE-01 | Alta | Personalización del portal subía al seleccionar, antes de guardar. El backend no registraba la propiedad ni tenía reconciliación segura. | Objetos abandonados al cancelar, fallar el guardado o cerrar la pestaña. | El portal mantiene selección local y sube solo al guardar. Migración aditiva con ledger para cargas nuevas, estados y retención; trigger que confirma referencias; reconciliación por lotes, reintentos y API de Storage. | Implementado en rama; fixture PGlite aprobado; fixture PostgreSQL real agregado a CI. No aplicado en producción. |
| QA-AUTHORITY-01 | Alta | Pruebas previas no ejecutaban el handler; el flujo normal consumía la credencial con una transferencia inmediata. | Evidencia insuficiente de que 403 no emita URL/token ni cree objeto. | Handler inyectable ejecutable con `Request`; prueba observa RPC, registro y firmador; la política y el endpoint se prueban por separado. | Implementado y ejecutado con dobles sintéticos. No es prueba HTTP productiva ni escritura en Storage. |
| QA-STAFF-01 | Alta | No había una matriz ejecutable del handler que usara el contexto canónico y observara la emisión. | Riesgo de regresiones por actor/dispositivo/entitlement. | Matriz sintética para Admin y Staff, propósitos, permisos, modos de dispositivo, sesión, errores, denegación Free y entitlement avanzado; cambio de permisos y entitlement vuelve a evaluarse por solicitud. | Implementado; resultados Node se registran más abajo tras la ejecución final. No hay sesiones Staff productivas disponibles. |
| SEC-LOG-01 | Media | El cliente registraba la respuesta completa de autorización cuando era inválida y el objeto entero de error de Storage. | Un proveedor o regresión podría incluir un token o URL firmada en logs del cliente. | Sustituir por campos de estado y códigos, sin ruta, token, URL firmada ni objeto de error completo. | Implementado y cubierto por prueba de regresión focal. |
| BACK-02-DELTA | Alta | No había verificación diferencial actual tras el avance potencial de `main`. | Posible afirmación incorrecta basada en el resultado histórico del PR #689. | Base fijada por SHA y workflows de BASE/candidato repetidos más gate diferencial. | [Checks de GitHub Actions del PR #690](https://github.com/fdxruli/Lanzo-POS/pull/690/checks); la comparación usa el SHA base y candidato exactos. No se hereda como resultado del PR #689. |
| IMAGE-REF-UNCERTAINTY | Media | El QA de Muse no confirmó si los dos objetos sintéticos permanecían. | Riesgo de borrar un objeto legítimo o atribuirlo incorrectamente. | Consulta productiva de lectura; no se purgó nada. Solo las cargas nuevas registradas se consideran para reconciliación. | Inspección productiva de lectura completada; atribución no confirmada, objetos conservados. |

La ausencia de selector de imagen en Categorías se conserva como comportamiento actual; no se introdujo un flujo nuevo. El negocio Nexo no tiene tienda configurada y no se creó una para fabricar pruebas.

## C. Arquitectura

### Flujo anterior y flujo nuevo

| Paso | Antes | Ahora |
|---|---|---|
| Selección | Validaciones distintas por componente; algunas usaban `image/*`. | Validador compartido de JPG/PNG/WebP, MIME y extensión coincidentes, tamaño fuente máximo de 20 MiB. GIF se rechaza por privacidad en la UI; el contrato de backend existente sigue admitiendo los formatos conocidos para clientes compatibles. |
| Vista previa | Productos mantenía Blob local; Portal subía de inmediato. | Productos conserva la imagen vigente hasta terminar validación/compresión. Portal crea una URL Blob local; sustituir, desvincular, cancelar y desmontar revoca las URLs locales. |
| Autorización | RPC de rate limit y contexto canónico; política seguida por firma. | Se mantiene la misma autoridad; valida estructura, MIME/extensión/tamaño, límites, rate limit, contexto canónico y política antes de registrar o firmar. |
| URL firmada y transferencia | El objeto podía existir antes de guardar la referencia. | La autorización registra primero una ruta UUID nueva y, antes de emitir la credencial, marca `product-image` como `retained` y otros propósitos como `pending`. La subida sigue usando `uploadToSignedUrl`, `upsert: false` y Storage API. El portal solicita credencial solo durante Guardar. |
| Guardado | Sin registro server-side de propiedad de la carga. | Referencias de las tablas existentes activan un trigger: verifica licencia/huella propietaria y cambia `pending`/`retained` a `committed`. Una referencia en `deleting`/`deleted` falla cerrada. |
| Cancelación/fallo | Podía dejar una carga inmediata sin referencia. | Antes de Guardar en portal no hay objeto. Las fallas posteriores de branding quedan como `pending` y pueden reconciliarse al vencer la gracia de 7 días. Las imágenes de producto quedan protegidas desde autorización para cubrir clientes anteriores y referencias locales offline. |
| Limpieza | Sin reconciliación segura. | Edge autenticada vuelve a consultar licencia, actor, sesión, dispositivo y permisos. RPC reclama solo rutas exactas del tenant de `business-logo` o `business-cover`, vencidas y sin referencia; Storage API elimina ruta exacta; errores se liberan con backoff. |

### Estados y tiempos

- `pending`: ruta de branding registrada antes de emitir URL firmada; objetos sin referencia no pueden reclamarse hasta 7 días. La URL firmada de Supabase tiene una vigencia documentada de 2 horas.
- `retained`: toda ruta `product-image` queda protegida antes de emitir la URL firmada. No expira automáticamente: la edad no demuestra que todos los dispositivos offline hayan descartado una referencia local.
- `committed`: hay una referencia en alguna de las entidades cubiertas. El reconciliador nunca reclama este estado, incluso si después se desvincula, porque un PWA desconectado puede seguir usando una referencia anterior.
- `deleting`: un reclamo transaccional bloquea la fila con `FOR UPDATE SKIP LOCKED`; un reclamo detenido puede recuperarse después de 15 minutos.
- `deleted`: la llamada de Storage terminó sin error y la fila queda terminal; el trigger impide adjuntarla de nuevo.

Las rutas se crean con UUID, bucket `images`, hash SHA-256 de licencia y propósito. Límite por llamada HTTP de 10 y por RPC de 25; protección local acepta hasta 100 rutas. Los errores de eliminación vuelven a `pending` con backoff exponencial limitado a un día. La eliminación es idempotente mediante estado y ruta exacta; la API Storage puede devolver error si el objeto ya no existe, lo que provoca reintento conservador. La RPC limita internamente sus reclamaciones a `business-logo` y `business-cover`; no confía en el propósito solicitado por el cliente.

### Referencias, propiedad y alcance

El escaneo cubre las columnas confirmadas en producción: `business_profiles.logo_url`, `pos_products.image_url/image_ref/metadata`, `ecommerce_portals.logo_url/cover_image_url/metadata`, documentos y versiones del sitio, productos publicados y variantes, y `customer_message_outbox.image_storage_path`. Los documentos/versiones JSON se recorren recursivamente. Una referencia histórica, externa, sin registro o con semántica desconocida se conserva; no se hace backfill de objetos históricos.

La migración no guarda nombre de archivo del cliente ni acepta rutas históricas. El trigger resuelve `license_id` de la fila (o portal propietario), calcula el hash desde `licenses.license_key` y compara ambos contra el ledger. Si falta licencia, propiedad, fila o se presenta una referencia que está siendo eliminada, la transacción no se marca como confirmada. Si falla el escaneo o RPC, el handler no recibe un reclamo para eliminar.

Las cargas de `profile-image`, `misc`, `category-image`, `restaurant-item-image` y `product-image` se excluyen de la purga automática. Solo logo y portada comerciales son reconciliables. No se hacen backfills ni se borran objetos históricos sin registro de propiedad. Los objetos de producto pueden permanecer almacenados si la carga tuvo éxito pero no terminó con referencia server-side; la retención evita pérdida en clientes offline y requiere una futura autoridad de referencias entre dispositivos para reducirse sin riesgo.

### Local, Cloud, cancelaciones y concurrencia

- Local y producto con sincronización Cloud deshabilitada no invocan autorización ni suben la imagen del producto. La imagen local continúa en IndexedDB y conserva su contrato.
- En Cloud, productos suben solo dentro del proceso de guardado. La autorización conserva la ruta desde el primer momento, incluso para una versión anterior del cliente. Si el guardado local queda pendiente, el cliente renueva la retención; al volver a Productos en línea, protege rutas locales antiguas antes de pedir reconciliación. La protección no depende de `beforeunload` ni de que otro dispositivo tenga una copia sincronizada.
- El portal comercial conserva previews locales y solo sube al Guardar; cancelar antes de guardar no crea objeto.
- Cierre de pestaña no ejecuta una limpieza confiable. La recuperación se basa en la edad del ledger y en reconciliar tras una próxima visita/conexión, no en `beforeunload`.
- Reintentar el guardado del portal después de una subida con referencia fallida reutiliza la URL ya recibida en el estado del borrador; al recargar, vuelve al valor persistido original. El objeto de branding no referenciado pasa a ser elegible después de la gracia.
- Una escritura concurrente de referencia frente a un reclamo `deleting` falla cerrada; el caller debe reintentar la referencia. No se elimina una imagen confirmada. Los reclamadores concurrentes no obtienen la misma fila bloqueada.

**Límite residual deliberado:** solo cargas pendientes de logo/portada tienen limpieza automática, y la llamada es oportunista al abrir Productos/portal comercial o reconectar. Si un tenant abandona esas pantallas, no hay garantía de purga automática. Imágenes de producto protegidas y referencias confirmadas pueden permanecer indefinidamente porque las instalaciones PWA y los catálogos Local no tienen un inventario remoto de referencias por dispositivo. No se introdujo un cron con `service_role`: Vault no contiene una credencial de worker y no existe hoy un protocolo para demostrar que todas las copias offline descartaron una ruta. Borrar por edad o tras observar solo un dispositivo podría quitar una imagen legítima. Esta decisión protege los datos ante incertidumbre, aunque no aporta recolección de basura para productos.

Se descartó el borrado por `beforeunload` porque no se garantiza ante cierre inesperado. Se descartó purgar todos los objetos antiguos porque no se puede inferir su propiedad/referencia. Se difirió una función cron de servicio porque la producción no tenía secretos en Vault; introducir un worker con `service_role` sin una identidad/secretos revisados ampliaría autoridad y superficie productiva.

## D. Seguridad

### Matriz de decisión

| Propósito | Admin | Staff | Entitlement efectivo |
|---|---|---|---|
| `product-image` | Admin en `admin_only` o `shared` | `products === true` en `staff_only` o `shared` | No agrega permiso comercial. |
| `category-image` | Admin compatible | `products === true` | No agrega capacidad de categorías. |
| `restaurant-item-image` | Admin compatible | `products === true` | No agrega capacidad de restaurante. |
| `business-logo` | Admin compatible | `settings_data === true` o `settings === true` y `ecommerce === true` | Logo básico no concede portada avanzada. |
| `business-cover` | Admin compatible | `settings === true` y `ecommerce === true` | Siempre requiere `ecommerce_branding_customization === 'advanced'`, también Admin. |
| `profile-image`, `misc` | Admin compatible | Denegado | Sin excepción por plan. |
| Desconocido | Denegado | Denegado | Denegado. |

`shared` admite el actor canónico Admin o Staff; `admin_only` exige Admin; `staff_only` exige Staff. Las combinaciones incompatibles se deniegan. Permisos y entitlements se leen de `validate_pos_rpc_rate_limit_context` en cada solicitud; no se leen claims/permisos que mande el cliente ni el nombre del plan.

### Endpoint y credenciales

`authorize-image-upload` conserva `verify_jwt=true`. Orden: método/JSON/forma, MIME-extensión-tamaño, rate limit, validación canónica de licencia/dispositivo/sesión/actor, política de propósito/entitlement, ruta aleatoria y ledger, y finalmente URL firmada. Los rechazos de política responden `403 STORAGE_UPLOAD_NOT_ALLOWED`, sin token, URL, fila lifecycle ni llamada a Storage firmada. Errores de entrada, autenticación, dependencia y rate limit mantienen códigos distintos (`400`/`413`, `401`, `403`, `429`, `503`). Si falla el firmador no se devuelve credencial.

Las Edge Functions usan `SUPABASE_SERVICE_ROLE_KEY` solo en servidor y sin persistencia de sesión. El flujo de reconciliación acepta acciones cerradas (`retain`, `protect`, `reconcile`), exige contexto canónico y limita paths a UUID exacto con hash del tenant; verifica ledger, `license_id` y permiso antes de cada acción. El cliente nunca manda una URL arbitraria a `storage.remove`. El handler de Storage elimina mediante `storage.from('images').remove([path])`, nunca por SQL.

Auditoría guarda hashes de licencia, dispositivo, sesión y actor; registra propósito, estado, código y, para la operación autorizada, ruta del objeto. Los mensajes del logger solo muestran códigos de error. No se registran JWT, claves, tokens de subida ni URL firmadas.

### Evidencia productiva de solo lectura

- Supabase proyecto `odlrhijtfyavryeqivaa`, PostgreSQL `17.6.1.063`.
- `authorize-image-upload`: versión `32`, `ACTIVE`, `verify_jwt=true`, código productivo igual al commit anterior `9fb095b`.
- BACK-01 figura aplicada como versión `20261216070239`; no se volvió a ejecutar y no se tocaron ACL de funciones.
- `pgcrypto` está instalado en `extensions`; `pg_cron` y `pg_net` existen. No se encontró job de imagen ni secreto guardado en Vault; la consulta devolvió cero secretos sin leer ningún valor.
- La consulta de Storage de lectura encontró 21 objetos del bucket `images`, ningún objeto de 189 bytes y dos objetos recientes de branding de 686 y 670 bytes. Podrían corresponder a QA, pero no se pudo atribuirlos inequívocamente; ambos se conservaron. No se hizo barrido ni eliminación.
- No hay sesiones Staff productivas disponibles. No se resetearon credenciales ni se alteraron permisos.

## E. Evidencias de testing

### Alcance y tipo de evidencia

| Tipo | Evidencia | Límite |
|---|---|---|
| Unitarias | `authorizationPolicy.node-test.mjs`; validador/servicios y pruebas UI con Vitest. | No conectan a PostgreSQL productivo. |
| Contrato HTTP | Node ejecuta `createAuthorizeImageUploadHandler` y `createManageImageUploadLifecycleHandler` con `Request` reales y dobles observables. | Dependencias, sesiones y Storage son sintéticos; no es llamada HTTP productiva. |
| Integración SQL | Fixture aplica migración completa a PGlite local y se ejecuta también en servicio PostgreSQL `17.6` de GitHub Actions. | PGlite no equivale a PostgreSQL de producción; el fixture de Actions es el gate PostgreSQL real. |
| HTTP productiva | Ninguna nueva comprobación. | Sin sesión QA legítima no se declara verificada. La suite de handler permite probar decisión/efectos sin Storage; una comprobación productiva requeriría sesión QA y flujo separado de la transferencia. |
| Producción autenticada | Ninguna. | No se fabricaron sesiones ni se emitieron credenciales productivas para este trabajo. |

El handler de autorización usa dependencias inyectadas pero la misma función y control de flujo de producción. El test observa cuántas veces se llama al insert de ledger y al firmador. En una denegación de política verifica `403`, `STORAGE_UPLOAD_NOT_ALLOWED`, ausencia de `token` y `signed_url`, cero inserciones y cero llamadas al firmador. No se confunde esta evidencia sintética con una solicitud productiva.

### Ejecuciones locales

| Comando | Resultado |
|---|---|
| `node --test supabase/functions/authorize-image-upload/authorizationPolicy.node-test.mjs supabase/functions/authorize-image-upload/handler.node-test.mjs supabase/functions/manage-image-upload-lifecycle/handler.node-test.mjs` | 21/21 PASS, incluyendo efectos de denegación, permisos/entitlement dinámicos, protección de producto y reconciliación branding. |
| `node scripts/check-shared-terminal-device-actor-auth.mjs` | PASS. |
| Focal Vitest de Storage, migración de producto, coordinador, formulario V2, Configuración general y Portal | 195 pruebas, 9 archivos, PASS; incluye cancelación durante compresión y descarte del resultado tardío. |
| ESLint sobre módulos/componentes cambiados | PASS. |
| `npm exec --yes --package=deno -- deno check --node-modules-dir=none --no-lock` para ambos `index.ts` | PASS. |
| `npm run build` | PASS; build administrativo/PWA. Mantuvo advertencias de Rollup del repositorio/de dependencias sobre anotaciones `@__PURE__` y módulos que mezclan importación dinámica/estática. |
| `npm run build:store` | PASS. |
| `npm run build:store:vercel` | PASS; staging verificado, sin desplegar. |
| Fixture SQL completo | PASS en PGlite local. GitHub Actions ejecuta el mismo fixture contra PostgreSQL `17.6`; el resultado vigente se publica en los [checks del PR #690](https://github.com/fdxruli/Lanzo-POS/pull/690/checks). |
| `git diff --check` | PASS tras los cambios de código y documentación, antes del commit. |
| Suite completa `npm run test:ci -- --reporter=dot` | En la ejecución local previa a las pruebas finales de redacción de logs y cancelación durante compresión: 10.852 PASS, 30 FAIL, 52 SKIP; 10.934 pruebas, 16 archivos fallidos, 887 aprobados y 4 omitidos. No se ocultaron ni saltaron fallos. La ejecución final del candidato queda en el gate repetido de Actions. |

### Comparación y fallos históricos

El PR #689 reportó para su base/candidato 10.924 pruebas, con 10.842 aprobadas, 30 fallidas históricas y 52 omitidas; su gate diferencial informó cero regresiones. Ese resultado se mantiene como contexto histórico solamente.

En una ejecución preliminar local de BASE sin artefactos de build se observaron 10.824 aprobadas, 36 fallidas y 64 omitidas. No es comparable a la ejecución histórica preparada. La suite completa local del candidato obtuvo 10.852 aprobadas, 30 fallidas y 52 omitidas antes de los dos últimos tests focales; las diferencias de runner/artefactos impiden atribuir la reducción como una corrección. El workflow `Shared Terminal Device Actor Auth Validation` ejecuta BASE y candidato con la misma preparación, dos veces cada uno y aplica el gate diferencial. Consultar el [estado actualizado de los checks](https://github.com/fdxruli/Lanzo-POS/pull/690/checks); no se afirma cero regresiones sin un gate diferencial verde.

### Gate repetido exacto en GitHub Actions

La ejecución [Shared Terminal Device Actor Auth Validation](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984715) fijó BASE=`9fb095bb916526f326a82e28f97b1d21fa8c65ee` y candidato=`fb08c192c3bdea19cb1f2d67f0994b89744cc295`. Cada suite completa se ejecutó dos veces con la misma preparación:

| Repeticiones | Aprobadas | Fallidas | Omitidas | Total | Resultado |
|---|---:|---:|---:|---:|---|
| BASE (ambas) | 10.842 | 30 | 52 | 10.924 | El comando de suite devuelve exit code 1 por los fallos preexistentes. |
| Candidato (ambas) | 10.859 | 30 | 52 | 10.941 | El comando de suite devuelve exit code 1 por los mismos fallos; incorpora 17 pruebas aprobadas adicionales. |

El [gate diferencial repetido](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984715/job/153502104332) terminó PASS: **0 fallos nuevos o modificados**, 38 huellas estables de fallos candidatos ya presentes en BASE, 0 fallos preexistentes inestables y 0 observaciones incidentales de BASE. La ejecución bruta de la suite no está verde: sus 30 fallos permanecen y no se ocultan. Un fallo representativo, `scripts/oss/release-boundary.test.mjs` (incluida la resolución de globs de precache), aparece en ambas bases y es ajeno a este cambio; la matriz completa está en el artefacto diferencial del job.

Los gates de dominio también finalizaron PASS en este HEAD: [Backend Authority Validation](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984702), [FREE Local Product Authority Validation](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984709), [Financial Checkout Recovery Acceptance](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984857) (incluye PostgreSQL), [PR127 Global Comparison](https://github.com/fdxruli/Lanzo-POS/actions/runs/49816984735), builds Store/Vercel y aceptación offline Local.

## F. Migración y release

### Migración

- `supabase/migrations/20261216133500_arch_backend_authority_02_image_lifecycle.sql` agrega ledger RLS `FORCE`, índice parciales, trigger de propiedad y referencias, RPCs de retención/reclamo/finalización y grants explícitos a `service_role`.
- No reaplica BACK-01, no modifica ACL existentes, no escribe referencias históricas y no elimina objetos al instalarse.
- Solo el `service_role` accede al ledger/RPCs; `anon` y `authenticated` no reciben grants. La función del trigger se ejecuta como `SECURITY DEFINER` con `search_path=''`.
- La migración es aditiva, pero puede rechazar una referencia a un objeto lifecycle en estado `deleting`/`deleted`; debe desplegarse antes del código cliente que crea cargas lifecycle.
- La migración no está aplicada ni marcada como ejecutada. Se difiere al release después de auditoría.

### Orden de release

1. Aprobar auditoría independiente y confirmar que `main` sigue siendo el SHA base esperado o integrar/revalidar su avance.
2. En release coordinado, aplicar la migración una sola vez mediante el mecanismo Supabase oficial y verificar en ledger/ACL/RLS, sin usar consultas mutantes manuales.
3. Desplegar `authorize-image-upload` con `verify_jwt=true` y desplegar `manage-image-upload-lifecycle` con `verify_jwt=true`.
4. Publicar el frontend/PWA y salida de tienda para que no llamen a una función aún inexistente. No usar el preview para escribir en producción.
5. Verificar versión/estado de funciones y migración; realizar QA manual acotado de la sección G.

La recuperación es detener el nuevo cliente y volver al build anterior; el ledger y triggers son aditivos. No borrar filas ni objetos para revertir. Revisar primero referencias y errores del ledger. No se desplegó código ni se promovió Vercel durante esta intervención.

## G. QA manual residual

No se repiten los escenarios ya aprobados de continuidad Local/Cloud, POS, Caja, navegación general ni integridad comercial.

### Nexo Free / Lanzo Local

1. En Productos → Agregar producto → Imagen, elegir TXT. Confirmar un mensaje legible visible y accesible; verificar que una imagen existente no cambie.
2. Elegir luego un PNG/JPG válido para confirmar que el selector puede reutilizarse y muestra la vista previa; cancelar el formulario sin guardar y confirmar que no se transfirió una imagen a Storage mientras Cloud Products Sync siga deshabilitado.
3. En Configuración general, repetir solo el rechazo de un archivo inválido y confirmar que el logo previo sigue visible. No cambiar el logo comercial ni crear tienda.
4. No hace falta verificar autorización HTTP desde Nexo: el flujo de producto es Local por contrato y la matriz sintética cubre política del handler. Cualquier prueba positiva de logo requiere una imagen real aprobada y guardada, así que no se pide en esta ronda.

### Muse Pro / Lanzo Nube

1. En Diseño, elegir un archivo inválido para Logo y Portada por separado. Confirmar aviso visible y que el preview anterior permanezca.
2. Elegir PNG/JPG válido para preview y luego cancelar/salir sin guardar. Confirmar que al volver/recargar la configuración original permanece y que no se emitió una subida al seleccionar.
3. Solo si QA necesita comprobar autorización positiva productiva, usar sesión QA legítima de Admin Pro o Staff con permisos. No se solicitan credenciales nuevas ni se guarda/publica nada. La matriz del handler es la evidencia independiente reproducible disponible sin una transferencia real.
4. No desvincular los objetos actuales durante QA ni crear objetos sintéticos; no se borra ni se rastrea por tamaño/fecha.

Los datos productivos de QA no deben copiarse a fixtures. Si no hay sesión Staff legítima, se registra como no ejecutado productivamente y se conserva la cobertura sintética existente.

### Verificación HTTP sin transferencia (para una sesión QA legítima)

El repositorio incluye una prueba ejecutable del handler real con dependencias inyectadas; no añade un endpoint `dry-run`. Si una revisión necesitara verificar el backend productivo con una sesión QA legítima, se puede usar Playwright como proxy de respuesta:

1. Antes de interactuar, interceptar `**/functions/v1/authorize-image-upload` con `route.fetch()` y guardar solamente `status`, `code` y `success` en memoria de test. No serializar ni imprimir el cuerpo original.
2. En la ruta positiva `200`, descartar el token/URL recibidos y responder a la aplicación con un `path` y `token` ficticios no válidos. En una denegación, pasar solo `status`, `code` y `message` del servidor.
3. Antes de elegir el archivo, interceptar `**/storage/v1/object/upload/sign/**` y abortar la petición. No guardar ni mostrar la URL de esta petición, que incluye el token de carga.
4. Elegir un archivo sintético y ejecutar la acción que normalmente autoriza la imagen. Registrar solo el status/código del endpoint y confirmar que la carga Storage fue abortada y que no se guardó el formulario.

La petición llega al endpoint productivo con la licencia, dispositivo, JWT de gateway y sesión QA legítimos; no falsifica permisos ni entitlements. La respuesta positiva deja una fila `pending` de branding y auditoría de autorización, pero no crea un objeto Storage ni persiste configuración comercial. No se ejecutó porque no se dispuso de sesión QA productiva autorizada. La matriz Node permanece como evidencia sintética; el procedimiento anterior es una opción adicional para QA autorizado, no una verificación productiva ya realizada.

## H. Skills, herramientas y referencias

### Skills aplicadas

- `lanzo-production-safety`: mantuvo consultas de producción en solo lectura, evitó despliegues/borrados y conservó objetos ambiguos.
- `lanzo-technical-audit`: reconstruyó contratos de dominio, autoridad, migración, referencias y evidencia por nivel.
- `lanzo-resource-optimization`: lotes acotados, índices de estados, restricciones de ejecución y backoff.
- `supabase:supabase`, `supabase:supabase-postgres-best-practices`: uso de Storage API, RLS/privilegios, funciones `SECURITY DEFINER`, grants explícitos, fixtures y funciones Edge.
- `vercel:deployments-cicd`, `vercel:vercel-cli`, `vercel:verification`: builds/staging sin promoción ni deployment.
- `vercel:react-best-practices`: validación de inputs, estado local de preview y limpieza de object URLs.
- `cloud-environment:cloud-environment-runtime`: distinguió entorno local, preview y producción.

### Documentación oficial consultada

- [Supabase JavaScript: crear URL firmada de carga](https://supabase.com/docs/reference/javascript/file-buckets-createsigneduploadurl) — vigencia y transferencia de signed upload URL.
- [Supabase Storage: eliminar objetos](https://supabase.com/docs/guides/storage/management/delete-objects) — eliminación mediante API de Storage, no SQL directo.
- [Supabase Edge Functions](https://supabase.com/docs/guides/functions) y [seguridad de Edge Functions](https://supabase.com/docs/guides/functions/auth) — wrapper Deno, autenticación del gateway y autorización canónica de la aplicación.
- [Supabase: testing y linting](https://supabase.com/docs/guides/local-development/cli/testing-and-linting) — pruebas Edge y SQL.
- [PostgreSQL 17 `SELECT`](https://www.postgresql.org/docs/17/sql-select.html) — `FOR UPDATE SKIP LOCKED` para reclamaciones concurrentes acotadas.
- [Deno: servidor HTTP](https://docs.deno.com/runtime/fundamentals/http_server/) — uso de `Deno.serve` con handlers `Request`/`Response`.
- [Vercel: promover un Preview](https://vercel.com/docs/deployments/promote-preview-to-production) — no se promovió ni desplegó.
- [React: inputs](https://react.dev/reference/react-dom/components/input) — comportamiento de inputs de archivo/controlados.

Herramientas: Git/GitHub, Supabase MCP de solo lectura, Node/Vitest, Deno, ESLint, Vite y PGlite. No había Supabase CLI, Docker ni PostgreSQL/`psql` local disponibles; se agregó fixture PostgreSQL que CI ejecuta con PostgreSQL 17.6. No se generaron credenciales ni sesiones para QA.
