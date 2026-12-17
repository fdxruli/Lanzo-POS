# ARCH-BACKEND-AUTHORITY-02 — R1/R2, reconciliación e integridad de imágenes

## R2 — Control efectivo de activación (LIFECYCLE-05)

R2 corrige el mismo PR #690, sobre BASE `9fb095bb916526f326a82e28f97b1d21fa8c65ee` y el HEAD auditado R1 `033b5731287d14bde16615e8ced38b5dff338175`. No crea otro PR, no reaplica BACK-01 y no cambia infraestructura productiva.

La causa raíz fue que `private.storage_image_reconciliation_control.enabled` solo detenía el despacho de `pg_cron`; la RPC `public.claim_stale_storage_image_uploads` seguía reclamando objetos y era compartida por el worker y por la reconciliación oportunista autenticada. El handler continuaba a Storage cuando la RPC devolvía claims. R2 mueve la condición canónica al inicio de esa RPC. Solo una fila singleton presente con `enabled IS TRUE` puede reclamar; falta de fila o valor no verdadero retorna cero filas, y un error SQL se propaga como error RPC para que el handler responda 503 sin llamar a Storage. La subida/autorización de imágenes no consulta ni depende del switch.

La RPC toma `FOR SHARE` sobre la fila de control hasta que termina su transacción. La desactivación hace `UPDATE` sobre esa misma fila: espera los claims que ya estaban dentro de la transacción y, una vez que su commit retorna, las reclamaciones posteriores observan el estado desactivado. El switch es un control de **nuevas reclamaciones**, no una cancelación transaccional de Storage. Claims creados antes del commit de desactivación son operaciones en curso; pueden terminar o quedar inciertos. No se revierten a `pending`, no se vuelven referenciables y conservan fencing/backoff. No se afirma que sea posible cancelar una petición que Storage ya recibió.

**Dictamen R2:** LIFECYCLE-05 queda corregido en el mismo PR #690. Pruebas focalizadas de Node, PostgreSQL 17.6, Deno, tenant/actor, offline, lint focalizado y builds pasan. En la repetición integral, BASE (dos veces) obtuvo 10.842 aprobadas / 30 fallidas / 52 omitidas / 10.924 totales; candidato (dos veces) 10.858 / 30 / 52 / 10.940. Los mismos 30 fallos aparecen en ambas bases y el gate diferencial repetido marcó 0 regresiones nuevas o modificadas. La comparación global marcó 45 firmas compartidas y 0 fallos exclusivos del candidato. El código R2 probado es `f526c663e3ae75df05101cca7620412a8201c086`; el PR #690 contiene este informe actualizado. El PR sigue abierto y no se ha fusionado ni desplegado.

## A. Resumen ejecutivo

Esta actualización corrige el mismo PR #690 de Lanzo-POS; no abre otro PR ni cambia BACK-01. La BASE auditada es 9fb095bb916526f326a82e28f97b1d21fa8c65ee. El HEAD de R1 antes de LIFECYCLE-05 fue 033b5731287d14bde16615e8ced38b5dff338175. El HEAD final de R2 y su evidencia final se registran en la sección E y en los metadatos del PR.

La revisión confirmó tres causas:

1. Un fallo o timeout de Storage después de borrar podía devolverse como p_removed=false; SQL reabría el ledger en pending, aunque Storage quizá ya hubiera borrado el objeto. Eso permitía confirmar una URL sin objeto.
2. La reclamación se identificaba por ruta y hash de licencia. Una finalización de un worker vencido podía confundirse con la reclamación posterior. La limpieza dependía además de que un actor autorizado volviera a una pantalla.
3. El cliente repetía llamadas de retención/protección después de la autorización, y la limpieza de branding podía depender de leer el catálogo local offline. La retención genérica también podía fijar branding sin una necesidad legítima.

La solución introduce el estado delete_uncertain, backoff, reintentos que no reabren referencias, tokens de reclamación con generación monotónica, leases por objeto y por worker global, una Edge Function de mantenimiento autenticada y un programador pg_cron/pg_net preparado pero deshabilitado. Solo los nuevos uploads de logo y portada con propiedad inequívoca pueden ser reconciliados; imágenes de producto y objetos históricos quedan fuera.

**Dictamen de R1 (histórico):** R1 terminó preparado para auditoría con su diferencial en PASS. La evidencia y los 30 fallos compartidos de aquella ejecución se conservan abajo. El dictamen de esta actualización R2 se encuentra en el resumen R2 al inicio; su release tampoco aplica la migración, configura secretos, activa cron, despliega a producción ni borra objetos productivos.

## B. Matriz de hallazgos

| ID | Severidad | Evidencia y causa raíz | Impacto | Corrección | Estado / pruebas |
|---|---|---|---|---|---|
| LIFECYCLE-01 | P1 | p_removed=false reponía pending incluso si Storage ya había efectuado el borrado y solo se perdió la respuesta. | El trigger podía confirmar una referencia a una ruta borrada; una respuesta tardía también podía reabrirla. | Eliminación comprobada por Storage info/remove; resultado incierto permanece delete_uncertain, con backoff y sin transición a pending. Confirmar ausencia requiere el código NoSuchKey exacto. | Corregido. Pruebas del handler simulan efecto físico con error/timeout, comprobación posterior, retry ausente y error 404 no relacionado; fixture PostgreSQL valida transición, referencias bloqueadas e idempotencia. |
| LIFECYCLE-02 | P2 | Un worker posterior podía reclamar deleting vencido; la finalización solo cotejaba ruta y licencia. | Una ejecución obsoleta podía sobrescribir el resultado de la nueva reclamación. | UUID de claim más generación incremental en cada reclamación; finalización y liberación de worker requieren el token vigente. Leases de 25 y 20 minutos, respectivamente. | Corregido. Fixture SQL ejercita reclamación concurrente, recuperación vencida, finalización tardía y liberación obsoleta. |
| LIFECYCLE-03 | P2 | La reconciliación iniciada por interfaz dependía de una visita y permisos comerciales vigentes. No limpiaba si el portal se abandonaba o había downgrade. | Cargas nuevas de branding podían permanecer sin reconciliar indefinidamente. | Worker Edge de mantenimiento independiente de sesión comercial; cron pg_cron con llamada pg_net a función verificada por JWT y secreto dedicado. Identidad y activación están separadas del permiso comercial de upload. | Implementado y probado con dobles sintéticos. El programador queda deshabilitado y sin secretos productivos; no ejecuta borrados hasta el release y activación autorizados. |
| LIFECYCLE-04 | P3 | El backend protegía product-image antes de emitir la credencial; retener/proteger de nuevo desde UI era redundante. Una lectura del catálogo IndexedDB podía bloquear reconciliación de branding. | Más RPC, dependencias de conectividad y advertencias de retención engañosas. | Retirada de las llamadas nuevas y del callback de retención; wrappers de clientes antiguos son acknowledgements de solo lectura para productos ya protegidos. La reconciliación ya no lee IndexedDB. | Corregido. Vitest comprueba ausencia de la llamada redundante y que el wrapper no bloquea por estado/cantidad del catálogo. |
| LIFECYCLE-05 | P2 | El control `enabled=false` se comprobaba solo al despachar cron; la RPC compartida de claims no lo verificaba. El worker y Admin podían llamar a reconciliación por otras rutas. | El cron inactivo no impedía que esas rutas iniciaran eliminaciones. | Gate SQL fail-closed en `claim_stale_storage_image_uploads`, con `FOR SHARE` para serializar claims frente a desactivación. Los errores RPC no llegan a Storage; uploads quedan independientes. | Corregido en R2. Fixture PostgreSQL ejecuta la RPC real con default apagado, control ausente/nulo, switch-off y carrera de desactivación. Handler Node verifica Admin, worker y error RPC sin llamadas a Storage. |
| UX-IMG-01 | Alta | Selección inválida podía no producir aviso visible y podía revocar la vista previa anterior antes de validar. | Operador sin feedback y pérdida de estado de imagen. | Validador compartido, mensajes visibles/accesibles y sustitución atómica de la vista previa. | Conservado de R0; pruebas focalizadas anteriores y checks del PR. |
| QA-AUTHORITY-01 / QA-STAFF-01 | Alta | La prueba previa no ejecutaba el handler HTTP completo. | No se observaban respuestas ni la ausencia efectiva de emisión tras una denegación. | Handler inyectable con Request/Response, dependencias observables y matriz Admin/Staff por propósito. | Conservado de R0; suites de handler y workflow diferencial vuelven a ejecutarse para el candidato. |
| IMAGE-REF-UNCERTAINTY | Media | No se atribuyeron con certeza dos objetos sintéticos de branding de QA. | Eliminarlos solo por tamaño o antigüedad podía perder datos legítimos. | No se borran ni se incorporan retroactivamente al ledger. | Conservados; no se ejecutó limpieza productiva. |

## C. Arquitectura

### Flujo y estados

