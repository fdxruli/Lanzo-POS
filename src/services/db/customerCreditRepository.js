import { bindActorTransaction } from '../auth/bindActorTransaction';
import { generateID } from '../utils';
import { db, STORES } from './dexie';
import { DatabaseError, DB_ERROR_CODES } from './utils';
import { historicalCreditLedgerView } from '../customerCredit/historicalCreditLedger';
import { normalizeCustomerDebtCents } from './customerDebtIndex';
import { Money } from '../../utils/moneyMath'; // <-- OBLIGATORIO
import { registrarMovimientoCajaEnTransaccion } from '../cajaService';
import { getCashActorFromState } from '../cash/cashActor';
import { getCashStationIdentity } from '../cash/cashStation';
import { captureCashActorContext } from '../cash/cashFinancialGate';
import {
    LOCAL_TENANT_STATUS,
    localTenantAccessController
} from '../tenant/localTenantPolicy';
import { getTenantRuntimeReadiness } from './tenantRuntimeRouter';

const isCashPaymentMethod = (paymentMethod) => (
    ['efectivo', 'cash'].includes(String(paymentMethod || '').trim().toLowerCase())
);

const authorityModes = (row) => [row.sourceMode, row.source_mode, row.financialSource];
const isCloudCredit = (row) => authorityModes(row).some(mode => (
    ['cloud', 'cloud_committed'].includes(String(mode || '').toLowerCase())
));

const isLocalCreditNote = (sale) => (sale?.paymentMethod || sale?.payment_method) === 'fiado'
    && (sale.status === undefined || sale.status === 'closed')
    && !isCloudCredit(sale)
    && (!(sale.cloudSaleId || sale.cloud_sale_id) || authorityModes(sale).includes('shadow'));

const availableHistoricalDebt = (entries) => entries.reduce((balance, entry) => {
    if (isCloudCredit(entry) || entry.syncStatus === 'synced' || entry.reversedAt) return balance;
    if (entry.type === 'INITIAL_BALANCE' && entry.reference === 'MIGRATION') {
        return balance.plus(entry.amount);
    }
    if (entry.type === 'PAYMENT') {
        const assigned = (entry.allocations || []).reduce((sum, allocation) => sum.plus(allocation.amountApplied), Money.init(0));
        const unassigned = Money.init(entry.amount).neg().minus(assigned);
        return unassigned.gt(0) ? balance.minus(unassigned) : balance;
    }
    return balance;
}, Money.init(0));

