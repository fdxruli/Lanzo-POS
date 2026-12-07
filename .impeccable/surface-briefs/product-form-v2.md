# ProductFormV2

Scope: the shared product creation and editing form in Operate mode. Audience: staff and administrators who register products repeatedly across seven business rubros. Task: enter a product accurately, preserve its existing record and stock contracts, then save or continue with another item. Constraints: retain ProductFormV2, LANZO tokens, current repositories, permissions, licensing, draft behavior, persistence and rubro-specific rules. The form must fit its available width and keep required fields understandable.

## Direction contract

THESIS: One familiar form makes the next correct product entry easy to scan and complete. Each section reflects the decisions the operator makes, while specialized fields appear only for the active rubro.

OWN-WORLD: Keep LANZO's restrained light and dark surfaces, system typography, blue action color, semantic status colors, visible focus rings and compact work controls. Use section headings and dividers for hierarchy; reserve filled panels for status, conversion examples and modal workspace.

STORY: Make the decisions needed for units and conversions first, then identify the product, set cost and price, confirm inventory policy, complete optional or rubro-specific details when needed, and save or continue with another item. Do not force one field order across different commercial dependencies.

FIRST VIEWPORT: Keep the first five commercial blocks available together: type/article kind, name, barcode, cost/price/margin, and inventory/low-stock alert. In pharmacy, place medicine identity, pricing, and inventory before pharmaceutical details. For grocery, hardware, produce, restaurant, and general products, keep the sale mode, unit, or conversion required to calculate prices before pricing. Apparel keeps variant configuration between price and stock authority.

FORM: Keep one shared ProductFormV2 with seven contextual field sets. Progressive disclosure uses mounted, reversible accordions with compact descriptions and truthful states: Por completar, Configurado, Clasificación pendiente, Opcional, Sin control, or Requiere revisión. On invalid save, expose every affected section, focus the first invalid field after mount, and preserve other entered values. Never bury errors in a closed section or require a wizard.

PHARMACY: Sequence type of article, product name, barcode, editable cost/price/margin, and inventory before the accordions for Datos farmacéuticos, Composición y presentación, Control sanitario, Caducidad, and Imagen y organización. Keep classification warnings visible while collapsed. Use one laboratory selector and a separate catalog dialog; open the editor only on request. Composition starts with saved ingredients and a single Agregar principle action; create-on-demand. Group commercial package, contents, and unit, and show one resulting label. New medicine starts at zero stock; later receipt owns lot/date entry.

ACTIONS AND LAYOUT: Keep Guardar producto primary, followed by Guardar y agregar otro and Cancelar in normal document flow. On mobile, the actual Products workspace scrolls inside `.content-wrapper` and ends above the fixed navigation. Reserve the measured 54px assistant button and its actual offset with LANZO spacing tokens; add one measured FAB-height clearance to the product page only when a mobile viewport is 700px tall or less. Narrow inventory and margin controls also keep a 54px-plus-spacing side clearance from the floating button. Desktop scroll end keeps an explicit spacing gap above the assistant. Do not use a sticky action bar or global navigation/FAB changes. Use container width for field layout and keep dialogs within safe areas.

RUBROS: Abarrotes progressively reveals provider, wholesale, and expiration; hardware reveals supply, location, and alerts; produce reveals expiration and shelf life; clothing reveals variants; restaurant reveals recipes, modifiers, and preparation; general reveals additional configuration; pharmacy reveals composition, presentation, laboratories, and sanitary controls. Preserve decisions affecting commercial calculations ahead of dependent metrics.

DATA AND SAFETY: Keep catalog identity, sync states, aliases, duplicate detection, legacy references, permissions, active ingredient normalization, unit compatibility, historic compositions, sanitary classification, batch authority, cost/margin formulas, stock restrictions, and all R1 safeguards. Do not change persistence contracts or add fields, requests, or dependencies. Use synthetic drafts only for visual validation.

SEED: none (pinned) — “Conserva la identidad visual y los tokens de LANZO.” “No crear ProductFormV3”. Keep pharmacy's laboratory editor as a separate adaptive dialog backed by the selector's existing catalog state.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
