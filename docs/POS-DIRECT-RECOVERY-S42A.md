# POS-DIRECT-RECOVERY-02 · S4.2-A

Contrato de servidor para S4.2-B/C. La migración incremental 20270101023000 deja vacías la acreditación y la procedencia. El POS operativo sigue intacto. Instalar, acreditar, inscribir y habilitar son decisiones separadas. En S4.1 la primera habilitación produce también la inscripción permanente.

## Perímetro

Una sola firma de PostgREST, `public.pos_direct_v1(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_version integer, p_action text, p_body jsonb)`. Todos los argumentos son obligatorios. Usar POST con TLS, una transacción READ COMMITTED por acción. Las cuatro credenciales provienen de buildPosSyncAuthContext al enviar. Nunca persistirlas en el intento, logs, telemetría, URLs ni caché de la PWA.

El rol de transporte anon o authenticated solo puede invocar la firma. El propietario postgres usa search_path vacío y nombres cualificados. El actor administrativo o empleado debe tener sesión válida en el dispositivo y permiso POS. Las credenciales reales y la resolución del servidor determinan licencia, dispositivo, actor y sesión. Los controles de S4.1 vuelven a verificar el contexto, la estación, el turno, el plan, el alcance y la generación FIN01 en las operaciones correspondientes. El cliente no elige ninguna excepción de dominio.

La fachada toma los bloqueos compartidos de protocolo y corte por licencia, cohorte y contexto. La fila de acreditación y el perfil permanecen bloqueados durante el comando. El catálogo se bloquea por SKU ordenado. Las esperas, carreras o errores pueden abortar el comando. Tras un fallo se consulta el resultado. Nunca redespachar como remedio a un bloqueo.

### Acreditación fuera de la aplicación

Antes de cualquier piloto un operador autorizado debe demostrar un negocio económico único por licencia, conciliar titular, perfil, dispositivos, estaciones e historial de reutilización, y conservar evidencia externa referenciada por un UUID de revisión nuevo. La unicidad del perfil por sí sola no acredita el negocio. La revisión requiere vigencia explícita y lista positiva de productos ordinarios. La tabla privada s42_business vincula licencia y perfil, huella SHA-256 del JSONB ordenado como array de id, license_id, business_name, business_type y user_id, review_id, fecha de revisión, vencimiento y suspensión. El campo approved_products asocia cada ID aprobado con el resultado de private.s42_sku_digest para la fila acreditada. La huella excluye contadores y metadata operativa de inventario. Todo cambio comercial exige revisión. No reutilizar UUID de revisión.

No hay RPC para crear acreditaciones ni administrar cohortes. La suspensión de emisión conserva la referencia de perfil y permite read y close. Una discrepancia de identidad del negocio bloquea el acceso y exige revisión administrativa. Una renovación de la acreditación con otro review_id invalida el execute anterior. La tabla privada s42_origin enlaza la preparación nativa con el perfil y revisión en la misma transacción. No se importan ventas ni intentos anteriores. No asociar históricos de Muse.

## Descubrimiento

Enviar p_version 1 y p_action capability con {}. Respuestas válidas para el cliente V1:

| mode | Conducta |
|---|---|
| NOT_ENROLLED | Existe fila de cohorte sin inscripción. Conservar la selección de autoridad existente. |
| ENABLED | Admite investigar emisión directa en efectivo con inventario. Revalidar cada operación. |
| RECOVERY_ONLY | Conservar read, pending y close autorizados. Sin preparación, sucesor ni ejecución. |
| UPDATE_REQUIRED | Versión incompatible. Exigir cliente compatible. |
| UNAVAILABLE | Falta autoridad, evidencia o contexto. Conservar protección. |

Un error de transporte, JSON desconocido, esquema ausente o respuesta incompleta equivale a autoridad indisponible. Solo una capacidad explícita NOT_ENROLLED admite continuar el circuito anterior. La capacidad no es un permiso durable. No guardar como autorización offline. Una licencia inscrita no retorna a FIN01 directo ni a Shadow por suspensión. Las excepciones de ecommerce, restaurante, split y apartados conservan sus propios testigos.

## Cuerpos de V1

Objetos cerrados, máximo 65.536 bytes de representación JSONB. Cada intento tiene una identidad I con las nueve claves obligatorias order_id, nonce, root, attempt, generation, predecessor, k, h y alias. predecessor vale JSON null en generación 1. El alias es la referencia comercial s41: seguida del UUID del intento. Conservar los valores devueltos literalmente sin recalcular K/H.

| p_action | p_body | Semántica |
|---|---|---|
| prepare | {order_id, nonce, request} | UUID de pedido nuevo y nonce durable. El servidor fija sale.cashier_inventory. |
| read | {nonce} o {identity: I} | Lectura propia por selector exacto. No combinar referencias. |
| execute | {identity: I, confirm: "execute"} | Solo desde la confirmación activa, misma sesión, dispositivo, actor, estación y turno. |
| close | {identity: I, confirm: "close"} | Decidir bajo exclusión o recuperar el resultado ya comprometido. |
| prepare_successor | {previous: I, order_id, nonce, request, confirm: "prepare_successor"} | Veto comprometido, mismo pedido y composición, nuevo nonce, turno propio vigente. No ejecuta. |
| pending | {} o {after: UUID} | Hasta 20 PREPARED propios por UUID ascendente. Devuelve pending con identidades y after nulo al terminar. |

Ejemplo de request con un artículo revisado:

