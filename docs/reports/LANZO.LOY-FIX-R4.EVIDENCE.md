# LANZO POS — LOY-FIX-R4: evidencia y estado

**Estado:** HOLD. No emitir `ACTIVATED AND MERGED — READY FOR TARGETED STORE SMOKE`.

**Base efectiva:** `5bbfa1b1edb450c67971e8c6c7d33154d1b5ee3f` (`origin/main` al iniciar y en la última comprobación local). Trabajo local en `codex/LOY-FIX-R4`; HEAD no se movió y los cambios están sin commit. PR #633 permanece como baseline fusionado.

## Causa de propiedad y diferencia producción/laboratorio

La causa de código reproducible está en `installEcommercePosActiveOrderGuards.js`: los wrappers anteriores llamaban `lockOrderForCheckout(orderId)` y `unlockOrder(orderId)` aunque el contrato de `useActiveOrders.js` requiere propagar `checkoutAttemptId` y `expectedAttemptId`. La pérdida permite persistir el lock sin su intento canónico y deja que una liberación tardía no quede cercada por el intento propietario. Un intento posterior puede conservar la reserva pero ser rechazado por la verificación de lock/propiedad. La corrección propaga todas las opciones y usa `expectedAttemptId` durante la limpieza del lock. No reemplaza claim, intento de conversión ni clave FIN01 entre sí. Este mecanismo está reproducido localmente; sin la respuesta de producción no se demuestra que fuera el predicado que produjo el aviso EC-00000205.

La lectura autorizada de SQL de producción y del laboratorio #633 encontró las mismas definiciones y dependencias de autorización para los helpers privados de claim/conversión y para los RPC de begin/complete/cancel y búsqueda de venta. La única diferencia de proyección observada fue `public.ecommerce_get_pos_conversion_state`: producción añade datos de fulfillment/terminal al resultado de la misma implementación privada. No se encontró una divergencia de autorización SQL que explique por sí sola el rechazo.

No hay traza histórica de la terminal original con la respuesta del RPC ni acceso autorizado a sus registros. Por ello **no se puede identificar qué predicado del incidente fue falso** (`remote.success`, `claimOwned`, `claimValid`, `draftStatus`, `draftId`, `conversionStatus`, `conversionOwned`, `conversionAttemptId` o `reservedSaleId`). La rama ya informa por separado el campo que falle y mantiene protección; no se atribuye retrospectivamente uno de esos campos a EC-00000205. Los registros Supabase consultados no conservan la secuencia original de argumentos/respuesta. No se incluyen credenciales ni tokens.

## Reproducción antes y después

Se ejecutaron los nuevos casos contra un worktree temporal del baseline `5bbfa1b1` y el código candidato:

| Caso | Baseline | Candidato |
| --- | --- | --- |
| El wrapper pasa `checkoutAttemptId` al lock original | FAIL: opción ausente | PASS |
| El wrapper pasa `expectedAttemptId` al unlock original | FAIL: opción ausente | PASS |
| Una respuesta tardía de CRE02 no reemplaza el estado de CRE02N | FAIL: deuda/ledger de CRE02 se aplicaron a CRE02N | PASS |

El worktree temporal se retiró tras la medición. En el candidato, los seis archivos de pruebas afectados ejecutaron **97/97 PASS**. ESLint focal y `node --check` del runner integrado terminaron con código 0.

## Reanudación y recuperación ecommerce

El runner `scripts/qa/financial-checkout/ecommerce-pos/browser.mjs` ahora codifica la secuencia Store real: abrir y aceptar el pedido desde la bandeja, prepararlo en Punto de Venta, abrir el modal, recargar, reanudar ese mismo checkout y confirmar el pago del mismo pedido/intento. Conserva aserciones de claim, intento canónico, clave de conversión, recibo y finalización económica. El fixture dejó de instalar manualmente las protecciones; importa `EcommerceOrdersRuntime`, que instala los guards en el momento de evaluación del módulo, como el runtime montado por `Layout`. También restaura el actor desde la caché de sesión mediante `restoreActorRuntimeFromCurrentSessionCache` y usa las rutas/componentes reales de Store y POS.

El bundle del fixture de navegador compila correctamente. El serializador de evidencia elimina credenciales y campos sensibles por nombre, redacta las credenciales sintéticas conocidas y conserva identificadores opacos y respuestas necesarias para correlacionar cada RPC. El test integrado **no se ejecutó**: faltan `PSQL_BIN`, `PGHOST`, `PGDATABASE`, `FINANCIAL_QA_PLAYWRIGHT` y `FINANCIAL_QA_CHROMIUM`; tampoco hay `psql`, `pg_ctl`, `initdb` ni `postgres` disponibles. No se obtuvo una conversión de navegador, ni recibo/venta efectivos, ni un PASS del laboratorio. La secuencia preparada no reemplaza esa evidencia. La prueba anterior que solo mostraba “Reanudar cobro” sigue siendo insuficiente.

