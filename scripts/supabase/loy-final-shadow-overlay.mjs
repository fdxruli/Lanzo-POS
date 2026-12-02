import { prepare, SPEC as historical, verify, verifyDryRunFile } from './loy-release-614-overlay.mjs';

const spec = {
  count: 375,
  last: '20261201145040',
  versionHash: 'b62b3aa424c76abc7d79792f0f46aa6e303b9ee73c475c3f5218b6b983e08ac2',
  remoteOnly: historical.remoteOnly,
  excluded: historical.excluded,
  candidates: {
    '20261202120000_loy_final_shadow_collections.sql': 'cb70ed3cee9f23fabdeccf4ae26008f1e3faae90df7733398cd48b42cdf9535c'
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
