import { Money } from '../../utils/moneyMath';
import { resolveCashCloseFinancialEvidence } from './cashCloseReceiptEvidence';

const amountKey = ({ status, amount }) => status === 'available'
  ? `available:${Money.toExactString(amount)}`
  : status;

/** Compare closed snapshots using only the financial evidence shown by the receipt. */
export const compareCashCloseReceiptEvidence = (snapshots = [], cashAuthority = 'cloud') => {
  const rows = snapshots.filter(Boolean);
  if (rows.length < 2) return { status: null, conflictFields: [], incompleteFields: [] };
  const evidence = rows.map((session) => resolveCashCloseFinancialEvidence({ session, cashAuthority }));
  const conflictFields = [];
  const incompleteFields = [];

  for (const field of ['expected', 'openingFund', 'counted', 'difference', 'nextShiftFund']) {
    const values = evidence.map((receipt) => receipt[field]);
    if (values.some((value) => value.status === 'conflicting')) conflictFields.push(field);
    else if (values.some((value) => value.status === 'invalid')) incompleteFields.push(field);
    else if (new Set(values.map(amountKey)).size > 1) {
      (values.every((value) => value.status === 'available') ? conflictFields : incompleteFields).push(field);
    }
  }

  const modes = evidence.map(({ mode }) => mode);
  const modeKeys = new Set(modes.map((mode) => mode.status === 'available' ? `available:${mode.value}` : mode.status));
  if (modes.some((mode) => mode.status === 'conflicting')
    || (modeKeys.size > 1 && new Set(modes.filter((mode) => mode.status === 'available').map((mode) => mode.value)).size > 1)) {
    conflictFields.push('closingMode');
  } else if (modeKeys.size > 1) incompleteFields.push('closingMode');

  return {
    status: conflictFields.length ? 'conflicting' : incompleteFields.length ? 'incomplete' : null,
    conflictFields: [...new Set(conflictFields)],
    incompleteFields: [...new Set(incompleteFields)]
  };
};
