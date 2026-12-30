# FAR-COST-AUTHORITY-01 — cierre de bloqueos / BLOCKED

BASE: b27d51deae6af271f3f9b7b3c1df03780c5aaa56.
HEAD de entrada: d06e113712a69ae90507b25f33d92633d99ce91b.
Commit intermedio validado: 6978e519de04b02ddb7c734123412ae12a702b8b.
HEAD de entrega: commit que contiene este informe; SHA exacto en la descripción del PR #654 (un archivo no puede contener el SHA del commit que lo contiene sin autorreferencia).
Migración: 20261208234500_far_cost_authority_01.sql. No aplicada. Supabase exclusivamente en lectura. Sin ventas reales, backfills ni modificaciones de las nueve partidas históricas.

## Contrato y cambios
- El costo operativo no es prueba financiera. La intención farCostRequestV1 no concede autoridad. Cero confirmado exige recepción autorizada con comprobante, proveedor, razón e importe cero; cero legacy es desconocido. No se crean columnas ni tablas.
- El resolvedor de las tres modalidades de lote consulta far_cost_lot_evidence_v1. El registrador vuelve a verificar el lote y el componente se construye desde el movimiento persistido. La finalización utiliza el mismo cálculo del reporte, cobertura física y metadata farCostLineAuthorityV1. No cambia FEFO, cantidades, precios ni valoración operativa. La finalización de apartados usa el movimiento efectivo.
- Las guardas de catálogo eliminan marcas suministradas por clientes e invalidan evidencia legacy ante cambio de costo, aumento de stock o cambio de identidad. La guarda de inserción de partidas elimina marcas de autoridad cliente. Se conserva la evidencia de costo positivo legacy no invalidada; no constituye certificación retrospectiva. Un historial heterogéneo sigue desconocido incluso después de agotamiento. La evidencia nueva se reconstruye del ledger; no se copia de la metadata de catálogo.
- El frontend conserva la incertidumbre en recepción, edición, venta, devolución, proyección Cloud y reporte. El mapper no exporta marcas de autoridad al catálogo. Una respuesta antigua que omite evidencia no puede certificar un borrador Local. La partida Cloud usa cantidades y costos de movimientos; la Local mantiene su redondeo histórico por asignación. No se cambia la política de otros rubros intencionalmente.
- Las guardas nuevas usan SECURITY DEFINER y search_path vacío; se mantienen firmas y privilegios de funciones reemplazadas. La actualización farmacéutica de partidas se acota a las de la transacción actual. No se instala ninguna función en producción en esta intervención.

## Evidencia ejecutada
- El HEAD de entrada tenía seis workflows exitosos. En el commit intermedio, FREE Local Product Authority Validation (run 48212034200), Financial Checkout Recovery Acceptance (48212034259), PWA (48212034152) y Dexie Recovery (48212034092) terminaron correctamente. PR127 y Shared Terminal estaban ejecutándose al corte.
- El paso SQL aislado en PostgreSQL 17 del workflow 48212034200 pasó: reutiliza fixture FAR-001 de recepción, resolvedor, aplicador de inventario y finalizador reales, prueba costo positivo, cero confirmado, desconocido, cero legacy, cantidad insuficiente para reporte, reintento directo del registrador, retorno de movimiento, descarte de marcador de partida cliente y coherencia de componente/partida. No equivale a recorrer todos los RPC públicos.
- La suite fue incorporada al workflow existente FREE Local Product Authority Validation; no se crea otro workflow. Las pruebas JS ampliadas de proyección Cloud/Local y persistencia conservadora pertenecen al HEAD de entrega: no declarar que pasaron hasta observar sus checks.
- No hay ejecución local de PostgreSQL ni de npm fuera de CI. Los resultados del commit intermedio no certifican el definitivo.

