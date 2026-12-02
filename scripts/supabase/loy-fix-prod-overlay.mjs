import { prepare, SPEC as historical, verify, verifyDryRunFile } from './loy-release-614-overlay.mjs';

const spec = {
  count: 376,
  last: '20261202120000',
  versionHash: '2ca1fb72fea1a37ae11feb193e9e75dd7a2f66b3c135d68c29b0e5cabf69cf05',
  remoteOnly: historical.remoteOnly,
  excluded: historical.excluded,
  candidates: {
    '20261202220000_loy_fix_prod_checkout_discount.sql': '218d4fc6bcda45ec8ed1d2cf77c09bf1a5776b1194a832c989a714caa84d78a2'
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
