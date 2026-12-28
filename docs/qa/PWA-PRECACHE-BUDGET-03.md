# PWA-PRECACHE-BUDGET-03

Se autoriza ampliar el presupuesto total administrativo de 6.675.000 a
6.725.000 bytes: exactamente 50.000 bytes, para recuperar margen ante el
crecimiento controlado del POS. Es un aumento del límite permitido, no una
optimización de rendimiento.

Con Node 24.22.3 y las variables sintéticas del workflow PWA update, BASE
`375b0ca23244ab8a356cbf1fe56a028133c047e4` y candidato compilaron 43 recursos,
de ellos 34 JavaScript, y 6.674.498 bytes cada uno. El margen candidato es
50.502 bytes. La comparación no detectó cambios en nombres lógicos ni URL
duplicadas. El mayor JavaScript ocupa 2.846.838 bytes.

Se conservan el máximo de 48 JavaScript, el límite individual Workbox de 3 MiB
y las comprobaciones de integridad. La prueba de arranque en Chromium sobre el
build administrativo pasó tanto el arranque offline como la primera carga offline
del módulo y estilos del recibo de caja. Las pruebas de arquitectura y recuperación
de rutas también pasaron con el build administrativo disponible.
