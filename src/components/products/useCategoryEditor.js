import { useCallback, useRef, useState } from 'react';

const scheduleAfterPaint = (callback) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback);
  else setTimeout(callback, 0);
};

export default function useCategoryEditor(isSavingRef) {
  const [editingCategory, setEditingCategory] = useState(null);
  const [formOpen, setFormOpen] = useState(false);
  const formRef = useRef(null);
  const createButtonRef = useRef(null);
  const returnFocusRef = useRef(null);
  const focusRequestRef = useRef(0);

  const openForm = useCallback((category = null) => {
    if (isSavingRef.current) return;

    returnFocusRef.current = document.activeElement;
    setEditingCategory(category);
    setFormOpen(true);
    const requestId = ++focusRequestRef.current;
    scheduleAfterPaint(() => {
      if (focusRequestRef.current !== requestId) return;
      formRef.current?.querySelector('input:not([type="color"])')?.focus();
    });
  }, [isSavingRef]);

  const closeForm = useCallback(() => {
    if (isSavingRef.current) return;

    const target = returnFocusRef.current;
    const requestId = ++focusRequestRef.current;
    setEditingCategory(null);
    setFormOpen(false);
    scheduleAfterPaint(() => {
      if (focusRequestRef.current !== requestId) return;
      if (target?.isConnected && target.getClientRects().length > 0) target.focus();
      else createButtonRef.current?.focus();
    });
  }, [isSavingRef]);

  const resetForNextCreate = useCallback(() => {
    setEditingCategory(null);
    setFormOpen(true);
    const requestId = ++focusRequestRef.current;
    scheduleAfterPaint(() => {
      if (focusRequestRef.current !== requestId) return;
      formRef.current?.querySelector('input:not([type="color"])')?.focus();
    });
  }, []);

  const clearEditor = useCallback(() => {
    focusRequestRef.current += 1;
    setEditingCategory(null);
    setFormOpen(false);
  }, []);

  return {
    clearEditor,
    closeForm,
    createButtonRef,
    editingCategory,
    formOpen,
    formRef,
    openForm,
    resetForNextCreate
  };
}
