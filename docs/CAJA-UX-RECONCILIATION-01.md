# Caja · efectivo del negocio y verificación

BASE `2eeb635202848d005f346dacfb40ac5510a36052`. El cambio se limita al frontend.

## Fuente y alcance

La consulta de sesión actual incluye `admin_open_sessions`. La función de lectura de la migración `20260908075954_cash_station_labels_read_r1.sql` filtra por licencia, estado abierto y ausencia de borrado. El límite de movimientos no se aplica a las sesiones. El repositorio filtra registros incompletos. Por eso `useCaja` compara la respuesta original y las filas utilizables, exige estado conocido y comprueba la inclusión del turno propio abierto. El listado legacy se mantiene separado.

| Contexto | Resultado |
| --- | --- |
| Cloud con administrador acreditado | Negocio y revisión de sesiones incluso sin Staff o antes de abrir |
| Staff o autoridad indeterminada | Sin consolidado ni componentes administrativos |
| Free Local | Operación individual, movimientos e historial sin consultas adicionales |
| Solo consulta | Sin consolidado vigente. Se conserva la consulta autorizada de auditoría |

`buildBusinessCashSummary` reúne la sesión actual y el listado por ID. Usa la versión de servidor para elegir el snapshot y `resolveExpectedCashAmount` para validar el saldo esperado. Las tarjetas y el total comparten filas. Money suma una vez cada importe, incluidos ceros y negativos. El saldo representa efectivo esperado según la consulta, sin recuento físico. No se agregan ventas ni movimientos.

Una respuesta vacía acreditada indica que no hay cajas abiertas. Si faltan filas, identidad, importes o verificación, se conserva el detalle disponible sin publicar un total. Las contradicciones sin versión resolutiva se señalan. La cobertura depende del contrato de la consulta. El cliente no puede detectar una omisión silenciosa de otra sesión válida si el servidor entrega una lista aparentemente completa. La actualización usa el ciclo de lectura existente.

## Mensajes y protección

El error, la entrega de turno, la falta de conexión y los bloqueos conservan sus avisos y acciones. Durante la comprobación ordinaria aparece un indicador informativo. A los cinco segundos el texto explica qué sigue protegido. El temporizador se elimina al cambiar el contexto o desmontar y nunca libera controles. Los cambios de actor o generación invalidan lecturas anteriores.

FIN01 conserva su revisión independiente. Para anunciar operaciones al día se exige cobertura completa, cero operaciones que requieran atención y saldo disponible sin protección pendiente. Una operación en revisión puede coexistir con el turno activo. La interfaz no deduce su antigüedad ni cambia las reglas de recuperación.

## Evidencia reproducible

- Vitest desde CajaPage con pestañas, tarjetas, resumen y diagnóstico reales, datos del hook y lecturas financieras sintéticas. Propietario duplicado de $385.00 y Staff con $15.00 de ventas y $12.00 de efectivo dan **$397.00**. Se comprueban cambios de saldo, cierre remoto simulado, pérdida de autoridad, apertura pendiente y cobertura vacía frente a ausente.
- Pruebas de servicio y hook para precisión, versiones, conflictos, filas descartadas, licencia ajena y respuestas tardías. Promesas diferidas y reloj controlado para la protección del corte y el cambio a los cinco segundos.
- Chromium local con CajaPage, estilos reales y adaptadores de datos sintéticos. Se capturaron 42 combinaciones de 320, 390 y 1366 px, ambos temas y siete escenarios (una caja, varias, nombre e importe largos, parcial, Local, Staff y demora). Ninguna excedió el ancho del documento. Esta prueba no cubre un inicio de sesión real ni certifica dispositivos físicos.
- Las pruebas de persistencia de apertura automática de `cashOpeningPolicy.test.js` y `cashOpeningPolicyService.test.js` fallan también en la BASE con jsdom. Ambas esperan automatic y reciben manual. Se ejecutaron aparte sin cambiar la política ni sus pruebas.
- Para reproducir el build completo se requieren las variables sintéticas de `.github/workflows/pwa-update-validation.yml`. Después de `npm run build` corresponden las suites de arquitectura adminPwaArchitecture y adminLazyRouteRecoveryArchitecture.

![Chromium a 390 px con total completo, parcial y verificación demorada](qa/CAJA-UX-RECONCILIATION-01.webp)

## R1 — Hallazgos posteriores a auditoría