export const customerCreditRepository = {
    /**
     * Registra un abono de forma atómica.
     * La validación de la deuda ocurre DENTRO del candado transaccional, 
     * no confiando en el estado del cliente que viene del Frontend.
     */
    async processPayment(customerId, amount, paymentMethod = 'efectivo', cajaId, note = '', allocations = null, actorHandle = null, { requestId = null } = {}) {
        // 1. Defensa y sanitización inicial
        const amountSafe = Money.init(amount);
        const isCashPayment = isCashPaymentMethod(paymentMethod);

        if (amountSafe.lte(0) || !amountSafe.eq(amountSafe.round(2))) {
            throw new Error("El monto del abono debe ser estrictamente mayor a 0.");
        }

        if (isCashPayment && !cajaId) {
            throw new DatabaseError(
                DB_ERROR_CODES.VALIDATION_ERROR,
                'CAJA_REQUIRED: No se puede registrar un abono en efectivo sin caja abierta.'
            );
        }

        if (requestId !== null && (typeof requestId !== 'string' || !/^[a-z0-9-]{16,128}$/i.test(requestId))) {
            throw new Error('CUSTOMER_PAYMENT_INVALID_REQUEST_ID');
        }
        const ledgerId = requestId ? `ldg:local-payment:${requestId}` : generateID('ldg');
        const request = requestId ? {
            actorKey: actorHandle?.actorKey || null,
            customerId,
            amount: Money.toExactString(amountSafe),
            paymentMethod,
            cajaId: isCashPayment ? cajaId : null,
            note,
            allocations: (allocations || []).map(allocation => [
                allocation.saleId, Money.toExactString(allocation.amountApplied)
            ])
        } : null;

        actorHandle?.assertCurrent('customer_payments');
        return await db.transaction('rw', [
            db.table(STORES.CUSTOMERS),
            db.table(STORES.CUSTOMER_LEDGER),
            db.table(STORES.CAJAS),
            db.table(STORES.MOVIMIENTOS_CAJA),
            db.table(STORES.SALES)
        ], async (tx) => {
            bindActorTransaction(tx, actorHandle);
            actorHandle?.assertCurrent('customer_payments');
            if (request) {
                const existing = await tx.table(STORES.CUSTOMER_LEDGER).get(ledgerId);
                actorHandle?.assertCurrent('customer_payments');
                if (existing) {
                    if (JSON.stringify(existing.localPaymentRequest) !== JSON.stringify(request)) {
                        throw new Error('CUSTOMER_PAYMENT_REQUEST_CONFLICT');
                    }
                    return { success: true, newDebt: existing.localPaymentDebtAfter, ledgerId, duplicate: true };
                }
            }
            const customer = await tx.table(STORES.CUSTOMERS).get(customerId);
            if (!customer) {
                throw new DatabaseError(DB_ERROR_CODES.NOT_FOUND, `Cliente ${customerId} no existe.`);
            }

            if (isCloudCredit(customer)) {
                throw new Error('CUSTOMER_PAYMENT_CLOUD_AUTHORITY');
            }

            let cashMutationContext = {};
            // 2. Validación de deuda estricta con Big.js
            if (isCashPayment) {
                const caja = await tx.table(STORES.CAJAS).get(cajaId);
                if (!caja) {
                    throw new DatabaseError(
                        DB_ERROR_CODES.NOT_FOUND,
                        `CAJA_REQUIRED: La caja ${cajaId} no existe.`
                    );
                }
                if (caja.estado !== 'abierta') {
                    throw new DatabaseError(
                        DB_ERROR_CODES.VALIDATION_ERROR,
                        'CAJA_REQUIRED: No se puede registrar un abono en efectivo sin caja abierta.'
                    );
                }
                if (caja.actorKey || caja.cashStationId || caja.localStationKey) {
                    const actor = getCashActorFromState();
                    const station = await getCashStationIdentity();
                    cashMutationContext = {
                        actorKey: actor.actorKey,
                        cashStationId: station.cashStationId || null,
                        localStationKey: station.localStationKey,
                        actorContext: captureCashActorContext()
                    };
                }
            }

            const currentDebtSafe = Money.init(customer.debt || 0);
            if (amountSafe.gt(currentDebtSafe)) {
                throw new Error(`El abono ($${Money.toNumber(amountSafe)}) excede la deuda actual de la base de datos ($${Money.toNumber(currentDebtSafe)}).`);
            }

            const timestamp = new Date().toISOString();
            const newDebtSafe = Money.subtract(currentDebtSafe, amountSafe);

            // Resolve and persist the sale allocation so a future cancellation
            // can identify which tender was collected against each Fiado sale.
            const resolvedAllocations = [];
            const customerSales = await tx.table(STORES.SALES).where('customerId').equals(customerId).sortBy('timestamp');
            const pendingSales = customerSales.filter(sale => isLocalCreditNote(sale) && Money.init(sale.saldoPendiente).gt(0));
            const noteBalance = pendingSales.reduce((sum, sale) => Money.add(sum, sale.saldoPendiente), Money.init(0));
            let remainingAmount = amountSafe;

            if (allocations?.length > 0) {
                const salesById = new Map(pendingSales.map(sale => [sale.id, sale]));
                for (const allocation of allocations) {
                    const sale = salesById.get(allocation.saleId);
                    const applied = Money.init(allocation.amountApplied);
                    if (!sale || applied.lte(0) || !applied.eq(applied.round(2))
                        || applied.gt(Money.init(sale.saldoPendiente)) || applied.gt(remainingAmount)) {
                        throw new Error('CUSTOMER_PAYMENT_INVALID_ALLOCATION');
                    }
                    salesById.delete(sale.id);
                    remainingAmount = remainingAmount.minus(applied);
                    resolvedAllocations.push({ saleId: sale.id, amountApplied: Money.toExactString(applied) });
                }
            } else {
                for (const sale of pendingSales) {
                    if (remainingAmount.lte(0)) break;
                    const balance = Money.init(sale.saldoPendiente);
                    const applied = remainingAmount.lt(balance) ? remainingAmount : balance;
                    if (!applied.eq(applied.round(2))) throw new Error('CUSTOMER_PAYMENT_INVALID_ALLOCATION');
                    remainingAmount = remainingAmount.minus(applied);
                    resolvedAllocations.push({ saleId: sale.id, amountApplied: Money.toExactString(applied) });
                }
            }

            if (remainingAmount.gt(0)) {
                const cloudBalance = customerSales.filter(isCloudCredit)
                    .reduce((sum, sale) => Money.add(sum, sale.saldoPendiente), Money.init(0));
                const ledger = await tx.table(STORES.CUSTOMER_LEDGER).where('customerId').equals(customerId).toArray();
                if (remainingAmount.gt(currentDebtSafe.minus(noteBalance).minus(cloudBalance))
                    || remainingAmount.gt(availableHistoricalDebt(ledger))) {
                    throw new Error('CUSTOMER_PAYMENT_UNRECONCILED_ALLOCATION');
                }
            }

            let cashMovement = null;
            if (isCashPayment && cajaId) {
                actorHandle?.assertCurrent('customer_payments');
                const movementResult = await registrarMovimientoCajaEnTransaccion(
                    tx,
                    cajaId,
                    'entrada',
                    amountSafe,
                    `Abono de cliente: ${customer.name}`,
                    {
                        metadata: {
                            source: 'customer_payment',
                            referenceType: 'customer_ledger',
                            referenceId: ledgerId,
                            customerId,
                            paymentId: ledgerId
                        },
                        ...cashMutationContext,
                        createdAt: timestamp
                    }
                );
                cashMovement = movementResult?.movimiento || null;
            }

            // 3. Insertar el movimiento inmutable del ledger con la asignación
            // y el vínculo de caja disponibles para auditoría futura.
            actorHandle?.assertCurrent('customer_payments');
            await tx.table(STORES.CUSTOMER_LEDGER).add({
                id: ledgerId,
                customerId,
                type: 'PAYMENT',
                amount: Money.toExactString(Money.multiply(amountSafe, -1)),
                paymentMethod,
                note,
                timestamp,
                allocations: resolvedAllocations,
                ...(request ? { localPaymentRequest: request, localPaymentDebtAfter: Money.toExactString(newDebtSafe) } : {}),
                ...(remainingAmount.gt(0) ? { historicalUnallocatedAmount: Money.toExactString(remainingAmount) } : {}),
                cashSessionId: cashMovement ? cajaId : null,
                cashMovementId: cashMovement?.id || null
            });

            // 4. Actualizar deuda del cliente y los saldos/tenders de cada nota
            actorHandle?.assertCurrent('customer_payments');
            await tx.table(STORES.CUSTOMERS).update(customerId, {
                debt: Money.toExactString(newDebtSafe),
                financialSource: 'local',
                debtCents: normalizeCustomerDebtCents(newDebtSafe),
                updatedAt: timestamp
            });

            for (const allocation of resolvedAllocations) {
                const sale = await tx.table(STORES.SALES).get(allocation.saleId);
                if (!sale) throw new Error('CUSTOMER_PAYMENT_INVALID_ALLOCATION');
                const currentSaldo = Money.init(sale.saldoPendiente || 0);
                const applied = Money.init(allocation.amountApplied);
                const newSaldo = Money.subtract(currentSaldo, applied);
                const collection = {
                    id: `${ledgerId}:${sale.id}`,
                    paymentId: ledgerId,
                    method: paymentMethod,
                    amount: Money.toExactString(applied),
                    timestamp,
                    cashSessionId: cashMovement ? cajaId : null,
                    cashMovementId: cashMovement?.id || null
                };
                actorHandle?.assertCurrent('customer_payments');
                await tx.table(STORES.SALES).put({
                    ...sale,
                    saldoPendiente: Money.toNumber(newSaldo),
                    creditStatus: newSaldo.lte(0) ? 'PAGADO' : 'PARCIAL',
                    paymentCollections: [...(sale.paymentCollections || []), collection]
                });
            }

            actorHandle?.assertCurrent('customer_payments');

            return { success: true, newDebt: Money.toExactString(newDebtSafe), ledgerId };
        });
    },

    /**
     * Reconstruye la deuda de un cliente leyendo TODO su historial.
     * Ahora utiliza Big.js en cada iteración para evitar desviación.
     */
    async recalculateDebtFromLedger(customerId) {
        return await db.transaction('rw', [
            db.table(STORES.CUSTOMERS),
            db.table(STORES.CUSTOMER_LEDGER),
            db.table(STORES.SYNC_CACHE)
        ], async () => {
            const movements = await db.table(STORES.CUSTOMER_LEDGER)
                .where('customerId').equals(customerId)
                .toArray();

            const snapshot = (await db.table(STORES.SYNC_CACHE).get(`historical-credit:v1:customer:${customerId}`))?.value;
            const view = historicalCreditLedgerView(movements, snapshot);
            // Captured Local rows remain intact; the confirmed import represents them.
            const exactDebtSafe = view.active.reduce((acc, mov) => {
                return Money.add(acc, mov.amount || 0);
            }, Money.divide(view.baselineCents, 100));

            const exactDebtString = Money.toExactString(exactDebtSafe);
            const cloudOnly = view.confirmed && view.active.every((row) => row.syncStatus === 'synced');

            await db.table(STORES.CUSTOMERS).update(customerId, {
                debt: exactDebtString,
                financialSource: cloudOnly ? 'cloud' : 'local',
                ...(cloudOnly ? { lastCloudDebtCents: normalizeCustomerDebtCents(exactDebtString) } : {}),
                debtCents: normalizeCustomerDebtCents(exactDebtString),
                updatedAt: new Date().toISOString()
            });

            return exactDebtString;
        });
    },

    /**
     * AUTO-HEAL: Sincroniza los tickets individuales con la deuda global actual.
     * Usa lógica LIFO (reparte la deuda desde la compra más reciente a la más antigua)
     * para liquidar automáticamente los "tickets fantasma".
     */
    async healCustomerSalesDebt(customerId) {
        return await db.transaction('rw', [
            db.table(STORES.CUSTOMERS),
            db.table(STORES.SALES)
        ], async () => {
            const customer = await db.table(STORES.CUSTOMERS).get(customerId);
            if (!customer) return { success: false };

            const currentDebtSafe = Money.init(customer.debt || 0);

            // Obtener TODAS las ventas a crédito (pagadas o no)
            const allFiadoSales = await db.table(STORES.SALES)
                .where('customerId').equals(customerId)
                .and(s => s.paymentMethod === 'fiado' && s.status !== 'cancelled')
                .sortBy('timestamp');

            // Invertir para aplicar LIFO (Priorizar deuda a los tickets más recientes)
            allFiadoSales.reverse();

            let remainingDebtToAllocate = currentDebtSafe;
            const salesToUpdate = [];

            for (const sale of allFiadoSales) {
                const totalSafe = Money.init(sale.total || 0);
                const abonoSafe = Money.init(sale.abono || 0);
                // La deuda original de esta nota
                const originalDebtOfSale = Money.subtract(totalSafe, abonoSafe);

                if (originalDebtOfSale.lte(0)) {
                    if (sale.saldoPendiente !== 0 || sale.creditStatus !== 'PAGADO') {
                        salesToUpdate.push({ ...sale, saldoPendiente: 0, creditStatus: 'PAGADO' });
                    }
                    continue;
                }

                // ¿Cuánta deuda le toca a este ticket? (Lo máximo es su deuda original)
                const debtForThisSale = remainingDebtToAllocate.gte(originalDebtOfSale)
                    ? originalDebtOfSale
                    : remainingDebtToAllocate;

                remainingDebtToAllocate = Money.subtract(remainingDebtToAllocate, debtForThisSale);

                const newSaldo = Money.toNumber(debtForThisSale);
                const newStatus = debtForThisSale.lte(0) ? 'PAGADO' : 'PARCIAL';

                // Solo empujar a la actualización si el ticket estaba descuadrado
                if (sale.saldoPendiente !== newSaldo || sale.creditStatus !== newStatus) {
                    salesToUpdate.push({
                        ...sale,
                        saldoPendiente: newSaldo,
                        creditStatus: newStatus
                    });
                }
            }

            // Actualizar la base de datos de un solo golpe
            if (salesToUpdate.length > 0) {
                await db.table(STORES.SALES).bulkPut(salesToUpdate);
            }

            return { success: true, healedCount: salesToUpdate.length };
        });
    },

    /**
     * Migración
     */
    async migrateExistingDebtsToLedger() {
        return await db.transaction('rw', [
            db.table(STORES.CUSTOMERS),
            db.table(STORES.CUSTOMER_LEDGER)
        ], async () => {
            // ... (el filtro inicial) ...
            const customersWithDebt = await db.table(STORES.CUSTOMERS).toArray();

            for (const customer of customersWithDebt) {
                const debtSafe = Money.init(customer.debt || 0);

                // Solo migrar a los que tengan deuda mayor a 0
                if (debtSafe.gt(0)) {
                    const existingMovements = await db.table(STORES.CUSTOMER_LEDGER)
                        .where('customerId').equals(customer.id)
                        .count();

                    if (existingMovements === 0) {
                        await db.table(STORES.CUSTOMER_LEDGER).add({
                            id: generateID('mig'),
                            customerId: customer.id,
                            type: 'INITIAL_BALANCE',
                            amount: Money.toExactString(debtSafe), // Sanitizado
                            reference: 'MIGRATION',
                            timestamp: new Date().toISOString()
                        });

                        // Opcional pero recomendado: Asegurar que el formato de deuda del cliente
                        // ahora sea un string puro como dicta el nuevo estándar.
                        await db.table(STORES.CUSTOMERS).update(customer.id, {
                            debt: Money.toExactString(debtSafe),
                            debtCents: normalizeCustomerDebtCents(debtSafe)
                        });
                    }
                }
            }
        });
    },

    /**
     * Actualiza el límite de crédito de todos los clientes de forma masiva y optimizada.
     * @param {number|null} newLimit El nuevo límite a aplicar
     * @param {boolean} overwriteCustomLimits Si es true, destruye los límites personalizados.
     */
    async bulkUpdateCreditLimits(newLimit, overwriteCustomLimits = false) {
        return await db.transaction('rw', db.table(STORES.CUSTOMERS), async () => {
            const timestamp = new Date().toISOString();

            if (overwriteCustomLimits) {
                // Opción Destructiva: Fuerza el valor a TODOS los registros.
                // modify() se ejecuta a nivel de base de datos, es instantáneo.
                await db.table(STORES.CUSTOMERS).toCollection().modify({
                    creditLimit: newLimit,
                    updatedAt: timestamp
                });
            } else {
                // Opción Inteligente (Recomendada):
                // Solo actualiza a los clientes que NO tienen un límite personalizado activo,
                // o aquellos que tenían el límite global anterior.
                // Requiere que el esquema soporte "creditLimit: null" para usar el global.
                await db.table(STORES.CUSTOMERS)
                    .filter(c => c.hasCustomLimit !== true)
                    .modify({
                        creditLimit: newLimit,
                        updatedAt: timestamp
                    });
            }
        });
    },

    /**
     * Tarea en segundo plano para sanear las discrepancias de deuda en toda la base de datos de forma segura.
     */
    async runGlobalAutoHealBackground() {
        try {
            // Prevenir concurrencia entre pestañas con Web Locks API
            if (navigator.locks) {
                await navigator.locks.request('lanzo_auto_heal_debt', { mode: 'exclusive', ifAvailable: true }, async (lock) => {
                    if (!lock) {
                        console.log("Auto-heal de deudas: Otra pestaña ya está ejecutando la tarea.");
                        return;
                    }
                    await this._executeAutoHeal();
                });
            } else {
                // Fallback a localStorage si Web Locks no está disponible
                const lockKey = 'lanzo_auto_heal_debt_lock';
                const lastRun = localStorage.getItem(lockKey);
                if (lastRun && (Date.now() - parseInt(lastRun)) < 1000 * 60 * 60) {
                    return; // Corrió hace menos de 1 hora
                }
                localStorage.setItem(lockKey, Date.now().toString());
                await this._executeAutoHeal();
            }
        } catch (error) {
            console.error("Error en runGlobalAutoHealBackground:", error);
        }
    },

    /**
     * Método interno que realiza el saneamiento de tickets fantasma de todos los clientes.
     */
    async _executeAutoHeal() {
        console.log("Iniciando saneamiento global de deudas de clientes (Auto-Heal)...");
        try {
            // Buscar clientes con deuda reportada
            const customersWithDebt = await db.table(STORES.CUSTOMERS)
                .filter(c => Number(c.debt) > 0 || Number(c.debt) < 0)
                .toArray();

            let healedCount = 0;
            for (const customer of customersWithDebt) {
                const result = await this.healCustomerSalesDebt(customer.id);
                if (result && result.success && result.healedCount > 0) {
                    healedCount++;
                }
            }
            console.log(`Auto-heal completado. Se sanearon los tickets de ${healedCount} clientes.`);
        } catch (error) {
            console.error("Fallo durante _executeAutoHeal:", error);
        }
    }
};

