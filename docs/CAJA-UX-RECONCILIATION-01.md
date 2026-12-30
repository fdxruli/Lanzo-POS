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
