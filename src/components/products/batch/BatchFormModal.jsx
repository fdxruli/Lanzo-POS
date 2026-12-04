import { useCallback, useEffect, useRef, useState } from 'react';
import {
  X,
  Save,
  Plus,
  DollarSign,
  Package,
  FileText,
  Truck,
  Wallet,
  Tag,
  MapPin
} from 'lucide-react';
import { useBatchFormController } from './hooks/useBatchFormController';
import RetailBatchFields from './fieldsets/RetailBatchFields';
import { getBatchStockInputProps } from './utils/batchStockInput';
import { useDismissibleHistoryLayer } from '../../../hooks/useDismissibleHistoryLayer';
import { isApparelCommercialVariantProduct, isCommercialVariantProduct } from '../../../services/products/commercialVariants';
import { getPharmacyClassification } from '../../../utils/pharmacyClassification';
import { getBatchExpiryStatus } from '../../../utils/dateUtils';
import './BatchFormModal.css';

const HISTORY_LAYER_KEY = '__lanzoDismissibleLayer';

function getFocusableElements(container) {
  return Array.from(container.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter((element) => element.getAttribute('aria-hidden') !== 'true');
}

export default function BatchFormModal({
  product,
  batchToEdit,
  onClose,
  onSave,
  features,
  menu,
  rubroGroup
}) {
  const [showManualExpiry, setShowManualExpiry] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const saveInProgressRef = useRef(false);
  const protectedHistoryTokenRef = useRef(null);
  const allowSaveDismissRef = useRef(false);
  const dialogRef = useRef(null);

  const handleDismiss = useCallback(() => {
    if (saveInProgressRef.current && !allowSaveDismissRef.current) return;
    onClose();
  }, [onClose]);

  const dismissModal = useDismissibleHistoryLayer({
    isOpen: true,
    onDismiss: handleDismiss,
    layerId: 'batch-form-modal'
  });

  const closeAfterSave = useCallback(() => {
    allowSaveDismissRef.current = true;
    dismissModal();
  }, [dismissModal]);

  const {
    formValues,
    isEditing,
    firstInputRef,
    tallaInputRef,
    setFieldValue,
    isProductPriceEditing,
    startProductPriceEditing,
    cancelProductPriceEditing,
    isSaving,
    handleProcessSave
  } = useBatchFormController({
    product,
    batchToEdit,
    onClose: closeAfterSave,
    onSave,
    features,
    rubroGroup,
    menu
  });

  const isFormBusy = Boolean(isSaving || savePending);
  const idPrefix = `batch-${String(isEditing ? batchToEdit?.id : product?.id || 'new').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const dialogTitleId = `${idPrefix}-dialog-title`;
  const payFromCajaId = `${idPrefix}-pay-from-caja`;
  const stockInputProps = getBatchStockInputProps(product, rubroGroup, features);
  const isCommercialVariant = isCommercialVariantProduct(product);
  const isApparelVariant = isApparelCommercialVariantProduct(product);
  const pharmacyClassification = getPharmacyClassification(product);
  const isPharmacyMedicine = pharmacyClassification.recorded && pharmacyClassification.kind === 'medicine';
  const pharmacyBatchExpired = isPharmacyMedicine && getBatchExpiryStatus(formValues.expiryDate) === 'expired';
  const isShelfLife = product?.expirationMode === 'SHELF_LIFE';
  const hasRecipe = Array.isArray(product?.recipe) && product.recipe.length > 0;
  const showExpiry = ['STRICT', 'SHELF_LIFE'].includes(product?.expirationMode);
  const showPao = rubroGroup === 'pharmacy' && features?.hasLabFields;
  const requiresManufacturerBatch = product?.expirationMode === 'STRICT';
  const showManufacturerBatch = requiresManufacturerBatch || rubroGroup === 'pharmacy';
  const currentProductPrice = Number(product?.price ?? 0);
  const requestedProductPrice = Number(formValues.price);
  const hasProductPriceChange = isProductPriceEditing
    && Number.isFinite(requestedProductPrice)
    && requestedProductPrice !== currentProductPrice;
  const locationLabel = {
    pharmacy: 'Ubicación de almacenamiento',
    fruteria: 'Zona de almacenamiento',
    restaurant: 'Ubicación en bodega',
    retail: 'Ubicación'
  }[rubroGroup] || 'Ubicación';
  const locationPlaceholder = {
    pharmacy: 'Ej.: pasillo B, gaveta 4',
    fruteria: 'Ej.: cámara fría, zona de cítricos',
    restaurant: 'Ej.: almacén seco, repisa 1',
    retail: 'Ej.: estante A-3'
  }[rubroGroup] || 'Ej.: estante A-3';
  const modalTitle = isCommercialVariant
    ? `${isEditing ? 'Editar' : 'Registrar'} Variante`
    : isPharmacyMedicine && !isEditing
      ? 'Registrar identidad del lote'
      : `${isEditing ? 'Editar' : 'Registrar'} lote`;

  const runSave = useCallback((shouldClose) => {
    if (saveInProgressRef.current) return false;
    saveInProgressRef.current = true;
    allowSaveDismissRef.current = false;
    protectedHistoryTokenRef.current = window.history?.state?.[HISTORY_LAYER_KEY] || null;
    setSavePending(true);
    const result = handleProcessSave(shouldClose);
    Promise.resolve(result).finally(() => {
      saveInProgressRef.current = false;
      protectedHistoryTokenRef.current = null;
      allowSaveDismissRef.current = false;
      setSavePending(false);
    });
    return result;
  }, [handleProcessSave]);

  useEffect(() => {
    const previousFocus = document.activeElement;
    const target = firstInputRef.current || getFocusableElements(dialogRef.current || document.body)[0];
    target?.focus({ preventScroll: true });
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [firstInputRef]);

  useEffect(() => {
    if (isShelfLife && formValues.expiryDate) setShowManualExpiry(true);
  }, [batchToEdit?.id, formValues.expiryDate, isShelfLife, product?.id]);

  useEffect(() => {
    const protectFormHistoryWhileSaving = (event) => {
      if (!saveInProgressRef.current || allowSaveDismissRef.current) return;
      const protectedToken = protectedHistoryTokenRef.current;
      if (!protectedToken || event.state?.[HISTORY_LAYER_KEY] === protectedToken) return;

      const previousState = event.state && typeof event.state === 'object' ? event.state : {};
      window.history.pushState(
        { ...previousState, [HISTORY_LAYER_KEY]: protectedToken },
        document.title,
        window.location.href
      );
      event.stopImmediatePropagation();
    };

    window.addEventListener('popstate', protectFormHistoryWhileSaving, true);
    return () => window.removeEventListener('popstate', protectFormHistoryWhileSaving, true);
  }, []);

  const handleDialogKeyDown = (event) => {
    if (event.key === 'Escape') {
      if (!isFormBusy) {
        event.preventDefault();
        dismissModal();
      }
      return;
    }

    if (event.key !== 'Tab' || !dialogRef.current) return;
    const focusable = getFocusableElements(dialogRef.current);
    if (focusable.length === 0) {
      event.preventDefault();
      dialogRef.current.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialogRef.current.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className={`ui-modal ui-modal--high batch-form-modal-overlay${isApparelVariant ? ' batch-form-modal-overlay--apparel' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={dialogTitleId}
      aria-label={modalTitle}
      aria-busy={isFormBusy}
      onKeyDown={handleDialogKeyDown}
    >
      <div
        ref={dialogRef}
        className={`ui-modal__content ui-modal__content--xl batch-modal-wrapper${isApparelVariant ? ' batch-modal-wrapper--apparel' : ''}`}
        tabIndex={-1}
      >
        <div className="batch-modal-header">
          <div className="batch-modal-header-info">
            <h2 id={dialogTitleId}>
              {isCommercialVariant ? <Tag size={22} aria-hidden="true" /> : <Package size={22} aria-hidden="true" />}
              {modalTitle}
            </h2>
            <p className="batch-modal-subtitle">Producto: <strong>{product.name}</strong></p>
          </div>
          <button
            type="button"
            className="btn-close-modal"
            onClick={dismissModal}
            aria-label="Cerrar modal"
            disabled={isFormBusy}
          >
            <X size={22} aria-hidden="true" />
          </button>
        </div>

        <form
          className="batch-modal-form"
          onSubmit={(event) => {
            event.preventDefault();
            runSave(true);
          }}
        >
          <div className="batch-form-scroll-area">
            <div className="batch-form-sections">
              <fieldset className="batch-form-section" disabled={isFormBusy}>
                <legend>Identidad y trazabilidad</legend>
                {isPharmacyMedicine && !isEditing && (
                  <p className="batch-form-section-note">Registro de identidad sin entrada de unidades. Las existencias se documentan desde Recepción de medicamento.</p>
                )}
                {hasRecipe && !isEditing && (
                  <p className="batch-form-section-note">La producción seguirá el flujo de receta existente y descontará sus ingredientes.</p>
                )}
                {rubroGroup === 'retail' && (
                  <RetailBatchFields
                    formValues={formValues}
                    setFieldValue={setFieldValue}
                    features={features}
                    firstInputRef={firstInputRef}
                    tallaInputRef={tallaInputRef}
                    idPrefix={idPrefix}
                    product={product}
                  />
                )}
                {showManufacturerBatch && (
                  <div className="form-group field-with-icon batch-form-field--spaced">
                    <label htmlFor={`${idPrefix}-manufacturerBatchId`}>
                      <Package size={16} aria-hidden="true" /> Lote del fabricante{requiresManufacturerBatch ? ' *' : ''}
                    </label>
                    <input
                      id={`${idPrefix}-manufacturerBatchId`}
                      type="text"
                      value={formValues.manufacturerBatchId}
                      onChange={(event) => setFieldValue('manufacturerBatchId', event.target.value)}
                      className="form-input"
                      placeholder="Ej.: L-102938"
                      required={requiresManufacturerBatch}
                    />
                  </div>
                )}
                {pharmacyBatchExpired && !isEditing && (
                  <div className="ui-alert ui-alert--info" role="status">
                    Este lote vencido solo puede conservarse como identidad histórica con cero unidades. No estará disponible para venta ni para recepción de existencias.
                  </div>
                )}
              </fieldset>

              <fieldset className="batch-form-section" disabled={isFormBusy}>
                <legend>Cantidades y almacenamiento</legend>
                <div className="batch-form-fields-grid">
                  <div className="form-group field-with-icon batch-form-field--compact">
                    <label htmlFor={`${idPrefix}-stock`}>
                      <Package size={16} aria-hidden="true" /> {isPharmacyMedicine ? 'Existencia del lote' : 'Cantidad inicial'}{!isPharmacyMedicine && ' *'}
                    </label>
                    <div className="batch-stock-field">
                      <input
                        id={`${idPrefix}-stock`}
                        ref={rubroGroup === 'retail' && features?.hasVariants ? undefined : firstInputRef}
                        type="number"
                        min="0"
                        step={stockInputProps.step}
                        inputMode={stockInputProps.inputMode}
                        value={isPharmacyMedicine && !isEditing ? '0' : formValues.stock}
                        disabled={isPharmacyMedicine}
                        onChange={(event) => setFieldValue('stock', event.target.value)}
                        className="form-input batch-stock-input"
                        aria-describedby={`${idPrefix}-stock-help`}
                      />
                      {stockInputProps.unit && <span className="batch-stock-unit">{stockInputProps.unit}</span>}
                    </div>
                    <small id={`${idPrefix}-stock-help`}>
                      {isPharmacyMedicine
                        ? 'El lote se registra con cero unidades. Las entradas se documentan mediante Recepción de medicamento.'
                        : stockInputProps.inputMode === 'decimal'
                          ? 'Admite cantidades decimales conforme a la unidad configurada.'
                          : 'Existencia física inicial de este lote o variante.'}
                    </small>
                  </div>

                  <div className="form-group field-with-icon batch-form-field--compact">
                    <label htmlFor={`${idPrefix}-location`}><MapPin size={16} aria-hidden="true" /> {locationLabel}</label>
                    <input
                      id={`${idPrefix}-location`}
                      ref={rubroGroup === 'retail' && features?.hasVariants ? undefined : firstInputRef}
                      type="text"
                      placeholder={locationPlaceholder}
                      value={formValues.location}
                      onChange={(event) => setFieldValue('location', event.target.value)}
                      className="form-input"
                    />
                  </div>
                </div>
              </fieldset>

              <fieldset className="batch-form-section" disabled={isFormBusy}>
                <legend>Costos y precios</legend>
                <div className="batch-form-fields-grid batch-form-fields-grid--prices">
                  <div className="form-group field-with-icon batch-form-field--compact">
                    <label htmlFor={`${idPrefix}-cost`}>
                      <DollarSign size={16} aria-hidden="true" /> {isCommercialVariant ? 'Costo unitario de la variante' : 'Costo de este lote'}
                    </label>
                    <input
                      id={`${idPrefix}-cost`}
                      type="number"
                      step="0.01"
                      inputMode="decimal"
                      value={formValues.cost}
                      onChange={(event) => setFieldValue('cost', event.target.value)}
                      className="form-input"
                      placeholder="0.00"
                    />
                    <small>El costo se registra por unidad y se usa para valorar este inventario.</small>
                  </div>

                  {isCommercialVariant ? (
                    <div className="form-group field-with-icon batch-form-field--compact">
                      <label htmlFor={`${idPrefix}-price`}><Tag size={16} aria-hidden="true" /> Precio de Venta</label>
                      <input
                        id={`${idPrefix}-price`}
                        type="number"
                        step="0.01"
                        inputMode="decimal"
                        value={formValues.price}
                        onChange={(event) => setFieldValue('price', event.target.value)}
                        className="form-input"
                        placeholder="0.00"
                      />
                      <small>Precio de venta de esta talla y color.</small>
                    </div>
                  ) : (
                    <div className="batch-product-price" aria-label="Precio de venta del producto">
                      <span>Precio de venta del producto</span>
                      {!isProductPriceEditing ? (
                        <div className="batch-product-price__summary">
                          <strong>${currentProductPrice.toFixed(2)}</strong>
                          <button type="button" className="batch-link-button" onClick={startProductPriceEditing}>
                            Cambiar precio
                          </button>
                        </div>
                      ) : (
                        <div className="batch-product-price__editor">
                          <label htmlFor={`${idPrefix}-price`}>Nuevo precio de venta</label>
                          <div className="batch-product-price__input">
                            <span aria-hidden="true">$</span>
                            <input
                              id={`${idPrefix}-price`}
                              type="number"
                              min="0"
                              step="0.01"
                              inputMode="decimal"
                              value={formValues.price}
                              onChange={(event) => setFieldValue('price', event.target.value)}
                              className="form-input"
                              placeholder="0.00"
                            />
                          </div>
                          <small>Precio actual: ${currentProductPrice.toFixed(2)}</small>
                          {hasProductPriceChange && (
                            <div className="batch-product-price__change">
                              <strong>${currentProductPrice.toFixed(2)} → ${requestedProductPrice.toFixed(2)}</strong>
                              <span>Este será el nuevo precio de venta del producto.</span>
                            </div>
                          )}
                          <small>Este cambio actualizará el precio de venta del producto completo, no solamente este lote.</small>
                          <button type="button" className="batch-link-button" onClick={cancelProductPriceEditing}>
                            Cancelar cambio
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </fieldset>

              {(showExpiry || showPao) && (
                <fieldset className="batch-form-section batch-form-section--expiry" disabled={isFormBusy}>
                  <legend>Caducidad y vida útil</legend>
                  {product.expirationMode === 'STRICT' && (
                    <div className="form-group field-with-icon batch-form-field--compact">
                      <label htmlFor={`${idPrefix}-expiryDate`}>Fecha de caducidad / producción *</label>
                      <input
                        id={`${idPrefix}-expiryDate`}
                        type="date"
                        value={formValues.expiryDate}
                        onChange={(event) => setFieldValue('expiryDate', event.target.value)}
                        className="form-input"
                        required
                      />
                      {!formValues.expiryDate && <small>Obligatoria en modo de control estricto.</small>}
                    </div>
                  )}

                  {isShelfLife && (
                    <div className="batch-shelf-life-info">
                      {!showManualExpiry ? (
                        <>
                          <p className="batch-shelf-life-title">
                            Caducidad automática: +{product?.shelfLifeValue ?? '?'} {product?.shelfLifeUnit === 'months' ? 'meses' : 'días'} a partir de hoy.
                          </p>
                          <button type="button" onClick={() => setShowManualExpiry(true)} className="batch-link-button">
                            Ajustar manualmente
                          </button>
                        </>
                      ) : (
                        <>
                          <label htmlFor={`${idPrefix}-expiryDate`}>Fecha de caducidad manual (opcional)</label>
                          <input
                            id={`${idPrefix}-expiryDate`}
                            type="datetime-local"
                            value={formValues.expiryDate}
                            onChange={(event) => setFieldValue('expiryDate', event.target.value)}
                            className="form-input"
                          />
                          <small>La fecha se conserva como se captura; no se suma la vida útil.</small>
                          <button
                            type="button"
                            onClick={() => {
                              setShowManualExpiry(false);
                              setFieldValue('expiryDate', '');
                            }}
                            className="batch-link-button"
                          >
                            Cancelar ajuste manual
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {showPao && (
                    <div className="form-group field-with-icon batch-form-field--compact">
                      <label htmlFor={`${idPrefix}-pao`}><Package size={16} aria-hidden="true" /> PAO (meses después de abrir)</label>
                      <input
                        id={`${idPrefix}-pao`}
                        type="number"
                        min="1"
                        value={formValues.pao}
                        onChange={(event) => setFieldValue('pao', event.target.value)}
                        className="form-input"
                        placeholder="Ej.: 12"
                      />
                    </div>
                  )}
                </fieldset>
              )}

              <fieldset className="batch-form-section" disabled={isFormBusy}>
                <legend>Proveedor y notas</legend>
                <div className="batch-form-fields-grid">
                  {features?.hasSuppliers && (
                    <div className="form-group field-with-icon batch-form-field--compact">
                      <label htmlFor={`${idPrefix}-supplier`}><Truck size={16} aria-hidden="true" /> Proveedor / origen</label>
                      <input
                        id={`${idPrefix}-supplier`}
                        type="text"
                        placeholder="Nombre, RFC o factura"
                        value={formValues.supplier}
                        onChange={(event) => setFieldValue('supplier', event.target.value)}
                        className="form-input"
                      />
                    </div>
                  )}
                  <div className="form-group field-with-icon batch-form-field--compact">
                    <label htmlFor={`${idPrefix}-notes`}><FileText size={16} aria-hidden="true" /> Notas y detalles</label>
                    <textarea
                      id={`${idPrefix}-notes`}
                      rows="2"
                      placeholder="Observaciones de compra o estado de la mercancía"
                      value={formValues.notes}
                      onChange={(event) => setFieldValue('notes', event.target.value)}
                      className="form-input"
                    />
                  </div>
                </div>
              </fieldset>

              {!isEditing && (
                <fieldset className="batch-form-section batch-payment-section" disabled={isFormBusy}>
                  <legend>Pago desde caja</legend>
                  <p>Si se marca, el flujo financiero existente descontará el costo total de la compra de la caja abierta.</p>
                  <label className={`caja-payment-toggle${formValues.pagadoDeCaja ? ' active' : ''}`} htmlFor={payFromCajaId}>
                    <input
                      type="checkbox"
                      id={payFromCajaId}
                      checked={formValues.pagadoDeCaja}
                      onChange={(event) => setFieldValue('pagadoDeCaja', event.target.checked)}
                    />
                    <Wallet size={20} aria-hidden="true" />
                    <span>Descontar este pago del dinero en Caja</span>
                  </label>
                </fieldset>
              )}
            </div>
          </div>

          <footer className="batch-footer-fixed">
            {isFormBusy && <p className="batch-saving-status" role="status">Guardando el lote…</p>}
            <div className="batch-footer-actions">
              {!isEditing && (
                <button
                  type="button"
                  className="ui-button ui-button--secondary btn btn-save batch-secondary-save-button"
                  onClick={() => runSave(false)}
                  disabled={isFormBusy}
                >
                  <Plus size={18} aria-hidden="true" /> Guardar y agregar otro
                </button>
              )}
              <button
                type="button"
                className="ui-button ui-button--ghost btn btn-cancel"
                onClick={dismissModal}
                disabled={isFormBusy}
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="ui-button ui-button--primary btn btn-primary"
                disabled={isFormBusy}
              >
                <Save size={18} aria-hidden="true" /> {isEditing ? 'Actualizar' : 'Guardar y cerrar'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