R1 continúa el PR #771 desde el HEAD auditado `a5e83719bbae2179044485535e55948f527bfe8a`; la BASE vigente comprobada sigue en `2eeb635202848d005f346dacfb40ac5510a36052`.

### R1-D01 — Propiedad de lecturas por contexto

La causa era que una apertura o callback guardaba el `runtimeKey` anterior, pero podía iniciar una lectura usando el actor actual. El resultado terminaba aplicándose bajo una propiedad de runtime anterior. El hook ahora identifica cada ciclo con `runtimeKey`, `executionScope`, generación/identidad vigente del actor y alcance de autoridad de Caja. Cada lectura valida la propiedad antes de iniciar y tras resolver; la aplicación, secuencias, estados de carga y mensajes solo cambian si ese mismo contexto continúa vigente. Aperturas y demás operaciones ya confirmadas conservan su resultado, sin sincronizar desde callbacks obsoletos. Las lecturas de historial y auditoría también retiran sus filas si el contexto cambia durante la espera.

**RED:** con las pruebas diferidas copiadas sobre el HEAD auditado, una sincronización/reintento de A volvió a llamar el repositorio tras verificar B; una apertura de A provocó otra lectura; y una lectura histórica de A devolvió filas después del cambio. **GREEN:** las mismas pruebas pasan con el guard de contexto vigente; B mantiene sesión, saldo, cobertura y autoridad, los contadores de lectura no aumentan por callbacks antiguos y la carga/reintento finaliza. Se cubren también el cambio de generación con actor/negocio iguales, actor, tenant, estación, desmontaje, apertura tardía con éxito/rechazo y una verificación B legítima posterior. CajaPage descarta además el resultado visual de una apertura y de una adopción legacy cuando la autoridad cambia durante la espera.

La comparación global posterior de `c23a99b2` detectó además un fallo candidate-only en `scripts/qa/single-instance-f012d2/actual-read.test.jsx`. La causa fue una espera incompleta de la prueba: tras cambiar el `executionScope`, el hook expone intencionalmente totales cero como placeholder hasta aplicar la lectura B, por lo que la espera terminaba antes de comprobar la sesión y la carga. La prueba original pasó en BASE y falló en candidato; al exigir también `cajaActual.id === 'synthetic-cash'` e `isLoading === false`, pasa en candidato, verifica dos lecturas reales y confirma que publicar el evento de A no programa otra lectura de B. El caso no requirió cambiar la protección de producción.

### R1-D02 — Integridad de la cobertura administrativa

La longitud de filas no bastaba: una fila con estado desconocido podía sobrevivir como administrativa mientras el resumen omitía su importe y acreditaba solo el subtotal restante. El hook conserva las filas originales de `response.admin_open_sessions` y verifica antes de filtrar identidad, actor, estación, licencia opcional, estado abierto, borrado e importe. Compara un multiconjunto de identidades y evidencia de snapshot entre origen y proyección; las permutaciones no cambian el resultado. Los duplicados se resuelven por `server_version` solo cuando la identidad coincide y la versión decide la precedencia. La sesión actual se coteja con el listado sin contarse dos veces. Sesiones distintas de una estación compartida permanecen independientes.

Una respuesta vacía solo acredita cero si la consulta y el estado son conocidos. Un fallback vacío, una fila descartada, un importe desconocido o un conflicto bloquean el total. Los detalles identificables que sí son confiables permanecen visibles; las identidades contradictorias se ocultan. Los valores negativos y la precisión decimal se conservan con `Money`. El contrato de la consulta ya está acotado a la licencia y no incluye un denominador independiente; el frontend no puede descubrir una sesión que el servidor omita silenciosamente mientras entrega una lista aparentemente completa.

**RED:** sobre el HEAD auditado, una respuesta conocida con propietario y una fila Staff de estado desconocido daba `adminCoverage=true`. **GREEN:** la prueba del hook real ahora retiene solo el detalle confiable y no acredita cobertura; la integración de `CajaPage` muestra el saldo del propietario y «Total no disponible», sin publicar una suma parcial. La aceptación válida de propietario `$385` + Staff `$12` continúa mostrando `$397`; los `$15` de ventas Staff no participan.

### R1-D03 — Prueba de recuperación PWA

