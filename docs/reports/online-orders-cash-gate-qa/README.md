# QA: Caja obligatoria para preparar pedidos en línea

## Base, alcance y estado

- Repositorio: `fdxruli/Lanzo-POS`; PR existente #725, rama `codex/online-orders-require-open-register` (en borrador).
- HEAD auditado antes del parche: `3fae4f1d397f291724853742084d3455d0539f9f`.
- BASE auditada: `e0dc8222932928af503f3fd7e1de6d3b88554013` (`origin/main`).
- Fixtures automatizados con folios sintéticos. No se usaron pedidos productivos ni se tocaron `EC-00000220`, `EC-00000221` o `EC-00000223`.
- Sin cambios SQL/Supabase, licencias, datos productivos ni configuración de despliegue. No se ejecutaron migraciones ni despliegues.

## Regresiones y evidencia roja → verde

En un worktree aislado del HEAD auditado se ejecutaron las nuevas regresiones de servicio y pantalla: **16 casos/assertions fallaron**, incluido cada uno de los tres hallazgos. En el candidato, el conjunto focalizado pasó:

```sh
npm test -- --run \
  src/services/ecommerce/__tests__/ecommercePosCashGate.test.js \
  src/services/ecommerce/__tests__/ecommercePosDraftService.test.js \
  src/services/ecommerce/__tests__/ecommerceOrderService.test.js \
  src/services/ecommerce/__tests__/ecommercePosConversionService.test.js \
  src/pages/__tests__/EcommerceOrdersPage.test.jsx \
  src/hooks/pos/__tests__/useCheckoutFlow.ecommerce.test.jsx \
  src/hooks/pos/__tests__/usePosCheckout.ecommerce.test.jsx \
  src/hooks/pos/__tests__/useEcommercePosCheckoutGate.test.js
```

Resultado candidato: **8 archivos, 260 pruebas aprobadas**.

1. **Caja antes del cupo:** el HEAD auditado informaba el cupo ocupado antes de pedir Caja. Ahora, en Free Local y Pro Cloud, Caja cerrada devuelve primero el estado de Caja sin claim, preparación Cloud, borrador, confirmación ni liberación. Después de abrir, se relee el cupo; si sigue ocupado, devuelve `Termina la orden activa antes de preparar un pedido ecommerce.` y no prepara.
2. **Folio/contexto después de esperas:** el HEAD auditado permitía que el servicio siguiera con el folio previo tras una respuesta demorada de Caja. La pantalla valida selección, contexto y operación pendiente tras la comprobación posterior a abrir; además pasa esa guarda al servicio, que la comprueba antes del primer despacho mutador. Las pruebas cubren cambio durante la lectura demorada de Caja (Free/Pro) y cambio mientras se verifica Caja después de abrir. Si un claim u operación ya fue despachado, se conserva su recuperación y no se libera automáticamente.
3. **Mismo intento frente a sucesor Cloud:** la recuperación omite Caja solo con generación/token/contexto exactos y una lectura de autoridad coincidente. Un intento terminal no llama a la RPC de preparación sin Caja; estado desconocido, prueba ausente y reserva no atribuible bloquean. El test positivo de creación de sucesor usa un mock que entrega `successorEligible: true`; el contrato SQL vigente no expone esa propiedad, por lo que esa ruta queda bloqueada con el backend actual (detalle abajo).

Las pruebas de servicios y página usan mocks para Caja, órdenes, permisos, repositorios, RPC y escrituras; no son E2E. Las aserciones comprueban escrituras/claims/preparación y no solo textos o navegación.

## Revisión visual y teclado

Las imágenes usan el `OrderDetail` y `EcommerceCashPreparationDialog` reales, montados en una página de fixture sintética `QA-ONLINE-725`; no representan una sesión conectada a Nexo o Muse.

- Escritorio, 1440×1000: [captura](./evidence-desktop.png).
- Móvil, 390×844: [captura](./evidence-mobile.png).
- El modal muestra los textos y acciones acordados, y el aviso permanece junto al botón.
- Las pruebas DOM cubren foco inicial, Escape/cancelación y retorno del foco al botón. No se hizo revisión con lector de pantalla.
- La integración real con repositorios de Caja y pedidos no pudo probarse: este entorno no contiene perfiles/estaciones Nexo o Muse. El intento de inicializar CUA falló, por lo que la revisión visual se hizo con Chromium headless sobre el fixture local.

