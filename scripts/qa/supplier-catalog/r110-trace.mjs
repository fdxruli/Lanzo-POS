// Diagnostic only. Use the renderer main thread that produced the marks.
// Nested events overlap. These durations cannot be summed as CPU.
export async function traceMain(cdp, page) {
  const events = [];
  cdp.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  await cdp.send('Tracing.start', {
    categories: 'devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing,v8',
    transferMode: 'ReportEvents'
  });
  await page.evaluate(() => performance.mark('supplier-start'));
  return async () => {
    const finish = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    const { dataLossOccurred } = await finish;
    const first = events.find((e) => e.name === 'supplier-start');
    const main = events.filter((e) => e.pid === first.pid && e.tid === first.tid && e.ts >= first.ts);
    const marks = main.filter((e) => e.name.startsWith('supplier-')).sort((a, b) => a.ts - b.ts);
    const tasks = main
      .filter((e) => e.name === 'RunTask' && e.dur >= 50000)
      .map((task) => {
        const inside = main.filter(
          (e) => e !== task && e.ts >= task.ts && e.ts < task.ts + task.dur && e.dur >= 1000
        );
        return {
          ms: task.dur / 1000,
          phase: marks.filter((e) => e.ts <= task.ts).at(-1)?.name,
          start: (task.ts - first.ts) / 1000,
          events: inside
            .sort((a, b) => b.dur - a.dur)
            .slice(0, 15)
            .map((e) => {
              const { url, functionName, lineNumber, columnNumber, type } = e.args?.data || {};
              return {
                event: e.name,
                ms: e.dur / 1000,
                type,
                asset: url?.split('/').at(-1),
                functionName,
                lineNumber,
                columnNumber
              };
            })
        };
      });
    return { dataLossOccurred, tasks };
  };
}
