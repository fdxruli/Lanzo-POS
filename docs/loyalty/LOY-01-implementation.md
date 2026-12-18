# LOY-01 — trabajo en curso

**No está listo para merge, migración, despliegue, QA funcional ni activación.**
Esta rama contiene una base inerte: tablas privadas de políticas, exclusiones,
monederos, eventos y consumos por lote; restricciones iniciales de identidad y
repetición; un primitivo privado FEFO y una estimación de la política propuesta. La migración fuerza los
indicadores de programa y emisión a `false`, no crea RPCs para clientes ni se
conecta a ventas. No se aplicó en producción.

El cálculo de `rewardEstimate` es una estimación local aislada, no es una
autoridad financiera ni está conectado a la interfaz. La función SQL de
referencia tampoco acredita, cobra o canjea recompensas. Ambas reciben evidencia
ya validada; los booleanos no validan por sí mismos la procedencia ni la
clasificación de los productos.

El primitivo FEFO serializa el monedero y verifica saldo, vencimiento e
idempotencia. No comprueba todas las reglas de venta y no está conectado a
FIN01; aún no implementa restituciones ni compensaciones. No es un canje
operativo y no debe llamarse desde una ruta pública.

Pendiente antes de considerar habilitación: completar lotes y vencimientos,
emisión basada en hechos FIN01 y costos certificados, cálculo y asignación de
descuentos en servidor, límite y reserva de presupuesto, canje atómico con la
venta, serialización entre cajas, compensación de cancelaciones y déficits,
protección de devoluciones incompatibles, lectura y administración autorizadas,
interfaces, informes, pruebas transaccionales y de aislamiento, revisión de
seguridad y procedimiento canónico de migración. No habilitar crédito, abonos,
Local, Shadow, ecommerce, apartados ni devoluciones parciales sin certificar sus
contratos. La suspensión de emisión deberá preservar obligaciones existentes.

El fixture SQL `scripts/supabase/loyalty/loy-01-preset-fixture.sql` solo prueba
la función de cálculo en una base controlada con las dependencias instaladas; no
valida concurrencia ni un flujo financiero. Las pruebas de Vitest cubren la
estimación local, no la implementación de un monedero.


Los fixtures `loy-01-lots-fixture.sql` y `loy-01-concurrency-fixture.py`
requieren una base PostgreSQL desechable, vacía y controlada con roles Supabase
preexistentes. El primero ejecuta su DDL en una transacción que revierte; el
segundo solo acepta una conexión local a una base `loy_fixture_*`, crea y
confirma datos sintéticos allí y requiere descartarla después. No ejecutarlos
en producción. Ambos ejercitan el primitivo privado, no FIN01 ni la aplicación.

## Matriz pendiente para Muse

Después de integrar el flujo y autorizar su aceptación, verificar acumulación en
venta elegible, canje y recibo, intentos desde dos cajas, vencimiento por lote,
cancelación y restitución, recuperación de respuesta, permisos y separación
entre licencias. Ninguno de esos escenarios está listo para QA todavía.
