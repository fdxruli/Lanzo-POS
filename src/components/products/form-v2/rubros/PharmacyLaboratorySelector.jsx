import { useEffect, useState, useRef } from 'react';
import { laboratoryRepository } from '../../../../services/pharmacy/laboratoryRepository';
import { normalizeLaboratoryNameKey } from '../../../../services/pharmacy/laboratoryCatalog';
import usePharmacyLaboratoryCatalog from '../../../../hooks/usePharmacyLaboratoryCatalog';

const laboratorySyncState = (row) => {
  if (row.syncStatus === 'conflict' || row.conflictReason) return 'Conflicto de sincronización';
  if (row.pendingOperationId || row.syncStatus === 'pending') return 'Pendiente de sincronización';
  if (row.syncStatus === 'synced') return 'Sincronizado';
  return 'Solo en este dispositivo';
};

export default function PharmacyLaboratorySelector({ values, onFieldChange }) {
  const { rows, refresh: refreshCatalog, error: catalogError, identity } = usePharmacyLaboratoryCatalog();
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  const [editingIdentity, setEditingIdentity] = useState(identity);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setEditingId(null);
    setEditingIdentity(identity);
    setName('');
    setError('');
  }, [identity]);
  const editingIdInCurrentContext = editingIdentity === identity ? editingId : null;
  const selected = rows.find(row => row.id === values.laboratoryId || row.clientIds?.includes(values.laboratoryId));
  const queryKey = normalizeLaboratoryNameKey(query);
  const options = rows.filter(row => (row.isActive || row.id === selected?.id)
    && (!queryKey || row.nameKey.includes(queryKey) || row.id === selected?.id));
  const choose = (row) => {
    onFieldChange('laboratoryId', row?.id || null);
    onFieldChange('laboratory', row?.name || '');
  };
  const mutate = async (action) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
      await refreshCatalog();
    } catch (cause) {
      if (mounted.current) setError(cause?.code === 'PHARMACY_LABORATORY_NAME_CONFLICT'
        ? 'Ya existe un laboratorio con ese nombre.' : 'No se pudo guardar el laboratorio. Revisa los permisos y la sincronización.');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const duplicate = rows.find(row => row.nameKey === normalizeLaboratoryNameKey(name));
  return <div className="product-form-v2__field">
    <label htmlFor="product-v2-laboratory-search">Buscar laboratorio</label>
    <input id="product-v2-laboratory-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Buscar por nombre" />
    <label htmlFor="product-v2-laboratory">Laboratorio</label>
    <select id="product-v2-laboratory" value={selected?.id || (values.laboratory ? '__legacy__' : '')}
      onChange={event => {
        if (event.target.value === '__legacy__') return;
        choose(rows.find(row => row.id === event.target.value));
      }}>
      <option value="">Sin laboratorio</option>
      {!selected && values.laboratory && <option value="__legacy__">{values.laboratory} (dato anterior)</option>}
      {options.map(row => <option key={row.id} value={row.id}>{row.name}{!row.isActive ? ' (inactivo)' : ''}</option>)}
    </select>
    <details>
      <summary>Administrar laboratorios</summary>
      <label htmlFor="product-v2-laboratory-name">{editingIdInCurrentContext ? 'Editar nombre' : 'Nuevo laboratorio'}</label>
      <input id="product-v2-laboratory-name" maxLength={160} value={name} onChange={event => setName(event.target.value)} />
      <button type="button" disabled={busy || !normalizeLaboratoryNameKey(name) || Boolean(editingIdInCurrentContext && duplicate && duplicate.id !== editingIdInCurrentContext)}
        onClick={() => mutate(async () => {
          const isEditing = Boolean(editingIdInCurrentContext);
          const row = isEditing
            ? await laboratoryRepository.update(editingIdInCurrentContext, { name })
            : await laboratoryRepository.create(name);
          if (!mounted.current) return;
          if (!isEditing && !row.isActive) { setError('El laboratorio está inactivo. Reactívalo antes de seleccionarlo.'); return; }
          if (!isEditing) choose(row);
          setName('');
          setEditingId(null);
        })}>{editingIdInCurrentContext ? 'Guardar nombre' : duplicate ? 'Usar existente' : 'Crear laboratorio'}</button>
      {editingIdInCurrentContext && <button type="button" onClick={() => { setEditingId(null); setName(''); }}>Cancelar edición</button>}
      {catalogError && <small role="status">No se pudo cargar el catálogo de laboratorios.</small>}
      {rows.map(row => <div key={row.id}>
        <span>{row.name}{row.isActive ? '' : ' (inactivo)'} · {laboratorySyncState(row)}</span>{' '}
        <button type="button" disabled={busy || Boolean(row.pendingOperationId) || row.syncStatus === 'pending'} onClick={() => { setEditingId(row.id); setEditingIdentity(identity); setName(row.name); }}>Editar</button>{' '}
        <button type="button" disabled={busy || Boolean(row.pendingOperationId) || row.syncStatus === 'pending'}
          onClick={() => mutate(() => laboratoryRepository.update(row.id, { isActive: !row.isActive }))}>{row.isActive ? 'Desactivar' : 'Reactivar'}</button>
      </div>)}
    </details>
    {error && <small role="alert" className="product-form-v2__error">{error}</small>}
  </div>;
}
