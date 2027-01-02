import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const outputPath = path.resolve(process.env.SUPPLIER_QA_OUTPUT
  || 'docs/reports/SUPPLIER-CATALOG-02-R1-UI-PERFORMANCE.json');
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'supplier-catalog-pr2-r1-ui-'));
const externalRequests = [];
const pageErrors = [];
const p95 = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] || 0;
};
const summarize = (values) => ({
  count: values.length,
  medianMs: Number([...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]?.toFixed(2) || 0),
  p95Ms: Number(p95(values).toFixed(2)),
  maxMs: Number(Math.max(0, ...values).toFixed(2))
});

const context = await chromium.launchPersistentContext(profileDirectory, {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  serviceWorkers: 'allow',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  viewport: { width: 390, height: 844 }
});

try {
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      externalRequests.push(`${url.origin}${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = context.pages()[0] || await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });
  await page.getByRole('heading', { name: 'Proveedores', exact: true }).waitFor({ timeout: 30_000 });

  const sizes = process.env.SUPPLIER_PR2_R1_ROWS
    ? process.env.SUPPLIER_PR2_R1_ROWS.split(',').map(Number).filter(Number.isInteger)
    : [1_967, 10_000, 20_000];
  const cpuRates = process.env.SUPPLIER_PR2_R1_CPU_RATES
    ? process.env.SUPPLIER_PR2_R1_CPU_RATES.split(',').map(Number).filter(Number.isFinite)
    : [4, 6];
  const uiSamples = Math.max(5, Math.min(25, Number(process.env.SUPPLIER_PR2_R1_UI_SAMPLES) || 20));
  const repositorySamples = Math.max(5, Math.min(25, Number(process.env.SUPPLIER_PR2_R1_REPOSITORY_SAMPLES) || 25));
  const heavyDiagnostics = process.env.SUPPLIER_PR2_R2_HEAVY_DIAGNOSTICS !== '0';
  const records = [];
  for (const rowCount of sizes) {
    process.stderr.write(`[supplier-r1] seed begin rows=${rowCount}\n`);
    const fixture = await page.evaluate((size) => window.__supplierR12QA.seedPr2PerformanceFixture(size), rowCount);
    process.stderr.write(`[supplier-r1] seed done rows=${rowCount} total=${fixture.totalOffers}\n`);
    for (const cpuRate of cpuRates) {
      process.stderr.write(`[supplier-r1] point begin rows=${rowCount} cpu=${cpuRate}x\n`);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      const heapBeforeBytes = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
      await page.evaluate(({ instrument }) => {
        window.__supplierR1InputLatencySamples = [];
        window.__supplierR1ProfilerSamples = [];
        window.__supplierR1LongTasks = [];
        window.__supplierR1FrameGaps = [];
        window.__supplierR1IdbTransactions = [];
        window.__supplierR1IdbRequests = [];
        window.__supplierR1GcEvents = [];
        window.__supplierR1PhaseTimeline = [];
        let activePhase = 'idle';
        let phaseStartedAt = performance.now();
        window.__supplierR1PhaseStartedAt = phaseStartedAt;
        Object.defineProperty(window, '__supplierR1Phase', {
          configurable: true,
          get: () => activePhase,
          set: (phase) => {
            const changedAt = performance.now();
            if (changedAt > phaseStartedAt) window.__supplierR1PhaseTimeline.push({
              phase: activePhase, startTime: phaseStartedAt, endTime: changedAt
            });
            activePhase = String(phase || 'idle');
            phaseStartedAt = changedAt;
            window.__supplierR1PhaseStartedAt = changedAt;
          }
        });
        if (instrument) {
        window.__supplierR1Observer?.disconnect();
        window.__supplierR1Observer = new PerformanceObserver((list) => {
          window.__supplierR1LongTasks.push(...list.getEntries().map((entry) => ({
            startTime: entry.startTime, duration: entry.duration,
            attribution: [...(entry.attribution || [])].map((item) => ({
              name: item.name, containerType: item.containerType, containerName: item.containerName,
              containerId: item.containerId
            }))
          })));
        });
        window.__supplierR1Observer.observe({ type: 'longtask', buffered: true });
        if (!window.__supplierR1GcObserver && PerformanceObserver.supportedEntryTypes.includes('gc')) {
          window.__supplierR1GcObserver = new PerformanceObserver((list) => {
            window.__supplierR1GcEvents.push(...list.getEntries().map((entry) => ({
              startTime: entry.startTime, duration: entry.duration, kind: entry.detail?.kind ?? null
            })));
          });
          window.__supplierR1GcObserver.observe({ type: 'gc', buffered: true });
        }
        if (!window.__supplierR1IdbPatched) {
          const originalTransaction = IDBDatabase.prototype.transaction;
          IDBDatabase.prototype.transaction = function (...args) {
            const transaction = originalTransaction.apply(this, args);
            if (Array.from(transaction.objectStoreNames).includes('supplier_price_offers')) {
              const record = { mode: transaction.mode, stores: Array.from(transaction.objectStoreNames),
                startedAt: performance.now(), phase: window.__supplierR1Phase || 'idle' };
              transaction.addEventListener('complete', () => {
                window.__supplierR1IdbTransactions.push({ ...record, durationMs: performance.now() - record.startedAt });
              }, { once: true });
            }
            return transaction;
          };
          window.__supplierR1IdbPatched = true;
        }
        if (!window.__supplierR1IdbRequestsPatched) {
          for (const method of ['get', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor', 'put', 'add', 'delete', 'clear']) {
            const original = IDBObjectStore.prototype[method];
            if (typeof original !== 'function') continue;
            IDBObjectStore.prototype[method] = function (...args) {
              const startedAt = performance.now();
              const storeName = this.name;
              const request = original.apply(this, args);
              if (storeName?.startsWith('supplier_') && request?.addEventListener) {
                const record = { storeName, method, phase: window.__supplierR1Phase || 'idle', startedAt };
                const finish = (status) => window.__supplierR1IdbRequests.push({ ...record, status,
                  durationMs: performance.now() - startedAt });
                request.addEventListener('success', () => finish('success'), { once: true });
                request.addEventListener('error', () => finish('error'), { once: true });
              }
              return request;
            };
          }
          for (const method of ['get', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor']) {
            const original = IDBIndex.prototype[method];
            if (typeof original !== 'function') continue;
            IDBIndex.prototype[method] = function (...args) {
              const startedAt = performance.now();
              const storeName = this.objectStore?.name;
              const request = original.apply(this, args);
              if (storeName?.startsWith('supplier_') && request?.addEventListener) {
                const record = { storeName, method: `index.${method}`, phase: window.__supplierR1Phase || 'idle', startedAt };
                const finish = (status) => window.__supplierR1IdbRequests.push({ ...record, status,
                  durationMs: performance.now() - startedAt });
                request.addEventListener('success', () => finish('success'), { once: true });
                request.addEventListener('error', () => finish('error'), { once: true });
              }
              return request;
            };
          }
          window.__supplierR1IdbRequestsPatched = true;
        }
        }
        if (!window.__supplierR1InteractionListenersInstalled) {
          document.addEventListener('input', (event) => {
            const current = window.__supplierR1Interaction;
            if (!current?.active || !['description', 'description-before-comparison'].includes(current.label)
              || event.target?.id !== 'supplier-offer-query') return;
            const inputAt = performance.now();
            if (current.inputStartedAt === null) current.inputStartedAt = inputAt;
            requestAnimationFrame(() => window.__supplierR1InputLatencySamples.push({
              label: current.label, eventToNextFrameMs: performance.now() - inputAt
            }));
          }, true);
          document.addEventListener('submit', (event) => {
            const current = window.__supplierR1Interaction;
            if (!current?.active || !event.target?.classList?.contains('supplier-offer-search')) return;
            const at = performance.now();
            current.eventAt = at;
            current.submittedAt = at;
          }, true);
          document.addEventListener('change', (event) => {
            const current = window.__supplierR1Interaction;
            if (!current?.active || !current.label.endsWith('-filter')
              || !event.target?.matches?.('.supplier-offer-filters select')) return;
            current.eventAt = performance.now();
          }, true);
          document.addEventListener('click', (event) => {
            const current = window.__supplierR1Interaction;
            if (!current?.active || !['pagination-next', 'open-comparison'].includes(current.label)) return;
            if (!event.target?.closest?.('.supplier-offer-explorer button')) return;
            current.eventAt = performance.now();
          }, true);
          window.__supplierR1InteractionListenersInstalled = true;
        }
        if (instrument) {
          let previous = performance.now();
          const frame = (now) => {
            const gap = now - previous;
            if (gap > 100) window.__supplierR1FrameGaps.push({ gapMs: gap, phase: window.__supplierR1Phase || 'idle' });
            previous = now;
            requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        }
      }, { instrument: heavyDiagnostics });

      const repository = [];
      for (let index = 0; index < repositorySamples; index += 1) {
        repository.push(await page.evaluate(() => window.__supplierR12QA.benchmarkPr2Queries()));
        if ((index + 1) % 5 === 0) process.stderr.write(`[supplier-r1] repo rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}\n`);
      }
      process.stderr.write(`[supplier-r1] repo done rows=${rowCount} cpu=${cpuRate}x\n`);
      const repositoryResultsAreCorrect = repository.every((sample) => sample.exactCount === 3
        && sample.currentCount === 2 && sample.bestSupplier === 'Distribuidor Centro'
        && sample.nameFirstCount === 10 && sample.nameHasNextPage === true
        && sample.nameNextCount === 10 && sample.assessedNameCount === 10);
      if (!repositoryResultsAreCorrect) {
        throw new Error(`PR2_R1_REPOSITORY_RESULTS_INVALID:${rowCount}:${cpuRate}:${JSON.stringify(repository[0])}`);
      }
      const exactSamples = [];
      const descriptionSamples = [];
      const comparisonDescriptionSamples = [];
      const supplierFilterSamples = [];
      const validityFilterSamples = [];
      const completenessFilterSamples = [];
      const paginationSamples = [];
      const comparisonOpenSamples = [];
      const descriptionDomSamples = [];
      const input = page.getByLabel('Código de barras o descripción');

      const resetSearch = async () => {
        await input.fill('');
        await page.waitForFunction(() => !document.querySelector('.supplier-comparison, .supplier-name-results'));
      };
      const startInteraction = async (label) => page.evaluate((name) => {
        window.__supplierR1Phase = name;
        window.__supplierR1Interaction = { label: name, active: true, startedAt: performance.now(), resultCommitAt: null,
          inputStartedAt: null, eventAt: null, submittedAt: null, reactActualDurationMs: null, commitMeasurement: null };
        const root = document.querySelector('.supplier-offer-explorer');
        const completed = () => {
          if (name === 'barcode' || name === 'open-comparison') {
            return Boolean(document.querySelector('.supplier-comparison__winner'));
          }
          if (name === 'description' || name === 'description-before-comparison') {
            return Boolean(document.querySelector('.supplier-name-results'));
          }
          if (name === 'pagination-next') {
            return [...document.querySelectorAll('.supplier-offer-pager span')]
              .some((item) => item.textContent.includes('Página 2'));
          }
          return Boolean(document.querySelector('.supplier-name-results__heading'));
        };
        const observer = new MutationObserver(() => {
          const current = window.__supplierR1Interaction;
          if (!current?.active || current.resultCommitAt !== null || !completed()) return;
          current.resultCommitAt = performance.now();
          current.commitMeasurement = 'production-dom-mutation';
          observer.disconnect();
        });
        if (root) observer.observe(root, { childList: true, characterData: true, subtree: true });
        if (name.endsWith('-filter') && root) {
          const onChange = (event) => {
            if (!event.target.matches('.supplier-offer-filters select')) return;
            root.removeEventListener('change', onChange, true);
            requestAnimationFrame(() => {
              const current = window.__supplierR1Interaction;
              if (!current?.active || current.resultCommitAt !== null) return;
              current.resultCommitAt = performance.now();
              current.commitMeasurement = 'production-filter-next-frame';
              observer.disconnect();
            });
          };
          root.addEventListener('change', onChange, true);
        }
        window.__supplierR1InteractionObserver = observer;
      }, label);
      const finishInteraction = async (label, collection) => {
        const record = await page.evaluate(async () => {
          const current = window.__supplierR1Interaction;
          if (current?.active && current.resultCommitAt === null) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
            if (current.resultCommitAt === null) {
              current.resultCommitAt = performance.now();
              current.commitMeasurement = 'post-action-next-frame';
            }
          }
          return current ? { ...current, elapsedToResultCommitMs: current.resultCommitAt === null
            ? null : current.resultCommitAt - (current.inputStartedAt ?? current.eventAt ?? current.startedAt),
          automationLeadMs: current.eventAt === null ? null : current.eventAt - current.startedAt,
          elapsedFromInputEventMs: current.eventAt === null ? null : current.resultCommitAt - current.eventAt,
          typingDurationMs: current.submittedAt === null || current.inputStartedAt === null
            ? null : current.submittedAt - current.inputStartedAt,
          elapsedAfterSubmitMs: current.submittedAt === null || current.resultCommitAt === null
            ? null : current.resultCommitAt - current.submittedAt } : null;
        });
        if (!record || record.elapsedToResultCommitMs === null) throw new Error(`R1_REACT_COMMIT_NOT_CAPTURED:${label}`);
        record.label = label;
        collection.push(record);
        await page.evaluate(() => {
          if (window.__supplierR1Interaction) window.__supplierR1Interaction.active = false;
          window.__supplierR1Phase = 'idle';
        });
      };

      for (let index = 0; index < uiSamples; index += 1) {
        process.stderr.write(`[supplier-r1] ui rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}/${uiSamples} barcode\n`);
        await resetSearch();
        await startInteraction('barcode');
        await input.fill(fixture.barcode);
        await input.press('Enter');
        await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor({ timeout: 30_000 });
        const exactCards = await page.locator('.supplier-offer-card').count();
        if (exactCards !== 3) throw new Error(`PR2_R1_EXACT_DOM_INVALID:${rowCount}:${cpuRate}:${exactCards}`);
        await finishInteraction('barcode', exactSamples);

        process.stderr.write(`[supplier-r1] ui rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}/${uiSamples} description\n`);
        await resetSearch();
        await startInteraction('description');
        await input.pressSequentially('producto semanal', { delay: 8 });
        await input.press('Enter');
        await page.getByRole('heading', { name: 'Coincidencias por descripción' }).waitFor({ timeout: 30_000 });
        const descriptionCards = await page.locator('.supplier-name-result').count();
        if (descriptionCards !== 10) throw new Error(`PR2_R1_DESCRIPTION_DOM_INVALID:${rowCount}:${cpuRate}:${descriptionCards}`);
        descriptionDomSamples.push(await page.evaluate(() => ({
          resultCards: document.querySelectorAll('.supplier-name-result').length,
          offerCards: document.querySelectorAll('.supplier-offer-card').length,
          detailListsMounted: document.querySelectorAll('.supplier-offer-card__details dl').length,
          detailsButtonsMounted: document.querySelectorAll('.supplier-offer-card__details button').length
        })));
        await finishInteraction('description', descriptionSamples);
      }

      for (let index = 0; index < uiSamples; index += 1) {
        process.stderr.write(`[supplier-r1] filters rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}\n`);
        const providerFilter = page.locator('.supplier-offer-filters label').nth(0).locator('select');
        await startInteraction('supplier-filter');
        await providerFilter.selectOption('pr2-perf-centro');
        await page.waitForFunction(() => document.querySelector('.supplier-name-results__heading')?.textContent.includes('oferta(s)'));
        await finishInteraction('supplier-filter', supplierFilterSamples);
        await providerFilter.selectOption('all');

        const validityFilter = page.locator('.supplier-offer-filters label').nth(1).locator('select');
        await startInteraction('validity-filter');
        await validityFilter.selectOption('current');
        await page.waitForFunction(() => document.querySelector('.supplier-name-results__heading')?.textContent.includes('oferta(s)'));
        await finishInteraction('validity-filter', validityFilterSamples);
        await validityFilter.selectOption('all');

        const commercialFilter = page.locator('.supplier-offer-filters label').nth(2).locator('select');
        await startInteraction('commercial-filter');
        await commercialFilter.selectOption('complete');
        await page.waitForFunction(() => document.querySelector('.supplier-name-results__heading')?.textContent.includes('oferta(s)'));
        await finishInteraction('commercial-filter', completenessFilterSamples);
        await commercialFilter.selectOption('all');
      }

      for (let index = 0; index < uiSamples; index += 1) {
        process.stderr.write(`[supplier-r1] pagination rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}\n`);
        if (index > 0) {
          await page.getByRole('button', { name: 'Anterior', exact: true }).click();
          await page.getByText('Página 1 · hay más', { exact: true }).waitFor();
        }
        await startInteraction('pagination-next');
        await page.getByRole('button', { name: 'Siguiente', exact: true }).click();
        await page.getByText('Página 2 · hay más', { exact: true }).waitFor();
        await finishInteraction('pagination-next', paginationSamples);
      }

      for (let index = 0; index < uiSamples; index += 1) {
        process.stderr.write(`[supplier-r1] comparison rows=${rowCount} cpu=${cpuRate}x sample=${index + 1}\n`);
        await resetSearch();
        await startInteraction('description-before-comparison');
        await input.fill('producto semanal');
        await input.press('Enter');
        await page.getByRole('heading', { name: 'Coincidencias por descripción' }).waitFor();
        await finishInteraction('description-before-comparison', comparisonDescriptionSamples);
        const details = page.locator('.supplier-name-result').first().locator('.supplier-offer-card__details summary');
        await details.click();
        const compareButton = page.getByRole('button', { name: /Comparar todas las ofertas de/u }).first();
        await compareButton.waitFor();
        await startInteraction('open-comparison');
        await compareButton.click();
        await page.getByText('Mejor precio vigente acreditado', { exact: true }).waitFor();
        await finishInteraction('open-comparison', comparisonOpenSamples);
      }

      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));
      const metrics = await page.evaluate(() => ({
        phaseTimeline: [...window.__supplierR1PhaseTimeline,
          { phase: window.__supplierR1Phase || 'idle', startTime: window.__supplierR1PhaseStartedAt || 0,
            endTime: performance.now() }],
        longTasks: [...window.__supplierR1LongTasks],
        frameGapsOver100Ms: [...window.__supplierR1FrameGaps],
        profilerCommits: [...window.__supplierR1ProfilerSamples],
        inputLatencySamples: [...window.__supplierR1InputLatencySamples],
        idbTransactions: [...window.__supplierR1IdbTransactions],
        idbRequests: [...window.__supplierR1IdbRequests],
        gcEvents: [...window.__supplierR1GcEvents],
        gcEventsSupported: PerformanceObserver.supportedEntryTypes.includes('gc'),
        heapUsedBytes: performance.memory?.usedJSHeapSize ?? null
      }));
      const taskPhaseAtStart = (task) => metrics.phaseTimeline.find((phase) => task.startTime >= phase.startTime
        && task.startTime < phase.endTime)?.phase || 'unattributed';
      metrics.longTasks = metrics.longTasks.map((task) => ({ ...task, phase: taskPhaseAtStart(task) }));
      records.push({
        rowCountPerSupplier: rowCount,
        totalPublishedOffers: fixture.totalOffers,
        cpuThrottleRate: cpuRate,
        repositorySampleCount: repositorySamples,
        uiSampleCountPerMode: uiSamples,
        repository: {
          exactSearch: summarize(repository.map((sample) => sample.exactMs)),
          comparison: summarize(repository.map((sample) => sample.comparisonMs)),
          descriptionFirstPage: summarize(repository.map((sample) => sample.nameFirstMs)),
          descriptionAssessment: summarize(repository.map((sample) => sample.assessmentMs)),
          descriptionContinuation: summarize(repository.map((sample) => sample.nameNextMs)),
          rawSamples: repository,
          descriptionAssessmentCounts: [...new Set(repository.map((sample) => sample.assessedNameCount))],
          exactCounts: [...new Set(repository.map((sample) => sample.exactCount))],
          currentCounts: [...new Set(repository.map((sample) => sample.currentCount))],
          bestSuppliers: [...new Set(repository.map((sample) => sample.bestSupplier))]
        },
        ui: {
          barcodeToReactCommit: summarize(exactSamples.map((sample) => sample.elapsedToResultCommitMs)),
          barcodeSubmitToReactCommit: summarize(exactSamples.map((sample) => sample.elapsedAfterSubmitMs)),
          barcodeReactActualDuration: summarize(exactSamples.map((sample) => sample.reactActualDurationMs)
            .filter(Number.isFinite)),
          descriptionToReactCommit: summarize(descriptionSamples.map((sample) => sample.elapsedToResultCommitMs)),
          descriptionTypingDuration: summarize(descriptionSamples.map((sample) => sample.typingDurationMs)),
          descriptionSubmitToReactCommit: summarize(descriptionSamples.map((sample) => sample.elapsedAfterSubmitMs)),
          descriptionInputEventToNextFrame: summarize(metrics.inputLatencySamples
            .filter((sample) => sample.label === 'description').map((sample) => sample.eventToNextFrameMs)),
          descriptionReactActualDuration: summarize(descriptionSamples.map((sample) => sample.reactActualDurationMs)
            .filter(Number.isFinite)),
          descriptionBeforeComparisonSubmitToReactCommit: summarize(comparisonDescriptionSamples
            .map((sample) => sample.elapsedAfterSubmitMs)),
          providerFilter: summarize(supplierFilterSamples.map((sample) => sample.elapsedToResultCommitMs)),
          validityFilter: summarize(validityFilterSamples.map((sample) => sample.elapsedToResultCommitMs)),
          commercialCompletenessFilter: summarize(completenessFilterSamples.map((sample) => sample.elapsedToResultCommitMs)),
          pagination: summarize(paginationSamples.map((sample) => sample.elapsedToResultCommitMs)),
          openComparison: summarize(comparisonOpenSamples.map((sample) => sample.elapsedToResultCommitMs)),
          descriptionDom: descriptionDomSamples,
          rawBarcodeSamples: exactSamples,
          rawDescriptionSamples: descriptionSamples,
          rawDescriptionBeforeComparisonSamples: comparisonDescriptionSamples,
          rawSupplierFilterSamples: supplierFilterSamples,
          rawValidityFilterSamples: validityFilterSamples,
          rawCompletenessFilterSamples: completenessFilterSamples,
          rawPaginationSamples: paginationSamples,
          rawOpenComparisonSamples: comparisonOpenSamples
        },
        longTaskCount: metrics.longTasks.length,
        longTaskMaxMs: Number(Math.max(0, ...metrics.longTasks.map((entry) => entry.duration)).toFixed(2)),
        longTasks: metrics.longTasks,
        frameGapCountOver100Ms: metrics.frameGapsOver100Ms.length,
        frameGapMaxMs: Number(Math.max(0, ...metrics.frameGapsOver100Ms.map((entry) => entry.gapMs)).toFixed(2)),
        frameGapsOver100Ms: metrics.frameGapsOver100Ms,
        phaseTimeline: metrics.phaseTimeline,
        indexedDbTransactionCount: metrics.idbTransactions.length,
        indexedDbTransactions: metrics.idbTransactions,
        indexedDbRequestCount: metrics.idbRequests.length,
        indexedDbRequests: metrics.idbRequests,
        gcEventCount: metrics.gcEvents.length,
        gcEventsSupported: metrics.gcEventsSupported,
        gcEvents: metrics.gcEvents,
        heapBeforeBytes,
        heapUsedBytes: metrics.heapUsedBytes,
        profilerCommitCount: metrics.profilerCommits.length,
        reactProfilerEnabled: metrics.profilerCommits.length > 0,
        profilerCommits: metrics.profilerCommits
      });
      process.stderr.write(`[supplier-r1] point done rows=${rowCount} cpu=${cpuRate}x\n`);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await cdp.detach();
    }
  }

  const report = {
    browser: await page.evaluate(() => navigator.userAgent),
    diagnosticInstrumentation: heavyDiagnostics ? 'React Profiler plus PerformanceObserver/IDB request patches/frame sampling' : 'React Profiler plus interaction markers; PerformanceObserver/IDB request patches/frame sampling disabled',
    methodology: 'Browser-monotonic start-to-React-Profiler commit, continuous description keystrokes, explicit Enter, plus separate repository/query/comparison timings and browser long-task/frame observations.',
    samplesPerUiMode: uiSamples,
    repositorySamplesPerPoint: repositorySamples,
    records,
    externalRequests,
    pageErrors,
    physicalAndroidAvailable: false
  };
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ outputPath, summary: records.map(({ rowCountPerSupplier, cpuThrottleRate, repository, ui, longTaskMaxMs, frameGapMaxMs }) => ({
    rowCountPerSupplier, cpuThrottleRate, repository, ui: {
      barcodeToReactCommit: ui.barcodeToReactCommit,
        barcodeSubmitToReactCommit: ui.barcodeSubmitToReactCommit,
      barcodeReactActualDuration: ui.barcodeReactActualDuration,
      descriptionToReactCommit: ui.descriptionToReactCommit,
        descriptionSubmitToReactCommit: ui.descriptionSubmitToReactCommit,
        descriptionTypingDuration: ui.descriptionTypingDuration,
      descriptionReactActualDuration: ui.descriptionReactActualDuration
    }, longTaskMaxMs, frameGapMaxMs
  })), externalRequests, pageErrors }, null, 2)}\n`);
  if (externalRequests.length || pageErrors.length) throw new Error(`PR2_R1_UI_PERF_RUNTIME_FAILED:${JSON.stringify({ externalRequests, pageErrors })}`);
} finally {
  await context.close().catch(() => {});
  await rm(profileDirectory, { recursive: true, force: true });
}
