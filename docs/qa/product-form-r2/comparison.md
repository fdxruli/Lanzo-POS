# ProductFormV2 R2: evidencia operativa

La comparación usa la misma ficha farmacéutica sintética, el mismo Chromium headless y las dimensiones indicadas. El harness monta `ProductsPage`, el layout administrativo, navbar móvil, asistente flotante, formulario y diálogos reales del repositorio. No se guardaron productos ni se usaron datos comerciales.

`pricingTop` e `inventoryTop` son posiciones en CSS px desde el inicio del formulario. `Altura inicial` mide el formulario con las secciones especializadas cerradas. `Campos visibles` cuenta controles de captura dentro de la primera vista; `controles montados` cuenta elementos interactivos presentes al abrir el formulario. El scroll requerido es la distancia para llevar el primer campo de precio a la vista.

| Ancho | Precios, R1 → R2 | Inventario, R1 → R2 | Altura inicial, R1 → R2 | Campos visibles, R1 → R2 | Controles montados, R1 → R2 | Scroll hasta precio, R1 → R2 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 320 | 3123 → 404 px | 3402 → 590 px | 4029 → 1645 px | 4 → 6 | 37 → 16 | 2598 → 0 px |
| 390 | 2753 → 404 px | 2973 → 510 px | 3511 → 1441 px | 4 → 7 | 37 → 16 | 2169 → 0 px |
| 430 | 2691 → 404 px | 2888 → 510 px | 3409 → 1414 px | 4 → 7 | 37 → 16 | 2084 → 0 px |
| 768 | 2517 → 329 px | 2715 → 412 px | 3164 → 1090 px | 4 → 7 | 37 → 16 | 1928 → 0 px |
| 1280 | 2162 → 329 px | 2278 → 412 px | 2682 → 1110 px | 7 → 7 | 37 → 16 | 1494 → 0 px |

En R2, los cinco bloques de captura prioritarios están al comienzo; la composición, el control sanitario, la caducidad, la imagen y la organización permanecen disponibles y se montan al abrirse. Con todos los detalles abiertos, la ficha mide 3379 px a 320, 3296 px a 390, 3094 px a 430, 2585 px a 768 y 2341 px a 1280. El campo final de organización pudo desplazarse completamente a una posición visible en cada dimensión. No hubo desbordamiento horizontal.

En la vista inicial R1, la geometría registró el buscador de laboratorio debajo del FAB en 320–768 px y el selector debajo del navbar móvil. En R2, la vista inicial no presenta esos dos controles redundantes ni intersecciones con FAB o navbar.

## Laboratorio, secciones y validación

- La ficha presenta un solo selector nativo y una acción `Administrar`; no contiene un campo de búsqueda independiente. Desde el estado inicial contraído son dos interacciones: abrir Datos farmacéuticos y seleccionar una opción. Con la sección abierta, seleccionar requiere una interacción. El diálogo de administración abre aparte; primero muestra el catálogo y la acción para crear, y el editor aparece bajo demanda. La búsqueda del catálogo vive dentro de ese diálogo.
- Las secciones conservan los borradores al contraerse. La prueba de guardado inválido abre las secciones correspondientes y enfoca el primer control correctivo. La prueba del editor confirma que un resultado asíncrono obsoleto no restaura filas editadas o eliminadas.
- En 320, 390, 430 y 768 px, las acciones inferiores quedaron dentro de la vista al llegar al final: los botones terminan entre y=709 y y=725; el navbar móvil empieza en y=835 y el FAB termina en y=819. La distancia vertical mínima entre botón y FAB fue 40 px. A 1280 px, los botones terminan en y=710 y el FAB comienza en y=826. En todas las dimensiones, la geometría reportó `buttonsOverlapNavbar=false`, `buttonsOverlapFab=false` y `buttonsInViewport=true`.
- El scroll efectivo en R2 es `content-wrapper`. La última medición desplazó el campo de descripción por completo a la vista antes de llegar a las acciones.

## Viewport corto y teclado

Se redujo el alto del viewport de 900 a 600 px tras enfocar la alerta de stock y se desplazaron los controles dentro del mismo layout. A 320 px, la alerta quedó entre y=408–452; a 390 px, entre y=264–308. Al final del formulario, las tres acciones terminaron en y=371 o antes, el FAB empezó en y=465 y el navbar en y=535: 94 px libres entre acciones y FAB en ambos anchos. Los controles y las tres acciones permanecieron dentro del viewport. La separación adicional de 54 px solo se aplica a la superficie de productos con viewport móvil de hasta 700 px de alto.

