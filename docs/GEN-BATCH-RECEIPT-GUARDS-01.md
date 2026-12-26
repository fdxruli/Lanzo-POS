# Recepción de lotes físicos

El gestor de farmacia con clasificación `other`, lotes y control estricto registra la identidad en cero. **Agregar existencia** permite elegir el ID original o dar de alta un lote en la propia recepción. Esa operación utiliza el movimiento ordinario de inventario con su clave de idempotencia. No solicita fracción ni receta. Un lote que vence hoy sigue vigente hasta el cierre del día del negocio.

La identidad física se compara por licencia, producto y código de fabricante sin diferencias de mayúsculas ni espacios redundantes. Otra caducidad para el mismo código es un conflicto. Los lotes archivados conservan el código. Las variantes comerciales mantienen su selección por variante. El bloqueo de la fila del producto serializa recepción y edición. No hay índice global, fusión ni corrección de duplicados históricos. El control cubre las RPC de entrada y edición, no escrituras administrativas directas en tablas.

El costo del padre sólo se proyecta con evidencia FAR suficiente. Un cero confirmado requiere justificación, proveedor y referencia. Un costo desconocido conserva el costo padre y no acredita una adquisición gratuita.

## Aumentos heredados en cola

En `product_batch:upsert` de farmacia `other` con lotes, seguimiento y modo estricto, Cloud compara el saldo solicitado con el saldo bloqueado del lote (cero si es nuevo). Si aumenta, conserva el lote enviado, la versión esperada, la clave, el dispositivo y el operador en `pos_sync_conflicts`. El motivo es `PHARMACY_BATCH_STOCK_INCREASE_REQUIRES_DOCUMENTED_RECEIPT`. La misma transacción completa la clave con una respuesta negativa `VERSION_CONFLICT`, reconocida por la PWA anterior incluso si la versión enviada ya era obsoleta. Repetir la clave devuelve el mismo rechazo.

El dispositivo conserva el payload completo y sus referencias locales en `sync_outbox` con estado `conflict`. El conflicto se consulta en `sync_conflicts`. La información de caja que nunca viajó en la RPC permanece en el dispositivo. Para conciliar, cruzar licencia, clave, producto, lote, responsable, comprobante, movimientos de inventario y caja original. Si ya hay una recepción, vincular su evidencia al resolver el conflicto. Si falta, verificar el conteo físico y autorizar una sola recepción documentada sin repetir el pago. Con evidencia insuficiente mantener pendiente. No reenviar la edición, vaciar colas, borrar datos locales ni compensar automáticamente.

## Activación

1. Fusionar #747 tras revisión. Esperar a que Vercel marque READY en producción para `lanzo-pos` en el SHA completo actual de `main`. El workflow comprueba el despliegue de ese SHA en GitHub.
2. En **Canonical Supabase Production Migrations** sobre `main`, dejar `release_package=canonical` y elegir `isolated_release=gen_batch_receipt_747`. Fijar `expected_git_sha` al SHA verificado y `expected_versions=20261227120000`. Ejecutar `mode=DRY_RUN` con confirmación e ID vacíos. Exigir éxito y conservar el ID de la ejecución.
3. En otra ejecución con el mismo SHA y paquete seleccionar `mode=APPLY`, `dry_run_run_id` del paso anterior y `apply_confirmation=APPLY 20261227120000`. El paquete verifica la prueba, vuelve a comprobar el plan y permite una sola migración. No ejecuta ni repara el historial. No requiere que todos los dispositivos estén conectados.
4. Exigir la verificación automática del registro y SQL instalado, firmas, permisos, historial anterior y huella de los lotes protegidos. Si cambia el SHA o la evidencia, detenerse. Si el envío queda incierto, verificar en lectura antes de cualquier nueva acción. Conciliar las operaciones heredadas conforme lleguen.
5. Muse debe comprobar en Cloud y Free Local, con propietario y operador autorizado, identidad en cero, recepción 3 + 2 al mismo ID, doble pulsación, conflicto de caducidad, archivado, ayer y hoy en la zona del negocio. Con A a 90 y B de dos unidades a 70 verificar stock 7 y costo 84.2857, sin cambio de precio. Contrastar evidencia incompleta, medicamento VI y variantes Apparel. Usar datos sintéticos nuevos sin movimientos de caja ni ventas.
