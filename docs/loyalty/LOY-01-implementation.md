# LOY-01 — trabajo en curso

**No está listo para merge, migración, despliegue, QA funcional ni activación.**
Esta rama solo contiene una base inerte: tablas privadas de políticas,
exclusiones, monederos y eventos; restricciones iniciales de identidad y
repetición; y una estimación de la política propuesta. La migración fuerza los
indicadores de programa y emisión a `false`, no crea RPCs para clientes ni se
conecta a ventas. No se aplicó en producción.

El cálculo de `rewardEstimate` es una estimación local aislada, no es una
autoridad financiera ni está conectado a la interfaz. La función SQL de
referencia tampoco acredita, cobra o canjea recompensas. Ambas reciben evidencia
ya validada; los booleanos no validan por sí mismos la procedencia ni la
clasificación de los productos.

Pendiente antes de considerar habilitación: contrato de lotes y vencimientos,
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
