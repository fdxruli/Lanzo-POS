import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

const getProductReference = (product) => {
  const values = [];
  if (product?.sku) values.push('SKU ' + product.sku);
  if (product?.barcode) values.push('Código ' + product.barcode);
  if (product?.code && product.code !== product.barcode) values.push('Código ' + product.code);
  return values.join(' · ');
};

export default function BatchProductSearch({
  inputId = 'batch-product-search',
  searchTerm,
  onSearchTermChange,
  onClearSelection,
  showSuggestions,
  onSetShowSuggestions,
  filteredProducts,
  onSelectProduct,
  searchStatus = 'idle',
  onRetrySearch
}) {
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef(null);
  const inputRef = useRef(null);
  const blurTimerRef = useRef(null);
  const listboxId = inputId + '-suggestions';
  const searchActive = Boolean(searchTerm.trim()) && searchStatus !== 'idle';
  const popupVisible = Boolean(showSuggestions && searchActive);
  const activeProduct = activeIndex >= 0 ? filteredProducts[activeIndex] : null;

  useEffect(() => {
    setActiveIndex(-1);
  }, [filteredProducts, searchTerm]);

  useEffect(() => () => {
    if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
  }, []);

  const selectProduct = (product) => {
    if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
    setActiveIndex(-1);
    onSelectProduct(product);
  };

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' && filteredProducts.length > 0) {
      event.preventDefault();
      onSetShowSuggestions(true);
      setActiveIndex((current) => (current + 1) % filteredProducts.length);
    } else if (event.key === 'ArrowUp' && filteredProducts.length > 0) {
      event.preventDefault();
      onSetShowSuggestions(true);
      setActiveIndex((current) => (
        current <= 0 ? filteredProducts.length - 1 : current - 1
      ));
    } else if (event.key === 'Enter' && activeProduct) {
      event.preventDefault();
      selectProduct(activeProduct);
    } else if (event.key === 'Escape' && popupVisible) {
      event.preventDefault();
      onSetShowSuggestions(false);
      setActiveIndex(-1);
    }
  };

  return (
    <div className="product-selector-wrapper" ref={rootRef} onKeyDown={handleKeyDown}>
      <input
        id={inputId}
        ref={inputRef}
        type="text"
        className="form-input product-search-input"
        placeholder="Nombre, código o SKU..."
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={popupVisible}
        aria-controls={listboxId}
        aria-activedescendant={activeProduct ? listboxId + '-option-' + encodeURIComponent(String(activeProduct.id)) : undefined}
        aria-busy={searchStatus === 'loading'}
        value={searchTerm}
        onChange={(event) => {
          onSearchTermChange(event.target.value);
          onSetShowSuggestions(true);
        }}
        onFocus={() => onSetShowSuggestions(true)}
        onBlur={(event) => {
          if (rootRef.current?.contains(event.relatedTarget)) return;
          if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
          blurTimerRef.current = window.setTimeout(() => onSetShowSuggestions(false), 160);
        }}
      />

      {searchTerm && (
        <button
          type="button"
          className="btn-clear-search"
          aria-label="Limpiar búsqueda de producto"
          onClick={() => {
            onClearSelection();
            inputRef.current?.focus();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}

      {popupVisible && (
        <div
          id={listboxId}
          className="product-suggestions-list"
          role={filteredProducts.length > 0 ? 'listbox' : 'region'}
          aria-label="Sugerencias de productos"
        >
          {searchStatus === 'loading' && (
            <p className="batch-search-state" role="status">Buscando productos…</p>
          )}
          {searchStatus === 'error' && (
            <div className="batch-search-state" role="alert">
              <span>No se pudo consultar el catálogo disponible.</span>
              <button type="button" onClick={onRetrySearch}>Reintentar búsqueda</button>
            </div>
          )}
          {searchStatus === 'empty' && (
            <p className="batch-search-state" role="status">
              Sin coincidencias en el catálogo disponible ahora. Si falta un producto de Nube, verifica la sincronización.
            </p>
          )}
          {searchStatus === 'results' && filteredProducts.map((product, index) => {
            const optionId = listboxId + '-option-' + encodeURIComponent(String(product.id));
            const reference = getProductReference(product);
            return (
              <button
                type="button"
                role="option"
                id={optionId}
                key={product.id}
                className="product-suggestion-item"
                aria-selected={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onFocus={() => setActiveIndex(index)}
                onClick={() => selectProduct(product)}
              >
                <span className="suggestion-name">{product.name}</span>
                {reference && <span className="suggestion-meta">{reference}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
