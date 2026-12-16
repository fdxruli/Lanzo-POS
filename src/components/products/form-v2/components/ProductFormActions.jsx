import { Plus, Save } from 'lucide-react';

export default function ProductFormActions({ isSaving, isProcessingImage = false, onCancel, onSave, onSaveAndAddAnother }) {
  const busy = isSaving || isProcessingImage;
  return <footer className="product-form-v2__actions" aria-label="Acciones del producto">
    <button type="button" className="product-form-v2__button product-form-v2__button--primary"
      disabled={busy} onClick={onSave}>
      <Save size={17} aria-hidden="true" /> {isSaving ? 'Guardando…' : isProcessingImage ? 'Procesando imagen…' : 'Guardar producto'}
    </button>
    <button type="button" className="product-form-v2__button product-form-v2__button--secondary"
      disabled={busy} onClick={onSaveAndAddAnother}>
      <Plus size={17} aria-hidden="true" /> Guardar y agregar otro
    </button>
    <button type="button" className="product-form-v2__button product-form-v2__button--quiet"
      disabled={isSaving} onClick={onCancel}>Cancelar</button>
  </footer>;
}