La causa está en la aserción de aceptación, no en el producto de Caja. El monitor devuelve `waiting` cuando hay un worker waiting identificado; `available` describe una actualización publicada sin worker esperando y no es el estado de esta etapa del fixture. La BASE intacta conserva la aserción antigua y la corrida de #771 `52664988649` registró `expected 'available', actual 'waiting'` en `browser.mjs:2754`. El PR #766 añadió el commit compartido `39155f8` (“expect waiting PWA update status”); #771 integra ese cambio como `6c6fa595` y exige además `workerStatus`, identidad verificada, `waitingBuildId` y build publicado exactamente igual a B en ambas pestañas. Se mantienen las aserciones posteriores de FIN01 activo, bloqueo de actualización, recuperación, recibos, persistencia y ausencia de duplicados. La ejecución del navegador/fixture se informa por separado del build local y de las pruebas DOM.

### Evidencias R1

- La suite combinada de Caja, CajaPage, auditoría, movimientos, historial, recuperación de red y PWA pasó **493 pruebas en 18 archivos**, incluidos los casos de callback tardío de apertura y adopción.
- Las suites de arquitectura PWA (`adminPwaArchitecture` y `adminLazyRouteRecoveryArchitecture`) y recuperación pasaron además **58 pruebas en 4 archivos**.
- Tras corregir la espera prematura de `actual-read.test.jsx`, la suite focal volvió a pasar **377 pruebas en 15 archivos**, incluyendo el caso real de repositorio Local, CajaPage, diagnóstico financiero y monitor/recuperación PWA.
- `npm run build` y `npm run build:store` terminaron correctamente. El último build local generó 46 entradas de precache (3,807.37 KiB); las auditorías postbuild verificaron 29 assets de arranque, 0 assets de ruta core Local, 5 assets de bot y 30 dependencias estáticas. Este comando no recibió las variables sintéticas específicas de la validación PWA del workflow. No se agregó ninguna dependencia. Persisten los avisos existentes de imports mixtos, chunks grandes y patrones opcionales sin coincidencias.
- ESLint sobre todos los JavaScript/JSX/MJS modificados pasó. `npm run lint` global terminó con 162 errores y 159 avisos en archivos fuera del diff de esta intervención; los errores incluyen reglas `no-undef`, igualdad y refs en otros módulos.
- RED independiente ejecutada contra `a5e8371`: callbacks de sincronización/apertura tardíos y lectura histórica de contexto anterior; cobertura administrativa falsa positiva para estado desconocido.
- El caso real de repositorio Local `actual-read.test.jsx` pasa con la condición fortalecida que espera la sesión aplicada y `isLoading === false`; el evento tardío de A sigue descartado.
- Free Local no monta Negocio ni solicita datos administrativos; Staff no recibe importes empresariales; el propietario Pro Cloud conserva el resumen y la auditoría. La integración sintética verifica el acceso y el total desde la ruta de Caja.
- La evidencia visual de 42 combinaciones de Caja documentada arriba corresponde a R0. En R1 no se volvió a ejecutar Chromium visual; el cambio visual nuevo se limita a una nota de identidad contradictoria. No se usa DOM como sustituto de validación visual.
- No se cambiaron presupuestos PWA, dependencias, backend, datos ni flujos de checkout. La suite `local-integration` y `browser-offline-acceptance` del commit compartido de #766 terminó satisfactoriamente; el fixture postgres y suites observacionales seguían en ejecución al consultar el PR. Los checks de CI/Vercel del HEAD final de #771 se actualizarán después de publicar este commit y se reportarán con su estado real.

## R1.1 — Cierre de defectos residuales

R1.1 parte del HEAD auditado `c3f21ede12c3f719c382de05bb4137071e5a279f` y conserva la BASE `2eeb635202848d005f346dacfb40ac5510a36052`. El diff se limita a `useCaja`, la validación/representación del resumen de negocio y sus pruebas integradas. No toca el monitor PWA ni sus pruebas.

### D01 — Error terminal de primera lectura

Se distinguió el ciclo de lectura del contexto actual con un estado etiquetado por la identidad de contexto: sin consulta, en curso, fallido o aplicado. Si la primera consulta vigente rechaza o responde `success: false`, la pantalla deja de sincronizar, expone el mensaje del error y CajaPage puede reintentar. Durante el reintento la vista vuelve a indicar sincronización; solo una aplicación autorizada publica saldos y sesiones. La lectura de red conserva el flujo de consulta/reconexión existente. Lecturas antiguas no escriben el estado ni el error del contexto nuevo.

