// Run after the QA build, with its preview listening on SUPPLIER_QA_BASE_URL.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
const prefix = 'docs/reports/SUPPLIER-CATALOG-01-R14';
const run = (file, env = {}) => execFileSync(process.execPath, ['scripts/qa/supplier-catalog/' + file + '.mjs'], {
  stdio: 'inherit',
  env: { ...process.env, SUPPLIER_QA_BASE_URL: process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178', ...env }
});
mkdirSync('docs/reports', { recursive: true });
for (const format of ['CSV', 'XLSX']) {
  run('r12-react-acceptance', {
    SUPPLIER_QA_OUTPUT: prefix + '-' + format + '.json',
    SUPPLIER_QA_SCREENSHOT_DIR: prefix + '-SCREENSHOTS/' + format,
    SUPPLIER_QA_SCENARIO_LIMIT: '6', SUPPLIER_QA_ROWS: '1967,10000,20000',
    SUPPLIER_QA_CPU_RATES: '4,6', SUPPLIER_PROFILE: '', SUPPLIER_XLSX: format === 'XLSX' ? '1' : ''
  });
}
run('r14-cancel');
run('r12-offline-react-acceptance', { SUPPLIER_QA_OFFLINE_OUTPUT: prefix + '-OFFLINE.json' });
