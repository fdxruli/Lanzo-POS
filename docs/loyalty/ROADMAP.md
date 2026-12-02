# Estabilización previa a fidelización

| Hito | Estado técnico | Aceptación manual | Activación comercial |
| --- | --- | --- | --- |
| Bloque 00 · base transaccional | Completado con PR #610 y #611 | QA final de Muse pendiente | Fuera de esta etapa |
| Bloque 01 · recuperación, identidad y clientes | PR #612 fusionado en `919fa1b`; migración `20261129143225` activa en QA por workflow canónico | Builds de terminales históricas no acreditados; riesgo operativo aceptado solo en QA. D05 y cliente B: HISTORICAL — EVIDENCE UNAVAILABLE, no resueltos | Fuera de esta etapa |
| Bloque 02 · integridad transaccional | PR #613 fusionado en `501bc20f`; migración de reporte `20261201110000` activa en QA | QA manual final pendiente; no iniciada | Fuera de esta etapa |
| Bloque 03 · correcciones residuales | Omitido como intervención independiente; las correcciones necesarias se incorporan en el bloque que las demuestra | Incluida en la aceptación final | Fuera de esta etapa |
| Bloque 04 · consolidación Local, Cloud y Shadow | PR #614 fusionado en `d8356659`; migración `20261201145040` activa y endpoint `pos_replicate_local_sale_v2` disponible. Ledger: 375 versiones, sin pendientes ni extras | Contratos SQL verificados; QA manual y auditoría final no iniciadas | Solo QA; no trasladar el riesgo de terminales históricas a comercios reales |
| Auditoría final de Codex | Lista para iniciar tras este cierre técnico | No iniciada en esta intervención | Fuera de esta etapa |
| Auditoría final de Muse | Pendiente por instrucción; terminales históricas no acreditadas no bloquean la activación QA | No iniciada | Insumo para decisión separada |
| LOY-01 · fidelización y monedero | Pendiente de aceptación de la base | Pendiente | Requiere aprobación específica |

[Contratos](TRANSACTIONAL-CONTRACTS.md) · [Registro de hallazgos](FINDINGS-REGISTER.md)

[Informe y matriz para aceptación final](../reports/LOY-00.4-local-cloud-shadow-consolidation.md)

**LOY-FIX-FINAL** está en revisión técnica parcial. El contrato Shadow para abonos posteriores pasó el fixture aislado de PostgreSQL 17.6. Quedan pendientes la aceptación integrada, los gates del HEAD final y la activación autorizada. Muse conserva su posición posterior a la liberación autorizada. [Matriz de aceptación](../reports/LOY-FIX-FINAL-residual-defect-remediation.md)

## LOY-FIX-PROD

LOY-FIX-PROD sigue en revisión técnica. La aceptación integrada y la activación productiva quedan pendientes. [Matriz de aceptación](../reports/LOY-FIX-PROD-production-acceptance-remediation.md)
