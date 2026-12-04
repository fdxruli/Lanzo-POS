import { useCallback, useId, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import CategoryForm from './CategoryForm';
import CategoryList from './CategoryList';
import useCategoryEditor from './useCategoryEditor';
import './CategoryManager.css';

const EMPTY_CATEGORIES = [];

export default function CategoryManager({ categories = EMPTY_CATEGORIES, onSave, countContextKey = '', onDelete }) {
  const isSavingRef = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [preservedSaveResult, setPreservedSaveResult] = useState(null);
  const formId = useId();
  const {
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

  const handleOpenForm = useCallback((category = null) => {
    setPreservedSaveResult(null);
    openForm(category);
  }, [openForm]);

  const handleSaveSuccess = useCallback((savedCategory) => {
    setPreservedSaveResult(savedCategory);
    resetForNextCreate();
  }, [resetForNextCreate]);

  return (
    <section className="category-manager-container" aria-label="Gestión de categorías">
      <header className="category-manager-header">
        <div className="category-title-group">
          <h2>Categorías</h2>
          <p>Define el nombre, el color y el orden que verás al organizar productos.</p>
        </div>
        <div className="category-header-actions">
          <button
            type="button"
            className="category-create-button category-create-button--mobile"
            ref={createButtonRef}
            aria-expanded={formOpen}
            aria-controls={formId}
            disabled={isSaving}
            onClick={() => handleOpenForm()}
          >
            <Plus size={17} aria-hidden="true" /> Nueva categoría
          </button>
        </div>
      </header>

      <div className="category-manager-layout">
        <section
          id={formId}
          ref={formRef}
          className={`category-editor-panel${formOpen ? ' category-editor-panel--open' : ''}`}
          aria-labelledby={`${formId}-heading`}
        >
          <div className="category-editor-heading">
            <div>
              <h3 id={`${formId}-heading`}>{editingCategory ? 'Editar categoría' : 'Nueva categoría'}</h3>
              <p>{editingCategory ? `Editando «${editingCategory.name}»` : 'Completa los datos para crear una categoría.'}</p>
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
    </section>
  );
}