La autorización registra una ruta UUID nueva antes de emitir la URL firmada. En producto, la misma operación marca el objeto retained antes de la emisión; por eso una desconexión o cierre de pestaña no depende de una llamada de retención posterior. Branding comienza en pending y solo queda sujeto a reconciliación cuando la carga ha envejecido siete días. Guardar una referencia canónica la convierte en committed.

La máquina de estados es:

| Estado | Significado y transiciones |
|---|---|
| pending | Upload nuevo sin referencia. Solo business-logo/business-cover, tras 7 días y vencido el backoff, es elegible para reclamar. |
| retained | Producto protegido desde la autorización previa a la URL firmada. No es elegible para borrado automático. |
| committed | Referencia persistida detectada en las entidades cubiertas. No es elegible para borrado automático, aun si la referencia actual se desvincula, porque puede existir una versión histórica u offline. |
| deleting | Reclamación vigente con UUID, generación y lease de 25 minutos. Las nuevas referencias son rechazadas por el trigger. |
| delete_uncertain | El transporte, la respuesta o Storage no permitió confirmar el efecto. Permanece no referenciable y reintenta solo después de backoff exponencial acotado a 24 horas. |
| deleted | Storage confirmó el borrado o la ausencia. Estado terminal y no referenciable. |

No existe transición de deleting/delete_uncertain a pending. Una reclamación nueva incrementa la generación y cambia el token. El finalizador solo modifica la fila si ruta, licencia, token y generación coinciden. Repetir la finalización vigente es idempotente; una finalización de generación anterior devuelve false y no altera la fila.

El handler inspecciona el objeto mediante Storage info. NoSuchKey con HTTP 404 confirma ausencia. Si el objeto existe, solicita remove por la API oficial. Un error, excepción o respuesta incompleta activa una nueva comprobación info; únicamente NoSuchKey confirma ausencia. Cualquier otra respuesta queda como ambiguous. Storage se llama con la ruta exacta reclamada por SQL, nunca con una URL o ruta de borrado proporcionada por el cliente.

### Concurrencia, propiedad y referencias

La RPC recluta lotes de hasta cinco filas con FOR UPDATE SKIP LOCKED, verifica que no existan referencias y genera un claim token y generación nuevos. La fila del ledger se bloquea también en el trigger de referencia: si la referencia gana la carrera, la reclamación no puede tomarla; si gana deleting, la referencia falla cerrada. La garantía de SKIP LOCKED se complementa con fencing porque la eliminación externa ocurre fuera de la transacción SQL.

Cada fila incluye license_id, hash SHA-256 de la licencia, propósito y ruta cuya forma contiene tenant/purpose/UUID. El trigger compara propietario y hash antes de permitir una referencia nueva. La búsqueda abarca logos de negocio, productos, portales, documentos/versiones del sitio, productos publicados/variantes y outbox. Los objetos sin ledger, URLs externas o propiedad incierta siguen siendo compatibles y nunca entran a la limpieza. Los objetos históricos no se backfillean.

Solo business-logo y business-cover son reconciliables. Product-image, category-image y restaurant-item-image quedan excluidos de cualquier barrido automático. La política no usa edad o falta de referencias server-side para decidir borrar imágenes de productos, porque una instalación PWA puede conservar referencias offline. Imágenes de producto se registran como retained antes de emitir la credencial. Los RPC antiguos retain/protect siguen aceptando clientes anteriores, pero consultan el estado y devuelven un acknowledgement sin mutar; solo aceptan product-image ya retained/committed. La restricción SQL también impide el estado retained para branding.

### Reconciliación independiente de sesiones

La Edge Function manage-image-upload-lifecycle admite dos flujos:

- Reconciliación oportunista del actor: rate limit, licencia, dispositivo, sesión, actor, permisos efectivos y propósito permitidos por la política canónica. El conjunto elegible se limita a branding autorizado.
- Worker programado: verify_jwt sigue activo en el gateway; un JWT de gateway vigente con rol anon identifica el envío técnico y un secreto aleatorio separado en x-image-lifecycle-worker-token autoriza la ruta de mantenimiento. El handler crea el cliente de servicio solo después de validar ese secreto. No se exige sesión comercial, actor, dispositivo, permiso de branding ni entitlement actual: limpiar una carga temporal previamente autorizada no concede una autorización de upload nueva. El worker reclama globalmente solo logo/portada nuevos, vencidos, sin referencias y con ledger/propietario exactos.

La función de servicio está en el mismo handler privado, no hay endpoint público de administración ni parámetro de bypass. El endpoint rechaza cuerpos no vacíos en el modo programado. Un lease global de 20 minutos evita solapamientos normales; cada objeto tiene su propio lease y fencing para recuperación segura. El lote de cada ejecución es como máximo cinco. El ledger usa backoff; la tabla privada de ejecuciones conserva conteos y códigos estables, no rutas ni secretos, y elimina telemetry tras 90 días. El ID de petición de pg_net se conserva siete días.

### Control global de operaciones destructivas (R2)

`private.storage_image_reconciliation_control` es la única autoridad de activación del borrado. El valor creado por migración es `enabled=false`. El dispatcher programado puede evitar trabajo cuando está apagado, pero no es la barrera de seguridad: cada invocación que aspire a borrar debe pasar por `public.claim_stale_storage_image_uploads`. Esa función toma un bloqueo compartido del control y solo continúa si existe la fila singleton con `enabled IS TRUE`; la lista de propósitos sigue limitada en SQL a `business-logo` y `business-cover`, y conserva las comprobaciones de edad, backoff, referencias, propietario, locking y fencing existentes.

Worker autenticado, reconciliación Admin oportunista y clientes anteriores llegan a la misma RPC. Si el control está apagado, ausente o tiene un valor no verdadero, reciben cero claims y no generan llamadas a Storage. Si consultar la tabla falla, la RPC falla y el handler responde 503 sin continuar. No hay ruta Edge alternativa de eliminación. Las llamadas oportunistas que aún emita un cliente anterior se convierten en no-op seguro mientras el switch permanezca apagado; no se usa el frontend como autoridad.

La desactivación actualiza la misma fila. Su UPDATE espera claims que mantienen `FOR SHARE`; al completar la desactivación, no puede comenzar otro claim bajo el estado apagado. Una reclamación que terminó antes de ese límite ya es trabajo en curso y conserva su lease/token. Puede culminar después de desactivar si el request externo ya estaba en tránsito o si la ejecución ya cruzó el límite de claim; si Storage produce un resultado ambiguo, queda `delete_uncertain` con backoff. Apagar no cancela HTTP ni finaliza/reabre claims previos. Para reanudar, se reactiva deliberadamente el control y el worker recupera con un token y generación nuevos después del lease/backoff normal. `FOR UPDATE SKIP LOCKED` y fencing continúan protegiendo referencias y respuestas tardías.

La activación SQL no se expone por PostgREST. Migrar o desplegar código no enciende el control. La verificación operacional después de aplicar la migración debe leer solamente `enabled=false` y la ausencia del cron job; la activación futura requiere el procedimiento de release y aprobación operativa descritos abajo.

### Operación Local/Cloud y fallos

Lanzo Local conserva su almacenamiento local y no depende de conectividad para productos cuando Cloud Product Sync está deshabilitado. La reconciliación del branding no carga IndexedDB ni depende del número de productos pendientes. En Cloud, la ruta de producto se protege en el backend antes de emitir URL. Branding conserva vista previa local y carga diferida hasta Guardar; cancelar antes de Guardar no crea objeto. Las fallas de persistencia después de una transferencia permanecen pendientes con gracia de siete días y se recuperan por el worker programado. Cerrar o recargar el navegador no es un mecanismo de limpieza.

Una desconexión durante Storage no reabre la fila. La fila queda uncertain o la reclamación sigue deleting hasta expirar; el siguiente intento obtiene otra generación. Si la llamada anterior termina tarde, su finalización queda fenced. Si Storage confirma NoSuchKey en el retry, se marca deleted. No se elimina una imagen con referencia. Si ownership o estado es incierto, se conserva el objeto.

Se descartó limpiar con beforeunload porque puede no ejecutarse; borrar históricos o productos por edad porque no prueba propiedad ni ausencia de copias offline; usar únicamente la visita a una pantalla porque no garantiza eventualidad; y usar service_role como JWT de gateway porque ampliaría autoridad en la llamada de red. La configuración usa un JWT de rol anon en Authorization, una publishable key en apikey, un token worker dedicado y el service_role existente solo dentro de la Edge Function.

## D. Seguridad

### Matriz comercial conservada

| Propósito | Admin | Staff | Entitlement |
|---|---|---|---|
| product-image | admin_only/shared compatibles | products=true | Sin capacidad comercial adicional |
| category-image | admin_only/shared compatibles | products=true | Según contrato actual |
| restaurant-item-image | admin_only/shared compatibles | products=true | Según contrato actual |
| business-logo | Admin compatible | settings_data=true o settings=true y ecommerce=true | Logo básico; no concede portada |
| business-cover | Admin compatible | settings=true y ecommerce=true | Requiere ecommerce_branding_customization=advanced también para Admin |
| profile-image / misc | Admin compatible | Denegado | Sin excepción por plan |
| desconocido | Denegado | Denegado | Denegado |