**RED:** sobre el HEAD auditado, las pruebas de la primera lectura rechazada y `success: false` agotaron su espera porque el hook devolvía `loading`; también falló el cambio A → B cuando B fallaba inicialmente. **GREEN:** con `useCaja` real, ambas fallas terminan con `estadoCaja='error'`, `isLoading=false`, `cajaActual=null` y sin cobertura. Un reintento que resuelve aplica B; uno que falla vuelve al error terminal. La integración real de CajaPage muestra el mensaje, desmonta «Sincronizando» y el botón «Reintentar» recupera la vista operativa. La prueba diferida de A que rechaza después de B verificado deja intactos el saldo, el error vacío, la carga finalizada y `adminContextCurrent` de B.

### D02 — Confirmación administrativa explícita

La disponibilidad operativa general conserva su interpretación previa de `stateKnown`, pero `adminCoverage` solo se acredita cuando la respuesta autoritaria incluye `stateKnown === true`. Si existe `financialState`, este también debe confirmar `stateKnown === true`. Los detalles individuales válidos siguen disponibles con cobertura no acreditada.

**RED:** con `stateKnown` ausente o `null`, la normalización anterior acreditaba cobertura. **GREEN:** pruebas del hook real cubren `true`, `false`, ausente, `null` y `financialState.stateKnown=false`; los cuatro últimos retienen detalle sin total y una lectura autoritaria posterior confirma de nuevo `$397`. La integración real en CajaPage deja visibles Propietaria `$385` y Staff `$12`, pero muestra «Total no disponible» cuando falta la confirmación exterior.

### D03 — Conflictos de aliases de versión

Las versiones de `server_version` y `serverVersion` se validan juntas antes de deduplicar. Ausencia, versión válida, aliases numéricamente equivalentes, aliases contradictorios y valores inválidos quedan diferenciados. Un conflicto o valor inválido contamina de forma persistente el snapshot deduplicado; un tercer registro o `cajaActual` ya no puede borrar la contradicción. Las versiones válidas y comparables mantienen su precedencia existente.

**RED:** las pruebas nuevas reprodujeron el `$900` confirmado al combinar `$100` v4 con `$900` y aliases v5/v3; también fallaron los órdenes permutados, snapshots terceros y versiones inválidas. **GREEN:** ambos órdenes y las seis permutaciones del tercer snapshot quedan sin total; la contradicción en el listado y en `cajaActual` también invalida cobertura. Alias `5`/`"5"`, selección válida v4 → v5, snapshots sin versión con importes iguales, cero y precisión existentes continúan acreditándose; importes incompatibles sin precedencia quedan no disponibles.

### D04 — Estado de sesión coherente

Un solo normalizador interpreta `status` y `estado` en la validación, deduplicación, selección de abiertas y suma. Acepta `open`, `OPEN`, espacios exteriores, `abierta` y `ABIERTA` de forma equivalente, y detecta aliases que se contradicen. Estados desconocidos, vacíos o ausentes impiden cobertura y total; filas cerradas válidas siguen excluidas del consolidado sin invalidar consumidores históricos de listados mixtos.

**RED:** las pruebas de `' open '`/`' ABIERTA '` no encontraban filas abiertas, y `status='open'` con `estado='closed'` se sumaba. **GREEN:** las pruebas de servicio cubren todos los formatos y estados inválidos; CajaPage atraviesa el hook/repositorio real con propietario `OPEN` y Staff `' open '`, y presenta `$397` con el mismo conjunto de detalles.

### Validación R1.1

- `npx vitest run src/hooks/__tests__/useCaja.networkRecovery.test.jsx src/services/cash/businessCashSummary.test.js src/pages/__tests__/CajaPage.closedMovements.integration.test.jsx --maxWorkers=2`: **140 pruebas aprobadas en 3 archivos**. Incluye RED/GREEN de primera lectura, retry, contexto obsoleto, cobertura, deduplicación, estados, ruta de negocio y recuperación visible.
- La última corrida del mismo comando, tras agregar unknown/null/ausente en `financialState` y snapshots repetidos sin versión, terminó con **142/142 pruebas aprobadas en 3 archivos**. Otras **287 pruebas en 11 suites** de resumen, auditoría, estado, diagnóstico, historial, cierre y recuperación también pasaron.
- No se repitieron las 42 capturas. La integración DOM valida presentación y recuperación del error, pero no se presenta como prueba visual de navegador.
- ESLint focalizado sobre los cinco archivos JS/JSX modificados pasó. El build de producción terminó correctamente en 3m27s; postbuild verificó 29 assets de inicio, 0 assets del recorrido core Local, 5 assets de bot y 30 dependencias estáticas. El precache quedó en 46 entradas (3,807.37 KiB), igual al valor documentado en R1. Los avisos de `@__PURE__`, imports mixtos y globs opcionales sin coincidencia provienen de reglas/dependencias existentes; no se cambiaron presupuestos ni el monitor/service worker.
- La consulta del PR antes del push confirmó #771 abierto, `mergeStateStatus=CLEAN`, Vercel Preview `SUCCESS` y suites PWA/checkout/Local `SUCCESS` en `c3f21ede`. Esos checks pertenecen al HEAD previo; el estado real del nuevo HEAD se comprobará después de subirlo. No se solicitó ni realizó merge o despliegue productivo.

