import { mapLocalCheckoutToCloudSale } from '../../../src/services/salesCloud/salesCloudCashierMapper.js';
const cases = [
  ['no-discount', 100, 100, null, null],
  ['line-percent', 100, 90, { type: 'percent', value: 10, amount: 10, reason: 'Porcentaje de QA' }, null],
  ['global-fixed', 100, 90, null, { type: 'amount', value: 10, amount: 10, reason: 'Promoción fija' }],
  ['global-percent', 100, 90, null, { type: 'percent', value: 10, amount: 10, reason: 'Promoción porcentual' }],
  ['no-inventory', 100, 90, { type: 'amount', value: 10, amount: 10, reason: 'Motivo libre de QA' }, null],
  ['discount',100,90,{type:'amount',value:10,amount:10,reason:'Motivo libre de QA'},null],
  ['combination',100,81,{type:'amount',value:10,amount:10,reason:'Motivo libre de QA'},{type:'percent',value:10,amount:9,reason:'Promoción global'}],
  ['rejected',100,90,{type:'amount',value:10,amount:10,reason:''},null],
  ['mixed',150,150,null,null],
];
const payloads = cases.map(([id, price, total, lineDiscount, saleDiscount]) => {
  const paymentData = id === 'mixed' ? {
    paymentMethod: 'mixed', amountPaid: 150, changeAmount: 10,
    payments: [{method:'cash',amount:50,receivedAmount:60,changeAmount:10},{method:'card',amount:100,receivedAmount:100,changeAmount:0}]
  } : { paymentMethod:'efectivo',amountPaid:total,saleDiscount };
  const inventoryEnabled = id !== 'no-inventory';
  const request = mapLocalCheckoutToCloudSale({
    sale:{id:'loy-'+id, subtotal: price,total,discountTotal:price-total,cashSessionId:'lab-cash-a',cashStationId:'lab-station-a'},
    processedItems:[{
      id:'loy-'+id+'-product',lineId:'loy-'+id+'-line',name:'Synthetic product',
      price,quantity:1,exactTotal:price,lineTotal:price-(lineDiscount?.amount ?? 0),
      discount:lineDiscount,discountAmount:lineDiscount?.amount ?? 0
    }], paymentData,total,inventoryEnabled
  });
  if(id==='rejected') request.items[0].discount = {type:'amount',value:10,reason:''};
  return {id,price,total,operation:inventoryEnabled ? 'sale.cashier_inventory' : 'sale.cashier',cash:id==='mixed'?50:total,request:{cash_session_id:'lab-cash-a',sale:request.sale,items:request.items,payments:request.payments}};
});
process.stdout.write(JSON.stringify(payloads));
