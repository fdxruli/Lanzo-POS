# LOY-FIX-PROD — remediación de la aceptación productiva

**Dictamen parcial: BLOCKED.** La corrección de descuentos cuenta con una reproducción focalizada. Las garantías de liberación de FIN01 y la aceptación integrada permanecen pendientes.

## Baseline verificado

- Repositorio fdxruli/Lanzo-POS. BASE y HEAD inicial: `45c047c5952d7c0787b77884f890495c44a85839`, merge del PR #618. El commit funcional `5a96aa15db523ac057ca5a91ac3a22bcedacf76b` forma parte de su historial.
- Vercel POS y Store, producción READY, publican el SHA de BASE.
- El ledger consultado en Supabase tiene 376 versiones y termina en `20261202120000`.
- El texto de alcance estaba disponible. El PDF de Muse y el IndexedDB de la terminal original no estaban disponibles.

## Incidente activo — MUSE-FINAL-P0-001

Estado informado por Muse: BLOCKED / PENDING. No se pudo obtener la identidad ligada, respuesta PostgreSQL, recibo ni lease de esa operación. La ausencia visible de un folio no acredita rollback. La operación no se reenvió ni se modificó en producción.

El reconocimiento existente de `SERVER_ROLLBACK` requiere el código y detalle explícitos del rechazo de cliente Cloud, una sola expedición y ausencia de respuesta confirmada. La liberación posterior verifica la vinculación con el pedido y la autoridad de recuperación. El resultado sintético del descuento no proporciona evidencia para cambiar el estado de la operación de Muse.

## Hallazgos y verificación diferencial

| ID | Severidad | Evidencia y estado | Escenario diferencial para Muse tras la liberación |
| --- | --- | --- | --- |
| MUSE-FINAL-P0-001 | P0 | BLOCKED. Operación original sin recibo ni rechazo autoritativo verificado. Contrato nuevo de resolución pendiente. | Resolver el intento original por la vía autorizada y comprobar que un estado indeterminado sigue protegido. |
| MUSE-FINAL-P1-001 | P1 | NOT RUN. Aceptación de pago mixto y conciliación pendientes. | Una venta de $150 con $50 en efectivo y $100 en tarjeta, cambio y cancelación por medio. |
| MUSE-FINAL-P1-002 | P1 | PASS focalizado en PostgreSQL aislado. La definición efectiva de `private.r2b_authorize_sale_financial_request_v1` usaba el descuento acumulado como descuento global si faltaba el objeto global. La migración limita el fallback legacy a operaciones sin descuentos aplicados por partida. Integración completa pendiente. | Individual fijo y porcentual, global y combinación. Motivo libre, motivo vacío y permisos. Conciliar $100 − $10 = $90 con un solo movimiento. |
| MUSE-FINAL-P1-003 | P1 | NOT RUN. Snapshot protegido pendiente. | Verificar importes, identidades, cliente y pago después de recarga y reinicio. |
| MUSE-FINAL-P2-001 | P2 | NOT RUN. Filtro público y validación de pedido pendientes. | Lotes vigentes, vencidos, agotados, límite de fecha y stock ilimitado válido. |
| MUSE-FINAL-P2-002 | P2 | NOT RUN. Navegación pendiente. | Historial y Papelera hacia Estadísticas Clave, regreso y contexto. |
| MUSE-FINAL-P2-003 | P2 | NOT RUN. Autoridad y cobertura de ventas brutas pendientes. | Distinguir importe, cero y dato ausente. Conciliar bruto, neto y cancelado para el mismo alcance. |
| MUSE-FINAL-P2-004 | P2 | NOT RUN. Semántica de coste en gestión de productos pendiente. | Comparar coste cero persistido y coste desconocido. |
| MUSE-FINAL-P2-005 | P2 | NOT RUN. Duplicación funcional de notificaciones sin confirmar. | Verificar clics y foco en escritorio y móvil. |
| MUSE-FINAL-P3-001 | P3 | NOT RUN. Contrato de dirección pública y de recogida pendiente. | Comparar POS y Store con la configuración efectiva. |
| MUSE-FINAL-P3-002 | P3 | NOT RUN. Presentación de lotes pendiente. | Revisar referencias de lote con y sin nombre. |
| MUSE-FINAL-P3-003 | P3 | NOT RUN. Detalle y cobertura de snapshots pendientes. | Comparar recibo y detalle de una venta actual y una legacy. |

## Cambio preparado y resultados

`supabase/migrations/20261202220000_loy_fix_prod_checkout_discount.sql` modifica únicamente el fallback del autorizador compartido. Conserva la normalización de motivos, los controles de permiso y la comparación posterior del descuento acumulado contra los importes autorizados. La huella de la definición efectiva protege contra drift.

- **PASS**. Con PGlite aislado, la rama SQL extraída de la definición efectiva reproduce `DISCOUNT_REASON_REQUIRED` con subtotal sintético $100, descuento individual $10 con motivo libre y descuento global nulo. Tras la migración, la misma rama calcula $90.
- **PASS**. Casos focalizados sin descuento, individual porcentual, global porcentual, combinación, fallback global legacy con motivo, motivo vacío, porcentaje inválido, permiso denegado y rechazo ante drift. La prueba ejecutó la normalización efectiva y la rama SQL de descuentos. Los escritores completos y los efectos de caja e inventario quedan pendientes.
- **NOT RUN**. Checkout integrado, navegador, suites obligatorias, CI y presupuesto PWA (6,510,000 bytes, 48 archivos JavaScript, 3 MiB por recurso Workbox).
- **NOT RUN**. Overlay privado para esta versión, DRY_RUN canónico, APPLY y verificación posterior. La migración no se aplicó a producción.

La revisión y autorización del propietario preceden al merge y a cualquier activación. La secuencia de liberación pendiente incluye DRY_RUN sobre el ledger efectivo, APPLY exacto, controles de catálogo y permisos, y comprobación de los despliegues POS y Store. La matriz conserva los PASS anteriores ajenos al cambio. Muse no fue iniciado.
