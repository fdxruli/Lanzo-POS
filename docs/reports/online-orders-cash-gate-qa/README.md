# QA: Caja obligatoria para preparar pedidos en línea

## Estado del PR y alcance

- Repositorio: `fdxruli/Lanzo-POS`; PR #725 en la rama `codex/online-orders-require-open-register`.
- BASE integrada: `334bd48a1c85a4c1b60ce6a2f1ac31eb423e5ba9` (main con #726 y #727).
- HEAD validado por las corridas indicadas abajo: `70dcd5492ded4b993cded34405294b2e10cee186`.
- La migración aditiva `20261222035017_pos_ecom_cloud_preparation_recovery_v2.sql` ya forma parte de main y fue aplicada/verificada en la intervención autorizada de #726. Este PR no duplica ni modifica SQL.
- Fixtures automatizados con folios sintéticos. No se usaron pedidos productivos, ni se tocaron `EC-00000220`, `EC-00000221` o `EC-00000223`.
- No se modificaron licencias, enrollment, datos financieros ni configuración productiva. No se ejecutaron migraciones ni ventas en esta validación.

## Cambios funcionales comprobados

- En Free Local, la verificación de Caja reutiliza el repositorio local y exige el turno del actor y la estación actuales. No agrega dependencia de nube.
- En Pro Cloud, el contrato v2 autoriza lectura y preparación en servidor. La lectura distingue recuperación del mismo intento protegido de un intento nuevo o sucesor. La mutación valida Caja y generación esperada con bloqueo transaccional antes de delegar al contrato v1.
- La recuperación del mismo intento usa identidad del servidor. La referencia de dispositivo local y el UUID remoto se conservan por separado y se vinculan mediante el contexto validado por Supabase.
- La Caja se comprueba antes del cupo en preparaciones nuevas. Cancelar el modal o invalidar la selección antes del despacho no reclama ni modifica el pedido. Tras abrir Caja se revalidan folio y contexto; no hay cobro automático.
- La revisión FIN01, idempotencia, retoma administrativa autorizada y los contratos v1 se conservan. El contador comercial y el mensaje `Termina la orden activa antes de preparar un pedido ecommerce.` mantienen su comportamiento.
- El carrito ordinario de mostrador sigue aceptando productos con Caja cerrada; Caja se solicita al intentar confirmar el pago.

## Validaciones automatizadas

### Chromium y PostgreSQL 17.6 desechable

[Financial Checkout Recovery Acceptance](https://github.com/fdxruli/Lanzo-POS/actions/runs/51133625687) pasó en el HEAD indicado. Usa PostgreSQL 17.6 desechable, el SQL real del candidato y Chromium con datos sintéticos.

- **Pro Cloud:** con Caja cerrada, el modal aparece y cancelar/Escape producen cero mutaciones. Con Caja abierta, se valida el folio y se prepara una vez. El fingerprint local y el UUID remoto eran distintos y la correspondencia se resolvió con `validate_pos_sync_context`.
- **Carrera de credenciales:** al cambiar al folio alterno durante la espera anterior al despacho, Chromium observó cero RPC mutadoras para ambos folios; la Caja abierta permaneció abierta.
- **Respuesta perdida:** el servidor confirmó la preparación, se cortó la respuesta y se recargó el navegador. La lectura v2 recuperó la misma generación, intento, token y reserva, sin segunda mutación.
- **Aislamiento y sucesor:** la fixture SQL v2 denegó actor, dispositivo y negocio ajenos; recuperó el mismo intento con la Caja cerrada; bloqueó el sucesor con Caja cerrada; y, con Caja abierta, una carrera de dos mutaciones con la misma generación esperada produjo un solo sucesor. El estado indeterminado quedó bloqueado.
- **Efectos:** durante preparación y recuperación hubo cero ventas, pagos, ingresos de Caja, descuentos, movimientos de inventario, operaciones FIN01 o reservas duplicadas.
- **Free Local:** con Caja cerrada se mostró el modal antes del mensaje de cupo. Cancelar dejó cero escrituras; tras abrir Caja, el cupo siguió mostrando su mensaje sin claim, borrador ni reserva nueva.
- El paso de fallo de primera descarga del chunk de preparación verificó mensaje comprensible, liberación de carga, cero mutaciones y reintento seguro con el mismo folio.

`browser-offline-acceptance` también pasó en la corrida anterior: POS de mostrador, carrito existente y recuperación offline se verificaron con Chromium y datos sintéticos.

### Build y presupuesto PWA

[PWA Update Validation](https://github.com/fdxruli/Lanzo-POS/actions/runs/51133625629) pasó: build de POS y Tienda, pruebas del updater, auditoría de arquitectura y actualización PWA en navegador.

- Precaché: **38 recursos, 6.663.578 bytes**.
- Límite: 6.675.000 bytes; margen: **11.422 bytes**.
- Se conservaron los recursos offline requeridos y el chunk de preparación se carga bajo demanda.

### Comparación diferencial global

[PR #127 Global Comparison](https://github.com/fdxruli/Lanzo-POS/actions/runs/51133625714) ejecutó la suite en candidato y BASE. Ambos conservaron fallos globales; el resultado clasificado informa **48 firmas compartidas, 0 fallos exclusivos del candidato, 0 fallos base fluctuantes, 0 targets exclusivos estables y 0 identidades semánticas sin resolver**. Por tanto, existe evidencia comparativa de cero regresiones nuevas detectadas, no una suite global libre de fallos.

Las pruebas focalizadas de lógica se ejecutaron localmente: **8 archivos, 278 pruebas aprobadas**. La cobertura con mocks verifica decisiones, mutaciones y conteos de llamadas; no sustituye el recorrido Chromium/PostgreSQL descrito arriba.

## Evidencia visual y límites

- Escritorio, 1440×1000: [captura del fixture](./evidence-desktop.png).
- Móvil, 390×844: [captura del fixture](./evidence-mobile.png).
- Las capturas y las comprobaciones DOM/teclado usan el modal real en un fixture sintético; no son sesiones de Farmacia Nexo o Farmacia Muse. No se realizó revisión con lector de pantalla.
- No se ejecutó QA manual con los repositorios ni estaciones productivas de Nexo/Muse. Esa comprobación queda para el guion de liberación.
- No se declara eliminado el problema de pedidos zombie ni corregido el bloqueo histórico por cupo.

## Guion de QA posterior

Usar un folio de prueba nuevo y una estación/operador autorizados en cada plan. No utilizar los folios históricos citados arriba ni intentar cobrar.

### Farmacia Nexo · Free Local

1. Con Caja cerrada en la terminal actual, abrir Pedidos en línea. Verificar el aviso cercano a Preparar. Pulsar el botón y confirmar título, mensaje, botones, Escape y retorno de foco.
2. Cancelar y comprobar que no cambió el pedido y que no aparecieron claim, borrador, reserva ni intento financiero.
3. Abrir Caja por el flujo existente y continuar desde el mismo folio. Verificar una preparación, cero cobros y que la Caja quede abierta. Probar lectura no verificable y Caja abierta solo en otra terminal.
4. Mantener el cupo como comprobación aparte: si está ocupado, debe conservarse el mensaje actual después de abrir Caja, sin preparar el pedido.
5. Con Caja cerrada, armar un carrito de mostrador y confirmar que solo se solicite abrir Caja al intentar pagar.

### Farmacia Muse · QA Pro Cloud

1. Verificar negocio, operador, dispositivo y estación de prueba. Con Caja cerrada, revisar modal y cero cambios al cancelar; luego abrir Caja y preparar el mismo folio una vez, sin cobro.
2. Verificar que Caja de otra estación no habilite la preparación. Probar recuperación de una preparación protegida del mismo intento, incluida una recarga, y confirmar misma identidad/reserva sin requerir nueva Caja.
3. En folios de prueba dedicados, probar sucesor legítimo con Caja cerrada (bloqueado) y abierta (solo uno); confirmar denegación para identidad ajena y estado indeterminado.
4. Mantener como controles separados FIN01 y cupo; no liberar intentos inciertos ni atribuir el mensaje de orden activa a Caja.
