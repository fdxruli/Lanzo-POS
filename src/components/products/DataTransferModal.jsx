// src/components/products/DataTransferModal.jsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { downloadInventorySmart, processImport, previewProductCsvImport, downloadFile, buildPharmacyReport, downloadTemplate } from '../../services/dataTransfer';
import { showConfirmModal, showMessageModal } from '../../services/utils';
import { loadData, STORES } from '../../services/database';
import { useFeatureConfig } from '../../hooks/useFeatureConfig';
import { useDismissibleHistoryLayer } from '../../hooks/useDismissibleHistoryLayer';
import Logger from '../../services/Logger';
import { useSettingsActionGuard } from '../../services/auth/useSettingsAccess';
import {
  beginCatalogImportOperationAfterConfirmation,
  getCatalogImportOperation,
} from '../../services/backup/catalogImportOperation';
import { getCatalogImportErrorMessage } from '../../services/backup/catalogImportErrors';
import { useCatalogImportOperation } from '../../hooks/useCatalogImportOperation';

export default function DataTransferModal({
  show,
  onClose,
  onRefresh,
  allowInventory = false,
  allowSalesExport = false
}) {
  const [activeTab, setActiveTab] = useState('export');
  const [isLoading, setIsLoading] = useState(false);
  const [importLog, setImportLog] = useState(null);
  const [pendingCsv, setPendingCsv] = useState(null);
  const [pendingCsvPreview, setPendingCsvPreview] = useState(null);
  const mountedRef = useRef(true);
  const pendingImportConfirmationRef = useRef(null);
  const catalogImportOperation = useCatalogImportOperation();
  const importLocked = Boolean(catalogImportOperation);
  const captureSettingsAction = useSettingsActionGuard();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingImportConfirmationRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!show) pendingImportConfirmationRef.current?.abort();
  }, [show]);

  // Hook de configuración para saber si mostrar opciones de Farmacia
  const features = useFeatureConfig();

  // Leer el rubro real del perfil de empresa
  const businessType = useAppStore(state => state.companyProfile?.business_type);
  const rubro = (() => {
    if (Array.isArray(businessType) && businessType.length > 0) return businessType[0];
    if (typeof businessType === 'string' && businessType.trim()) return businessType.split(',')[0].trim();
    return null;
  })();

  const handleClose = useCallback(() => {
    if (isLoading || getCatalogImportOperation()) return;
    onClose();
  }, [isLoading, onClose]);

  const dismissModal = useDismissibleHistoryLayer({
    isOpen: show,
    onDismiss: handleClose,
    layerId: 'data-transfer-modal',
    canDismiss: () => !getCatalogImportOperation()
  });

  const handleExport = async () => {
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('inventory');
      setIsLoading(true);
      // Ya no cargamos datos aquí, la función 'smart' se encarga internamente
      const completed = await downloadInventorySmart(rubro);
      actorHandle.assertCurrent('inventory');
      if (completed !== true) throw new Error('INVENTORY_EXPORT_INCOMPLETE');
      showMessageModal('Exportación de inventario completada.');
    } catch (error) {
      try {
        actorHandle?.assertCurrent('inventory');
        Logger.error(error);
        showMessageModal('Error al generar la exportación.');
      } catch {
        // The actor changed while the export was pending.
      }
    } finally {
      try {
        actorHandle?.assertCurrent('inventory');
        setIsLoading(false);
      } catch {
        // The replacement actor receives a fresh modal subtree.
      }
    }
  };

  const handleDownloadTemplate = () => {
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('inventory');
      actorHandle.assertCurrent('inventory');
    } catch {
      return;
    }
    if (!rubro) {
      showMessageModal('⚠️ No se pudo determinar tu tipo de negocio. Ve a Configuración y selecciona tu rubro antes de descargar la plantilla.');
      return;
    }
    try {
      downloadTemplate(rubro);
      showMessageModal('Plantilla descargada. Úsala para rellenar tus productos.');
    } catch (error) {
      Logger.error('Error descargando plantilla:', error);
      showMessageModal('No se pudo descargar la plantilla de exportación.');
    }
  }

  // Reporte auxiliar: conserva autorización combinada sync + reports.
  const handleExportPharmacy = async () => {
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('sync');
      actorHandle.assertCurrent('reports');
      setIsLoading(true);
      const allSales = await loadData(STORES.SALES);
      actorHandle.assertCurrent('sync');
      actorHandle.assertCurrent('reports');
      if (!Array.isArray(allSales)) {
        showMessageModal('No fue posible leer las ventas almacenadas en este dispositivo. No se generó el reporte. Verifica el almacenamiento local e inténtalo nuevamente.');
        return;
      }
      const report = buildPharmacyReport(allSales);
      actorHandle.assertCurrent('sync');
      actorHandle.assertCurrent('reports');

      if (report.count === 0) {
        showMessageModal('No se encontraron dispensaciones identificables en los registros locales de este dispositivo. Esto no confirma ausencia de medicamentos sujetos a receta en el negocio.');
      } else {
        const date = new Date().toISOString().split('T')[0];
        downloadFile(report.csv, 'dispensaciones_farmacia_local_' + date + '.csv');
        const counts = Number.isSafeInteger(report.count) && report.count >= 0
          ? ': ' + report.count + ' registros'
          : '';
        const issues = Number.isSafeInteger(report.issueRows) && report.issueRows >= 0
          && Number.isSafeInteger(report.count) && report.issueRows <= report.count
          ? '; ' + report.issueRows + ' con incidencias'
          : '';
        showMessageModal('Reporte auxiliar generado' + counts + issues + '. No equivale a un libro sanitario autorizado.');
      }
    } catch {
      try {
        actorHandle?.assertCurrent('sync');
        actorHandle?.assertCurrent('reports');
        Logger.error('No fue posible generar el reporte auxiliar de dispensaciones.');
        showMessageModal('No fue posible leer o procesar las ventas almacenadas en este dispositivo. No se generó el reporte. Verifica el almacenamiento local e inténtalo nuevamente.');
      } catch {
        // The actor changed while the report was pending.
      }
    } finally {
      try {
        actorHandle?.assertCurrent('sync');
        actorHandle?.assertCurrent('reports');
        setIsLoading(false);
      } catch {
        // The replacement actor receives a fresh modal subtree.
      }
    }
  };

  const handleFileSelect = async (e) => {
    if (importLocked) {
      e.target.value = '';
      return;
    }
    const file = e.target.files[0];
    if (!file) return;
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('inventory');
    } catch {
      e.target.value = '';
      return;
    }

    try {
      actorHandle.assertCurrent('inventory');
    } catch {
      e.target.value = '';
      return;
    }

    if (mountedRef.current) {
      setIsLoading(true);
      setImportLog(null);
      setPendingCsvPreview(null);
    }
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        actorHandle.assertCurrent('inventory');
        const content = evt.target.result;
        const preview = await previewProductCsvImport(content, {
          assertAuthorized: () => actorHandle.assertCurrent('inventory')
        });
        actorHandle.assertCurrent('inventory');
        if (mountedRef.current) {
          setPendingCsv({ content, name: file.name });
          setPendingCsvPreview(preview);
        }
      } catch (error) {
        try {
          actorHandle.assertCurrent('inventory');
          Logger.error(error);
          if (mountedRef.current) showMessageModal(getCatalogImportErrorMessage(error));
        } catch {
          // The actor changed while the import was pending.
        }
      } finally {
        if (mountedRef.current) setIsLoading(false);
        e.target.value = '';
      }
    };

    reader.readAsText(file);
  };

  const confirmCsvImport = async () => {
    if (!pendingCsv || !pendingCsvPreview || importLocked || pendingImportConfirmationRef.current) return;
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('inventory');
    } catch {
      return;
    }
    const summary = pendingCsvPreview.summary;
    const productCount = (summary.create || 0) + (summary.update || 0);
    const confirmationController = new AbortController();
    pendingImportConfirmationRef.current = confirmationController;
    let operation = null;
    let committedResult = null;
    try {
      operation = await beginCatalogImportOperationAfterConfirmation({
        productCount,
        assertAuthorized: () => actorHandle.assertCurrent('inventory'),
        confirm: () => showConfirmModal(
          `Se crearán ${summary.create} productos y se actualizarán ${summary.update}. ${summary.initialInventoryProducts} productos nuevos registrarán inventario inicial en lotes. Si la aplicación se cerró antes del resultado, selecciona el mismo archivo y revisa la nueva vista previa; el inventario inicial no se sumará dos veces. ¿Continuar?`,
          {
            title: 'Confirmar importación de catálogo',
            confirmButtonText: 'Importar datos válidos',
            cancelButtonText: 'Cancelar',
            resolveOnDismiss: true,
            signal: confirmationController.signal
          }
        )
      });
      if (pendingImportConfirmationRef.current === confirmationController) {
        pendingImportConfirmationRef.current = null;
      }
      if (!operation) return;
      operation.update({ phase: 'importing', productCount });
      if (mountedRef.current) setIsLoading(true);
      const result = await processImport(pendingCsv.content, {
        assertAuthorized: () => actorHandle.assertCurrent('inventory'),
        expectedReviewToken: pendingCsvPreview.reviewToken
      });
      committedResult = result;
      actorHandle.assertCurrent('inventory');
      if (mountedRef.current) setImportLog(result);
      await onRefresh?.();
      actorHandle.assertCurrent('inventory');
      if (mountedRef.current) {
        showMessageModal(
          `Importación completada. Nuevos: ${result.importedCount}, actualizados: ${result.updatedCount}, `
          + `duplicados omitidos: ${result.duplicateCount}, rechazados: ${result.summary?.rejected || 0}.`
        );
        setPendingCsv(null);
        setPendingCsvPreview(null);
      }
    } catch (error) {
      try {
        actorHandle.assertCurrent('inventory');
        if (committedResult) {
          if (mountedRef.current) {
            setImportLog(committedResult);
            showMessageModal(
              `La importación se confirmó. No pudimos actualizar la vista del catálogo. `
              + `Nuevos: ${committedResult.importedCount}, actualizados: ${committedResult.updatedCount}. `
              + 'Vuelve a abrir la sección para revisar los productos.'
            );
          }
        } else if (error.message === 'DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN') {
          try {
            const refreshedPreview = await previewProductCsvImport(pendingCsv.content, {
              assertAuthorized: () => actorHandle.assertCurrent('inventory')
            });
            actorHandle.assertCurrent('inventory');
            if (mountedRef.current) {
              setPendingCsvPreview(refreshedPreview);
              showMessageModal('El catálogo cambió. Revisa la vista previa actualizada antes de confirmar de nuevo.');
            }
          } catch (previewError) {
            actorHandle.assertCurrent('inventory');
            Logger.error(previewError);
            if (mountedRef.current) showMessageModal(getCatalogImportErrorMessage(previewError));
          }
        } else {
          Logger.error(error);
          if (mountedRef.current) showMessageModal(getCatalogImportErrorMessage(error));
        }
      } catch {
        // The actor changed while the import was pending.
      }
    } finally {
      if (pendingImportConfirmationRef.current === confirmationController) {
        pendingImportConfirmationRef.current = null;
      }
      operation?.release();
      if (mountedRef.current) setIsLoading(false);
    }
  };

  if (!show || (!allowInventory && !allowSalesExport)) return null;

  return (
    <div className="modal" style={{ display: 'flex', zIndex: 'var(--z-modal-overlay)' }}>
      <div className="modal-content" style={{ maxWidth: '600px' }}>
        <h2 className="modal-title">Gestión Masiva de Datos</h2>

        <div className="tabs-container">
          <button
            className={`tab-btn ${activeTab === 'export' ? 'active' : ''}`}
            onClick={() => setActiveTab('export')}
            disabled={isLoading || importLocked}
          >
            📤 Exportar / Respaldo
          </button>
          {allowInventory && (
            <button
              className={`tab-btn ${activeTab === 'import' ? 'active' : ''}`}
              onClick={() => setActiveTab('import')}
              disabled={isLoading || importLocked}
            >
              📥 Importar CSV
            </button>
          )}
        </div>

        <div style={{ padding: '1rem 0' }}>
          {activeTab === 'export' ? (
            <div style={{ textAlign: 'center' }}>
              {allowInventory && (
                <>
                  <p>Descarga todo tu inventario en un archivo CSV (compatible con Excel).</p>
                  <p style={{ fontSize: '0.9rem', color: '#666' }}>
                    Incluye: Productos, Códigos, Precios, Costos, Stock actual y Configuraciones avanzadas.
                  </p>
                </>
              )}

              <div style={{ marginTop: '2rem', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {allowInventory && (
                  <button className="btn btn-save" onClick={handleExport} disabled={isLoading || importLocked}>
                    {isLoading ? 'Generando...' : '⬇️ Descargar Inventario Completo'}
                  </button>
                )}

                {/* BOTÓN CONDICIONAL: SOLO VISIBLE SI ES FARMACIA */}
                {allowSalesExport && features.hasLabFields && (
                  <div style={{ textAlign: 'left' }}>
                    <button type="button" className="btn btn-secondary" onClick={handleExportPharmacy} disabled={isLoading || importLocked}>
                      Reporte auxiliar de dispensaciones
                    </button>
                    <p style={{ fontSize: '0.875rem', lineHeight: 1.45, opacity: 0.85, margin: '0.5rem 0' }}>
                      Contiene registros disponibles en este dispositivo. No sustituye los libros de control sanitario autorizados ni las recetas originales. No consolida automáticamente otros dispositivos PRO/Nube.
                    </p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div>
              <p>Sube un archivo CSV para revisar cambios en el catálogo antes de importarlo. Existencias nuevas se registran como lotes iniciales; una importación repetida no suma stock otra vez.</p>

              <div style={{ marginBottom: '1.5rem', textAlign: 'center' }}>
                <button className="btn btn-secondary" onClick={handleDownloadTemplate} disabled={!rubro || isLoading || importLocked}>
                  📄 Descargar Plantilla Vacía para Importar
                </button>
                <p style={{ fontSize: '0.8rem', color: '#666', marginTop: '0.5rem' }}>
                  {rubro
                    ? <>Plantilla para: <strong>{rubro}</strong>. Incluye solo las columnas relevantes para tu tipo de negocio.</>
                    : <span style={{ color: '#b91c1c' }}>⚠️ No se detectó un rubro configurado. Ve a Configuración para seleccionar tu tipo de negocio.</span>
                  }
                </p>
              </div>

              {pendingCsvPreview && (
                <div className="data-transfer-preview" role="status">
                  <h3>Revisión de {pendingCsv?.name}</h3>
                  <p>Nuevos: {pendingCsvPreview.summary.create} · Actualizaciones: {pendingCsvPreview.summary.update} · Duplicados: {pendingCsvPreview.summary.duplicates} · Conflictos: {pendingCsvPreview.summary.conflicts} · Rechazados: {pendingCsvPreview.summary.rejected}</p>
                  <p>Categorías nuevas: {pendingCsvPreview.summary.categoriesCreated} · Productos con inventario inicial: {pendingCsvPreview.summary.initialInventoryProducts}</p>
                  {pendingCsvPreview.errors.length > 0 && (
                    <ul>{pendingCsvPreview.errors.map((message, index) => <li key={`${index}-${message}`}>{message}</li>)}</ul>
                  )}
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button type="button" className="btn btn-cancel" onClick={() => { setPendingCsv(null); setPendingCsvPreview(null); }} disabled={isLoading || importLocked}>Cancelar</button>
                    <button type="button" className="btn btn-save" onClick={confirmCsvImport} disabled={isLoading || importLocked || pendingCsvPreview.summary.conflicts > 0 || (pendingCsvPreview.summary.create === 0 && pendingCsvPreview.summary.update === 0)}>
                      Importar datos válidos
                    </button>
                  </div>
                </div>
              )}

              <div style={{
                border: '2px dashed #ccc', padding: '2rem',
                textAlign: 'center', borderRadius: '8px', marginTop: '1rem',
                backgroundColor: 'var(--background-color)'
              }}>
                <label htmlFor="csv-upload" className="btn btn-secondary" style={{ cursor: 'pointer', display: 'inline-block' }}>
                  {isLoading ? 'Procesando...' : '📂 Seleccionar Archivo CSV'}
                </label>
                <input
                  id="csv-upload"
                  type="file"
                  accept=".csv"
                  style={{ display: 'none' }}
                  onChange={handleFileSelect}
                  disabled={isLoading || importLocked}
                />
              </div>

              <div style={{ marginTop: '1rem', fontSize: '0.85rem', color: '#666' }}>
                <p><strong>Nota:</strong> Puedes usar el archivo de exportación como plantilla. Las columnas obligatorias son <code>name</code> y <code>price</code>.</p>
              </div>

              {/* Log de errores */}
              {importLog && importLog.errors.length > 0 && (
                <div style={{
                  marginTop: '1rem', maxHeight: '150px', overflowY: 'auto',
                  backgroundColor: '#fee2e2', padding: '10px', borderRadius: '5px',
                  border: '1px solid #ef4444'
                }}>
                  <h4 style={{ color: '#b91c1c', margin: '0 0 5px 0' }}>⚠️ Advertencias de importación:</h4>
                  <ul style={{ margin: 0, paddingLeft: '20px', color: '#b91c1c' }}>
                    {importLog.errors.map((err, idx) => (
                      <li key={idx}>{err}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1rem', borderTop: '1px solid #eee', paddingTop: '1rem' }}>
          <button className="btn btn-cancel" onClick={dismissModal} disabled={isLoading || importLocked}>Cerrar</button>
        </div>
      </div>
    </div>
  );
}
