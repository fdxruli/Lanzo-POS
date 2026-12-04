# Estabilización previa a fidelización

| Hito | Estado técnico | Aceptación manual | Activación comercial |
| --- | --- | --- | --- |
| Bloque 00 · base transaccional | Completado con PR #610 y #611 | AUD-FINAL-PROD y R1 ejecutadas | Fuera de esta etapa |
| Bloque 01 · recuperación, identidad y clientes | PR #612 fusionado en `919fa1b`; migración `20261129143225` activa en QA por workflow canónico | Builds de terminales históricas no acreditados; riesgo operativo aceptado solo en QA. D05 y cliente B: HISTORICAL — EVIDENCE UNAVAILABLE, no resueltos | Fuera de esta etapa |
| Bloque 02 · integridad transaccional | PR #613 fusionado en `501bc20f`; migración de reporte `20261201110000` activa en QA | AUD-FINAL-PROD y R1 ejecutadas | Fuera de esta etapa |
| Bloque 03 · correcciones residuales | Omitido como intervención independiente; las correcciones necesarias se incorporan en el bloque que las demuestra | Incluida en la aceptación final | Fuera de esta etapa |
| Bloque 04 · consolidación Local, Cloud y Shadow | PR #614 fusionado en `d8356659`; migración `20261201145040` activa y endpoint `pos_replicate_local_sale_v2` disponible. Ledger: 375 versiones, sin pendientes ni extras | Contratos SQL verificados; AUD-FINAL-PROD y R1 ejecutadas | Solo QA; no trasladar el riesgo de terminales históricas a comercios reales |
| LOY-FIX-R2 · rutas productivas | PR #623 y PR #624 fusionados; main `40a22169c81802b4847843b68025fb95cc8800ee`. Migración `20261203213000` aplicada con SHA aprobado `b7bc54cb4b0f354cafe371a5f7ad541a7428b02fcebd273579d15ad505bb423a`. Ledger final: 381 versiones, sin pendientes ni extras. F02 `20261203195717` intacta. POS y Store Production READY para el SHA de merge. | Gates técnicos y liberación PASS; queda la aceptación focalizada de Muse después del despliegue. | No activar LOY-01; no reabrir incidentes ni reproducir operaciones históricas. |
| Auditoría final de Codex | Referencia de la aceptación diferencial | Sin repetición en esta intervención | Fuera de esta etapa |
| AUD-FINAL-PROD y R1 | Ejecutadas sobre infraestructura productiva dedicada a QA | Validación focalizada posterior pendiente | Compatibilidad universal de builds requerida antes de comercialización |
| LOY-01 · fidelización y monedero | Pendiente de aceptación de la base | Pendiente | Requiere aprobación específica |

[Contratos](TRANSACTIONAL-CONTRACTS.md) · [Registro de hallazgos](FINDINGS-REGISTER.md)

[Informe y matriz para aceptación final](../reports/LOY-00.4-local-cloud-shadow-consolidation.md)

**LOY-FIX-FINAL** se fusionó en #618 y se mantuvo como antecedente de la aceptación diferencial. [Matriz de aceptación](../reports/LOY-FIX-FINAL-residual-defect-remediation.md)

**LOY-FIX-PROD** se fusionó en #621 y está activo en la infraestructura productiva de QA. [Matriz de aceptación](../reports/LOY-FIX-PROD-production-acceptance-remediation.md)

**LOY-FIX-RESIDUAL-R1** quedó fusionado en PR #623; sus garantías de reserva y devolución son baseline de LOY-FIX-R2. La remediación LOY-FIX-R2 se entrega en el PR #624 y no inicia LOY-01. [Informe y matriz](../reports/LOY-FIX-RESIDUAL-R1.md) · [Registro focalizado](FINDINGS-REGISTER.md#loy-fix-r2--pr-624)
