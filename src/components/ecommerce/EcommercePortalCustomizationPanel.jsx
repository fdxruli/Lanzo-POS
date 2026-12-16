import { useEffect, useMemo, useRef, useState } from 'react';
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
const clearImage = (setImage) => setImage({ value: null, intent: IMAGE_INTENTS.CLEAR });

export default function EcommercePortalCustomizationPanel({
  isPro,
  portal,
  initialLogoUrl = null,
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

  useEffect(() => {
    hydratingFromPortal.current = true;
    urls.current.forEach((url) => URL.revokeObjectURL(url));
    urls.current.clear();
    setTemplateCode(normalizeEcommercePortalTemplate(portal?.templateCode));
    setTheme(normalizeEcommercePortalTheme(portal?.theme));
    setLogo(preservedImage(portal?.logoUrl || initialLogoUrl));
    setCover(preservedImage(portal?.coverImageUrl));
  }, [initialLogoUrl, portal?.coverImageUrl, portal?.logoUrl, portal?.templateCode, portal?.theme]);
  useEffect(() => () => urls.current.forEach((url) => URL.revokeObjectURL(url)), []);

  const colorsValid = isEcommercePortalHexColor(theme.primaryColor)
    && isEcommercePortalHexColor(theme.secondaryColor);
  const normalizedTheme = useMemo(() => normalizeEcommercePortalTheme(theme), [theme]);
  useEffect(() => { onValidationChange?.(!isPro || colorsValid); }, [colorsValid, isPro, onValidationChange]);

  useEffect(() => {
    if (hydratingFromPortal.current) {
      hydratingFromPortal.current = false;
      return;
    }
    // Preserve incomplete hex input locally; never project a normalized fallback into the draft.
    if (isPro && !colorsValid) return;
    onChange?.({
      templateCode: isPro ? normalizeEcommercePortalTemplate(templateCode) : 'classic',
      theme: isPro ? normalizedTheme : {},
      logo: { ...logo },
      cover: { ...cover },
      // Kept for callers that only need display values; intent is authoritative for saving.
      logoUrl: logo.value,
      coverImageUrl: isPro ? cover.value : null,
      valid: !isPro || colorsValid
    });
  }, [colorsValid, cover, isPro, logo, normalizedTheme, onChange, templateCode]);

  const changeColor = (field, value) => setTheme((current) => ({ ...current, [field]: value }));
  const select = ({ file, image, setImage }) => {
    if (!file || disabled || !isPro) return;
    const validation = validateImageSelection(file);
    if (!validation.valid) {
      toast.error(getImageSelectionMessage(validation.code));
      return;
    }
    if (typeof image.value === 'string' && image.value.startsWith('blob:')) {
      URL.revokeObjectURL(image.value);
      urls.current.delete(image.value);
    }
    const preview = URL.createObjectURL(file);
    urls.current.add(preview);
    // Selection stays local. The signed upload is requested only by Save.
    setImage({ value: preview, intent: IMAGE_INTENTS.SET, file });
  };
  const reset = () => {
    setTemplateCode('classic');
    setTheme(getEcommercePortalThemeDefaults());
    // Product behaviour: reset appearance removes the portal cover only, never the logo.
    if (typeof cover.value === 'string' && cover.value.startsWith('blob:')) {
      URL.revokeObjectURL(cover.value);
      urls.current.delete(cover.value);
    }
    setCover({ value: null, intent: IMAGE_INTENTS.CLEAR });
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
              onClick={() => setTemplateCode(code)} disabled={disabled}>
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
                onClick={() => setTheme((current) => ({ ...current, fontStyle: value }))} disabled={disabled}>{FONTS[value]}</button>
            ))}</div>
          </fieldset>
          <fieldset className="ecom-customization__section ecom-customization__section--corners">
            <legend>Esquinas</legend>
            <div className="ecom-choice-row">{ECOMMERCE_PORTAL_CORNER_STYLES.map((value) => (
              <button key={value} type="button" aria-pressed={theme.cornerStyle === value}
                onClick={() => setTheme((current) => ({ ...current, cornerStyle: value }))} disabled={disabled}>{CORNERS[value]}</button>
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
                    onChange={(event) => { select({ file: event.target.files?.[0], image, setImage }); event.target.value = ''; }}
                    disabled={disabled} />
                </label>
                {image.value && <button type="button" className="btn btn-secondary" onClick={() => {
                  if (typeof image.value === 'string' && image.value.startsWith('blob:')) {
                    URL.revokeObjectURL(image.value);
                    urls.current.delete(image.value);
                  }
                  clearImage(setImage);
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