## Rendimiento y deriva
Consulta agregada de solo lectura: 163 lotes farmacéuticos no eliminados (151 con stock positivo); 155 movimientos en 60 lotes, percentil 95 de 6 y máximo 13 movimientos por lote. EXPLAIN sin ANALYZE de la agregación por licencia, lote y producto utilizó idx_pos_inventory_movements_license_batch_created (costo estimado de index scan 0.27..2.49, una fila estimada; no milisegundos). Existe índice por licencia/venta e índice único parcial de idempotencia. No se proponen índices nuevos con este volumen. La proyección de snapshot consulta el ledger por lote; falta benchmark representativo de crecimiento y snapshot completo.
scripts/supabase/far_cost_authority_preflight.sql compara firmas, huellas de definiciones, dueño, ACL y configuración search_path de las funciones auditadas. Ejecutado en lectura contra Supabase: cero discrepancias. Repetir inmediatamente antes de una instalación autorizada; guardar las definiciones/privilegios exactos de origen y revisar dependencias y RLS.

## Bloqueos residuales
- Verificar el HEAD de entrega en GitHub Actions, especialmente fixture SQL tras las últimas guardas y pruebas JS. Una suite verde no prueba por sí sola los siguientes puntos.
- Falta prueba integral del RPC público de checkout, cancelación y reintento; el fixture de retorno actúa sobre movimientos. Falta demostrar SQL multilot completo, proyección bidireccional entre dispositivos y prueba específica de Store. Las pruebas existentes de otros rubros son evidencia de regresión parcial.
- La reserva de apartado mantiene el valor operativo no anulable; al consumirse se verifica el ledger. Falta comprobar extremo a extremo su proyección y la respuesta de todos los RPC tras la finalización. Los allowlists de recibos financieros limitados no se amplían (no exponer costos a actores sin permiso).
- No certificada la totalidad de rutas alternativas (importación/ajustes/Store), ni la semántica de clientes antiguos que pueden leer el valor operativo. No certificar compatibilidad sin prueba de estos caminos.
- Falta medir rendimiento a escala y snapshot masivo. Por estos motivos sigue BLOCKED, no solo PENDING CI.

## Instalación y recuperación (no autorizadas)
1. Cerrar bloqueos, revisar checks del SHA definitivo y preflight; si hay deriva, detener. Guardar definiciones exactas previas, ACL y configuración.
2. Solicitar autorización de instalación. Preparar reversión revisada de definiciones y guardas sin borrar evidencia ni datos. Ejecutar migración transaccional antes de publicar el frontend nuevo; verificar firmas, propietarios, permisos y contrato sin escrituras de prueba reales.
3. Liberar frontend solo después de confirmar backend y compatibilidad de versiones antiguas; no permitir interpretar costo desconocido como cero confirmado. No hacer backfill.
4. Si falla antes de COMMIT, rollback y no desplegar. Si falla después, detener introducción del protocolo nuevo y preferir corrección hacia adelante. Una reversión de definiciones requiere revisión y autorización explícitas; mantener movimientos, metadata y partidas intactos. Reportes anteriores pueden mostrar ceros nuevos como incompletos, nunca sustituirlos por catálogo.

Estado: BLOCKED. PR #654 permanece sin fusionar. No es autorización de despliegue.


## Cierre final — revisión focalizada de las tres brechas

BASE: b27d51deae6af271f3f9b7b3c1df03780c5aaa56.
HEAD de entrada: 3ea03411fabf88984d6d49370d70975431b3d7cd (seis workflows y Vercel aprobados). El HEAD de entrega consta en el cuerpo del PR #654; el propio commit no puede contener su SHA.

### A. Autoridad de escritura
Consulta del catálogo de funciones y privilegios de tablas: anon y authenticated no tienen INSERT/UPDATE/DELETE ni UPDATE a nivel de columna en pos_sale_items, pos_inventory_movements y pos_product_batches. service_role conserva sus permisos privilegiados. Los UPDATE de partidas identificados son aplicación de movimientos, componentes, consumo de apartado, actualización de estado de crédito, cancelación y finalización; construyen claves en servidor, no asignan directamente metadata cliente. No se añade guarda general de UPDATE sin una vía demostrada. La guarda INSERT anterior solo limpiaba claves reservadas en farmacia: un payload no farmacéutico podía persistir farCostLineAuthorityV1 y el mapper compartido lo interpretaba como evidencia. Se descartan las claves reservadas en INSERT de partida y escrituras de lote sin depender del rubro, sin cambiar metadata ajena al protocolo. No se amplían privilegios.