## R1.2 — Deduplicación determinista de snapshots

R1.2 partió del HEAD auditado `7714be1d74fcc11d75f43fbc7aa0bc14b3e70ea9` y la BASE `2eeb635202848d005f346dacfb40ac5510a36052`. Durante la validación, `main` avanzó a `3d8f62578dd2854f31868177a176490e8e17005a` (#766), así que la rama se rebasó para conservar las correcciones posteriores. La recuperación pasiva de #766 se conserva y permanece la comprobación del worker contra identidad exacta del build B. El delta R1.2 incluye el resolver compartido en `businessCashSummary.js`, su consumidor de auditoría Staff, y la carga diferida del resumen Cloud autorizado para mantener el cierre offline Local dentro del presupuesto; pruebas y este documento completan el cambio.

### Causa y resolución

La selección anterior plegaba snapshots de a dos. Si v4 `$100` se comparaba primero con v4 `$200`, nacía un conflicto persistente; si se plegaba v4 `$100` con v5 `$900` primero, luego v4 `$200` quedaba descartado por ser antiguo y la contradicción de v4 desaparecía. Las seis permutaciones del mismo conjunto podían, por tanto, producir distinto saldo o cobertura.

Ahora se reúnen todos los snapshots de cada ID canónico, incluida `cajaActual` cuando corresponde. Antes de seleccionar importe se validan aliases de versión y todas las parejas de identidad, actor, licencia y estación canónica. Con versiones válidas comparables, se resuelve el grupo de la versión máxima: importes iguales permiten seleccionar un representante estable; importes incompatibles en esa versión producen conflicto. Las diferencias monetarias anteriores solo quedan resueltas si la máxima es válida y disponible. Sin versiones comparables, todos los importes deben tener evidencia equivalente. Los snapshots equivalentes se seleccionan mediante una clave estable independiente del orden. La cobertura y las tarjetas usan la misma resolución.

### Matriz RED/GREEN

- **RED sobre el HEAD auditado:** el caso v4 `$100`, v4 `$200`, v5 `$900` falló en el primer orden con cobertura `false`; las permutaciones restantes podían confirmar `$900`. La prueba de snapshots equivalentes también mostró tres representantes distintos según orden. El integrado de propietario/Staff falló en las combinaciones con cobertura no acreditada.
- **GREEN T01:** las seis permutaciones de v4 `$100`, v4 `$200`, v5 `$900` confirman `$900`.
- **GREEN T02:** las seis permutaciones de v4 `$100`, v5 `$200`, v5 `$900` conservan total no disponible.
- **GREEN T03:** las seis permutaciones con aliases de versión v5/v3 contradictorios y v6 `$900` conservan el conflicto.
- **GREEN T04:** las seis permutaciones de conflictos de actor, estación canónica, licencia e ID alias, aunque exista una versión superior, no acreditan cobertura.
- **GREEN T05:** versiones ausentes con importes equivalentes y aliases equivalentes producen un representante estable; sin precedencia, importes distintos quedan no disponibles. Una versión ausente con el mismo importe no altera la selección de una versión válida más reciente.
- **GREEN T06:** las seis permutaciones de propietario `$385` y Staff v4 `$100`, v4 `$200`, v5 `$12` confirman dos sesiones, Staff `$12`, propietario `$385` y total `$397`. Se recorren `cajaActual` como el propietario y como cada snapshot Staff; cobertura, tarjetas y total coinciden. `CajaStaffAuditPanel`, que antes retenía la última fila de un `Map` por ID, ahora usa el mismo selector de grupo; su integración combina datos de auditoría y lista administrativa y confirma `$900` en las seis permutaciones.
- **GREEN T07:** las pruebas previas de cobertura explícita, estados, identidad, aliases, deduplicación y recuperación se mantienen.
- El resumen de Negocio se carga cuando el administrador Cloud autorizado visita la sección. El chunk de 7,911 bytes queda fuera del cierre offline Local; el estado de solo lectura no monta el resumen. `CajaPage` conserva un fallback accesible mientras carga.

### Validación R1.2

- `npx vitest run src/services/cash/businessCashSummary.test.js --maxWorkers=2`: **72/72**.
- Regresiones relacionadas de resumen, edad de Caja, auditoría Staff, estado/diagnóstico, `useCaja` y CajaPage: **340/340** en diez suites, incluidos `CajaBusinessCashSummary`, `CajaPage.closedMovements.integration.test.jsx` y divulgación progresiva.
- ESLint focalizado y `git diff --check` pasaron.
- Build administrativo con las variables sintéticas de `.github/workflows/pwa-update-validation.yml` y postbuild completó sobre la BASE vigente. Midiendo `dist/sw.js` con el mismo inventario por URL única que `adminPwaArchitecture.test.js`: **6,723,243 / 6,725,000 bytes** (6,565.67 KiB), 44 URLs únicas, 35 archivos JS de un máximo de 48; quedan **1,757 bytes**. Postbuild verificó 32 assets de inicio, 0 assets core Local, 4 assets de bot y 30 dependencias estáticas. El chunk de `CajaBusinessCashSummary` se emitió (7,911 bytes) y no forma parte del precache. Las suites `adminPwaArchitecture` y `adminLazyRouteRecoveryArchitecture` pasaron **29/29**; `npm run build:store` también pasó. No se cambiaron límites ni patrones del Service Worker.
- Se añadió un fallback accesible y breve durante la carga diferida del resumen; no se repitieron las 42 capturas. La carga, el fallback y la ruta real de Caja se comprobaron en pruebas DOM/React, sin presentarlo como validación visual de navegador. No se agregaron dependencias ni se modificó presupuesto PWA, monitor, Service Worker, FIN01 ni checkout.

## R1.3 — Integridad de cierre y cobertura conjunta

R1.3 parte del HEAD auditado `6778d78ff56e9f78cf5b7afb25d13739da668863` y conserva la BASE `3d8f62578dd2854f31868177a176490e8e17005a`. Se mantiene el comportamiento R1–R1.2. El cambio funcional se limita a la evidencia del comprobante cerrado, la resolución de snapshots del resumen/auditoría y la distribución diferida del panel administrativo para respetar el límite PWA.

### D01 — Evidencia financiera del comprobante

El selector anterior solo comparaba el efectivo esperado al elegir una versión de turno cerrado. Dos snapshots v5 podían compartir `$100` esperado y discrepar en contado `$100`/`$90` y diferencia `$0`/`-$10`; el representante seleccionado volvía a construir un comprobante que se veía confirmado.

Ahora el constructor y el comparador comparten los normalizadores monetarios de `cashCloseReceiptEvidence.js`. Para los candidatos de versión máxima, el comparador también evalúa contado, diferencia derivada/registrada, fondo siguiente, fondo inicial y modalidad. Cero disponible permanece distinto de ausente o inválido. El selector sigue validando identidad, aliases de versión y precedencia sobre el grupo completo; una máxima contradictoria queda sin resolver. `CajaStaffAuditPanel` usa ese resultado tanto para la fila como para el diálogo. El diálogo deshabilita impresión, protege `window.print` y cambia la clave de preparación cuando cambia la evidencia, por lo que una actualización no conserva una impresión antigua. El fallback del chunk diferido recibe el recibo actual y tampoco afirma que el cierre esté confirmado ante un conflicto.

- **RED:** sobre el HEAD auditado, los dos snapshots de mismo turno/v5 mostraban `$10` de faltante desde el selector y permitían el flujo de comprobante confirmado. Una actualización posterior podía dejar abierta la presentación anterior.
- **GREEN:** el test integrado real de `CajaStaffAuditPanel`, selector y constructor muestra `Datos contradictorios`, abre solo la revisión, deshabilita imprimir y confirma que `window.print` no se llama. El caso válido abre e imprime una vez. Al entrar evidencia contradictoria tras abrir, la misma presentación se convierte a revisión y la impresión queda bloqueada. La prueba del fallback diferido conserva el estado contradictorio si el módulo no carga.
- Se cubren ambos órdenes para conflictos de contado/diferencia/fondo siguiente, formatos monetarios equivalentes, cero frente a ausente, resolución mediante una versión posterior válida y conflicto persistente en la máxima.

### D02 — Cobertura y total con el mismo conjunto

La cobertura validaba y resolvía las filas administrativas antes de añadir `cajaActual`. Esa cobertura podía rechazar un conflicto monetario v4 que la versión v5 actual sí resolvía. Ahora se valida primero el multiconjunto original contra su proyección y la identidad de la sesión actual; después se incorpora `cajaActual` al grupo canónico correspondiente y se resuelve ese grupo completo. Las tres distribuciones A/B/C y el orden invertido producen la misma cobertura, tarjeta y consolidado. El contrato de sesión actual dentro del listado, `stateKnown` explícito y los controles de filas omitidas/inválidas permanecen vigentes.

El selector común no certifica una sesión cerrada si el consumidor no entrega la política de evidencia del comprobante; la auditoría Staff inyecta el comparador real. Los consumidores de sesiones abiertas y cobertura administrativa no comparan datos de cierre y conservan el resolver monetario común.

- **RED:** en el HEAD auditado, las filas administrativas v4 `$100` y v4 `$200` daban cobertura incompleta aunque `cajaActual` añadiera v5 `$900`.
- **GREEN A/B/C:** listado v4 `$100` + v4 `$200`, listado v4 `$100` + v5 `$900`, y listado v4 `$200` + v5 `$900`, con el snapshot restante en `cajaActual`, acreditan cobertura y eligen una sesión `$900` en ambos órdenes del listado.
- **GREEN integrado:** Caja con propietario `$385` y Staff `$12` produce dos sesiones únicas y total `$397`; la venta total Staff `$15` no participa. Se preservan los negativos de máxima contradictoria, identidad/aliases de `cajaActual`, versión inválida, falta de sesión actual y estado financiero desconocido.

### Validación R1.3

- Las nueve suites focales de `businessCashSummary`, `cashCloseReceipt`, `CajaStaffAuditPanel`, ambos diálogos, `CajaHistoryList`, `useCaja.networkRecovery` y las dos suites de CajaPage: **378/378**.
- Las suites de integración directa de resumen, comprobante y auditoría pasaron **148/148**; las rutas de CajaPage y navegación diferida pasaron **90/90**.
- ESLint focalizado y `git diff --check` pasaron.
- `npm run build:store` pasó en 21.30 s; no hubo cambios en el build público.
- Build administrativo con `VITE_SUPABASE_URL=https://update-qa.invalid` y `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key`, igual a `.github/workflows/pwa-update-validation.yml`, terminó con postbuild. Se midió `dist/sw.js` por URLs únicas con el mismo método de `adminPwaArchitecture.test.js`: **6,714,746 / 6,725,000 bytes**, 44 URLs, 35 JS de 48; quedan **10,254 bytes**. Postbuild verificó 32 assets de inicio, 0 assets de ruta core Local, 4 assets de bot y 30 dependencias estáticas. Las suites `adminPwaArchitecture` y `adminLazyRouteRecoveryArchitecture` pasaron **29/29**.
- Para recuperar el presupuesto sin tocar Worker, límites ni comportamiento Local, `CajaStaffAuditPanel` se divide en un chunk de **17,810 bytes** cargado al abrir la superficie administrativa. El chunk se excluye del precaché Local y el `CacheFirst` administrativo existente lo conserva después del primer acceso online. La pantalla de CajaPage conserva un fallback de carga. El constructor y la impresión del comprobante siguen en su chunk precargado.
- **CI y Vercel:** consultar los checks del HEAD vigente en PR #771; esta sección reporta las validaciones locales anteriores y no sustituye los checks remotos. No se realizó merge ni despliegue productivo.

## R1.4 — Coherencia entre lecturas administrativas y de estación

El contrato vigente de `pos_get_current_cash_session` devuelve el listado de sesiones abiertas de la licencia para el actor administrativo. A continuación `getCurrentCashSession` ejecuta `pos_get_cash_station_state` con `allowCache:false`. Esta segunda RPC está acotada a la estación autenticada: `OWN_SESSION_OPEN` y `HANDOFF_REQUIRED` identifican la sesión abierta de esa estación; `NO_SESSION` confirma que no hay una sesión allí. El servicio ya proyectaba `stationOpenCashSession`, `financialStatus` y `cashStationId`, pero `normalizeRepositoryResult` no incorporaba esos datos a la cobertura. Además, `financialStatus` puede derivarse de la sesión de la primera lectura cuando la segunda no entrega su estado. El repositorio ahora preserva `stationFinancialStatus` directamente desde la RPC de estación y marca aliases contradictorios; la cobertura usa solo esa evidencia explícita, nunca el estado operativo derivado.

`hasCompleteBusinessCashCoverage` conserva el listado original y sus proyecciones, resuelve todos los snapshots administrativos junto con `cajaActual` como en R1.3 y usa la lectura de estación solo como corroboración. No agrega esa fila a la suma ni la usa para reemplazar un importe del listado. Para una estación abierta, identidad canónica, actor, estado, aliases de versión e importe deben corresponder a una sesión ya listada y a su resolución financiera. Una licencia explícita debe coincidir con el contexto actual. Para `NO_SESSION`, no puede haber una sesión abierta del listado vinculada a esa estación. Un estado ausente, `BLOCKED`, una fila de estación huérfana o una divergencia de efectivo no acreditan cobertura. Otras sesiones de estaciones legítimas se mantienen en el resumen.

La proyección actual cerrada tampoco puede conservar cobertura de una fila administrativa abierta con la misma identidad. Una incoherencia administrativa solo oculta el total: no cambia `estadoCaja`, bloqueos, apertura, movimientos ni permisos operativos. La siguiente sincronización existente vuelve a evaluar ambas evidencias; no se añadió RPC, timer ni polling.

- **RED (HEAD auditado `0e2bd725`):** la auditoría independiente reprodujo tres falsos positivos: listado vacío frente a estación abierta; sesión v4 `$100` frente a la misma sesión v5 `$120` solo en la lectura de estación; y listado abierto v4 frente a `cajaActual` cerrada v5.
- **GREEN A:** las pruebas del servicio y el flujo real `useCaja` rechazan el listado vacío mientras la estación identifica una sesión abierta. La integración real de CajaPage muestra «Total no disponible», nunca «Sin cajas abiertas».
- **GREEN B y recuperación:** lista v4 `$100` + lectura de estación v5 `$120` queda sin cobertura. El turno permanece operativo y se muestran los importes individuales, sin sumarlos ni tomar `$120` de la segunda lectura. Cuando una sincronización existente incorpora `cajaActual` v5 `$120` y la lectura de estación coincide, se acredita una sesión de `$120`.
- **GREEN C:** una sesión proyectada cerrada v5 frente al mismo ID abierto v4 deja la cobertura sin acreditar.
- Se mantienen el caso propietario `$385` + Staff `$12` = `$397`, la sesión Staff `$15` de ventas/$12 de efectivo, el `HANDOFF_REQUIRED` legítimo de una sesión Staff listada, las sesiones de otras estaciones y la deduplicación de `cajaActual` con el listado.
- Suite combinada de servicio, hook, ruta integrada de CajaPage, alineación del repositorio y divulgación progresiva: **216/216** en cinco archivos. La integración atraviesa `useCaja` y `normalizeRepositoryResult`; no inyecta `adminCoverage`.
- La cobertura solo se valida a partir de las dos lecturas ya realizadas por el repositorio. Las invocaciones observadas al entrar a Negocio corresponden al ciclo inicial y al contexto de sección existente en CajaPage; el resolver no dispara lecturas adicionales.
- `npx eslint` sobre los siete archivos JavaScript/JSX de la intervención y `git diff --check`: PASS.
- `VITE_SUPABASE_URL=https://update-qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key npm run build`: PASS, incluye postbuild. Se midió `dist/sw.js` con la extracción por URL del test `adminPwaArchitecture`: **6,716,251 / 6,725,000 bytes**, 44 URLs únicas, 0 duplicados y 35 JS; margen **8,749 bytes**. Postbuild confirmó 32 startup assets, 0 core Local assets, 4 bot assets y 30 dependencias estáticas.
- `npm run build:store`: PASS. El comando de CI `npx vitest run src/architecture/__tests__/adminPwaArchitecture.test.js src/architecture/__tests__/adminLazyRouteRecoveryArchitecture.test.js --maxWorkers=2`: **28/28**.
- Las advertencias de compilación son existentes: anotaciones `@__PURE__` de Zod, patrones de precaché sin coincidencias previstos para rutas ausentes, imports mixtos estático/dinámico y un chunk existente por encima de 1 MB. La implementación no agrega dependencias, rutas precargadas ni presupuestos.
- Los checks de CI/Vercel del nuevo HEAD quedan por verificar después de publicar el commit; no se ha fusionado ni desplegado.
