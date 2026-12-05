import { useState, useEffect, useMemo, useRef } from 'react';
import { generateID, showConfirmModal } from '../../services/utils';
import './QuickVariantEntry.css';

const emptyVariant = (baseCost, basePrice) => ({ id: generateID('batch'), talla: '', color: '', sku: '', stock: '', cost: baseCost, price: basePrice });

export default function QuickVariantEntry({ basePrice, baseCost, onVariantsChange, initialData = [] }) {
  const [rows, setRows] = useState(() => {
    if (initialData && initialData.length > 0) {
      return initialData;
    }
    return [emptyVariant(baseCost, basePrice)];
  });

  const [quickColor, setQuickColor] = useState('');
  const lastReportedRowsRef = useRef(null);

  // RASTREO DE LOTES ACTIVOS: { 'key-del-boton': [id1, id2, id3] }
  const [activeBatches, setActiveBatches] = useState({});

  const [showAllCategories, setShowAllCategories] = useState(false);

  useEffect(() => {
    if (!initialData?.length || initialData === lastReportedRowsRef.current) return;
    setRows((currentRows) => (currentRows === initialData ? currentRows : initialData));
  }, [initialData]);

  // --- ANÁLISIS EN TIEMPO REAL (DUPLICADOS) ---
  const rowAnalysis = useMemo(() => {
    const seen = new Set();
    const duplicates = new Set();

    rows.forEach(row => {
      const key = `${row.color ? row.color.trim().toLowerCase() : ''}-${row.talla ? row.talla.trim().toLowerCase() : ''}`;
      if (key !== '-' && key !== '' && row.talla && row.color) {
        if (seen.has(key)) {
          duplicates.add(key);
        } else {
          seen.add(key);
        }
      }
    });

    return { duplicates };
  }, [rows]);

  // Sincronización
  useEffect(() => {
    // A changed callback identity must not be treated as changed variant data.
    if (lastReportedRowsRef.current === rows) return;
    lastReportedRowsRef.current = rows;
    onVariantsChange(rows);
  }, [rows, onVariantsChange]);

  // --- CRUD ---
  const updateRow = (id, field, value) => {
    setRows(prev => prev.map(row => {
      if (row.id === id) return { ...row, [field]: value };
      return row;
    }));
  };

  const removeRow = (id) => {
    setRows(prev => {
      const newRows = prev.filter(r => r.id !== id);
      // Si borramos todo manual, dejamos una fila vacía para no romper la UI
      if (newRows.length === 0) {
        return [emptyVariant(baseCost, basePrice)];
      }
      return newRows;
    });
  };

  const addEmptyRow = () => {
    const lastRow = rows[rows.length - 1];
    const defaultColor = lastRow ? lastRow.color : '';
    setRows(prev => [
      ...prev,
      { ...emptyVariant(baseCost, basePrice), color: defaultColor }
    ]);
  };

  // --- LOGICA TOGGLE (MARCAR/DESMARCAR) ---
  const toggleSizeRun = (batchKey, sizesArray) => {
    // Si ya está activo, lo quitamos (UNDO)
    if (activeBatches[batchKey]) {
      const idsToRemove = activeBatches[batchKey];

      setRows(prev => {
        const remaining = prev.filter(row => !idsToRemove.includes(row.id));
        // Si nos quedamos sin filas, restaurar la fila vacía inicial
        if (remaining.length === 0) {
          return [emptyVariant(baseCost, basePrice)];
        }
        return remaining;
      });

      // Quitamos del estado de activos
      setActiveBatches(prev => {
        const next = { ...prev };
        delete next[batchKey];
        return next;
      });

    } else {
      // Si no está activo, lo agregamos
      const newRows = sizesArray.map((size) => ({
        id: generateID('batch'),
        talla: size,
        color: quickColor || '',
        sku: '',
        stock: 1,
        cost: baseCost,
        price: basePrice
      }));

      const newIds = newRows.map(r => r.id);

      setRows(prev => {
        // Si solo hay una fila vacía (estado inicial), la reemplazamos
        if (prev.length === 1 && !prev[0].talla && !prev[0].color) {
          return newRows;
        }
        return [...prev, ...newRows];
      });

      // Marcamos como activo guardando los IDs generados
      setActiveBatches(prev => ({ ...prev, [batchKey]: newIds }));
    }
  };

  const syncColumn = async (field, value) => {
    const confirmed = await showConfirmModal(`¿Aplicar $${value} a todas las variantes?`, {
      title: 'Aplicar a variantes',
      confirmButtonText: 'Si, aplicar',
      cancelButtonText: 'Cancelar'
    });
    if (!confirmed) return;
    setRows(prev => prev.map(r => ({ ...r, [field]: value })));
  };

  // --- CALCULADORA DE MARGEN VISUAL ---
  const getMarginColor = (cost, price) => {
    if (!cost || !price || parseFloat(cost) === 0) return 'var(--ui-text-muted, var(--text-light))';
    const m = ((parseFloat(price) - parseFloat(cost)) / parseFloat(cost)) * 100;
    if (m < 15) return 'var(--ui-text-danger)';
    if (m < 30) return 'var(--ui-text-warning)';
    return 'var(--ui-text-success)';
  };

  const totalStock = rows.reduce((acc, row) => acc + (parseFloat(row.stock) || 0), 0);

  // Helper para estilo de botón activo
  const getBtnStyle = (key) => activeBatches[key]
    ? { backgroundColor: 'var(--ui-bg-info-soft)', color: 'var(--ui-text-info)', borderColor: 'var(--ui-border-info)' }
    : {};

  return (
    <div className="quick-variant-container" data-product-form-prevent-submit>

      {/* HEADER & TOOLS */}
      <div className="qv-header">
        <div className="qv-heading-row">
          <h4 className="qv-title">
            Variantes y tallas
            <span className="qv-badge">
              Total pzas: {totalStock}
            </span>
          </h4>
        </div>

        {/* TOOLBAR */}
        <div className="qv-toolbar">

          {/* SECCIÓN 1: CONFIGURACIÓN BÁSICA (Color) */}
          <div className="qv-input-group">
            <span className="qv-label">Color lote:</span>
            <input
              type="text"
              className="qv-color-input"
              aria-label="Color para las nuevas tallas"
              placeholder="Ej: Negro"
              value={quickColor}
              onChange={(e) => setQuickColor(e.target.value)}
            />
          </div>

          {/* SECCIÓN 2: BOTONERAS DE TALLAS */}
          <div className="qv-size-tools">

            <div className="qv-button-group">
              <small className="qv-group-label">Camisas/Blusas:</small>
              <button type="button" className="qv-size-button" style={getBtnStyle('top-xs')} onClick={() => toggleSizeRun('top-xs', ['XS', 'S', 'M', 'L'])}>XS - L</button>
              <button type="button" className="qv-size-button" style={getBtnStyle('top-s')} onClick={() => toggleSizeRun('top-s', ['S', 'M', 'L', 'XL'])}>S - XL</button>
              <button type="button" className="qv-size-button" style={getBtnStyle('top-m')} onClick={() => toggleSizeRun('top-m', ['M', 'L', 'XL', '2XL'])}>M - 2XL</button>
              <button type="button" className="qv-size-button" style={getBtnStyle('top-plus')} onClick={() => toggleSizeRun('top-plus', ['XL', '2XL', '3XL', '4XL'])}>Plus</button>
            </div>

            <button
              type="button"
              className="qv-toggle-categories"
              onClick={() => setShowAllCategories(!showAllCategories)}
            >
              {showAllCategories ? 'Ocultar otras categorías' : 'Ver pantalones, niños y calzado'}
            </button>

            {/* ÁREA COLAPSABLE */}
            {showAllCategories && (
              <div className="qv-collapsible-area">
                {/* BOTTOMS / JEANS HOMBRE */}
                <div className="qv-button-group">
                  <small className="qv-group-label">Hombre:</small>
                  <button type="button" className="qv-size-button" style={getBtnStyle('man-28')} onClick={() => toggleSizeRun('man-28', ['28', '30', '32', '34'])}>28-34</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('man-30')} onClick={() => toggleSizeRun('man-30', ['30', '32', '34', '36', '38'])}>30-38</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('man-32')} onClick={() => toggleSizeRun('man-32', ['32', '34', '36', '38', '40'])}>32-40</button>
                </div>

                {/* BOTTOMS / JEANS DAMA */}
                <div className="qv-button-group">
                  <small className="qv-group-label">Dama:</small>
                  <button type="button" className="qv-size-button" style={getBtnStyle('lady-3')} onClick={() => toggleSizeRun('lady-3', ['3', '5', '7', '9', '11'])}>3-11</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('lady-5')} onClick={() => toggleSizeRun('lady-5', ['5', '7', '9', '11', '13'])}>5-13</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('lady-7')} onClick={() => toggleSizeRun('lady-7', ['7', '9', '11', '13', '15'])}>7-15</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('uni')} onClick={() => toggleSizeRun('uni', ['UNITALLA'])}>Unitalla</button>
                </div>

                {/* NIÑOS */}
                <div className="qv-button-group">
                  <small className="qv-group-label">Niños:</small>
                  <button type="button" className="qv-size-button" style={getBtnStyle('kids-baby')} onClick={() => toggleSizeRun('kids-baby', ['3M', '6M', '9M', '12M', '18M', '24M'])}>Bebés</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('kids-todd')} onClick={() => toggleSizeRun('kids-todd', ['2', '4', '6', '8', '10'])}>2-10 Años</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('kids-teen')} onClick={() => toggleSizeRun('kids-teen', ['10', '12', '14', '16'])}>Junior</button>
                </div>

                {/* CALZADO */}
                <div className="qv-button-group">
                  <small className="qv-group-label">Calzado:</small>
                  <button type="button" className="qv-size-button" style={getBtnStyle('shoe-w')} onClick={() => toggleSizeRun('shoe-w', ['22', '23', '24', '25', '26'])}>22-26</button>
                  <button type="button" className="qv-size-button" style={getBtnStyle('shoe-m')} onClick={() => toggleSizeRun('shoe-m', ['25', '26', '27', '28', '29'])}>25-29</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="qv-bulk-actions" role="group" aria-label="Aplicar valores base a todas las variantes">
        <span>Aplicar valores base:</span>
        <button type="button" className="qv-icon-button qv-icon-button--sync" onClick={() => syncColumn('cost', baseCost)}>
          Costo base
        </button>
        <button type="button" className="qv-icon-button qv-icon-button--sync" onClick={() => syncColumn('price', basePrice)}>
          Precio base
        </button>
      </div>

      {/* TABLA SCROLLEABLE */}
      <div className="qv-table-wrapper">
        <table className="qv-table" aria-label="Variantes de talla y color">
          <thead>
            <tr>
              <th scope="col">Color *</th>
              <th scope="col">Talla *</th>
              <th scope="col" style={{ width: '80px' }}>Stock</th>
              <th style={{ minWidth: '100px' }}>
                Costo
                <button type="button" className="qv-icon-button qv-icon-button--sync" onClick={() => syncColumn('cost', baseCost)} title="Aplicar Costo Base a todos">Base</button>
              </th>
              <th style={{ minWidth: '100px' }}>
                Precio
                <button type="button" className="qv-icon-button qv-icon-button--sync" onClick={() => syncColumn('price', basePrice)} title="Aplicar Precio Base a todos">Base</button>
              </th>
              <th scope="col">SKU (auto al guardar)</th>
              <th scope="col" style={{ width: '40px' }}>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => {
              const key = `${row.color ? row.color.trim().toLowerCase() : ''}-${row.talla ? row.talla.trim().toLowerCase() : ''}`;
              const isDuplicate = key !== '-' && rowAnalysis.duplicates.has(key);

              return (
                <tr key={row.id} className={isDuplicate ? 'qv-row-duplicate' : ''}>
                  {/* COLOR */}
                  <td className="qv-cell" data-label="Color">
                    <input
                      type="text"
                      className="qv-input"
                      aria-label={`Color de la variante ${rowIndex + 1}`}
                      placeholder="Color"
                      value={row.color}
                      onChange={(e) => updateRow(row.id, 'color', e.target.value)}
                      style={!row.color ? { borderColor: 'var(--ui-border-danger)' } : {}}
                    />
                    {isDuplicate && <div className="qv-inline-warning" role="alert">Combinación duplicada</div>}
                  </td>

                  {/* TALLA */}
                  <td className="qv-cell" data-label="Talla">
                    <input
                      type="text"
                      className="qv-input"
                      aria-label={`Talla de la variante ${rowIndex + 1}`}
                      placeholder="Talla"
                      value={row.talla}
                      onChange={(e) => updateRow(row.id, 'talla', e.target.value)}
                      style={!row.talla ? { borderColor: 'var(--ui-border-danger)' } : {}}
                    />
                  </td>

                  {/* STOCK */}
                  <td className="qv-cell" data-label="Stock">
                    <input
                      type="number"
                      className="qv-input"
                      aria-label={`Existencias de la variante ${rowIndex + 1}`}
                      placeholder="0"
                      value={row.stock}
                      min="0"
                      onChange={(e) => updateRow(row.id, 'stock', e.target.value)}
                      readOnly={Boolean(row.isExistingVariant)}
                      style={{ textAlign: 'center', fontWeight: 'bold', color: row.stock > 0 ? 'var(--ui-text-success)' : 'var(--ui-text-muted)' }}
                    />
                  </td>

                  {/* COSTO */}
                  <td className="qv-cell" data-label="Costo">
                    <input
                      type="number"
                      className="qv-input"
                      aria-label={`Costo de la variante ${rowIndex + 1}`}
                      value={row.cost}
                      onChange={(e) => updateRow(row.id, 'cost', e.target.value)}
                    />
                  </td>

                  {/* PRECIO CON INDICADOR DE MARGEN */}
                  <td className="qv-cell" data-label="Precio" style={{ position: 'relative' }}>
                    <input
                      type="number"
                      className="qv-input"
                      aria-label={`Precio de la variante ${rowIndex + 1}`}
                      value={row.price}
                      onChange={(e) => updateRow(row.id, 'price', e.target.value)}
                      style={{ fontWeight: 'bold' }}
                    />
                    <span className="qv-margin-indicator" aria-hidden="true" style={{ backgroundColor: getMarginColor(row.cost, row.price) }} />
                  </td>

                  {/* SKU */}
                  <td className="qv-cell" data-label="SKU">
                    <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                      <input
                        type="text"
                        className="qv-input"
                        aria-label={`SKU de la variante ${rowIndex + 1}`}
                        placeholder="Auto al guardar"
                        value={row.sku}
                        onChange={(e) => updateRow(row.id, 'sku', e.target.value)}
                        style={{ fontSize: '0.75rem', color: 'var(--ui-text-muted)' }}
                      />
                    </div>
                  </td>

                  {/* DELETE */}
                  <td className="qv-cell" data-label="Acciones" style={{ textAlign: 'center' }}>
                    <button type="button" className="qv-icon-button qv-icon-button--delete" onClick={() => removeRow(row.id)} aria-label={`Eliminar variante ${rowIndex + 1}`}>×</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <button
        type="button"
        className="qv-add-row"
        onClick={addEmptyRow}
      >
        + Agregar variante manual
      </button>
    </div>
  );
}
