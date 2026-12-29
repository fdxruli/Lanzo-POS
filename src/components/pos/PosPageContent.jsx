import { CHECKOUT_PROJECTION_APPLIED_EVENT, isCommerciallyParkedCheckout, countCommercialOrders, isDirectCheckoutDraft, isForeignDirectCheckoutReview } from '../../services/financial/checkoutAttemptRecovery';
// src/components/pos/PosPageContent.jsx
import PropTypes from 'prop-types';
import ProductMenu from './ProductMenu';
import OrderSummary from './OrderSummary';
import MobilePosCart from './MobilePosCart';
import PosModals from './PosModals';
import PosToast from './PosToast';
import PosFloatingBar from './PosFloatingBar';
import OrderTabs from './OrderTabs';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { usePhysicalBarcodeScanner } from '../../hooks/scanner/usePhysicalBarcodeScanner';
import { resolveWithCacheResult } from '../../services/barcodeCache';
import { playBeep, playErrorBeep } from '../../services/audioBeep';
import { lazy, Suspense, useCallback, useRef, useState, useEffect, useSyncExternalStore } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { ENABLE_CLOUD_SALE_CANCELLATIONS, getLicenseKeyFromDetails, isCloudSalesCancellationEnabled, isCloudSalesInventoryEnabled } from '../../services/sync/syncConstants';
import { showMessageModal } from '../../services/utils';
import { clearRestaurantSplitDraft } from '../../services/sales/restaurantSplitDraft';
import { isRestaurantCloudTableShadow } from '../../services/restaurant/restaurantCloudTableGuards';
import './RestaurantCloudStatus.css';

const EcommercePosConversionPanel = lazy(() => import('./EcommercePosConversionPanel'));

// Includes catalog-owned dialogs and the global message dialog, whose state
// does not live in ui.activeModal. These layers are mounted only while open.
const hasBlockingScannerDialog = () => Boolean(
    document.querySelector('[role="dialog"], [aria-modal="true"], .ui-modal, .modal')
);
const isPosSearchCaptureTarget = (target) => target?.dataset?.posPhysicalCapture === 'true';
const getPosActorContextIdentity = () => {
    const state = actorRuntimeController.getState();
    return [state.status, state.actorKey, state.sessionId, state.generation, state.deviceRef,
        state.tenant?.opaqueId, state.tenant?.databaseName, state.tenant?.generation].join('|');
};

