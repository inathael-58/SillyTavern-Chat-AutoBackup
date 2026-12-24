import assert from 'node:assert/strict';
import test from 'node:test';
import { createSnapshotStorage } from '../snapshot-storage.js';

function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
}

function mockIndexedDb(t) {
    const stores = new Map(['meta', 'payload', 'sigs', 'cache'].map(name => [name, new Map()]));
    let nextId = 1;
    const db = {
        objectStoreNames: { contains: name => stores.has(name) },
        transaction(names) {
            const tx = {
                objectStore(name) {
                    assert([names].flat().includes(name));
                    const rows = stores.get(name);
                    return {
                        add(value) {
                            const id = nextId++;
                            rows.set(id, { ...value, id });
                            return request(id);
                        },
                        put: value => rows.set(value.id ?? value.k, value),
                        get: key => request(rows.get(key)),
                        getAll: () => request([...rows.values()]),
                        delete: key => rows.delete(key),
                        clear: () => rows.clear(),
                    };
                },
            };
            // Finish after the request callbacks and their promise continuations.
            setImmediate(() => tx.oncomplete?.());
            return tx;
        },
    };

    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open: () => request(db) } });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'indexedDB', original);
        else delete globalThis.indexedDB;
    });
}

const payload = { enc: 'raw', data: 'snapshot text' };
const sigs = { head: 'header', msgs: ['message'] };

test('deleting snapshots removes only their metadata, payloads, and signatures', async t => {
    mockIndexedDb(t);
    const onDelete = t.mock.fn();
    const onLocalSnapshot = t.mock.fn();
    const storage = createSnapshotStorage({ onDelete, onLocalSnapshot });
    const removed = await storage.dbAdd({ key: 'chat', ts: 1 }, payload, sigs);
    const kept = await storage.dbAdd({ key: 'chat', ts: 2 }, payload, sigs);
    assert.equal(onLocalSnapshot.mock.callCount(), 2);

    await storage.dbDelete([]);
    assert.equal(onDelete.mock.callCount(), 0);
    await storage.dbDelete([removed]);

    assert.deepEqual(onDelete.mock.calls.map(call => call.arguments), [[[removed]]]);
    assert.deepEqual((await storage.dbAllMeta()).map(meta => meta.id), [kept]);
    assert.equal(await storage.dbPayload(removed), undefined);
    assert.equal(await storage.dbGetSigs(removed), undefined);
    assert.equal((await storage.dbPayload(kept)).data, payload.data);
    assert.deepEqual((await storage.dbGetSigs(kept)).msgs, sigs.msgs);
});

test('clearing backups removes snapshots and keeps the fingerprint cache', async t => {
    mockIndexedDb(t);
    const onClear = t.mock.fn();
    const storage = createSnapshotStorage({ onClear });
    const id = await storage.dbAdd({ key: 'chat', ts: 1, cloud: 2 }, payload, sigs);
    const cacheEntry = { k: 'card:test', fp: 'fingerprint', h: 'hash' };
    await storage.dbPutCacheMany([cacheEntry]);

    await storage.dbClearAll();

    assert.equal(onClear.mock.callCount(), 1);
    assert.deepEqual(await storage.dbAllMeta(), []);
    assert.equal(await storage.dbPayload(id), undefined);
    assert.equal(await storage.dbGetSigs(id), undefined);
    assert.deepEqual(await storage.dbAllCache(), [cacheEntry]);
});