```json
{
  "cash_session_id": "turno-acreditado",
  "sale": {
    "subtotal": 100, "total": 100, "amount_paid": 100, "balance_due": 0,
    "change_amount": 0, "payment_method": "cash", "currency": "MXN",
    "metadata": { "cloudInventoryEffects": true }
  },
  "items": [{
    "product_id": "producto-aprobado", "product_name": "Producto",
    "quantity": 1, "unit_price": 100, "line_subtotal": 100, "line_total": 100
  }],
  "payments": [{ "method": "cash", "amount": 100, "received_amount": 100, "change_amount": 0 }]
}
```

Exigir números JSON exactos, precios y efectivo con hasta dos decimales, cantidades enteras de 1 a 9999 y entre 1 y 100 SKU distintos. El servidor contrasta nombres y precios con catálogo activo, inventariable, unitario y aprobado. Solo se admite una línea de efectivo MXN con cambio exacto. No están admitidos clientes identificados, referencias libres, tarjeta, adquirente, transferencia, crédito, pagos mixtos, recompensas, monedero, descuentos, impuestos separados, recetas, lotes, variantes ni referencias de otros dominios. Rechazar el carrito incompatible antes de construir la solicitud. No eliminar información para hacerlo parecer admisible. La certificación operacional del listado debe excluir productos regulados y negocios con modalidades obligatorias incompatibles.

## Recuperación y autorización

Persistir antes de prepare en una transacción local el vínculo del tenant, actor, dispositivo, pedido local, intento S3, order_id UUID, nonce y cuerpo exacto. Guardar después la identidad canónica íntegra, turno, importes, estado y recibo cuando exista. Un replay del mismo pedido con la misma preparación puede devolver el nonce original incluso si llega otro. No reemplazar una identidad durable contradictoria. Una pérdida de acuse se resuelve por read y, para preparación extraviada, por la misma solicitud idéntica. Nunca crear otra raíz para despejar la duda.

La respuesta de comando incluye identity, shift, total, received, outcome, prepared y solo en el positivo receipt. EXECUTED conserva el payload FIN01 original incluso tras cancelación. Proyectar sin generar cobro, folio ni movimientos nuevos. DEFINITIVELY_NOT_EXECUTED veta al intento permanentemente. No equivale a devolución de dinero físico. UNRESOLVED con prepared verdadero protege la preparación. UNRESOLVED sin identidad, denegaciones, conflictos y errores agrupados en UNAVAILABLE no demuestran ausencia. La consulta pending no liquida ni concede despacho. Es una vista viva, reiniciar el cursor tras cambios. No reconstruye terminales perdidos ni busca ventas terminales sin identidad.

Cada acción sensible exige la identidad exacta o el predecesor exacto y la confirmación propia de la acción. La K/H remite al request inmutable. Se comprueba la sesión vigente y S4.1 arbitra carreras, replays y vetos. No se emite un token adicional. El marcador confirm autoriza la finalidad declarada por el consumidor autenticado y no acredita presencia humana. S4.2-B debe reservar un solo despacho durable. S4.2-C deberá separar verificación, cierre, conciliación del efectivo, preparación y confirmación de nuevo cobro. Los clientes con credenciales válidas pueden solicitar comandos directamente. La idempotencia del servidor protege un intento, no reconoce dos compras físicas sin identidad común.

## Publicación y verificación

1. Revisar el diff, el SHA de main, los pines de s42a-overlay.mjs y el estado READY de producción. Usar exclusivamente el workflow canónico con release_package canonical, isolated_release pos_direct_gateway_s42a y expected_versions 20270101023000.
2. En una intervención posterior autorizada, DRY_RUN requiere 417 versiones exactas, la huella histórica, las tres migraciones recientes identificadas por SQL, la autoridad oscura S4.1, los 50 triggers y ACL de escritores. El probe s42a se compone con el probe fijado de S4.1. Solo excluye la nueva versión del cálculo histórico. Exige ausencia previa de la fachada. Solo puede quedar pendiente el archivo fijado.
3. APPLY independiente requiere el mismo SHA, DRY_RUN_RUN_ID exitoso, marcador POS_DIRECT_GATEWAY_S42A_PROOF único y confirmación exacta APPLY 20270101023000. Comprueba de nuevo catálogo, main y despliegue. La migración se aplica en transacción con guarda de instalación oscura. No siembra ninguna fila.
4. El postflight exige 418 versiones, SQL exacto registrado, las dos tablas privadas vacías, RLS, funciones y cuerpos revisados, propietarios, permisos, identidad S4.1 y cohortes inactivas. Una repetición sobre versión ya registrada verifica dos veces el estado y termina sin push ni prueba nueva. No ejecutar el archivo SQL suelto. Si hay deriva, detener y revisar sin reparar el historial automáticamente.
5. La instalación no autoriza acreditar, inscribir, habilitar ni cobrar. Suspender emisión mantiene inscripción y vetos. No revertir mediante borrado de evidencia.

Para QA usar únicamente el clúster PostgreSQL 17 desechable del workflow Financial Checkout Recovery Acceptance. El runner s41-postgres.mjs con --isolated-fixture --s42a crea un clon para la fachada y ejercita las regresiones originales con la migración oscura instalada. El fixture tiene historial sintético y no puede sustituir el preflight productivo. Las pruebas del overlay simulan CLI, GitHub y despliegue. La pérdida de acuse se simula descartando resultados comprometidos. Red real, Dexie, Chromium, accesibilidad y actualización PWA quedan para las subetapas siguientes.
