import { prepare, SPEC as historical, verify, verifyDryRunFile } from './loy-release-614-overlay.mjs';

export const SPEC = Object.freeze({
  count: 380,
  last: '20261203195717',
  versionHash: 'bddef9a6ca86eab8b5e9ed6bee392ae7ba4c586a52f83e6b5ec18dba6f35b624',
  remoteOnly: [
    ...historical.remoteOnly,
    { version: '20261203195717', name: 'pharmacy_catalog_f02_labs' }
  ],
  excluded: historical.excluded,
  candidates: {
    '20261203213000_loy_fix_r2_financial_legacy_compat.sql': 'b7bc54cb4b0f354cafe371a5f7ad541a7428b02fcebd273579d15ad505bb423a'
  }
});

const [command, ...args] = process.argv.slice(2);
let result;
if (command === 'prepare' && args.length === 4) {
  result = prepare(args[0], args[1], args[2], args[3], SPEC);
} else if (command === 'verify' && args.length === 4) {
  result = verify(args[0], args[1], args[2], args[3], SPEC);
} else if (command === 'verify-dry-run' && args.length === 2) {
  result = verifyDryRunFile(args[0], args[1], SPEC);
} else if (command !== undefined) {
  throw new Error('usage: <prepare|verify|verify-dry-run> <arguments>');
}

if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
