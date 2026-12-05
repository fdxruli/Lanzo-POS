import { Plus, Save } from 'lucide-react';

export default function ProductFormActions({ isSaving, onCancel, onSave, onSaveAndAddAnother }) {
  return <footer className="product-form-v2__actions" aria-label="Acciones del producto">
    <button type="button" className="product-form-v2__button product-form-v2__button--primary"
      disabled={isSaving} onClick={onSave}>
      <Save size={17} aria-hidden="true" /> {isSaving ? 'Guardando…' : 'Guardar producto'}
    </button>
    <button type="button" className="product-form-v2__button product-form-v2__button--secondary"
      disabled={isSaving} onClick={onSaveAndAddAnother}>
      <Plus size={17} aria-hidden="true" /> Guardar y agregar otro
    </button>
    <button type="button" className="product-form-v2__button product-form-v2__button--quiet"
      disabled={isSaving} onClick={onCancel}>Cancelar</button>
  </footer>;
}