admin_only requiere Admin, staff_only requiere Staff y shared comprueba actor canónico y modo de dispositivo. La política vuelve a evaluar sesión, actor, permisos y entitlement efectivo en cada solicitud. No confía en permisos aportados por el frontend ni en el nombre del plan. Downgrade restringe nuevas credenciales pero no impide reconciliar cargas temporales previas.

El switch de reconciliación es una autoridad operativa independiente de la autorización comercial. No cambia la concesión de nuevas cargas, ni permite ignorar sesiones o permisos; únicamente habilita reclamaciones para mantenimiento. Con el switch apagado, ni worker ni Admin pueden crear nuevas reclamaciones destructivas. Control ausente/no válido falla cerrado; error de lectura falla como RPC y detiene el handler antes de Storage. Ningún cliente puede escribir el switch directamente por grants.

### Credenciales de mantenimiento

La migración deja el programador desactivado y no registra el job. La función privada de activación solo es ejecutable por el propietario SQL, no por anon, authenticated ni service_role a través de la API. Antes de activarlo valida cuatro secretos en Vault:

- image_lifecycle_project_url: URL canónica del proyecto Supabase.
- image_lifecycle_edge_jwt: JWT de gateway vigente con rol anon; nunca service_role.
- image_lifecycle_publishable_key: clave pública sb_publishable_ para el header apikey.
- image_lifecycle_worker_token: 32 bytes aleatorios expresados en 64 caracteres hexadecimales, igual al secreto de Edge Function IMAGE_LIFECYCLE_WORKER_TOKEN.

La URL y los secretos se leen de Vault solo en la función de despacho SECURITY DEFINER. No están en frontend, repositorio ni cuerpo del request. No se escriben en logs ni en la tabla de ejecuciones. El JWT es validado por el gateway de Edge; la migración también comprueba su forma, rol y expiración antes de habilitar el cron. La clave publishable no sustituye al JWT. La identidad de mantenimiento no acepta licencia ni ruta externa como parámetro.

Procedimiento de aprovisionamiento para un release futuro, no ejecutado aquí:

1. En el gestor aprobado de secretos, generar 32 bytes aleatorios y registrar el valor una sola vez. No imprimirlo en logs ni pegarlo en una migración.
2. En Supabase Dashboard, cargar el mismo valor como secreto Edge IMAGE_LIFECYCLE_WORKER_TOKEN y en Vault como image_lifecycle_worker_token. El resto de valores se carga por separado en Vault mediante su UI segura: URL de proyecto, JWT anon vigente y publishable key. Nunca cargar service_role en Vault para este uso.
3. Tras desplegar la Edge Function con verify_jwt=true, comprobar que Edge y Vault usan el mismo worker token y que el JWT tiene rol anon y no expiró.
4. Después de la aprobación de release, un operador DB owner ejecuta private.activate_storage_image_reconciliation() desde el contexto SQL administrativo. La función valida secretos/extensiones y crea cron de cada 15 minutos. No se expone como RPC.
5. Verificar nombre/horario del job y métricas privadas de ejecuciones sin consultar ni mostrar headers de pg_net. private.deactivate_storage_image_reconciliation() deshabilita el control y elimina jobs de ese nombre. Para rotar, desactivar, reemplazar ambos valores del worker token, volver a validar y reactivar.
6. Antes de cualquier activación productiva futura, realizar revisión operativa de primeras ejecuciones; no habilitar una limpieza masiva ni incluir productos/históricos.

Esta intervención no configuró secretos ni ejecutó private.activate_storage_image_reconciliation(). La migración de release puede instalar pg_net si pg_cron existe y pg_net está disponible, pero deja enabled=false y sin job. La llamada de servicio no se activará durante esta intervención.

## E. Evidencias de testing

### Evidencia de R2

