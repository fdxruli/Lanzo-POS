import { AlertTriangle, CheckCircle2 } from 'lucide-react';

export default function EcommerceSiteBuilderStatus({
  hasLocalChanges,
  hasUnpublishedChanges,
  conflict,
  saving = false,
  uploading = false,
  saveError = null
}) {
  return (
    <div className="ecom-builder-status" aria-live="polite">
      {conflict && <strong role="alert"><AlertTriangle size={16} />Conflicto: el borrador cambió en otro dispositivo.</strong>}
      {!conflict && uploading && <span className="is-warning"><AlertTriangle size={16} />Subiendo imágenes para guardar el borrador</span>}
      {!conflict && !uploading && saving && <span className="is-warning"><AlertTriangle size={16} />Guardando borrador</span>}
      {!conflict && !saving && !uploading && hasLocalChanges && <span className="is-warning"><AlertTriangle size={16} />Cambios locales pendientes</span>}
      {conflict && hasLocalChanges && <span className="is-warning"><AlertTriangle size={16} />Cambios locales pendientes</span>}
      {!conflict && !saving && !uploading && !hasLocalChanges && hasUnpublishedChanges && <span className="is-warning"><AlertTriangle size={16} />Borrador guardado sin publicar</span>}
      {!hasLocalChanges && !hasUnpublishedChanges && !conflict && !saving && !uploading && <span><CheckCircle2 size={16} />Borrador al día</span>}
      {saveError && <span className="is-warning"><AlertTriangle size={16} />Error recuperable</span>}
      {saveError && <small role="alert">{saveError}</small>}
    </div>
  );
}
