import { useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, RotateCcw, Trash2, UploadCloud } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  ECOMMERCE_PORTAL_CORNER_STYLES,
  ECOMMERCE_PORTAL_FONT_STYLES,
  ECOMMERCE_PORTAL_TEMPLATES,
  getEcommercePortalThemeDefaults,
  isEcommercePortalHexColor,
  normalizeEcommercePortalTemplate,
  normalizeEcommercePortalTheme
} from '../../utils/ecommercePortalTheme';
import { getImageSelectionMessage, validateImageSelection } from '../../services/storage/imageSelectionValidation';
import './EcommercePortalCustomizationPanel.css';

const TEMPLATES = {
  classic: ['Clásica', 'La apariencia actual, equilibrada y familiar.'],
  showcase: ['Escaparate', 'Más protagonismo para portada, identidad e imágenes.'],
  compact: ['Compacta', 'Mayor densidad sin perder objetivos táctiles.']
};
const CORNERS = { rounded: 'Redondeadas', soft: 'Suaves', square: 'Rectas' };
const FONTS = { system: 'Sistema', rounded: 'Redondeada', editorial: 'Editorial' };
const IMAGE_INTENTS = Object.freeze({ PRESERVE: 'preserve', SET: 'set', CLEAR: 'clear' });

const sanitizeUrl = (value) => (
  typeof value === 'string' && /^https:\/\//i.test(value.trim()) ? value.trim() : null
);
const preservedImage = (value) => ({ value: sanitizeUrl(value), intent: IMAGE_INTENTS.PRESERVE });