| Tipo | Ejecución | Resultado y límite |
|---|---|---|
| Node/workflow de autoridad | Comando focal del workflow: `node --test` sobre política, ambos handlers y `backend-authority-default-privileges.node-test.mjs`. | 34 PASS, 0 fail, 0 skip. Admin oportunista y la ruta del worker con secreto sintético reciben cero claims con el switch apagado; errores de la RPC dan 503 sin Storage info/remove; la ruta de firmar cargas no consulta el control. Son dobles sintéticos: no simulan el JWT del gateway ni Storage real; `verify_jwt=true` se conserva en config. |
| SQL/PostgreSQL | Fixture `storage-image-lifecycle.sql` ejecutado contra PostgreSQL 17.6 en el contenedor local sintético `lanzo-auth02-r1-pg`, base desechable `lanzo_image_lifecycle_r2`, incluyendo la migración actual y `dblink`. | PASS: `storage image lifecycle fixture passed`. La función real comprueba default false, control ausente/nulo, cero mutación, apagado durante estado uncertain, recuperación tras reactivación y serialización concurrente de una reclamación contra la transacción de desactivación. No se accedió a Storage productivo. |
| Deno | Deno 2.9.9 instalado en `/tmp/lanzo-deno-r2`; `deno check --node-modules-dir=none --no-lock` para ambos `index.ts`. | PASS para `authorize-image-upload` y `manage-image-upload-lifecycle`. |
| Tenant/actor | `node scripts/check-shared-terminal-device-actor-auth.mjs`. | PASS: SHARED.TERMINAL.2 migration + actor authorization + occupancy contract. |
| ESLint global BASE/candidato | `npm run lint -- --format json --output-file ...` en BASE 9fb y candidato, normalizando archivos y comparando reglas, línea, columna, severidad y mensaje. | BASE y candidato: 164 errores, 159 warnings, 323 diagnósticos; 0 añadidos y 0 retirados. La deuda global no se declara verde; no hay infracciones nuevas ni modificadas. Ningún archivo `src` se modificó en R2. |
| Diferencial / GitHub Checks | HEAD de código `f526c663e3ae75df05101cca7620412a8201c086`; Actions comparó BASE `9fb095bb916526f326a82e28f97b1d21fa8c65ee` y candidato en dos repeticiones integrales cada uno. | PASS observacional: BASE en ambas repeticiones 10.842 aprobadas / 30 fallidas / 52 omitidas / 10.924 totales; candidato en ambas 10.858 / 30 / 52 / 10.940. El gate repetido reportó 0 nuevas/modificadas y ninguna falla de BASE ausente en candidato; los 30 fallos de suite son preexistentes y compartidos. [Gate repetido y artefacto](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673372), [job diferencial](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673372/job/153841057329). Comparación global PASS: 45 firmas compartidas, 0 fallos candidatos nuevos, 0 targets exclusivos estables, 0 cambios semánticos. [Run](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673446). Backend Authority, FREE Local Product Authority, Financial Checkout Recovery, PostgreSQL fixture, offline browser, lint/builds y Preview Vercel PASS: [Backend](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673692), [FREE/build](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673493), [recovery/offline/PostgreSQL](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673344), [Shared Terminal](https://github.com/fdxruli/Lanzo-POS/actions/runs/49912673372), [Preview](https://vercel.com/fdxrulis-projects/lanzo-pos/C9wJBGorT3F9935BUZbK9oJKdbJw). Los 30 fallos no se declaran corregidos ni se declara verde la suite completa; el job observacional y el gate diferencial pasan porque son exactamente reproducibles en BASE. |

### Evidencia de R1

| Tipo | Ejecución | Resultado y límite |
|---|---|---|
| Unitarias/handler Node | 31 pruebas en Node para autorización, permisos, Endpoint y lifecycle. | 31 PASS, 0 fail, 0 skip. La eliminación con efecto y respuesta perdida, la comprobación posterior, retries, response incompleta, NoSuchBucket 404, secretos del worker y concurrencia de invocaciones usan dependencias Storage/RPC sintéticas. |
| Integración SQL | Fixture completo con PostgreSQL 17.6 en Docker; dblink abre otra conexión para la carrera de referencia y reclamación. | PASS: storage image lifecycle fixture passed. Se ejecutaron migración, triggers, RPCs, fencing, expiración, referencias, backoff, tenant, estados y límites de privilegios. Los secretos Vault y net son fixtures sintéticos; no hay Storage real en esta prueba. |
| UI/servicios | Vitest focal de seis archivos sobre selector, upload service, actor session, coordinator, migración de producto y ajustes de portal. | 6 archivos, 87 pruebas PASS. |
| Deno | deno check para authorize-image-upload y manage-image-upload-lifecycle. | PASS. |
| ESLint focal | ESLint en todos los componentes/servicios/tests frontend cambiados en R1. | PASS. |
| ESLint global | npm run lint sobre toda la carpeta src. | FAIL: 164 errores y 159 warnings del repositorio, en rutas ajenas a los archivos de frontend modificados; las rutas modificadas pasan el lint focal. Este resultado no se declara verde. La validación diferencial de Actions y el estado final de sus checks se informan en el PR. |
| Build admin/PWA | npm run build. | PASS. Avisos existentes de Rollup, tamaño de chunks y patrones glob de precache sin coincidencia; auditoría postbuild verificó los recursos. |
| Build Store | npm run build:store. | PASS. |
| Staging Store Vercel | npm run build:store:vercel. | PASS; 11 artefactos públicos validados, referencias locales/templates sincronizados, cero violaciones. El script solo construye y copia artefactos localmente, no invoca Vercel CLI ni despliega. |
| Preview de PR | Check automático Vercel. | PASS; Preview no promocionado a producción, no abierto ni usado para pruebas contra el backend. |
| HTTP productiva | Ninguna. | No se enviaron requests autenticados de prueba ni se generaron credenciales o archivos. |
| Producción Storage | Ninguna escritura o eliminación. | Solo evidencia de lectura heredada del R0; no se atribuyen ni borran los dos objetos de branding inciertos. |

Las pruebas de handler ejecutan createManageImageUploadLifecycleHandler con Request reales y dobles observables. La prueba que simula una eliminación física seguida de una respuesta de transporte fallida confirma que una consulta independiente a Storage encuentra ausencia y finaliza como absent. Si Storage permanece incierto, se registra ambiguous y el SQL retiene delete_uncertain. Los tests no se presentan como requests productivos.

La comprobación final de diff --check también pasa. R2 conserva sin cambios el handler de autorización; su prueba específica confirma que emitir una carga legítima no consulta el switch de reconciliación.

El fixture PostgreSQL cubre referencias persistidas/históricas, aislamiento de licencias, producto offline retained, branding no retenible, referencias concurrentes bloqueadas, estado uncertain, retry con otro token/generación, finalizador obsoleto, ausencia confirmada, backoff, expiración y recuperación, lease global, despacho dormant, validación del JWT/key/token sintéticos, target fijo, id de petición y grants privados. El worker programado se prueba con el handler y RPCs controlados; no se invoca una función productiva ni se efectúa una transferencia Storage.

### Evidencia heredada y diferencial

La evidencia de código siguiente corresponde al commit R1 `65aa3b334f91b93234e6ff68543612432ac2cbfb`, sobre BASE `9fb095bb916526f326a82e28f97b1d21fa8c65ee`. El HEAD del PR incorpora después únicamente actualizaciones documentales de los resultados y de la consulta productiva de solo lectura; no cambia código ni resultados ejecutables.

| Gate GitHub Actions | Resultado | Evidencia |
|---|---|---|
| Shared Terminal BASE repetida | PASS como job observacional; ambas ejecuciones raw terminan con exit 1 por fallos preexistentes. | [log del job final](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154965/job/153658662032) |
| Shared Terminal candidato repetido | PASS como job observacional; ambas ejecuciones raw terminan con exit 1 por los mismos fallos de BASE. | [log del job final](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154965/job/153658558244) |
| Diferencial repetido BASE/candidato | PASS; 0 regresiones nuevas o modificadas. | [log del gate final](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154965/job/153672686230) |
| Comparación global PR127 | PASS; 45 firmas exactas compartidas, 0 candidatas exclusivas, 0 targets exclusivos estables, 0 cambios semánticos y 0 fallos nuevos. | [log del comparador](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154728/job/153645998207) |
| Autoridad de upload/PostgreSQL defaults | PASS. | [job](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154670/job/153645998040) |
| Pruebas focalizadas, RBAC, lint y build | PASS. | [job](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154735/job/153645998139) |
| Offline browser, integración local y fixture PostgreSQL | PASS. | [run](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154862) |
| Device/Actor/tenant/auth y builds | PASS. | [job](https://github.com/fdxruli/Lanzo-POS/actions/runs/49861154965/job/153658661911) |
| Preview Vercel automático | PASS; no promovido. | [deploy check](https://vercel.com/fdxrulis-projects/lanzo-pos/BbRMeq7p4TekjStuZeCia6VA6JqA) |

Conteos de la repetición integral final: BASE, ambas veces, 10.842 aprobadas / 30 fallidas / 52 omitidas / 10.924 totales; candidato, ambas veces, 10.858 aprobadas / 30 fallidas / 52 omitidas / 10.940 totales. El gate final identificó cero fallos nuevos o modificados. No se ocultan los 30 fallos ni se afirma que la suite completa quedó verde. El comparador global reportó 45 firmas compartidas y ninguna exclusiva del candidato.

En un intento integral anterior, la segunda repetición del candidato tuvo 10.857 aprobadas / 31 fallidas / 52 omitidas; la única observación candidata exclusiva fue `CustomersPage navigation offers recovery after remount and clears the original Local request only after acknowledgement`, con timeout de 15 s. BASE pasó ese test en ambas repeticiones. El archivo de test y `CustomersPage.jsx` no cambian en el PR. El caso focal se ejecutó 10 veces y el archivo completo cinco veces en local, todo PASS; en el rerun integral BASE y candidato lo aprobaron en ambas repeticiones y el diferencial pasó. No se cambió el timeout ni las aserciones. Se registra como timeout intermitente del runner en un archivo ajeno al cambio, no como una regresión funcional probada; persiste como riesgo de estabilidad de CI si se repite bajo carga.

El `npm run lint` local sobre todo `src` terminó con 164 errores y 159 warnings; el ESLint focal de todos los archivos frontend modificados pasó, igual que los gates de lint de Actions. No se declara verde el lint completo local ni se presenta ese resultado como diferencial de BASE.

## F. Migraciones y release

La migración 20261216133500_arch_backend_authority_02_image_lifecycle.sql es aditiva. Crea ledger con RLS FORCE, triggers de referencia, RPCs con grants explícitos, estado de fencing, backoff, leases, control y telemetry privados, y configuración dormant. No reejecuta BACK-01 ni modifica ACL preexistentes. Los grants de servicio son explícitos. Ningún objeto productivo se elimina al aplicar la migración.

La migración todavía no está aplicada ni registrada en producción. Reconsulta R2 estrictamente de solo lectura: Supabase PostgreSQL `server_version_num=170006` (17.6); la lista tiene 392 migraciones, incluye BACK-01 `20261216070239` y no incluye `20261216133500`; `private.storage_image_reconciliation_control` aún no existe; pg_cron está instalado; pg_net no está instalado; hay cero jobs `storage-image-upload-reconciliation`; y cero nombres coincidentes en Vault para los cuatro secretos requeridos. Solo se contaron nombres; no se leyeron valores. R2 no realizó llamadas de escritura a Supabase, no configuró secretos, no activó cron, no desplegó código y no eliminó objetos. Se preservan los dos objetos de branding de atribución incierta.

Orden de release:

1. Auditoría final del mismo PR #690 y comprobar que main sigue en BASE o integrar/revalidar su avance.
2. Aplicar la migración por el mecanismo Supabase del release. Confirmar ledger/RLS/grants, `enabled=false` y ausencia del job. La RPC de claims ya queda bloqueada por ese estado desde la misma migración.
3. Desplegar manage-image-upload-lifecycle con verify_jwt=true y secreto Edge worker; desplegar authorize-image-upload si la versión de PR que apruebe auditoría lo requiere.
4. Publicar frontend/PWA y binario Store en orden coordinado. No promover Vercel desde esta intervención.
5. Aprovisionar los cuatro valores descritos en D con gestión segura. Mantener el cron desactivado mientras se verifica configuración.
6. No activar automáticamente por el hecho de desplegar. Solo después de aprobación operativa explícita, ejecutar la función de activación privada; el switch gobierna al dispatcher y a toda RPC de claims. Observar primeras ejecuciones y códigos de resultado; no borrar objetos de QA de atribución incierta.
7. Realizar el QA de G. Si se requiere recuperación, desactivar el cron, retirar el nuevo cliente/Edge y conservar ledger/objetos; no borrar filas ni volver referencias a pending.

Los clientes anteriores siguen funcionando: el handler conserva retain/protect como consultas de compatibilidad, y las RPC de retención antiguas no alteran el ledger. Nuevos clientes ya no hacen llamadas redundantes. El orden migrate → Edge → frontend evita solicitudes a RPC no existentes. No se modificaron licencias, entitlements, ventas, caja, inventario, farmacia ni datos históricos.

## G. QA manual residual

La continuidad Local/Cloud, POS, Caja, integridad comercial, selección inválida y matriz de autoridad de R0 ya cuentan con evidencia; no se pide repetir navegación general. Para el rollout futuro, las comprobaciones nuevas mínimas y no destructivas son:

Para R2 no se requiere un nuevo escenario manual destructivo de Nexo o Muse. Después de aplicar la migración en un release futuro, basta la verificación administrativa de solo lectura de `enabled=false` y cero jobs. No se debe invocar el worker de producción como prueba mientras el switch está apagado, ni crear una carga para probar el borrado. La subida legítima ya tiene cobertura sintética del handler y no depende del switch.

### Nexo Free / Lanzo Local

- Tras actualizar cliente sin habilitar Cloud Product Sync, en Productos abrir alta, elegir una imagen válida y cancelar. Confirmar preview local y que no se requiere autorización/subida Cloud. Repetir TXT para confirmar feedback visible, y luego un archivo válido para comprobar que el selector se recupera. No guardar un producto ni cambiar Caja.
- La limpieza programada no debe condicionar la operación Local. En este release no se activa cron ni se borran archivos productivos.

### Muse Pro / Lanzo Nube

- En el editor comercial elegir logo y portada válidos; confirmar que la preview se muestra local y que no sale autorización o llamada Storage hasta Guardar. Cancelar y recargar: deben permanecer las referencias originales. No guardar ni publicar el cambio.
- Elegir TXT para logo y portada por separado; confirmar aviso accesible y preservación de la vista previa existente.
- No ejecutar el worker sobre los dos objetos previos de QA. No crear imágenes sintéticas ni desvincular referencias existentes.

### Reconciliación programada

No se ejecuta QA destructivo en producción en este PR. La prueba PostgreSQL y los dobles del handler validan el flujo sin sesión comercial y con Storage sintético. La activación del cron y cualquier ejecución que borre Storage quedan fuera del release técnico actual; requieren secretos de operación y aprobación de release. No se declara verificación productiva de eventualidad.

## H. Skills, herramientas y referencias

### Skills aplicadas

- lanzo-production-safety: consultas de producción de solo lectura; sin despliegue, cambio comercial, limpieza ni acceso a secretos.
- lanzo-technical-audit: contratos de autoridad, ownership, referencias, migración, release y diferenciación de pruebas.
- lanzo-resource-optimization: lotes de 5, índices parciales, timeout/backoff, telemetry acotada y sin lectura de IndexedDB.
- supabase:supabase y supabase:supabase-postgres-best-practices: Storage API, RLS, grants, funciones SECURITY DEFINER, PostgreSQL concurrente y testing de Edge.
- vercel:deployments-cicd, vercel:vercel-cli, vercel:verification y vercel:react-best-practices: builds y revisión del frontend sin preview, promoción ni despliegue.
- cloud-environment:cloud-environment-runtime: distinguir configuración local, preview y producción.

### Documentación oficial consultada

- Supabase Storage: [Info de objetos](https://supabase.com/docs/reference/javascript/file-buckets-getinfo), [eliminación de objetos](https://supabase.com/docs/guides/storage/management/delete-objects) y [códigos de error de Storage](https://supabase.com/docs/guides/storage/debugging/error-codes).
- Supabase: [programar Edge Functions con pg_cron/pg_net](https://supabase.com/docs/guides/functions/schedule-functions), [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net), [Vault](https://supabase.com/docs/guides/database/vault) y [autenticación de Edge Functions](https://supabase.com/docs/guides/functions/auth).
- PostgreSQL 17: [SELECT y SKIP LOCKED](https://www.postgresql.org/docs/17/sql-select.html).
- PostgreSQL 17: [bloqueos explícitos y compatibilidad de bloqueos de fila](https://www.postgresql.org/docs/17/explicit-locking.html); aplicado a la serialización del `FOR SHARE` del claim frente al `UPDATE` de desactivación.
- Deno: [servidor HTTP](https://docs.deno.com/runtime/fundamentals/http_server/).
- React: [inputs](https://react.dev/reference/react-dom/components/input).
- Vercel: [promover una Preview](https://vercel.com/docs/deployments/promote-preview-to-production); el check automático del Preview pasó, no se abrió y no se promovió a producción.

Herramientas usadas: Git/GitHub, GitHub Actions, Supabase MCP de lectura, Node, Vitest, Deno, ESLint, Vite, Docker y PostgreSQL 17.6. El fixture de cron usa Vault y pg_net sintéticos locales; no contiene credenciales reales.

## I. Intervención posterior a PR #690 — QA de Nexo Free y Muse Pro

### I.1 Alcance, base y estado del release

Esta intervención prepara un PR nuevo, sin modificar el PR #690 fusionado ni `main`. La BASE verificada al iniciar y después del `fetch origin main` es `b26cc88828938f4a8019f752943758ffeb7f4b2e`, el commit productivo indicado por los reportes de QA. El HEAD de código probado es `2c2bfb253711ddcdd57ee3a78f02b1c7548512dd`; el commit documental posterior solo añade evidencia. La actualización conserva las garantías y migraciones R1/R2 descritas arriba. No reaplica BACK-01 ni `20261216133500_arch_backend_authority_02_image_lifecycle.sql`, no despliega Edge Functions, no activa reconciliación, no configura secretos y no escribe en tiendas productivas.

Verificación productiva de solo lectura realizada para esta intervención en el proyecto Supabase Lanzo (`odlrhijtfyavryeqivaa`): PostgreSQL 17.6.1.063, 393 migraciones registradas, incluida BACK-01 `20261216070239` y lifecycle `20261216223245`; `20261216231530_ecommerce_site_publish_expected_revision` no está aplicada. `authorize-image-upload` está ACTIVE v33 y `manage-image-upload-lifecycle` ACTIVE v1, ambas con `verify_jwt=true`. RLS y FORCE RLS están activos en el ledger y hay ocho triggers de protección de referencias. La autoridad de reconciliación sigue `enabled=false`, hay cero cron jobs con ese nombre y cero nombres de los cuatro secretos de mantenimiento en Vault. Solo se contó la metadata de nombres; no se leyeron valores. Esta consulta no escribió datos ni activó tareas.

Los informes de QA entregados para esta intervención son `QA-NEXO-FREE-ARCH-BACKEND-AUTHORITY-02-R2` y `QA-MUSE-PRO-ARCH-BACKEND-AUTHORITY-02-R2`. Nexo confirmó selección local, rechazo y recuperación, conservación de imagen, operación Local y continuidad del SHA; su defecto fue clasificar un PNG de 0 bytes como mayor de 20 MiB. Muse confirmó previews blob locales, ausencia de subida inmediata, recuperación y preservación del estado remoto; su defecto fue que la selección no entraba en `hasLocalChanges`, dejando el borrador deshabilitado, el estado engañoso y la publicación habilitada. QA no guardó ni publicó. No se obtuvo evidencia HTTP de las transferencias; esto limita lo que se puede afirmar del tráfico y no demuestra por sí mismo un defecto del backend.

**Estado por evidencia:** los cambios de frontend, servicios, pruebas y migración están **IMPLEMENTADOS** en la rama candidata. Vitest, lint focal, builds y fixtures sintéticos se informan abajo como **PROBADOS**. El candidato no está **DESPLEGADO**. No se realizó nueva verificación en producción; los SHA productivos referidos corresponden al release anterior. El PR queda pendiente de auditoría independiente y de los checks de GitHub; no se fusionará desde esta intervención.

### I.2 UX-IMG-02: validación de archivo vacío

`validateImageSelection` separa `IMAGE_EMPTY`, `IMAGE_SIZE_INVALID` y `IMAGE_TOO_LARGE`: el tamaño debe ser número finito, cero tiene mensaje propio y únicamente un tamaño estrictamente superior al límite genera el aviso de exceso. El límite exacto sigue siendo válido. El mensaje de exceso no fija una cifra; por eso un consumidor con un `maxBytes` diferente no ve por error “20 MB”. Las pruebas confirman que el límite exacto se acepta y el límite + 1 se rechaza con ese mensaje genérico, sin mostrar un valor equivocado. Se conservaron sin expansión las reglas existentes de extensión/MIME y rechazo de GIF; daño del contenido sigue siendo responsabilidad del procesamiento posterior.

Los consumidores compartidos de selector y upload traducen los códigos a avisos coherentes. La sustitución crea una preview nueva solo tras validar, mantiene la anterior ante rechazo y permite seleccionar un archivo válido a continuación. Los casos de panel, productos, ajustes, servicio de upload y límites configurados están cubiertos por pruebas específicas.

### I.3 ECOM-DESIGN-01: autoridad del editor y preview

El estado autoritativo del editor se compone de:

- `remoteState`: revisión confirmada del borrador y publicación/versiones remotas recibidas.
- `workingDocument`: estructura/theme/branding serializables que se están editando.
- `pendingBranding.logo` y `.cover`: autoridad local por imagen, cada una con intención `preserve`, `set` o `clear`, el `File` y su blob para previsualizar, y un único resultado de transferencia reutilizable dentro de contexto.
- revisión esperada derivada del borrador confirmado, más los estados de conflicto, guardado, publicación, error y contexto de actor/portal.

`hasLocalChanges` es una sola autoridad derivada: compara checksum del documento de trabajo con el documento remoto confirmado e incluye cualquier intención de imagen distinta de `preserve`. Tema, plantilla y estructura actualizan el documento sin eliminar el estado de los archivos; seleccionar una imagen no inicia autorización, Storage ni persistencia. Desvincular es una intención explícita y se aplica solo a su slot. La hidratación remota no reemplaza cambios locales por efecto de rerender; el reemplazo ocurre solo en acciones explícitas de cargar, restaurar, descartar o al aceptar un cambio de portal.

La preview del constructor tiene un canal de branding explícito. En modo `preview`, el renderer honra también `null` como desvinculado, en vez de usar fallback al documento; permite `blob:` únicamente para las dos imágenes de ese preview. El modo público no habilita blobs y sigue renderizando el documento persistido. La liberación de Object URLs ocurre después de que el padre pueda renderizar su reemplazo y al desmontar. No se serializan los blobs ni se publica una URL temporal.

### I.4 Contrato de guardar borrador, fallos y publicación

Guardar ejecuta validación del documento/revisión/archivos, autoriza y transfiere solo slots nuevos con `uploadImageFile` y sus propósitos `business-logo` y `business-cover`, forma el documento completo y llama a `saveSiteDraft` con la revisión esperada. Solo se conservan URLs públicas HTTPS de la respuesta autorizada. Archivos, blobs, data URLs, credenciales, tokens y URLs firmadas no forman parte del documento persistido. La transferencia se inicia por el botón Guardar; seleccionar, previsualizar, cancelar y descartar no hacen upload.

El resultado confirmado de una transferencia se conserva en memoria solo si siguen coincidiendo portal/licencia, propósito, selección y fingerprint SHA-256 de la sesión del actor. Si la segunda transferencia falla, se reintenta la primera solo mientras su resultado siga válido en ese mismo contexto. Si el guardado del documento falla tras transferencias exitosas, se conserva el estado recuperable y se reutilizan los resultados válidos; no se emite borrado compensatorio desde navegador. Las cargas sin referencia siguen protegidas por el ledger y las reglas de lifecycle existentes. Respuestas obsoletas por cambio de portal/actor o desmontaje no actualizan la interfaz. Conflictos, errores de sesión, fallos de refresco y conectividad dejan el estado pendiente o bloqueado hasta recargar/descartar, nunca lo declaran limpio sin confirmación.

El RPC existente `ecommerce_admin_save_site_draft_v2` autoriza la misma operación canónica y `private.ecommerce_site_save_draft_v2` actualiza `draft_document`, `document_mode`, `draft_revision` y metadatos del borrador. No modifica `published_version_id`, versiones, ni la proyección `ecommerce_portals`. La creación de una versión y la proyección publicada ocurren en `private.ecommerce_site_publish_v2`; el fixture `ecom_portal_builder_foundation_test.sql` ya verifica la separación del guardado y publicación y los conflictos de revisión.

Para cerrar una carrera concreta de revisión, la intervención añade `ecommerce_admin_publish_site_expected_revision_v2`: primero reutiliza `ecommerce_site_authorize` con el nombre de operación canónico, bloquea la fila del documento, compara `p_expected_revision` y llama al publisher existente dentro de la misma transacción. Así una escritura concurrente no puede cambiar el borrador entre la comprobación y la publicación. Un valor obsoleto falla con `ECOMMERCE_SITE_DRAFT_CONFLICT` sin alterar la versión pública. El RPC anterior `ecommerce_admin_publish_site_v2` no se elimina para compatibilidad, pero el cliente nuevo publica únicamente la revisión confirmada que muestra el editor. Publicar queda bloqueado en UI y handler mientras haya cambios locales, archivos pendientes, trabajo activo, conflicto, error relevante o documento inválido.

### I.5 Protecciones y restricciones comerciales

`onDirtyChange`, confirmación de cambio de portal, `beforeunload`, guards de navegación/recarga y `registerAdminUpdateBlocker` consideran modificaciones de imagen, junto con los cambios del documento. El usuario dispone de guardar, seguir editando y descartar; descartar solo limpia el estado local y nunca llama a Storage. Los estados visuales distinguen cambios locales, subida/guardado, borrador guardado sin publicar, borrador vigente, error recuperable y conflicto.

La ruta básica de `EcommercePortalSettings` conserva su contrato propio de `saveEcommercePortal`; la extensión del panel no sustituye ese flujo por el RPC de documento ni altera el modo Free. Los derechos Pro/Free, autorización y lifecycle del upload siguen en los servicios/backend existentes. El nuevo RPC no cambia Edge Functions ni permisos de upload; los fixtures sintéticos de autoridad/lifecycle se volvieron a ejecutar para verificar que no se debilitan Admin/Staff, entitlements, JWT, ownership, tenant, referencias, protección offline o el estado deshabilitado del reconciliador.

### I.6 Pruebas, BASE/HEAD y checks

Se añadieron pruebas integradas de `EcommerceSiteBuilderFoundation` con el panel real y archivos `File`, además de cobertura de renderer/preview reales para URL blob y desvinculado. Cubren selección independiente y conjunta, preview, no-upload antes de Guardar, propósitos, documento sin datos temporales, revisión esperada, publicación posterior, tema/plantilla/estructura combinados, cancelación/descartar, PWA, fallos parciales, cache de transferencias, conflicto, doble clic, cambio de actor/portal y respuesta tardía. Las suites de validación comprueban PNG vacío, size inválido, límite y límite + 1, MIME/extensión, GIF, mensaje por límite, conservación de preview y recuperación.

| Gate local o fixture | Resultado | Alcance y límite |
|---|---|---|
| Vitest focal integrado | 23 archivos, 366 aprobadas, 0 fallidas. | Selector, upload, panel, constructor, preview/renderer, Portal Settings, documentos, servicio, guards PWA, ajustes, formularios, autoridad y página pública offline. No usa una identidad ni tienda productiva. |
| Node de autorización/lifecycle | 34 aprobadas, 0 fallidas. | Se ejecutó el comando del workflow existente: política/handler de authorize, handler de lifecycle y default privileges. Las dependencias remotas son dobles. |
| PostgreSQL 17.6 sintético | Fixtures de revisión esperada, default privileges y `storage-image-lifecycle.sql` aprobados. | Contenedor local efímero y roles/datos sintéticos. La prueba nueva valida autorización canónica, grants, bloqueo y rechazo de revisión obsoleta sin tocar publicación. Se conservaron intactas las migraciones lifecycle ya aplicadas en producción. |
| ESLint focal/global diferencial | Focal de todos los JS/JSX modificados: PASS. Global comparado por regla, severidad, mensaje y archivo relativo: BASE 164 errores / 159 warnings; HEAD 163 / 159; 0 diagnósticos añadidos y 1 resuelto. | El lint global sigue con deuda heredada y no se declara verde; el código modificado pasa el focal. |
| Build Admin y Store | `npm run build`, `npm run build:store` y `npm run build:store:vercel`: PASS. | El paquete Store quedó validado localmente en `store/dist`; `status: staged`, `deployed: false`. Warnings Rollup existentes de anotaciones PURE, imports mixtos, chunks grandes y patrones glob de precache sin coincidencia. No se desplegó. La aserción independiente del presupuesto PWA no pasa; véase la fila siguiente. |
| Presupuesto PWA administrativo (Node 24.22.3, entorno sintético CI) | BASE 6.652.536 bytes; candidato local 6.652.816; límite existente 6.650.000. El test de presupuesto falla en ambos árboles. | El exceso de BASE es 2.536 bytes y el del candidato 2.816; el código de validación agrega 280 bytes netos a los recursos precargados. No se relajó el límite ni se modificó la aserción. El workflow remoto confirmó el mismo test como fallo del candidato; es deuda de presupuesto ya presente en BASE, con un incremento pequeño asociado a la corrección solicitada. |
| Vitest integral repetido, BASE `b26cc88828938f4a8019f752943758ffeb7f4b2e` contra HEAD `3dfc4cf04cca59c23d2211439a38249b8e6b4f8b` | BASE en las dos repeticiones: 10.858 aprobadas / 30 fallidas / 52 omitidas / 10.940 total. Candidato en ambas: 10.879 / 30 / 52 / 10.961. | [Run CI](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763300). Los jobs integrales son observacionales: Vitest devuelve código 1 por fallos existentes en ambos árboles. El gate diferencial [pasó](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763300/job/153973166534): 0 fallos nuevos/modificados, 0 fallos opacos y 38 clasificaciones de fallos estables preexistentes; no hubo fallos de BASE ausentes en candidato. Son 30 pruebas fallidas raw; los 38 corresponden a firmas/clasificaciones del comparador. No se declara verde la suite integral. |
| GitHub Actions en HEAD `3dfc4cf04cca59c23d2211439a38249b8e6b4f8b` | Revisión de revisión esperada/PostgreSQL, autorización y lifecycle, lint/builds, integración local, ecommerce público, navegador offline, comparación PR127 y verificación diferencial integral: PASS. | `updater` falla únicamente porque el presupuesto PWA administrativo mide 6.652.816 bytes, por encima de 6.650.000; la medición BASE equivalente fue 6.652.536. El check no se considera verde. El check de Preview Vercel se generó automáticamente y pasó, sin promoción a producción. [Run Shared Terminal](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763300), [gate diferencial](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763300/job/153973166534), [check updater](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763076/job/153965141038), [PostgreSQL](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763277/job/153965142204), [comparación PR127](https://github.com/fdxruli/Lanzo-POS/actions/runs/49951763180). |

La repetición integral del SHA final deja 30 fallos Vitest en ambas repeticiones de BASE y las dos de candidato. El comparador sobre los reportes JSON encuentra 0 fallos nuevos o modificados y 38 firmas clasificadas como fallos estables preexistentes; el gate diferencial pasa, pero la suite integral no queda verde. Incluye incompatibilidades heredadas del runner (por ejemplo, archivos `node:test`/Deno recogidos por Vitest) y fallos de POS/caja/Store ajenos a este alcance. No se modificaron esas pruebas ni sus expectativas. No hay scripts ni fuentes TypeScript nuevos que requieran typecheck; el repositorio no define un script de typecheck. `git diff --check`: PASS.

### I.7 Orden de release y QA manual

El cambio de aplicación necesita el RPC aditivo nuevo para publicar con revisión. Orden: auditoría independiente y checks del PR; aplicar solamente `20261216231530_ecommerce_site_publish_expected_revision.sql`; verificar su ledger de migraciones y grants; después desplegar frontend/PWA. No es necesario desplegar Edge Functions. No reaplicar `20261216133500_arch_backend_authority_02_image_lifecycle.sql`, ni activar reconciliación o cron. La migración nueva no toca imágenes, referencias, documentos, ventas, productos o tiendas existentes al aplicarse.

El QA manual residual debe usar un tenant/portal Pro de staging o identidad sintética autorizada: seleccionar solo logo, solo portada y ambos; comprobar previews sin tráfico de autorización/Storage hasta Guardar; guardar borrador y comprobar revisión/documento mientras la publicación permanece intacta; comprobar publicar solo después de guardar y con la revisión confirmada; reproducir cancelar, desvincular, rechazo y recuperación. En producción, si se requiere smoke después del release, limitarlo a una cuenta controlada y al borrador; no publicar, no sobrescribir Nexo/Muse y no hacer transferencias de prueba sobre sus imágenes. Hasta realizarlo, no se declara QA productivo de esta intervención.

### I.8 Riesgos residuales

Los tests validan el contrato de upload con dependencias de aplicación controladas y autoridad/lifecycle con fixtures; no se capturaron requests HTTP de las pruebas productivas anteriores ni se realizaron transferencias de producción. La disponibilidad real de los nuevos checks depende de GitHub Actions. Las imágenes subidas pero no referenciadas antes de un fallo al guardar pueden quedar huérfanas temporalmente por diseño: no se arriesga una eliminación compensatoria; el lifecycle existente determina su elegibilidad según ledger, edad, ownership, referencias y su switch operativo apagado.

## J. Continuación obligatoria de PR #691 — ECOM-CONTEXT-01 y PWA-BUDGET-01

Esta sección registra el cierre de los dos pendientes de I.6. Las cifras y estados de I.6 describen el HEAD previo `e6c8b02f4f0571ae3793dcd0df4941482e1d7744`; los resultados de esta continuación los sustituyen para el código de PR #691.

### J.1 Base, rama y cambios

- BASE: `b26cc88828938f4a8019f752943758ffeb7f4b2e`.
- Commit de implementación: `e0e378d5cac6c717ccf4fdded2c238b2e3e4cc08`.
- Commit de soporte de pruebas: `2ad93a1de5a591432af0ed24fc678f28eb5acb5b`; añade al mock de stock alerts el nuevo export de verificación de autoridad que necesita el módulo del constructor.
- Corrección adicional de mocks: `2a24e73c860c3d7b59eaaec7e53fa34c5c455531`; añade el mismo export a los mocks de los tests de enlaces y QR públicos, detectados por el gate diferencial.
- Rama publicada: `codex/arch-backend-authority-02-qa-hardening`, la rama existente de [PR #691](https://github.com/fdxruli/Lanzo-POS/pull/691). No se abrió otro PR, no se usó reset y se conservaron las correcciones de UX-IMG-02 y guardado diferido de I.2–I.5.
- Al publicar los commits de implementación y pruebas, GitHub confirmó el PR abierto, sin fusionar y mergeable. El commit documental de esta sección se publica en el mismo PR después de terminar la verificación de Actions; el HEAD final queda registrado en GitHub.

### J.2 ECOM-CONTEXT-01: autoridad vinculada a cada operación

El servicio del constructor crea una autoridad inmutable al iniciar cada operación. Captura una sola vez licencia, dispositivo, security token, handle del actor y credencial de la sesión exacta; `getActorSessionCredentialForHandle` no vuelve a seleccionar una sesión por rol. El fingerprint SHA-256 vincula licencia, portal, dispositivo, actor, tenant, generación y sesión y solo se usa para decidir si una transferencia temporal puede reutilizarse en el cliente. No autoriza solicitudes ni sustituye la política canónica del backend.

La carga, el guardado, la publicación, el historial, la restauración y la eliminación envían el `portalId` esperado junto con la misma autoridad capturada. Los seis RPC aditivos de `20261216232000_ecommerce_site_builder_portal_context.sql` validan la autorización canónica en servidor, comparan el portal activo con el `license_id` autorizado y retienen un bloqueo `FOR SHARE` sobre la fila del portal hasta terminar la operación. Si el portal no coincide, responden `ECOMMERCE_ADMIN_CONTEXT_STALE` antes de alcanzar la lectura o mutación privada. Una autorización rechazada se conserva tal cual. Las funciones llaman directamente la implementación privada con el resultado de autorización ya validado, de modo que cada RPC hace una sola autorización canónica.

La respuesta de carga añade el `portal.id` canónico y el componente no confirma un documento cuyo portal no coincida. El guardado y la publicación usan la revisión esperada; la publicación comprueba y bloquea la revisión en la misma transacción antes de llamar al publisher existente. Las RPC de historial, restauración y eliminación también quedan atadas al portal de la operación.

Las transferencias de branding usan la misma licencia, dispositivo, token de seguridad y sesión capturados para la autorización y la carga firmada. La preparación asíncrona revalida el contexto antes de enviar la autorización; tras perder autoridad, el paso de transferencia aún no enviado se bloquea. Una transferencia ya enviada conserva su autoridad original. La selección `File`, propósito, documento/checksum, revisión, portal y resultado se cotejan antes de usar una respuesta. Las respuestas tardías de RPC o Storage quedan descartadas si cambió actor, sesión, tenant, licencia, portal, revisión o selección, o si el editor se desmontó.

Al aceptar un cambio de portal/licencia/actor se invalida inmediatamente el documento, el historial y los archivos del editor anterior. Guardar, publicar, restaurar y eliminar permanecen bloqueados hasta que una nueva carga canónica tenga éxito. Si falla la carga, el documento anterior no reaparece y el reintento es la única vía para confirmar el nuevo contexto. Las operaciones legítimas continúan permitidas mientras coincidan autoridad, portal y revisión. El backend mantiene la decisión definitiva de autorización.

### J.3 Pruebas focalizadas de contexto, carreras y guardado

| Grupo | Resultado | Evidencia |
|---|---|---|
| Servicio de constructor, servicio admin, UI, storage y aislamiento de tenant | 5 archivos, 77 pruebas PASS. | `ecommerceSiteBuilderService.test.js`, `EcommerceSiteBuilderFoundation.test.jsx`, `imageUploadService.actorSession.test.js`, `ecommerceAdminService.test.js` y `posSyncClient.tenantIsolation.test.js`. |
| Cambios de licencia/actor/sesión/tenant/dispositivo durante preparación | PASS. | El transporte no recibe solicitudes con la autoridad nueva seleccionada accidentalmente; sesiones ambiguas, ausentes o revocadas fallan cerradas. |
| Cambio de actor entre transferencias; contexto obsoleto antes de RPC/PUT; respuestas tardías | PASS. | Las pruebas inspeccionan el número y payload de RPC, autorización y transferencia, no solo la disponibilidad de controles. La segunda transferencia y cualquier solicitud pendiente quedan sin despachar tras invalidación. |
| Portales distintos con la misma revisión; falla de carga y reintento; desmontaje | PASS. | La respuesta de otra licencia/portal no reemplaza el editor; tras error de carga se conserva el editor vacío hasta reintento; el desmontaje impide refrescos posteriores. |
| Guardado/publicación legítimos y branding diferido | PASS. | Se conserva selección local sin upload anticipado, recuperación tras fallo parcial/reintento, persistencia de documento/revisión y publicación solo después de confirmar el borrador esperado. |
| Regresión de rutas/RBAC del workflow ActorRuntime | 16 archivos, 351 pruebas PASS en la repetición local. | El primer run de Actions detectó que `EcommercePortalSettings.stockAlerts.test.jsx` no exportaba en su mock el nuevo verificador importado por el módulo del constructor. El commit `2ad93a1d` completa ese mock; el caso no deshabilita el constructor ni omite sus aserciones. |
| Regresión de enlaces públicos y QR | 2 archivos, 8 pruebas PASS tras corrección. | El gate PR127 reprodujo en ambos archivos un fallo de importación por un export omitido en sus mocks. `2a24e73c` lo agrega; las aserciones de UI permanecen activas. |
| Fixture SQL de publicación y contexto por portal | PASS, PostgreSQL 17.6 local sintético; `BEGIN … ROLLBACK`. | Rechaza autorización perdida, portal equivocado y revisión obsoleta antes de llegar a helpers; comprueba una autorización canónica por llamada, grants y ejecución legítima de carga/guardado/publicación/historial/restauración/eliminación. |

El fixture se ejecutó en un PostgreSQL Docker desechable y no representa una aplicación de migración productiva. No contiene credenciales ni datos comerciales reales.

### J.4 PWA-BUDGET-01, updater y continuidad offline

El candidato ya queda bajo el máximo existente sin cambiar el límite ni retirar recursos Local. Las páginas opcionales `DbMigrationTester` y `SystemHealthTester` se cargan bajo demanda; sus bundles continúan emitidos pero no forman parte del precache. La compresión Terser se mantiene en la cadena Vite. El shell Local, rutas, chunks startup, Workbox y dependencias offline revisadas siguen precargados.

| Medición | Bytes |
|---|---:|
| BASE histórica de updater | 6.652.536 |
| Candidato previo, referido en I.6 | 6.652.816 |
| Candidato implementado, 38 recursos precargados / 30 JavaScript | 6.642.704 |
| Máximo sin cambios | 6.650.000 |
| Margen final | **7.296** |

Validación local con variables Supabase sintéticas: `npm run build` y sus auditorías postbuild PASS; el inventario Workbox confirma los 38 recursos y deja fuera ambos chunks de diagnóstico. `LANZO_ADMIN_PWA_BUILD_REQUIRED=1 npx vitest run src/architecture/__tests__/adminPwaArchitecture.test.js src/architecture/__tests__/adminLazyRouteRecoveryArchitecture.test.js --maxWorkers=2`: **26/26 PASS**. Las suites de updater y persistencia del workflow: **406/406 PASS**.

`node scripts/qa/pwa-updates/browser.mjs` se ejecutó con Chromium real en un origen local, entre BASE y el commit de implementación. PASS: guardas de checkout protegido y transacción IndexedDB activa; bloqueo mientras queda una lectura HTTP heredada; cierre del último cliente A, activación normal del worker B y reapertura; conservación de sesión sintética, business authorization, clientes, productos, outbox, cursores, datos financieros, lectura diferida y reconciliación programada sintética; modo offline con shell cacheado y registros Local intactos; otra pestaña bloquea la activación; cierre/reapertura recupera el build actual. No se afirma una instalación Android ni aplicación de la actualización mientras el navegador está offline. La evidencia local completa se generó en `/tmp/lanzo-update-browser-pr691-final/evidence.json`.

Builds Store: `npm run build:store` y `npm run build:store:vercel` PASS; el último dejó los artefactos preparados localmente (`deployed: false`). No se ejecutó deploy manual ni promoción. La integración de GitHub/Vercel generó automáticamente su check de Preview al actualizar el PR y reportó success; no se promovió a producción.

`npm run lint` sigue fallando en el árbol completo (163 errores / 159 warnings); ESLint focal de todos los JS/JSX modificados y `vite.config.js` PASS. La falla global se registra sin atribuirla a los archivos cambiados ni declarar verde el lint completo.

### J.5 Gate diferencial y GitHub Actions

Los resultados de CI siguientes corresponden al código `2a24e73c860c3d7b59eaaec7e53fa34c5c455531`, publicado en la misma rama del PR #691:

| Gate | Resultado | Evidencia |
|---|---|---|
| PR127 global comparison | **PASS**. 45 firmas exactas compartidas, 0 exclusivas del candidato, 0 nuevas y 0 identidades sin resolver. | [Run 49976006742](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006742). |
| Device / Actor / Auth, BASE exacta `b26cc888` contra HEAD | **PASS**. BASE: 10.858 aprobadas / 30 fallidas / 52 omitidas, dos repeticiones. HEAD: 10.894 / 30 / 52, dos repeticiones. 0 regresiones nuevas o modificadas, 38 firmas preexistentes estables. | [Run 49976006749](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006749), gate diferencial repetido PASS. Las 30 fallas raw se conservan visibles y no se declara verde la suite completa. |
| ActorRuntime, BASE exacta `b26cc888` contra HEAD | **PASS**. BASE: 10.860 aprobadas / 30 fallidas / 52 omitidas, dos repeticiones. HEAD: 10.896 / 30 / 52, dos repeticiones. 0 regresiones nuevas o modificadas, 38 firmas preexistentes estables. | [Run 49976007055](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976007055), gate diferencial repetido PASS. |
| ActorScopedStorage, BASE exacta `b26cc888` contra HEAD | **PASS**. BASE: 10.860 aprobadas / 30 fallidas / 52 omitidas, dos repeticiones. HEAD: 10.896 / 30 / 52, dos repeticiones. 0 regresiones nuevas o modificadas, 38 firmas preexistentes estables. | [Run 49976006681](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006681), gate diferencial repetido PASS. |
| Updater, persistencia, arquitectura PWA y navegador offline | **PASS**. 406/406 pruebas de updater/persistencia; 25/25 pruebas PWA; 38 entradas de precaché, 6.487,02 KiB en CI; transición real A→B en Chromium conservó sesión sintética, business authorization y los datos Local. | [Run 49976006734](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006734). |
| Publicación por revisión esperada | **PASS**. | [Run 49976006989](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006989). |
| Recuperación financiera | **PASS**. | [Run 49976006622](https://github.com/fdxruli/Lanzo-POS/actions/runs/49976006622). |

No se eliminaron pruebas, añadieron skips ni debilitaron aserciones. Los comparadores descritos arriba terminaron sobre el código `2a24e73c860c3d7b59eaaec7e53fa34c5c455531`. La documentación quedó en `4d6644e2e948c977cc494af777081f6dff1347ed`; las Actions de ese HEAD documental también pasaron, como registra la siguiente matriz. El cuerpo actualizado del PR #691 conserva los enlaces de verificación del HEAD más reciente.

#### Verificación del HEAD documental `4d6644e2e948c977cc494af777081f6dff1347ed`

| Gate | Resultado sobre el HEAD documental | Evidencia |
|---|---|---|
| PR127 global comparison | **PASS**. 45 firmas exactas compartidas, 0 exclusivas del candidato, 0 nuevas y 0 sin resolver. | [Run 49981799864](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799864). |
| Device / Actor / Auth | **PASS**. BASE: 10.858 / 30 / 52; HEAD: 10.894 / 30 / 52 en dos repeticiones; 0 nuevas o modificadas y 38 clasificaciones preexistentes estables. | [Run 49981799903](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799903). |
| ActorRuntime | **PASS**. BASE: 10.860 / 30 / 52 y HEAD: 10.896 / 30 / 52 en ambas repeticiones; 0 nuevas o modificadas, 0 opacas y 38 clasificaciones preexistentes estables. | [Run 49981799990](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799990). |
| ActorScopedStorage | **PASS**. BASE: 10.859 / 31 / 52 en la primera repetición y 10.860 / 30 / 52 en la segunda; HEAD: 10.896 / 30 / 52 en ambas. El diferencial registra 0 nuevas o modificadas, 0 opacas y 38 clasificaciones preexistentes estables. | [Run 49981799861](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799861). |
| Updater, persistencia, PWA y continuidad offline | **PASS**. 406/406 updater/persistencia, 25/25 arquitectura PWA, 38 entradas de precaché (6.487,02 KiB) y transición A→B en Chromium con sesión sintética y datos Local preservados. | [Run 49981799893](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799893). |
| Publicación por revisión esperada | **PASS**. | [Run 49981799909](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799909). |

Los workflows restantes del mismo evento pull_request también terminaron `success`: FREE Local [49981799891](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799891), recuperación financiera [49981799890](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799890), ecommerce público [49981799943](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799943), HOTFIX B [49981799946](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799946), recuperación de incidentes [49981799896](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799896), HOTFIX Dexie [49981799850](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799850) y administración de licencias [49981799884](https://github.com/fdxruli/Lanzo-POS/actions/runs/49981799884). El check automático de Vercel también terminó success; no se ejecutó despliegue manual ni promoción.

### J.6 Estado productivo y migraciones

Consulta de solo lectura al proyecto Supabase Lanzo (`odlrhijtfyavryeqivaa`) al cerrar esta intervención: PostgreSQL `170006` / 17.6.1.063; 393 migraciones registradas. Están BACK-01 `20261216070239` y lifecycle `20261216223245`. No están `20261216231530_ecommerce_site_publish_expected_revision` ni la nueva `20261216232000_ecommerce_site_builder_portal_context`.

`authorize-image-upload` sigue ACTIVE v33 y `manage-image-upload-lifecycle` ACTIVE v1, ambas con `verify_jwt=true`. El control `private.storage_image_reconciliation_control` sigue `enabled=false`; hay cero cron jobs `storage-image-upload-reconciliation` y cero nombres Vault entre los cuatro secretos operativos esperados. Solo se contaron nombres, sin leer valores.

Esta intervención no aplicó migraciones a producción, no realizó deploy manual ni promoción a Production, no fusionó, no habilitó cron/reconciliación, no alteró secretos, licencias, permisos ni datos comerciales. El check de Preview de Vercel se generó automáticamente por la integración al actualizar el PR. Las dos migraciones de ecommerce quedan pendientes de un release futuro y revisión independiente. BACK-01 y lifecycle no se reaplicaron.
