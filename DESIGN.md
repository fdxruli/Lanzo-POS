---
name: LANZO POS
description: Theme-aware visual language for clear, reliable daily operations.
colors:
  brand-accent: "var(--brand-accent)"
  page: "var(--background-color)"
  surface: "var(--card-background-color)"
  surface-muted: "var(--light-background)"
  border: "var(--border-color)"
  text-primary: "var(--text-color)"
  text-strong: "var(--text-dark)"
  text-muted: "var(--text-light)"
  text-on-primary: "var(--text-on-primary)"
  success: "var(--success-color)"
  warning: "var(--warning-color)"
  danger: "var(--error-color)"
typography:
  body:
    fontFamily: "'Inter', 'Segoe UI', sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "'Inter', 'Segoe UI', sans-serif"
    fontSize: "0.88rem"
    fontWeight: 700
rounded:
  xs: "6px"
  sm: "8px"
  md: "12px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
components:
  button-primary:
    backgroundColor: "{colors.brand-accent}"
    textColor: "{colors.text-on-primary}"
    rounded: "{rounded.sm}"
    padding: "0.625rem 1rem"
    height: "40px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.xs}"
    padding: "8px 10px"
    height: "44px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.text-muted}"
    rounded: "{rounded.sm}"
    padding: "0.625rem 1rem"
    height: "40px"
  status-badge:
    backgroundColor: "var(--ui-bg-success-soft)"
    textColor: "var(--ui-text-success)"
    rounded: "999px"
    padding: "0.25rem 0.625rem"
  navigation-item:
    backgroundColor: "var(--ui-bg-selected)"
    textColor: "{colors.text-strong}"
    rounded: "{rounded.sm}"
    padding: "0.625rem 0.75rem"
  surface-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.md}"
    padding: "1rem"
---

# Design System: LANZO POS

## Overview

**Creative North Star: "Operación clara y confiable"**

LANZO POS supports repeated, detail-heavy work with a calm hierarchy, compact controls and familiar retail language. Light and dark themes share the same semantic roles, while the active business context determines which product fields appear. Use the system's existing Inter and Segoe UI stack, blue-green action accent, neutral surfaces and clear section dividers to keep work easy to scan.

**Key Characteristics:** operational, restrained, contextual, accessible.

## Colors

The frontmatter color references are theme-aware aliases from the shared token files. Dark mode changes the underlying values while keeping the same roles.

### Primary
- **Brand accent:** use the shared accent for primary actions, active selections and focus emphasis.
- **On-primary text:** use the paired foreground token for legible action labels.

### Neutral
- **Page and surface:** use the page, surface and muted-surface tokens to separate the work canvas from grouped content.
- **Text hierarchy:** use strong text for headings, primary text for content and muted text for supporting information.
- **Borders:** use the shared border token for control edges and section separation.

### Named Rules
**The Semantic Status Rule.** Success, warning and danger colors communicate state consistently; don't rely on color alone to explain a status.

## Typography

**Display Font:** Inter (with Segoe UI, sans-serif fallback)

**Body Font:** Inter (with Segoe UI, sans-serif fallback)

**Label Font:** Inter (with Segoe UI, sans-serif fallback)

**Character:** clear, familiar sans-serif typography supports quick scanning without introducing a separate display voice.

### Hierarchy
- **Headline** (700, 1.5rem): form title and prominent modal headings.
- **Body** (400, 1rem, 1.6 line-height): ordinary content and instructions.
- **Label** (700, 0.88rem): field names and compact section labels.

## Layout

Use the available page width as the constraint. The product management workspace uses a one-column layout below 1024 CSS px and a one-to-two column split at wider sizes. The shared form uses container queries so its grids respond to their actual width, not just the viewport. At narrow widths, keep commercial decisions visible before optional details and place save actions in normal document flow. Product creation scrolls in the real `.content-wrapper` container, below the fixed mobile navigation, with page-end clearance derived from the assistant button's actual size and offset. Keep dialog content inside the viewport; the laboratory manager prioritizes its catalog and opens the editor on demand, using two columns only when its own content width allows it.

Use the shared 4, 8, 16 and 24 px spacing rhythm. Group related fields closely and separate distinct stages with headings and dividers.

## Elevation & Depth

LANZO uses tonal surfaces and fine borders as the default. Soft shadows distinguish interactive elevation, dialogs and keyboard focus; they should not be repeated on every form section.

### Shadow Vocabulary
- **Subtle surface:** use the shared soft shadow for raised controls or interactive surfaces.
- **Dialog:** use the shared large shadow to distinguish a modal from the page beneath it.
- **Focus:** use the visible focus ring token for keyboard navigation.

## Shapes

Use lightly rounded work controls and larger containers: controls and compact badges use the small radius (8 px), while cards and shared page surfaces use the medium radius (12 px). Keep full borders around controls and status groups. Do not use pill shapes for large sections.

## Components

### Buttons
Buttons are compact, direct actions with a strong visible focus state. Shared buttons use an 8 px radius and 40 px minimum height. Primary actions use the accent and paired text token; secondary actions use muted surfaces or transparent backgrounds with a visible border. Form actions and mobile controls remain at least 44 px tall.

### Cards / Containers
Page cards and modal workspaces use a 12 px radius. Use the surface and muted-surface tokens to group related work; reserve a shadow for genuine elevation.

### Inputs / Fields
Fields have visible labels, a full control border and a surface background. Product-form controls are at least 44 px high. Focus is shown with the shared ring; validation uses an inline message and a visible invalid state.

### Navigation
Navigation labels remain visible with clear active and focus states. Desktop uses a sidebar; mobile surfaces the most-used destinations in a bottom navigation bar.

### Pharmacy Workspace
The laboratory manager is a separate, scroll-contained dialog with catalog search, synchronization states, accessible actions, and a close control. Show its create/edit editor only on demand; preserve long names and identify catalog changes as independent from saving the product. The main form has one laboratory selector plus Administrar, with no parallel search field.

### Product Form Flow
Keep a shared commercial-first form. Decisions that determine unit cost or sale price come before their metrics; pharmacy exposes article kind, identification, cost/price/margin, and inventory before any specialized accordion. Specialized details remain mounted while collapsed so toggling sections preserves drafts and local state. Show actual section states and keep safety warnings outside collapsed controls. Invalid saves open all affected sections and focus the first invalid control after render.

Keep product actions in the page flow rather than sticky over the mobile navigation. For the Products add-product route, `.content-wrapper` is the scroll container. Reserve the measured assistant button and its offset with the existing spacing scale, including one extra FAB height when the mobile viewport is 700 px tall or less, a clear desktop gap at the end of the form, and a side clearance for narrow inventory and margin controls; do not change global navigation or floating controls.

## Do's and Don'ts

### Do:
- **Do** keep one shared product form and show fields for the active rubro.
- **Do** make required fields, selected states, errors and recovery actions understandable in text.
- **Do** keep touch targets and focus rings clear in both color modes.

### Don't:
- **Don't** add a separate visual identity or promotional decoration to operational forms.
- **Don't** replace section hierarchy with nested decorative cards.
- **Don't** use status color as the only carrier of meaning.
