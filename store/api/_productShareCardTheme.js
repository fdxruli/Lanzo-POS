import { normalizePublicPortalTheme } from './_portalTheme.js';

const FALLBACK_PRIMARY = '#0284c7';
const FALLBACK_SECONDARY = '#0369a1';
const DARK_TEXT = '#000000';
const WHITE_TEXT = '#ffffff';

export const PRODUCT_SHARE_CARD_PALETTE = Object.freeze({
  backgroundColor: '#f4f7fa',
  mediaBackgroundColor: '#e9eef4',
});

function relativeLuminance(hexColor) {
  const channels = hexColor.slice(1).match(/.{2}/gu).map((channel) => Number.parseInt(channel, 16) / 255);
  const linear = channels.map((channel) => (
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  ));
  return (0.2126 * linear[0]) + (0.7152 * linear[1]) + (0.0722 * linear[2]);
}

function contrastRatio(firstColor, secondColor) {
  const firstLuminance = relativeLuminance(firstColor);
  const secondLuminance = relativeLuminance(secondColor);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function visibleBrandColor(color) {
  const surfaces = ['#ffffff', PRODUCT_SHARE_CARD_PALETTE.backgroundColor, PRODUCT_SHARE_CARD_PALETTE.mediaBackgroundColor];
  return surfaces.every((surface) => contrastRatio(color, surface) >= 3) ? color : null;
}

function accessibleAccentText(color) {
  return contrastRatio(color, DARK_TEXT) >= contrastRatio(color, WHITE_TEXT)
    ? DARK_TEXT
    : WHITE_TEXT;
}

export function buildProductShareCardTheme(theme) {
  const normalized = normalizePublicPortalTheme(theme);
  const primaryColor = visibleBrandColor(normalized.primaryColor) || FALLBACK_PRIMARY;
  const secondaryColor = visibleBrandColor(normalized.secondaryColor) || FALLBACK_SECONDARY;

  return Object.freeze({
    ...PRODUCT_SHARE_CARD_PALETTE,
    primaryColor,
    secondaryColor,
    accentTextColor: accessibleAccentText(primaryColor),
  });
}
