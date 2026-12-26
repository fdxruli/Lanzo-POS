# SALES-HISTORY-RECEIPT-01 — diagnóstico de procedencia

Fecha de revisión del código: 2026-12-26. BASE inicial conocida: `fc5a0ec2cdf02c273dd1eced70f8448da670d285`. Main avanzó después con #740, #739 y #742; la BASE vigente y usada para la revalidación es `9f195e8850290889eaa845f7fe7cf3f7dfb975e7`.

## Dictamen de fase A

El recorrido frontend es viable como consulta de solo lectura con recibos parciales honestos. Free Local tiene un registro durable por venta en Dexie y puede trabajar offline. Pro Cloud tiene una consulta final existente, autorizada y acotada (`pos_get_sales_final_history_v2`), pero no proporciona todos los detalles necesarios para un recibo completo. No se requiere ampliar autoridad para un recibo parcial; sí se requeriría un cambio de contrato y autorización explícita para recuperar campos Cloud ausentes. La rama no altera ese contrato.

No existe un snapshot de recibo completo creado para cada venta. El snapshot de mensajería se prepara solamente después del cobro cuando se solicitó comprobante; el outbox no es fuente durable ni requisito del recorrido histórico.

## Recorrido de autoridad y datos

1. `DashboardPage` deriva identidad de actor, licencia, alcance `mine`/`license` y generación mediante `buildSalesHistoryContextKey` ([DashboardPage.jsx](../../src/pages/DashboardPage.jsx#L128), [salesPermissionPolicy.js](../../src/services/auth/salesPermissionPolicy.js#L95)). La clave también separa tenant y dispositivo.
2. `SalesHistory` recibe las filas ya cargadas, fuente, alcance y clave de contexto ([DashboardPage.jsx](../../src/pages/DashboardPage.jsx#L955)). El detalle expandido conserva las acciones de devolución/cancelación separadas.
3. Al pedir el comprobante, Free Local reabre exactamente el `id` seleccionado desde `salesRepository.getSalesByIds`. Pro vuelve a pedir el historial final con el mismo alcance, `strictOfficial`, `discardCachedResponse`, caché desactivada y coincidencia exacta del ID. No se leen filas locales como sustituto de Cloud. La autoridad/runtime y generación se vuelven a comprobar tras cada `await` ([historicalReceiptService.js](../../src/services/reports/historicalReceiptService.js#L678)).
4. El adaptador crea un modelo efímero con procedencia, validación monetaria exacta y omisiones visibles. Vista, PNG e impresión consumen su mismo `imageModel`; sin catálogo actual, checkout, outbox ni escritor comercial.

## Matriz de procedencia

| Campo / hecho | Free Local | Pro Cloud final | Transformación, requisito y presentación |
|---|---|---|---|
| Identidad de venta | Fila Dexie por `salesRepository.getSalesByIds([id])` y coincidencia exacta | `id` durable de la fila autorizada; segunda consulta exacta por ID con alcance vigente | Requerido. Nunca se resuelve por nombre, importe o folio. Identificador durable no se imprime. |
| Folio | Campos durables `posFolio`/`pos_folio`, `folio`, `localFolio` | `pos_folio` (si el contrato lo incluye) y `folio`/`cloud_folio`; el RPC vigente proyecta `folio = coalesce(cloud_folio, folio, local_folio)` | No usar `getSaleFinancialFolio` sin filtrar, porque recurre a `sale.id`. Se rechazan UUID v4/v7, IDs y patrones técnicos. Prioridad POS operativo; folio financiero y referencia EC quedan etiquetados y separados. Sin valor acreditado se omite el folio y se avisa. |
| Negocio | Snapshot explícito en la venta si existe; si no, perfil actual del tenant activo | Snapshot explícito si existiera; el RPC no lo devuelve, por lo que usa perfil actual del mismo tenant | Requerido para exportar. Se rotula como perfil actual, nunca como nombre histórico. Sin nombre del mismo negocio, no disponible. No se consulta otro tenant. |
| Fecha/hora | `soldAt`/`sold_at` o `timestamp` durable de la venta | `sold_at` del historial final | Requerida como instante con zona/offset acreditado. Se presenta con la zona actual del negocio, avisada como no histórica; si falta zona válida, UTC explícito. `cancelled_at` nunca sustituye a la fecha de venta. |
| Estado/origen | `status` y `sourceMode` durables de Dexie | `status` y `source_mode` de la venta Cloud final confirmada | Requeridos. `shadow`, intento no confirmado, pendiente, devolución y padre split no exportan. Cancelada/archivada permite solo consulta marcada; caché vieja muestra “estado no verificado” y no exporta. |
| Partidas | `items` guardados al vender, sin catálogo | El RPC proyecta `product_name`, `quantity`, `line_total`, `discount_amount` en `items` desde `pos_sale_items` (migraciones `20261202220000_loy_fix_prod_checkout_discount.sql` y `20261203195717_pharmacy_catalog_f02_labs.sql`) | Nombre, cantidad, total y descuento se imprimen solo si están presentes. No se sintetiza cantidad 0 ni producto genérico. No hay unidad, variante/modificadores, `unit_price` ni `tax_amount` en la proyección de historial: se muestra la falta, no se consulta el catálogo. Detalle contradictorio bloquea exportación. |
| Total/subtotal/descuento/impuestos | Snapshot financiero en venta local si existe | `total` del registro final; el RPC actual no retorna subtotal, descuento global ni total de impuestos | Total original requerido. Se conserva decimal exacto con `normalizeMoney`/`Money`; falta se diferencia de cero. Solo se muestran importes acreditados; subtotal/descuento/impuestos ausentes quedan como omisión visible. |
| Pagos aplicados, recibido y cambio | `payments[]`, incluidos importes aplicados y, cuando fueron guardados, `received_amount`/`change_amount`; compatibilidad de pago inicial legado solo si es explícita | `payments[]` vinculados a la misma venta con `method`, `amount`; la migración LOY añade `received_amount` y `change_amount` | Cada medio se muestra por separado; `amount` significa aplicado. Recibido y cambio son campos distintos y nunca se sustituyen entre sí. Se valida `recibido − cambio = aplicado` cuando esos datos existen. Contradicciones bloquean. |
| Crédito inicial | `abono`/`amountPaid` y `initialCreditAmount`/`originalBalanceDue` si están durables; pagos explícitos validados por método/importe. [`getSaleInitialFinancialAmounts`](../../src/services/reports/salesHistoryExport.js#L129) usa un pago inicial explícito o el desglose validado y puede derivar crédito desde total menos pago inicial en una venta cerrada de crédito | `amount_paid`, `balance_due` y pagos originales; la historia no expone un ledger completo. La migración [`customer_payment_sale_allocations_v1.sql`](../../supabase/migrations/20261106025114_customer_payment_sale_allocations_v1.sql#L91) valida la base inicial contra `total - amount_paid` y el cargo/pago vinculados a la venta, a la vez que separa `current_balance_due` calculado de pagos posteriores | El adaptador no reutiliza el helper porque acepta varias formas históricas; toma solo evidencia original presente y concilia pago + crédito con total. No lee `current_balance_due`, saldo del cliente ni abonos posteriores. Si falta evidencia suficiente, omite la descomposición. |
| Monedero | Solo campos explícitos de la propia venta, si el modelo durable los contiene | El RPC de historial no expone reward/redemption como hechos vinculados; `payments` puede incluir únicamente un medio aplicado si existe en el contrato | Canje, aplicado y recompensa son conceptos separados. No se consulta política/saldo ni se recalcula recompensa. No se debe inferir $0.24 ni deducir dos veces un canje. La recompensa no disponible se indica como tal. |
| Cliente y datos sensibles | No necesarios para identificar ni presentar el recibo | El RPC puede devolver `customer_name` actual como fallback, además de IDs internos | No se imprime cliente, teléfono, ID, receta, costo, margen ni notas sensibles. Los IDs de pagos/ledger del payload se descartan. |

### Contrato sintético verificado

Forma representativa de la respuesta final Cloud (valores ficticios; no corresponde a producción):

```json
{
  "id": "cloud-venta-sintetica-08",
  "folio": "V-000108",
  "sales_channel": "pos",
  "sold_at": "2026-10-02T16:20:00Z",
  "source_mode": "cloud_committed",
  "status": "closed",
  "payment_method": "mixed",
  "payment_status": "paid",
  "total": "15.00",
  "amount_paid": "15.00",
  "items": [{"product_name":"Artículo sintético","quantity":"1.5","line_total":"15.00","discount_amount":"0.00"}],
  "payments": [
    {"method":"cash","amount":"12.00","received_amount":"12.00","change_amount":"0.00"},
    {"method":"loyalty_wallet","amount":"3.00","received_amount":null,"change_amount":null}
  ]
}
```

Ese contrato acredita total de $15.00 con $12.00 efectivo aplicado y $3.00 de monedero aplicado; no acredita recompensa. El recibo conserva $15.00 de total y omite la recompensa. Los campos `id` de pago y `customer_ledger_id` del SQL se descartan.

Contrato local mínimo sintético: `{id, status:'closed', timestamp, total, payments:[{method, amount, received_amount, change_amount}], items:[{name, quantity, unitPrice, total, discount, tax}]}`. Cada campo opcional depende de su propia presencia en la fila Dexie; un campo ausente no equivale a cero.

## Hallazgos y componentes reutilizables

- `reportsMapper.normalizeSalesFinalHistoryRow` (aprox. líneas 188–275) históricamente completa `folio` con ID Cloud, estado `closed`, cliente genérico, nombre `Producto`, cantidad 0 y fecha con fallback a cancelación. Las banderas `historicalReceiptEvidence` guardan procedencia y valores crudos transitorios para que el adaptador no trate la normalización del listado como prueba.
- `saleReference.getSaleFinancialFolio` (líneas 9–16) termina en `sale.id`; `displayReference.selectDisplayReference` es una utilidad compartida para mensajería, no una validación de folio comercial. El adaptador valida formato, identidad y orden de prioridad por separado.
- `receiptWhatsApp` arma un snapshot de checkout desde `paymentData`, `loyaltyResult` y consulta de cliente; no sirve como autoridad histórica ni existe para ventas donde no se pidió comprobante. `payloadBuilder` conserva un método singular y la imagen de checkout usa `receivedAmount ?? amountPaid`; no se conectan a este recorrido.
- Reutilización visual: `renderReceiptModelImage`, descarga y share de archivos; `fallbackDownload:false` evita que “Compartir” descargue por sorpresa. Impresión abre documento aislado con el mismo modelo. El PNG se renderiza antes del gesto de compartir.

## Alcance, riesgos y límite

- El frontend puede emitir una representación informativa parcial de Local y de Cloud cuando están acreditados identidad durable, negocio, fecha, estado y total y no hay contradicción. Cada ausencia relevante queda en preview, PNG e impresión.
- El RPC histórico es final y tenant-scoped; Staff con Reports usa `mine`; solo la política local de auditoría pide `license`, y el servidor valida actor/scope. El adaptador no usa una consulta directa por `saleId` ni rutas amplias.
- No se certifica el contrato de una instancia QA Pro ni el aislamiento real entre licencias aquí. Tampoco se certifica el menú nativo de compartir ni el arranque offline de una instalación Free real todavía. Se reportan como evidencia pendiente, no como PASS.
- Hace falta autorización explícita para ampliar el RPC/SQL o autoridad si el producto exige recibo Cloud completo con unidad, variante/modificadores, precios unitarios, impuestos, snapshots históricos de negocio/zona o ledger/recompensas del monedero. Este trabajo no los inventa ni los persiste.

## Revisión independiente del PR #741

Base y refs para la revalidación actual: `origin/main`=`9f195e8850290889eaa845f7fe7cf3f7dfb975e7`; HEAD rebasado antes de estos fixes=`3523b047ab7249b125805d8a1b11d7141fc7ba11`; rama local=`feat/sales-history-receipt-01`. Desde la revalidación anterior, main incorporó #739 (estadísticas/conciliación de monedero) y #742 (attestation FAR-001); también contiene #740 (recordatorios de Caja). Esos cambios permanecen heredados de la base y no se mezclan en el diff de este PR: no hay solapamiento con el servicio/dialogo de recibos ni cambios de SQL/RPC/políticas en la rama. La rama se rebasó sobre `9f195e8` sin conflicto.

| Hallazgo | RED reproducido en HEAD | Corrección y evidencia GREEN | Estado de cierre |
|---|---|---|---|
| 741-01 · presupuesto PWA | El `dist/sw.js` de HEAD supera 6,675,000 B. Los logs de Actions del HEAD anterior reportaron 6,700,344 B en POS boot y 6,700,419 B en PWA update. El reporte anterior de ~3.9 MB se generó sin las variables sintéticas de Supabase de los workflows. | Con el entorno exacto de `pwa-update-validation.yml` sobre `9f195e8`, BASE pesa 6,656,789 B y candidata final 6,714,435 B: delta +57,646 B, margen BASE +18,211 B y exceso candidato 39,435 B. POS boot con su entorno exacto: BASE 6,656,714 B, candidata 6,714,360 B y exceso 39,360 B. El test oficial falla en esa aserción; el límite y recursos de precaché no se cambiaron ni excluyeron. | **FAIL / NO-GO.** Falta reducir el cierre offline sin eliminar funcionalidad. El nuevo diálogo y servicio aparecen en el chunk `App`; la precarga conserva 40 entradas y las mismas rutas lógicas. |
| 741-02 · contradicción de pagos | `payments=[cash 15]` con `amountPaid=10` se podía presentar a la vez como $15 efectivo y $10 aplicado. Un pago inicial negativo también se podía tratar como ausencia. | El adaptador detecta aliases incompatibles/inválidos, valida efectivo aplicado/recibido/cambio, concilia el desglose completo con el pago inicial y valida agregados cuando todos los medios tienen evidencia. Devuelve `RECEIPT_PAYMENT_FINANCIAL_CONFLICT`, `canExport:false`; fixtures de efectivo 15/20/5, tarjeta/transferencia, crédito, Wallet 15=12+3 y recompensa acreditada $0.24 pasaron. | **GREEN en pruebas locales.** Sin validación Pro real ni evidencia Cloud de recompensa; no se infiere recompensa. |
| 741-03 · partidas y totales | Una línea de $200 con subtotal/total $15 permitía exportar. | `Money` valida cantidad × precio aplicado × subtotal de línea cuando el snapshot lo permite, descuentos por línea, suma de líneas, descuento global y total; el redondeo de split se omite de esa comprobación cuando el snapshot expone su ajuste. Contradicción devuelve `RECEIPT_LINE_FINANCIAL_CONFLICT`, `canExport:false`. Se cubren fracciones, descuentos de línea + global y omisiones Cloud. | **GREEN en pruebas locales** para contratos cubiertos. RPC Cloud no entrega unidad/precio/modificadores/impuesto; se omiten y advierten, no se consultan catálogos. |
| 741-04 · vigencia y carrera | El PNG podía basarse en una lectura previa de la misma venta aunque esta cambiara a cancelada antes de exportar. | Free relee exactamente la fila Dexie; Pro relee el historial final con el mismo `mine`/`license`, `strictOfficial`, caché descartada y coincidencia exacta. Se vuelve a formar el modelo antes de exportar; cambio de estado/contenido descarta PNG y actualiza el diálogo a no disponible. La UI conserva el resultado real si el usuario completa compartir y la venta cambia después. | **GREEN automatizado** con repositorios sintéticos e inyección del estado cambiado. Carrera real entre terminales Pro queda **BLOCKED** por falta de tenant QA aislado. |

### Explicación de la diferencia de precaché

El script auxiliar anterior no medía un inventario distinto por lógica: el build de 3,901,724 B se compiló sin las dos variables sintéticas que activan el grafo completo de producción. Con `pwa-update-validation.yml` sobre `9f195e8`, BASE y candidata tienen 40 URLs y 32 JavaScript. El comparador y el test oficial leen el mismo `dist/sw.js`: 6,656,789 B en BASE y 6,714,435 B en candidata. El chunk mayor candidato es `assets/App-d5XRVvuy.js`, 2,917,073 B; conserva 228,655 B bajo el límite Workbox de 3 MiB. El límite total oficial se excede por 39,435 B.

### Pruebas que siguen bloqueadas

- Free offline con actor/tenant sintético, venta durable en Dexie, PWA instalada, servidor detenido y recuperación del recibo tras recarga.
- Pro con owner, Staff `mine`, auditor `license`, Staff sin Reports, dos tenants, error de red/caché y cancelación concurrente real.
- Comparación integral de almacenamiento antes/después de los gestos con instrumentación del recorrido real y cero escritores comerciales.
- Diálogo nativo Guardar como PDF y Web Share de archivos en plataforma que los soporte.
- Smoke POS/Store con actor/tenant QA. Chromium recorrió la interfaz con fixture en memoria y no certifica persistencia/autorización real.
