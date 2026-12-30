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
