import { useEffect, useRef, useState } from 'react';
import { Download, FileSpreadsheet, PackageOpen, Upload, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { showConfirmModal } from '../../services/utils';
import {
  BACKUP_DATA_CATEGORIES,
  BACKUP_TABLE_NAMES
} from '../../services/backup/backupScope';
import {
  PORTABLE_TRANSFER_TABLES,
  downloadPortableDataPackage,
  downloadPortableTableCsv,
  previewCatalogTransfer,
  importCatalogTransfer
} from '../../services/backup/portableDataTransfer';
import { beginCatalogImportOperationAfterConfirmation } from '../../services/backup/catalogImportOperation';
import { getCatalogImportErrorMessage } from '../../services/backup/catalogImportErrors';
import { useCatalogImportOperation } from '../../hooks/useCatalogImportOperation';
import './DataPortabilitySettings.css';

const CATEGORY_LABELS = {
  catalog: 'Productos, categorías, ingredientes e imágenes',
  inventory: 'Existencias, lotes, mermas y movimientos de inventario',
  customers: 'Clientes, fiados, abonos y saldos',
  sales: 'Ventas, partidas y cancelaciones',
  layaways: 'Apartados y sus pagos',
  cash: 'Cajas, sesiones y movimientos',
  deletedRecords: 'Registros eliminados',
  sequences: 'Folio de venta'
};

const TABLE_LABELS = {
  menu: 'Productos', categories: 'Categorías', ingredients: 'Ingredientes', active_ingredients: 'Principios activos', laboratories: 'Laboratorios', images: 'Imágenes',
  product_batches: 'Lotes', customers: 'Clientes', sales: 'Ventas', customer_ledger: 'Fiados y abonos',
  layaways: 'Apartados', cajas: 'Sesiones de caja', movimientos_caja: 'Movimientos de caja',
  waste_logs: 'Mermas', inventory_events: 'Movimientos de inventario', deleted_menu: 'Productos eliminados',
  deleted_customers: 'Clientes eliminados', deleted_sales: 'Ventas eliminadas',
  deleted_categories: 'Categorías eliminadas', sequences: 'Secuencias'
};

const MAX_TRANSFER_FILE_BYTES = 64 * 1024 * 1024;

const getSelectedTables = (selectedCategories) => (
  [...new Set(selectedCategories.flatMap((category) => BACKUP_DATA_CATEGORIES[category] || []))]
);

function SummaryList({ summary }) {
  if (!summary) return null;
  const rows = [
    ['Categorías', summary.categories],
    ['Productos', summary.products],
    ['Clientes', summary.customers],
    ['Imágenes', summary.images],
    ['Ingredientes', summary.ingredients],
    ...(summary.laboratories ? [['Laboratorios', summary.laboratories]] : [])
  ];
  return (
    <dl className="data-portability-summary">
      {rows.map(([label, group]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            {group?.create || 0} nuevos
            {group?.reuse ? ` · ${group.reuse} reutilizados` : ''}
            {group?.update ? ` · ${group.update} actualizables` : ''}
            {group?.duplicates ? ` · ${group.duplicates} duplicados` : ''}
            {group?.conflicts ? ` · ${group.conflicts} conflictos` : ''}
          </dd>
        </div>
      ))}
      <div><dt>Rechazados</dt><dd>{summary.rejected || 0}</dd></div>
    </dl>
  );
}

export default function DataPortabilitySettings({ isAdmin, captureSettingsAction }) {
  const inputRef = useRef(null);
  const [selectedCategories, setSelectedCategories] = useState(Object.keys(BACKUP_DATA_CATEGORIES));
  const [csvTable, setCsvTable] = useState('menu');
  const [transferFile, setTransferFile] = useState(null);
  const [transferBundle, setTransferBundle] = useState(null);
  const [transferPreview, setTransferPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  const pendingImportConfirmationRef = useRef(null);
  const catalogImportOperation = useCatalogImportOperation();
  const importLocked = Boolean(catalogImportOperation);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingImportConfirmationRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!isAdmin) pendingImportConfirmationRef.current?.abort();
  }, [isAdmin]);

  const setBusyIfMounted = (value) => { if (mountedRef.current) setBusy(value); };
  const setErrorIfMounted = (value) => { if (mountedRef.current) setError(value); };

  if (!isAdmin) return null;

  const runGuarded = async (permission, action, successMessage = '') => {
    let actorHandle;
    try {
      actorHandle = captureSettingsAction(permission, { adminOnly: true });
      actorHandle.assertCurrent(permission);
      setBusyIfMounted(true);
      setErrorIfMounted('');
      const result = await action(() => actorHandle.assertCurrent(permission));
      actorHandle.assertCurrent(permission);
      if (successMessage && mountedRef.current) toast.success(successMessage);
      return result;
    } catch (actionError) {
      try {
        actorHandle?.assertCurrent(permission);
        const message = actionError.userMessage || getCatalogImportErrorMessage(actionError);
        setErrorIfMounted(message);
        if (mountedRef.current) toast.error(message);
      } catch {
        // An actor that lost authority cannot report or continue the old action.
      }
      return null;
    } finally {
      setBusyIfMounted(false);
    }
  };

  const exportJson = async () => {
    const tableNames = getSelectedTables(selectedCategories);
    if (tableNames.length === 0) {
      setErrorIfMounted('Selecciona al menos una categoría de información.');
      return;
    }
    const result = await runGuarded('settings_data', (assertAuthorized) => downloadPortableDataPackage({
      tableNames,
      assertAuthorized
    }));
    if (!result) return;
    if (result.coverage?.status === 'partial') {
      const excluded = Number(result.coverage?.sales?.excludedLocalSales) || 0;
      toast(`Exportación JSON descargada con cobertura parcial de ventas.${excluded > 0 ? ` ${excluded} registros locales sin autorización verificable fueron excluidos.` : ' Cloud no autorizó la lectura completa de ventas.'}`, {
        icon: '⚠️',
        duration: 7_000
      });
      return;
    }
    toast.success('Exportación JSON descargada. Este archivo no está cifrado.');
  };

  const exportCsv = () => runGuarded('settings_data', (assertAuthorized) => (
    downloadPortableTableCsv(csvTable, { assertAuthorized })
  ), ['active_ingredients', 'laboratories'].includes(csvTable)
    ? `${TABLE_LABELS[csvTable]} descargados en CSV.`
    : (TABLE_LABELS[csvTable] ? `${TABLE_LABELS[csvTable]} descargado en CSV.` : 'Tabla descargada en CSV.'));

  const selectTransferFile = async (event) => {
    const file = event.target.files?.[0] || null;
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_TRANSFER_FILE_BYTES) {
      setErrorIfMounted('El paquete supera 64 MiB. Divide la exportación y vuelve a intentarlo.');
      setTransferFile(null);
      setTransferBundle(null);
      setTransferPreview(null);
      return;
    }
    setTransferFile(file);
    setTransferBundle(null);
    setTransferPreview(null);
    await runGuarded('inventory', async (assertAuthorized) => {
      const text = await file.text();
      assertAuthorized();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('El archivo no contiene JSON válido.');
      }
      const preview = await previewCatalogTransfer(parsed, { assertAuthorized });
      setTransferBundle(parsed);
      setTransferPreview(preview);
      return preview;
    });
  };

  const confirmTransfer = async () => {
    if (!transferBundle || !transferPreview || importLocked || pendingImportConfirmationRef.current) return;
    const hasBlockedRows = transferPreview.conflicts.length > 0 || transferPreview.errors.length > 0;
    if (hasBlockedRows) return;
    let actorHandle;
    try {
      actorHandle = captureSettingsAction('inventory', { adminOnly: true });
    } catch {
      return;
    }
    const summary = transferPreview.summary;
    const productCount = (summary.products.create || 0) + (summary.products.update || 0);
    const confirmationController = new AbortController();
    pendingImportConfirmationRef.current = confirmationController;
    let operation = null;
    try {
      operation = await beginCatalogImportOperationAfterConfirmation({
        productCount,
        assertAuthorized: () => actorHandle.assertCurrent('inventory'),
        confirm: () => showConfirmModal(
          `Se agregarán ${summary.products.create} productos y se actualizarán ${summary.products.update || 0}. También se transferirán ${summary.categories.create} categorías, ${summary.customers.create} clientes y sus datos maestros compatibles. No se trasladan existencias, costos ni movimientos financieros. ¿Continuar?`,
          {
            title: 'Transferir catálogo a este negocio',
            confirmButtonText: 'Transferir catálogo',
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
      const result = await runGuarded('inventory', async (assertAuthorized) => {
        try {
          return await importCatalogTransfer(transferBundle, transferPreview, { assertAuthorized });
        } catch (importError) {
          if (importError.message === 'DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN') {
            const refreshedPreview = await previewCatalogTransfer(transferBundle, { assertAuthorized });
            if (mountedRef.current) setTransferPreview(refreshedPreview);
            importError.userMessage = getCatalogImportErrorMessage(importError);
          }
          throw importError;
        }
      });
      if (result && mountedRef.current) {
        setTransferFile(null);
        setTransferBundle(null);
        setTransferPreview(null);
        toast.success(
          `Catálogo transferido. Nuevos: ${result.imported.products}; actualizados: ${result.imported.productsUpdated}; `
          + `duplicados omitidos: ${result.skippedDuplicates.products}; rechazados: ${result.summary?.rejected || 0}.`
        );
      }
    } catch (actionError) {
      try {
        actorHandle.assertCurrent('inventory');
        const message = getCatalogImportErrorMessage(actionError);
        setErrorIfMounted(message);
        if (mountedRef.current) toast.error(message);
      } catch {
        // Do not report an outcome to a replaced actor or tenant.
      }
    } finally {
      if (pendingImportConfirmationRef.current === confirmationController) {
        pendingImportConfirmationRef.current = null;
      }
      operation?.release();
    }
  };

  const toggleCategory = (category) => {
    setSelectedCategories((current) => current.includes(category)
      ? current.filter((item) => item !== category)
      : [...current, category]);
  };

  return (
    <section className="data-portability-settings backup-settings-card">
      <div className="backup-settings-card__heading">
        <span className="backup-card-icon" aria-hidden="true"><FileSpreadsheet size={19} /></span>
        <div>
          <span className="backup-card-eyebrow">Información comercial</span>
          <h4>Exportar y transferir datos</h4>
          <p>Descarga tus registros o reutiliza el catálogo en otra licencia. Para recuperar un negocio utiliza el respaldo cifrado.</p>
        </div>
      </div>

      <p className="data-portability-warning" role="note">
        <strong>Exportaciones sin cifrar.</strong> Los CSV y JSON pueden contener datos personales. Consérvalos en privado.
      </p>

      <div className="data-portability-csv">
        <label htmlFor="portable-csv-table">Exportar una tabla como CSV</label>
        <div>
          <select id="portable-csv-table" value={csvTable} onChange={(event) => setCsvTable(event.target.value)} disabled={busy || importLocked}>
            {BACKUP_TABLE_NAMES.map((tableName) => <option key={tableName} value={tableName}>{TABLE_LABELS[tableName] || tableName}</option>)}
          </select>
          <button type="button" className="btn btn-secondary" onClick={exportCsv} disabled={busy || importLocked}>
            <FileSpreadsheet size={17} /> Descargar CSV
          </button>
        </div>
      </div>

      <details className="data-portability-expand">
        <summary>
          <Download size={17} aria-hidden="true" />
          <span><strong>Exportar varias categorías</strong><small>Archivo JSON con los datos seleccionados</small></span>
        </summary>
        <div className="data-portability-expand__body">
      <fieldset className="data-portability-fieldset" aria-label="Categorías de datos para exportar" disabled={busy || importLocked}>
        <p>Selecciona las categorías que necesitas. El archivo contiene datos de consulta, no un respaldo recuperable.</p>
        <div className="data-portability-categories">
          {Object.entries(CATEGORY_LABELS).map(([category, label]) => (
            <label key={category}>
              <input
                type="checkbox"
                checked={selectedCategories.includes(category)}
                onChange={() => toggleCategory(category)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <button type="button" className="btn btn-secondary" onClick={exportJson} disabled={busy || importLocked || selectedCategories.length === 0}>
          {busy ? <Loader2 size={17} className="animate-spin" /> : <Download size={17} />}
          Descargar datos seleccionados
        </button>
      </fieldset>
        </div>
      </details>

      <details className="data-portability-expand">
        <summary>
          <PackageOpen size={17} aria-hidden="true" />
          <span><strong>Transferir catálogo a otra licencia</strong><small>Productos, clientes e ingredientes, sin saldos ni existencias</small></span>
        </summary>
        <div className="data-portability-expand__body">
      <fieldset className="data-portability-fieldset" aria-label="Herramientas para transferir catálogo" disabled={busy || importLocked}>

        <p>El paquete incluye categorías, productos, clientes básicos, imágenes e ingredientes. Los atributos de variantes compatibles se conservan con existencia cero. No incluye stock, costos, lotes, saldos, ventas ni movimientos financieros.</p>
        <button type="button" className="btn btn-secondary" onClick={() => runGuarded('settings_data', (assertAuthorized) => downloadPortableDataPackage({
          transferOnly: true,
          tableNames: PORTABLE_TRANSFER_TABLES,
          assertAuthorized
        }), 'Paquete de catálogo descargado sin existencias ni historial financiero.') } disabled={busy || importLocked}>
          <Download size={17} /> Descargar paquete de catálogo
        </button>
        <div className="data-portability-import">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => inputRef.current?.click()}
            disabled={busy || importLocked}
          >
            <Upload size={17} /> Seleccionar paquete de catálogo
          </button>
          <input
            ref={inputRef}
            id="portable-transfer-file"
            type="file"
            aria-label="Archivo de catálogo a transferir"
            accept=".json,.lanzo.json,application/json"
            onChange={selectTransferFile}
            disabled={busy || importLocked}
          />
          {transferFile && <span>{transferFile.name}</span>}
        </div>
        {transferPreview && (
          <div className="data-portability-preview" role="status">
            <strong>Revisión previa</strong>
            <SummaryList summary={transferPreview.summary} />
            <p>Los registros ya transferidos aparecerán en esta revisión. Si la aplicación se cerró antes del resultado, selecciona el mismo paquete y revisa de nuevo; la transferencia conserva sus identificadores deterministas.</p>
            {transferPreview.conflicts.length > 0 && (
              <div className="data-portability-problems"><strong>Conflictos que debes resolver:</strong><ul>{transferPreview.conflicts.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>
            )}
            {transferPreview.errors.length > 0 && (
              <div className="data-portability-problems"><strong>Datos que se rechazaron:</strong><ul>{transferPreview.errors.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>
            )}
            <button type="button" className="btn btn-primary" onClick={confirmTransfer} disabled={busy || importLocked || transferPreview.conflicts.length > 0 || transferPreview.errors.length > 0}>
              Transferir catálogo
            </button>
          </div>
        )}
      </fieldset>
        </div>
      </details>
      {error && <p className="backup-settings-error" role="alert">{error}</p>}
      <p className="data-portability-limit">Los archivos JSON se procesan en el navegador. Para evitar un uso excesivo de memoria, la importación de paquetes está limitada a 64 MiB.</p>
    </section>
  );
}
