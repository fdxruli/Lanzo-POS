// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
const io=vi.hoisted(()=>({
  local:vi.fn(),summary:vi.fn(),
  actor:{status:'granted',actorKey:'admin:qa',generation:1,tenant:{opaqueId:'tenant-a',databaseName:'tenant_a'}},
  appState:{licenseDetails:{license_id:'license-a'},companyProfile:{id:'business-a'}},
  assertActorCurrent:vi.fn()
}));
vi.mock('../../../services/database',()=>({queryByIndex:io.local,STORES:{SALES:'sales'}}));
vi.mock('../../../services/customerCredit/customerCreditRepository',()=>({customerCreditRepository:{getCustomerCreditSummary:io.summary}}));
vi.mock('../../../services/customerMessaging',()=>import('../../../services/customerMessaging/normalizers'));
vi.mock('../../../services/auth/useActorRuntimeSnapshot',()=>({useActorRuntimeSnapshot:()=>io.actor}));
vi.mock('../../../services/auth/actorRuntimeController',()=>({
  actorRuntimeController:{capture:()=>({assertCurrent:io.assertActorCurrent})}
}));
vi.mock('../../../store/useAppStore',()=>({useAppStore:(selector)=>selector(io.appState)}));
import PurchaseHistoryModal from '../PurchaseHistoryModal';
afterEach(()=>{cleanup();vi.clearAllMocks();io.actor={status:'granted',actorKey:'admin:qa',generation:1,tenant:{opaqueId:'tenant-a',databaseName:'tenant_a'}};});
const row={id:'cloud-note',local_sale_id:'local-note',total:20,amount_paid:0,balance_due:20,
  original_balance_due:20,assigned_payments_total:5,current_balance_due:15,
  credit_allocation_status:'reconciled',payment_method:'credit',status:'closed',sold_at:'2026-01-01'};
const open=async(cloud=row,local=[],ledgerEntries=[])=>{
  io.local.mockResolvedValue(local);
  io.summary.mockResolvedValue({success:true,customer:{debt:15},sale_balances_authoritative:true,credit_sales:[cloud],ledger_entries:ledgerEntries});
  render(<PurchaseHistoryModal show isCloudCredit customer={{id:'c',name:'Synthetic',debt:20}} onClose={vi.fn()} />);
  await screen.findByText('CRÉDITO');
  fireEvent.click(document.querySelector('.history-item'));
};
describe('Cloud credit purchase history',()=>{
  it('shows a server note created on another device without requiring a local sale',async()=>{
    await open();
    expect(screen.getByText('Fiado original:').nextElementSibling.textContent).toContain('20.00');
    expect(screen.getByText('Abonos asignados:').nextElementSibling.textContent).toContain('5.00');
    expect(screen.getByText('Saldo vigente:').nextElementSibling.textContent).toContain('15.00');
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toContain('15.00');
  });
  it('overrides a stale local sale balance with the financial server value',async()=>{
    await open(row,[{id:'local-note',total:20,saldoPendiente:20,paymentMethod:'credit',items:[],timestamp:'2026-01-01'}]);
    expect(document.querySelectorAll('.history-item')).toHaveLength(1);
    expect(screen.getByText('Saldo vigente:').nextElementSibling.textContent).toContain('15.00');
  });
  it('does not display an original balance as the live balance for historical unallocated payments',async()=>{
    await open({...row,current_balance_due:null,assigned_payments_total:0,credit_allocation_status:'historical_unallocated'});
    expect(screen.getByText('Saldo vigente:').nextElementSibling.textContent).toBe('Sin conciliar por nota');
  });
  it('keeps ten ledger movements available in a keyboard reachable scroll region',async()=>{
    const ledgerEntries=Array.from({length:10},(_,index)=>({
      id:`ledger-${index+1}`,type:`MOVIMIENTO-${index+1}`,amount:index+1,created_at:'2026-01-01T00:00:00.000Z'
    }));
    await open(row,[],ledgerEntries);
    const region=screen.getByRole('region',{name:'Movimientos del ledger de crédito'});
    expect(region.tabIndex).toBe(0);
    expect(region.querySelectorAll('.history-ledger-row')).toHaveLength(10);
    expect(screen.getByText('MOVIMIENTO-10')).toBeTruthy();
  });

  it('does not apply a late customer response after switching the selected customer',async()=>{
    const deferred = () => {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      return { promise, resolve };
    };
    const localA=deferred(), summaryA=deferred(), localB=deferred(), summaryB=deferred();
    io.local.mockImplementation((store,key,customerId) => customerId === 'customer-a' ? localA.promise : localB.promise);
    io.summary.mockImplementation((customerId) => customerId === 'customer-a' ? summaryA.promise : summaryB.promise);

    const view=render(<PurchaseHistoryModal show isCloudCredit customer={{id:'customer-a',name:'CRE02',debt:10}} onClose={vi.fn()} />);
    await waitFor(()=>expect(io.local).toHaveBeenCalledWith('sales','customerId','customer-a'));
    await act(async()=>localA.resolve([]));
    await waitFor(()=>expect(io.summary).toHaveBeenCalledWith('customer-a'));

    view.rerender(<PurchaseHistoryModal show isCloudCredit customer={{id:'customer-b',name:'CRE02N',debt:20}} onClose={vi.fn()} />);
    await waitFor(()=>expect(io.local).toHaveBeenCalledWith('sales','customerId','customer-b'));
    await act(async()=>localB.resolve([]));
    await waitFor(()=>expect(io.summary).toHaveBeenCalledWith('customer-b'));
    await act(async()=>summaryB.resolve({
      success:true,customer:{debt:222},sale_balances_authoritative:true,credit_sales:[],
      ledger_entries:[{id:'ledger-b',type:'CUSTOMER-B-LEDGER',amount:2,created_at:'2026-01-01'}]
    }));
    expect(await screen.findByText('CUSTOMER-B-LEDGER')).toBeTruthy();
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toContain('222.00');

    await act(async()=>summaryA.resolve({
      success:true,customer:{debt:111},sale_balances_authoritative:true,credit_sales:[],
      ledger_entries:[{id:'ledger-a',type:'CUSTOMER-A-LEDGER',amount:1,created_at:'2026-01-01'}]
    }));
    expect(screen.getByText('CUSTOMER-B-LEDGER')).toBeTruthy();
    expect(screen.queryByText('CUSTOMER-A-LEDGER')).toBeNull();
    expect(screen.getByText('Deuda Actual').nextElementSibling.textContent).toContain('222.00');
    expect(io.assertActorCurrent).toHaveBeenCalled();
  });
});
