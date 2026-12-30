# POS-DIRECT-CONTINUITY-01 R1.2 — avance de aceptación

La aceptación integral está **pendiente**. La base auditada del PR es
`467d0e344bacc0f78e190a40cb1b367d559ac5f6` y el HEAD de entrada es
`860a4d0b182a643d95489196ce4d6b5749529778`. El PR permanece en borrador.

## Presupuesto PWA

Se usó Node 24.22.3, `npm ci` en cada checkout y el build del workflow PWA,
con `VITE_SUPABASE_URL=https://update-qa.invalid` y
`VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key`. El inventario
es el del `sw.js` emitido, sumando los tamaños de los archivos únicos.

| Revisión | Bytes | JS | Entradas | Resultado frente a 6.675.000 B |
| --- | ---: | ---: | ---: | --- |
| `fb634cb74848f9861c6fa5ad55cf62a2e814cecd` | 6.674.867 | 30 | 38 | 133 B disponibles |
| `860a4d0b182a643d95489196ce4d6b5749529778` | 6.675.098 | 30 | 38 | RED, exceso de 98 B |
| Corrección R1.2 local | 6.674.856 | 30 | 38 | GREEN, margen de 144 B |

El delta R1.1 frente a `fb634cb` es +148 B en el `index` grande, +79 B en
`App` y +4 B en `useAppStore`: +231 B. La corrección reduce 38 B en ese
`index` y 204 B en `useAppStore`, total −242 B frente a R1.1. Los demás
archivos conservaron sus tamaños, aunque cambiaron hashes por dependencias;
el inventario conserva los mismos 38 recursos y 30 JavaScript. No se cambió
el límite, la configuración de minificación ni la selección offline. El margen
es muy estrecho y debe seguir comprobándose en CI.

La clasificación de fecha inválida permanece cerrada y se añadieron casos de
lease incompleto y fecha numérica. Se reutilizaron los mismos predicados de
estado, comprobaciones de autoridad y escritura bajo lease. La batería de
recuperación, concurrencia, checkout y handoff pasó 225 pruebas; arquitectura PWA pasó 27, con una
prueba de build público omitida porque no se construyó `dist-store` localmente.

## Instancia única

`scripts/qa/direct-continuity/single-instance.browser.mjs` sirve el build real
por loopback, bloquea tráfico externo y abre dos pestañas en Chromium. Con Web
Locks y con el respaldo BroadcastChannel, la segunda pestaña mostró el bloqueo;
después de cerrar la primera, el botón de reintento permitió continuar. Se
probó Chromium 156.0.8078.79. Es un smoke test sin autenticación ni operación
financiera: no demuestra coordinación durante una recuperación activa.

`scripts/qa/direct-continuity/service-worker.browser.mjs` usó los dos builds
completos anteriores en el mismo origen local. En Chromium se observó el worker
`fb634cb7…:2026-12-24T04:00:31.079Z` activo, el worker
`860a4d0b…:2026-12-24T04:09:02.905Z` en espera y su activación tras cerrar el
cliente anterior; se verificaron el entrypoint del segundo build y una recarga.
El segundo build contiene los cambios R1.2 aún sin commit, por lo que su
metadato Git identifica el HEAD de entrada y no un commit final. La prueba no
contiene una sesión ni un cobro, no ejercita el botón de actualización bajo
guardas y no comprueba continuidad de ventas o almacenamiento financiero.

## CI POS boot preexistente

El run [51503907121](https://github.com/fdxruli/Lanzo-POS/actions/runs/51503907121)
arrancó Vite y falló porque `scripts/pos-boot-qa.py` no existe en la base ni en
el HEAD auditados. El workflow introducido en `main` ejecuta el HEAD del PR,
anterior al runner; el runner sí existe en `main` en el commit `5715cab1`.
La reparación debe tratarse por separado: integrar la base que aporta el runner
o adaptar y portar ese runner con su workflow y sus comprobaciones de arranque
frío y offline, sin omitir ni debilitar el check. No se ha hecho aquí.

El run [51503907247](https://github.com/fdxruli/Lanzo-POS/actions/runs/51503907247)
del HEAD de entrada pasó los trabajos financiero local, navegador y PostgreSQL.
El run [51503907237](https://github.com/fdxruli/Lanzo-POS/actions/runs/51503907237)
falló el presupuesto indicado arriba. Su prueba de dos builds usa un fixture
aislado de estado y no acredita el flujo financiero real de R1.2.

## Cobertura pendiente

El laboratorio de checkout existente restaura una sesión sintética en lugar de
ejecutar el acceso normal de dos operadores. Falta extenderlo con autenticación
normal A→B→A, recibo demorado controlado, recarga e interrupción, y conciliar
cada folio, pago, ingreso y descuento de inventario en PostgreSQL desechable.
También falta demostrar en la aplicación autenticada el bloqueo de actualización
durante venta y recuperación, la actualización en reposo y la venta posterior.
No hay evidencia suficiente para declarar READY ni para inferir seguridad entre
ventanas únicamente a partir del registro en memoria. No se usaron datos reales
ni se accedió a producción o Supabase remoto.