En detalle del pedido se añadió `Verificar estado financiero`, ligado a las referencias originales y al actor/negocio/tenant vigentes. Consulta el estado ecommerce, la intención FIN01 y el recibo original. No revalida stock, crea reserva/claim/clave, modifica la intención ni despacha una intención preparada. Clasifica `prepayment_without_intent`, `prepared_without_dispatch`, `intent_dispatched`, `receipt_confirmed` e `indeterminate`; todo resultado desconocido conserva protección. La falta de referencias o del terminal/actor autorizado se muestra como limitación.

## Incidentes y observaciones residuales

| Incidente | Última lectura autorizada disponible | Acción en esta intervención |
| --- | --- | --- |
| EC-00000203 | Aceptado/preparado; conversión sin finalizar; sin venta/pago/movimiento visible en las fuentes consultadas | Ninguna escritura; protección conservada |
| EC-00000204 | Aceptado/preparado; conversión sin finalizar; sin venta/pago/movimiento visible en las fuentes consultadas | Ninguna escritura; protección conservada |
| EC-00000205 | Cuatro confirmaciones fallidas; aviso de propiedad; sin venta/pago/movimiento visible en las fuentes consultadas | Ninguna escritura; no se infiere ausencia autoritativa de despacho |
| EC-00000207 (`a7b504ed-607c-47cf-9cb1-d1a93c2a7f1a`) | Aceptado/preparado; conversión sin finalizar; sin venta/pago/movimiento visible en las fuentes consultadas | Ninguna escritura; protección conservada |
| EC-00000206 | Muse lo dejó aceptado y sin intento de cobro | Sin cambios |

La evidencia visible de las tablas consultadas no descarta un despacho desde una terminal sin traza disponible. No se ejecutaron escrituras correctivas para esos pedidos.

La observación CRE02 → CRE02N sí queda reproducida con respuestas asíncronas demoradas. El modal ahora etiqueta cada petición por cliente, actor/generación, tenant, licencia y negocio, oculta resultados de otro scope durante el cambio y descarta respuestas tardías.

`BACKUP_SESSION_LOCKED` sigue siendo protección legítima. No se modificó `backupManager` ni el PIN; la configuración del respaldo permanece pendiente operativa del propietario.

## Gates, publicación y aceptación pendiente

- `npm run build`: PASS; postbuild comprobó 29 assets de inicio y 0 assets locales de ruta central faltantes; audit bot PASS.
- `adminPwaArchitecture.test.js`: **19 PASS / 1 SKIP**. La prueba omitida requiere el build independiente de Store.
- Precache medido en el build candidato: **3,735,644 bytes, 48 recursos, 37 JS, máximo 1,026,439 bytes**. Frente a 3,677,848 / 37 JS / 941,520 de referencia: +57,796 bytes totales y +84,919 en el recurso mayor. El gate actual de 6,510,000 bytes y el límite por archivo de 3 MiB pasan. No se inició optimización general.
- No hay commit candidato, PR de LOY-FIX-R4, CI, merge, migración ni despliegue. `main` no cambió; POS/Store Production READY para este candidato **no está acreditado**. Ledger/catálogo no se modificaron; no se hizo una reconciliación final de catálogo porque no hubo publicación.
- El ledger de referencia comunicado para el alcance es 381 versiones. No se ejecutó una escritura productiva, no se generó venta ni se inició Muse o LOY-01.

### Matriz manual mínima para targeted Store smoke

| Escenario | Criterio de aceptación | Estado |
| --- | --- | --- |
| Pedido nuevo desde Store a modal real | Confirmar Pago produce exactamente una venta, un pago, un movimiento de inventario, un consumo de reserva y un recibo; pedido convertido | Pendiente: laboratorio no disponible |
| Recarga antes de confirmar | Reanudar abre el modal con el mismo pedido, claim e intento; completar ese mismo intento con los efectos únicos anteriores | Pendiente: laboratorio no disponible |
| Pedido protegido | Consultar estado desde detalle sin nuevo despacho ni cambio de claim/clave | Pendiente: requiere pedido/terminal autorizados |
| Claim ajeno, vencido o identidad incompatible | Cada negativa queda diferenciada, visible y protegida; sin venta ni segundo cobro | Pendiente: gates SQL/navegador no ejecutados aquí |
| Cambio CRE02 → CRE02N con respuesta tardía | Solo deuda/ledger del cliente seleccionado permanecen visibles | PASS: regresión automatizada |

Este estado deja código y evidencia local revisables, pero no alcanza el criterio de liberación R4. Se debe completar la reproducción integrada en el PostgreSQL/Chromium autorizado antes de crear el PR candidato, fusionar o publicar.
