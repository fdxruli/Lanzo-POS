# QA: Caja obligatoria para preparar pedidos en línea

## Base y alcance

- Repositorio: `fdxruli/Lanzo-POS`
- Rama: `codex/online-orders-require-open-register`
- SHA base: `e0dc8222932928af503f3fd7e1de6d3b88554013` (`origin/main`)
- Datos usados: fixtures automatizados con folio sintético `QA-ONLINE-1042`. No se abrieron pedidos productivos.
- Sin cambios en Supabase, licencias, datos de producción ni configuración de despliegue. No se ejecutaron migraciones ni despliegues.

## Evidencia automatizada

Comando focalizado:

```sh
npm test -- --run src/services/ecommerce/__tests__/ecommercePosCashGate.test.js src/services/ecommerce/__tests__/ecommercePosDraftService.test.js src/pages/__tests__/EcommerceOrdersPage.test.jsx src/hooks/pos/__tests__/useCheckoutFlow.ecommerce.test.jsx src/hooks/pos/__tests__/usePosCheckout.ecommerce.test.jsx src/hooks/pos/__tests__/useEcommercePosCheckoutGate.test.js
```

La corrida final completó 6 archivos y 182 pruebas.

Los fixtures verifican autoridad Local y Cloud, operador y estación, Caja cerrada y no verificable, bloqueo antes del claim, aviso y modal desde el botón real de `OrderDetail`, cancelación, Escape, foco, apertura existente, doble clic, cambio de selección, límite de órdenes activas y rutas de recuperación/checkout existentes. Estas pruebas usan mocks para órdenes, permisos, sesiones de Caja y escrituras remotas; no son pruebas E2E contra Nexo ni Muse.

La navegación por teclado (foco inicial en “Ahora no”, ciclo de foco, Escape y retorno de foco al botón) se cubre en pruebas DOM. No se realizó una revisión con lector de pantalla.

Verificación adicional: ESLint acotado a los archivos de esta entrega pasó. `npm run lint` global falló con 164 errores y 160 warnings en otros archivos del repositorio. `npm run build` pasó y ejecutó `postbuild`: auditoría de arranque con 26 recursos y 0 recursos de rutas core Local, más auditoría de bot con 5 recursos y 27 dependencias estáticas. El plugin PWA informó patrones opcionales sin coincidencias; no se cambió el presupuesto de precaché ni se quitaron recursos offline.

## Guion breve para QA aislado

Usar una tienda de prueba, un pedido sintético recién aceptado y una estación/operador dedicados. Confirmar que no haya otro carrito activo si se va a evaluar la preparación. Registrar antes y después el estado del pedido, el claim, borrador POS, reserva y eventos financieros. No reutilizar EC-00000220, EC-00000221 ni EC-00000223 ni pedidos productivos.

### Nexo · Free Local

1. Con Caja cerrada en la estación actual y permisos de Caja, abrir el detalle del pedido aceptado. Debe aparecer el aviso discreto junto al botón; la bandeja, aceptación y fulfillment siguen disponibles.
2. Pulsar “Preparar en Punto de Venta”. Debe aparecer el modal con título, texto y acciones acordados. Elegir “Ahora no” y repetir con Escape; el diálogo se cierra, devuelve el foco al botón y el pedido permanece igual.
3. Antes de abrir, confirmar cero claims, borradores, reservas nuevas e intentos financieros derivados del clic. Elegir “Abrir Caja”, completar el flujo local existente y confirmar la apertura. Debe volver al mismo folio y preparar una sola vez, sin cobrar.
4. Repetir con Caja ya abierta en esta estación: debe preparar sin modal y sin cobro. Probar con Caja abierta solo en otra terminal: no debe continuar como si la Caja actual estuviera disponible.
5. Probar permiso ausente/lectura de Caja fallida: debe mostrar el motivo de verificación o permiso, no el modal de apertura. Con Caja cerrada, agregar artículos al carrito de mostrador y confirmar que la solicitud de apertura siga ocurriendo al confirmar el pago.

### Muse · Pro Cloud

1. Repetir con Caja Cloud abierta para el mismo negocio, operador y estación cloud canónica; la preparación debe ser una sola vez, sin modal ni cobro.
2. Con Caja cerrada, comprobar aviso, modal, cancelación/Escape y ausencia de efectos antes de abrir. Completar el conteo físico en el flujo de apertura Cloud; validar el mismo folio y ausencia de cobro automático.
3. Probar sesión de otra estación u operador, permiso ausente y lectura Cloud no disponible. Ninguno debe pasar el pedido ni ofrecer abrir por error una Caja nueva. Cambiar el pedido o el contexto mientras espera y confirmar que no se prepara otro folio.
4. Conservar como controles separados la recuperación de un intento financiero protegido y el bloqueo por cupo. El mensaje `Termina la orden activa antes de preparar un pedido ecommerce.` debe seguir visible si hay Caja abierta y el cupo está ocupado; esta tarea no corrige ese bloqueo.

## Límites de la evidencia

La ejecución real en las cuentas/instancias Nexo Free Local y Muse Pro Cloud queda para QA: el entorno de trabajo no contiene esos perfiles, sus estaciones ni permisos. Los recorridos con mocks no demuestran integración con sesiones reales, RPC Cloud, IndexedDB de esas tiendas ni ausencia de efectos en backend. La protección de recuperación y cupo conserva sus comprobaciones existentes; esta entrega no declara resuelto el bloqueo por cupo.

No se completó la comprobación visual escritorio/móvil: el runtime CUA no pudo inicializarse (`the gaas-browser node_repl sandbox cannot be disabled`) y Chromium headless agotó el tiempo incluso con una página `data:` mínima. Por eso no se adjuntan capturas ni se afirma una revisión visual.