### B. Finalización y recuperación
Mostrador, crédito y entrega de apartados omiten created_at en INSERT de partida; su valor predeterminado instalado es now(), igual a transaction_timestamp(). El timestamp de venta remitido por el cliente pertenece a la cabecera. Se conserva la restricción contra cambios retrospectivos.
Defecto comprobado en las hojas legacy R2B: serializan items y movimientos y llaman complete_pos_idempotency antes del finalizador del wrapper exterior; pos_execute_financial_operation_v1 guarda esa misma respuesta. Se anticipa el finalizador farmacéutico al final de apply_sale_inventory_effects y se reconstruyen movimientos de respuesta desde sus filas persistidas. Los llamadores de crédito/mostrador construyen sus recibos después de ese punto. Los envoltorios conservan comportamiento de otros rubros. El consumo de apartado ya llama al finalizador; su allowlist no contiene unit_cost ni metadata y debe seguir así. Cancelación utiliza el costo y la identidad del movimiento original, y su UPDATE de partida no sobrescribe evidencia.
Se amplía pharmacy_stage3_deferred_pg_regression.py con --far-cost-authority-only usando PR338 y pharmacy-stage3-current-financial. Casos: recepción autorizada, cuatro estados, timestamp cliente distinto, checkout público, recibo completo, componente, reintento, cancelación/reintento, múltiples lotes, apartado y redacción, comparación de partida histórica sintética antes/después. Se conserva el fixture focalizado previo. Se usa el workflow FREE existente.

### C. Multidispositivo y Store
Defecto comprobado: applyCloudSalesPayload de una venta Cloud comprometida solamente refrescaba pagos y saldo, sin recuperar autoridad cuando el recibo inicial la omitía. Se admite únicamente evidencia de línea enviada por el servidor en un pull autorizado y coincidente en identidad/producto/cantidad; no se sustituyen precio, cantidad, pago ni datos comerciales. No se genera evidencia desde una respuesta limitada. Se agregan casos Dexie de Store, recibo limitado, pull autorizado y reconstrucción sin borrador para 40, cero y null. Store reutiliza salesCloudCashierService/operación sale.cashier_inventory al convertir pedidos; los casos ecommerce existentes se incorporan al paso focalizado. No se cambia el contrato de visibilidad F02. El fixture run-pharmacy-ecommerce-f02-postgres.mjs cubre catálogo público, no el finalizador financiero; no se vuelve a ejecutar indiscriminadamente.

### Rendimiento representativo
EXPLAIN (ANALYZE, BUFFERS) de solo lectura de agregación correlacionada por licencia/producto/lote sobre los 163 lotes no eliminados: 54.182 ms de ejecución y 45.517 ms de planificación en esa ejecución; 163 index scans en idx_pos_inventory_movements_license_batch_created, tiempo medio de ejecución del nodo 0.213 ms. Es una aproximación del trabajo de ledger, no medición del RPC snapshot completo ni de la función aún no instalada. No es necesario índice adicional ni prueba masiva para este volumen.

### Corte de evidencia y decisión
Los nuevos casos y modificaciones requieren CI del HEAD de entrega; no se declara aprobación del nuevo código por resultados del HEAD anterior. No se ha ejecutado el nuevo fixture localmente ni la migración en producción. Los clientes antiguos que desconocen las marcas nuevas no pueden certificar por sí mismos el estado de adquisición; el servidor usa movimientos, pero no puede garantizar un cálculo Local de binarios anteriores que interpreten el costo operativo como financiero. Se conserva la advertencia de compatibilidad en el orden de despliegue. No se amplían permisos para forzar visualización de costos. El dictamen continúa BLOCKED mientras no haya evidencia de las pruebas nuevas y compatibilidad efectiva. Ninguna venta real, backfill ni modificación de partidas históricas. Mantener el procedimiento de instalación/recuperación anterior.
