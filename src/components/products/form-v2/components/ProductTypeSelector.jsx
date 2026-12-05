import { Check } from 'lucide-react';

export default function ProductTypeSelector({
  title = '¿Qué estás agregando?',
  description,
  options = [],
  value,
  onChange,
  disabled = false,
  idPrefix = 'product-v2-type',
  errorMessage = '',
  required = false
}) {
  if (!options.length) return null;

  const groupId = `${idPrefix}-group`;
  const errorId = errorMessage ? `${idPrefix}-error` : undefined;
  const selectedIndex = options.findIndex((option) => option.value === value);
  const focusOption = (index) => {
    const nextIndex = (index + options.length) % options.length;
    onChange?.(options[nextIndex].value);
    document.getElementById(`${idPrefix}-${options[nextIndex].value}`)?.focus();
  };

  return <section className="product-form-v2__type-selector" aria-labelledby={`${idPrefix}-title`}>
    <div className="product-form-v2__type-selector-copy">
      <h3 id={`${idPrefix}-title`}>{title}{required && <span aria-hidden="true"> *</span>}</h3>
      {description && <p>{description}</p>}
    </div>
    <div id={groupId} className="product-form-v2__type-options" role="radiogroup" aria-label={title}
      aria-required={required || undefined} aria-invalid={Boolean(errorMessage)} aria-describedby={errorId}
      data-option-count={options.length}>
      {options.map((option) => {
        const selected = value === option.value;
        const index = options.indexOf(option);
        return <button
          key={option.value}
          id={`${idPrefix}-${option.value}`}
          type="button"
          className={selected ? 'is-active' : ''}
          role="radio"
          aria-labelledby={`${idPrefix}-${option.value}-label`}
          aria-describedby={option.description ? `${idPrefix}-${option.value}-description` : undefined}
          aria-checked={selected}
          tabIndex={selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
          disabled={disabled}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
              event.preventDefault();
              focusOption(index + 1);
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
              event.preventDefault();
              focusOption(index - 1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              focusOption(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              focusOption(options.length - 1);
            }
          }}
          onClick={() => onChange?.(option.value)}
        >
          {selected && <span className="product-form-v2__type-option-check" aria-hidden="true"><Check size={12} strokeWidth={3} /></span>}
          <span className="product-form-v2__type-option-copy"><strong id={`${idPrefix}-${option.value}-label`}>{option.label}</strong>
            {option.description && <small id={`${idPrefix}-${option.value}-description`}>{option.description}</small>}
          </span>
        </button>;
      })}
    </div>
    {errorMessage && <small id={errorId} className="product-form-v2__error" role="alert">{errorMessage}</small>}
  </section>;
}