## Evidencias

- Captura inicial y comparación de referencia: [390 px R1](baseline-mobile-390-inicial.png), [1280 px R1](baseline-desktop-1280-inicial.png), [390 px R2](01-mobile-390-inicial.png), [320 px R2](02-mobile-320-inicial.png), [430 px R2](03-mobile-430-inicial.png), [768 px R2](04-tablet-768-inicial.png), [1280 px R2](07-desktop-1280-inicial.png).
- Selector y composición: [selector de laboratorio](05-mobile-390-selector-laboratorio.png), [catálogo](06-mobile-390-administrador-catalogo.png), [editor del laboratorio](06a-mobile-390-administrador-editor.png), [composición y presentación](06b-mobile-390-composicion-presentacion.png).
- Acciones: [acciones en 320 px](02a-mobile-320-acciones.png), [acciones en 390 px](06c-mobile-390-acciones.png), [acciones en viewport de 600 px](09-mobile-390-viewport-600-acciones.png), [acciones en 1280 px](08-desktop-1280-acciones.png).
- Mediciones completas: [R1](baseline-final-validation.json), [R2](after-final-validation.json) y [viewport reducido](keyboard-space-validation.json).

## Alcance de la validación

Las medidas son de Chromium headless, con layout integrado y fixture local. El viewport de 600 px comprueba la composición tras reducir el espacio disponible, pero no simula un teclado virtual físico. La revisión de acciones comprueba el scroll del contenedor real con el navbar y el FAB; la prueba focalizada cubre validación, conservación de borradores, laboratorio, composición, unidades y reglas sanitarias.

## Ajuste de alineación en Costo y precio

Comparación del mismo formulario farmacéutico sintético en el harness integrado y Chromium, con el costo vacío para mantener visible el helper de margen. Las capturas muestran la sección dentro del layout de productos; el cambio solo afecta la distribución CSS del bloque de precios.

En móvil, el bloque ahora usa dos columnas: costo y precio comparten la primera fila; margen y su helper ocupan juntos la segunda fila completa. En anchos con tres columnas, los campos empiezan arriba en vez de alinearse por el borde inferior del campo más alto. El alto mínimo de label solo se aplica en los rangos estrechos donde el texto de precio se parte y debe reservar su segunda línea.

| Viewport | Antes | Después | Labels e inputs después (y local a la sección) | Helper / altura de captura |
| ---: | --- | --- | --- | --- |
| 390 | Tres columnas; labels de margen/precio/costo a y=50/150/173; inputs de margen y costo/precio a y=76/200 | Dos columnas; costo y precio arriba, margen ocupa la segunda fila | Costo/precio: labels 50, inputs 90. Margen: label 144, input 171 | Helper 120 → 40 px; sección 256 → 272 px |
| 430 | Tres columnas; labels de margen/precio/costo a y=50/130/153; inputs de margen y costo/precio a y=76/180 | Dos columnas; costo y precio arriba, margen ocupa la segunda fila | Costo/precio: labels 50, inputs 77. Margen: label 131, input 158 | Helper 100 → 40 px; sección 236 → 259 px |
| 768 | Tres columnas; margen 64 px por encima de labels e inputs de costo/precio | Tres columnas alineadas | Los tres labels 50; los tres inputs 77 | Sección 197 → 198 px |
| 1280 | Tres columnas; margen 63–64 px por encima de labels e inputs de costo/precio | Tres columnas alineadas | Los tres labels 50; los tres inputs 77 | Sección 197 → 198 px |

| Viewport | Antes | Después |
| ---: | --- | --- |
| 390 | ![Costo y precio antes en 390 px](pricing-alignment-before-390.png) | ![Costo y precio después en 390 px](pricing-alignment-after-390.png) |
| 430 | ![Costo y precio antes en 430 px](pricing-alignment-before-430.png) | ![Costo y precio después en 430 px](pricing-alignment-after-430.png) |
| 768 | ![Costo y precio antes en 768 px](pricing-alignment-before-768.png) | ![Costo y precio después en 768 px](pricing-alignment-after-768.png) |
| 1280 | ![Costo y precio antes en 1280 px](pricing-alignment-before-1280.png) | ![Costo y precio después en 1280 px](pricing-alignment-after-1280.png) |
