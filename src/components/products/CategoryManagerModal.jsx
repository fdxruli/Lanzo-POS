import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import CategoryForm from './CategoryForm';
import CategoryList from './CategoryList';
import useCategoryEditor from './useCategoryEditor';
import { useDismissibleHistoryLayer } from '../../hooks/useDismissibleHistoryLayer';
import './CategoryManager.css';
import './CategoryManagerModal.css';

const EMPTY_CATEGORIES = [];

export default function CategoryManagerModal({
  show,
  onClose,
  categories = EMPTY_CATEGORIES,
  countContextKey = '',
  onSave,
  onDelete,
  selectNewCategoryOnCreate = false,
  onCategoryCreated
}) {
  const isSavingRef = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [preservedSaveResult, setPreservedSaveResult] = useState(null);
  const dialogRef = useRef(null);
  const {
    clearEditor,
    closeForm,
    createButtonRef,
    editingCategory,
    formOpen,
    formRef,
    openForm,
    resetForNextCreate
  } = useCategoryEditor(isSavingRef);

  const handleSavingChange = useCallback((nextIsSaving) => {
    isSavingRef.current = nextIsSaving;
    setIsSaving(nextIsSaving);
  }, []);

  const handleDismiss = useCallback(() => {
    setPreservedSaveResult(null);
    clearEditor();
    onClose?.();
  }, [clearEditor, onClose]);

  const dismissModal = useDismissibleHistoryLayer({
    isOpen: show,
    onDismiss: handleDismiss,
    layerId: 'category-manager-modal'
  });

  useEffect(() => {
    if (!show) return undefined;
    const previousFocus = document.activeElement;
    const dialog = dialogRef.current;
    dialog?.focus();
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        dismissModal();
      }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.querySelectorAll('button, input, [tabindex="0"]')]
        .filter((element) => !element.disabled && element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog?.addEventListener('keydown', handleKeyDown);
    return () => {
      dialog?.removeEventListener('keydown', handleKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [show, dismissModal]);

  useEffect(() => {
    if (!show) setPreservedSaveResult(null);
  }, [show]);

  const handleOpenForm = useCallback((category = null) => {
    setPreservedSaveResult(null);
    openForm(category);
  }, [openForm]);

  if (!show) return null;

  const handleSaveSuccess = (savedCategory) => {
    const shouldSelectCreatedCategory = Boolean(
      selectNewCategoryOnCreate
      && !editingCategory
      && savedCategory?.id
      && savedCategory.success !== false
    );
    setPreservedSaveResult(savedCategory);
    resetForNextCreate();
    if (shouldSelectCreatedCategory) {
      onCategoryCreated?.(savedCategory);
    }
  };

  return (
    <div
      id="category-modal"
      className="ui-modal category-modal"
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="category-modal-title"
    >
      <div className="ui-modal__content category-modal__content" aria-busy={isSaving}>
        <header className="category-modal__header">
          <div>
            <h2 id="category-modal-title" className="modal-title">Gestionar categorías</h2>
            <p>{editingCategory ? `Editando «${editingCategory.name}»` : 'Organiza las categorías disponibles para tus productos.'}</p>
          </div>
        </header>

        <div className="category-modal__toolbar">
          <button
            type="button"
            className="category-create-button category-create-button--mobile"
            ref={createButtonRef}
            aria-expanded={formOpen}
            aria-controls="category-modal-form"
            disabled={isSaving}
            onClick={() => handleOpenForm()}
          >
            <Plus size={17} aria-hidden="true" /> Nueva categoría
          </button>
        </div>

        <div className="category-manager-container">
          <div className="category-manager-layout category-modal__layout">
            <section
              id="category-modal-form"
              ref={formRef}
              className={`category-editor-panel${formOpen ? ' category-editor-panel--open' : ''}`}
              aria-labelledby="category-modal-form-heading"
            >
              <div className="category-editor-heading">
                <div>
                  <h3 id="category-modal-form-heading">{editingCategory ? 'Editar categoría' : 'Nueva categoría'}</h3>
                  <p>{editingCategory ? 'Actualiza sus datos y conserva su identificador.' : 'Completa los datos para crear una categoría.'}</p>
                </div>
              </div>
              <CategoryForm
                key={editingCategory?.id || 'new-category'}
                initialData={editingCategory}
                preservedSaveResult={preservedSaveResult}
                onSave={onSave}
                onSaveSuccess={handleSaveSuccess}
                onSavingChange={handleSavingChange}
                onCancel={closeForm}
              />
            </section>

            <section className="category-list-section" aria-label="Listado de categorías">
              <CategoryList
                categories={categories}
                countContextKey={countContextKey}
                editingCategoryId={editingCategory?.id || null}
                actionsDisabled={isSaving}
                onEdit={handleOpenForm}
                onDelete={onDelete}
              />
            </section>
          </div>
        </div>

        <footer className="ui-modal__actions category-modal__actions">
          <button type="button" className="ui-button ui-button--ghost btn btn-cancel" onClick={dismissModal}>
            Cerrar
          </button>
        </footer>
      </div>
    </div>
  );
}