export default function EcommercePortalCustomizationPanel({
  isPro,
  portal,
  initialLogoUrl = null,
  resetKey = 0,
  disabled = false,
  onChange,
  onValidationChange
}) {
  const [templateCode, setTemplateCode] = useState('classic');
  const [theme, setTheme] = useState(getEcommercePortalThemeDefaults);
  const [logo, setLogo] = useState(() => preservedImage(null));
  const [cover, setCover] = useState(() => preservedImage(null));
  const urls = useRef(new Set());
  const hydratingFromPortal = useRef(true);
  const lastResetKey = useRef(resetKey);
  const lastEmittedChange = useRef(null);

  useEffect(() => {
    const forceReset = lastResetKey.current !== resetKey;
    lastResetKey.current = resetKey;
    hydratingFromPortal.current = true;
    setTemplateCode(normalizeEcommercePortalTemplate(portal?.templateCode));
    setTheme(normalizeEcommercePortalTheme(portal?.theme));
    setLogo((current) => forceReset || current.intent === IMAGE_INTENTS.PRESERVE
      ? preservedImage(portal?.logoUrl || initialLogoUrl)
      : current);
    setCover((current) => forceReset || current.intent === IMAGE_INTENTS.PRESERVE
      ? preservedImage(portal?.coverImageUrl)
      : current);
  }, [initialLogoUrl, portal?.coverImageUrl, portal?.logoUrl, portal?.templateCode, portal?.theme, resetKey]);
  useEffect(() => () => urls.current.forEach((url) => URL.revokeObjectURL(url)), []);
  useEffect(() => {
    const activeUrls = new Set([logo.value, cover.value].filter((value) => (
      typeof value === 'string' && value.startsWith('blob:')
    )));
    const staleUrls = [...urls.current].filter((url) => !activeUrls.has(url));
    if (staleUrls.length === 0) return undefined;
    // Let the parent preview commit its replacement before releasing the URL.
    const timer = setTimeout(() => staleUrls.forEach((url) => {
      if (!activeUrls.has(url) && urls.current.delete(url)) URL.revokeObjectURL(url);
    }), 0);
    return () => clearTimeout(timer);
  }, [cover.value, logo.value]);

  const colorsValid = isEcommercePortalHexColor(theme.primaryColor)
    && isEcommercePortalHexColor(theme.secondaryColor);
  useEffect(() => { onValidationChange?.(!isPro || colorsValid); }, [colorsValid, isPro, onValidationChange]);

  const emitChange = useCallback((overrides = {}) => {
    const nextTemplateCode = overrides.templateCode ?? templateCode;
    const nextTheme = overrides.theme ?? theme;
    const nextLogo = overrides.logo ?? logo;
    const nextCover = overrides.cover ?? cover;
    const nextColorsValid = isEcommercePortalHexColor(nextTheme.primaryColor)
      && isEcommercePortalHexColor(nextTheme.secondaryColor);
    if (isPro && !nextColorsValid) return;
    lastEmittedChange.current = {
      templateCode: nextTemplateCode,
      theme: nextTheme,
      logo: nextLogo,
      cover: nextCover
    };
    onChange?.({
      templateCode: isPro ? normalizeEcommercePortalTemplate(nextTemplateCode) : 'classic',
      theme: isPro ? normalizeEcommercePortalTheme(nextTheme) : {},
      logo: { ...nextLogo },
      cover: { ...nextCover },
      // Intent is authoritative; display values are provided for legacy callers.
      logoUrl: nextLogo.value,
      coverImageUrl: isPro ? nextCover.value : null,
      valid: !isPro || nextColorsValid
    });
  }, [cover, isPro, logo, onChange, templateCode, theme]);

  useEffect(() => {
    if (hydratingFromPortal.current) {
      hydratingFromPortal.current = false;
      return;
    }
    // Preserve incomplete hex input locally; never project a normalized fallback into the draft.
    if (isPro && !colorsValid) return;
    const last = lastEmittedChange.current;
    if (last?.templateCode === templateCode && last.theme === theme && last.logo === logo && last.cover === cover) return;
    emitChange();
  }, [colorsValid, cover, emitChange, isPro, logo, onChange, templateCode, theme]);

  const changeColor = (field, value) => {
    const nextTheme = { ...theme, [field]: value };
    setTheme(nextTheme);
    emitChange({ theme: nextTheme });
  };
  const changeTheme = (field, value) => {
    const nextTheme = { ...theme, [field]: value };
    setTheme(nextTheme);
    emitChange({ theme: nextTheme });
  };
  const select = ({ file, setImage, slot }) => {
    if (!file || disabled || !isPro) return;
    const validation = validateImageSelection(file);
    if (!validation.valid) {
      toast.error(getImageSelectionMessage(validation.code, validation));
      return;
    }
    const preview = URL.createObjectURL(file);
    urls.current.add(preview);
    // Selection stays local. The signed upload is requested only by Save.
    const nextImage = { value: preview, intent: IMAGE_INTENTS.SET, file };
    setImage(nextImage);
    emitChange({ [slot]: nextImage });
  };
  const reset = () => {
    const nextTheme = getEcommercePortalThemeDefaults();
    const clearedCover = { value: null, intent: IMAGE_INTENTS.CLEAR };
    setTemplateCode('classic');
    setTheme(nextTheme);
    // Product behaviour: reset appearance removes the portal cover only, never the logo.
    setCover(clearedCover);
    emitChange({ templateCode: 'classic', theme: nextTheme, cover: clearedCover });
  };

  if (!isPro) return (
    <section className="ecom-customization ecom-customization--locked" aria-label="Personalización Portal PRO">
      <strong>Personalización Portal PRO</strong>
      <p>La personalización avanzada está disponible en Lanzo Nube. Tu tienda Free conserva la plantilla clásica.</p>
    </section>
  );

  const imageControls = [
    ['Logo', logo, setLogo],
    ['Portada', cover, setCover]
  ];

  return (
    <section className="ecom-customization" aria-label="Personalización visual">
      <details className="ecom-builder-fold ecom-customization__fold">
        <summary><span><strong>Plantilla</strong><small>{TEMPLATES[templateCode][0]} · Elige cómo presentar tu tienda</small></span></summary>
        <div className="ecom-builder-fold__content">
          <div className="ecom-template-options">{ECOMMERCE_PORTAL_TEMPLATES.map((code) => (
            <button key={code} type="button" aria-pressed={templateCode === code}
              className={'ecom-template-option ' + (templateCode === code ? 'is-selected' : '')}
              onClick={() => { setTemplateCode(code); emitChange({ templateCode: code }); }} disabled={disabled}>
              <span className={'ecom-template-option__art ecom-template-option__art--' + code} aria-hidden="true" />
              <strong>{TEMPLATES[code][0]}</strong><small>{TEMPLATES[code][1]}</small>
            </button>
          ))}</div>
        </div>
      </details>

      <details className="ecom-builder-fold ecom-customization__fold">
        <summary><span><strong>Identidad visual</strong><small>{theme.primaryColor} · {theme.secondaryColor} · {FONTS[theme.fontStyle]} · {CORNERS[theme.cornerStyle]}</small></span></summary>
        <div className="ecom-builder-fold__content ecom-customization__identity">
          <fieldset className="ecom-customization__section ecom-customization__section--colors">
            <legend>Colores</legend>
            {['primaryColor', 'secondaryColor'].map((field) => (
              <label className="ecom-color-field" key={field}>
                <span>{field === 'primaryColor' ? 'Color principal' : 'Color secundario'}</span>
                <input type="color" aria-label={field === 'primaryColor' ? 'Elegir color principal' : 'Elegir color secundario'}
                  value={isEcommercePortalHexColor(theme[field]) ? theme[field] : '#000000'}
                  onChange={(event) => changeColor(field, event.target.value)} disabled={disabled} />
                <input aria-label={field === 'primaryColor' ? 'Hexadecimal principal' : 'Hexadecimal secundario'}
                  value={theme[field]} maxLength={7} aria-invalid={!isEcommercePortalHexColor(theme[field])}
                  onChange={(event) => changeColor(field, event.target.value)} disabled={disabled} />
                {!isEcommercePortalHexColor(theme[field]) && <small role="alert">Usa un color hexadecimal como #0284c7.</small>}
              </label>
            ))}
          </fieldset>
          <fieldset className="ecom-customization__section ecom-customization__section--typography">
            <legend>Tipografía</legend>
            <div className="ecom-choice-row">{ECOMMERCE_PORTAL_FONT_STYLES.map((value) => (
              <button key={value} type="button" aria-pressed={theme.fontStyle === value}
                onClick={() => changeTheme('fontStyle', value)} disabled={disabled}>{FONTS[value]}</button>
            ))}</div>
          </fieldset>
          <fieldset className="ecom-customization__section ecom-customization__section--corners">
            <legend>Esquinas</legend>
            <div className="ecom-choice-row">{ECOMMERCE_PORTAL_CORNER_STYLES.map((value) => (
              <button key={value} type="button" aria-pressed={theme.cornerStyle === value}
                onClick={() => changeTheme('cornerStyle', value)} disabled={disabled}>{CORNERS[value]}</button>
            ))}</div>
          </fieldset>
          <fieldset className="ecom-customization__section ecom-customization__section--images">
            <legend>Logo y portada</legend>
            <p className="ecom-image-actions__help">La selección se conserva como vista previa local y se sube al guardar el diseño.</p>
            <div className="ecom-image-actions">{imageControls.map(([label, image, setImage]) => (
              <div key={label} className="ecom-image-action">
                {image.value ? <img src={image.value} alt={label + ' actual'} /> : <ImagePlus aria-hidden="true" />}
                <strong>{label}</strong>
                <label className="btn btn-secondary"><UploadCloud size={16} />Cambiar
                  <input type="file" accept="image/jpeg,image/png,image/webp"
                onChange={(event) => { select({ file: event.target.files?.[0], setImage, slot: label === 'Logo' ? 'logo' : 'cover' }); event.target.value = ''; }}
                    disabled={disabled} />
                </label>
                {image.value && <button type="button" className="btn btn-secondary" onClick={() => {
                  const clearedImage = { value: null, intent: IMAGE_INTENTS.CLEAR };
                  setImage(clearedImage);
                  emitChange({ [label === 'Logo' ? 'logo' : 'cover']: clearedImage });
                }} disabled={disabled}><Trash2 size={16} />Desvincular</button>}
              </div>
            ))}</div>
          </fieldset>
          <button type="button" className="btn btn-secondary ecom-customization__reset" onClick={reset} disabled={disabled}><RotateCcw size={16} />Restablecer identidad</button>
        </div>
      </details>
    </section>
  );
}
