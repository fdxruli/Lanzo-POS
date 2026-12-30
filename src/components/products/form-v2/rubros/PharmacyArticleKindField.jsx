export default function PharmacyArticleKindField({ value = '', error = '', onChange, disabled = false, required = true }) {
  return <div className="product-form-v2__field product-form-v2__pharmacy-kind">
    <label htmlFor="product-v2-pharmacyKind" className={required ? 'product-form-v2__required-label' : undefined}>Tipo de artículo</label>
    <select id="product-v2-pharmacyKind" value={value} disabled={disabled}
      aria-required={required || undefined}
      aria-invalid={Boolean(error)} aria-describedby={error ? 'product-v2-pharmacyKind-error' : undefined}
      onChange={(event) => onChange(event.target.value)}>
      <option value="">Selecciona el tipo de artículo</option>
      <option value="medicine">Medicamento</option>
      <option value="other">Otro producto de farmacia</option>
    </select>
    {error && <small id="product-v2-pharmacyKind-error" className="product-form-v2__error" role="alert">{error}</small>}
    {value === 'other' && <small className="product-form-v2__hint">Los datos de medicamento, composición y clasificación sanitaria no aplican.</small>}
  </div>;
}
