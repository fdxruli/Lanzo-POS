# Estabilización previa a fidelización

| Hito | Estado técnico | Aceptación manual | Activación comercial |
| --- | --- | --- | --- |
| Bloque 00 · base transaccional | Completado con PR #610 y #611 | AUD-FINAL-PROD y R1 ejecutadas | Fuera de esta etapa |
| Bloque 01 · recuperación, identidad y clientes | PR #612 fusionado en `919fa1b`; migración `20261129143225` activa en QA por workflow canónico | Builds de terminales históricas no acreditados; riesgo operativo aceptado solo en QA. D05 y cliente B: HISTORICAL — EVIDENCE UNAVAILABLE, no resueltos | Fuera de esta etapa |
| Bloque 02 · integridad transaccional | PR #613 fusionado en `501bc20f`; migración de reporte `20261201110000` activa en QA | AUD-FINAL-PROD y R1 ejecutadas | Fuera de esta etapa |
| Bloque 03 · correcciones residuales | Omitido como intervención independiente; las correcciones necesarias se incorporan en el bloque que las demuestra | Incluida en la aceptación final | Fuera de esta etapa |
| Bloque 04 · consolidación Local, Cloud y Shadow | PR #614 fusionado en `d8356659`; migración `20261201145040` activa y endpoint `pos_replicate_local_sale_v2` disponible. Ledger: 375 versiones, sin pendientes ni extras | Contratos SQL verificados; AUD-FINAL-PROD y R1 ejecutadas | Solo QA; no trasladar el riesgo de terminales históricas a comercios reales |
| Auditoría final de Codex | Referencia de la aceptación diferencial | Sin repetición en esta intervención | Fuera de esta etapa |
| AUD-FINAL-PROD y R1 | Ejecutadas sobre infraestructura productiva dedicada a QA | Validación focalizada posterior pendiente | Compatibilidad universal de builds requerida antes de comercialización |
| LOY-01 · fidelización y monedero | Pendiente de aceptación de la base | Pendiente | Requiere aprobación específica |

[Contratos](TRANSACTIONAL-CONTRACTS.md) · [Registro de hallazgos](FINDINGS-REGISTER.md)

[Informe y matriz para aceptación final](../reports/LOY-00.4-local-cloud-shadow-consolidation.md)

**LOY-FIX-FINAL** se fusionó en #618 y se mantuvo como antecedente de la aceptación diferencial. [Matriz de aceptación](../reports/LOY-FIX-FINAL-residual-defect-remediation.md)

**LOY-FIX-PROD** se fusionó en #621 y está activo en la infraestructura productiva de QA. [Matriz de aceptación](../reports/LOY-FIX-PROD-production-acceptance-remediation.md)

**LOY-FIX-RESIDUAL-R1** continúa en el PR #623 con pruebas focalizadas de reservas. La política de devolución por asignación y caja del actor está aprobada; la candidata incorpora el escritor FIN01 y la cancelación versionada, pendientes de aceptación final. [Informe y matriz](../reports/LOY-FIX-RESIDUAL-R1.md)