## Build y lint

- `npm run build`: pasó, incluyendo PWA y `postbuild`.
- PWA: 44 recursos en precaché (3805.42 KiB), 26 recursos de arranque y 0 recursos core de rutas Local; auditoría del bot: 5 recursos y 27 dependencias estáticas. El plugin reportó patrones opcionales sin coincidencias. No se amplió el presupuesto ni se retiraron recursos offline.
- ESLint directo sobre los seis archivos JS/JSX modificados: pasó.
- `npm run lint -- --no-fix` global: falló en código preexistente fuera de este alcance, con 166 errores y 159 warnings.

## Límite técnico Cloud

La definición vigente de `ecommerce_get_pos_cloud_authority_v1` está en `supabase/migrations/20261209220000_pos_ecom_financial_review_fencing_v1.sql` (aprox. líneas 1535–1583). Es de solo lectura y exige orden, generación y claim token ya conocidos; entrega identidad/estado y `preparationEligible`, pero no una decisión fiable de elegibilidad del sucesor. La RPC `ecommerce_prepare_pos_cloud_authority_v1` puede crear una generación sucesora al ver una generación terminal y sus condiciones de elegibilidad están dentro del servidor. No se llama esa RPC para averiguar el estado.

El cambio mínimo pendiente del contrato es una lectura autorizada, no mutadora, que acredite para el actor/estación la generación terminal y exponga una decisión de sucesor derivada de las mismas condiciones protegidas del servidor; la RPC mutadora posterior debe aceptar/fijar la generación y modo comprobados para evitar una carrera. No se añadió migración en este PR. Con el contrato actual, la ruta terminal se detiene con un mensaje explícito y no crea el sucesor; la recuperación acreditada del mismo intento se conserva.

## Guion breve para QA aislado en Nexo y Muse

Usar una tienda de prueba, folio recién aceptado sintético y estación/operador dedicados. Registrar antes/después pedido, claim, borrador, reserva y eventos financieros.

### Nexo · Free Local

1. Con Caja cerrada en la terminal actual, abrir el detalle y verificar el aviso. Pulsar preparar: debe abrirse el modal; “Ahora no” y Escape deben dejar el folio intacto y devolver foco.
2. Verificar cero claim, borrador, reserva nueva e intento financiero al cancelar. Abrir Caja con el flujo existente; debe regresar al mismo folio. Si el cupo está ocupado, debe aparecer su mensaje, sin preparación; esta prueba conserva una Caja ya abierta.
3. Con Caja abierta en esta terminal, preparar una vez y confirmar que no se cobra. Repetir con Caja abierta solo en otra terminal, permiso ausente y lectura fallida. Probar cambio de folio/contexto mientras se verifica Caja.
4. Con Caja cerrada, agregar artículos al carrito de mostrador y confirmar que la apertura siga solicitándose al confirmar pago.

### Muse · Pro Cloud

1. Repetir con Caja Cloud abierta para negocio, operador y estación actuales; preparar una vez y confirmar cero cobro automático.
2. Con Caja cerrada, verificar modal y ausencia de efectos al cancelar. Abrir Caja con el flujo Cloud y confirmar revalidación de cupo y folio. Probar otra terminal, otra identidad, permiso ausente, lectura fallida y cambio de selección/contexto.
3. Probar la recuperación de un intento protegido con la misma identidad y, por separado, intento terminal/sucesor. Con el contrato actual, el sucesor terminal debe quedar detenido antes de la RPC que lo crea; no usar la ruta mock como validación de integración.
4. Mantener como control separado recuperación protegida, FIN01 y cupo. El mensaje `Termina la orden activa antes de preparar un pedido ecommerce.` debe distinguirse de Caja. Esta entrega no corrige el bloqueo histórico por cupo.

## Pendiente de validación

No se ejecutó E2E con los repositorios reales ni con sesiones de Nexo Free Local/Muse Pro Cloud. La creación de sucesor Cloud con autoridad positiva está probada solo con mock y no puede validarse contra el contrato actual. El bloqueo histórico por cupo permanece fuera del alcance.