let customerCreditAutoHealLifecycleCleanup = null;
let lastCustomerCreditAutoHealRuntimeKey = null;

export const startCustomerCreditAutoHealLifecycle = ({ appStatus } = {}) => {
    if (appStatus !== 'ready') return () => {};
    if (customerCreditAutoHealLifecycleCleanup) return customerCreditAutoHealLifecycleCleanup;

    let active = true;
    let timerId = null;

    const schedule = (tenantState) => {
        if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
        }
        if (!active || tenantState?.status !== LOCAL_TENANT_STATUS.GRANTED) return;

        timerId = setTimeout(() => {
            timerId = null;
            if (!active) return;
            const currentState = localTenantAccessController.getState();
            if (currentState.status !== LOCAL_TENANT_STATUS.GRANTED) return;

            const readiness = getTenantRuntimeReadiness();
            if (!readiness.ready) {
                schedule(currentState);
                return;
            }

            const runtimeKey = String(readiness.runtime?.opaqueId || 'tenant') + ':' +
                String(readiness.runtime?.generation ?? 'default');
            if (runtimeKey === lastCustomerCreditAutoHealRuntimeKey) return;
            lastCustomerCreditAutoHealRuntimeKey = runtimeKey;
            customerCreditRepository.runGlobalAutoHealBackground().catch(error => {
                console.error('Error en hook de background auto-heal:', error);
            });
        }, 3000);
    };

    const unsubscribe = localTenantAccessController.subscribe(schedule);
    schedule(localTenantAccessController.getState());

    const cleanup = () => {
        if (!active) return;
        active = false;
        if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
        }
        if (typeof unsubscribe === 'function') unsubscribe();
        if (customerCreditAutoHealLifecycleCleanup === cleanup) {
            customerCreditAutoHealLifecycleCleanup = null;
        }
    };

    customerCreditAutoHealLifecycleCleanup = cleanup;
    return cleanup;
};
