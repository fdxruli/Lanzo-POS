import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const prefix = 'docs/reports/SUPPLIER-CATALOG-01-R15';
const run = (mode, format, final = false) => {
  const tag = [prefix, final ? 'FINAL' : mode.toUpperCase(), format].join('-');
  execFileSync(process.execPath, ['scripts/qa/supplier-catalog/r12-react-acceptance.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, SUPPLIER_QA_BASE_URL: process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178',
      SUPPLIER_QA_OUTPUT: tag + '.json', SUPPLIER_QA_SCREENSHOT_DIR: '/tmp/supplier-r15-shots',
      SUPPLIER_QA_SCENARIO_LIMIT: '6', SUPPLIER_QA_ROWS: final ? '1967,10000,20000' : '10000,20000',
      SUPPLIER_QA_CPU_RATES: final ? '4,6' : '6', SUPPLIER_PROFILE: '', SUPPLIER_MODE: mode,
      SUPPLIER_XLSX: format === 'XLSX' ? '1' : ''
    }
  });
  return JSON.parse(readFileSync(tag + '.json','utf8')).scenarios;
};
const formats = ['CSV', 'XLSX'];
const critical = formats.flatMap(format => ['light','diagnostic'].flatMap(mode => run(mode,format)));
if (critical.length === 8 && critical.every(s => Math.max(...Object.values(s.hotQueryP95Ms)) < 200
    && s.longTaskMaxMs <= 200)) {
  for (const format of formats) run('light', format, true);
} else console.log('Critical cases require review. Final matrix deferred.');
