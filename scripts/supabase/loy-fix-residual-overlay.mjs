import { prepare, SPEC as historical, verify, verifyDryRunFile } from './loy-release-614-overlay.mjs';

const spec = {
  count: 377,
  last: '20261202220000',
  versionHash: '8e74e130b14d1e616ecdfaf981906bc3deb6085043d36fe9ba4c569bbf1b940e',
  remoteOnly: historical.remoteOnly,
  excluded: historical.excluded,
  candidates: {
    '20261203041351_loy_fix_residual_ecommerce_reservation_sync.sql': '13334fe48351834aca25351894b08f03fa2c7d5401367184fe31892446056fcd',
    '20261203055210_loy_credit_allocation_reversal_v1.sql': '8ced1196fa936dd485bba01a90a70522a6e4aa9503a830717ac529425a370648'
  }
};

const [command, ...args] = process.argv.slice(2);
let result;
if (command === 'prepare' && args.length === 4) {
  result = prepare(args[0], args[1], args[2], args[3], spec);
} else if (command === 'verify' && args.length === 4) {
  result = verify(args[0], args[1], args[2], args[3], spec);
} else if (command === 'verify-dry-run' && args.length === 2) {
  result = verifyDryRunFile(args[0], args[1], spec);
} else {
  throw new Error('usage: <prepare|verify|verify-dry-run> <arguments>');
}
process.stdout.write(`${JSON.stringify(result)}\n`);
