# ProductFormV2 visual QA evidence

All images show the affected LANZO controls in Chromium 156 using the synthetic pharmacy item `qa-synthetic-duplicate`. No production catalog writes were made.

| Capture | Viewport | Theme | Observed controls |
| --- | ---: | --- | --- |
| [Mobile duplicate actions, light](./mobile-light-duplicate.png) | 390 × 844 | Light | Three actions wrap naturally; scanner stays 44 × 44. |
| [Mobile duplicate actions, dark](./mobile-dark-duplicate.png) | 390 × 844 | Dark | Same geometry and readable labels. |
| [Mobile categories, light](./mobile-light-categories.png) | 390 × 844 | Light | Visible Plus icon, “Administrar” label, and category control. |
| [Mobile categories, dark](./mobile-dark-categories.png) | 390 × 844 | Dark | Same geometry with visible icon and label. |
| [Desktop duplicate actions, light](./desktop-light-duplicate.png) | 1280 × 960 | Light | All three duplicate actions share one row. |
| [Desktop duplicate actions, dark](./desktop-dark-duplicate.png) | 1280 × 960 | Dark | Same geometry and readable labels. |
| [Desktop categories, light](./desktop-light-categories.png) | 1280 × 960 | Light | Visible Plus icon, “Administrar” label, and category control. |
| [Desktop categories, dark](./desktop-dark-categories.png) | 1280 × 960 | Dark | Same geometry with visible icon and label. |

The mobile screenshots are cropped from Chromium captures at 390 × 844, and the desktop screenshots at 1280 × 960. Computed checks: duplicate controls are 44 px tall with intrinsic widths and `overflow-wrap: normal`; the scanner button is 44 × 44 px; “Administrar categorías” is 118 × 44 px with a visible 16 × 16 px SVG; and the pharmacy article type required marker is rendered. The document width matched each viewport.
