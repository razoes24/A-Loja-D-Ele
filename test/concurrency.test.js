'use strict';
// Várias threads, cada uma com a sua ligação ao MESMO ficheiro de base de dados, tentam marcar o
// mesmo slot exatamente ao mesmo tempo. Só uma pode ter sucesso; as restantes recebem 409.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');

if (!isMainThread) {
  const { openDb } = require('../src/db');
  const bookings = require('../src/services/bookings');
  const { localToDate } = require('../src/lib/time');
  (async () => {
    const db = await openDb(workerData.file);
    const input = bookings.validatePublicInput({
      serviceId: workerData.serviceId, date: '2026-10-16', time: workerData.time,
      name: `Cliente ${workerData.i}`, email: `c${workerData.i}@example.com`, phone: `91234567${workerData.i}`, consent: true,
    });
    // Barreira: todas as threads arrancam ao mesmo tempo
    const flag = new Int32Array(workerData.barrier);
    Atomics.add(flag, 1, 1);
    Atomics.wait(flag, 0, 0);
    let result;
    try {
      const row = await bookings.createBooking(db, input, { source: 'online', now: localToDate('2026-10-12', '10:00') });
      result = { ok: true, id: row.id };
    } catch (e) {
      result = { ok: false, status: e.status || 500, message: e.message };
    }
    db.close();
    parentPort.postMessage(result);
  })();
} else {
  const { testDb, tempDbFile, serviceId } = require('./helpers');

  async function race(file, sid, times) {
    const barrier = new SharedArrayBuffer(8);
    const flag = new Int32Array(barrier);
    const workers = times.map((time, i) => new Worker(__filename, { workerData: { file, serviceId: sid, time, i, barrier } }));
    const results = workers.map((w) => new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); }));
    while (Atomics.load(flag, 1) < workers.length) await new Promise((r) => setTimeout(r, 5));
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    return Promise.all(results);
  }

  test('concorrência: N marcações simultâneas no mesmo slot -> exatamente 1 sucesso', async () => {
    const file = tempDbFile();
    const db = await testDb(file);
    const sid = serviceId(db, 'Corte');

    const results = await race(file, sid, Array(8).fill('10:00'));
    const ok = results.filter((r) => r.ok);
    const conflicts = results.filter((r) => !r.ok);
    assert.equal(ok.length, 1, JSON.stringify(results));
    assert.ok(conflicts.every((r) => r.status === 409), JSON.stringify(conflicts));

    // Sobreposição parcial em simultâneo: 11:00–11:30 e 11:15–11:45 sobrepõem-se, só uma pode passar
    const results2 = await race(file, sid, ['11:00', '11:15', '11:00', '11:15']);
    assert.equal(results2.filter((r) => r.ok).length, 1, JSON.stringify(results2));

    assert.equal((await db.get("SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed'")).n, 2);
  });
}
