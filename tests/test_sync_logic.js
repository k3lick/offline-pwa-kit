/* Node tests for the sync-queue core in web/kit/sync.js.
 * Run: node tests/test_sync_logic.js
 *
 * The queue core is storage-agnostic, so these tests use an in-memory
 * adapter. "Survives a page reload" is tested by creating a NEW SyncQueue
 * over the SAME adapter backing store — exactly what happens when the page
 * reloads and re-opens IndexedDB (the browser adapter itself needs a real
 * browser and is not exercised here).
 */
'use strict';

const assert = require('node:assert');
const { nextBackoff, SyncQueue } = require('../web/kit/sync.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok -', name);
  } catch (err) {
    failed++;
    console.error('FAIL -', name, '\n  ', err.message);
  }
}

function memoryAdapter(backing) {
  backing = backing || { entries: [] };
  return {
    backing,
    load: async () => JSON.parse(JSON.stringify(backing.entries)),
    save: async (entries) => { backing.entries = JSON.parse(JSON.stringify(entries)); }
  };
}

(async () => {
  // -- backoff -------------------------------------------------------------
  await test('nextBackoff grows exponentially', () => {
    const noJitter = { random: () => 0.5 }; // jitter term = 0
    assert.strictEqual(nextBackoff(0, noJitter), 1000);
    assert.strictEqual(nextBackoff(1, noJitter), 2000);
    assert.strictEqual(nextBackoff(2, noJitter), 4000);
    assert.strictEqual(nextBackoff(3, noJitter), 8000);
  });

  await test('nextBackoff caps at max', () => {
    const noJitter = { random: () => 0.5 };
    assert.strictEqual(nextBackoff(20, noJitter), 60000);
    assert.strictEqual(nextBackoff(20, { ...noJitter, max: 5000 }), 5000);
  });

  await test('nextBackoff jitter stays within +/-25%', () => {
    for (let i = 0; i < 50; i++) {
      const v = nextBackoff(2); // base 4000
      assert.ok(v >= 3000 && v <= 5000, `jitter out of range: ${v}`);
    }
  });

  // -- queue basics ----------------------------------------------------------
  await test('enqueue + flush success drains the queue', async () => {
    const q = new SyncQueue(memoryAdapter());
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    await q.enqueue({ id: 'b', data: { v: 2 }, updated_at: 1 });
    assert.strictEqual(await q.pending(), 2);
    const result = await q.flush(async (records) => ({
      accepted: records.map((r) => r.id), stale: []
    }), 1000);
    assert.strictEqual(result.sent, 2);
    assert.strictEqual(result.remaining, 0);
    assert.strictEqual(await q.pending(), 0);
  });

  await test('re-enqueue same id keeps only the newest snapshot', async () => {
    const q = new SyncQueue(memoryAdapter());
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    await q.enqueue({ id: 'a', data: { v: 2 }, updated_at: 2 });
    const entries = await q.entries();
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].record.data.v, 2);
  });

  await test('stale results are dropped from the queue too', async () => {
    const q = new SyncQueue(memoryAdapter());
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    const result = await q.flush(async () => ({ accepted: [], stale: ['a'] }), 1000);
    assert.strictEqual(result.remaining, 0);
  });

  // -- failure + retry --------------------------------------------------------
  await test('flush failure keeps entries and schedules backoff retry', async () => {
    const q = new SyncQueue(memoryAdapter(), { random: () => 0.5 });
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    const result = await q.flush(async () => { throw new Error('offline'); }, 10000);
    assert.strictEqual(result.remaining, 1);
    assert.strictEqual(result.nextRetryAt, 10000 + 2000); // attempt 1 -> 2s
    const entries = await q.entries();
    assert.strictEqual(entries[0].attempts, 1);
  });

  await test('entries not yet due are not sent', async () => {
    const q = new SyncQueue(memoryAdapter(), { random: () => 0.5 });
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    await q.flush(async () => { throw new Error('offline'); }, 10000);
    let called = false;
    const result = await q.flush(async () => { called = true; return { accepted: ['a'] }; }, 11000);
    assert.strictEqual(called, false); // nextRetryAt is 12000
    assert.strictEqual(result.sent, 0);
    // ...but once due, it sends.
    const result2 = await q.flush(async () => ({ accepted: ['a'], stale: [] }), 12000);
    assert.strictEqual(result2.sent, 1);
    assert.strictEqual(result2.remaining, 0);
  });

  await test('backoff grows across repeated failures', async () => {
    const q = new SyncQueue(memoryAdapter(), { random: () => 0.5 });
    await q.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    const fail = async () => { throw new Error('offline'); };
    let r = await q.flush(fail, 0);
    assert.strictEqual(r.nextRetryAt, 2000);
    r = await q.flush(fail, 2000);
    assert.strictEqual(r.nextRetryAt, 2000 + 4000);
    r = await q.flush(fail, 6000);
    assert.strictEqual(r.nextRetryAt, 6000 + 8000);
  });

  // -- persistence across "reload" ---------------------------------------------
  await test('queue survives a reload (new instance, same storage)', async () => {
    const backing = { entries: [] };
    const q1 = new SyncQueue(memoryAdapter(backing));
    await q1.enqueue({ id: 'a', data: { v: 1 }, updated_at: 1 });
    await q1.enqueue({ id: 'b', data: { v: 2 }, updated_at: 1 });
    await q1.flush(async () => { throw new Error('offline'); }, 5000);

    // Simulate page reload: brand-new queue over the same stored data.
    const q2 = new SyncQueue(memoryAdapter(backing));
    assert.strictEqual(await q2.pending(), 2);
    const entries = await q2.entries();
    assert.strictEqual(entries[0].attempts, 1); // retry state survived too
    const result = await q2.flush(
      async (records) => ({ accepted: records.map((r) => r.id), stale: [] }),
      999999
    );
    assert.strictEqual(result.remaining, 0);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
