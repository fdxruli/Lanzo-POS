import { useEffect, useMemo, useState } from 'react';
import { normalizeLaboratoryNameKey } from '../../../../services/pharmacy/laboratoryCatalog';
import PharmacyLaboratoryManagerModal from './PharmacyLaboratoryManagerModal';

export default function PharmacyLaboratorySelector({
  values, onFieldChange, rows = [], loading = false, catalogError = false, identity = '', contextKey = '', refresh
}) {
  const [query, setQuery] = useState('');
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerIdentity, setManagerIdentity] = useState(identity);
  const [managerContext, setManagerContext] = useState(contextKey);
  const selected = rows.find((row) => row.id === values.laboratoryId || row.clientIds?.includes(values.laboratoryId));
  const queryKey = normalizeLaboratoryNameKey(query);
  const options = useMemo(() => rows.filter((row) => (
    (row.isActive || row.id === selected?.id)
    && (!queryKey || row.nameKey.includes(queryKey) || row.id === selected?.id)
  )), [queryKey, rows, selected?.id]);
  const managerVisible = managerOpen && managerIdentity === identity && managerContext === contextKey;
  const selectionValue = selected?.id || (values.laboratoryId ? '__unavailable__' : (values.laboratory ? '__legacy__' : ''));

  useEffect(() => {
    setQuery('');
    setManagerOpen(false);
    setManagerIdentity(identity);
    setManagerContext(contextKey);
  }, [contextKey, identity]);

  const choose = (row) => {
    onFieldChange('laboratoryId', row?.id || null);
    onFieldChange('laboratory', row?.name || '');
  };

  return <div className="product-form-v2__field pharmacy-laboratory-selector" data-product-form-prevent-submit>
    <div className="pharmacy-laboratory-selector__heading">
      <label htmlFor="product-v2-laboratory-search">Buscar laboratorio</label>
      <button type="button" className="pharmacy-laboratory-selector__manage"
        onClick={() => { setManagerIdentity(identity); setManagerOpen(true); }}>Administrar</button>
    </div>
    <input id="product-v2-laboratory-search" type="search" value={query}
      onChange={(event) => setQuery(event.target.value)} placeholder="Buscar por nombre" />
    <label htmlFor="product-v2-laboratory">Laboratorio</label>
    <select id="product-v2-laboratory" value={selectionValue}
      aria-describedby={catalogError ? 'product-v2-laboratory-status' : undefined}
      onChange={(event) => {
        if (event.target.value === '__legacy__' || event.target.value === '__unavailable__') return;
        choose(rows.find((row) => row.id === event.target.value));
      }}>
      <option value="">Sin laboratorio</option>
      {!selected && values.laboratoryId && <option value="__unavailable__">{values.laboratory || 'Laboratorio guardado'} (conservado; no disponible en este contexto)</option>}
      {!selected && !values.laboratoryId && values.laboratory && <option value="__legacy__">{values.laboratory} (dato anterior)</option>}
      {options.map((row) => <option key={row.id} value={row.id}>{row.name}{!row.isActive ? ' (inactivo)' : ''}</option>)}
    </select>
    {loading && <small id="product-v2-laboratory-status" className="product-form-v2__hint" role="status">Cargando catálogo de laboratorios…</small>}
    {catalogError && <small id="product-v2-laboratory-status" className="product-form-v2__error" role="alert">No se pudo cargar el catálogo de laboratorios. Puedes reintentarlo desde Administrar.</small>}
    {managerVisible && <PharmacyLaboratoryManagerModal
      show={managerVisible}
      identity={identity}
      contextKey={contextKey}
      rows={rows}
      loading={loading}
      catalogError={catalogError}
      refresh={refresh}
      selectedId={selected?.id || values.laboratoryId || null}
      onSelect={choose}
      onClose={() => setManagerOpen(false)}
    />}
  </div>;
}
