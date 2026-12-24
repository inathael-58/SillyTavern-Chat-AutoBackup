const DB_NAME = 'ST_ChatAutoBackup';
const DB_VERSION = 3;
export const META = 'meta';
const PAYLOAD = 'payload';
const SIGS = 'sigs';        // per-snapshot message signatures, used to describe what changed
const CACHE = 'cache';      // persisted card/persona fingerprint hashes (avoids full re-reads on cold start)

// ---------------------------------------------------------------- compression

const canGzip = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

export async function pack(text) {
    if (!canGzip) return { enc: 'raw', data: text };
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    const data = await new Response(stream).blob();
    return { enc: 'gzip', data };
}

export async function unpack(rec) {
    if (rec.enc === 'raw') return rec.data;
    const stream = rec.data.stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
}

export function reqP(req) {
    return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}

export function txDone(tx) {
    return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

export function createSnapshotStorage({ toast, log, onLocalSnapshot }) {
    let dbPromise = null;
    let dbConn = null;

    function resetDb() {
        const d = dbConn;
        dbPromise = null;
        dbConn = null;
        try { d?.close(); } catch { /* already gone */ }
    }

    /**
     * A connection the browser dropped under us. iOS/iPadOS Safari loses it after the app was in
     * the background ("Connection to Indexed Database server lost. Refresh the page to try again.")
     * and every later transaction on it fails until a new connection is opened.
     */
    function isDeadDbError(e) {
        if (!e || e.name === 'QuotaExceededError') return false;
        return e.name === 'InvalidStateError' || e.name === 'UnknownError'
            || /connection|server lost|closing|closed|database/i.test(String(e.message ?? ''));
    }

    /** Run `fn(db)`; if the connection turned out to be dead, reopen it and try once more. */
    async function withDb(fn) {
        try {
            return await fn(await db());
        } catch (e) {
            if (!isDeadDbError(e)) throw e;
            console.warn(log, 'IndexedDB connection lost — reopening', e);
            resetDb();
            return await fn(await db());
        }
    }

    const DB_OPEN_TIMEOUT_MS = 10000;

    function db() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            let timedOut = false;
            // A broken IndexedDB on iOS can leave open() hanging with no answer at all.
            const timer = setTimeout(() => {
                timedOut = true;
                dbPromise = null;
                reject(new Error('เปิดฐานข้อมูลในเครื่อง (IndexedDB) ไม่ตอบสนอง'));
            }, DB_OPEN_TIMEOUT_MS);
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const d = req.result;
                if (!d.objectStoreNames.contains(META)) {
                    const s = d.createObjectStore(META, { keyPath: 'id', autoIncrement: true });
                    s.createIndex('key', 'key', { unique: false });
                    s.createIndex('ts', 'ts', { unique: false });
                }
                if (!d.objectStoreNames.contains(PAYLOAD)) {
                    d.createObjectStore(PAYLOAD, { keyPath: 'id' });
                }
                if (!d.objectStoreNames.contains(SIGS)) {
                    d.createObjectStore(SIGS, { keyPath: 'id' });
                }
                if (!d.objectStoreNames.contains(CACHE)) {
                    d.createObjectStore(CACHE, { keyPath: 'k' });
                }
            };
            req.onblocked = () => toast.warn('มีแท็บ SillyTavern อื่นที่ยังใช้ extension เวอร์ชันเก่าอยู่ — ปิดหรือรีเฟรชแท็บนั้นก่อน');
            req.onsuccess = () => {
                clearTimeout(timer);
                const d = req.result;
                if (timedOut) { d.close(); return; }
                // Let a newer version in another tab upgrade the database.
                d.onversionchange = () => { d.close(); if (dbConn === d) resetDb(); };
                // The browser closed it for us (iOS Safari does this after the app sits in the background).
                d.onclose = () => { if (dbConn === d) resetDb(); };
                dbConn = d;
                resolve(d);
            };
            req.onerror = () => { clearTimeout(timer); if (!timedOut) dbPromise = null; reject(req.error); };
        });
        return dbPromise;
    }

    async function dbAdd(meta, payload, sigs) {
        return withDb(async d => {
            const tx = d.transaction([META, PAYLOAD, SIGS], 'readwrite');
            const id = await reqP(tx.objectStore(META).add(meta));
            tx.objectStore(PAYLOAD).put({ id, ...payload });
            if (sigs) tx.objectStore(SIGS).put({ id, head: sigs.head, msgs: sigs.msgs });
            await txDone(tx);
            if (!meta.cloud) onLocalSnapshot(meta.key);
            return id;
        });
    }

    async function dbPutMeta(meta, sigs) {
        return withDb(async d => {
            const tx = d.transaction([META, SIGS], 'readwrite');
            tx.objectStore(META).put(meta);
            if (sigs) tx.objectStore(SIGS).put({ id: meta.id, head: sigs.head, msgs: sigs.msgs });
            await txDone(tx);
        });
    }

    /** Mark a snapshot as uploaded — only if it still exists (it may have been merged or pruned meanwhile). */
    async function dbMarkCloud(id, ts) {
        return withDb(async d => {
            const tx = d.transaction(META, 'readwrite');
            const store = tx.objectStore(META);
            const req = store.get(id);
            req.onsuccess = () => { if (req.result) store.put({ ...req.result, cloud: ts }); };
            await txDone(tx);
        });
    }

    async function dbGetSigs(id) {
        return withDb(async d => {
            const tx = d.transaction(SIGS, 'readonly');
            return await reqP(tx.objectStore(SIGS).get(id));
        });
    }

    async function dbGetSigsMany(ids) {
        if (!ids.length) return [];
        return withDb(async d => {
            const tx = d.transaction(SIGS, 'readonly');
            const store = tx.objectStore(SIGS);
            const rows = await Promise.all(ids.map(id => reqP(store.get(id))));
            return rows.filter(Boolean);
        });
    }

    async function dbAllSigs() {
        return withDb(async d => {
            const tx = d.transaction(SIGS, 'readonly');
            return await reqP(tx.objectStore(SIGS).getAll());
        });
    }

    async function dbMetaByKey(key) {
        return withDb(async d => {
            const tx = d.transaction(META, 'readonly');
            const list = await reqP(tx.objectStore(META).index('key').getAll(key));
            return list.sort((a, b) => b.ts - a.ts);
        });
    }

    async function dbAllMeta() {
        return withDb(async d => {
            const tx = d.transaction(META, 'readonly');
            const list = await reqP(tx.objectStore(META).getAll());
            return list.sort((a, b) => b.ts - a.ts);
        });
    }

    async function dbPayload(id) {
        return withDb(async d => {
            const tx = d.transaction(PAYLOAD, 'readonly');
            return await reqP(tx.objectStore(PAYLOAD).get(id));
        });
    }

    async function dbDelete(ids) {
        if (!ids.length) return;
        if (recentSnapText && ids.includes(recentSnapText.id)) recentSnapText = null;
        return withDb(async d => {
            const tx = d.transaction([META, PAYLOAD, SIGS], 'readwrite');
            for (const id of ids) {
                tx.objectStore(META).delete(id);
                tx.objectStore(PAYLOAD).delete(id);
                tx.objectStore(SIGS).delete(id);
            }
            await txDone(tx);
        });
    }

    async function dbClearAll() {
        recentSnapText = null;
        return withDb(async d => {
            const tx = d.transaction([META, PAYLOAD, SIGS], 'readwrite');
            for (const name of [META, PAYLOAD, SIGS]) tx.objectStore(name).clear();
            await txDone(tx);
        });
    }

    async function dbAllCache() {
        return withDb(async d => {
            if (!d.objectStoreNames.contains(CACHE)) return [];
            const tx = d.transaction(CACHE, 'readonly');
            return await reqP(tx.objectStore(CACHE).getAll());
        });
    }

    async function dbPutCacheMany(entries) {
        if (!entries.length) return;
        return withDb(async d => {
            if (!d.objectStoreNames.contains(CACHE)) return;
            const tx = d.transaction(CACHE, 'readwrite');
            const store = tx.objectStore(CACHE);
            for (const rec of entries) store.put(rec);
            await txDone(tx);
        });
    }

    async function dbDeleteCache(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        if (!list.length) return;
        return withDb(async d => {
            if (!d.objectStoreNames.contains(CACHE)) return;
            const tx = d.transaction(CACHE, 'readwrite');
            const store = tx.objectStore(CACHE);
            for (const k of list) store.delete(k);
            await txDone(tx);
        });
    }

    return {
        db, resetDb, withDb, dbAdd, dbPutMeta, dbMarkCloud, dbGetSigs, dbGetSigsMany,
        dbAllSigs, dbMetaByKey, dbAllMeta, dbPayload, dbDelete, dbClearAll,
        dbAllCache, dbPutCacheMany, dbDeleteCache,
    };
}
