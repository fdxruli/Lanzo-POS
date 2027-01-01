// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ subscribe: vi.fn() }));
vi.mock('../../auth/actorRuntimeController.js', () => ({ actorRuntimeController: runtime }));
import { byCode } from '../../../../scripts/qa/supplier-catalog/r18-reader.js';

const context = {
  actorKey: 'admin:qa', sessionId: 'qa-session', deviceRef: 'device', generation: 3,
  tenant: { databaseName: 'qa', opaqueId: 'a', generation: 4 }
};
let close;
afterEach(() => {
  close?.();
  vi.unstubAllGlobals();
});

function setup() {
  let reader;
  runtime.subscribe.mockImplementation(fn => { close = fn; return () => {}; });
  vi.stubGlobal('Worker', class {
    constructor() { reader = this; }
    postMessage(data) { this.sent = data; }
    terminate = vi.fn();
    reply(overrides = {}) {
      this.onmessage({ data: { ...this.sent, result: { rows: [] }, ...overrides } });
    }
  });
  const handle = { assertCurrent: vi.fn(() => context) };
  const pending = byCode(handle, '0007', { pageSize: 10 });
  return { handle, pending, reader };
}

it('rejects a late read on A to B to A even if the actor key and session are unchanged', async () => {
  const { handle, pending, reader } = setup();
  close();
  handle.assertCurrent.mockReturnValue({ ...context, generation: 5, tenant: { ...context.tenant, generation: 6 } });
  const current = byCode(handle, '0007', { pageSize: 10 });
  reader.reply();
  await expect(pending).rejects.toThrow('STALE');
  expect(reader.terminate).toHaveBeenCalledOnce();
  close();
  await expect(current).rejects.toThrow('STALE');
});

it('checks both request identity and current authority before exposing a read', async () => {
  const { reader, pending, handle } = setup();
  expect(reader.sent).not.toHaveProperty('sessionId');
  reader.reply({ token: 'foreign' });
  reader.reply({ requestId: 'other' });
  expect(handle.assertCurrent).toHaveBeenCalledOnce();
  handle.assertCurrent.mockImplementation(() => { throw Error('revoked'); });
  reader.reply();
  await expect(pending).rejects.toThrow('revoked');
});
