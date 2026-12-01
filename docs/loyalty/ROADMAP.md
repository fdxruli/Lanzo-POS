# Estabilización previa a fidelización

| Hito | Estado técnico | Aceptación manual | Activación comercial |
| --- | --- | --- | --- |
| Bloque 00 · base transaccional | Completado con PR #610 y #611 | QA final de Muse pendiente | Fuera de esta etapa |
| Bloque 01 · recuperación, identidad y clientes | PR #612 fusionado en `919fa1b`; migración `20261129143225` ACTIVATION PENDING hasta acreditar cobertura de terminales Cloud | Terminal original de D05 y cliente B, más regresión dirigida | Fuera de esta etapa |
| Bloque 02 · integridad transaccional | PR #613 fusionado en `501bc20f`. Migración de reporte `20261201110000` validada en PostgreSQL aislado; ACTIVATION PENDING tras LOY-00.2 | QA final pendiente. D05 y cliente B siguen PENDING LOCAL EVIDENCE | Fuera de esta etapa |
| Bloque 03 · correcciones residuales | Omitido como intervención independiente; las correcciones necesarias se incorporan en el bloque que las demuestra | Incluida en la aceptación final | Fuera de esta etapa |
| Bloque 04 · consolidación Local, Cloud y Shadow | Contrato de réplica y compensación con pruebas PostgreSQL y Dexie; gates del PR y activación coordinada en seguimiento | Pendiente de Codex y Muse | Shadow sigue fuera de LOY-01 hasta aprobación expresa |
| Auditoría final de Codex | Pendiente después del cierre técnico de Bloque 04 | Evidencia técnica para Muse | Fuera de esta etapa |
| Auditoría final de Muse | Requiere builds y evidencia de terminal | Pendiente después de estabilización | Insumo para decisión separada |
| LOY-01 · fidelización y monedero | Pendiente de aceptación de la base | Pendiente | Requiere aprobación específica |

[Contratos](TRANSACTIONAL-CONTRACTS.md) · [Registro de hallazgos](FINDINGS-REGISTER.md)

[Informe y matriz para aceptación final](../reports/LOY-00.4-local-cloud-shadow-consolidation.md)