const ActiveOrderControls = ({ directRecoveryOnly }) => {
    const activeOrders = useActiveOrders((state) => state.activeOrders);
    const currentOrderId = useActiveOrders((state) => state.currentOrderId);
    const createOrder = useActiveOrders((state) => state.createOrder);
    const switchOrder = useActiveOrders((state) => state.switchOrder);
    const inventoryConflictNotice = useActiveOrders((state) => state.inventoryConflictNotice);
    const dismissInventoryConflictNotice = useActiveOrders((state) => state.dismissInventoryConflictNotice);
    const openInventoryConflictSource = useActiveOrders((state) => state.openInventoryConflictSource);
    const cancelOrder = useActiveOrders((state) => state.cancelOrder);
    const enableMultipleOrders = useAppStore((state) => state.enableMultipleOrders);
    const [isPausing, setIsPausing] = useState(false);
    const actorKey = useSyncExternalStore(actorRuntimeController.subscribe, () => actorRuntimeController.getState().actorKey);
    const orders = Array.from(activeOrders.values()).filter(order => !isForeignDirectCheckoutReview(order, actorKey));
    const hasPendingReview = orders.some(isCommerciallyParkedCheckout);
    const commercialCount = countCommercialOrders(activeOrders);
    const canCreateOrder = commercialCount === 0 || (enableMultipleOrders && !directRecoveryOnly && commercialCount < 10);
    const shouldShowOrderTabs = hasPendingReview || orders.length > 1 || (orders.length >= 1 && enableMultipleOrders);

    if (directRecoveryOnly && !hasPendingReview) return null;
    const visibleOrders = new Map((directRecoveryOnly ? orders.filter(isDirectCheckoutDraft) : orders).map(order => [order.id, order]));
    const handleCreateOrder = (name) => createOrder(null, directRecoveryOnly ? null : name || null);
    const handleDeleteOrder = async (id) => {
        try {
            setIsPausing(true);
            const result = await cancelOrder(id);
            if (result?.success) clearRestaurantSplitDraft(id);
        } catch (error) {
            console.error('Error eliminando orden:', error);
            showMessageModal(error.message || 'Error al eliminar la orden', null, { type: 'error' });
        } finally {
            setIsPausing(false);
        }
    };

    return (
        <>
            {orders.length === 0 && (
                <div style={{ padding: '12px', background: '#fff3cd', color: '#856404', textAlign: 'center' }}>
                    <span>No hay órdenes activas.</span>
                    <button type="button" onClick={() => handleCreateOrder()} style={{ marginLeft: '12px', padding: '4px 12px', background: 'var(--primary-color, #2e7d32)', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
                        + Crear Orden
                    </button>
                </div>
            )}

            {shouldShowOrderTabs && (
                <OrderTabs
                    activeOrders={visibleOrders}
                    currentOrderId={currentOrderId}
                    isPausing={isPausing}
                    canCreateOrder={canCreateOrder}
                    onSwitchOrder={switchOrder}
                    inventoryConflictNotice={inventoryConflictNotice?.orderId === currentOrderId
                        ? inventoryConflictNotice : null}
                    onDismissInventoryNotice={dismissInventoryConflictNotice}
                    onOpenInventorySource={openInventoryConflictSource}
                    onCreateOrder={handleCreateOrder}
                    onDeleteOrder={directRecoveryOnly ? undefined : handleDeleteOrder}
                />
            )}
        </>
    );
};

const getOnlineStatus = () => globalThis.navigator?.onLine !== false;
const subscribeToConnectivity = (notify) => {
    window.addEventListener('online', notify);
    window.addEventListener('offline', notify);
    return () => {
        window.removeEventListener('online', notify);
        window.removeEventListener('offline', notify);
    };
};

const PosPageContent = ({ data, ui, actions, features }) => {
    const paymentModalOwner = data.paymentModalOwner;
    const licenseDetails = useAppStore(state => state.licenseDetails);
    const online = useSyncExternalStore(subscribeToConnectivity, getOnlineStatus, getOnlineStatus);
    const actorContextIdentity = useSyncExternalStore(actorRuntimeController.subscribe,
        getPosActorContextIdentity, getPosActorContextIdentity);
    const createOrder = useActiveOrders((state) => state.createOrder);
    const loadOrdersFromDB = useActiveOrders((state) => state.loadOrdersFromDB);
    const addMultipleScannedProducts = useActiveOrders((state) => state.addMultipleScannedProducts);
    const isCurrentOrderLocked = useActiveOrders((state) => Boolean(state.isCurrentOrderLocked));
    const currentOrder = useActiveOrders((state) => (
        state.currentOrderId
            ? state.activeOrders.get(state.currentOrderId) || null
            : null
    ));
    const [isInitializing, setIsInitializing] = useState(true);
    const [checkoutRecoveryNotice, setCheckoutRecoveryNotice] = useState(null);
    const recoverInterruptedCheckoutsRef = useRef(actions.recoverInterruptedCheckouts);
    recoverInterruptedCheckoutsRef.current = actions.recoverInterruptedCheckouts;
    const isEcommerceDraft = currentOrder?.origin === 'ecommerce';
    const isRemoteTableReview = isRestaurantCloudTableShadow(currentOrder);
    const allowMixed = features?.isPharmacyBusiness
        && import.meta.env.VITE_ENABLE_CLOUD_CASHIER_SALES === 'true'
        && currentOrder?.orderType !== 'table'
        && !isRemoteTableReview
        && data.isCloudCash
        && !data.isCloudCashReadOnly
        && getLicenseKeyFromDetails(licenseDetails)
        && ENABLE_CLOUD_SALE_CANCELLATIONS
        && isCloudSalesCancellationEnabled(licenseDetails)
        && isCloudSalesInventoryEnabled(licenseDetails)
        && online;
    const physicalScannerEnabled = Boolean(
        !isInitializing
        && currentOrder
        && !isRemoteTableReview
        && !isCurrentOrderLocked
        && !currentOrder.isLockedForCheckout
        && !ui.activeModal
        && !ui.isMobileCartOpen
    );
    const physicalScannerEnabledRef = useRef(false);
    const activeOrderIdRef = useRef(null);
    const scannerContextRef = useRef(0);
    physicalScannerEnabledRef.current = physicalScannerEnabled;
    activeOrderIdRef.current = currentOrder?.id || null;

    useEffect(() => {
        physicalScannerEnabledRef.current = physicalScannerEnabled;
        return () => {
            physicalScannerEnabledRef.current = false;
            scannerContextRef.current += 1;
        };
    }, [physicalScannerEnabled, currentOrder?.id]);

    const handlePhysicalScan = useCallback(async (scanEvent) => {
        if (!physicalScannerEnabledRef.current) return;
        const orderIdAtScan = activeOrderIdRef.current;
        const contextAtScan = scannerContextRef.current;
        const isScanCurrent = () => {
            const state = useActiveOrders.getState();
            const order = state.activeOrders.get(orderIdAtScan);
            return physicalScannerEnabledRef.current
                && scannerContextRef.current === contextAtScan
                && state.currentOrderId === orderIdAtScan
                && order && !state.isCurrentOrderLocked && !order.isLockedForCheckout
                && !isRestaurantCloudTableShadow(order)
                && !hasBlockingScannerDialog();
        };
        if (!isScanCurrent()) return;

        let resolution;
        try {
            resolution = await resolveWithCacheResult(scanEvent.code);
        } catch {
            if (!isScanCurrent()) return;
            void playErrorBeep();
            showMessageModal('No se pudo consultar el catálogo.', null, { type: 'error', duration: 1500 });
            return;
        }

        if (!isScanCurrent()) return;

        if (resolution.status !== 'RESOLVED') {
            const names = resolution.matches?.map((match) => match.name).filter(Boolean).join(', ');
            const productName = resolution.product?.name || scanEvent.code;
            const messages = {
                NOT_FOUND: `Producto no registrado: ${scanEvent.code}`,
                DUPLICATE: `Este código pertenece a varios productos: ${scanEvent.code}. ${names || ''} Corrige el código en Productos.`,
                INACTIVE: `Producto registrado, pero desactivado: ${productName}`,
                NO_SELLABLE_BATCH: `Producto registrado, sin lote disponible: ${productName} (${scanEvent.code})`,
            };
            void playErrorBeep();
            showMessageModal(
                messages[resolution.status] || 'No se pudo consultar el catálogo.',
                null,
                { type: resolution.status === 'DUPLICATE' ? 'warning' : 'error', duration: 2500 }
            );
            return;
        }

        const product = resolution.product;
        let result;
        try {
            result = await addMultipleScannedProducts?.([product], orderIdAtScan);
        } catch {
            if (!isScanCurrent()) return;
            void playErrorBeep();
            return;
        }
        if (!isScanCurrent()) return;
        if (!result?.success) {
            void playErrorBeep();
            if (!String(result?.code || '').startsWith('LOCAL_')) {
                showMessageModal('No se pudo agregar el producto escaneado.', null, { type: 'error', duration: 1500 });
            }
            return;
        }

        void playBeep(1000, 'sine');
    }, [addMultipleScannedProducts]);

    const { reset: resetPhysicalScanner } = usePhysicalBarcodeScanner({
        enabled: physicalScannerEnabled,
        onScan: (scanEvent) => {
            // Printable characters remain native input. Clear the search only
            // after a complete high-confidence scan, leaving manual typing intact.
            if (isPosSearchCaptureTarget(document.activeElement)) ui.setSearchTerm('');
            void handlePhysicalScan(scanEvent);
        },
        isExplicitCaptureTarget: isPosSearchCaptureTarget,
        isBlocked: hasBlockingScannerDialog
    });

    useEffect(() => {
        resetPhysicalScanner();
    }, [currentOrder?.id, resetPhysicalScanner]);

    useEffect(() => {
        let mounted = true;
        const contextIdentity = actorContextIdentity;
        const isCurrent = () => mounted && getPosActorContextIdentity() === contextIdentity;
        const initializeOrders = async () => {
            try {
                setIsInitializing(true);
                await loadOrdersFromDB();
            } catch (error) {
                console.error('Error en inicialización de órdenes:', error);
                createOrder();
            } finally {
                if (isCurrent()) setIsInitializing(false);
            }

            if (!isCurrent() || typeof recoverInterruptedCheckoutsRef.current !== 'function') return;
            setCheckoutRecoveryNotice({ contextIdentity, state: 'checking', text: 'Verificando pedidos interrumpidos…' });
            try {
                const summary = await recoverInterruptedCheckoutsRef.current({ reason: 'pos-restore' });
                if (!isCurrent() || !summary || summary.scanned === 0) {
                    if (isCurrent()) setCheckoutRecoveryNotice(null);
                    return;
                }
                const currentOrders = useActiveOrders.getState().activeOrders;
                const hasParkedReview = Array.from(currentOrders.values()).some(order =>
                    order.checkoutRecoveryVersion === 1 && order.isLockedForCheckout
                    && order.checkoutParkedAttemptId === order.checkoutAttemptId);
                if (summary.recoveredEditable > 0) {
                    setCheckoutRecoveryNotice({ contextIdentity, state: 'recovered', text: 'Se recuperó el borrador sin cobrar. Revisa el pedido y confirma cualquier nuevo cobro manualmente.' });
                } else if (summary.confirmed > 0) {
                    setCheckoutRecoveryNotice({ contextIdentity, state: 'confirmed', text: 'La venta quedó confirmada y se actualizó el pedido.' });
                } else if (summary.parked > 0 || hasParkedReview) {
                    setCheckoutRecoveryNotice({ contextIdentity, state: 'protected', text: 'Hay una venta protegida para revisión. No repitas el cobro; puedes continuar con otra venta independiente.' });
                } else if (summary.protected > 0) {
                    setCheckoutRecoveryNotice({ contextIdentity, state: 'protected', text: 'No se pudo acreditar el resultado de un cobro. El pedido sigue protegido; no repitas el cobro.' });
                } else {
                    setCheckoutRecoveryNotice(null);
                }
            } catch (error) {
                if (!isCurrent()) return;
                const code = String(error?.code || '');
                setCheckoutRecoveryNotice({
                    contextIdentity,
                    state: 'protected',
                    text: code.startsWith('ACTOR_')
                        ? 'Cambió la sesión durante la verificación. La revisión permanece protegida.'
                        : 'No se pudo completar la verificación. La revisión permanece protegida; puedes volver a intentarlo.'
                });
            }
        };

        void initializeOrders();
        return () => { mounted = false; };
    }, [actorContextIdentity, createOrder, loadOrdersFromDB]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;
        const contextIdentity = actorContextIdentity;
        const onCheckoutProjectionApplied = event => {
            if (getPosActorContextIdentity() !== contextIdentity) return;
            const { orderId, intentId } = event?.detail || {};
            if (!orderId || !intentId) return;
            setCheckoutRecoveryNotice({
                contextIdentity,
                state: 'confirmed',
                text: 'La venta quedó confirmada y su pedido se actualizó. Puedes continuar.'
            });
        };
        window.addEventListener(CHECKOUT_PROJECTION_APPLIED_EVENT, onCheckoutProjectionApplied);
        return () => window.removeEventListener(CHECKOUT_PROJECTION_APPLIED_EVENT, onCheckoutProjectionApplied);
    }, [actorContextIdentity]);

    if (isInitializing) {
        return (
            <div style={{ padding: '24px', textAlign: 'center', color: '#999' }}>
                <p>Cargando órdenes...</p>
            </div>
        );
    }

    const openTablesShortcutTotal = data.activeTablesCount + data.kitchenRejectedOpenCount;
    const hasMobileFloatingBar = (features.hasTables && openTablesShortcutTotal > 0) || data.totalItemsCount > 0;
    const blockUnsupportedEcommerceAction = () => showMessageModal(
        'Este pedido online solo permite resolver inventario y cobrar.',
        null,
        { type: 'warning' }
    );

    return (
        <>
            <ActiveOrderControls directRecoveryOnly={features.hasTables} />
            {checkoutRecoveryNotice?.contextIdentity === actorContextIdentity && (
                <div role="status" aria-live="polite" data-checkout-recovery-state={checkoutRecoveryNotice.state}
                    style={{ padding: '8px 16px', color: checkoutRecoveryNotice.state === 'protected' ? '#7a4b00' : '#315b35' }}>
                    {checkoutRecoveryNotice.text}
                </div>
            )}

            <div className={`pos-page-layout${hasMobileFloatingBar ? ' pos-page-layout--with-floating-bar' : ''}`}>
                <div className="pos-grid">
                    <ProductMenu
                        products={data.menuVisual}
                        readOnly={isRemoteTableReview || isCurrentOrderLocked}
                        remoteTableReview={isRemoteTableReview}
                        categories={data.categories}
                        selectedCategoryId={data.activeCategoryId}
                        onSelectCategory={ui.handleSelectCategory}
                        searchTerm={data.searchTerm}
                        pharmacySearchEnabled={features.isPharmacyBusiness}
                        pharmacyFilters={data.pharmacyFilters}
                        isSearchActive={data.isPharmacySearchActive}
                        onPharmacyFiltersChange={ui.setPharmacyFilters}
                        searchFailed={data.searchFailed}
                        inactiveExactMatch={data.inactiveExactMatch}
                        onSearchChange={ui.setSearchTerm}
                        onOpenScanner={() => ui.openModal('scanner')}
                        showOutofStockCategory={data.hasOutOfStockItems}
                        showExpiredCategory={data.hasExpiredItems}
                        hasMore={data.hasMoreCatalogProducts}
                        isLoadingInitial={data.isLoadingInitialCatalog}
                        catalogUnavailable={data.catalogUnavailable}
                        isLoadingNextPage={data.isLoadingNextCatalogPage}
                        onLoadNextPage={ui.loadNextCatalogPage}
                        activeViewKey={data.activeCatalogViewKey}
                        savedScrollPosition={data.catalogScrollPosition}
                        onScrollPositionChange={ui.saveCatalogScrollPosition}
                    />
                    <div className={`pos-summary-stack${features.hasTables ? ' pos-summary-stack--restaurant' : ''}${isEcommerceDraft ? ' pos-summary-stack--ecommerce' : ''}`}>
                        <OrderSummary
                            checkoutPresentation={data.checkoutPresentation}
                            onOpenPayment={actions.handleInitiateCheckout}
                            onOpenSplit={isEcommerceDraft ? blockUnsupportedEcommerceAction : actions.handleOpenSplitBill}
                            onOpenLayaway={isEcommerceDraft ? blockUnsupportedEcommerceAction : actions.handleInitiateLayaway}
                            showRestaurantActions={features.hasTables && !isEcommerceDraft}
                            canSplitOrder={!isEcommerceDraft && features.hasTables && !!data.activeOrderId}
                            onSaveOpenOrder={features.hasTables && !isEcommerceDraft ? actions.handleSaveAsOpen : undefined}
                            onOpenTables={() => ui.openModal('tables')}
                            activeTablesCount={data.activeTablesCount}
                            kitchenRejectedOpenCount={data.kitchenRejectedOpenCount}
                        />
                        {isEcommerceDraft && (
                            <Suspense fallback={null}>
                                <EcommercePosConversionPanel
                                    order={currentOrder}
                                    onCheckout={actions.handleInitiateCheckout}
                                    checkoutModalOwner={data.checkoutModalOwner}
                                />
                            </Suspense>
                        )}
                    </div>
                </div>
            </div>

            <PosFloatingBar
                hasTables={features.hasTables}
                activeTablesCount={data.activeTablesCount}
                kitchenRejectedOpenCount={data.kitchenRejectedOpenCount}
                totalItemsCount={data.totalItemsCount}
                total={data.total}
                onOpenTables={() => ui.openModal('tables')}
                onOpenCart={ui.openMobileCart}
            />

            <MobilePosCart
                checkoutPresentation={data.checkoutPresentation}
                isOpen={ui.isMobileCartOpen}
                checkoutModalOwner={data.checkoutModalOwner}
                onClose={ui.closeMobileCart}
                onOpenPayment={actions.handleInitiateCheckout}
                onOpenSplit={isEcommerceDraft ? blockUnsupportedEcommerceAction : actions.handleOpenSplitBill}
                onOpenLayaway={isEcommerceDraft ? blockUnsupportedEcommerceAction : actions.handleInitiateLayaway}
                onSaveOpenOrder={features.hasTables && !isEcommerceDraft ? actions.handleSaveAsOpen : undefined}
                onOpenTables={() => ui.openModal('tables')}
                showRestaurantActions={features.hasTables && !isEcommerceDraft}
                canSplitOrder={!isEcommerceDraft && features.hasTables && !!data.activeOrderId}
                activeTablesCount={data.activeTablesCount}
                kitchenRejectedOpenCount={data.kitchenRejectedOpenCount}
            />

            <PosToast message={data.toastMsg} />
            <PosModals
                activeModal={ui.activeModal}
                onClose={ui.closeModal}
                handlers={{
                    handleProcessOrder: actions.handleProcessOrder,
                    handlePaymentModalClose: actions.handlePaymentModalClose,
                    handleConfirmSplitBill: actions.handleConfirmSplitBill,
                    handleQuickCajaSubmit: actions.handleQuickCajaSubmit,
                    handleQuickCajaClose: actions.handleQuickCajaClose,
                    handlePrescriptionConfirm: actions.handlePrescriptionConfirm,
                    handleConfirmLayaway: actions.handleConfirmLayaway,
                    handleLoadOpenOrder: actions.handleLoadOpenOrder,
                    handleQuickTableAction: actions.handleQuickTableAction,
                    fetchActiveTablesCount: actions.fetchActiveTablesCount,
                    handleAnnulKitchenRejectedOrder: actions.handleAnnulKitchenRejectedOrder
                }}
                data={{
                    order: data.order,
                    allowMixed,
                    total: data.total,
                    saleDiscount: data.saleDiscount,
                    customer: data.customer,
                    prescriptionItems: data.prescriptionItems,
                    cajaActual: data.cajaActual,
                    aperturaPendiente: data.aperturaPendiente,
                    cashActor: data.cashActor,
                    isCloudCash: data.isCloudCash,
                    isCloudCashReadOnly: data.isCloudCashReadOnly,
                    activeOrderId: data.activeOrderId,
                    paymentModalOwner,
                    checkoutModalOwner: data.checkoutModalOwner,
                    tableName: currentOrder?.tableData || '',
                    features
                }}
            />
        </>
    );
};

PosPageContent.displayName = 'PosPageContent';
PosPageContent.propTypes = {
    data: PropTypes.object.isRequired,
    ui: PropTypes.object.isRequired,
    actions: PropTypes.object.isRequired,
    features: PropTypes.object.isRequired
};

export default PosPageContent;
