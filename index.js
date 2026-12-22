/*
 * Chat Auto Backup — SillyTavern UI extension
 *
 * Keeps rolling snapshots of every chat in the browser's IndexedDB, so a copy
 * survives even when the server fails to save, returns a truncated chat, or
 * loses the file. Snapshots are taken from the chat in memory (not from the
 * server), gzip-compressed, de-duplicated, and pruned per chat.
 */

import { createDiagnostics } from './diagnostics.js';
import { installThemePalette } from './theme-palette.js';
import { floatColors, COLOR_MODE_LABELS } from './float-colors.js';
import {
    PREVIEW_LEN, hash, escapeHtml, fmtBytes, safeFileName, runPool,
    decodeEntities, cleanText, msgSig, sigHash, lastMsgInfo, deriveFromJsonl, fmtIds, describeChanges,
    dbxArg, dbxSeg, dbxUnseg, dbxPathOf, dbxTombPathOf, parseChatPath,
    syncMsgKey, syncMsgKeyWith, parseJsonl, toJsonl, jsonlHash,
    META_VOLATILE, stableJson, metaSig, metaEq, metaKeySigs, chatState, mergeChatMeta, isAncestor,
    classifyChatSync, filterDeltaChatEntries,
    lean, cardDataHash, PERSONA_HASH_V, isPersonaHashV2, personaHashV1, personaHash, isImageDataUrl, remotePersonaHash,
    removeDecision, mergeSyncDecisions, isSuspiciousApiUrl, sanitizeIncomingConnProfile,
    findPresetEntry, pickFallbackPreset, presetOptionValues,
} from './lib.js';
const MODULE = 'chat_autobackup';
const DB_NAME = 'ST_ChatAutoBackup';
const DB_VERSION = 3;
const META = 'meta';
const PAYLOAD = 'payload';
const SIGS = 'sigs';        // per-snapshot message signatures, used to describe what changed
const CACHE = 'cache';      // persisted card/persona fingerprint hashes (avoids full re-reads on cold start)
const SNAP_VERSION = 2;     // meta.sv — snapshots below this get their preview/signatures rebuilt
const LOG = '[ChatAutoBackup]';
const VERSION = '2.16.4'; // keep in sync with manifest.json
const BASE_URL = new URL('.', import.meta.url);

const DEFAULTS = Object.freeze({
    enabled: true,
    debounceSec: 4,          // wait this long after the last change before writing
    intervalMin: 5,          // periodic safety check (0 = off)
    maxPerChat: 15,          // rolling snapshots kept per chat
    keepPeak: true,          // never prune the snapshot with the most messages
    shrinkWarn: true,        // warn when a loaded chat is much shorter than its backup
    notifyOnSave: false,     // toast on every backup
    mergeSwipes: true,       // replace the newest snapshot when only the last message's swipes changed
    showIndicator: true,     // floating status button over the chat
    indicatorFontSize: 12,   // px
    // Status button colours: 'auto' adapts to the theme palette (always readable) · 'custom' = indicatorColors on every theme
    indicatorTextColor: 'auto',
    indicatorBgColor: 'auto',
    indicatorColors: Object.freeze({ text: '#e18a24', bg: '#1e1e28' }),
    indicatorBgOpacity: 80,  // % — background (100% while touched or dragged)
    // Where the floating button sits. x/y are fractions (0–1) of the space the
    // button can travel across the screen; `edge` is the screen edge it is
    // snapped to (null = free, e.g. after "reset to centre").
    indicatorPos: Object.freeze({ x: 1, y: 0.08, edge: 'right' }),
    // Off-device copy of each chat's newest snapshot in the user's own Dropbox (App folder).
    // syncAuto: write chats that are newer in Dropbox (from another device or ST server) back into this server.
    // syncSince: when sync was first used on this server — older Dropbox-only chats are offered, not created.
    // syncDeletes: once sync is in use, deleting a chat here also removes it from Dropbox and the other devices.
    dropbox: Object.freeze({ appKey: '', refreshToken: '', pendingVerifier: '', auto: true, intervalMin: 2, indicatorStyle: 'full', syncAuto: false, syncSince: 0, syncDeletes: true, syncPresets: true, syncCards: true, syncLorebooks: true, syncPersonas: true, syncQuickReplies: true, syncRegex: true, syncConnProfiles: true, syncBadge: true }), // indicatorStyle: 'full' | 'short' | 'off'
});

const INDICATOR_CENTER = Object.freeze({ x: 0.5, y: 0.5, edge: null });
const EDGE_MARGIN = 8; // px gap between the snapped button and the screen edge

// ---------------------------------------------------------------- helpers

const ctx = () => SillyTavern.getContext();

// Extensions > Chat Auto Backup > Diagnose (and /backup-debug): opens the backup list, measures it, reports.
const DIAG = createDiagnostics({
    name: 'Chat Backup',
    version: VERSION,
    baseUrl: BASE_URL,
    open: () => openBrowser(),
    close: () => document.getElementById('cab_modal')?._cabClose?.(),
    isOpen: () => !!document.getElementById('cab_modal'),
    overlay: () => document.getElementById('cab_modal'),
    frame: () => document.querySelector('#cab_modal .cab_dialog'),
    state: () => `indicator=${settings().showIndicator} pos=${JSON.stringify(settings().indicatorPos ?? null)}`,
});

function settings() {
    const ext = ctx().extensionSettings;
    if (!ext[MODULE]) ext[MODULE] = {};
    const s = ext[MODULE];
    // v1.1 stored a fixed corner; carry it over to the draggable position.
    if (s.indicatorPosition !== undefined && s.indicatorPos === undefined) {
        const [v, h] = String(s.indicatorPosition).split('-');
        s.indicatorPos = { x: h === 'left' ? 0 : 1, y: v === 'bottom' ? 0.85 : 0.08, edge: h === 'left' ? 'left' : 'right' };
    }
    delete s.indicatorPosition;
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = (v && typeof v === 'object') ? { ...v } : v;
    }
    return s;
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

function fmtTime(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fileStamp(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}@${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s`;
}

function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const toast = {
    ok: (m, t) => globalThis.toastr?.success(m, t ?? 'Chat Backup'),
    info: (m, t, o) => globalThis.toastr?.info(m, t ?? 'Chat Backup', o),
    warn: (m, t, o) => globalThis.toastr?.warning(m, t ?? 'Chat Backup', o),
    err: (m, t) => globalThis.toastr?.error(m, t ?? 'Chat Backup'),
};

// In-memory cache for hot localStorage JSON maps (sync bases, item bases, cloud records,
// deleted-here set) so loops never re-parse hundreds of KB of JSON on every item.
const lsCache = new Map();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', e => {
        if (!e.key) lsCache.clear();
        else lsCache.delete(e.key);
    });
}
function lsReadJson(key, fallback) {
    if (lsCache.has(key)) return lsCache.get(key);
    let val = null;
    try { val = JSON.parse(localStorage.getItem(key) || 'null'); } catch { val = null; }
    if (!val || typeof val !== 'object') val = typeof fallback === 'function' ? fallback() : fallback;
    lsCache.set(key, val);
    return val;
}
function lsWriteJson(key, val) {
    lsCache.set(key, val);
    localStorage.setItem(key, JSON.stringify(val));
}

// ---------------------------------------------------------------- compression

const canGzip = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

async function pack(text) {
    if (!canGzip) return { enc: 'raw', data: text };
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    const data = await new Response(stream).blob();
    return { enc: 'gzip', data };
}

async function unpack(rec) {
    if (rec.enc === 'raw') return rec.data;
    const stream = rec.data.stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
}

// ---------------------------------------------------------------- IndexedDB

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
        console.warn(LOG, 'IndexedDB connection lost — reopening', e);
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

function reqP(req) {
    return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}

function txDone(tx) {
    return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

async function dbAdd(meta, payload, sigs) {
    return withDb(async d => {
        const tx = d.transaction([META, PAYLOAD, SIGS], 'readwrite');
        const id = await reqP(tx.objectStore(META).add(meta));
        tx.objectStore(PAYLOAD).put({ id, ...payload });
        if (sigs) tx.objectStore(SIGS).put({ id, head: sigs.head, msgs: sigs.msgs });
        await txDone(tx);
        if (!meta.cloud) {
            cloud.gen.set(meta.key, (cloud.gen.get(meta.key) || 0) + 1);
            cloud.unsent?.add(meta.key);
        }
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

// ---------------------------------------------------------------- message text & signatures (pure logic in lib.js)

/** Signatures for a snapshot, rebuilding them (and its preview) for snapshots made before v1.3. */
async function getSigs(meta) {
    if ((meta.sv || 0) >= SNAP_VERSION) {
        const rec = await dbGetSigs(meta.id);
        if (rec) return rec;
    }
    return await upgradeSnapshot(meta);
}

async function upgradeSnapshot(meta) {
    const d = deriveFromJsonl(await snapshotText(meta.id));
    Object.assign(meta, {
        hash: d.hash,
        preview: d.preview,
        previewName: d.previewName,
        swipe: d.swipe,
        sv: SNAP_VERSION,
    });
    await dbPutMeta(meta, d.sigs);
    return { id: meta.id, ...d.sigs };
}

// ---------------------------------------------------------------- snapshot capture

/** Identify the chat currently open. Returns null when nothing is open. */
function currentChatInfo() {
    const c = ctx();
    const chatId = typeof c.getCurrentChatId === 'function' ? c.getCurrentChatId() : c.chatId;
    if (!chatId) return null;

    if (c.groupId) {
        const group = (c.groups || []).find(g => String(g.id) === String(c.groupId));
        return {
            key: `g:${c.groupId}:${chatId}`,
            type: 'group',
            chatId: String(chatId),
            groupId: String(c.groupId),
            label: group?.name ?? `Group ${c.groupId}`,
            avatar: null,
        };
    }

    if (c.characterId === undefined || c.characterId === null) return null;
    const ch = c.characters?.[c.characterId];
    if (!ch) return null;
    return {
        key: `c:${ch.avatar}:${chatId}`,
        type: 'character',
        chatId: String(chatId),
        groupId: null,
        label: ch.name,
        avatar: ch.avatar,
    };
}

// A chat whose first message has no send_date still needs a fixed header date,
// otherwise every capture would look like a change.
const createDateByKey = new Map();
function stableCreateDate(key) {
    if (!createDateByKey.has(key)) createDateByKey.set(key, fileStamp(Date.now()));
    return createDateByKey.get(key);
}

// Per-message hash cache keyed by ST's message object. Comparing `cached.j === j`
// catches any in-place mutation while skipping all JS hashing on unchanged messages.
const msgCaptureCache = new WeakMap(); // message object -> { j, mh, sig, syncKey }
const swipesOfMsg = m => (Array.isArray(m?.swipes) && m.swipes.length ? m.swipes : [m?.mes ?? '']).map(x => String(x ?? ''));

/**
 * Synchronously serialize the open chat into JSONL (same layout SillyTavern
 * writes to disk: header line for character chats, then one message per line).
 */
function captureNow() {
    const info = currentChatInfo();
    if (!info) return null;
    const c = ctx();
    const messages = Array.isArray(c.chat) ? c.chat : [];
    // Never capture an empty chat — that is the state we're protecting against.
    if (!messages.length) return null;

    const lines = [];
    let head = '';
    // Same header SillyTavern writes, so chat metadata (extension state, variables,
    // author's note…) is backed up and synced along with the messages.
    const h = info.type === 'character'
        ? JSON.stringify({
            user_name: c.name1,
            character_name: c.name2,
            create_date: messages[0]?.send_date ?? stableCreateDate(info.key),
            chat_metadata: c.chatMetadata ?? c.chat_metadata ?? {},
        })
        : JSON.stringify({ chat_metadata: c.chatMetadata ?? c.chat_metadata ?? {}, user_name: 'unused', character_name: 'unused' });
    lines.push(h);
    head = hash(h);
    const msgs = [];
    // With Dropbox, also the sync signature (chatState) now, from the messages already in
    // memory, so the upload doesn't have to parse the whole chat back out of the snapshot.
    const keys = dbxConnected() ? [] : null;
    for (const m of messages) {
        const j = JSON.stringify(m);
        lines.push(j);
        const cached = m && typeof m === 'object' ? msgCaptureCache.get(m) : null;
        if (cached && cached.j === j) {
            msgs.push(cached.sig);
            if (keys) {
                if (cached.syncKey === undefined) cached.syncKey = syncMsgKeyWith(m, cached.mh);
                keys.push(cached.syncKey);
            }
        } else {
            const mh = hash(String(m?.mes ?? ''));
            const sig = msgSig(m, j, mh);
            const syncKey = keys ? syncMsgKeyWith(m, mh) : undefined;
            msgs.push(sig);
            if (keys) keys.push(syncKey);
            if (m && typeof m === 'object') msgCaptureCache.set(m, { j, mh, sig, syncKey });
        }
    }
    const jsonl = lines.join('\n');
    const sigs = { head, msgs };
    const parsedHead = keys && JSON.parse(h);
    const syncState = keys && { keys, sig: hash(keys.join('\n')), meta: metaSig(parsedHead), mk: metaKeySigs(parsedHead), count: keys.length };
    const last = messages[messages.length - 1];

    return {
        info,
        jsonl,
        sigs,
        hash: sigHash(sigs),
        count: messages.length,
        greetingOnly: isGreetingOnly(messages, c.chatMetadata ?? c.chat_metadata, info),
        ...lastMsgInfo(last),
        lastSwipes: swipesOfMsg(last),
        ts: Date.now(),
        syncState,
    };
}

/**
 * A chat holding nothing but its opening message(s) — the greeting, or one per member
 * in a group — and nothing the user wrote. Not worth a backup until the chat starts.
 * Memory Hub's "continue in a new chat" also opens with a single carried message, but
 * brings the story's memory along: that one is a real chat.
 */
function isGreetingOnly(messages, meta, info) {
    const mh = meta?.memory_hub;
    if (mh && ((Array.isArray(mh.chain) && mh.chain.length) || (Array.isArray(mh.memories) && mh.memories.length) || String(mh.overview ?? '').trim())) return false;
    if (messages.some(m => m?.is_user)) return false;
    const members = info.type === 'group'
        ? ((ctx().groups || []).find(g => String(g.id) === String(info.groupId))?.members?.length || 1)
        : 1;
    return messages.filter(m => !m?.is_system).length <= members;
}

// ---------------------------------------------------------------- core backup logic

// chatState() of the last few snapshots written, by snapshot hash (see captureNow).
const syncStateCache = new Map();
function rememberSyncState(snapHash, st) {
    syncStateCache.delete(snapHash);
    syncStateCache.set(snapHash, st);
    while (syncStateCache.size > 8) syncStateCache.delete(syncStateCache.keys().next().value);
}

// Last-message swipes of the newest stored snapshot per chat, so swiping avoids
// reading and gunzipping the whole previous snapshot from IndexedDB.
const lastSwipesByKey = new Map(); // key -> { id, swipes }
// Most recently stored snapshot text (capped at 4 MB), so cloudTick running right
// after store() (or on visibilitychange:hidden) avoids an IDB read + gunzip.
let recentSnapText = null;         // { id, text }

let pending = null;       // captured-but-not-yet-written snapshot
let pendingTimer = null;
let captureTimer = null;  // a burst of change events, captured once when it settles
let captureKey = null;    // the chat that burst was about
// One reply fires several events (received, rendered, ended…); serialising a long chat costs
// hundreds of ms on a phone, so wait for the burst to settle and capture it once.
const CAPTURE_SETTLE_MS = 300;
let writing = Promise.resolve();
const lastHashByKey = new Map();
const inflightByKey = new Map(); // key -> number of writes queued/running
const greetingOnlyKeys = new Set(); // chats not backed up yet because they hold only the greeting
let lastError = null;            // { key, message } of the most recent failed write

function schedule() {
    const s = settings();
    if (!s.enabled) return;
    const info = currentChatInfo();
    if (!info) { queueIndicatorUpdate(); return; }
    // If a snapshot for a different chat is still pending, write it now.
    if (captureKey && captureKey !== info.key) captureSettled();
    if (pending && pending.info.key !== info.key) flush();
    captureKey = info.key;
    clearTimeout(captureTimer);
    captureTimer = setTimeout(captureSettled, CAPTURE_SETTLE_MS);
    queueIndicatorUpdate();
}

/** Capture the chat a burst of events was about, then wait `debounceSec` before writing it. */
function captureSettled() {
    clearTimeout(captureTimer);
    captureTimer = null;
    const key = captureKey;
    captureKey = null;
    if (!key) return;
    const snap = captureNow();
    // Another chat is open by now: the old one was saved by ST and is no longer in memory.
    if (!snap || snap.info.key !== key) { queueIndicatorUpdate(); return; }
    pending = snap;
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(flush, Math.max(0, Number(settings().debounceSec) || 0) * 1000);
}

function flush() {
    if (captureKey) captureSettled();
    clearTimeout(pendingTimer);
    pendingTimer = null;
    const snap = pending;
    pending = null;
    if (!snap) return writing;
    const key = snap.info.key;
    inflightByKey.set(key, (inflightByKey.get(key) || 0) + 1);
    writing = writing
        .then(() => store(snap))
        .then(() => { if (lastError?.key === key) lastError = null; })
        .catch(e => { console.error(LOG, e); lastError = { key, message: String(e?.message ?? e) }; })
        .finally(() => {
            const n = (inflightByKey.get(key) || 1) - 1;
            if (n > 0) inflightByKey.set(key, n); else inflightByKey.delete(key);
            queueIndicatorUpdate();
        });
    return writing;
}

/** Write a snapshot unless identical to the newest one, then prune. */
async function store(snap, { force = false, reason = 'auto' } = {}) {
    const { info } = snap;
    const existing = await dbMetaByKey(info.key);
    const newest = existing[0];

    // Snapshots from before v1.3 used a different hash; bring the newest one up to date first.
    if (newest && (newest.sv || 0) < SNAP_VERSION) {
        try { await upgradeSnapshot(newest); } catch (e) { console.warn(LOG, e); }
    }

    if (!force && (lastHashByKey.get(info.key) === snap.hash || newest?.hash === snap.hash)) {
        lastHashByKey.set(info.key, snap.hash);
        if (newest && snap.lastSwipes) lastSwipesByKey.set(info.key, { id: newest.id, swipes: snap.lastSwipes });
        return { skipped: true };
    }

    // A fresh chat with only its greeting: nothing to lose yet. Once a chat has a backup it
    // keeps getting one, so trimming a chat back to its greeting is still recorded.
    if (!force && snap.greetingOnly && !existing.length) {
        greetingOnlyKeys.add(info.key);
        lastHashByKey.set(info.key, snap.hash);
        return { skipped: true, greetingOnly: true };
    }
    greetingOnlyKeys.delete(info.key);

    const s = settings();
    let mergeInto = null;
    if (!force && reason === 'auto' && s.mergeSwipes && newest && newest.reason === 'auto' && newest.count === snap.count) {
        try { if (await onlyLastSwipesGrew(newest, snap)) mergeInto = newest; } catch (e) { console.warn(LOG, e); }
    }

    const peak = existing.filter(x => !x.acked).reduce((m, x) => Math.max(m, x.count), 0);
    const shrunk = peak >= 6 && snap.count < peak * 0.6;

    const packed = await pack(snap.jsonl);
    const size = packed.enc === 'gzip' ? packed.data.size : new Blob([packed.data]).size;
    const meta = {
        key: info.key,
        type: info.type,
        chatId: info.chatId,
        groupId: info.groupId,
        avatar: info.avatar,
        label: info.label,
        ts: snap.ts,
        hash: snap.hash,
        count: snap.count,
        preview: snap.preview,
        previewName: snap.previewName,
        swipe: snap.swipe,
        rawSize: snap.jsonl.length,
        size,
        reason,
        shrunk,
        mergedSwipes: mergeInto ? (mergeInto.mergedSwipes || 0) + 1 : 0,
        sv: SNAP_VERSION,
    };
    const id = await dbAdd(meta, packed, snap.sigs);
    if (snap.syncState) rememberSyncState(snap.hash, snap.syncState);
    if (snap.lastSwipes) lastSwipesByKey.set(info.key, { id, swipes: snap.lastSwipes });
    recentSnapText = snap.jsonl.length <= 4_000_000 ? { id, text: snap.jsonl } : null;
    if (mergeInto) await dbDelete([mergeInto.id]);
    lastHashByKey.set(info.key, snap.hash);

    await prune(info.key);

    if (settings().notifyOnSave) toast.info(`${info.label}: ${snap.count} ข้อความ`, 'Backup แล้ว');
    cloudSoon();
    return { id, meta };
}

/**
 * True when the new snapshot differs from `prevMeta` only in the last message's
 * swipes, and every swipe text of the old one is still there (or only grew, as
 * while a swipe is streaming) — so the old snapshot holds nothing the new one lacks.
 */
async function onlyLastSwipesGrew(prevMeta, snap) {
    const prev = await getSigs(prevMeta);
    const A = prev.msgs, B = snap.sigs.msgs, n = B.length;
    if (prev.head !== snap.sigs.head || A.length !== n || n === 0) return false;
    for (let i = 0; i < n - 1; i++) if (A[i] !== B[i]) return false;

    const lastOf = t => { const s = String(t).trimEnd(); return JSON.parse(s.slice(s.lastIndexOf('\n') + 1)); };
    const cached = lastSwipesByKey.get(prevMeta.key);
    const oldSw = cached?.id === prevMeta.id ? cached.swipes : swipesOfMsg(lastOf(await snapshotText(prevMeta.id)));
    const newSw = snap.lastSwipes ?? swipesOfMsg(lastOf(snap.jsonl));
    if (newSw.length < 2 || newSw.length < oldSw.length) return false;
    return oldSw.every((t, i) => newSw[i].startsWith(t));
}

async function prune(key) {
    const s = settings();
    // Named checkpoints imported from Pocky are kept until deleted by hand.
    const list = (await dbMetaByKey(key)).filter(x => !x.note); // newest first
    const max = Math.max(1, Number(s.maxPerChat) || DEFAULTS.maxPerChat);
    if (list.length <= max) return;

    const keep = new Set(list.slice(0, max).map(x => x.id));
    if (s.keepPeak) {
        const peak = list.reduce((a, b) => (b.count > a.count || (b.count === a.count && b.ts > a.ts) ? b : a));
        keep.add(peak.id);
    }
    await dbDelete(list.filter(x => !keep.has(x.id)).map(x => x.id));
}

/** Called after a chat is opened: warn if it's much shorter than its backup. */
async function checkLoadedChat() {
    const s = settings();
    const info = currentChatInfo();
    if (!info) return;
    const c = ctx();
    const count = Array.isArray(c.chat) ? c.chat.length : 0;
    const list = (await dbMetaByKey(info.key)).filter(m => !m.acked);
    if (!list.length) return;
    const peak = list.reduce((a, b) => (b.count > a.count ? b : a));

    if (s.shrinkWarn && peak.count >= 6 && count < peak.count * 0.6) {
        toast.warn(
            `แชทนี้โหลดมาได้ ${count} ข้อความ แต่ backup มี ${peak.count} ข้อความ (${fmtTime(peak.ts)})<br>แตะเพื่อดูว่าควรทำอะไรต่อ`,
            '⚠ แชทอาจหาย/ไม่ครบ',
            { timeOut: 0, extendedTimeOut: 0, closeButton: true, escapeHtml: false, onclick: () => showAttention() },
        );
    }
}

// ---------------------------------------------------------------- restore

async function snapshotText(id) {
    if (recentSnapText && recentSnapText.id === id) return recentSnapText.text;
    const rec = await dbPayload(id);
    if (!rec) throw new Error('ไม่พบข้อมูล snapshot');
    return await unpack(rec);
}

async function downloadSnapshot(meta) {
    const text = await snapshotText(meta.id);
    const name = `${safeFileName(meta.label)} - ${safeFileName(meta.chatId)} - backup ${fileStamp(meta.ts)}.jsonl`;
    downloadBlob(new Blob([text], { type: 'application/jsonl' }), name);
}

/** Save the snapshot to the server as a NEW chat file (never overwrites). */
async function restoreAsNewChat(meta) {
    if (meta.type !== 'character') {
        toast.warn('แชทกลุ่มกู้คืนอัตโนมัติไม่ได้ — ใช้ปุ่มดาวน์โหลดแล้ววางไฟล์ในโฟลเดอร์ group chats เอง');
        return;
    }
    const c = ctx();
    const idx = (c.characters || []).findIndex(ch => ch.avatar === meta.avatar);
    if (idx < 0) {
        toast.err('ไม่พบตัวละครนี้แล้ว (อาจถูกลบหรือเปลี่ยนไฟล์ avatar) — ใช้ปุ่มดาวน์โหลดแทน');
        return;
    }
    const ch = c.characters[idx];
    const text = await snapshotText(meta.id);
    const chat = text.split('\n').filter(Boolean).map(l => JSON.parse(l));
    const fileName = `${safeFileName(meta.chatId)} (restored ${fileStamp(meta.ts)})`;

    const res = await fetch('/api/chats/save', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ ch_name: ch.name, file_name: fileName, chat, avatar_url: ch.avatar, force: true }),
    });
    if (!res.ok) throw new Error(`Server ตอบกลับ ${res.status} ${res.statusText}`);

    toast.ok(`สร้างไฟล์แชทใหม่ "${fileName}" แล้ว`, 'กู้คืนสำเร็จ');

    // Open it if we're on that character already and the API is available.
    if (String(c.characterId) === String(idx) && typeof c.openCharacterChat === 'function') {
        try { await c.openCharacterChat(fileName); } catch (e) { console.warn(LOG, e); }
    }
}

// ---------------------------------------------------------------- export / import

async function exportAll() {
    await flush();
    const all = await dbAllMeta();
    if (!all.length) return toast.info('ยังไม่มี backup');
    const out = { format: 'st-chat-autobackup', version: 1, exported: Date.now(), snapshots: [] };
    for (const m of all) {
        out.snapshots.push({ meta: { ...m, id: undefined }, jsonl: await snapshotText(m.id) });
    }
    downloadBlob(new Blob([JSON.stringify(out)], { type: 'application/json' }), `ST-chat-backups ${fileStamp(Date.now())}.json`);
}

async function importFile(file) {
    const data = JSON.parse(await file.text());
    if (data?.format !== 'st-chat-autobackup' || !Array.isArray(data.snapshots)) throw new Error('ไฟล์ไม่ใช่ export ของ Chat Auto Backup');
    const all = await dbAllMeta();
    for (const m of all) if ((m.sv || 0) < SNAP_VERSION) { try { await upgradeSnapshot(m); } catch (e) { console.warn(LOG, e); } }
    const seen = new Set(all.map(m => `${m.key}|${m.hash}`));
    let added = 0;
    for (const { meta, jsonl } of data.snapshots) {
        if (!meta?.key || typeof jsonl !== 'string') continue;
        let d;
        try { d = deriveFromJsonl(jsonl); } catch { continue; }
        const h = d.hash;
        if (seen.has(`${meta.key}|${h}`)) continue;
        const { id: _drop, ...clean } = meta;
        const packed = await pack(jsonl);
        Object.assign(clean, { hash: h, count: d.count, preview: d.preview, previewName: d.previewName, swipe: d.swipe, sv: SNAP_VERSION });
        clean.size = packed.enc === 'gzip' ? packed.data.size : jsonl.length;
        clean.rawSize = jsonl.length;
        clean.reason = 'import';
        await dbAdd(clean, packed, d.sigs);
        seen.add(`${meta.key}|${h}`);
        added++;
    }
    return added;
}

// ---------------------------------------------------------------- browser UI

let browserKey = null; // null = all chats

/** Open the one modal (replacing any other) sized to the visible viewport. Returns { wrap, close }. */
function openModal(innerHtml) {
    const old = document.getElementById('cab_modal');
    if (old) (old._cabClose ?? (() => old.remove()))();

    const wrap = document.createElement('div');
    wrap.id = 'cab_modal';
    DIAG.noteOpen();
    wrap.innerHTML = innerHtml;
    document.body.appendChild(wrap);

    // Match the *visible* viewport (mobile address bar / keyboard shrink it),
    // so the dialog — and its close button — can never sit off-screen.
    const vv = window.visualViewport;
    const fit = () => {
        wrap.style.top = `${vv ? vv.offsetTop : 0}px`;
        wrap.style.left = `${vv ? vv.offsetLeft : 0}px`;
        wrap.style.width = `${vv ? vv.width : window.innerWidth}px`;
        wrap.style.height = `${vv ? vv.height : window.innerHeight}px`;
    };
    fit();
    vv?.addEventListener('resize', fit);
    vv?.addEventListener('scroll', fit);
    window.addEventListener('resize', fit);
    const onKey = e => { if (e.key === 'Escape' && !document.getElementById('cab_confirm')) close(); };
    document.addEventListener('keydown', onKey);
    function close() {
        DIAG.noteClose();
        vv?.removeEventListener('resize', fit);
        vv?.removeEventListener('scroll', fit);
        window.removeEventListener('resize', fit);
        document.removeEventListener('keydown', onKey);
        wrap.remove();
    }

    wrap._cabClose = close;
    // Ignore a backdrop click right after opening: it belongs to the tap that opened the dialog.
    const openedAt = Date.now();
    wrap.addEventListener('click', e => { if (e.target === wrap && Date.now() - openedAt > 450) close(); });
    wrap.querySelector('.cab_close')?.addEventListener('click', close);
    return { wrap, close };
}

/**
 * In-app confirmation sheet (replaces window.confirm, which misbehaves or blocks in iOS WKWebView /
 * TauriTavern). Sits above #cab_modal without closing it, sizes to visualViewport, ignores backdrop
 * clicks for 450 ms after opening, and intercepts Escape before the modal underneath.
 */
function confirmSheet(message, { title, okLabel, cancelLabel = 'ยกเลิก', danger = false } = {}) {
    return new Promise(resolve => {
        const prev = document.getElementById('cab_confirm');
        if (prev) prev._cabFinish?.(false);

        const wrap = document.createElement('div');
        wrap.id = 'cab_confirm';
        wrap.setAttribute('role', 'dialog');
        wrap.setAttribute('aria-modal', 'true');

        const dialog = document.createElement('div');
        dialog.className = 'cab_confirm_dialog';

        const head = document.createElement('div');
        head.className = 'cab_head';
        const heading = document.createElement('b');
        heading.textContent = title || (danger ? 'ยืนยันการลบ' : 'ยืนยัน');
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'cab_close menu_button fa-solid fa-xmark';
        closeBtn.title = 'ปิด';
        closeBtn.setAttribute('aria-label', 'ปิด');
        head.append(heading, closeBtn);

        const body = document.createElement('div');
        body.className = 'cab_confirm_body';
        body.textContent = String(message ?? '');

        const actions = document.createElement('div');
        actions.className = 'cab_confirm_actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'menu_button cab_confirm_cancel';
        cancelBtn.textContent = cancelLabel;
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = `menu_button cab_confirm_ok ${danger ? 'cab_confirm_danger' : 'cab_confirm_primary'}`;
        okBtn.textContent = okLabel || (danger ? 'ลบ' : 'ยืนยัน');
        actions.append(cancelBtn, okBtn);

        dialog.append(head, body, actions);
        wrap.appendChild(dialog);
        document.body.appendChild(wrap);

        // Passive touchstart enables :active press feedback on iOS WebKit.
        wrap.addEventListener('touchstart', () => {}, { passive: true });

        const vv = window.visualViewport;
        const fit = () => {
            wrap.style.top = `${vv ? vv.offsetTop : 0}px`;
            wrap.style.left = `${vv ? vv.offsetLeft : 0}px`;
            wrap.style.width = `${vv ? vv.width : window.innerWidth}px`;
            wrap.style.height = `${vv ? vv.height : window.innerHeight}px`;
        };
        fit();
        vv?.addEventListener('resize', fit);
        vv?.addEventListener('scroll', fit);
        window.addEventListener('resize', fit);

        let settled = false;
        function finish(result) {
            if (settled) return;
            settled = true;
            vv?.removeEventListener('resize', fit);
            vv?.removeEventListener('scroll', fit);
            window.removeEventListener('resize', fit);
            document.removeEventListener('keydown', onKey, true);
            wrap.remove();
            resolve(!!result);
        }
        const onKey = e => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish(false);
            }
        };
        document.addEventListener('keydown', onKey, true);
        wrap._cabFinish = finish;

        const openedAt = Date.now();
        wrap.addEventListener('click', e => { if (e.target === wrap && Date.now() - openedAt > 450) finish(false); });
        closeBtn.addEventListener('click', () => finish(false));
        cancelBtn.addEventListener('click', () => finish(false));
        okBtn.addEventListener('click', () => finish(true));
    });
}

async function openBrowser(key) {
    await flushBriefly();
    browserKey = key === undefined ? (currentChatInfo()?.key ?? null) : key;
    const { wrap } = openModal(`
        <div class="cab_dialog">
            <div class="cab_head">
                <b>Chat Backups</b>
                <select id="cab_scope" class="text_pole"></select>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div id="cab_list" class="cab_list"><i>กำลังโหลด…</i></div>
            <div class="cab_foot" id="cab_foot"></div>
        </div>`);
    wrap.querySelector('#cab_scope').addEventListener('change', e => {
        browserKey = e.target.value || null;
        renderBrowser().catch(showBrowserError);
    });
    await renderBrowser().catch(showBrowserError);
}

function showBrowserError(e) {
    console.error(LOG, e);
    const list = document.querySelector('#cab_modal #cab_list');
    if (!list) return;
    list.innerHTML = `<div class="cab_empty">อ่าน backup ในเครื่องไม่ได้: <code>${escapeHtml(String(e?.message ?? e))}</code><br><br>
        <span class="menu_button" data-retry>ลองอีกครั้ง</span> <span class="menu_button" data-reload>รีโหลดหน้า</span></div>`;
    list.querySelector('[data-retry]').addEventListener('click', () => { resetDb(); renderBrowser().catch(showBrowserError); });
    list.querySelector('[data-reload]').addEventListener('click', () => location.reload());
}

async function renderBrowser() {
    const wrap = document.getElementById('cab_modal');
    if (!wrap) return;
    const all = await dbAllMeta();

    // scope selector: one entry per chat
    const chats = new Map();
    for (const m of all) {
        if (!chats.has(m.key)) chats.set(m.key, { label: m.label, chatId: m.chatId, n: 0, ts: m.ts });
        chats.get(m.key).n++;
    }
    const cur = currentChatInfo();
    const scope = wrap.querySelector('#cab_scope');
    scope.innerHTML = `<option value="">ทุกแชท (${all.length})</option>` +
        [...chats.entries()].map(([k, v]) =>
            `<option value="${escapeHtml(k)}">${k === cur?.key ? '● ' : ''}${escapeHtml(v.label)} — ${escapeHtml(v.chatId)} (${v.n})</option>`).join('');
    if (browserKey && !chats.has(browserKey)) browserKey = null;
    scope.value = browserKey ?? '';

    const rows = browserKey ? all.filter(m => m.key === browserKey) : all;
    const list = wrap.querySelector('#cab_list');
    if (!rows.length) {
        list.innerHTML = '<div class="cab_empty">ยังไม่มี backup สำหรับแชทนี้</div>';
    } else {
        // One-time rebuild of previews/signatures for snapshots made before v1.3.
        const old = rows.filter(m => (m.sv || 0) < SNAP_VERSION);
        for (let i = 0; i < old.length; i++) {
            list.innerHTML = `<div class="cab_empty">กำลังเตรียมข้อมูล snapshot เก่า… ${i + 1}/${old.length}</div>`;
            try { await upgradeSnapshot(old[i]); } catch (e) { console.warn(LOG, 'upgrade failed', old[i].id, e); }
        }
        if (document.getElementById('cab_modal') !== wrap) return;

        const sigsById = new Map();
        try {
            const sigRows = browserKey ? await dbGetSigsMany(rows.map(m => m.id)) : await dbAllSigs();
            for (const r of sigRows) sigsById.set(r.id, r);
        } catch (e) { console.warn(LOG, e); }

        // previous (older) snapshot of the same chat, and the one snapshot the pruner always keeps
        const prevById = new Map();
        const peakIdByKey = new Map();
        const byKey = new Map();
        for (const m of all) (byKey.get(m.key) ?? byKey.set(m.key, []).get(m.key)).push(m);
        for (const [k, list2] of byKey) {
            const asc = [...list2].sort((a, b) => a.ts - b.ts);
            asc.forEach((m, i) => prevById.set(m.id, asc[i - 1] ?? null));
            const peak = list2.reduce((a, b) => (b.count > a.count || (b.count === a.count && b.ts > a.ts) ? b : a));
            peakIdByKey.set(k, peak.id);
        }
        const changesOf = m => {
            const prev = prevById.get(m.id);
            if (!prev) return 'snapshot เก่าสุดที่เก็บไว้';
            const a = sigsById.get(prev.id), b = sigsById.get(m.id);
            return a && b ? describeChanges(a, b).join(' · ') : '';
        };

        list.innerHTML = rows.map(m => {
            const changes = changesOf(m);
            return `
            <div class="cab_row" data-id="${m.id}">
                <div class="cab_info">
                    <div class="cab_title">
                        <span>${fmtTime(m.ts)}</span>
                        <span class="cab_count">${m.count} ข้อความ</span>
                        ${m.swipe ? `<span class="cab_tag" title="ข้อความล่าสุดมี ${m.swipe[1]} swipe ขณะนั้นเลือกอันที่ ${m.swipe[0]} — กู้คืนแล้วได้ครบทุก swipe">swipe ${m.swipe[0]}/${m.swipe[1]}</span>` : ''}
                        ${peakIdByKey.get(m.key) === m.id ? '<span class="cab_tag cab_peak" title="snapshot ที่มีข้อความมากที่สุดของแชทนี้ — ไม่ถูกลบอัตโนมัติ">สูงสุด</span>' : ''}
                        ${m.shrunk ? '<span class="cab_tag cab_warn" title="แชทสั้นลงผิดปกติเมื่อเทียบกับ backup ก่อนหน้า">สั้นลง</span>' : ''}
                        ${m.cloud && m.source !== 'dropbox' ? `<span class="cab_tag cab_db_tag" title="ส่งขึ้น Dropbox แล้วเมื่อ ${fmtTime(m.cloud)}">Dropbox</span>` : ''}
                        ${m.reason === 'manual' ? '<span class="cab_tag">manual</span>' : ''}
                        ${m.reason === 'manager' ? '<span class="cab_tag" title="แชทถูกแก้จาก Chat Browser (เช่น ผูกภาคต่อ หรือเปลี่ยนชื่อแชทที่อ้างถึง)">Chat Browser</span>' : ''}
                        ${m.reason === 'sync' ? (m.source === 'before-delete'
                            ? '<span class="cab_tag" title="ฉบับในเครื่องก่อนถูกลบตามอีกเครื่อง">ก่อนลบ</span>'
                            : m.source === 'before-sync'
                            ? '<span class="cab_tag" title="ฉบับในเครื่องก่อนถูกเขียนทับด้วยฉบับจาก Dropbox ตอนซิงค์">ก่อนซิงค์</span>'
                            : '<span class="cab_tag" title="ฉบับที่ซิงค์มาจาก Dropbox แล้วเขียนลงเซิร์ฟเวอร์นี้">ซิงค์จาก Dropbox</span>') : ''}
                        ${m.reason === 'import' ? `<span class="cab_tag">${m.source === 'pocky' ? 'จาก Pocky' : m.source === 'dropbox' ? 'จาก Dropbox' : 'import'}</span>` : ''}
                        ${m.note ? `<span class="cab_tag cab_note_tag" title="จุดคืนค่าที่ตั้งชื่อไว้ใน Pocky — ไม่ถูกลบอัตโนมัติ">${escapeHtml(m.note)}</span>` : ''}
                    </div>
                    ${browserKey ? '' : `<div class="cab_sub">${escapeHtml(m.label)} — ${escapeHtml(m.chatId)}</div>`}
                    ${changes ? `<div class="cab_changes" title="เทียบกับ snapshot ก่อนหน้าของแชทนี้">${escapeHtml(changes)}${m.mergedSwipes ? ` <span class="cab_merged">(รวม swipe ไว้ ${m.mergedSwipes} ครั้ง)</span>` : ''}</div>` : ''}
                    <div class="cab_preview" title="แตะเพื่ออ่านข้อความล่าสุดทั้งข้อความ"><b>${escapeHtml(m.previewName)}:</b> ${escapeHtml(m.preview || '(ไม่มีข้อความ)')}</div>
                    <div class="cab_full" hidden title="แตะเพื่อย่อ"></div>
                    <div class="cab_sub">${fmtBytes(m.size)} (ไม่บีบอัด ${fmtBytes(m.rawSize)})</div>
                </div>
                <div class="cab_actions">
                    ${m.type === 'character' ? '<div class="menu_button cab_restore" title="บันทึกเป็นไฟล์แชทใหม่บนเซิร์ฟเวอร์ (ไม่ทับของเดิม)"><i class="fa-solid fa-rotate-left"></i> กู้คืน</div>' : ''}
                    <div class="menu_button cab_dl" title="ดาวน์โหลด .jsonl"><i class="fa-solid fa-download"></i></div>
                    <div class="menu_button cab_del" title="ลบ snapshot นี้"><i class="fa-solid fa-trash"></i></div>
                </div>
            </div>`;
        }).join('');
    }

    list.querySelectorAll('.cab_row').forEach(row => {
        const meta = rows.find(m => m.id === Number(row.dataset.id));
        const guard = fn => async () => {
            try { await fn(); } catch (e) { console.error(LOG, e); toast.err(String(e.message ?? e)); }
        };
        row.querySelector('.cab_restore')?.addEventListener('click', guard(async () => {
            if (!(await confirmSheet(`กู้คืน snapshot ${fmtTime(meta.ts)} (${meta.count} ข้อความ) เป็นไฟล์แชทใหม่?\nไฟล์แชทเดิมจะไม่ถูกแก้ไข`, { okLabel: 'กู้คืน' }))) return;
            await restoreAsNewChat(meta);
        }));
        row.querySelector('.cab_dl').addEventListener('click', guard(() => downloadSnapshot(meta)));
        const pv = row.querySelector('.cab_preview');
        const full = row.querySelector('.cab_full');
        pv.addEventListener('click', guard(async () => {
            if (!full.dataset.loaded) {
                const t = String(await snapshotText(meta.id)).trimEnd();
                const last = JSON.parse(t.slice(t.lastIndexOf('\n') + 1));
                const name = document.createElement('b');
                name.textContent = `${last?.name ?? ''}:`;
                full.replaceChildren(name, document.createTextNode(' ' + (cleanText(last?.mes, { keepLines: true }) || '(ไม่มีข้อความ)')));
                full.dataset.loaded = '1';
            }
            pv.hidden = true;
            full.hidden = false;
        }));
        full.addEventListener('click', () => { full.hidden = true; pv.hidden = false; });
        row.querySelector('.cab_del').addEventListener('click', guard(async () => {
            if (!(await confirmSheet('ลบ snapshot นี้?', { danger: true }))) return;
            await dbDelete([meta.id]);
            cloud.unsent = null; // an older snapshot may be the newest now: look at every chat again
            await renderBrowser();
            updateIndicator();
        }));
    });

    const total = all.reduce((a, m) => a + (m.size || 0), 0);
    let quota = '';
    try {
        const est = await navigator.storage?.estimate?.();
        if (est?.quota) quota = ` · พื้นที่เบราว์เซอร์ใช้ ${fmtBytes(est.usage)} / ${fmtBytes(est.quota)}`;
    } catch { /* ignore */ }
    const foot = wrap.querySelector('#cab_foot');
    foot.textContent = `${all.length} snapshots · ${chats.size} แชท · ${fmtBytes(total)}${quota}`;
    if (browserKey && rows.length) {
        const chat = chats.get(browserKey);
        const btn = document.createElement('div');
        btn.className = 'menu_button cab_danger';
        btn.title = 'ลบทุก snapshot ของแชทนี้ออกจากเบราว์เซอร์นี้ (ไม่แตะแชทบนเซิร์ฟเวอร์และไฟล์บน Dropbox)';
        btn.innerHTML = '<i class="fa-solid fa-trash"></i> ลบ backup ของแชทนี้';
        btn.addEventListener('click', async () => {
            const size = fmtBytes(rows.reduce((a, m) => a + (m.size || 0), 0));
            const open = currentChatInfo()?.key === browserKey;
            if (!(await confirmSheet(`ลบ backup ทั้งหมดของ "${chat?.label ?? ''} — ${chat?.chatId ?? ''}" (${rows.length} snapshots, ${size})?\n\n`
                + 'ลบเฉพาะ backup ในเบราว์เซอร์นี้ ตัวแชทบนเซิร์ฟเวอร์และไฟล์บน Dropbox ไม่ถูกแตะ และกู้ backup ที่ลบแล้วคืนไม่ได้'
                + (open ? '\n\nแชทนี้เปิดอยู่ จะเริ่ม backup ใหม่ภายในไม่กี่นาที' : ''), { danger: true }))) return;
            try {
                const n = await deleteBackupsOf([browserKey]);
                toast.ok(`ลบ ${n} snapshots แล้ว`);
            } catch (e) { console.error(LOG, e); toast.err(String(e.message ?? e)); }
            await renderBrowser();
        });
        foot.append(document.createElement('br'), btn);
    }
}

// ---------------------------------------------------------------- freeing space

/** Delete every snapshot of these chats. Server chats and Dropbox files are left alone. */
async function deleteBackupsOf(keys) {
    await flush();
    const keySet = new Set(keys);
    const ids = (await dbAllMeta()).filter(m => keySet.has(m.key)).map(m => m.id);
    await dbDelete(ids);
    // Forget the last saved hash, so a chat that still exists gets a fresh backup on the next check.
    for (const k of keySet) { lastHashByKey.delete(k); lastSwipesByKey.delete(k); }
    afterLocalDelete();
    return ids.length;
}

function afterLocalDelete() {
    cloud.unsent = null; // the newest snapshot of a chat may have changed: look at every chat again
    updateIndicator();
    renderStorageInfo();
}

/** Backups whose chat is no longer on this server (chat deleted, or its character/group deleted). */
async function findOrphanBackups() {
    await flush();
    const c = ctx();
    const all = await dbAllMeta();
    if (!all.length) return [];
    if (all.some(m => m.type !== 'group') && !(c.characters || []).length) throw new Error('รายชื่อตัวละครยังโหลดไม่เสร็จ ลองใหม่อีกครั้งในอีกสักครู่');
    const onServer = await serverChatList();
    const lower = new Set([...onServer.keys()].map(k => k.toLowerCase()));
    const byKey = new Map();
    for (const m of all) {
        const g = byKey.get(m.key) ?? byKey.set(m.key, {
            key: m.key, type: m.type, label: m.label, chatId: m.chatId,
            entity: m.key.slice(2, m.key.length - String(m.chatId).length - 1), // key = c:<avatar>:<chat> or g:<group>:<chat>
            n: 0, size: 0,
        }).get(m.key);
        g.n++;
        g.size += m.size || 0;
    }
    const out = [];
    for (const g of byKey.values()) {
        if (onServer.has(g.key) || lower.has(g.key.toLowerCase())) continue;
        // Not in the list: ask for that one chat before calling it gone.
        const t = syncTargetOf(g.type, g.entity, g.chatId);
        if (!t.missing) {
            if (onServer.has(t.key)) continue;
            const msgs = await serverChat(t); // throws on a server error, so nothing is called gone by mistake
            if (msgs.length) continue;
        }
        g.why = t.missing ? (g.type === 'group' ? 'ไม่มีกลุ่มนี้แล้ว' : 'ไม่มีตัวละครนี้แล้ว') : 'แชทถูกลบแล้ว';
        out.push(g);
    }
    return out;
}

async function openOrphanCleanup() {
    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>ลบ backup ของแชทที่ไม่มีแล้ว</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list"><div class="cab_empty">กำลังเทียบกับแชทบนเซิร์ฟเวอร์…</div></div>
        </div>`);
    const list = wrap.querySelector('.cab_list');
    let found;
    try { found = await findOrphanBackups(); } catch (e) {
        console.error(LOG, e);
        list.innerHTML = `<div class="cab_empty">ตรวจไม่สำเร็จ: ${escapeHtml(String(e.message ?? e))}</div>`;
        return;
    }
    if (!wrap.isConnected) return;
    if (!found.length) {
        list.innerHTML = '<div class="cab_empty">ไม่มี backup ค้าง ทุก backup ยังมีแชทอยู่บนเซิร์ฟเวอร์</div>';
        return;
    }
    const size = fmtBytes(found.reduce((a, g) => a + g.size, 0));
    const snaps = found.reduce((a, g) => a + g.n, 0);
    list.innerHTML = `
        <section class="cab_problem">
            <p>พบ backup ของ <b>${found.length} แชท</b> ที่ไม่มีอยู่บนเซิร์ฟเวอร์แล้ว (${snaps} snapshots, ${size}) ติ๊กออกได้ถ้าอยากเก็บไว้กู้คืนภายหลัง</p>
            <div class="cab_pick">${found.map((g, i) => `
                <label class="checkbox_label"><input type="checkbox" data-i="${i}" checked>
                    <span><b>${escapeHtml(g.label)}</b> — ${escapeHtml(g.chatId)}<br><small>${g.why} · ${g.n} snapshots · ${fmtBytes(g.size)}</small></span>
                </label>`).join('')}
            </div>
            <p><small>ลบเฉพาะ backup ในเบราว์เซอร์นี้ ไฟล์บน Dropbox ไม่ถูกแตะ และกู้ backup ที่ลบแล้วคืนไม่ได้ ถ้าไม่แน่ใจกด Export เก็บไว้ก่อน</small></p>
            <div class="cab_buttons">
                <div class="menu_button cab_danger" data-go><i class="fa-solid fa-trash"></i> ลบที่เลือก</div>
                <div class="menu_button" data-export><i class="fa-solid fa-file-export"></i> Export ก่อน</div>
            </div>
        </section>`;
    wrap.querySelector('[data-export]').addEventListener('click', () => exportAll().catch(e => toast.err(String(e.message ?? e))));
    const go = wrap.querySelector('[data-go]');
    go.addEventListener('click', async () => {
        const keys = [...wrap.querySelectorAll('.cab_pick input:checked')].map(x => found[x.dataset.i].key);
        if (!keys.length) return toast.info('ยังไม่ได้เลือกแชท');
        go.classList.add('disabled');
        try {
            const n = await deleteBackupsOf(keys);
            toast.ok(`ลบ backup ของ ${keys.length} แชทแล้ว (${n} snapshots)`);
            close();
        } catch (e) {
            console.error(LOG, e);
            toast.err(String(e.message ?? e));
            go.classList.remove('disabled');
        }
    });
}

const WIPE_WORD = 'ลบทั้งหมด';

async function openWipeAll() {
    await flush();
    const all = await dbAllMeta();
    if (!all.length) return toast.info('ยังไม่มี backup ในเบราว์เซอร์นี้');
    const chats = new Set(all.map(m => m.key)).size;
    const size = fmtBytes(all.reduce((a, m) => a + (m.size || 0), 0));
    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>ลบ backup ทั้งหมดในเครื่องนี้</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list">
                <section class="cab_problem">
                    <p>จะลบ <b>${all.length} snapshots ของ ${chats} แชท (${size})</b> ออกจากเบราว์เซอร์นี้ และ<b>กู้คืนไม่ได้</b></p>
                    <p><b>ไม่ถูกแตะ:</b> แชทบนเซิร์ฟเวอร์ ไฟล์บน Dropbox และการตั้งค่าของ extension ส่วน backup อัตโนมัติยังทำงานต่อ แชทที่เปิดอยู่จะเริ่ม backup ใหม่ภายในไม่กี่นาที</p>
                    <p>แนะนำให้กด <b>Export</b> เก็บไฟล์ไว้ก่อน ถ้าภายหลังอยากได้คืนก็ Import กลับมาได้</p>
                    <div class="cab_buttons"><div class="menu_button cab_primary" data-export><i class="fa-solid fa-file-export"></i> Export ก่อน</div></div>
                    <p>พิมพ์ <b>${WIPE_WORD}</b> เพื่อยืนยัน</p>
                    <input class="text_pole" data-word autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${WIPE_WORD}">
                    <div class="cab_buttons"><div class="menu_button cab_danger disabled" data-go><i class="fa-solid fa-trash"></i> ลบ backup ทั้งหมด</div></div>
                </section>
            </div>
        </div>`);
    wrap.querySelector('[data-export]').addEventListener('click', () => exportAll().catch(e => toast.err(String(e.message ?? e))));
    const word = wrap.querySelector('[data-word]');
    const go = wrap.querySelector('[data-go]');
    word.addEventListener('input', () => go.classList.toggle('disabled', word.value.trim() !== WIPE_WORD));
    go.addEventListener('click', async () => {
        if (word.value.trim() !== WIPE_WORD) return;
        go.classList.add('disabled');
        try {
            await flush();
            await dbClearAll();
            lastHashByKey.clear();
            lastSwipesByKey.clear();
            afterLocalDelete();
            toast.ok('ลบ backup ทั้งหมดในเบราว์เซอร์นี้แล้ว');
            close();
        } catch (e) {
            console.error(LOG, e);
            toast.err(String(e.message ?? e));
            go.classList.remove('disabled');
        }
    });
}

/** Snapshot count and size in the settings panel. */
async function renderStorageInfo() {
    const el = document.getElementById('cab_storage');
    if (!el) return;
    try {
        const all = await dbAllMeta();
        const chats = new Set(all.map(m => m.key)).size;
        let text = all.length
            ? `ตอนนี้มี ${all.length} snapshots ของ ${chats} แชท · ${fmtBytes(all.reduce((a, m) => a + (m.size || 0), 0))}`
            : 'ยังไม่มี backup ในเบราว์เซอร์นี้';
        const est = await navigator.storage?.estimate?.().catch(() => null);
        if (est?.quota) text += ` · พื้นที่เบราว์เซอร์ใช้ ${fmtBytes(est.usage)} / ${fmtBytes(est.quota)}`;
        el.textContent = text;
    } catch (e) { console.warn(LOG, e); }
}

// ---------------------------------------------------------------- floating status indicator
//
//   OK! #123        newest backup matches the chat on screen (messages #0–#123)
//   Waiting... #120 changes not written yet — number is what IS backed up so far
//   Attention! #123 chat on screen is much shorter than its backup, or a write failed
//
// Numbers follow SillyTavern's message ids, which start at #0.

let indicatorSeq = 0;

function ensureIndicator() {
    let el = document.getElementById('cab_indicator');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'cab_indicator';
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.hidden = true;
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onIndicatorTap(el); } });
    makeDraggable(el);
    // Fixed to the screen (not the chat column) so it can be parked anywhere.
    document.body.appendChild(el);

    const reflow = () => placeIndicator();
    window.addEventListener('resize', reflow);
    window.visualViewport?.addEventListener('resize', reflow);
    return el;
}

function viewportSize() {
    const vv = window.visualViewport;
    return { vw: vv?.width ?? window.innerWidth, vh: vv?.height ?? window.innerHeight };
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function normPos(p) {
    const x = clamp(Number(p?.x), 0, 1), y = clamp(Number(p?.y), 0, 1);
    const edge = ['left', 'right', 'top', 'bottom'].includes(p?.edge) ? p.edge : null;
    return { x: Number.isFinite(x) ? x : 1, y: Number.isFinite(y) ? y : 0.08, edge };
}

/** Put the button where settings say, always fully inside the visible screen. */
function placeIndicator(el = document.getElementById('cab_indicator')) {
    if (!el || el.hidden || el.classList.contains('cab_dragging')) return;
    const { vw, vh } = viewportSize();
    const w = el.offsetWidth, h = el.offsetHeight;
    const travelX = Math.max(0, vw - w - 2 * EDGE_MARGIN);
    const travelY = Math.max(0, vh - h - 2 * EDGE_MARGIN);
    const p = normPos(settings().indicatorPos);
    let left = EDGE_MARGIN + p.x * travelX;
    let top = EDGE_MARGIN + p.y * travelY;
    if (p.edge === 'left') left = EDGE_MARGIN;
    if (p.edge === 'right') left = EDGE_MARGIN + travelX;
    if (p.edge === 'top') top = EDGE_MARGIN;
    if (p.edge === 'bottom') top = EDGE_MARGIN + travelY;
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.dataset.edge = p.edge ?? 'none';
}

/** Drag with mouse or finger; on release snap to the nearest screen edge. A tap still opens the list. */
function makeDraggable(el) {
    const THRESHOLD = 6; // px of movement before a press counts as a drag
    let start = null;
    let dragged = false;
    let skipClick = false;

    // Open on click, not pointerup: opened on pointerup, the dialog can appear under the finger and the
    // click that follows the same tap lands on its backdrop, which closes it again at once.
    el.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (skipClick) { skipClick = false; return; } // the click that ends a drag
        onIndicatorTap(el);
    });

    el.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        const r = el.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, id: e.pointerId };
        dragged = false;
        skipClick = false;
        try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    el.addEventListener('pointermove', e => {
        if (!start || e.pointerId !== start.id) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!dragged && Math.hypot(dx, dy) < THRESHOLD) return;
        dragged = true;
        el.classList.add('cab_dragging');
        const { vw, vh } = viewportSize();
        el.style.left = `${clamp(start.left + dx, 0, Math.max(0, vw - el.offsetWidth))}px`;
        el.style.top = `${clamp(start.top + dy, 0, Math.max(0, vh - el.offsetHeight))}px`;
    });

    const end = e => {
        if (!start || e.pointerId !== start.id) return;
        try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        start = null;
        if (!dragged) return; // a plain tap: the click handler opens the list
        skipClick = true;
        el.classList.remove('cab_dragging');
        if (e.type === 'pointerup') snapIndicator(el);
        placeIndicator(el);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
}

function snapIndicator(el) {
    const { vw, vh } = viewportSize();
    const r = el.getBoundingClientRect();
    const dist = { left: r.left, right: vw - r.right, top: r.top, bottom: vh - r.bottom };
    const edge = Object.keys(dist).reduce((a, b) => (dist[b] < dist[a] ? b : a));
    const travelX = Math.max(1, vw - r.width - 2 * EDGE_MARGIN);
    const travelY = Math.max(1, vh - r.height - 2 * EDGE_MARGIN);
    const pos = {
        x: clamp((r.left - EDGE_MARGIN) / travelX, 0, 1),
        y: clamp((r.top - EDGE_MARGIN) / travelY, 0, 1),
        edge,
    };
    if (edge === 'left') pos.x = 0;
    if (edge === 'right') pos.x = 1;
    if (edge === 'top') pos.y = 0;
    if (edge === 'bottom') pos.y = 1;
    settings().indicatorPos = pos;
    saveSettings();
}

function resetIndicatorPosition() {
    settings().indicatorPos = { ...INDICATOR_CENTER };
    saveSettings();
    placeIndicator();
}

let palette = null; // theme-palette.js handle
let lastIndicatorStyle = null;
let indicatorTimer = null;

function queueIndicatorUpdate() {
    if (indicatorTimer) return;
    indicatorTimer = setTimeout(() => { indicatorTimer = null; updateIndicator(); }, 60);
}

function applyIndicatorStyle(el = document.getElementById('cab_indicator'), { force = false } = {}) {
    if (!el) return;
    const s = settings();
    const size = clamp(Number(s.indicatorFontSize) || DEFAULTS.indicatorFontSize, 8, 40);
    const own = (key, which) => (s[key] === 'custom' ? s.indicatorColors?.[which] || DEFAULTS.indicatorColors[which] : null);
    const fg = own('indicatorTextColor', 'text'), bg = own('indicatorBgColor', 'bg');
    const op = clamp(Number.isFinite(Number(s.indicatorBgOpacity)) ? Number(s.indicatorBgOpacity) : DEFAULTS.indicatorBgOpacity, 0, 100);
    const pal = palette?.current ?? null;
    const sig = `${size}|${fg ?? ''}|${bg ?? ''}|${op}`;
    if (!force && lastIndicatorStyle && lastIndicatorStyle.el === el && lastIndicatorStyle.pal === pal && lastIndicatorStyle.sig === sig) return;
    lastIndicatorStyle = { el, pal, sig };
    el.style.setProperty('--cab-font-size', `${size}px`);
    // adaptive colours from the theme palette, readable on the button's background (float-colors.js)
    const c = floatColors(pal, { fg, bg });
    const prop = (k, v) => (v ? el.style.setProperty(k, v) : el.style.removeProperty(k));
    prop('--cab-fg', c?.fg);
    prop('--cab-bg', c?.bg);
    prop('--cab-muted', c?.muted);
    prop('--cab-line', c?.border);
    prop('--cab-danger', c?.danger);
    el.style.setProperty('--cab-bg-op', `${op}%`);
    placeIndicator(el); // size change moves the edges
}

async function updateIndicator() {
    clearTimeout(indicatorTimer);
    indicatorTimer = null;
    const seq = ++indicatorSeq;
    const el = ensureIndicator();
    const s = settings();
    applyIndicatorStyle(el);

    const info = s.enabled && s.showIndicator ? currentChatInfo() : null;
    const c = ctx();
    const count = Array.isArray(c.chat) ? c.chat.length : 0;
    if (!info || !count) { el.hidden = true; return; }

    let list = [];
    try { list = await dbMetaByKey(info.key); } catch (e) { console.error(LOG, e); }
    if (seq !== indicatorSeq) return; // a newer update already ran

    const newest = list[0];
    const peak = list.filter(m => !m.acked).reduce((a, b) => (!a || b.count > a.count ? b : a), null);
    const busy = captureKey === info.key || (pending && pending.info.key === info.key) || inflightByKey.has(info.key);
    const lastId = m => (m ? `#${m.count - 1}` : '#–');

    let state, label, num, tip;
    if (lastError && lastError.key === info.key) {
        state = 'attention'; label = 'Attention!'; num = lastId(newest);
        tip = `บันทึก backup ไม่สำเร็จ: ${lastError.message}`;
    } else if (peak && peak.count >= 6 && count < peak.count * 0.6) {
        state = 'attention'; label = 'Attention!'; num = lastId(peak);
        tip = `แชทบนจอมี ${count} ข้อความ แต่ backup มีถึง ${peak.count} ข้อความ (${fmtTime(peak.ts)}) — แชทอาจหาย/ไม่ครบ`;
    } else if (!newest && !busy && greetingOnlyKeys.has(info.key)) {
        state = 'fresh'; label = 'New'; num = '';
        tip = 'แชทใหม่ที่มีแค่ข้อความทักทาย — ยังไม่ backup จะเริ่มเมื่อส่งข้อความแรก';
    } else if (busy || !newest || lastHashByKey.get(info.key) !== newest.hash) {
        state = 'waiting'; label = 'Waiting...'; num = lastId(newest);
        tip = newest
            ? `กำลังรอบันทึก — backup ล่าสุดถึงข้อความ ${lastId(newest)} (${fmtTime(newest.ts)})`
            : 'กำลังรอบันทึก — แชทนี้ยังไม่มี backup';
    } else {
        state = 'ok'; label = 'OK!'; num = lastId(newest);
        tip = `backup ครบถึงข้อความ ${lastId(newest)} (${fmtTime(newest.ts)})`;
    }

    el.dataset.state = state;
    const parts = [document.createTextNode(`${label} ${num}`.trim())];
    const db = dropboxStateFor(info.key, list);
    const dbStyle = dbxSettings().indicatorStyle;
    if (db && dbStyle !== 'off') {
        const span = document.createElement('span');
        span.className = 'cab_db';
        span.dataset.db = db.state;
        span.textContent = dbStyle === 'short' ? ` ${db.short}` : ` · ${db.text}`;
        parts.push(span);
        tip += `\n${db.tip}`;
    }
    const needsHelp = state === 'attention' || db?.state === 'held';
    el.dataset.help = needsHelp ? '1' : '';
    if (needsHelp) tip += '\nแตะเพื่อดูว่าเกิดอะไรขึ้น และทำอะไรต่อได้บ้าง';
    el.replaceChildren(...parts);
    el.title = `${tip}\n${needsHelp ? '' : 'คลิกเพื่อดู/กู้คืน · '}ลากเพื่อย้ายตำแหน่ง`;
    el.hidden = false;
    placeIndicator(el); // text width may have changed
}

/**
 * What Dropbox holds for this chat, for the status button.
 *   DB #20      Dropbox has the newest backup (messages #0–#20)
 *   DB #18...   a newer backup is waiting to be sent; Dropbox has up to #18
 *   DB! #18     not sent: looked truncated, or the last attempt failed
 * Short style shows only ✓ / … / ✗.
 */
function dropboxStateFor(key, list) {
    if (!dbxConnected()) return null;
    const newest = list[0];
    const fromMeta = list.find(m => m.cloud);
    const stored = cloudRecord(key);
    const up = [fromMeta && { ts: fromMeta.cloud, count: fromMeta.count }, stored]
        .filter(Boolean).sort((a, b) => b.ts - a.ts)[0];
    const num = up ? `#${up.count - 1}` : '#–';
    const when = up ? `ส่งถึงข้อความ ${num} เมื่อ ${fmtTime(up.ts)}` : 'ยังไม่เคยส่งแชทนี้';
    const held = cloud.withheld.find(w => w.key === key);
    if (held) return { state: 'held', short: '✗', text: `DB! ${num}`, tip: `Dropbox: ไม่ได้ส่งเวอร์ชันล่าสุด — ${held.why} (กด "ส่งตอนนี้" ในแผงตั้งค่าถ้าตั้งใจ) · ${when}` };
    if (cloud.error && newest && !newest.cloud) return { state: 'held', short: '✗', text: `DB! ${num}`, tip: `Dropbox: ส่งไม่สำเร็จ — ${cloud.error} (จะลองใหม่เอง) · ${when}` };
    if (newest && !newest.cloud) {
        const why = dbxSettings().auto === false ? 'ปิดการส่งอัตโนมัติอยู่' : 'รอส่ง';
        return { state: 'behind', short: '…', text: `DB ${num}...`, tip: `Dropbox: ${why} — ${when}` };
    }
    return { state: 'ok', short: '✓', text: `DB ${num}`, tip: `Dropbox: ${when}` };
}

// Last known Dropbox copy per chat. Kept outside the snapshot list because the
// uploaded snapshot itself may later be merged or pruned away.
function cloudRecords() {
    return lsReadJson('cab_cloud_state', () => ({}));
}
function cloudRecord(key) { return cloudRecords()[key] || null; }
function setCloudRecord(key, rec) {
    try {
        const all = cloudRecords();
        if (all[key] && all[key].ts > rec.ts) return;
        all[key] = rec;
        lsWriteJson('cab_cloud_state', all);
    } catch { /* storage unavailable: meta.cloud still covers the common case */ }
}

// ---------------------------------------------------------------- "what happened?" dialog

function onIndicatorTap(el) {
    (el.dataset.help ? showAttention() : openBrowser()).catch(e => {
        console.error(LOG, e);
        toast.err(`เปิดหน้าต่างไม่ได้: ${e?.message ?? e}`, 'Chat Backup');
    });
}

/** Write what is pending, but never keep a dialog from opening because a write is stuck. */
async function flushBriefly(ms = 3000) {
    let timer;
    await Promise.race([
        flush().catch(e => console.warn(LOG, e)),
        new Promise(r => { timer = setTimeout(r, ms); }),
    ]);
    clearTimeout(timer);
}

function isDbLostMessage(msg) {
    return /connection|server lost|closing|closed|ไม่ตอบสนอง|UnknownError|InvalidStateError/i.test(String(msg ?? ''));
}

/** Mark every snapshot of this chat as "not the reference any more" (user trimmed the chat on purpose). */
async function ackShrink(key) {
    const list = await dbMetaByKey(key);
    return withDb(async d => {
        const tx = d.transaction(META, 'readwrite');
        for (const m of list) if (!m.acked) tx.objectStore(META).put({ ...m, acked: true });
        await txDone(tx);
        lastError = lastError?.key === key ? null : lastError;
    });
}

/**
 * Explain what is wrong with the open chat's backup, and offer the ways forward.
 * Problems are listed most urgent first; each carries its own buttons.
 */
async function showAttention() {
    await flushBriefly();
    const info = currentChatInfo();
    if (!info) return openBrowser();
    const c = ctx();
    const count = Array.isArray(c.chat) ? c.chat.length : 0;
    // Still explain the problem when the backups can't even be read — that is often the problem.
    let list = [], readError = null;
    try { list = await dbMetaByKey(info.key); } catch (e) { console.error(LOG, e); readError = e; }
    const newest = list[0];
    const peak = list.filter(m => !m.acked).reduce((a, b) => (!a || b.count > a.count ? b : a), null);
    const held = cloud.withheld.find(w => w.key === info.key);
    const cloudErr = dbxConnected() && cloud.error && newest && !newest.cloud ? cloud.error : '';

    const problems = [];
    const writeError = lastError && lastError.key === info.key ? lastError.message : '';
    if (writeError || readError) {
        const msg = writeError || String(readError?.message ?? readError);
        const lost = isDbLostMessage(msg) || !!readError;
        problems.push({
            title: readError ? 'อ่าน backup ในเครื่องไม่ได้' : 'บันทึก backup ลงเครื่องไม่สำเร็จ',
            body: `<p>ข้อความจาก browser: <code>${escapeHtml(msg)}</code></p>
                ${lost
                    ? '<p>browser ตัดการเชื่อมต่อฐานข้อมูลในเครื่อง — เกิดบ่อยบน iPhone/iPad หลังสลับไปแอปอื่นแล้วกลับมา backup เดิมยังอยู่ ไม่ได้หาย</p><p>กด <b>ลองบันทึกอีกครั้ง</b> ก่อน ถ้ายังไม่หายให้กด <b>รีโหลดหน้า</b> (แชทบนเซิร์ฟเวอร์ไม่ได้รับผลกระทบ)</p>'
                    : '<p>มักเกิดจากพื้นที่ในเครื่องเต็ม หรือ browser ไม่อนุญาตให้เก็บข้อมูล (เช่น โหมดส่วนตัว) แชทบนเซิร์ฟเวอร์ไม่ได้รับผลกระทบ แต่ช่วงนี้ไม่มีสำเนาใหม่ในเครื่อง</p>'}`,
            actions: [
                { label: 'ลองบันทึกอีกครั้ง', primary: true, run: async () => {
                    resetDb(); // start from a fresh connection
                    await backupNow();
                    if (lastError?.key === info.key) return 'keep'; // backupNow already showed why
                } },
                lost && { label: 'รีโหลดหน้า', run: () => { location.reload(); return 'keep'; } },
                !readError && { label: 'Export backup ทั้งหมดเก็บไว้', run: () => exportAll() },
            ],
        });
    }
    if (peak && peak.count >= 6 && count < peak.count * 0.6) {
        const canRestore = peak.type === 'character';
        problems.push({
            title: `แชทบนจอสั้นกว่า backup (${count} จาก ${peak.count} ข้อความ)`,
            body: `<p>แชทนี้เคยมีถึงข้อความ #${peak.count - 1} (backup เมื่อ ${fmtTime(peak.ts)}) แต่ตอนนี้โหลดมาได้แค่ ${count} ข้อความ</p>
                <p><b>ถ้าไม่ได้ลบเอง</b> — เซิร์ฟเวอร์น่าจะส่งแชทมาไม่ครบ หรือไฟล์แชทเสีย ลองโหลดใหม่ก่อน ถ้ายังสั้นอยู่ให้กู้คืนจาก backup (จะได้เป็นไฟล์แชทใหม่ ไฟล์เดิมไม่ถูกแตะ)</p>
                <p><b>ถ้าลบข้อความเองโดยตั้งใจ</b> — กด "ตั้งใจลบเอง" แล้วแชทนี้จะเป็นฉบับหลักต่อจากนี้ backup เดิมยังอยู่ในรายการเผื่อเปลี่ยนใจ</p>`,
            actions: [
                { label: 'โหลดแชทใหม่จากเซิร์ฟเวอร์', run: async () => {
                    if (typeof c.reloadCurrentChat !== 'function') throw new Error('ST รุ่นนี้ไม่มีคำสั่งโหลดแชทใหม่ — ลองเปิดแชทอื่นแล้วกลับมา');
                    await c.reloadCurrentChat();
                    await new Promise(r => setTimeout(r, 500));
                    const now = Array.isArray(ctx().chat) ? ctx().chat.length : 0;
                    (now >= peak.count * 0.6 ? toast.ok : toast.warn)(`โหลดใหม่แล้ว ได้ ${now} ข้อความ`, 'Chat Backup');
                } },
                canRestore && { label: `กู้คืนฉบับ ${peak.count} ข้อความ`, primary: true, run: async () => {
                    if (!(await confirmSheet(`กู้คืน backup ${fmtTime(peak.ts)} (${peak.count} ข้อความ) เป็นไฟล์แชทใหม่?\nไฟล์แชทปัจจุบันจะไม่ถูกแก้ไข`, { okLabel: 'กู้คืน' }))) return false;
                    await restoreAsNewChat(peak);
                } },
                { label: 'เลือก backup เอง', run: () => { openBrowser(info.key); return 'keep'; } },
                { label: 'ตั้งใจลบเอง', run: async () => {
                    if (!(await confirmSheet(`ยืนยันว่าลบข้อความเองโดยตั้งใจ?\nแชท ${count} ข้อความนี้จะเป็นฉบับหลัก${dbxConnected() ? ' และจะส่งทับไฟล์บน Dropbox' : ''} — backup เดิมยังอยู่ในรายการ`, { okLabel: 'ยืนยัน' }))) return false;
                    await ackShrink(info.key);
                    if (dbxConnected()) await cloudTick({ ignoreGap: true, force: true, forceKeys: [info.key] });
                    toast.ok('ตั้งแชทนี้เป็นฉบับหลักแล้ว', 'Chat Backup');
                } },
            ],
        });
    } else if (held?.kind === 'diverged') {
        problems.push({
            title: 'แชทนี้ถูกแก้จากอีกเครื่อง',
            body: `<p>ไฟล์บน Dropbox เปลี่ยนไปหลังจากที่เครื่องนี้ซิงค์ครั้งล่าสุด (เช่น เล่นต่อใน ST อีกที่หรือ TauriTavern) ระบบจึงยังไม่ส่งแชทในเครื่องทับ</p>
                <p><b>ซิงค์แชทนี้</b> — ถ้าอีกเครื่องแค่คุยต่อ จะดึงข้อความใหม่มาใส่แชทนี้ให้เลย ถ้าแก้ทั้งสองฝั่ง จะให้เลือกว่าใช้ฉบับไหน</p>`,
            actions: [
                { label: 'ซิงค์แชทนี้', primary: true, run: async () => { await syncNow({ only: info }); } },
            ],
        });
    } else if (held) {
        problems.push({
            title: 'ยังไม่ได้ส่งแชทนี้ขึ้น Dropbox',
            body: `<p>เหตุผล: ${escapeHtml(held.why)}</p>
                <p>ไฟล์บน Dropbox มีข้อความมากกว่าที่อยู่ในเครื่อง ระบบจึงไม่ส่งทับ กันแชทที่โหลดมาไม่ครบไปลบของดี</p>
                <p><b>ถ้าแชทในเครื่องหายไปบางส่วน</b> — ดึงฉบับจาก Dropbox มาแล้วกู้คืน<br><b>ถ้าลบข้อความเองโดยตั้งใจ</b> — ส่งทับได้เลย (Dropbox เก็บเวอร์ชันเก่าไว้ให้อีกประมาณ 30 วัน)</p>`,
            actions: [
                { label: 'ดึงฉบับจาก Dropbox', primary: true, run: async () => {
                    const r = await cloudPull(null, { onlyKey: info.key });
                    toast.ok(r.added ? 'ได้ฉบับจาก Dropbox แล้ว — เลือกกู้คืนจากรายการ' : 'ฉบับบน Dropbox มีอยู่ในรายการแล้ว', 'Dropbox');
                    openBrowser(info.key);
                    return 'keep';
                } },
                { label: 'ส่งทับ Dropbox', run: async () => {
                    if (!(await confirmSheet('ส่งแชทในเครื่องทับไฟล์บน Dropbox?', { okLabel: 'ส่งทับ', danger: true }))) return false;
                    await ackShrink(info.key);
                    await cloudTick({ ignoreGap: true, force: true, forceKeys: [info.key] });
                    if (cloud.error) throw new Error(cloud.error);
                    toast.ok('ส่งทับแล้ว', 'Dropbox');
                } },
            ],
        });
    }
    if (cloudErr) {
        const needsReconnect = !dbxConnected() || /เชื่อมต่อใหม่/.test(cloudErr);
        problems.push({
            title: 'ส่งขึ้น Dropbox ไม่สำเร็จ',
            body: `<p>ข้อความจาก Dropbox: <code>${escapeHtml(cloudErr)}</code></p>
                <p>${needsReconnect ? 'สิทธิ์ที่ให้ไว้ใช้ไม่ได้แล้ว ต้องเชื่อมต่อใหม่ในแผงตั้งค่า Extensions → Chat Auto Backup' : 'ส่วนใหญ่เป็นเพราะเน็ตหลุดชั่วคราว ระบบจะลองใหม่เองทุกครึ่งนาที backup ในเครื่องยังปกติ'}</p>`,
            actions: needsReconnect ? [] : [
                { label: 'ลองส่งอีกครั้ง', primary: true, run: async () => {
                    cloud.backoffUntil = 0;
                    await cloudTick({ ignoreGap: true });
                    if (cloud.error) throw new Error(cloud.error);
                    toast.ok('ส่งแล้ว', 'Dropbox');
                } },
            ],
        });
    }
    if (!problems.length) return openBrowser(info.key);

    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>${escapeHtml(info.label)} — เกิดอะไรขึ้น</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list">${problems.map((p, i) => `
                <section class="cab_problem">
                    <h4>${escapeHtml(p.title)}</h4>
                    ${p.body}
                    <div class="cab_buttons">${p.actions.filter(Boolean).map((a, j) =>
                        `<div class="menu_button${a.primary ? ' cab_primary' : ''}" data-p="${i}" data-a="${j}">${escapeHtml(a.label)}</div>`).join('')}</div>
                </section>`).join('')}
            </div>
            <div class="cab_foot"><span class="cab_linkish" data-browse>ดูรายการ backup ทั้งหมดของแชทนี้</span></div>
        </div>`);
    wrap.querySelector('[data-browse]').addEventListener('click', () => openBrowser(info.key));
    let busy = false;
    wrap.querySelectorAll('.cab_problem .menu_button').forEach(btn => {
        const action = problems[btn.dataset.p].actions.filter(Boolean)[btn.dataset.a];
        btn.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            btn.classList.add('disabled');
            let result;
            try { result = await action.run(); } catch (e) { console.error(LOG, e); toast.err(String(e?.message ?? e)); result = false; }
            busy = false;
            btn.classList.remove('disabled');
            if (result === false || result === 'keep') return;
            if (document.getElementById('cab_modal') === wrap) close();
            updateIndicator();
        });
    });
}

// ---------------------------------------------------------------- settings panel

function renderSettings() {
    const s = settings();
    const colorModeOptions = Object.entries(COLOR_MODE_LABELS).map(([k, name]) => `<option value="${k}">${name}</option>`).join('');
    const html = `
    <div id="cab_settings" class="cab_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Chat Auto Backup <small class="cab_version">v${VERSION}</small></b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="cab_section_head"><i class="fa-solid fa-hard-drive"></i> <b>สำรองแชทในเครื่องนี้</b> <span class="cab_pill">ใช้ได้เลย ไม่ต้องเชื่อม Dropbox</span></div>
                <div class="cab_box">
                    <b>แชทหายหรือไม่ครบ?</b> กด <b>ดู/กู้คืน</b> เลือก snapshot ที่มีข้อความครบ แล้วกด <b>กู้คืน</b> จะได้เป็นไฟล์แชทใหม่ ไฟล์เดิมไม่ถูกเขียนทับ
                    <div class="cab_buttons">
                        <div id="cab_open" class="menu_button cab_primary"><i class="fa-solid fa-clock-rotate-left"></i> ดู/กู้คืน</div>
                        <div id="cab_now" class="menu_button"><i class="fa-solid fa-floppy-disk"></i> Backup ตอนนี้</div>
                        <div id="cab_export" class="menu_button" title="ส่งออก backup ทั้งหมดเป็นไฟล์เดียว"><i class="fa-solid fa-file-export"></i> Export</div>
                        <div id="cab_import" class="menu_button"><i class="fa-solid fa-file-import"></i> Import</div>
                        <input type="file" id="cab_import_file" accept=".json,application/json" hidden>
                    </div>
                    <small class="cab_note"><b>เก็บอะไร:</b> เฉพาะแชท (ทุกข้อความ ทุก swipe รวมความจำของ Memory Hub ตัวแปรในแชท และ author's note) ของแชทเดี่ยวและแชทกลุ่ม<br>
                    <b>ไม่เก็บ:</b> preset, การ์ดตัวละคร, lorebook, persona, Quick Reply, regex และ Connection profile ส่วนนี้ต้องเชื่อม Dropbox<br>
                    <b>เก็บที่ไหน:</b> ในเบราว์เซอร์นี้เท่านั้น (IndexedDB) เครื่องหรือเบราว์เซอร์อื่นมี backup แยกกัน ล้างข้อมูลเว็บไซต์หรือลบ Web App ออกจากหน้าจอโฮมแล้ว backup จะหายด้วย ควรกด Export เก็บไฟล์ไว้เป็นระยะ</small>
                </div>
                <details id="cab_space" class="cab_setup">
                    <summary>พื้นที่ที่ใช้ และลบ backup</summary>
                    <small id="cab_storage" class="cab_note"></small>
                    <div class="cab_buttons">
                        <div id="cab_orphans" class="menu_button" title="หา backup ของแชทที่ถูกลบออกจาก ST แล้ว (รวมแชทของตัวละครหรือกลุ่มที่ลบไปแล้ว) เลือกได้ว่าจะลบอันไหน"><i class="fa-solid fa-broom"></i> ลบ backup ของแชทที่ไม่มีแล้ว</div>
                        <div id="cab_wipe" class="menu_button cab_danger" title="ลบทุก snapshot ในเบราว์เซอร์นี้ (ไม่แตะแชทบนเซิร์ฟเวอร์และไฟล์บน Dropbox)"><i class="fa-solid fa-trash"></i> ลบ backup ทั้งหมดในเครื่องนี้</div>
                    </div>
                    <small class="cab_note">ลบ backup ของแชทเดียว: กด <b>ดู/กู้คืน</b> เลือกแชทจากรายการด้านบน แล้วกด <b>ลบ backup ของแชทนี้</b> ด้านล่าง<br>
                    การลบมีผลกับ backup ในเบราว์เซอร์นี้เท่านั้น ไม่แตะแชทบนเซิร์ฟเวอร์และไฟล์บน Dropbox ตัวเลขพื้นที่เบราว์เซอร์อาจลดลงช้ากว่า เพราะเบราว์เซอร์คืนพื้นที่ทีหลัง</small>
                </details>
                <label class="checkbox_label"><input type="checkbox" id="cab_enabled"> เปิด backup อัตโนมัติ</label>
                <div class="cab_grid">
                    <label for="cab_debounce">รอหลังแชทเปลี่ยน (วินาที)</label>
                    <input type="number" id="cab_debounce" class="text_pole" min="0" max="120" step="1">
                    <label for="cab_interval">ตรวจซ้ำทุก (นาที, 0 = ปิด)</label>
                    <input type="number" id="cab_interval" class="text_pole" min="0" max="120" step="1">
                    <label for="cab_max">เก็บต่อแชท (snapshots)</label>
                    <input type="number" id="cab_max" class="text_pole" min="1" max="200" step="1">
                </div>
                <label class="checkbox_label" title="snapshot ที่มีข้อความมากที่สุดจะไม่ถูกลบ แม้จะเก่ากว่าจำนวนที่ตั้งไว้"><input type="checkbox" id="cab_keeppeak"> เก็บ snapshot ที่ยาวที่สุดไว้เสมอ</label>
                <label class="checkbox_label"><input type="checkbox" id="cab_shrinkwarn"> เตือนเมื่อแชทที่โหลดมาสั้นกว่า backup</label>
                <label class="checkbox_label" title="ถ้าเปลี่ยนแค่ swipe ของข้อความสุดท้าย (ปัด/สร้าง swipe ใหม่) จะแทนที่ snapshot ล่าสุดแทนการเพิ่มใหม่ — ไม่เสียข้อมูล เพราะ snapshot ใหม่มีทุก swipe อยู่แล้ว"><input type="checkbox" id="cab_mergeswipes"> รวม snapshot ที่ต่างกันแค่ swipe ของข้อความสุดท้าย</label>
                <label class="checkbox_label"><input type="checkbox" id="cab_notify"> แจ้งเตือนทุกครั้งที่ backup</label>
                <hr class="sysHR">
                <label class="checkbox_label" title="OK! / Waiting... / Attention! ตามด้วยเลขข้อความสุดท้ายที่ backup แล้ว — คลิกปุ่มเพื่อเปิดรายการ backup"><input type="checkbox" id="cab_indicator_on"> แสดงปุ่มสถานะบนหน้าแชท</label>
                <div class="cab_grid">
                    <label for="cab_indicator_size">ขนาดตัวอักษรปุ่ม (px)</label>
                    <input type="number" id="cab_indicator_size" class="text_pole" min="8" max="40" step="1">
                </div>
                <div class="cab_grid cab_grid_colors">
                    <label for="cab_ind_text">สีตัวอักษรปุ่ม</label>
                    <div class="cab_colorpick"><select id="cab_ind_text" class="text_pole">${colorModeOptions}</select><input type="color" id="cab_ind_text_pick" aria-label="สีตัวอักษรปุ่ม (เลือกเอง)"></div>
                    <label for="cab_ind_bg">สีพื้นปุ่ม</label>
                    <div class="cab_colorpick"><select id="cab_ind_bg" class="text_pole">${colorModeOptions}</select><input type="color" id="cab_ind_bg_pick" aria-label="สีพื้นปุ่ม (เลือกเอง)"></div>
                    <label for="cab_ind_bgop">ความทึบพื้นปุ่ม</label>
                    <div class="cab_colorpick"><input type="range" id="cab_ind_bgop" min="0" max="100" step="5"><output id="cab_ind_bgop_out"></output></div>
                </div>
                <small class="cab_note">ปรับตามธีม = ดึงสีจากแม่แบบสีของธีมที่ใช้อยู่ ปรับให้อ่านง่ายบนพื้นปุ่มเสมอ · เลือกสีเอง = ใช้สีนั้นทุกธีม</small>
                <div class="cab_buttons">
                    <div id="cab_indicator_reset" class="menu_button" title="ย้ายปุ่มสถานะกลับมากลางจอ (ใช้เมื่อปุ่มหลุดไปอยู่ที่หาไม่เจอ)"><i class="fa-solid fa-crosshairs"></i> รีเซ็ตตำแหน่งปุ่ม</div>
                </div>
                <small class="cab_note">ลากปุ่มสถานะไปวางตรงไหนก็ได้ ปล่อยแล้วจะดูดติดขอบจอที่ใกล้ที่สุด</small>
                <hr class="sysHR">
                <div class="cab_section_head"><i class="fa-brands fa-dropbox"></i> <b>Dropbox</b> <span class="cab_pill">ไม่บังคับ</span></div>
                <small id="cab_dbx_status" class="cab_note"></small>
                <div class="cab_box">
                    <b>เชื่อม Dropbox แล้วได้เพิ่ม:</b>
                    <ul class="cab_list_plain">
                        <li><b>สำเนาแชทนอกเครื่อง</b> ถ้าเครื่องหาย ล้างข้อมูลเว็บไซต์ หรือลบ Web App ก็ยังดึงกลับมาได้</li>
                        <li><b>ซิงค์แชทระหว่างเครื่อง</b> เช่น ST บนโฮส ↔ TauriTavern คุยต่อที่ไหนก็ได้</li>
                        <li><b>ซิงค์ preset, การ์ดตัวละคร, lorebook, persona, Quick Reply, regex และ Connection profile</b></li>
                        <li><b>กู้การ์ด, persona, lorebook หรือ preset ที่ถูกลบ</b> (ภายในประมาณ 30 วัน)</li>
                    </ul>
                    <small id="cab_dbx_skip" class="cab_note">ถ้าแค่จะกู้แชทที่หาย ไม่ต้องเชื่อม ข้ามส่วนนี้ได้เลย</small>
                </div>
                <details id="cab_dbx_setup" class="cab_setup">
                    <summary>เชื่อมต่อ Dropbox (ตั้งค่าครั้งเดียว)</summary>
                    <small class="cab_note">ตั้งค่าครั้งเดียว: สร้าง app ที่ <a href="https://www.dropbox.com/developers/apps" target="_blank" rel="noopener">dropbox.com/developers/apps</a> (เลือก Scoped access · App folder) → แท็บ Permissions ติ๊ก <code>files.content.write</code> และ <code>files.content.read</code> แล้วกด Submit → คัดลอก App key จากแท็บ Settings มาวางด้านล่าง</small>
                    <input id="cab_dbx_key" class="text_pole" placeholder="App key" autocomplete="off" autocapitalize="off" spellcheck="false">
                    <div class="cab_buttons"><div id="cab_dbx_connect" class="menu_button">เชื่อมต่อ</div></div>
                    <div id="cab_dbx_step2" hidden>
                        <small class="cab_note">1. <a id="cab_dbx_link" target="_blank" rel="noopener">เปิดหน้าอนุญาตของ Dropbox</a> แล้วกด Allow<br>2. คัดลอกรหัสที่ Dropbox แสดง กลับมาวางตรงนี้</small>
                        <input id="cab_dbx_code" class="text_pole" placeholder="รหัสจาก Dropbox" autocomplete="off" autocapitalize="off" spellcheck="false">
                        <div class="cab_buttons"><div id="cab_dbx_confirm" class="menu_button">ยืนยันรหัส</div></div>
                    </div>
                </details>
                <div id="cab_dbx_on" hidden>
                    <label class="checkbox_label" title="ส่ง snapshot ล่าสุดของแชทที่เปลี่ยน ขึ้น Dropbox ทีละแชท ทับไฟล์เดิมของแชทนั้น"><input type="checkbox" id="cab_dbx_auto"> ส่งขึ้น Dropbox อัตโนมัติ</label>
                    <div class="cab_grid">
                        <label for="cab_dbx_style">สถานะ Dropbox บนปุ่ม</label>
                        <select id="cab_dbx_style" class="text_pole">
                            <option value="full">แบบเต็ม · DB #20</option>
                            <option value="short">แบบย่อ ✓ … ✗</option>
                            <option value="off">ไม่แสดง</option>
                        </select>
                    </div>
                    <div class="cab_grid">
                        <label for="cab_dbx_interval" title="ถ้าเปิดซิงค์ระหว่างเครื่องไว้ จะส่งทันทีหลังแชทเปลี่ยนเสมอ ไม่ใช้ค่านี้">ส่งแต่ละแชทไม่ถี่กว่าทุก (นาที)</label>
                        <input type="number" id="cab_dbx_interval" class="text_pole" min="1" max="120" step="1">
                    </div>
                    <div class="cab_buttons">
                        <div id="cab_dbx_now" class="menu_button" title="ส่งทุกแชทที่ยังไม่ได้ส่ง ตอนนี้เลย">ส่งตอนนี้</div>
                        <div id="cab_dbx_pull" class="menu_button" title="ดาวน์โหลดไฟล์แชทจาก Dropbox กลับมาเป็น snapshot (ไม่เขียนทับแชทบนเซิร์ฟเวอร์)">ดึง backup จาก Dropbox</div>
                        <div id="cab_dbx_disconnect" class="menu_button">ยกเลิกการเชื่อมต่อ</div>
                    </div>
                    <hr class="sysHR">
                    <b>ซิงค์แชทระหว่างเครื่อง</b>
                    <small class="cab_note">ใช้เมื่อเล่นสลับหลายที่ เช่น ST บนโฮสกับ TauriTavern: เชื่อมต่อ Dropbox app เดียวกันทุกที่ แล้วแชทที่คุยต่อจากอีกที่จะถูกเขียนลงแชทในเครื่องนี้ ถ้าแก้ทั้งสองฝั่งจะให้เลือกเอง ตัวละครและกลุ่มต้องมีอยู่แล้วทั้งสองที่ (ชื่อไฟล์ avatar ตรงกัน)</small>
                    <label class="checkbox_label" title="ซิงค์เต็มตอนเปิดแอป และเมื่อมีการเปลี่ยนแปลง (อีกเครื่องเขียนลง Dropbox หรือแก้ preset/การ์ด/lorebook… ในเครื่องนี้) ระหว่างนั้นเช็คเบา ๆ ทุก 1 นาทีและตอนกลับเข้าแอป — เขียนลงเครื่องเฉพาะกรณีที่ปลอดภัย (อีกเครื่องคุยต่อ หรือในเครื่องนี้ไม่ได้แก้) · แชทที่เปลี่ยนในเครื่องนี้จะส่งขึ้นทันทีภายในไม่กี่วินาที"><input type="checkbox" id="cab_sync_auto"> ดึงแชทที่ใหม่กว่าจาก Dropbox อัตโนมัติ</label>
                    <label class="checkbox_label" title="ลบแชทใน ST เครื่องนี้แล้ว ไฟล์ใน Dropbox จะถูกลบด้วย และเครื่องอื่นจะลบตามตอนซิงค์ (ถ้าเครื่องนั้นไม่ได้แก้แชทนั้นหลังซิงค์ ถ้าแก้จะถามก่อน) — ใช้เมื่อเคยซิงค์ที่นี่แล้วเท่านั้น"><input type="checkbox" id="cab_sync_deletes"> ลบแล้วลบใน Dropbox และเครื่องอื่นด้วย (แชท, การ์ด, persona, Quick Reply, regex)</label>
                    <label class="checkbox_label" title="preset ทุกประเภทที่ ST จัดการ (Chat/Text Completion, Instruct, Context, System Prompt, Reasoning…) ถ้า preset ที่เลือกใช้อยู่ถูกอัปเดตจากอีกเครื่อง จะโหลดค่าใหม่ให้"><input type="checkbox" id="cab_sync_presets"> ซิงค์ preset ด้วย</label>
                    <label class="checkbox_label" title="lorebook (World Info) ที่เป็นไฟล์แยก ถ้าเปิด lorebook นั้นค้างไว้ในหน้าแก้ จะโหลดฉบับใหม่ให้"><input type="checkbox" id="cab_sync_worlds"> ซิงค์ lorebook ด้วย</label>
                    <label class="checkbox_label" title="ชื่อ คำอธิบาย ตำแหน่ง/ความลึก lorebook ที่ผูกไว้ การผูกกับตัวละคร และรูป persona (เปลี่ยนแค่รูปก็ซิงค์)"><input type="checkbox" id="cab_sync_personas"> ซิงค์ persona ด้วย</label>
                    <label class="checkbox_label" title="ชุด Quick Reply ทั้งหมด ชุดที่อัปเดตจากอีกเครื่องจะใช้ได้หลังโหลดหน้าใหม่ (จะขึ้นแจ้งเตือนให้แตะ)"><input type="checkbox" id="cab_sync_qr"> ซิงค์ Quick Reply ด้วย</label>
                    <label class="checkbox_label" title="regex แบบ global (regex ที่ผูกกับการ์ดหรือ preset ไปพร้อมการ์ด/preset อยู่แล้ว) ใช้ได้ทันที"><input type="checkbox" id="cab_sync_regex"> ซิงค์ regex ด้วย</label>
                    <label class="checkbox_label" title="Connection profile (API, URL, model, preset ที่ผูกไว้ ฯลฯ) ไม่ส่ง API key: profile ที่มาจากอีกเครื่องใช้ key ของเครื่องนี้"><input type="checkbox" id="cab_sync_cp"> ซิงค์ Connection profile ด้วย</label>
                    <label class="checkbox_label" title="การ์ดตัวละคร (ข้อมูลการ์ด รูป lorebook ที่ฝังในการ์ด) ชื่อไฟล์ avatar เหมือนกันทุกเครื่อง แชทจึงจับคู่กันได้ — ครั้งแรกต้องส่งการ์ดทุกใบขึ้น Dropbox อาจใช้เวลาและเน็ต"><input type="checkbox" id="cab_sync_cards"> ซิงค์การ์ดตัวละครด้วย</label>
                    <label class="checkbox_label" title="วงกลมหมุนด้านบนจอตอนเปิดแอปหรือกลับเข้าแอป ขณะตรวจเช็คและซิงค์กับ Dropbox — ขึ้น ✓ ซิงค์เรียบร้อย แล้วค่อยเปิดแชท (การซิงค์เบื้องหลังจะขึ้นเฉพาะตอนเขียนอะไรลงเครื่องนี้)"><input type="checkbox" id="cab_sync_badge"> แสดงสัญลักษณ์สถานะซิงค์ด้านบนจอ</label>
                    <small id="cab_sync_status" class="cab_note"></small>
                    <div class="cab_buttons">
                        <div id="cab_sync_now" class="menu_button" title="เทียบทุกแชทบน Dropbox กับเซิร์ฟเวอร์นี้ แล้วอัปเดตแชทที่อีกเครื่องคุยต่อ">ซิงค์ตอนนี้</div>
                        <div id="cab_sync_decide" class="menu_button" hidden>เลือกฉบับ</div>
                        <div id="cab_sync_cpdupes" class="menu_button" hidden title="Connection profile ชื่อเดียวกันแต่ตั้งค่าต่างกัน เลือกว่าจะเก็บอันไหน">Connection profile ชื่อซ้ำ</div>
                        <div id="cab_sync_cpkeys" class="menu_button" hidden title="Connection profile ที่มาจากอีกเครื่องและยังไม่มี API key ในเครื่องนี้">ใส่ API key ให้ profile</div>
                        <div id="cab_sync_orphans" class="menu_button" hidden title="แชทใน Dropbox ของตัวละครที่ไม่มีทั้งในเครื่องนี้และใน Dropbox (เช่น ลบตัวละครไปแล้ว) Dropbox เก็บไฟล์ที่ลบไว้ให้กู้ได้ประมาณ 30 วัน">ลบแชทที่ข้ามออกจาก Dropbox</div>
                        <div id="cab_sync_undelete" class="menu_button" title="การ์ด persona lorebook และ preset ที่ถูกลบผ่านการซิงค์ เลือกแล้วกู้กลับมาได้ทุกเครื่อง (Dropbox เก็บไฟล์ที่ลบไว้ประมาณ 30 วัน)">กู้การ์ด/persona/lorebook/preset ที่ถูกลบ</div>
                    </div>
                </div>
                <div id="cab_pocky" hidden>
                    <hr class="sysHR">
                    <b>ข้อมูลที่ Pocky chat vault ทิ้งไว้</b>
                    <small id="cab_pocky_info" class="cab_note"></small>
                    <div class="cab_buttons">
                        <div id="cab_pocky_import" class="menu_button" title="นำ backup ล่าสุดของแต่ละแชท และจุดคืนค่าที่ตั้งชื่อไว้ เข้ามาเป็น snapshot ของ Chat Auto Backup">นำเข้าอันที่สำคัญ</div>
                        <div id="cab_pocky_delete" class="menu_button" title="ลบฐานข้อมูลของ Pocky ออกจากเบราว์เซอร์นี้ เพื่อคืนพื้นที่">ลบฐานข้อมูล Pocky</div>
                    </div>
                </div>
            </div>
        </div>
    </div>`;

    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!host) return;
    host.insertAdjacentHTML('beforeend', html);
    DIAG.mount(document.getElementById('cab_indicator_reset')?.parentElement);

    const $ = id => document.getElementById(id);
    const bindCheck = (id, key, after) => {
        $(id).checked = !!s[key];
        $(id).addEventListener('change', e => { s[key] = e.target.checked; saveSettings(); after?.(); });
    };
    const bindNum = (id, key, after) => {
        $(id).value = s[key];
        $(id).addEventListener('change', e => {
            const v = Number(e.target.value);
            s[key] = Number.isFinite(v) && v >= 0 ? v : DEFAULTS[key];
            e.target.value = s[key];
            saveSettings();
            after?.();
        });
    };
    bindCheck('cab_enabled', 'enabled', () => { startTimer(); updateIndicator(); });
    bindCheck('cab_keeppeak', 'keepPeak');
    bindCheck('cab_shrinkwarn', 'shrinkWarn');
    bindCheck('cab_notify', 'notifyOnSave');
    bindCheck('cab_mergeswipes', 'mergeSwipes');
    bindCheck('cab_indicator_on', 'showIndicator', updateIndicator);
    bindNum('cab_debounce', 'debounceSec');
    bindNum('cab_interval', 'intervalMin', startTimer);
    bindNum('cab_max', 'maxPerChat');

    const sizeInput = $('cab_indicator_size');
    sizeInput.value = s.indicatorFontSize;
    sizeInput.addEventListener('input', e => {
        const v = Number(e.target.value);
        if (!Number.isFinite(v) || v < 8 || v > 40) return; // wait until the value is sensible
        s.indicatorFontSize = v;
        saveSettings();
        applyIndicatorStyle();
    });
    sizeInput.addEventListener('change', e => {
        const v = Math.min(40, Math.max(8, Math.round(Number(e.target.value)) || DEFAULTS.indicatorFontSize));
        s.indicatorFontSize = v;
        e.target.value = v;
        saveSettings();
        applyIndicatorStyle();
    });

    const colorInputs = [['cab_ind_text', 'indicatorTextColor', 'text'], ['cab_ind_bg', 'indicatorBgColor', 'bg']];
    s.indicatorColors = { ...DEFAULTS.indicatorColors, ...(s.indicatorColors || {}) };
    const showColors = () => colorInputs.forEach(([id, key, which]) => {
        $(id).value = s[key] === 'custom' ? 'custom' : 'auto';
        $(`${id}_pick`).value = s.indicatorColors[which];
        $(`${id}_pick`).hidden = s[key] !== 'custom';
    });
    for (const [id, key, which] of colorInputs) {
        $(id).addEventListener('change', e => { s[key] = e.target.value; saveSettings(); showColors(); applyIndicatorStyle(); });
        $(`${id}_pick`).addEventListener('input', e => { s.indicatorColors = { ...s.indicatorColors, [which]: e.target.value }; saveSettings(); applyIndicatorStyle(); });
    }
    showColors();
    const bgop = $('cab_ind_bgop'), bgopOut = $('cab_ind_bgop_out');
    bgop.value = s.indicatorBgOpacity;
    bgopOut.textContent = `${s.indicatorBgOpacity}%`;
    bgop.addEventListener('input', e => {
        s.indicatorBgOpacity = Number(e.target.value);
        bgopOut.textContent = `${s.indicatorBgOpacity}%`;
        saveSettings();
        applyIndicatorStyle();
    });

    $('cab_indicator_reset').addEventListener('click', () => {
        resetIndicatorPosition();
        const el = document.getElementById('cab_indicator');
        if (!el || el.hidden) toast.info('ตั้งตำแหน่งไว้กลางจอแล้ว ปุ่มจะขึ้นเมื่อเปิดแชทที่มีข้อความ');
    });

    $('cab_now').addEventListener('click', backupNow);
    $('cab_orphans').addEventListener('click', () => openOrphanCleanup().catch(e => toast.err(String(e.message ?? e))));
    $('cab_wipe').addEventListener('click', () => openWipeAll().catch(e => toast.err(String(e.message ?? e))));
    $('cab_space').addEventListener('toggle', e => { if (e.target.open) renderStorageInfo(); });
    $('cab_open').addEventListener('click', () => openBrowser());
    $('cab_export').addEventListener('click', () => exportAll().catch(e => toast.err(String(e.message ?? e))));
    $('cab_import').addEventListener('click', () => $('cab_import_file').click());
    $('cab_import_file').addEventListener('change', async e => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f) return;
        try { toast.ok(`นำเข้า ${await importFile(f)} snapshots`); } catch (err) { toast.err(String(err.message ?? err)); }
        updateIndicator();
    });
}

async function backupNow() {
    const snap = captureNow();
    if (!snap) return toast.warn('ไม่มีแชทที่เปิดอยู่ หรือแชทว่าง');
    pending = null;
    clearTimeout(pendingTimer);
    captureKey = null;
    clearTimeout(captureTimer);
    try {
        await writing;
        const r = await store(snap, { force: true, reason: 'manual' });
        if (lastError?.key === snap.info.key) lastError = null;
        toast.ok(`${snap.info.label}: ${snap.count} ข้อความ`, r.skipped ? 'ไม่มีอะไรเปลี่ยน' : 'Backup แล้ว');
    } catch (e) {
        console.error(LOG, e);
        lastError = { key: snap.info.key, message: String(e.message ?? e) };
        toast.err(String(e.message ?? e));
    }
    updateIndicator();
}

// ---------------------------------------------------------------- wiring

let intervalId = null;

function startTimer() {
    clearInterval(intervalId);
    intervalId = null;
    const s = settings();
    const min = Number(s.intervalMin) || 0;
    if (!s.enabled || min <= 0) return;
    intervalId = setInterval(() => {
        // In the background nothing new is shown; leaving the app captures anyway.
        if (document.visibilityState === 'hidden' || captureKey) return;
        const snap = captureNow();
        if (!snap || lastHashByKey.get(snap.info.key) === snap.hash) return;
        if (pending && pending.info.key !== snap.info.key) flush();
        pending = snap;
        flush();
    }, min * 60_000);
}

function wireEvents() {
    const { eventSource, event_types: E } = ctx();
    const changeEvents = [
        E.MESSAGE_SENT, E.MESSAGE_RECEIVED, E.MESSAGE_EDITED, E.MESSAGE_DELETED,
        E.MESSAGE_SWIPED, E.MESSAGE_UPDATED, E.GENERATION_ENDED,
    ].filter(Boolean);
    for (const ev of [...new Set(changeEvents)]) eventSource.on(ev, () => schedule());
    if (E.CHAT_DELETED) eventSource.on(E.CHAT_DELETED, name => { onChatDeleted('character', name); });
    if (E.GROUP_CHAT_DELETED) eventSource.on(E.GROUP_CHAT_DELETED, name => { onChatDeleted('group', name); });
    if (E.CHAT_RENAMED) eventSource.on(E.CHAT_RENAMED, data => { onChatRenamed(data).catch(e => console.warn(LOG, 'rename', e)); });

    if (E.CHAT_CHANGED) {
        eventSource.on(E.CHAT_CHANGED, async () => {
            flush(); // pending snapshot of the previous chat was captured already
            try { await checkLoadedChat(); } catch (e) { console.error(LOG, e); }
            // Baseline snapshot of the chat as loaded (skipped if unchanged).
            if (settings().enabled) {
                const snap = captureNow();
                if (snap) { pending = snap; flush(); }
            }
            updateIndicator();
        });
    }

    // Best effort on tab close: nothing async is guaranteed here, but a pending
    // write that's already in-flight usually completes.
    window.addEventListener('pagehide', () => flush());
    // Syncing between devices: closing the tab before the latest change reached Dropbox
    // would leave the other device behind, so let the browser ask first (desktop only —
    // mobile browsers never show this prompt, but still get the upload started here).
    window.addEventListener('beforeunload', e => {
        if (!dbxConnected() || !dbxSettings().syncAuto || !cloudUnsent()) return;
        flush().then(() => cloudTick({ fast: true })).catch(() => { /* next tick */ });
        e.preventDefault();
        e.returnValue = '';
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            // First let go of requests the phone froze while away, so the check isn't stuck behind them.
            abortStaleRequests();
            checkForNewVersion();
            syncCheck({ visible: true });
        }
        if (document.visibilityState !== 'hidden') return;
        noteHidden();
        // Leaving the app: write what's pending (including a change with no message event,
        // e.g. an extension updating chat metadata), then push it off the device if we can.
        if (settings().enabled) {
            captureKey = null; // captured right here instead
            clearTimeout(captureTimer);
            const snap = captureNow();
            if (snap && lastHashByKey.get(snap.info.key) !== snap.hash) {
                if (pending && pending.info.key !== snap.info.key) flush();
                pending = snap;
            }
        }
        flush().then(() => cloudTick({ ignoreGap: true })).catch(() => { /* next tick */ });
    });
}

// ---------------------------------------------------------------- stale-code check
//
// SillyTavern loads extension files by a fixed URL, and a home-screen web app
// on iOS rarely does a real reload, so after "Update" the old code can keep
// running for a long time. Compare with the manifest on the server; if it is
// newer, refresh the cached files explicitly and reload.

let versionCheckedAt = 0;
let versionToastShown = false;

async function checkForNewVersion() {
    if (versionToastShown || Date.now() - versionCheckedAt < 10 * 60_000) return;
    versionCheckedAt = Date.now();
    let remote;
    try {
        const res = await fetch(new URL('manifest.json', BASE_URL), { cache: 'no-store' });
        if (!res.ok) return;
        remote = String((await res.json())?.version ?? '');
    } catch { return; }
    if (!remote || remote === VERSION) return;
    versionToastShown = true;
    toast.info(`ติดตั้ง v${remote} ไว้แล้ว แต่หน้านี้ยังรัน v${VERSION} อยู่<br>แตะที่นี่เพื่อโหลดเวอร์ชันใหม่`, 'Chat Auto Backup', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, escapeHtml: false,
        onclick: () => reloadWithFreshFiles(),
    });
}

async function reloadWithFreshFiles() {
    try {
        await flush();
        // cache: 'reload' fetches from the server and overwrites the browser's cached copy,
        // so the page reload below picks up the new files.
        await Promise.all(['index.js', 'lib.js', 'diagnostics.js', 'theme-palette.js', 'float-colors.js', 'style.css', 'manifest.json'].map(f =>
            fetch(new URL(f, BASE_URL), { cache: 'reload' }).catch(() => null)));
    } finally {
        location.reload();
    }
}

// ---------------------------------------------------------------- Dropbox sync
//
// One file per chat in the app's own Dropbox folder, always the newest snapshot:
//   /character/<avatar>/<chat id>.jsonl      /group/<group id>/<chat id>.jsonl
// Plain SillyTavern JSONL, so a file can also be imported into ST by hand.
// Only one chat is ever in memory at a time; nothing reads the whole database.

const DBX_API = 'https://api.dropboxapi.com';
const DBX_CONTENT = 'https://content.dropboxapi.com';
const cloud = {
    token: '', tokenExp: 0, tokenPromise: null,
    running: false, again: null, lockHeld: false,
    yieldAt: 0, // when a sync last asked for Dropbox: the upload stops after the chat it is on
    userYieldAt: 0, // when a user action (wait: true) asked for Dropbox: background auto-syncs yield too
    lastAt: new Map(),       // key -> ms of this session's last upload (per-chat pacing)
    backoffUntil: 0,
    lastOk: 0, pending: 0, withheld: [], error: '', progress: '',
    soonTimer: null,
    // Chats whose newest snapshot may not be in Dropbox yet; null = not known, scan them all.
    unsent: null,
    // key -> count of snapshots written to be sent. A snapshot written while its chat's previous
    // one is on its way up must keep the chat in `unsent` (see doneUnsent).
    gen: new Map(),
    // Chats held back (key -> { hash, at, why, kind }): looked at again only when the snapshot
    // changes, a sync ran, or after HELD_RECHECK_MS — not every tick, each one a full download.
    held: new Map(),
    // Short retries for TauriTavern cold-swipe chats waiting for disk save to catch up.
    coldRetries: new Map(),
    coldRetryTimer: null,
};
const HELD_RECHECK_MS = 10 * 60_000;

// What Dropbox changed since the last full listing (list_folder cursor), minus this device's
// own writes. Lets the background check cost one small request instead of a full sync.
const watch = {
    cursor: '',
    ownRevs: new Set(),      // revisions this device uploaded
    ownGone: new Set(),      // lowercase paths this device deleted or moved away
    localDirty: false,       // a preset, card, lorebook… was saved here since the last full sync
    lastCheck: 0,
    settingsSig: '',
    cardSig: '',
};
function noteOwn(m) { if (m?.rev) watch.ownRevs.add(m.rev); }

function dbxSettings() {
    const s = settings();
    if (!s.dropbox || typeof s.dropbox !== 'object') s.dropbox = { ...DEFAULTS.dropbox };
    for (const [k, v] of Object.entries(DEFAULTS.dropbox)) if (s.dropbox[k] === undefined) s.dropbox[k] = v;
    return s.dropbox;
}

function pendingVerifier() {
    let v = dbxSettings().pendingVerifier;
    if (!v) { try { v = localStorage.getItem('cab_dbx_verifier') || ''; } catch { /* ignore */ } }
    return v;
}

const dbxConnected = () => !!(dbxSettings().refreshToken && dbxSettings().appKey);

function b64url(bytes) {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function dbxError(res) {
    const t = await res.text().catch(() => '');
    try { const j = JSON.parse(t); return j.error_summary || j.error_description || j.error || t; } catch { return t || `${res.status} ${res.statusText}`; }
}

// Dropbox requests in flight. Timers stop while the app is in the background, so a request the
// phone froze half-way (switching apps) would time out only minutes after coming back, holding
// every upload and sync behind it. Requests that lived through a trip to the background are cut
// on return and tried again.
const liveRequests = new Set();
let hiddenAt = 0;
const STALE_AFTER_HIDDEN_MS = 5_000;
const NULL_BODY_STATUS = [101, 204, 205, 304];

function noteHidden() {
    hiddenAt = Date.now();
    for (const r of liveRequests) r.crossed = true;
}

/** Back in the app: cut the requests that were in flight while it was away. True if any were. */
function abortStaleRequests() {
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (away < STALE_AFTER_HIDDEN_MS) return false;
    let any = false;
    for (const r of liveRequests) if (r.crossed) { r.stale = true; r.ac.abort(); any = true; }
    return any;
}

/**
 * fetch that gives up after `ms`: a request the network dropped silently must not hold Dropbox
 * forever. The body is read inside the same limit, so a reply that stalls half-way gives up too.
 * Errors from a request cut on returning to the app carry `stale: true`.
 */
async function fetchTimeout(url, init = {}, ms = 60_000, service = 'Dropbox') {
    const ac = new AbortController();
    const live = { ac, crossed: document.visibilityState === 'hidden', stale: false };
    liveRequests.add(live);
    const timer = setTimeout(() => ac.abort(), ms);
    try {
        const res = await fetch(url, { ...init, signal: ac.signal });
        const body = NULL_BODY_STATUS.includes(res.status) ? null : await res.arrayBuffer();
        return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (e) {
        if (live.stale) throw Object.assign(new Error(`การเชื่อมต่อกับ ${service} ค้างตอนสลับแอป — กำลังลองใหม่`), { stale: true });
        if (ac.signal.aborted) throw new Error(`${service} ไม่ตอบ (หมดเวลา) — จะลองใหม่รอบหน้า`);
        throw e;
    } finally {
        clearTimeout(timer);
        liveRequests.delete(live);
    }
}

/** Timed, background-safe fetch to the SillyTavern server so a slow/stalled VPS never locks sync forever. */
const stFetch = (url, init = {}, ms = 60_000) => fetchTimeout(url, init, ms, 'เซิร์ฟเวอร์');

async function dbxToken() {
    if (cloud.token && Date.now() < cloud.tokenExp - 60_000) return cloud.token;
    if (cloud.tokenPromise) return cloud.tokenPromise;
    cloud.tokenPromise = (async () => {
        const d = dbxSettings();
        if (!d.refreshToken) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
        const res = await fetchTimeout(`${DBX_API}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: d.refreshToken, client_id: d.appKey }),
        });
        if (!res.ok) {
            const msg = await dbxError(res);
            if (/invalid_grant|invalid_client/.test(msg)) {
                d.refreshToken = '';
                saveSettings();
                renderDbxPanel();
                throw new Error('Dropbox ยกเลิกสิทธิ์แล้ว — ต้องเชื่อมต่อใหม่');
            }
            throw new Error(`ขอสิทธิ์ Dropbox ไม่สำเร็จ: ${msg}`);
        }
        const j = await res.json();
        cloud.token = j.access_token;
        cloud.tokenExp = Date.now() + (Number(j.expires_in) || 14_400) * 1000;
        return cloud.token;
    })();
    try { return await cloud.tokenPromise; } finally { cloud.tokenPromise = null; }
}

async function dbxFetch(url, init = {}, retry = true) {
    const token = await dbxToken();
    // File transfers may take a while on a slow phone connection; everything else answers quickly.
    const ms = url.startsWith(DBX_CONTENT) ? 180_000 : 60_000;
    const res = await fetchTimeout(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } }, ms);
    if (res.status === 401 && retry) { cloud.token = ''; return dbxFetch(url, init, false); }
    if (res.status === 429) {
        cloud.backoffUntil = Date.now() + (Number(res.headers.get('Retry-After')) || 60) * 1000;
        throw new Error('Dropbox ขอให้รอสักครู่');
    }
    return res;
}

async function dbxRpc(endpoint, body) {
    const res = await dbxFetch(`${DBX_API}/2/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok) { const e = new Error(await dbxError(res)); e.status = res.status; throw e; }
    const out = await res.json();
    if (/^files\/(delete|move|restore|copy)/.test(endpoint)) {
        const gone = body?.from_path ?? (endpoint.startsWith('files/delete') ? body?.path : null);
        if (gone) watch.ownGone.add(String(gone).toLowerCase());
        noteOwn(out?.metadata ?? out);
    }
    return out;
}

async function dbxMetadata(path) {
    try { return await dbxRpc('files/get_metadata', { path }); } catch (e) {
        if (e.status === 409 && /not_found/.test(e.message)) return null;
        throw e;
    }
}

/**
 * mode: 'overwrite' (default) · 'add' (fail if the file exists) · { update: rev } (fail if the
 * file is no longer at that revision — someone else uploaded meanwhile). Failures read "…conflict…".
 * strict: also treat a deleted file as a conflict under `{ update: rev }`, so optimistic uploads
 * never resurrect a chat deleted on another device.
 */
async function dbxUpload(path, blob, ts, mode = 'overwrite', { strict = false } = {}) {
    const m = mode && typeof mode === 'object' ? { '.tag': 'update', update: mode.update } : mode;
    const arg = {
        path, mode: m, mute: true, autorename: false,
        ...(strict ? { strict_conflict: true } : {}),
        client_modified: new Date(ts).toISOString().replace(/\.\d+Z$/, 'Z'),
    };
    const res = await dbxFetch(`${DBX_CONTENT}/2/files/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': dbxArg(arg) },
        body: blob,
    });
    if (!res.ok) throw new Error(await dbxError(res));
    const meta = await res.json();
    // Recreating a path we deleted earlier in this session: a later remote delete must be seen.
    watch.ownGone.delete(String(path).toLowerCase());
    if (meta?.path_lower) watch.ownGone.delete(String(meta.path_lower).toLowerCase());
    noteOwn(meta);
    return meta;
}

async function dbxDownloadBlob(path) {
    const res = await dbxFetch(`${DBX_CONTENT}/2/files/download`, { method: 'POST', headers: { 'Dropbox-API-Arg': dbxArg({ path }) } });
    if (!res.ok) throw new Error(await dbxError(res));
    return await res.blob();
}

async function dbxDownloadText(path) {
    const res = await dbxFetch(`${DBX_CONTENT}/2/files/download`, { method: 'POST', headers: { 'Dropbox-API-Arg': dbxArg({ path }) } });
    if (!res.ok) throw new Error(await dbxError(res));
    return await res.text();
}

/** Upload chats whose newest snapshot isn't in Dropbox yet. */
/**
 * ignoreGap: send now, even with automatic upload off (a manual "send").
 * fast: skip only the per-chat pacing — used while syncing between devices, so the
 * other side never waits on a chat this one already has.
 */
async function cloudTick({ ignoreGap = false, force = false, forceKeys = null, fast = false } = {}) {
    const d = dbxSettings();
    if (!dbxConnected()) return;
    if (!force && !ignoreGap && d.auto === false) return;
    if (cloud.running) { cloud.again = { ignoreGap: ignoreGap || cloud.again?.ignoreGap, fast: fast || cloud.again?.fast }; return; }
    if (!force && Date.now() < cloud.backoffUntil) return;
    cloud.running = true;
    cloud.error = '';
    try {
        // Snapshots per chat, newest first: every chat once, then only chats written to since.
        const byKey = new Map();
        // Which snapshots of each chat this run has seen: one written after that stays unsent.
        const genAt = new Map(cloud.gen);
        if (!cloud.unsent) {
            const unsent = new Set();
            for (const m of await dbAllMeta()) {
                if (!byKey.has(m.key)) { byKey.set(m.key, []); if (!m.cloud) unsent.add(m.key); }
                byKey.get(m.key).push(m);
            }
            for (const key of [...byKey.keys()]) if (!unsent.has(key)) byKey.delete(key);
            // Written while the list was being read (cloud.unsent was still unknown then).
            for (const [key, n] of cloud.gen) if (genAt.get(key) !== n) unsent.add(key);
            cloud.unsent = unsent;
            for (const key of unsent) if (!byKey.has(key)) { genAt.set(key, cloud.gen.get(key)); byKey.set(key, await dbMetaByKey(key)); }
        } else {
            for (const key of [...cloud.unsent]) { genAt.set(key, cloud.gen.get(key)); byKey.set(key, await dbMetaByKey(key)); }
        }
        const doneUnsent = key => { if (cloud.gen.get(key) === genAt.get(key)) cloud.unsent?.delete(key); };
        const gap = Math.max(1, Number(d.intervalMin) || DEFAULTS.dropbox.intervalMin) * 60_000;
        const due = [];
        const withheld = [];
        for (const [key, list] of byKey) {
            const m = list[0];
            if (!m || m.cloud) { doneUnsent(key); cloud.held.delete(key); continue; }
            const forced = force && (!forceKeys || forceKeys.includes(key));
            if (m.shrunk && !forced) { withheld.push({ key, label: m.label, why: 'แชทสั้นลงผิดปกติ' }); continue; }
            const held = cloud.held.get(key);
            if (held && !forced && held.hash === m.hash && Date.now() - held.at < HELD_RECHECK_MS) {
                withheld.push({ key, label: m.label, why: held.why, kind: held.kind });
                continue;
            }
            if (!ignoreGap && !fast && Date.now() - (cloud.lastAt.get(key) || 0) < gap) continue;
            due.push({ m, forced, list });
        }
        // The open chat first: leaving the app may leave time for one chat only.
        const openKey = currentChatInfo()?.key;
        if (openKey) due.sort((a, b) => (b.m.key === openKey) - (a.m.key === openKey));
        cloud.pending = due.length;
        renderDbxStatus();
        for (const { m, forced, list } of due) {
            // A waiting sync goes first; the chats left stay unsent and go up right after it.
            if (syncWaiting() && !force) { cloud.again = { ...(cloud.again || {}), fast: true }; break; }
            const hold = (why, kind = 'bigger') => {
                withheld.push({ key: m.key, label: m.label, why, kind });
                cloud.held.set(m.key, { hash: m.hash, at: Date.now(), why, kind });
                cloud.pending--;
            };
            cloud.held.delete(m.key);
            let text = await snapshotText(m.id);
            // Signature made at capture time (keys, sig, meta, count — no message objects).
            let mine = syncStateCache.get(m.hash) ?? null;
            if (text.includes('"tt_swipe_cold"')) {
                // TauriTavern "load historical swipes on demand": the chat in memory lacks older
                // swipes, so send the server's full file instead of the snapshot. Flush the open
                // chat first and verify disk caught up so edits/swipes aren't dropped or held 10 min.
                const t = syncTargetOf(m.type, m.type === 'group' ? m.groupId : m.avatar, m.chatId);
                const isOpen = currentChatInfo()?.key === m.key;
                if (isOpen && isGenerating()) {
                    cloud.pending--;
                    clearTimeout(cloud.coldRetryTimer);
                    cloud.coldRetryTimer = setTimeout(() => cloudTick({ fast: true }), 5_000);
                    continue;
                }
                if (isOpen) {
                    try { await ctx().saveChat?.(); } catch (e) { console.warn(LOG, 'saveChat', e); }
                }
                const arr = t.missing ? [] : await serverChat(t);
                mine = chatState(arr);
                let behind = mine.count < m.count;
                if (!behind && isOpen) {
                    const snapList = parseJsonl(text);
                    const snapMsgs = snapList.length && !('mes' in snapList[0]) ? snapList.slice(1) : snapList;
                    if (mine.count === snapMsgs.length) {
                        behind = snapMsgs.some((sm, idx) =>
                            String(sm?.mes ?? '') !== String(mine.msgs[idx]?.mes ?? '')
                            || (Number(sm?.swipe_id) || 0) !== (Number(mine.msgs[idx]?.swipe_id) || 0));
                    }
                }
                if (behind) {
                    const prev = cloud.coldRetries.get(m.key);
                    const tries = prev && prev.hash === m.hash ? prev.n + 1 : 1;
                    if (tries <= 3) {
                        cloud.coldRetries.set(m.key, { hash: m.hash, n: tries });
                        cloud.pending--;
                        clearTimeout(cloud.coldRetryTimer);
                        cloud.coldRetryTimer = setTimeout(() => cloudTick({ fast: true }), 5_000);
                        continue;
                    }
                    cloud.coldRetries.delete(m.key);
                    hold('อ่านแชทฉบับเต็มจากเซิร์ฟเวอร์ไม่ได้');
                    continue;
                }
                cloud.coldRetries.delete(m.key);
                text = toJsonl(arr);
            }
            const blob = new Blob([text], { type: 'application/octet-stream' });
            const path = dbxPathOf(m);
            mine ??= chatState(parseJsonl(text));
            const full = () => (mine.msgs ? mine : (mine = chatState(parseJsonl(text)))); // isAncestor reads messages
            let up = null;
            let mode = 'overwrite';
            if (!forced) {
                const known = syncBase(m.key);
                const base = known?.skipped || known?.deleted ? null : known; // "skip" in the sync dialog is no agreement
                // Fast path (1 RTT): when we know Dropbox's rev & size, this chat moved on, and it
                // didn't shrink sharply, upload directly with `strict_conflict: true` (so a modified
                // OR deleted file on Dropbox rejects cleanly and falls through to full inspection).
                const canFastUpload = !!(base && base.rev && typeof base.size === 'number'
                    && !(base.size > 20_000 && blob.size < base.size * 0.6)
                    && !(base.sig === mine.sig && base.meta !== undefined && metaEq(base.meta, mine.meta)));
                if (canFastUpload) {
                    try {
                        up = await dbxUpload(path, blob, m.ts, { update: base.rev }, { strict: true });
                    } catch (e) {
                        if (!/conflict|not_found/.test(String(e?.message))) throw e;
                        up = null; // Dropbox moved or deleted since base.rev: inspect below
                    }
                }
            }
            if (!up) {
                if (!forced) {
                    const remote = await dbxMetadata(path);
                    const markSent = async () => {
                        m.cloud = Date.now();
                        await dbMarkCloud(m.id, m.cloud);
                        if (recentSnapText?.id === m.id) recentSnapText = null;
                        doneUnsent(m.key);
                        setCloudRecord(m.key, { ts: m.cloud, count: m.count });
                        cloud.pending--;
                    };
                    if (remote) {
                        const known = syncBase(m.key);
                        const base = known?.skipped || known?.deleted ? null : known; // "skip" in the sync dialog is no agreement
                        // Same messages as Dropbox already has (only the chat header differs, e.g.
                        // right after a sync rewrote this chat): nothing worth sending.
                        if (base && base.rev === remote.rev && base.sig === mine.sig && base.meta !== undefined && metaEq(base.meta, mine.meta)) {
                            if (typeof base.size !== 'number' && typeof remote.size === 'number') setSyncBase(m.key, { ...base, size: remote.size });
                            await markSent();
                            continue;
                        }
                        if (!base || base.rev !== remote.rev) {
                            // Dropbox changed since this browser last matched it (another device or ST
                            // server uploaded). Only send ours if it grew out of what is there.
                            const rText = await dbxDownloadText(`rev:${remote.rev}`);
                            const r = chatState(parseJsonl(rText));
                            if (r.sig === mine.sig && metaEq(r.meta, mine.meta)) {
                                setSyncBase(m.key, { rev: remote.rev, size: remote.size ?? new Blob([rText]).size, sig: mine.sig, meta: mine.meta ?? r.meta, mk: mine.mk ?? r.mk });
                                await markSent();
                                continue;
                            }
                            const rHash = jsonlHash(rText);
                            const ownOldCopy = !!rHash && list.some(x => x.hash === rHash);
                            if (r.sig === mine.sig) {
                                // Same messages, different chat metadata: send ours only if Dropbox's
                                // metadata hasn't changed since we last matched; otherwise the sync merges.
                                if (!ownOldCopy && !(base && base.meta === r.meta)) {
                                    hold('Dropbox มีฉบับที่แก้จากเครื่องอื่น — ต้องซิงค์ก่อน', 'diverged');
                                    continue;
                                }
                            } else {
                                // Ours is still what we last matched, so Dropbox holds a newer change
                                // (maybe deleted messages): sending ours would undo it.
                                if (base && base.sig === mine.sig) {
                                    hold('Dropbox มีฉบับที่แก้จากเครื่องอื่น — ต้องซิงค์ก่อน', 'diverged');
                                    continue;
                                }
                                // Messages there unchanged since we last matched (only its header moved on)?
                                const unchanged = base && base.sig === r.sig;
                                if (!unchanged && !ownOldCopy && !isAncestor(r, full())) {
                                    hold('Dropbox มีฉบับที่แก้จากเครื่องอื่น — ต้องซิงค์ก่อน', 'diverged');
                                    continue;
                                }
                            }
                        }
                        // Never let a chat that came back truncated overwrite a fuller copy in Dropbox.
                        if (remote.size > 20_000 && blob.size < remote.size * 0.6) {
                            hold(`ไฟล์บน Dropbox ใหญ่กว่ามาก (${fmtBytes(remote.size)} → ${fmtBytes(blob.size)})`);
                            continue;
                        }
                        mode = { update: remote.rev };
                    } else {
                        // Not in Dropbox: deleted on another device? Then don't bring it back.
                        if (await dbxMetadata(dbxTombPathOf(m))) {
                            if (syncBase(m.key)?.deleted) { await markSent(); continue; }
                            hold('แชทนี้ถูกลบที่อีกเครื่องแล้ว — กดซิงค์เพื่อเลือกว่าจะลบหรือเก็บไว้', 'diverged');
                            continue;
                        }
                        mode = 'add';
                    }
                }
                try {
                    up = await dbxUpload(path, blob, m.ts, mode);
                } catch (e) {
                    if (!/conflict/.test(String(e?.message))) throw e;
                    hold('Dropbox มีฉบับที่แก้จากเครื่องอื่น — ต้องซิงค์ก่อน', 'diverged');
                    continue;
                }
            }
            setSyncBase(m.key, { rev: up.rev, size: up.size ?? blob.size, sig: mine.sig, meta: mine.meta, mk: mine.mk });
            m.cloud = Date.now();
            await dbMarkCloud(m.id, m.cloud);
            if (recentSnapText?.id === m.id) recentSnapText = null;
            doneUnsent(m.key);
            setCloudRecord(m.key, { ts: m.cloud, count: m.count });
            cloud.lastAt.set(m.key, m.cloud);
            queueIndicatorUpdate();
            cloud.lastOk = m.cloud;
            cloud.pending--;
            renderDbxStatus();
        }
        cloud.withheld = withheld;
    } catch (e) {
        if (e?.stale) {
            // Cut on returning to the app, not a Dropbox problem: carry on right away.
            cloud.again = { ...(cloud.again || {}), ignoreGap: true, fast: true };
        } else {
            console.warn(LOG, 'Dropbox sync', e);
            cloud.error = String(e?.message ?? e);
            cloud.backoffUntil = Math.max(cloud.backoffUntil, Date.now() + 60_000);
        }
    } finally {
        cloud.running = false;
        renderDbxStatus();
        updateIndicator();
        // Stopped for a waiting sync: that sync picks the rest up when it releases Dropbox.
        if (cloud.again && !syncWaiting() && !userWaiting()) { const a = cloud.again; cloud.again = null; setTimeout(() => cloudTick(a), 1000); }
    }
}

/** A sync asked for Dropbox lately (it retries every few seconds; a stale ask doesn't count). */
const syncWaiting = () => Date.now() - cloud.yieldAt < 30_000;
/** A user action (sync decision, manual sync, delete) is waiting for the Dropbox lock. */
const userWaiting = () => Date.now() - cloud.userYieldAt < 60_000;

/** After a snapshot is written: sync shortly (pacing still applies). */
function cloudSoon() {
    if (!dbxConnected()) return;
    const fast = !!dbxSettings().syncAuto;
    clearTimeout(cloud.soonTimer);
    cloud.soonTimer = setTimeout(() => { cloud.soonTimer = null; cloudTick({ fast }); }, fast ? 1500 : 3000);
}

/** A change on this device that hasn't reached Dropbox yet (and isn't held back on purpose). */
function cloudUnsent() {
    return !!(captureKey || pending || inflightByKey.size || cloud.soonTimer || (cloud.pending > 0 && (cloud.running || cloud.error)));
}

/** Download every chat file from Dropbox into local snapshots. */
async function cloudPull(progress, { onlyKey = null } = {}) {
    const files = [];
    if (onlyKey) {
        const m = (await dbMetaByKey(onlyKey))[0];
        const path = m && dbxPathOf(m);
        const meta = path && await dbxMetadata(path);
        if (!meta) throw new Error('ไม่พบไฟล์ของแชทนี้บน Dropbox');
        files.push({ ...meta, path_display: meta.path_display || path, path_lower: meta.path_lower || path });
    } else {
        let page = await dbxRpc('files/list_folder', { path: '', recursive: true, limit: 2000 });
        for (;;) {
            for (const e of page.entries) if (e['.tag'] === 'file' && /\.jsonl$/i.test(e.name)) files.push(e);
            if (!page.has_more) break;
            page = await dbxRpc('files/list_folder/continue', { cursor: page.cursor });
        }
    }
    const all = await dbAllMeta();
    for (const m of all) if ((m.sv || 0) < SNAP_VERSION) { try { await upgradeSnapshot(m); } catch { /* ignore */ } }
    const seen = new Set(all.map(m => `${m.key}|${m.hash}`));
    const c = ctx();
    let added = 0, skipped = 0, done = 0;
    await runPool(files, 3, async f => {
        progress?.(`กำลังดึง ${++done}/${files.length}…`);
        const parts = String(f.path_display || '').split('/').filter(Boolean);
        if (parts.length !== 3 || !['character', 'group'].includes(parts[0])) { skipped++; return; }
        const isGroup = parts[0] === 'group';
        const entity = dbxUnseg(parts[1]);
        const chatId = dbxUnseg(parts[2].replace(/\.jsonl$/i, ''));
        const key = `${isGroup ? 'g' : 'c'}:${entity}:${chatId}`;
        let text, d;
        try { text = await dbxDownloadText(f.path_lower); d = deriveFromJsonl(text); } catch (e) { console.warn(LOG, e); skipped++; return; }
        if (d.count) setCloudRecord(key, { ts: Date.parse(f.server_modified) || Date.now(), count: d.count });
        if (!d.count || seen.has(`${key}|${d.hash}`)) { skipped++; return; }
        seen.add(`${key}|${d.hash}`);
        let label = entity;
        if (isGroup) label = (c.groups || []).find(g => String(g.id) === entity)?.name ?? `Group ${entity}`;
        else {
            label = (c.characters || []).find(ch => ch.avatar === entity)?.name ?? label;
            try { const h = JSON.parse(text.slice(0, text.indexOf('\n'))); if (label === entity && h?.character_name) label = h.character_name; } catch { /* ignore */ }
        }
        const packed = await pack(text);
        const meta = {
            key, type: isGroup ? 'group' : 'character', chatId,
            groupId: isGroup ? entity : null, avatar: isGroup ? null : entity, label,
            ts: Date.parse(f.client_modified) || Date.parse(f.server_modified) || Date.now(),
            hash: d.hash, count: d.count, preview: d.preview, previewName: d.previewName, swipe: d.swipe,
            rawSize: text.length, size: packed.enc === 'gzip' ? packed.data.size : text.length,
            reason: 'import', source: 'dropbox', shrunk: false, mergedSwipes: 0, sv: SNAP_VERSION,
            cloud: Date.now(),
        };
        await dbAdd(meta, packed, d.sigs);
        added++;
        text = null;
    });
    updateIndicator();
    return { added, skipped, total: files.length };
}

function renderDbxStatus() {
    const el = document.getElementById('cab_dbx_status');
    if (!el) return;
    if (!dbxConnected()) {
        el.textContent = pendingVerifier() ? 'รอรหัสจาก Dropbox…' : 'ยังไม่ได้เชื่อมต่อ';
        return;
    }
    const parts = ['เชื่อมต่อแล้ว'];
    if (dbxSettings().auto === false) parts.push('ปิดการส่งอัตโนมัติ');
    if (cloud.progress) parts.push(cloud.progress);
    else if (cloud.running) parts.push(cloud.pending ? `กำลังส่ง… (เหลือ ${cloud.pending} แชท)` : 'กำลังตรวจ…');
    if (cloud.lastOk) parts.push(`ส่งล่าสุด ${fmtTime(cloud.lastOk).slice(11, 16)}`);
    if (cloud.withheld.length) parts.push(`ไม่ส่ง ${cloud.withheld.length} แชท (${cloud.withheld.map(w => `${w.label}: ${w.why}`).join('; ')}) — กด "ส่งตอนนี้" ถ้าตั้งใจ`);
    if (cloud.error) parts.push(`⚠ ${cloud.error} (จะลองใหม่เอง)`);
    el.textContent = parts.join(' · ');
}

function renderDbxPanel() {
    const on = dbxConnected();
    const setup = document.getElementById('cab_dbx_setup');
    const onBox = document.getElementById('cab_dbx_on');
    if (!setup || !onBox) return;
    setup.hidden = on;
    onBox.hidden = !on;
    // Keep the code box visible after a reload, so a code copied from Dropbox can still be pasted.
    document.getElementById('cab_dbx_step2').hidden = on || !pendingVerifier();
    // Waiting for the code: keep the setup open so the code box is in view.
    if (!on && pendingVerifier()) setup.open = true;
    const skip = document.getElementById('cab_dbx_skip');
    if (skip) skip.hidden = on;
    const link = document.getElementById('cab_dbx_link');
    link.hidden = !link.getAttribute('href');
    renderDbxStatus();
}

function wireDbxPanel() {
    const $ = id => document.getElementById(id);
    if (!$('cab_dbx_setup')) return;
    const d = dbxSettings();
    $('cab_dbx_key').value = d.appKey;
    $('cab_dbx_auto').checked = d.auto !== false;
    if (d.onIndicator === false && d.indicatorStyle === 'full') d.indicatorStyle = 'off'; // from v1.6
    delete d.onIndicator;
    if (!['full', 'short', 'off'].includes(d.indicatorStyle)) d.indicatorStyle = 'full';
    $('cab_dbx_style').value = d.indicatorStyle;
    $('cab_dbx_style').addEventListener('change', e => { d.indicatorStyle = e.target.value; saveSettings(); updateIndicator(); });
    $('cab_dbx_interval').value = d.intervalMin;

    let busy = false;
    const run = (btn, fn) => async () => {
        if (busy) return;
        busy = true;
        btn.classList.add('disabled');
        try { await fn(); } catch (e) { console.error(LOG, e); toast.err(String(e?.message ?? e), 'Dropbox'); }
        busy = false;
        btn.classList.remove('disabled');
        renderDbxPanel();
    };

    $('cab_dbx_connect').addEventListener('click', run($('cab_dbx_connect'), async () => {
        const key = $('cab_dbx_key').value.trim();
        if (!/^[a-z0-9]{8,32}$/i.test(key)) { toast.warn('วาง App key จากแท็บ Settings ของ app ใน Dropbox', 'Dropbox'); return; }
        const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
        let challenge = verifier, method = 'plain';
        if (crypto.subtle) {
            challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
            method = 'S256';
        }
        d.appKey = key;
        d.pendingVerifier = verifier;
        saveSettings();
        try { localStorage.setItem('cab_dbx_verifier', verifier); } catch { /* ignore */ }
        // A real link (not window.open after an await) so iOS never blocks it as a pop-up.
        $('cab_dbx_link').href = `https://www.dropbox.com/oauth2/authorize?${new URLSearchParams({
            client_id: key, response_type: 'code', token_access_type: 'offline', code_challenge: challenge, code_challenge_method: method,
        })}`;
        $('cab_dbx_code').value = '';
    }));

    $('cab_dbx_confirm').addEventListener('click', run($('cab_dbx_confirm'), async () => {
        const code = $('cab_dbx_code').value.trim();
        if (!code) { toast.warn('วางรหัสที่ Dropbox แสดงหลังกด Allow', 'Dropbox'); return; }
        const res = await fetch(`${DBX_API}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: d.appKey, code_verifier: pendingVerifier() }),
        });
        if (!res.ok) throw new Error(`ยืนยันรหัสไม่สำเร็จ: ${await dbxError(res)} — กด "เชื่อมต่อ" แล้วขอรหัสใหม่`);
        const j = await res.json();
        if (!j.refresh_token) throw new Error('Dropbox ไม่ได้ให้สิทธิ์แบบค้างไว้ (ไม่มี refresh token)');
        d.refreshToken = j.refresh_token;
        d.pendingVerifier = '';
        try { localStorage.removeItem('cab_dbx_verifier'); } catch { /* ignore */ }
        cloud.token = j.access_token;
        cloud.tokenExp = Date.now() + (Number(j.expires_in) || 14_400) * 1000;
        saveSettings();
        toast.ok('เชื่อมต่อแล้ว กำลังส่ง backup ขึ้นไป', 'Dropbox');
        updateIndicator();
        renderDbxPanel();
        cloudTick({ ignoreGap: true });
    }));

    $('cab_dbx_auto').addEventListener('change', e => { d.auto = e.target.checked; saveSettings(); renderDbxStatus(); updateIndicator(); if (d.auto) cloudTick(); });
    $('cab_dbx_interval').addEventListener('change', e => {
        const v = Math.round(Number(e.target.value));
        d.intervalMin = Number.isFinite(v) && v >= 1 && v <= 120 ? v : DEFAULTS.dropbox.intervalMin;
        e.target.value = d.intervalMin;
        saveSettings();
    });

    $('cab_dbx_now').addEventListener('click', run($('cab_dbx_now'), async () => {
        await flush();
        await cloudTick({ ignoreGap: true });
        if (cloud.withheld.length) {
            const list = cloud.withheld.map(w => `• ${w.label}: ${w.why}`).join('\n');
            if (await confirmSheet(`แชทเหล่านี้ไม่ได้ส่ง เพราะดูเหมือนข้อความหายไป:\n${list}\n\nส่งทับไฟล์บน Dropbox เลยไหม? (Dropbox เก็บประวัติเวอร์ชันเดิมไว้ให้กู้ได้ประมาณ 30 วัน)`, { okLabel: 'ส่งทับ', danger: true })) {
                await cloudTick({ ignoreGap: true, force: true, forceKeys: cloud.withheld.map(w => w.key) });
            }
        }
        if (cloud.error) throw new Error(cloud.error);
        toast.ok('ส่งขึ้น Dropbox แล้ว', 'Dropbox');
    }));

    $('cab_dbx_pull').addEventListener('click', run($('cab_dbx_pull'), async () => {
        if (!(await confirmSheet('ดึงไฟล์แชททั้งหมดจาก Dropbox กลับมาเป็น snapshot ในเครื่องนี้?\n(แชทบนเซิร์ฟเวอร์ไม่ถูกแก้ — กู้คืนเองได้จากรายการ backup)', { okLabel: 'ดึงจาก Dropbox' }))) return;
        try {
            const r = await cloudPull(t => { cloud.progress = t; renderDbxStatus(); });
            toast.ok(`ได้ ${r.added} snapshot จาก ${r.total} ไฟล์${r.skipped ? ` · ข้าม ${r.skipped} (มีอยู่แล้วหรืออ่านไม่ได้)` : ''}`, 'ดึงจาก Dropbox');
        } finally {
            cloud.progress = '';
            updateIndicator();
        }
    }));

    $('cab_dbx_disconnect').addEventListener('click', run($('cab_dbx_disconnect'), async () => {
        if (!(await confirmSheet('ยกเลิกการเชื่อมต่อ Dropbox?\n(ไฟล์ที่ส่งไปแล้วยังอยู่ใน Dropbox)', { title: 'ยกเลิกการเชื่อมต่อ', okLabel: 'ยกเลิกการเชื่อมต่อ', danger: true }))) return;
        try { await dbxFetch(`${DBX_API}/2/auth/token/revoke`, { method: 'POST' }, false); } catch { /* token may already be dead */ }
        d.refreshToken = '';
        d.pendingVerifier = '';
        cloud.token = '';
        saveSettings();
        updateIndicator();
    }));

    $('cab_sync_auto').checked = !!d.syncAuto;
    $('cab_sync_auto').addEventListener('change', e => {
        d.syncAuto = e.target.checked;
        saveSettings();
        if (d.syncAuto) { sync.lastAt = 0; syncSoon(500); }
    });
    $('cab_sync_now').addEventListener('click', run($('cab_sync_now'), async () => {
        const r = await syncNow();
        if (r?.busy) toast.info('กำลังส่งขึ้น Dropbox อยู่ ลองอีกครั้งในอีกสักครู่', 'ซิงค์');
    }));
    $('cab_sync_decide').addEventListener('click', () => showSyncDecisions());
    $('cab_sync_orphans').addEventListener('click', run($('cab_sync_orphans'), () => removeOrphanChats()));
    $('cab_sync_cpdupes').addEventListener('click', () => { showCpDupesDialog().catch(e => toast.err(String(e?.message ?? e), 'Connection profile')); });
    $('cab_sync_cpkeys').addEventListener('click', () => { showCpKeyDialog().catch(e => toast.err(String(e?.message ?? e), 'Connection profile')); });
    $('cab_sync_undelete').addEventListener('click', () => { showDeletedItems().catch(e => toast.err(String(e?.message ?? e), 'ซิงค์')); });
    $('cab_sync_presets').checked = d.syncPresets !== false;
    $('cab_sync_presets').addEventListener('change', e => { d.syncPresets = e.target.checked; saveSettings(); });
    $('cab_sync_worlds').checked = d.syncLorebooks !== false;
    $('cab_sync_worlds').addEventListener('change', e => { d.syncLorebooks = e.target.checked; saveSettings(); });
    $('cab_sync_personas').checked = d.syncPersonas !== false;
    $('cab_sync_personas').addEventListener('change', e => { d.syncPersonas = e.target.checked; saveSettings(); });
    $('cab_sync_qr').checked = d.syncQuickReplies !== false;
    $('cab_sync_qr').addEventListener('change', e => { d.syncQuickReplies = e.target.checked; saveSettings(); });
    $('cab_sync_regex').checked = d.syncRegex !== false;
    $('cab_sync_regex').addEventListener('change', e => { d.syncRegex = e.target.checked; saveSettings(); });
    $('cab_sync_cp').checked = d.syncConnProfiles !== false;
    $('cab_sync_cp').addEventListener('change', e => { d.syncConnProfiles = e.target.checked; saveSettings(); });
    $('cab_sync_cards').checked = d.syncCards !== false;
    $('cab_sync_cards').addEventListener('change', e => { d.syncCards = e.target.checked; saveSettings(); });
    $('cab_sync_badge').checked = d.syncBadge !== false;
    $('cab_sync_badge').addEventListener('change', e => { d.syncBadge = e.target.checked; saveSettings(); renderSyncBadge(); });
    $('cab_sync_deletes').checked = d.syncDeletes !== false;
    $('cab_sync_deletes').addEventListener('change', e => { d.syncDeletes = e.target.checked; saveSettings(); });

    renderDbxPanel();
    renderSyncStatus();
    setInterval(() => cloudTick(), 30_000);
    setInterval(() => syncCheck(), 60_000); // one small request; a full sync only when something changed
    watchLocalSaves();
    if (dbxConnected()) {
        setTimeout(() => cloudTick(), 5000);
        syncSoon(6000);
        // Characters and groups are loaded by then, so the check can start sooner.
        const { eventSource, event_types: E } = ctx();
        if (E?.APP_READY) {
            let once = false;
            eventSource.on(E.APP_READY, () => { if (!once) { once = true; syncSoon(1000); } });
        }
    }
}

// ---------------------------------------------------------------- two-way sync between ST servers
//
// Several SillyTavern servers (e.g. a hosted ST and TauriTavern) connected to the
// same Dropbox app meet in the per-chat files above. For each chat this browser
// remembers the Dropbox revision it last matched ("base": rev + message signature):
//
//   Dropbox rev == base rev            unchanged since; nothing to pull
//   server == Dropbox                  in sync
//   Dropbox only grew the server copy  the other side added messages/swipes → write it here
//   server == base, Dropbox differs    only the other side changed it      → write it here
//   server only grew the Dropbox copy  only this side changed it           → the upload sends it
//   anything else                      changed on both sides               → the user picks
//
// Before a chat on the server is overwritten its current content is kept as a snapshot.
// Comparisons use message content only (name, text, swipes, hidden flag), never the
// chat header, so the same chat on two servers compares equal.

const sync = { decisions: [], missing: [], notified: new Set(), lastAt: 0, applied: 0, error: '', progress: '', timer: null, retryAt: 0, retryN: 0, retryTimer: null };
const AUTO_KINDS = ['forward', 'changed', 'create', 'meta', 'remove'];

function syncStoreKey() { return `cab_sync_base:${dbxSettings().appKey || ''}`; }
function syncBases() {
    return lsReadJson(syncStoreKey(), () => ({}));
}
function syncBase(key) { return syncBases()[key] || null; }
function setSyncBase(key, rec) {
    try {
        const all = syncBases();
        if (rec) all[key] = rec; else delete all[key];
        lsWriteJson(syncStoreKey(), all);
    } catch { /* storage unavailable: every sync just compares contents again */ }
}

/** The chat on this server that a Dropbox file belongs to. */
function syncTargetOf(type, entity, chatId) {
    const c = ctx();
    entity = String(entity ?? '');
    chatId = String(chatId ?? '');
    // Dropbox may report a folder's name in different letter case (it ignores case).
    const pick = (list, idOf) => {
        const exact = list.find(x => idOf(x) === entity);
        if (exact) return exact;
        const loose = list.filter(x => idOf(x).toLowerCase() === entity.toLowerCase());
        return loose.length === 1 ? loose[0] : undefined;
    };
    if (type === 'group') {
        const group = pick(c.groups || [], g => String(g.id));
        if (group) entity = String(group.id);
        return { key: `g:${entity}:${chatId}`, type: 'group', chatId, groupId: entity, avatar: null, group, label: group?.name ?? `Group ${entity}`, missing: !group };
    }
    const ch = pick(c.characters || [], x => String(x.avatar));
    if (ch) entity = ch.avatar;
    return { key: `c:${entity}:${chatId}`, type: 'character', chatId, groupId: null, avatar: entity, ch, label: ch?.name ?? entity.replace(/\.png$/i, ''), missing: !ch };
}

/** The chat file as stored on this server ([] when it doesn't exist). */
async function serverChat(t) {
    const c = ctx();
    const [url, body] = t.type === 'group'
        ? ['/api/chats/group/get', { id: t.chatId, allow_not_found: true }]
        : ['/api/chats/get', { ch_name: t.ch.name, file_name: t.chatId, avatar_url: t.avatar, allow_not_found: true }];
    const res = await stFetch(url, { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`อ่านแชท "${t.label}" จากเซิร์ฟเวอร์ไม่สำเร็จ (${res.status})`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
}

function uuid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
        const r = Math.random() * 16 | 0;
        return (ch === 'x' ? r : (r & 3) | 8).toString(16);
    });
}

/** Write `remote`'s messages into the server's chat file, keeping the server's own header details. */
async function writeServerChat(t, remote, local, chatMeta = remote.head?.chat_metadata ?? local.head?.chat_metadata ?? {}) {
    const c = ctx();
    const old = local.head || {};
    const src = remote.head || {};
    // A fresh integrity slug makes any other tab still holding the old copy refuse to save over it.
    const meta = { ...chatMeta, integrity: uuid() };
    const head = t.type === 'group'
        ? { ...old, ...src, user_name: 'unused', character_name: 'unused', chat_metadata: meta }
        : {
            user_name: c.name1, character_name: t.ch.name, create_date: fileStamp(Date.now()),
            ...src, ...(old.create_date ? { create_date: old.create_date } : {}), chat_metadata: meta,
        };
    const chat = [head, ...remote.msgs];
    const [url, body] = t.type === 'group'
        ? ['/api/chats/group/save', { id: t.chatId, chat, force: true }]
        : ['/api/chats/save', { ch_name: t.ch.name, file_name: t.chatId, chat, avatar_url: t.avatar, force: true }];
    const res = await stFetch(url, { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body) }, 120_000);
    if (!res.ok) throw new Error(`บันทึกแชท "${t.label}" ลงเซิร์ฟเวอร์ไม่สำเร็จ (${res.status})`);

    // A group only lists the chats named in its own file.
    if (t.type === 'group' && Array.isArray(t.group.chats) && !t.group.chats.includes(t.chatId)) {
        t.group.chats.push(t.chatId);
        const r = await stFetch('/api/groups/edit', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(t.group) });
        if (!r.ok) throw new Error(`เพิ่มแชทเข้ากลุ่ม "${t.label}" ไม่สำเร็จ (${r.status})`);
    }
}

/** Keep `text` as a snapshot of the chat (skipped when identical to one already kept). */
async function addSnapshotText(t, text, { source, reason = 'sync', cloud: cloudTs = 0, ts = Date.now() } = {}) {
    const d = deriveFromJsonl(text);
    if (!d.count) return null;
    const same = (await dbMetaByKey(t.key)).find(m => m.hash === d.hash);
    if (same) {
        if (cloudTs && !same.cloud) await dbMarkCloud(same.id, cloudTs);
        return same.id;
    }
    const packed = await pack(text);
    const meta = {
        key: t.key, type: t.type, chatId: t.chatId, groupId: t.groupId, avatar: t.avatar, label: t.label,
        ts, hash: d.hash, count: d.count, preview: d.preview, previewName: d.previewName, swipe: d.swipe,
        rawSize: text.length, size: packed.enc === 'gzip' ? packed.data.size : text.length,
        reason, source, shrunk: false, mergedSwipes: 0, sv: SNAP_VERSION,
    };
    if (cloudTs) meta.cloud = cloudTs;
    const id = await dbAdd(meta, packed, d.sigs);
    await prune(t.key);
    return id;
}

function isGenerating() {
    const el = document.getElementById('mes_stop');
    return !!el && getComputedStyle(el).display !== 'none';
}

/** Get the open chat's latest state onto the server before comparing it. */
async function settleOpenChat(t) {
    if (currentChatInfo()?.key !== t.key) return false;
    if (isGenerating()) throw Object.assign(new Error('กำลังสร้างข้อความในแชทนี้อยู่ — รอให้เสร็จก่อน'), { busy: true });
    await flush();
    try { await ctx().saveChat?.(); } catch (e) { console.warn(LOG, e); }
    return true;
}

/**
 * Compare one Dropbox file with the server. Returns null when nothing needs doing,
 * otherwise an item whose `kind` is one of
 *   forward · changed · create   — safe to write here
 *   push                         — only this side changed the header: send it to Dropbox
 *   conflict · shorter · gone · new — the user decides
 */
async function syncClassify(f, t, { keepData = false } = {}) {
    const known = syncBase(t.key);
    const base = known?.deleted ? null : known; // deleted here before, now back in Dropbox: a new chat
    if (base && base.rev === f.rev) return null;
    await settleOpenChat(t);
    const remoteText = await dbxDownloadText(`rev:${f.rev}`);
    const remote = chatState(parseJsonl(remoteText));
    if (!remote.count) return null;
    // Same messages as when we last matched; only the header changed (e.g. the other side
    // re-saved it after a sync). Anything new here is for the upload to send.
    if (base && !base.skipped && base.sig === remote.sig && base.meta !== undefined && metaEq(base.meta, remote.meta)) {
        setSyncBase(t.key, { rev: f.rev, ...(typeof f.size === 'number' ? { size: f.size } : {}), sig: remote.sig, meta: base.meta, mk: base.mk });
        return null;
    }
    const localArr = await serverChat(t);
    const local = chatState(localArr);
    const item = {
        t, rev: f.rev, size: typeof f.size === 'number' ? f.size : undefined, path: f.path_lower, when: Date.parse(f.client_modified) || Date.parse(f.server_modified) || 0,
        remote: { count: remote.count, sig: remote.sig, keys: remote.keys, meta: remote.meta },
        local: { count: local.count, sig: local.sig, keys: local.keys, meta: local.meta },
    };
    const agree = () => { setSyncBase(t.key, { rev: f.rev, ...(typeof f.size === 'number' ? { size: f.size } : {}), sig: remote.sig, meta: remote.meta ?? local.meta, mk: remote.mk ?? local.mk }); return null; };
    const autoItem = kind => (keepData
        ? { ...item, kind, _prefetched: { remoteText, remote, localArr, local } }
        : { ...item, kind });

    const decision = classifyChatSync({
        local, remote, base,
        syncSince: dbxSettings().syncSince,
        serverModifiedMs: Date.parse(f.server_modified) || 0,
    });
    if (decision === 'agree') return agree();
    if (decision === 'create' || decision === 'push' || decision === 'meta' || decision === 'forward' || decision === 'changed') {
        return autoItem(decision);
    }
    if (decision === 'gone' || decision === 'new' || decision === 'shorter') {
        return { ...item, kind: decision };
    }
    // Exactly what this browser once uploaded? Then the server copy grew out of it.
    const rHash = jsonlHash(remoteText);
    if (rHash && (await dbMetaByKey(t.key)).some(m => m.hash === rHash)) return agree();
    return { ...item, kind: 'conflict' };
}

/** A deletion marker from another device: delete here if untouched since the last sync, otherwise ask. */
async function syncClassifyDeleted(f, t, { keepData = false } = {}) {
    const base = syncBase(t.key);
    if (base?.deleted && base.rev === f.rev) return null;
    const done = () => { setSyncBase(t.key, { deleted: true, rev: f.rev }); return null; };
    if (t.missing) return done();
    const localArr = await serverChat(t);
    const local = chatState(localArr);
    if (!local.count) return done();
    let untouched = base && !base.deleted && !base.skipped && base.sig === local.sig && metaEq(base.meta, local.meta);
    if (!untouched) {
        // Markers from Clean Sync or a rename carry the deleted copy's messages: same here = nothing lost.
        try { untouched = !!local.sig && JSON.parse(await dbxDownloadText(`rev:${f.rev}`))?.sig === local.sig; } catch { /* older marker */ }
    }
    const isOpen = currentChatInfo()?.key === t.key;
    const kind = untouched && !isOpen ? 'remove' : 'deleted';
    return {
        t, rev: f.rev, path: f.path_lower, when: Date.parse(f.server_modified) || 0,
        remote: { count: 0, sig: '', keys: [], meta: null },
        local: { count: local.count, sig: local.sig, keys: local.keys, meta: local.meta },
        kind,
        ...(keepData && kind === 'remove' ? { _prefetched: { localArr } } : {}),
    };
}

/** Write the Dropbox version into the server (the server's copy is kept as a snapshot first). */
async function syncUseRemote(item, { asNewChat = false, prefetched = null } = {}) {
    const t = asNewChat ? { ...item.t, chatId: `${item.t.chatId} (Dropbox ${fileStamp(Date.now())})` } : item.t;
    if (asNewChat) t.key = `${t.type === 'group' ? 'g' : 'c'}:${t.type === 'group' ? t.groupId : t.avatar}:${t.chatId}`;
    const isOpen = asNewChat ? false : await settleOpenChat(t);
    // Dropbox revisions (`rev:...`) are immutable, so prefetched remote content is always exact.
    const remoteText = prefetched?.remoteText ?? await dbxDownloadText(`rev:${item.rev}`);
    const remote = prefetched?.remote ?? chatState(parseJsonl(remoteText));
    if (!remote.count) throw new Error('ไฟล์บน Dropbox ว่างเปล่า');
    // For the open chat, re-read the server copy after settling in case it changed mid-download.
    const reuseLocal = !asNewChat && !isOpen && !!prefetched?.localArr;
    const localArr = asNewChat ? [] : (reuseLocal ? prefetched.localArr : await serverChat(t));
    const local = reuseLocal && prefetched.local ? prefetched.local : chatState(localArr);
    // Chat metadata: Dropbox's, unless this side changed it too since the last match — then
    // merge per key (see mergeChatMeta).
    const base = asNewChat ? null : syncBase(t.key);
    const remoteMeta = remote.head?.chat_metadata, localMeta = local.head?.chat_metadata;
    const localMetaKept = base && !base.skipped && base.meta === local.meta;
    const remoteMetaKept = base && !base.skipped && local.count && base.meta != null && base.meta === remote.meta;
    const chatMeta = !remoteMeta ? (localMeta ?? {})
        : (!local.count || localMetaKept || metaEq(local.meta, remote.meta)) ? remoteMeta
        : remoteMetaKept ? (localMeta ?? {}) // only this side changed it: removed keys stay removed
        : mergeChatMeta(localMeta, remoteMeta, base && !base.skipped ? base.mk : null);
    const now = Date.now();
    const nothingToWrite = local.count && local.sig === remote.sig && metaSig({ chat_metadata: chatMeta }) === local.meta;
    if (!nothingToWrite) {
        if (local.count) await addSnapshotText(t, toJsonl(localArr), { source: 'before-sync', ts: now - 1 });
        await writeServerChat(t, remote, local, chatMeta);
    }
    if (!asNewChat) {
        if (remote.count < local.count) await ackShrink(t.key); // fewer messages on purpose, not a broken load
        await addSnapshotText(t, remoteText, { source: 'dropbox', cloud: now, ts: now });
        // Base = what Dropbox holds; if merged metadata differs from it, the upload sends ours.
        const remoteSize = typeof item.size === 'number' ? item.size : new Blob([remoteText]).size;
        setSyncBase(t.key, { rev: item.rev, size: remoteSize, sig: remote.sig, meta: remote.meta ?? local.meta, mk: remote.mk ?? local.mk });
        setCloudRecord(t.key, { ts: now, count: remote.count });
        cloud.withheld = cloud.withheld.filter(w => w.key !== t.key);
    }
    if (isOpen && !nothingToWrite && typeof ctx().reloadCurrentChat === 'function') await ctx().reloadCurrentChat();
    return t;
}

/** Send the server's version to Dropbox (only if Dropbox is still at the revision the user looked at). */
async function syncUseLocal(item, { prefetched = null } = {}) {
    const t = item.t;
    const isOpen = await settleOpenChat(t);
    const reuseLocal = !isOpen && !!prefetched?.localArr;
    const arr = reuseLocal ? prefetched.localArr : await serverChat(t);
    const st = reuseLocal && prefetched.local ? prefetched.local : chatState(arr);
    if (!st.count) throw new Error('แชทนี้ไม่มีในเซิร์ฟเวอร์แล้ว');
    const text = toJsonl(arr);
    const blob = new Blob([text], { type: 'application/octet-stream' });
    let up;
    try {
        up = await dbxUpload(dbxPathOf(t), blob, Date.now(), { update: item.rev });
    } catch (e) {
        if (/conflict/.test(String(e?.message))) throw new Error('ไฟล์บน Dropbox เพิ่งเปลี่ยนอีก — กดซิงค์อีกครั้งแล้วเลือกใหม่');
        throw e;
    }
    const now = Date.now();
    await addSnapshotText(t, text, { source: 'before-sync', cloud: now, ts: now });
    setSyncBase(t.key, { rev: up.rev, size: up.size ?? blob.size, sig: st.sig, meta: st.meta, mk: st.mk });
    setCloudRecord(t.key, { ts: now, count: st.count });
    cloud.withheld = cloud.withheld.filter(w => w.key !== t.key);
}

async function syncKeepBoth(item) {
    const copy = await syncUseRemote(item, { asNewChat: true });
    await syncUseLocal(item);
    return copy;
}

/** Every snapshot of this chat counts as sent, so nothing tries to upload it again. */
async function markKeySent(key) {
    const now = Date.now();
    for (const m of await dbMetaByKey(key)) if (!m.cloud) await dbMarkCloud(m.id, now);
}

/**
 * Delete a chat from Dropbox and leave a marker so the other devices delete it too
 * (Dropbox keeps deleted files ~30 days; this device keeps its snapshots).
 */
async function syncDeleteEverywhere(t, { path = dbxPathOf(t), note = {} } = {}) {
    // note.sig: messages of the deleted copy. A device whose chat still matches it removes
    // that chat without asking, even if it never synced the chat before.
    const marker = new Blob([JSON.stringify({ deleted: new Date().toISOString(), chat: t.chatId, ...note })], { type: 'application/octet-stream' });
    const up = await dbxUpload(dbxTombPathOf(t), marker, Date.now(), 'overwrite');
    try { await dbxRpc('files/delete_v2', { path }); } catch (e) {
        if (!/not_found/.test(String(e?.message))) throw e;
    }
    setSyncBase(t.key, { deleted: true, rev: up.rev });
    await markKeySent(t.key);
    cloud.withheld = cloud.withheld.filter(w => w.key !== t.key);
}

/** Delete the chat on this server because another device deleted it (its content is kept as a snapshot). */
async function syncDeleteLocal(item, { prefetched = null } = {}) {
    const t = item.t;
    if (currentChatInfo()?.key === t.key) throw new Error(`แชท "${t.chatId}" เปิดอยู่ — เปิดแชทอื่นก่อนแล้วค่อยลบ`);
    const c = ctx();
    const arr = prefetched?.localArr ?? await serverChat(t);
    if (arr.length) await addSnapshotText(t, toJsonl(arr), { source: 'before-delete', cloud: Date.now() });
    const [url, body] = t.type === 'group'
        ? ['/api/chats/group/delete', { id: t.chatId }]
        : ['/api/chats/delete', { chatfile: `${t.chatId}.jsonl`, avatar_url: t.avatar }];
    const res = await stFetch(url, { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body) });
    if (!res.ok && chatState(await serverChat(t)).count) throw new Error(`ลบแชท "${t.chatId}" ไม่สำเร็จ (${res.status})`);
    if (t.type === 'group' && Array.isArray(t.group.chats) && t.group.chats.includes(t.chatId)) {
        t.group.chats = t.group.chats.filter(x => x !== t.chatId);
        if (t.group.chat_id === t.chatId && t.group.chats.length) t.group.chat_id = t.group.chats[t.group.chats.length - 1];
        await stFetch('/api/groups/edit', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(t.group) });
    }
    setSyncBase(t.key, { deleted: true, rev: item.rev });
    await markKeySent(t.key);
    notifySynced('delete', { removed: [{ key: t.key, type: t.type, entity: t.type === 'group' ? t.groupId : t.avatar, chatId: t.chatId }] });
}

/** Deleted elsewhere, but keep it: put it back in Dropbox and drop the marker. */
async function syncKeepDeleted(item) {
    const t = item.t;
    await settleOpenChat(t);
    const arr = await serverChat(t);
    const st = chatState(arr);
    if (!st.count) throw new Error('แชทนี้ไม่มีในเซิร์ฟเวอร์แล้ว');
    let up;
    try {
        up = await dbxUpload(dbxPathOf(t), new Blob([toJsonl(arr)], { type: 'application/octet-stream' }), Date.now(), 'add');
    } catch (e) {
        if (/conflict/.test(String(e?.message))) throw new Error('มีแชทนี้กลับมาใน Dropbox แล้ว — กดซิงค์อีกครั้ง');
        throw e;
    }
    try { await dbxRpc('files/delete_v2', { path: dbxTombPathOf(t) }); } catch { /* already gone */ }
    setSyncBase(t.key, { rev: up.rev, sig: st.sig, meta: st.meta, mk: st.mk });
    await markKeySent(t.key);
    cloud.withheld = cloud.withheld.filter(w => w.key !== t.key);
}

/** A chat was deleted in ST here: remove it from Dropbox and the other devices too (once sync is in use). */
async function onChatDeleted(type, name) {
    const d = dbxSettings();
    if (!dbxConnected() || !d.syncSince || d.syncDeletes === false) return;
    const chatId = String(name ?? '').replace(/\.jsonl$/i, '');
    if (!chatId) return;
    // The event names only the file; find which character's or group's chat it was.
    const prefix = type === 'group' ? 'g:' : 'c:';
    const keys = new Set(Object.keys(syncBases()).filter(k => k.startsWith(prefix) && k.endsWith(`:${chatId}`)));
    try { for (const m of await dbAllMeta()) if (m.type === type && m.chatId === chatId) keys.add(m.key); } catch { /* ignore */ }
    for (const key of keys) {
        if (syncBase(key)?.deleted) continue;
        const entity = key.slice(2, key.length - chatId.length - 1);
        const t = syncTargetOf(type, entity, chatId);
        try {
            if (!t.missing && chatState(await serverChat(t)).count) continue; // still here: not this one
            const r = await withCloudLock(() => syncDeleteEverywhere(t));
            if (r?.busy) throw new Error('Dropbox ไม่ว่าง');
            toast.info(`ลบ "${chatId}" ออกจาก Dropbox แล้ว — เครื่องอื่นจะลบตามตอนซิงค์`, 'ซิงค์');
        } catch (e) {
            console.warn(LOG, 'delete sync', key, e);
            toast.warn(`ลบ "${chatId}" ออกจาก Dropbox ไม่สำเร็จ: ${e?.message ?? e}`, 'ซิงค์');
        }
    }
}

/**
 * A chat was renamed in ST (its own rename, or Chat Browser's). Snapshots follow the new
 * name, and in Dropbox the file moves: uploaded under the new name, the old one deleted
 * with a marker, so the other devices drop their old copy (if it holds nothing more) and
 * create the renamed one.
 */
async function onChatRenamed({ avatarId, groupId, oldFileName, newFileName } = {}) {
    const strip = n => String(n ?? '').replace(/\.jsonl$/i, '');
    const oldId = strip(oldFileName), newId = strip(newFileName);
    const type = groupId ? 'group' : 'character';
    const entity = String(groupId || avatarId || '');
    if (!oldId || !newId || oldId === newId || !entity) return;
    await flush(); // a pending snapshot under the old name lands before it is moved
    const oldT = syncTargetOf(type, entity, oldId);
    const newT = syncTargetOf(type, entity, newId);
    await rekeySnapshots(oldT.key, newT);
    updateIndicator();
    if (!dbxConnected()) return;
    try {
        const r = await withCloudLock(() => renameInDropbox(oldT, newT));
        if (r?.busy) throw new Error('Dropbox ไม่ว่าง');
    } catch (e) {
        console.warn(LOG, 'rename sync', e);
        toast.warn(`ย้ายแชท "${oldId}" ไปชื่อใหม่ใน Dropbox ไม่สำเร็จ: ${e?.message ?? e}`, 'ซิงค์');
    }
}

async function rekeySnapshots(oldKey, newT) {
    const list = await dbMetaByKey(oldKey);
    if (list.length) {
        await withDb(async d => {
            const tx = d.transaction(META, 'readwrite');
            for (const m of list) tx.objectStore(META).put({ ...m, key: newT.key, chatId: newT.chatId });
            await txDone(tx);
        });
    }
    if (lastHashByKey.has(oldKey)) { lastHashByKey.set(newT.key, lastHashByKey.get(oldKey)); lastHashByKey.delete(oldKey); }
    if (lastSwipesByKey.has(oldKey)) { lastSwipesByKey.set(newT.key, lastSwipesByKey.get(oldKey)); lastSwipesByKey.delete(oldKey); }
    if (greetingOnlyKeys.delete(oldKey)) greetingOnlyKeys.add(newT.key);
    try {
        const all = cloudRecords();
        if (all[oldKey]) { all[newT.key] = all[oldKey]; delete all[oldKey]; lsWriteJson('cab_cloud_state', all); }
    } catch { /* ignore */ }
}

async function renameInDropbox(oldT, newT) {
    const arr = newT.missing ? [] : await serverChat(newT);
    const st = chatState(arr);
    const old = await dbxMetadata(dbxPathOf(oldT));
    if (st.count && (old || syncBase(oldT.key) || (await dbMetaByKey(newT.key)).some(m => m.cloud))) {
        const now = Date.now();
        const blob = new Blob([toJsonl(arr)], { type: 'application/octet-stream' });
        const up = await dbxUpload(dbxPathOf(newT), blob, now, 'overwrite');
        try { await dbxRpc('files/delete_v2', { path: dbxTombPathOf(newT) }); } catch { /* no marker */ }
        setSyncBase(newT.key, { rev: up.rev, size: up.size ?? blob.size, sig: st.sig, meta: st.meta, mk: st.mk });
        setCloudRecord(newT.key, { ts: now, count: st.count });
        await markKeySent(newT.key);
    }
    if (!old) { setSyncBase(oldT.key, null); return; }
    if (dbxSettings().syncSince) {
        await syncDeleteEverywhere(oldT, { path: old.path_display || dbxPathOf(oldT), note: { renamedTo: newT.chatId, sig: st.sig } });
    } else {
        // Backup only (never synced): nothing on other devices to tell, just move the file.
        try { await dbxRpc('files/delete_v2', { path: old.path_display || dbxPathOf(oldT) }); } catch { /* gone */ }
        setSyncBase(oldT.key, null);
    }
}

/**
 * Something other than the open chat changed a chat file on this server (e.g. Chat Browser
 * fixed a story link in its metadata): keep a snapshot of it and send it to Dropbox.
 * chat: { type: 'character'|'group', avatar | groupId, chatId }
 */
async function noteServerChange(chat) {
    const t = syncTargetOf(chat.type, chat.type === 'group' ? chat.groupId : chat.avatar, chat.chatId);
    if (t.missing) return false;
    if (currentChatInfo()?.key === t.key) { schedule(); return true; }
    const arr = await serverChat(t);
    if (!chatState(arr).count) return false;
    await addSnapshotText(t, toJsonl(arr), { source: 'manager', reason: 'manager' });
    cloudSoon();
    return true;
}

// ---------------------------------------------------------------- Clean Sync
//
// Make Dropbox — and through it every other device — hold exactly the chats this device
// has. First a normal send + sync (so a chat just made on another device is fetched, not
// deleted), then:
//   in Dropbox, not here            → deleted from Dropbox with a marker; the other devices delete theirs
//   here, deleted on another device → kept: sent back up, the marker removed
//   here, never sent to Dropbox     → sent up, so the other devices create it
// Chats are the only thing it touches. Every deletion is logged on this device with the
// Dropbox revision, so it can be restored for as long as Dropbox keeps deleted files (~30 days).

const CLEAN_LOG_DAYS = 35;
function cleanLogKey() { return `cab_clean_log:${dbxSettings().appKey || ''}`; }
function cleanLog() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(cleanLogKey()) || '[]') || []; } catch { /* ignore */ }
    const since = Date.now() - CLEAN_LOG_DAYS * 86_400_000;
    return list.filter(e => e && e.ts >= since);
}
function saveCleanLog(list) {
    try { localStorage.setItem(cleanLogKey(), JSON.stringify(list)); } catch { /* storage unavailable */ }
}

/** Every chat on this server: key → { t, count } (one request on ST 1.13+, one per character before). */
async function serverChatList() {
    const c = ctx();
    const out = new Map();
    const add = (type, entity, file, count) => {
        const t = syncTargetOf(type, entity, String(file ?? '').replace(/\.jsonl$/i, ''));
        if (!t.missing && t.chatId) out.set(t.key, { t, count: Number(count) || 0 });
    };
    const res = await stFetch('/api/chats/recent', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({}), cache: 'no-cache' });
    if (res.ok) {
        for (const x of await res.json()) {
            if (x?.group) add('group', x.group, x.file_name, x.chat_items);
            else if (x?.avatar) add('character', x.avatar, x.file_name, x.chat_items);
        }
        return out;
    }
    await runPool(c.characters || [], 4, async ch => {
        const r = await stFetch('/api/characters/chats', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ avatar_url: ch.avatar }) });
        const list = r.ok ? await r.json() : [];
        if (Array.isArray(list)) for (const x of list) add('character', ch.avatar, x.file_name, x.chat_items);
    });
    for (const g of c.groups || []) for (const id of g.chats || []) add('group', g.id, id, 0);
    return out;
}

/**
 * Step 1: send what is pending, run a normal sync, then work out what Clean Sync would do.
 * Nothing is deleted here. progress(text) reports each stage.
 */
async function cleanSyncPlan(progress) {
    if (!dbxConnected()) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
    progress?.('กำลังส่งแชทที่ค้างขึ้น Dropbox…');
    await flush();
    await cloudTick({ ignoreGap: true });
    progress?.('กำลังซิงค์ตามปกติก่อน…');
    const pulled = await syncPull({ returnFiles: true });
    if (pulled?.busy) throw new Error('Dropbox กำลังทำงานอื่นอยู่ — ลองอีกครั้งในอีกสักครู่');
    syncReport(pulled, { quiet: true });
    progress?.('กำลังเทียบรายชื่อแชท…');
    const local = await serverChatList();
    const localLower = new Set([...local.keys()].map(k => k.toLowerCase()));
    // Reuse the listing syncPull just fetched unless syncPull wrote/pushed files to Dropbox.
    const files = (pulled.files && !pulled.pushed) ? pulled.files : await listChatFiles();
    const remove = [], keep = [], upload = [];
    const inDropbox = new Set(), tombs = new Set();
    for (const f of files) {
        const parts = String(f.path_display || '').split('/').filter(Boolean);
        const tomb = parts[0] === 'deleted';
        if (tomb) parts.shift();
        if (parts.length !== 3 || !['character', 'group'].includes(parts[0])) continue;
        if (!(tomb ? /\.json$/i : /\.jsonl$/i).test(parts[2])) continue;
        const t = syncTargetOf(parts[0], dbxUnseg(parts[1]), dbxUnseg(parts[2].replace(/\.jsonl?$/i, '')));
        if (tomb) { tombs.add(t.key.toLowerCase()); continue; }
        inDropbox.add(t.key.toLowerCase());
        // Dropbox ignores letter case, so a name differing only in case is the same chat.
        if (local.has(t.key) || localLower.has(t.key.toLowerCase())) continue;
        remove.push({
            key: t.key, type: t.type, entity: t.type === 'group' ? t.groupId : t.avatar, chatId: t.chatId, label: t.label,
            path: f.path_display || f.path_lower, rev: f.rev, size: f.size || 0, when: Date.parse(f.client_modified) || Date.parse(f.server_modified) || 0,
            why: t.missing ? 'noentity' : 'notlocal',
        });
    }
    for (const x of sync.decisions) {
        if (x.kind === 'deleted' && local.has(x.t.key)) keep.push({ key: x.t.key, label: x.t.label, chatId: x.t.chatId, count: x.local.count });
    }
    const keptKeys = new Set(keep.map(x => x.key));
    for (const [key, { t, count }] of local) {
        const k = key.toLowerCase();
        if (inDropbox.has(k) || keptKeys.has(key)) continue;
        upload.push({ key, type: t.type, entity: t.type === 'group' ? t.groupId : t.avatar, chatId: t.chatId, label: t.label, count, deletedElsewhere: tombs.has(k) });
    }
    // Chats that hold only their greeting stay off Dropbox, like their backups.
    const members = g => Math.max(1, (ctx().groups || []).find(x => String(x.id) === String(g))?.members?.length || 1);
    const maybeGreeting = upload.filter(x => x.count <= (x.type === 'group' ? members(x.entity) : 1));
    await runPool(maybeGreeting, 4, async x => {
        try {
            const st = chatState(await serverChat(syncTargetOf(x.type, x.entity, x.chatId)));
            x.count = st.count;
            if (!st.count || isGreetingOnly(st.msgs, st.head?.chat_metadata, { type: x.type, groupId: x.entity })) x.skip = true;
        } catch { x.skip = true; }
    });
    const pendingChoices = sync.decisions.filter(x => !['new', 'gone', 'deleted'].includes(x.kind)).length;
    return {
        made: Date.now(),
        remove: remove.sort((a, b) => a.label.localeCompare(b.label) || a.chatId.localeCompare(b.chatId)),
        keep,
        upload: upload.filter(x => !x.skip),
        localCount: local.size,
        pulled: { applied: pulled.applied.length, errors: pulled.errors },
        pendingChoices,
    };
}

/**
 * Step 2: carry out a plan from cleanSyncPlan. only: keys of `remove` to delete (default all).
 * Returns { removed, kept, uploaded, errors } and logs what was deleted.
 */
async function cleanSyncApply(plan, { only = null, upload = true, progress } = {}) {
    if (!dbxConnected()) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
    const picked = new Set(only ?? plan.remove.map(x => x.key));
    const r = await withCloudLock(async () => {
        const out = { removed: [], kept: [], uploaded: [], errors: [] };
        const toRemove = plan.remove.filter(x => picked.has(x.key));
        for (let i = 0; i < toRemove.length; i++) {
            const x = toRemove[i];
            progress?.(`กำลังลบออกจาก Dropbox ${i + 1}/${toRemove.length}…`);
            try {
                const t = syncTargetOf(x.type, x.entity, x.chatId);
                const known = syncBase(x.key);
                let st = known && !known.deleted && known.rev === x.rev && known.sig
                    ? { sig: known.sig, count: cloudRecord(x.key)?.count || 0 }
                    : { sig: '', count: 0 };
                if (!st.sig) {
                    try { st = chatState(parseJsonl(await dbxDownloadText(`rev:${x.rev}`))); } catch { /* deleted meanwhile */ }
                }
                await syncDeleteEverywhere(t, { path: x.path, note: { clean: true, sig: st.sig || undefined } });
                out.removed.push({ ...x, count: st.count });
            } catch (e) {
                out.errors.push(`${x.label} — ${x.chatId}: ${e?.message ?? e}`);
                if (/Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message))) break;
            }
        }
        for (const x of plan.keep) {
            const item = sync.decisions.find(d => d.kind === 'deleted' && d.t.key === x.key);
            if (!item) continue;
            progress?.(`กำลังเก็บ "${x.chatId}" ไว้…`);
            try { await syncKeepDeleted(item); out.kept.push(x); } catch (e) { out.errors.push(`${x.label} — ${x.chatId}: ${e?.message ?? e}`); }
        }
        const ups = upload ? plan.upload : [];
        for (let i = 0; i < ups.length; i++) {
            const x = ups[i];
            progress?.(`กำลังส่งขึ้น Dropbox ${i + 1}/${ups.length}…`);
            try { if (await uploadServerChat(syncTargetOf(x.type, x.entity, x.chatId))) out.uploaded.push(x); } catch (e) {
                out.errors.push(`${x.label} — ${x.chatId}: ${e?.message ?? e}`);
                if (/Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message))) break;
            }
        }
        const removedKeys = new Set(out.removed.map(x => x.key));
        const keptKeys = new Set(out.kept.map(x => x.key));
        sync.decisions = sync.decisions.filter(d => !((['new', 'gone'].includes(d.kind) && removedKeys.has(d.t.key)) || (d.kind === 'deleted' && keptKeys.has(d.t.key))));
        if (out.removed.length) saveCleanLog([{ ts: Date.now(), removed: out.removed.map(({ why: _w, ...x }) => x) }, ...cleanLog()]);
        return out;
    });
    if (r?.busy) throw new Error('Dropbox กำลังทำงานอื่นอยู่ — ลองอีกครั้งในอีกสักครู่');
    renderSyncStatus();
    badgeRest();
    notifySynced('clean');
    return r;
}

/** Send a chat that Dropbox doesn't have yet (Clean Sync). False when Dropbox already has it. */
async function uploadServerChat(t) {
    const arr = await serverChat(t);
    const st = chatState(arr);
    if (!st.count) return false;
    const blob = new Blob([toJsonl(arr)], { type: 'application/octet-stream' });
    let up;
    try {
        up = await dbxUpload(dbxPathOf(t), blob, Date.now(), 'add');
    } catch (e) {
        if (/conflict/.test(String(e?.message))) return false;
        throw e;
    }
    try { await dbxRpc('files/delete_v2', { path: dbxTombPathOf(t) }); } catch { /* no marker */ }
    const now = Date.now();
    setSyncBase(t.key, { rev: up.rev, size: up.size ?? blob.size, sig: st.sig, meta: st.meta, mk: st.mk });
    setCloudRecord(t.key, { ts: now, count: st.count });
    await markKeySent(t.key);
    return true;
}

/** Bring back a chat Clean Sync deleted (log entry from cleanLog): in Dropbox, here, and on the other devices. */
async function cleanRestore(entry) {
    if (!dbxConnected()) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
    const t = syncTargetOf(entry.type, entry.entity, entry.chatId);
    const r = await withCloudLock(async () => {
        let res;
        try { res = await dbxRpc('files/restore', { path: entry.path, rev: entry.rev }); } catch (e) {
            throw new Error(`Dropbox กู้ไฟล์นี้ไม่ได้ (${e?.message ?? e}) — ไฟล์ที่ลบเก็บไว้ประมาณ 30 วัน`);
        }
        try { await dbxRpc('files/delete_v2', { path: dbxTombPathOf(t) }); } catch { /* no marker */ }
        if (t.missing) setSyncBase(t.key, null);
        else if (!chatState(await serverChat(t)).count) await syncUseRemote({ t, rev: res.rev });
        else setSyncBase(t.key, null); // a chat with this name exists again here: the next sync compares them
        const log = cleanLog();
        for (const e of log) for (const x of e.removed) if (x.path === entry.path && x.rev === entry.rev) x.restored = Date.now();
        saveCleanLog(log);
        return { ok: true, created: !t.missing };
    });
    if (r?.busy) throw new Error('Dropbox กำลังทำงานอื่นอยู่ — ลองอีกครั้งในอีกสักครู่');
    notifySynced('restore');
    return r;
}

/** Tell other extensions (Chat Browser) that chats may have changed on this server. */
/**
 * Tell other extensions (Chat Browser, Reverie) that chats on this server changed. `removed`:
 * chats this device deleted ({ key, type, entity, chatId }) — a list that only asks the server
 * for recently changed files cannot see a file that is gone.
 */
function notifySynced(reason, { removed } = {}) {
    try { document.dispatchEvent(new CustomEvent('chatautobackup:synced', { detail: { reason, ...(removed ? { removed } : {}) } })); } catch { /* ignore */ }
}

/** Leave this one alone until the Dropbox file changes again. */
function syncSkip(item) {
    setSyncBase(item.t.key, { rev: item.rev, sig: syncBase(item.t.key)?.sig ?? item.local.sig, skipped: true });
}

/** Run fn while no upload or other sync touches Dropbox. */
async function withCloudLock(fn, { wait = true } = {}) {
    if (cloud.running) {
        cloud.yieldAt = Date.now(); // an upload stops after its current chat
        if (wait) cloud.userYieldAt = Date.now(); // a background auto-sync yields too
    }
    for (let i = 0; cloud.running && wait && i < 240; i++) await new Promise(r => setTimeout(r, 250));
    if (cloud.running) return { busy: true };
    cloud.yieldAt = 0;
    if (wait) cloud.userYieldAt = 0;
    cloud.running = true;
    cloud.lockHeld = true; // a sync or a choice is writing into ST: its own saves aren't changes to send
    try { return await fn(); } finally {
        cloud.lockHeld = false;
        cloud.running = false;
        renderDbxStatus();
        updateIndicator();
        if (cloud.again && !userWaiting()) { const a = cloud.again; cloud.again = null; setTimeout(() => cloudTick(a), 1000); }
    }
}

/** Every chat file in Dropbox (or just the one for `only` = { type, avatar, groupId, chatId }). */
async function listChatFiles(only) {
    if (only) {
        for (const path of [dbxPathOf(only), dbxTombPathOf(only)]) {
            const meta = await dbxMetadata(path);
            if (meta) return [{ ...meta, path_display: meta.path_display || path, path_lower: meta.path_lower || path }];
        }
        return [];
    }
    const files = [];
    let page = await dbxRpc('files/list_folder', { path: '', recursive: true, limit: 2000 });
    for (;;) {
        for (const e of page.entries) if (e['.tag'] === 'file' && /\.(jsonl?|png)$/i.test(e.name)) files.push(e);
        if (!page.has_more) break;
        page = await dbxRpc('files/list_folder/continue', { cursor: page.cursor });
    }
    watch.cursor = page.cursor;
    return files;
}

/** State for one round of removing old deletion markers, or null when it isn't due. */
function markerPrune(d) {
    if (Date.now() - (Number(d.markersPrunedAt) || 0) < MARKER_PRUNE_EVERY_MS) return null;
    return { cutoff: Date.now() - MARKER_KEEP_DAYS * 24 * 3600_000, left: MARKER_PRUNE_MAX, chats: 0, items: 0, done: true };
}
const markerIsOld = (f, prune) => (Date.parse(f.server_modified) || Infinity) < prune.cutoff;

/** Remove up to `prune.left` deletion markers from Dropbox in batches of 100 (`files/delete_batch`). */
async function pruneMarkersBatch(entries, prune, onRemoved) {
    if (!entries.length || prune.left <= 0) {
        if (entries.length) prune.done = false;
        return 0;
    }
    if (entries.length > prune.left) prune.done = false;
    const take = entries.slice(0, prune.left);
    prune.left -= take.length;
    let removed = 0;
    for (let i = 0; i < take.length; i += 100) {
        const chunk = take.slice(i, i + 100);
        try {
            let res = await dbxRpc('files/delete_batch', {
                entries: chunk.map(x => ({ path: x.f.path_lower || x.f.path_display })),
            });
            for (let poll = 0; res?.['.tag'] === 'async_job_id' && poll < 25; poll++) {
                await new Promise(r => setTimeout(r, 800));
                res = await dbxRpc('files/delete_batch/check', { async_job_id: res.async_job_id });
            }
            if (res?.['.tag'] !== 'complete' || !Array.isArray(res.entries)) {
                prune.done = false;
                break;
            }
            for (let j = 0; j < chunk.length; j++) {
                const r = res.entries[j];
                const ok = r?.['.tag'] === 'success'
                    || (r?.['.tag'] === 'failure' && /not_found/.test(JSON.stringify(r.failure ?? '')));
                if (ok) {
                    const p = String(chunk[j].f.path_lower || chunk[j].f.path_display || '').toLowerCase();
                    if (p) watch.ownGone.add(p);
                    removed++;
                    onRemoved?.(chunk[j]);
                } else {
                    prune.done = false;
                }
            }
        } catch (e) {
            console.warn(LOG, 'marker batch', e);
            prune.done = false;
            break;
        }
    }
    return removed;
}

/** Parse a Dropbox file entry if it is a chat (.jsonl) or chat deletion marker (/deleted/…/*.json). */
function parseChatEntry(f) {
    const p = parseChatPath(f?.path_display || f?.path_lower || '');
    return p ? { tomb: p.tomb, t: syncTargetOf(p.type, p.owner, p.chatId) } : null;
}

/**
 * What the Dropbox folder holds, by kind, so the panel can say what a sync goes through:
 * chats pile up (every new chat, branch and checkpoint is a file) and a deleted chat, card or
 * lorebook leaves a deletion marker in /deleted/ so the other devices delete it too.
 */
function dropboxCounts(files, parsed) {
    const c = { chats: 0, chatOwners: 0, chatTombs: 0, cards: 0, worlds: 0, presets: 0, personas: 0, other: 0, itemTombs: 0, total: files.length };
    const owners = new Set();
    for (let i = 0; i < files.length; i++) {
        const p = parsed[i];
        if (p) {
            if (p.tomb) c.chatTombs++;
            else { c.chats++; owners.add(`${p.t.type}:${p.t.type === 'group' ? p.t.groupId : p.t.avatar}`); }
            continue;
        }
        const top = String(files[i].path_display || '').split('/').filter(Boolean)[0];
        if (top === 'deleted') c.itemTombs++;
        else if (top === 'cards') c.cards++;
        else if (top === 'worlds') c.worlds++;
        else if (top === 'presets') c.presets++;
        else if (top === 'personas') c.personas++;
        else c.other++;
    }
    c.chatOwners = owners.size;
    return c;
}

/**
 * Cards in Dropbox whose chats are in Dropbox too but whose character isn't on this server:
 * the sync brings these first, so their chats can follow in the same run.
 */
function cardsWanted(files) {
    const cards = new Map(); // lowercase path -> avatar as Dropbox has it
    for (const f of files) {
        const parts = String(f.path_display || '').split('/').filter(Boolean);
        if (parts[0] === 'cards' && parts.length === 2) cards.set(String(f.path_lower || '').toLowerCase(), dbxUnseg(parts[1]));
    }
    const want = new Set();
    // An empty character list means "not loaded yet": every card would look wanted.
    if (!ctx().characters?.length) return want;
    const here = new Set(ctx().characters.map(ch => String(ch?.avatar ?? '').toLowerCase()));
    for (const f of files) {
        const parts = String(f.path_display || '').split('/').filter(Boolean);
        if (parts[0] !== 'character' || parts.length !== 3) continue;
        const avatar = dbxUnseg(parts[1]);
        if (here.has(avatar.toLowerCase())) continue;
        const remote = cards.get(cardPath(avatar).toLowerCase());
        if (remote) want.add(`card:${remote}`);
    }
    return want;
}

/**
 * Bring this server up to date with Dropbox: write what is safe, collect what needs a choice.
 * auto: skip (don't wait) if Dropbox is busy.
 */
async function syncPull({ auto = false, only = null, quiet = false, returnFiles = false } = {}) {
    if (!dbxConnected()) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
    const d = dbxSettings();
    if (!d.syncSince) { d.syncSince = Date.now(); saveSettings(); }
    if (cloud.running && !auto) setBadge('pending', 'รอส่งขึ้น Dropbox ให้เสร็จก่อน…', { quiet });
    return await withCloudLock(async () => {
        const out = { applied: [], decisions: [], missing: new Map(), noCard: new Set(), orphans: [], errors: [], itemsApplied: [], itemsInvalid: [], itemsSent: 0, pushed: 0 };
        const checkedKeys = new Set();
        sync.error = '';
        cloud.held.clear(); // what Dropbox holds may have changed: the next upload looks again
        if (!only) watch.localDirty = false;
        setBadge('check', '', { quiet });
        try {
            const files = await listChatFiles(only);
            if (returnFiles) out.files = files;
            const prune = only ? null : markerPrune(d);
            if (!only) await syncItems(files, out, { auto, want: cardsWanted(files), prune, checkedKeys });
            const parsed = files.map(parseChatEntry);
            // Cards Dropbox holds: a chat skipped for want of its character either waits for its
            // card to arrive, or for the other device to send the card at all.
            const cardsThere = new Set(files.map(f => String(f.path_lower || '')).filter(p => p.startsWith('/cards/')));
            const inDropbox = new Set(parsed.filter(p => p && !p.tomb).map(p => p.t.key));
            if (!only) sync.dbxCounts = dropboxCounts(files, parsed);
            // Only chat files and chat deletion markers this device hasn't matched yet: cards,
            // lorebooks, presets… are checked above, and already-matched chats/markers cost nothing.
            const todo = [];
            const bases = syncBases();
            for (let i = 0; i < files.length; i++) {
                const p = parsed[i];
                if (!p) continue;
                if (p.tomb && inDropbox.has(p.t.key)) continue; // the chat came back since: it wins
                const B = bases[p.t.key];
                if (p.tomb) { if (B?.deleted && B.rev === files[i].rev) continue; }
                else if (!p.t.missing && B && !B.deleted && B.rev === files[i].rev) continue;
                todo.push(i);
            }
            // Newest first: the chat just made or continued on the other device is the one about to be opened.
            const modified = i => Date.parse(files[i].server_modified) || 0;
            todo.sort((a, b) => modified(b) - modified(a));
            if (auto && (out.yielded || userWaiting())) {
                out.yielded = true;
                out.retry = true;
            }
            for (let n = 0; n < todo.length && !(auto && out.yielded); n++) {
                if (auto && userWaiting()) { out.yielded = true; out.retry = true; break; }
                const i = todo[n];
                syncProgress(`กำลังตรวจแชท ${n + 1}/${todo.length}…`, `แชท ${n + 1}/${todo.length}`);
                const { tomb, t } = parsed[i];
                if (!tomb && t.missing) {
                    out.missing.set(t.label, (out.missing.get(t.label) || 0) + 1);
                    if (t.type === 'character' && !cardsThere.has(cardPath(t.avatar).toLowerCase())) {
                        out.noCard.add(t.label);
                        out.orphans.push({ t, path: files[i].path_lower });
                    }
                    continue;
                }
                // Background runs don't download again what already waits for the user's choice.
                const waiting = auto && sync.decisions.find(x => x.t.key === t.key && x.rev === files[i].rev);
                if (waiting) { checkedKeys.add(t.key); out.decisions.push({ ...waiting, t }); continue; }
                try {
                    const item = tomb
                        ? await syncClassifyDeleted(files[i], t, { keepData: true })
                        : await syncClassify(files[i], t, { keepData: true });
                    checkedKeys.add(t.key);
                    if (!item) continue;
                    const prefetched = item._prefetched;
                    delete item._prefetched;
                    if (item.kind === 'push') { await syncUseLocal(item, { prefetched }); out.pushed++; continue; }
                    if (AUTO_KINDS.includes(item.kind)) {
                        badgeApply(t.label);
                        await (item.kind === 'remove' ? syncDeleteLocal(item, { prefetched }) : syncUseRemote(item, { prefetched }));
                        out.applied.push(item);
                    } else {
                        out.decisions.push(item);
                    }
                } catch (e) {
                    // The open chat is generating, or the request was cut on returning to the app: next round.
                    if (e?.busy || e?.stale) { out.retry = true; continue; }
                    console.warn(LOG, 'sync', t.key, e);
                    out.errors.push(`${t.label}: ${e?.message ?? e}`);
                    if (/Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message))) break;
                }
            }
            // Chat deletion markers older than MARKER_KEEP_DAYS: once this device followed them
            // (or the chat came back, which wins anyway) they only make every sync longer.
            if (prune && !out.errors.length && !out.yielded) {
                const oldTombs = [];
                for (let i = 0; i < files.length; i++) {
                    const p = parsed[i];
                    if (!p?.tomb || !markerIsOld(files[i], prune)) continue;
                    const B = syncBase(p.t.key);
                    if (!inDropbox.has(p.t.key) && !(B?.deleted && B.rev === files[i].rev)) continue; // still waiting here
                    oldTombs.push({ f: files[i], key: p.t.key, back: inDropbox.has(p.t.key) });
                }
                if (oldTombs.length) {
                    syncProgress(`ล้างป้ายลบที่เก่ากว่า ${MARKER_KEEP_DAYS} วัน (${Math.min(oldTombs.length, prune.left)})…`, 'ล้างป้ายลบเก่า');
                    prune.chats += await pruneMarkersBatch(oldTombs, prune, ({ key, back }) => {
                        if (!back) {
                            setSyncBase(key, null);
                            try {
                                const cr = cloudRecords();
                                if (key in cr) { delete cr[key]; lsWriteJson('cab_cloud_state', cr); }
                            } catch { /* ignore */ }
                        }
                    });
                }
                if (sync.dbxCounts) { sync.dbxCounts.chatTombs -= prune.chats; sync.dbxCounts.itemTombs -= prune.items; sync.dbxCounts.total -= prune.chats + prune.items; }
                if (prune.chats + prune.items) sync.pruned = { n: (sync.pruned?.n || 0) + prune.chats + prune.items, at: Date.now() };
                if (prune.done) { d.markersPrunedAt = Date.now(); saveSettings(); }
            }
        } catch (e) {
            if (e?.stale) out.retry = true;
            else out.errors.push(String(e?.message ?? e));
        } finally {
            sync.progress = '';
        }
        // Replace earlier decisions for the chats looked at; keep untouched decisions when yielded early.
        const looked = only ? new Set([`${only.type === 'group' ? 'g' : 'c'}:${only.type === 'group' ? only.groupId : only.avatar}:${only.chatId}`])
            : out.yielded ? checkedKeys : null;
        sync.decisions = mergeSyncDecisions(sync.decisions, out.decisions, looked);
        if (!only && !out.yielded) { sync.missing = [...out.missing.entries()]; sync.noCard = [...out.noCard]; sync.orphans = out.orphans; }
        sync.applied += out.applied.length;
        if (out.itemsInvalid.length) sync.invalid = [...new Set([...(sync.invalid || []), ...out.itemsInvalid])];
        if (out.itemsApplied.length || out.itemsSent) {
            sync.items = { got: (sync.items?.got || 0) + out.itemsApplied.length, sent: (sync.items?.sent || 0) + out.itemsSent };
        }
        sync.lastAt = Date.now();
        sync.error = out.errors.join(' · ');
        renderSyncStatus();
        badgeFinish(out.applied.length + out.itemsApplied.length);
        watch.settingsSig = settingsSig(); // regex/personas it wrote are not "saved here"
        watch.cardSig = cardListSig();      // nor are the cards it imported
        // Items cut short (time limit or yielded for user action): carry on at the next check.
        if (out.itemsMore || out.yielded) watch.localDirty = true;
        // Chats or items this run couldn't finish (an error, a chat generating, a request cut on
        // returning to the app). The change cursor has moved past them, so a quiet Dropbox would
        // otherwise leave them behind until something else changed there: look again later.
        if (!only) scheduleSyncRetry(out.errors.length ? 'error' : out.retry ? 'retry' : '');
        watch.lastCheck = Date.now();
        if (out.applied.length) notifySynced('sync');
        if (cpKeysAsked) { cpKeysAsked = false; setTimeout(() => showCpKeyDialog().catch(e => console.warn(LOG, e)), 300); }
        return out;
    }, { wait: !auto });
}

function syncReport(r, { quiet = false } = {}) {
    if (!r || r.busy) return;
    const names = list => { const n = [...new Set(list.map(x => x.t.label))]; return `${n.slice(0, 4).join(', ')}${n.length > 4 ? ' …' : ''}`; };
    const updated = r.applied.filter(x => x.kind !== 'remove'), removed = r.applied.filter(x => x.kind === 'remove');
    if (updated.length) toast.ok(`อัปเดต ${updated.length} แชทจาก Dropbox: ${names(updated)}`, 'ซิงค์');
    if (removed.length) toast.info(`ลบ ${removed.length} แชทที่ถูกลบจากอีกเครื่อง: ${names(removed)} (ยังกู้ได้จากรายการ backup)`, 'ซิงค์');
    if (r.itemsApplied?.length) {
        const n = r.itemsApplied;
        toast.ok(`อัปเดตจาก Dropbox ${n.length} รายการ: ${n.slice(0, 4).join(', ')}${n.length > 4 ? ' …' : ''}`, 'ซิงค์');
    }
    const fresh = sync.decisions.filter(x => !sync.notified.has(`${x.t.key}|${x.rev}`));
    for (const x of sync.decisions) sync.notified.add(`${x.t.key}|${x.rev}`);
    // Background runs leave this to the sync badge, which stays until the choice is made.
    const badgeSays = quiet && dbxSettings().syncBadge !== false;
    if (sync.decisions.length && (fresh.length || !quiet) && !badgeSays) {
        toast.warn(`มี ${sync.decisions.length} รายการที่ต้องเลือกว่าจะใช้ฉบับไหน — แตะที่นี่`, 'ซิงค์', {
            timeOut: quiet ? 15_000 : 0, extendedTimeOut: 0, closeButton: true, onclick: () => showSyncDecisions(),
        });
    }
    if (!quiet && !r.applied.length && !r.itemsApplied?.length && !sync.decisions.length && !r.errors.length) toast.ok('ตรงกับ Dropbox แล้ว', 'ซิงค์');
    if (r.errors.length && !quiet) toast.err(r.errors.slice(0, 3).join('<br>'), 'ซิงค์');
}

/**
 * Chats in Dropbox whose character is neither here nor in Dropbox (usually deleted along with
 * the character, which deletes no chat file in Dropbox): remove them, leaving the usual
 * markers so other devices that still have them ask or follow.
 */
async function removeOrphanChats() {
    const list = sync.orphans || [];
    if (!list.length) return;
    const lines = list.slice(0, 15).map(({ t }) => `• ${t.label} — ${t.chatId}`).join('\n');
    if (!(await confirmSheet(`ลบ ${list.length} แชทนี้ออกจาก Dropbox?\n${lines}${list.length > 15 ? '\n…' : ''}\n\nเครื่องอื่นที่ยังมีตัวละครและแชทนี้จะลบตามตอนซิงค์ (ถ้าที่นั่นแก้แชทไว้ จะถามก่อน) Dropbox เก็บไฟล์ที่ลบไว้ให้กู้ได้ประมาณ 30 วัน`, { danger: true }))) return;
    const failed = [];
    const r = await withCloudLock(async () => {
        for (const { t, path } of list) {
            try { await syncDeleteEverywhere(t, { path }); } catch (e) { console.warn(LOG, 'orphan', t.key, e); failed.push(`${t.label}: ${e?.message ?? e}`); }
        }
    });
    if (r?.busy) { toast.info('กำลังส่งขึ้น Dropbox อยู่ ลองอีกครั้งในอีกสักครู่', 'ซิงค์'); return; }
    if (failed.length) toast.err(failed.slice(0, 3).join('<br>'), 'ซิงค์');
    else toast.ok(`ลบ ${list.length} แชทออกจาก Dropbox แล้ว`, 'ซิงค์');
    await syncNow();
}

/** Manual sync from the panel or a dialog. */
async function syncNow(opts = {}) {
    await flush();
    const r = await syncPull(opts);
    if (r?.busy) badgeRest();
    syncReport(r);
    if (sync.decisions.length && opts.only) showSyncDecisions();
    return r;
}

/**
 * Full automatic sync after `delay` ms. quiet: started by a change (the other device wrote to
 * Dropbox, or something was saved here) — the badge shows only if it writes into this device.
 * Otherwise (opening the app) the badge says "waiting to check" right away.
 */
function syncSoon(delay = 2000, { quiet = false } = {}) {
    if (!dbxConnected() || !dbxSettings().syncAuto) return;
    quiet = quiet && !(sync.timer && sync.soonQuiet === false); // don't downgrade a visible run already queued
    clearTimeout(sync.timer);
    sync.soonQuiet = quiet;
    if (!quiet && !badgeBusy()) setBadge('pending', '', { quiet });
    sync.timer = setTimeout(async () => {
        sync.timer = null;
        if (document.visibilityState === 'hidden') { badgeRest(); return; }
        const wait = (quiet ? 20_000 : 5_000) - (Date.now() - sync.lastAt);
        if (wait > 0) { syncSoon(wait, { quiet }); return; } // just synced: do it once the pause is over
        try {
            const r = await syncPull({ auto: true, quiet });
            if (r?.busy) {
                // An upload holds Dropbox: ask it to stop after its current chat, then try again shortly.
                if (!quiet) setBadge('pending', `รอส่งแชทขึ้น Dropbox ให้เสร็จก่อน${cloud.pending > 0 ? ` (เหลือ ${cloud.pending})` : ''}…`, { quiet });
                syncSoon(3000, { quiet });
                return;
            }
            syncReport(r, { quiet: true });
        } catch (e) {
            sync.error = String(e?.message ?? e);
            renderSyncStatus();
            setBadge('error', sync.error);
        }
    }, delay);
}

/**
 * After a sync left something unfinished: look again in RETRY_SOON_MS (a chat that was busy, a
 * request cut on returning to the app), or with errors after 1, 2, 4… up to 16 minutes.
 */
const RETRY_SOON_MS = 20_000;
function scheduleSyncRetry(why) {
    clearTimeout(sync.retryTimer);
    if (!why) { sync.retryN = 0; sync.retryAt = 0; return; }
    sync.retryN = why === 'error' ? Math.min((sync.retryN || 0) + 1, 5) : 0;
    const delay = why === 'error' ? 60_000 * 2 ** (sync.retryN - 1) : RETRY_SOON_MS;
    sync.retryAt = Date.now() + delay;
    sync.retryTimer = setTimeout(() => syncCheck(), delay + 500);
}
const syncRetryDue = () => !!sync.retryAt && Date.now() >= sync.retryAt;

/**
 * Turn remote `list_folder/continue` entries into a chat-only delta list when every remote
 * change is a chat file or chat deletion marker whose character/group is already here.
 * Returns null when any non-chat item, missing character, or ambiguous deletion is present
 * (in which case the caller runs a full syncPull).
 */
function parseDeltaChatEntries(allEntries) {
    return filterDeltaChatEntries(allEntries, {
        ownRevs: watch.ownRevs,
        ownGone: watch.ownGone,
        resolveTarget: syncTargetOf,
    });
}

/** Fast path for syncCheck: apply only the chat files / deletion markers returned by list_folder/continue. */
async function syncPullDelta(entries, { cursor, startCursor, quiet = true } = {}) {
    if (!dbxConnected()) return null;
    const d = dbxSettings();
    if (!d.syncSince) { d.syncSince = Date.now(); saveSettings(); }
    return await withCloudLock(async () => {
        const out = { applied: [], decisions: [], errors: [], itemsApplied: [], itemsInvalid: [], itemsSent: 0 };
        sync.error = '';
        setBadge('check', '', { quiet });
        const bases = syncBases();
        const todo = entries.filter(({ f, tomb, t }) => {
            const B = bases[t.key];
            if (tomb) return !(B?.deleted && B.rev === f.rev);
            return !(B && !B.deleted && B.rev === f.rev);
        });
        const looked = new Set(entries.map(x => x.t.key));
        for (const k of looked) cloud.held.delete(k);
        try {
            for (let n = 0; n < todo.length; n++) {
                const { f, tomb, t } = todo[n];
                syncProgress(`กำลังตรวจแชท ${n + 1}/${todo.length}…`, `แชท ${n + 1}/${todo.length}`);
                const waiting = sync.decisions.find(x => x.t.key === t.key && x.rev === f.rev);
                if (waiting) { out.decisions.push({ ...waiting, t }); continue; }
                try {
                    const item = tomb
                        ? await syncClassifyDeleted(f, t, { keepData: true })
                        : await syncClassify(f, t, { keepData: true });
                    if (!item) continue;
                    const prefetched = item._prefetched;
                    delete item._prefetched;
                    if (item.kind === 'push') { await syncUseLocal(item, { prefetched }); continue; }
                    if (AUTO_KINDS.includes(item.kind)) {
                        badgeApply(t.label);
                        await (item.kind === 'remove' ? syncDeleteLocal(item, { prefetched }) : syncUseRemote(item, { prefetched }));
                        out.applied.push(item);
                    } else {
                        out.decisions.push(item);
                    }
                } catch (e) {
                    if (e?.busy || e?.stale) { out.retry = true; continue; }
                    console.warn(LOG, 'delta sync', t.key, e);
                    out.errors.push(`${t.label}: ${e?.message ?? e}`);
                    if (/Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message))) break;
                }
            }
        } finally {
            sync.progress = '';
        }
        sync.decisions = [
            ...sync.decisions.filter(x => !looked.has(x.t.key)),
            ...out.decisions,
        ];
        sync.applied += out.applied.length;
        sync.lastAt = Date.now();
        sync.error = out.errors.join(' · ');
        renderSyncStatus();
        badgeFinish(out.applied.length);
        // Only advance the cursor when every delta entry settled cleanly; otherwise retry catches it.
        if (!out.errors.length && !out.retry && watch.cursor === startCursor) watch.cursor = cursor;
        scheduleSyncRetry(out.errors.length ? 'error' : out.retry ? 'retry' : '');
        watch.lastCheck = Date.now();
        if (out.applied.length) notifySynced('sync');
        return out;
    }, { wait: false });
}

/**
 * Has anything changed since the last full sync? One list_folder/continue request: if only chats
 * changed on the other device, apply just those (delta sync); otherwise run a full sync.
 * visible: returning to the app — the badge shows the (short) check.
 */
async function syncCheck({ visible = false } = {}) {
    if (!dbxConnected() || !dbxSettings().syncAuto || document.visibilityState === 'hidden') return;
    if (sync.timer || badgeBusy()) return; // a sync is queued or running anyway
    // Leaving the app starts an upload; coming back right after, look once it's done.
    if (cloud.running) { if (visible) setTimeout(() => syncCheck({ visible }), 2000); return; }
    if (visible && Date.now() - watch.lastCheck < 5_000) return;
    watch.lastCheck = Date.now();
    noteCardListChange();
    if (!watch.cursor || watch.localDirty || syncRetryDue()) { syncSoon(visible ? 300 : 0, { quiet: !visible }); return; }
    if (visible) setBadge('check', '', { quiet: false });
    const startCursor = watch.cursor;
    let changed = false, cursor = startCursor;
    const allEntries = [];
    try {
        for (;;) {
            const page = await dbxRpc('files/list_folder/continue', { cursor });
            for (const e of page.entries) {
                allEntries.push(e);
                if ((e['.tag'] === 'file' && !watch.ownRevs.has(e.rev))
                    || (e['.tag'] === 'deleted' && !watch.ownGone.has(String(e.path_lower)))) {
                    changed = true;
                }
            }
            cursor = page.cursor;
            if (!page.has_more) break;
        }
    } catch (e) {
        console.warn(LOG, 'change check', e);
        changed = true; // expired cursor or a hiccup: a full sync sorts it out
        allEntries.length = 0;
    }
    if (changed) {
        const itemsNeedFull = itemsDirty.size > 0
            || Date.now() - itemsFullAt > ITEMS_FULL_EVERY_MS
            || !!markerPrune(dbxSettings());
        const delta = !itemsNeedFull && allEntries.length ? parseDeltaChatEntries(allEntries) : null;
        if (delta && delta.length) {
            try {
                const r = await syncPullDelta(delta, { cursor, startCursor, quiet: !visible });
                if (r?.busy) {
                    if (visible) setBadge('pending', `รอส่งแชทขึ้น Dropbox ให้เสร็จก่อน${cloud.pending > 0 ? ` (เหลือ ${cloud.pending})` : ''}…`, { quiet: false });
                    syncSoon(3000, { quiet: !visible });
                    return;
                }
                syncReport(r, { quiet: true });
                return;
            } catch (e) {
                console.warn(LOG, 'delta sync failed; falling back to full sync', e);
            }
        }
        if (delta && !delta.length) {
            if (watch.cursor === startCursor) watch.cursor = cursor;
            if (visible) setBadge('done', 'ไม่มีอะไรเปลี่ยน', { ms: 1500 });
            return;
        }
        if (visible) badge.phase = 'pending'; // stays visible through the full run
        sync.lastAt = 0;
        syncSoon(0, { quiet: !visible });
        return;
    }
    if (watch.cursor === startCursor) watch.cursor = cursor;
    if (visible) setBadge('done', 'ไม่มีอะไรเปลี่ยน', { ms: 1500 });
}

/** Something was saved on this device that the full sync uploads (preset, card, lorebook…). */
// Item kinds the next sync has to compare again ('preset' 'card' 'wi' 'persona' 'qr' 'rx' 'cp').
// All of them at first, so the first sync of a session looks at everything.
const ITEM_KINDS = ['preset', 'card', 'wi', 'persona', 'qr', 'rx', 'cp'];
const itemsDirty = new Set(ITEM_KINDS);
const kindOfKey = key => (key.startsWith('p:') ? 'preset' : key.slice(0, key.indexOf(':')));
let itemsFullAt = 0;                          // last sync that compared every kind
const itemsSweepDone = new Set();             // kinds already finished in a split full sweep
const ITEMS_FULL_EVERY_MS = 30 * 60_000;      // safety net for a change no save request showed
// Deletion markers (/deleted/…) older than this are removed from Dropbox, once this device has
// followed them: a device that stays away longer may send a deleted chat or card back up.
const MARKER_KEEP_DAYS = 60;
const MARKER_PRUNE_EVERY_MS = 24 * 3600_000;
const MARKER_PRUNE_MAX = 300;                   // per run, so one sync never spends minutes on it

/**
 * Something of these kinds was saved here. A chat upload holding Dropbox doesn't hide it (only
 * a sync writing into ST does), so it is never lost; the sync then compares just those kinds.
 */
function markLocalChange(kinds = ITEM_KINDS) {
    if (cloud.lockHeld) return; // the sync's own writes
    for (const k of kinds) { itemsDirty.add(k); itemsSweepDone.delete(k); } // also without auto sync: "ซิงค์ตอนนี้" needs to know
    if (!dbxConnected() || !dbxSettings().syncAuto) return;
    markLocalChangeNow();
}

/**
 * ST saves the card every time a chat is opened (to remember the last chat), and extensions
 * write their own fields into cards. Only a change to what the sync compares is worth a sync.
 */
const cardChecks = new Map(); // avatar -> timer
function checkCardEdit(avatar) {
    if (cloud.lockHeld) return;
    if (avatar) forgetCardCache(avatar);
    if (!avatar || !dbxConnected() || dbxSettings().syncCards === false) { markLocalChange(['card']); return; }
    clearTimeout(cardChecks.get(avatar));
    cardChecks.set(avatar, setTimeout(async () => {
        cardChecks.delete(avatar);
        try {
            const B = itemBase(`card:${avatar}`);
            if (B && !B.deleted && (await serverCardHash(avatar)) === B.hash) return;
        } catch { /* can't tell: let the sync look */ }
        markLocalChange(['card']);
    }, 1500));
}

/** The card's content hash, read fresh from the server (same as localCardHash). */
async function serverCardHash(avatar) {
    const res = await stFetch('/api/characters/get', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: avatar }) });
    if (!res.ok) throw new Error(String(res.status));
    const full = await res.json();
    return cardDataHash(JSON.parse(full?.json_data ?? JSON.stringify({ data: full?.data ?? {} })));
}

/**
 * Is the card's file still on the server? false only when the server says it isn't there
 * (ST: 404; TauriTavern: 404 "Character not found"); anything else throws, so the sync looks again.
 */
async function cardOnServer(avatar) {
    const res = await stFetch('/api/characters/get', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: avatar }) });
    if (res.ok) return true;
    if (res.status === 404 || res.status === 400) return false;
    throw new Error(`อ่านการ์ด ${avatar} ไม่สำเร็จ (${res.status})`);
}

/**
 * Deleting many cards or personas at once (e.g. Bulk Manager) easily overlaps a running
 * upload, and markLocalChange drops what happens meanwhile. A deletion must not be lost,
 * so wait for the run to end and mark it then (at worst one extra, quiet sync).
 */
function markDeletion(kind) {
    if (kind) itemsDirty.add(kind);
    if (!dbxConnected() || !dbxSettings().syncAuto) return;
    if (!cloud.running) { markLocalChangeNow(); return; }
    clearTimeout(watch.deletionTimer);
    watch.deletionTimer = setTimeout(() => markDeletion(), 3000);
}

function markLocalChangeNow() {
    watch.settingsSig = settingsSig();
    watch.localDirty = true;
    clearTimeout(watch.localTimer);
    watch.localTimer = setTimeout(() => syncCheck(), 10_000); // after the last save in a burst
}

/** Does any Quick Reply set differ from what the last sync left? */
async function quickRepliesChanged() {
    if (dbxSettings().syncQuickReplies === false) return false;
    const local = await localQuickReplies();
    for (const [key, L] of local) {
        const B = itemBase(key);
        if (!B || B.deleted || (await itemHash(L)) !== B.hash) return true;
    }
    return Object.entries(itemBases()).some(([key, B]) => key.startsWith('qr:') && !B.deleted && !local.has(key));
}

/** Regex, personas and connection profiles live in settings.json, which ST saves for any setting. */
function settingsSig() {
    const c = ctx();
    return {
        rx: hash(stableJson(c.extensionSettings?.regex ?? null)),
        cp: hash(stableJson(c.extensionSettings?.connectionManager?.profiles ?? null)),
        persona: hash(stableJson({ pd: c.powerUserSettings?.persona_descriptions ?? null, pn: c.powerUserSettings?.personas ?? null })),
    };
}

/** Which cards ST lists. A card added by a request the hooks below don't see still shows here. */
function cardListSig() {
    return hash((ctx().characters || []).map(ch => ch?.avatar ?? '').sort().join('\n'));
}

function noteCardListChange() {
    const now = cardListSig();
    if (now === watch.cardSig) return;
    watch.cardSig = now;
    markLocalChange(['card']);
}

/** Watch ST's own save requests (also TauriTavern's, which go through the same fetch) and events. */
function watchLocalSaves() {
    const SAVES = [
        [/\/api\/presets\/(save|delete)\b/, 'preset'],
        [/\/api\/worldinfo\/(edit|delete|import)\b/, 'wi'],
        [/\/api\/characters\/(import|create|rename|delete|duplicate)\b/, 'card'],
        [/\/api\/avatars\/(upload|delete)\b/, 'persona'],
    ];
    const CARD_EDIT = /\/api\/characters\/(edit|edit-attribute|merge-attributes)\b/;
    const avatarOf = body => {
        if (typeof FormData !== 'undefined' && body instanceof FormData) return body.get('avatar_url');
        if (typeof body === 'string') { const j = JSON.parse(body); return j?.avatar_url ?? j?.avatar; }
        return null;
    };
    watch.settingsSig = settingsSig();
    const { eventSource, event_types: E } = ctx();
    const on = (ev, fn) => { if (E?.[ev]) eventSource.on(E[ev], fn); };
    for (const ev of ['PRESET_DELETED', 'PRESET_RENAMED']) on(ev, () => markLocalChange(['preset']));
    for (const ev of ['CHARACTER_RENAMED', 'CHARACTER_DUPLICATED']) on(ev, () => markLocalChange(['card']));
    // The old file name is gone on purpose: its card in Dropbox must not come back here.
    on('CHARACTER_RENAMED', oldAvatar => {
        const B = oldAvatar && itemBase(`card:${oldAvatar}`);
        if (B && !B.deleted) setItemBase(`card:${oldAvatar}`, { ...B, renamed: true });
    });
    on('CHARACTER_EDITED', data => checkCardEdit(data?.detail?.character?.avatar));
    on('WORLDINFO_UPDATED', () => markLocalChange(['wi']));
    for (const ev of ['PERSONA_CREATED', 'PERSONA_UPDATED', 'PERSONA_RENAMED']) on(ev, () => markLocalChange(['persona']));
    on('CHARACTER_DELETED', data => {
        const avatar = data?.character?.avatar ?? '';
        noteDeletedHere(`card:${avatar}`);
        noteCardGoing(avatar);
        markDeletion('card');
    });
    on('PERSONA_DELETED', data => { noteDeletedHere(`persona:${data?.avatarId ?? ''}`); markDeletion('persona'); });
    watch.cardSig = cardListSig();
    // `done` resolves to whether the request succeeded.
    const noteRequest = (url, body, done) => {
        try {
            // ST saving settings.json: what the sync wrote into ST's settings is now on the server.
            if (/\/api\/settings\/save\b/.test(url)) {
                const n = ++settingsSaveSeq;
                done.then(ok => { if (ok) settingsSaved(n); }).catch(() => {});
            }
            // A lorebook or preset deleted by the user (ST's editor, rename, Bulk Manager): remember it so
            // the sync passes the deletion on instead of bringing the file back from Dropbox. Recorded even
            // while a sync runs; the sync's own deletions are told apart by key.
            const delKind = /\/api\/worldinfo\/delete\b/.test(url) ? 'wi' : /\/api\/presets\/delete(-openai)?\b/.test(url) ? 'preset' : null;
            if (delKind) {
                let key = null;
                try {
                    const j = typeof body === 'string' ? JSON.parse(body) : null;
                    if (delKind === 'wi' && j?.name) key = `wi:${j.name}`;
                    const apiId = /delete-openai/.test(url) ? 'openai' : j?.apiId;
                    if (delKind === 'preset' && j?.name && PRESET_APIS.includes(apiId)) key = `p:${apiId}:${j.name}`;
                } catch { /* unreadable body */ }
                done.then(ok => {
                    if (!ok) return;
                    if (key && !selfDeletes.has(key)) noteDeletedHere(key);
                    markDeletion(delKind);
                }).catch(() => {});
                return;
            }
            // A card deleted through the API without ST's delete event (another extension calling it
            // directly): the same as the event. The sync's own deletions hold the lock.
            if (/\/api\/characters\/delete\b/.test(url) && !cloud.lockHeld) {
                let avatar = null;
                try { avatar = avatarOf(body); } catch { /* unreadable body */ }
                if (avatar) done.then(ok => { if (ok) { noteDeletedHere(`card:${avatar}`); noteCardGoing(avatar); } }).catch(() => {});
            }
            // A sync writing into ST holds the lock; its own saves need no second look.
            if (cloud.lockHeld || !/\/api\//.test(url)) return;
            const kind = SAVES.find(([re]) => re.test(url))?.[1];
            // A persona picture is read from the server: look once the upload has finished too.
            if (kind === 'persona') { markLocalChange([kind]); done.then(ok => { if (ok) markLocalChange([kind]); }).catch(() => {}); }
            else if (kind) markLocalChange([kind]);
            else if (CARD_EDIT.test(url)) {
                let avatar = null;
                try { avatar = avatarOf(body); } catch { /* unreadable body: check anyway */ }
                done.then(ok => { if (ok) checkCardEdit(avatar); }).catch(() => {});
            }
            // The Quick Reply module re-saves sets on its own (e.g. opening a chat): look at the content.
            else if (/\/api\/quick-replies\/(save|delete)\b/.test(url)) done.then(() => quickRepliesChanged()).then(c => { if (c) markLocalChange(['qr']); }).catch(() => {});
            else if (/\/api\/settings\/save\b/.test(url)) {
                const now = settingsSig(), was = watch.settingsSig;
                const kinds = ['rx', 'persona', 'cp'].filter(k => now[k] !== was?.[k]);
                if (kinds.length) markLocalChange(kinds);
            }
        } catch { /* never break ST's request */ }
    };
    const orig = window.fetch;
    window.fetch = function (input, init) {
        const p = orig.apply(this, arguments);
        try {
            const url = typeof input === 'string' ? input : input?.url ?? String(input);
            if (/\/api\//.test(url)) noteRequest(url, init?.body, p.then(r => !!r?.ok, () => false));
        } catch { /* never break ST's request */ }
        return p;
    };
    // Older SillyTavern versions (often what a host runs) create, import and edit cards with
    // jQuery.ajax, which goes through XMLHttpRequest instead of fetch.
    const XHR = window.XMLHttpRequest?.prototype;
    if (XHR) {
        const open = XHR.open, send = XHR.send;
        XHR.open = function (method, url) {
            try { this.cabUrl = String(url); } catch { /* ignore */ }
            return open.apply(this, arguments);
        };
        XHR.send = function (body) {
            try {
                if (this.cabUrl && /\/api\//.test(this.cabUrl)) {
                    const done = new Promise(res => this.addEventListener('loadend', () => res(this.status >= 200 && this.status < 300)));
                    noteRequest(this.cabUrl, body, done);
                }
            } catch { /* never break ST's request */ }
            return send.apply(this, arguments);
        };
    }
}

function renderSyncStatus() {
    if (badge.phase === 'decide') { if (sync.decisions.length) renderSyncBadge(); else setBadge('done'); }
    const dupBtn = document.getElementById('cab_sync_cpdupes');
    if (dupBtn) {
        const n = sync.cpDupes?.length || 0;
        dupBtn.hidden = !n;
        dupBtn.textContent = `Connection profile ชื่อซ้ำ (${n})`;
    }
    const keyBtn = document.getElementById('cab_sync_cpkeys');
    if (keyBtn) {
        const n = dbxConnected() ? Object.keys(cpKeysNeeded()).length : 0;
        keyBtn.hidden = !n;
        keyBtn.textContent = `ใส่ API key ให้ profile (${n})`;
    }
    const orphanBtn = document.getElementById('cab_sync_orphans');
    if (orphanBtn) {
        const n = sync.orphans?.length || 0;
        orphanBtn.hidden = !n;
        orphanBtn.textContent = `ลบแชทที่ข้ามออกจาก Dropbox (${n})`;
    }
    const el = document.getElementById('cab_sync_status');
    const btn = document.getElementById('cab_sync_decide');
    if (btn) {
        btn.hidden = !sync.decisions.length;
        btn.textContent = `เลือกฉบับ (${sync.decisions.length} รายการ)`;
    }
    if (!el) return;
    const parts = [];
    if (sync.progress) parts.push(sync.progress);
    else if (sync.lastAt) parts.push(`ซิงค์ล่าสุด ${fmtTime(sync.lastAt).slice(11, 16)}`);
    else parts.push('ยังไม่ได้ซิงค์ในรอบนี้');
    const dc = sync.dbxCounts;
    if (dc && !sync.progress) {
        const kinds = [
            `แชท ${dc.chats} ไฟล์ (ของ ${dc.chatOwners} ตัวละคร/กลุ่ม)`,
            dc.cards && `การ์ด ${dc.cards}`, dc.worlds && `lorebook ${dc.worlds}`, dc.presets && `preset ${dc.presets}`,
            dc.personas && `persona ${dc.personas}`, dc.other && `อื่น ๆ ${dc.other}`,
            (dc.chatTombs + dc.itemTombs) && `ป้ายลบ ${dc.chatTombs + dc.itemTombs}`,
        ].filter(Boolean);
        parts.push(`ใน Dropbox ${dc.total} ไฟล์: ${kinds.join(' · ')}`);
    }
    if (sync.pruned?.n) parts.push(`ล้างป้ายลบที่เก่ากว่า ${MARKER_KEEP_DAYS} วันออกจาก Dropbox แล้ว ${sync.pruned.n} ไฟล์`);
    if (sync.applied) parts.push(`อัปเดตจาก Dropbox แล้ว ${sync.applied} ครั้ง`);
    if (sync.items) parts.push(`preset/การ์ด/lorebook/persona/QR/regex/profile: รับ ${sync.items.got} ส่ง ${sync.items.sent}`);
    if (sync.invalid?.length) parts.push(`ข้ามไฟล์ใน Dropbox ที่ไม่ใช่ข้อมูลที่ใช้ได้: ${sync.invalid.slice(0, 3).join(', ')}${sync.invalid.length > 3 ? ' …' : ''}`);
    if (sync.decisions.length) parts.push(`รอเลือก ${sync.decisions.length} รายการ`);
    if (sync.missing.length) {
        const n = sync.missing.reduce((a, [, k]) => a + k, 0);
        parts.push(`ข้าม ${n} แชทเพราะไม่มีตัวละคร/กลุ่มนี้ในเครื่องนี้ (${sync.missing.slice(0, 5).map(([l]) => l).join(', ')}${sync.missing.length > 5 ? ' …' : ''})`);
        const noCard = sync.noCard || [];
        if (noCard.length) {
            parts.push(`การ์ดของ ${noCard.slice(0, 5).join(', ')}${noCard.length > 5 ? ' …' : ''} ยังไม่มีใน Dropbox — เปิด ST เครื่องที่มีการ์ดแล้วกด ซิงค์ตอนนี้ ที่นั่น`);
        } else if (dbxSettings().syncCards !== false) {
            parts.push('การ์ดอยู่ใน Dropbox แล้ว จะตามมาในรอบถัดไป');
        }
    }
    if (sync.error) parts.push(`⚠ ${sync.error}`);
    el.textContent = parts.join(' · ');
}

function syncProgress(text, short) {
    sync.progress = text;
    renderSyncStatus();
    if (badgeBusy()) { badge.detail = short; renderSyncBadge(); }
}

// ---------------------------------------------------------------- sync badge
//
// A pill at the top of the screen, on every page (not only inside a chat), so the user
// knows to wait before opening a chat:
//   ◌ รอตรวจเช็คข้อมูล…    app just opened / came back; the check starts in a moment
//   ◌ กำลังตรวจเช็คข้อมูล… comparing with Dropbox (nothing written yet)
//   ◌ กำลังซิงค์…          writing something from the other device into this one
//   ✓ ซิงค์เรียบร้อย       disappears after a few seconds
//   ⚠ รอเลือก N รายการ     stays; tap to choose
//   ✗ ซิงค์ไม่สำเร็จ       stays until the next good run; tap for details

const badge = { phase: 'idle', text: '', detail: '', quiet: false, revealed: false, changed: false, timer: null };
const BADGE_BUSY = ['pending', 'check', 'apply'];
const badgeBusy = () => BADGE_BUSY.includes(badge.phase);

function setBadge(phase, text = '', { quiet = badge.quiet, ms = 4000 } = {}) {
    const wasBusy = badgeBusy();
    badge.phase = phase;
    badge.text = text;
    clearTimeout(badge.timer);
    if (BADGE_BUSY.includes(phase)) {
        if (!wasBusy) { badge.changed = false; badge.detail = ''; badge.quiet = quiet; badge.revealed = false; }
        if (!quiet) badge.quiet = false;
        if (phase !== 'check') badge.detail = '';
        // A background sync shows only once it writes something into this device.
        if (!badge.quiet || phase === 'apply') badge.revealed = true;
    } else if (phase === 'done') badge.timer = setTimeout(() => setBadge('idle'), ms);
    renderSyncBadge();
}

function badgeApply(label) {
    badge.changed = true;
    setBadge('apply', label);
}

/** End of a sync run: done, waiting for choices, or failed. */
function badgeFinish(changed) {
    if (sync.error) setBadge('error', sync.error);
    else if (sync.decisions.length) setBadge('decide');
    else if (badge.quiet && !badge.revealed && !changed) setBadge('idle');
    else setBadge('done', changed ? `อัปเดต ${changed} รายการ` : '');
}

/** Nothing ran after all: go back to what the last run left (choices or an error stay). */
function badgeRest() {
    if (!badgeBusy()) return;
    if (sync.error) setBadge('error', sync.error);
    else if (sync.decisions.length) setBadge('decide');
    else setBadge('idle');
}

function renderSyncBadge() {
    let el = document.getElementById('cab_syncbadge');
    // A background check not shown (yet) leaves what was there: pending choices, or nothing.
    const phase = badgeBusy() && !badge.revealed ? (sync.decisions.length ? 'decide' : 'idle') : badge.phase;
    const show = dbxConnected() && dbxSettings().syncBadge !== false && phase !== 'idle'
        && !(phase === 'decide' && !sync.decisions.length);
    if (!show) { if (el) el.hidden = true; return; }
    if (!el) {
        el = document.createElement('div');
        el.id = 'cab_syncbadge';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.tabIndex = 0;
        el.addEventListener('click', onBadgeTap);
        el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onBadgeTap(); } });
        document.body.appendChild(el);
    }
    const size = clamp(Number(settings().indicatorFontSize) || DEFAULTS.indicatorFontSize, 8, 40);
    el.style.setProperty('--cab-font-size', `${size}px`);
    const n = sync.decisions.length;
    const view = {
        pending: { icon: 'spin', main: badge.text || 'รอตรวจเช็คข้อมูลกับ Dropbox…', sub: 'รอสักครู่ก่อนเปิดแชท' },
        check: { icon: 'spin', main: `กำลังตรวจเช็คข้อมูล…${badge.detail ? ` (${badge.detail})` : ''}`, sub: 'รอสักครู่ก่อนเปิดแชท' },
        apply: { icon: 'spin', main: 'กำลังซิงค์…', sub: badge.text },
        done: { icon: '✓', main: 'ซิงค์เรียบร้อย', sub: badge.text },
        decide: { icon: '⚠', main: `รอเลือก ${n} รายการ`, sub: 'แตะเพื่อเลือกว่าจะใช้ฉบับไหน' },
        error: { icon: '✗', main: 'ซิงค์ไม่สำเร็จ', sub: 'แตะเพื่อดูสาเหตุและลองใหม่' },
    }[phase];
    const icon = document.createElement('span');
    icon.className = 'cab_badge_icon';
    if (view.icon === 'spin') icon.classList.add('cab_spin'); else icon.textContent = view.icon;
    const text = document.createElement('span');
    text.className = 'cab_badge_text';
    const main = document.createElement('span');
    main.className = 'cab_badge_main';
    main.textContent = view.main;
    text.append(main);
    if (view.sub) {
        const sub = document.createElement('span');
        sub.className = 'cab_badge_sub';
        sub.textContent = view.sub;
        text.append(sub);
    }
    el.replaceChildren(icon, text);
    el.dataset.phase = phase;
    el.title = phase === 'error' ? sync.error : `${view.main}${view.sub ? `\n${view.sub}` : ''}`;
    el.hidden = false;
}

function onBadgeTap() {
    if (badge.phase === 'decide' || (badgeBusy() && !badge.revealed)) showSyncDecisions();
    else if (badge.phase === 'error') {
        toast.err(`${sync.error || 'ไม่ทราบสาเหตุ'}<br>กำลังลองใหม่…`, 'ซิงค์');
        syncNow().catch(e => { sync.error = String(e?.message ?? e); renderSyncStatus(); setBadge('error', sync.error); });
    } else if (badgeBusy()) toast.info('กำลังเทียบข้อมูลกับ Dropbox — รอให้ขึ้น ✓ ซิงค์เรียบร้อย ก่อนค่อยเปิดแชท', 'ซิงค์');
    else setBadge('idle');
}

const SYNC_KIND = {
    conflict: { title: 'แก้ทั้งสองฝั่ง', why: 'แชทนี้มีการเปลี่ยนทั้งในเครื่องนี้และจากอีกเครื่อง หลังจากซิงค์กันครั้งล่าสุด' },
    shorter: { title: 'ฉบับ Dropbox สั้นกว่ามาก', why: 'อีกเครื่องลบข้อความออกไปเยอะ — ถ้าไม่ได้ตั้งใจลบ ให้ใช้ฉบับในเครื่อง' },
    gone: { title: 'แชทนี้ถูกลบในเครื่องนี้', why: 'เคยซิงค์แชทนี้แล้ว แต่ตอนนี้ไม่มีในเซิร์ฟเวอร์นี้ (ลบหรือเปลี่ยนชื่อ)' },
    new: { title: 'มีบน Dropbox แต่ไม่มีในเครื่องนี้', why: 'แชทที่สร้างจากเครื่องอื่นก่อนเริ่มใช้การซิงค์ที่นี่ หรือเคยลบไปแล้ว' },
    deleted: { title: 'ถูกลบที่อีกเครื่อง', why: 'อีกเครื่องลบแชทนี้แล้ว แต่ที่นี่มีการแก้หลังซิงค์ครั้งล่าสุด หรือเปิดแชทนี้อยู่' },
    itemdel: { title: 'ถูกลบที่อีกเครื่อง', why: 'อีกเครื่องลบไปแล้ว เลือกว่าจะลบในเครื่องนี้ด้วยหรือเก็บไว้ (การ์ด persona และ preset ที่เลือกใช้อยู่ จะไม่ถูกลบในเครื่องนี้โดยไม่ถามก่อน)' },
    itemback: { title: 'ถูกส่งกลับขึ้น Dropbox หลังลบในเครื่องนี้', why: 'ลบในเครื่องนี้ไปแล้ว แต่อีกเครื่องส่งกลับขึ้นมาใหม่ (มักเป็นเครื่องที่ยังไม่รู้ว่าถูกลบ หรือใช้ส่วนเสริมนี้รุ่นเก่า) จะไม่ดึงกลับมาเองจนกว่าจะเลือก' },
    item: { title: 'แก้ทั้งสองฝั่ง', why: 'แก้ทั้งในเครื่องนี้และจากอีกเครื่อง หลังจากซิงค์กันครั้งล่าสุด (หรือเพิ่งเริ่มซิงค์และสองฝั่งไม่ตรงกัน)' },
};

function showSyncDecisions() {
    if (!sync.decisions.length) { toast.info('ไม่มีแชทที่ต้องเลือก', 'ซิงค์'); return; }
    const { wrap } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>ซิงค์ — เลือกฉบับที่จะใช้</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_sync_err" id="cab_sync_err" role="alert" hidden></div>
            <div class="cab_list" id="cab_sync_list"></div>
            <div class="cab_foot" id="cab_sync_foot"></div>
        </div>`);
    const errEl = wrap.querySelector('#cab_sync_err');
    const showErr = msg => {
        if (!errEl) return;
        const text = String(msg ?? '').trim();
        errEl.textContent = text;
        errEl.hidden = !text;
    };
    const clearErr = () => showErr('');
    let busy = false;
    const act = (btn, { confirm = null, work, label = '' }) => async () => {
        if (busy) return;
        clearErr();
        if (confirm) {
            busy = true;
            let ok = false;
            try { ok = await confirm(); } catch (e) { console.error(LOG, e); const msg = String(e?.message ?? e); showErr(msg); toast.err(msg, 'ซิงค์'); }
            if (!ok) { busy = false; return; }
        } else {
            busy = true;
        }
        wrap.querySelectorAll('[data-a], [data-bulk]').forEach(b => b.classList.add('disabled'));
        if (cloud.running) btn.textContent = 'รอซิงค์รอบก่อน…';
        let lockRes;
        try {
            lockRes = await withCloudLock(async () => {
                if (label) btn.textContent = label;
                return await work();
            }, { wait: true });
            if (lockRes?.busy) {
                const msg = 'กำลังซิงค์กับ Dropbox อยู่ — รอสักครู่แล้วลองใหม่อีกครั้ง';
                showErr(msg);
                toast.warn(msg, 'ซิงค์');
            }
        } catch (e) { console.error(LOG, e); const msg = String(e?.message ?? e); showErr(msg); toast.err(msg, 'ซิงค์'); }
        if (!lockRes?.busy) notifySynced('decision'); // a chat written or created here: lists elsewhere refresh
        busy = false;
        renderSyncStatus();
        if (document.getElementById('cab_modal') !== wrap) return;
        if (!sync.decisions.length) { wrap._cabClose(); toast.ok('เรียบร้อย', 'ซิงค์'); return; }
        render();
    };
    const done = item => { sync.decisions = removeDecision(sync.decisions, item); };
    const isDbxStop = e => /Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message));

    function render() {
        const items = sync.decisions;
        wrap.querySelector('#cab_sync_list').innerHTML = items.map((x, i) => {
            const k = SYNC_KIND[x.kind] ?? SYNC_KIND.conflict;
            if (x.kind === 'itemdel') {
                const presetInUse = isPresetInUse(x.item);
                const solePreset = presetInUse && !fallbackPresetFor(x.item.apiId, x.item.name);
                const inUseNote = solePreset
                    ? 'กำลังเลือกใช้อยู่ในเครื่องนี้ (เป็น preset เดียวที่เหลืออยู่ — สร้าง preset อื่นก่อนจึงจะลบได้)'
                    : 'กำลังเลือกใช้อยู่ในเครื่องนี้';
                return `
            <section class="cab_problem">
                <h4>${escapeHtml(x.t.label)}</h4>
                <p><b>${escapeHtml(k.title)}</b> · ${escapeHtml(k.why)}</p>
                ${presetInUse ? `<p class="cab_inuse">${inUseNote}</p>` : ''}
                <div class="cab_buttons">
                    <div class="menu_button cab_primary" data-i="${i}" data-a="idellocal">ลบในเครื่องนี้ด้วย</div>
                    <div class="menu_button" data-i="${i}" data-a="ikeep">เก็บไว้ (ส่งกลับขึ้น Dropbox)</div>
                </div>
            </section>`;
            }
            if (x.kind === 'itemback') {
                return `
            <section class="cab_problem">
                <h4>${escapeHtml(x.t.label)}</h4>
                <p><b>${escapeHtml(k.title)}</b> · ${escapeHtml(k.why)}</p>
                ${x.when ? `<p>ฉบับ Dropbox ส่งขึ้นเมื่อ ${fmtTime(x.when)}</p>` : ''}
                <div class="cab_buttons">
                    <div class="menu_button cab_primary" data-i="${i}" data-a="bdel">ลบทุกเครื่อง</div>
                    <div class="menu_button" data-i="${i}" data-a="bget">นำกลับมาในเครื่องนี้</div>
                </div>
            </section>`;
            }
            if (x.kind === 'item') {
                const btnsI = [['iremote', 'ใช้ฉบับ Dropbox', true], ['ilocal', 'ใช้ฉบับในเครื่อง'], ...(x.entry.type === 'preset' ? [['iboth', 'เก็บทั้งคู่']] : [])];
                return `
            <section class="cab_problem">
                <h4>${escapeHtml(x.t.label)}</h4>
                <p><b>${escapeHtml(k.title)}</b> · ${escapeHtml(k.why)}</p>
                ${x.when ? `<p>ฉบับ Dropbox ส่งขึ้นเมื่อ ${fmtTime(x.when)}</p>` : ''}
                ${x.diff ? `<p class="cab_changes">ต่างกันที่: ${escapeHtml(x.diff.length ? x.diff.join(' · ') : 'รูป')}</p>` : ''}
                <div class="cab_buttons">${btnsI.map(([a, label, primary]) =>
                    `<div class="menu_button${primary ? ' cab_primary' : ''}" data-i="${i}" data-a="${a}">${escapeHtml(label)}</div>`).join('')}</div>
            </section>`;
            }
            const diff = x.local.count && !['gone', 'deleted'].includes(x.kind)
                ? describeChanges({ head: '', msgs: x.local.keys }, { head: '', msgs: x.remote.keys }).join(' · ') : '';
            const btns = x.kind === 'new' ? [['remote', 'สร้างแชทนี้', true], ['purge', 'ลบทุกเครื่อง'], ['skip', 'ข้าม']]
                : x.kind === 'gone' ? [['purge', 'ลบทุกเครื่อง', true], ['remote', 'สร้างกลับมา'], ['skip', 'ข้าม']]
                : x.kind === 'deleted' ? [['dellocal', 'ลบในเครื่องนี้ด้วย', true], ['keep', 'เก็บไว้ (ส่งกลับขึ้น Dropbox)']]
                : [['remote', 'ใช้ฉบับ Dropbox', x.kind === 'conflict'], ['local', 'ใช้ฉบับในเครื่อง', x.kind === 'shorter'], ['both', 'เก็บทั้งคู่']];
            return `
            <section class="cab_problem">
                <h4>${escapeHtml(x.t.label)} — ${escapeHtml(x.t.chatId)}</h4>
                <p><b>${escapeHtml(k.title)}</b> · ${escapeHtml(k.why)}</p>
                <p>ในเครื่อง ${x.local.count ? `${x.local.count} ข้อความ` : 'ไม่มี'} · ${x.kind === 'deleted' ? `ลบที่อีกเครื่องเมื่อ ${x.when ? fmtTime(x.when) : '?'}` : `Dropbox ${x.remote.count} ข้อความ${x.when ? ` (ส่งขึ้นเมื่อ ${fmtTime(x.when)})` : ''}`}</p>
                ${diff ? `<p class="cab_changes" title="ฉบับ Dropbox เทียบกับฉบับในเครื่อง">ฉบับ Dropbox: ${escapeHtml(diff)}</p>` : ''}
                <div class="cab_buttons">${btns.map(([a, label, primary]) =>
                    `<div class="menu_button${primary ? ' cab_primary' : ''}" data-i="${i}" data-a="${a}">${escapeHtml(label)}</div>`).join('')}</div>
            </section>`;
        }).join('');
        const nNew = items.filter(x => x.kind === 'new').length;
        const nGone = items.filter(x => x.kind === 'gone').length;
        const nDel = items.filter(x => x.kind === 'itemdel').length;
        const nBack = items.filter(x => x.kind === 'itemback').length;
        const bulk = [
            nBack > 1 && `<div class="menu_button" data-bulk="bdelall">ลบทุกเครื่องทั้งหมด: ที่ถูกส่งกลับขึ้นมาหลังลบ (${nBack})</div>`,
            nBack > 1 && `<div class="menu_button" data-bulk="bgetall">นำกลับมาทั้งหมด: ที่ถูกส่งกลับขึ้นมาหลังลบ (${nBack})</div>`,
            nDel > 1 && `<div class="menu_button" data-bulk="ikeepall">เก็บไว้ทั้งหมด: ที่ถูกลบที่อีกเครื่อง (${nDel})</div>`,
            nDel > 1 && `<div class="menu_button" data-bulk="idelall">ลบในเครื่องนี้ทั้งหมด: ที่ถูกลบที่อีกเครื่อง (${nDel})</div>`,
            nNew > 1 && `<div class="menu_button" data-bulk="create">สร้างที่มีบน Dropbox ทั้งหมด (${nNew})</div>`,
            nNew + nGone > 1 && `<div class="menu_button" data-bulk="purge">ลบทุกเครื่อง: แชทที่ไม่มีในเครื่องนี้ทั้งหมด (${nNew + nGone})</div>`,
            nNew > 1 && `<div class="menu_button" data-bulk="skip">ข้ามทั้งหมด (${nNew})</div>`,
        ].filter(Boolean);
        wrap.querySelector('#cab_sync_foot').innerHTML = `<small>ก่อนเขียนทับหรือลบแชทในเครื่อง ระบบเก็บฉบับเดิมไว้ในรายการ backup · "เก็บทั้งคู่" สร้างฉบับ Dropbox เป็นไฟล์แชทใหม่ · "ลบทุกเครื่อง" ลบไฟล์ออกจาก Dropbox และเครื่องอื่นจะลบตาม (Dropbox เก็บไฟล์ที่ลบไว้ให้กู้ได้ประมาณ 30 วัน)</small>`
            + (bulk.length ? `<div class="cab_buttons">${bulk.join('')}</div>` : '');

        wrap.querySelectorAll('[data-a]').forEach(btn => {
            const item = items[Number(btn.dataset.i)];
            const a = btn.dataset.a;
            const confirm = a === 'idellocal' ? async () => {
                let msg = `ลบ "${item.t.label}" ในเครื่องนี้ด้วย?`;
                if (item.item?.type === 'preset' && await inUseHere(item.item)) {
                    const fb = fallbackPresetFor(item.item.apiId, item.item.name);
                    if (!fb) throw solePresetErr(item.item.name);
                    msg += `\n\npreset นี้กำลังเลือกใช้อยู่ในเครื่องนี้ — ระบบจะสลับไปใช้ "${fb.name}" ก่อนแล้วจึงลบ`;
                }
                return await confirmSheet(msg, { danger: true });
            }
                : a === 'iremote' ? () => confirmSheet(`ใช้ฉบับ Dropbox แทน "${item.t.label}" ในเครื่องนี้?`, { okLabel: 'ใช้ฉบับ Dropbox' })
                : a === 'ilocal' ? () => confirmSheet(`ส่งฉบับในเครื่องของ "${item.t.label}" ทับใน Dropbox?\nเครื่องอื่นจะได้ฉบับนี้ตอนซิงค์ครั้งถัดไป`, { okLabel: 'ส่งทับ' })
                : a === 'remote' && item.local.count ? () => confirmSheet(`เขียนฉบับ Dropbox (${item.remote.count} ข้อความ) ทับแชท "${item.t.chatId}" ในเครื่องนี้ (${item.local.count} ข้อความ)?\nฉบับในเครื่องจะเก็บไว้ในรายการ backup`, { okLabel: 'ใช้ฉบับ Dropbox' })
                : a === 'local' ? () => confirmSheet(`ส่งฉบับในเครื่อง (${item.local.count} ข้อความ) ทับไฟล์บน Dropbox?\nเครื่องอื่นจะได้ฉบับนี้ตอนซิงค์ครั้งถัดไป (Dropbox เก็บเวอร์ชันเดิมไว้ประมาณ 30 วัน)`, { okLabel: 'ส่งทับ' })
                : a === 'purge' ? () => confirmSheet(`ลบแชท "${item.t.chatId}" ออกจาก Dropbox?\nเครื่องอื่นจะลบตามตอนซิงค์ (ถ้าที่นั่นไม่ได้แก้แชทนี้ ถ้าแก้จะถามก่อน)`, { danger: true })
                : a === 'dellocal' ? () => confirmSheet(`ลบแชท "${item.t.chatId}" (${item.local.count} ข้อความ) ในเครื่องนี้ด้วย?\nฉบับนี้จะเก็บไว้ในรายการ backup`, { danger: true })
                : null;
            const label = ['bdel', 'idellocal', 'purge', 'dellocal'].includes(a) ? 'กำลังลบ…'
                : a === 'skip' ? '' : 'กำลังดำเนินการ…';
            btn.addEventListener('click', act(btn, {
                confirm,
                label,
                work: async () => {
                    if (a === 'bdel') {
                        await deleteItemEverywhere({ ...item.entry, key: item.t.key });
                        forgetDeletedHere(item.t.key);
                    } else if (a === 'bget') {
                        await resolveItem(item, 'remote');
                        forgetDeletedHere(item.t.key);
                    } else if (a === 'idellocal') {
                        const fresh = await localItemForDelete(item.item, item.t.key);
                        if (fresh) {
                            await deleteItemLocally(fresh, { switchIfInUse: true });
                            setItemBaseWritten(item.t.key, { deleted: true, rev: item.rev, byUser: true });
                        } else {
                            setItemBase(item.t.key, { deleted: true, rev: item.rev, byUser: true });
                        }
                    } else if (a === 'ikeep') {
                        const fresh = (await localItemsOf(item.item.type)).get(item.t.key);
                        if (!fresh) throw new Error('ไม่มีในเครื่องนี้แล้ว');
                        await keepDeletedItem(fresh);
                    } else if (a === 'iremote') {
                        await resolveItem(item, 'remote');
                    } else if (a === 'ilocal') {
                        await resolveItem(item, 'local');
                    } else if (a === 'iboth') {
                        const copy = await resolveItem(item, 'both');
                        toast.ok(`บันทึกฉบับ Dropbox เป็น preset "${copy}" แล้ว`, 'ซิงค์');
                    } else if (a === 'remote') {
                        await syncUseRemote(item);
                    } else if (a === 'local') {
                        await syncUseLocal(item);
                    } else if (a === 'both') {
                        const copy = await syncKeepBoth(item);
                        toast.ok(`บันทึกฉบับ Dropbox เป็นแชท "${copy.chatId}"`, 'ซิงค์');
                    } else if (a === 'purge') {
                        await syncDeleteEverywhere(item.t);
                    } else if (a === 'dellocal') {
                        await syncDeleteLocal(item);
                    } else if (a === 'keep') {
                        await syncKeepDeleted(item);
                    } else {
                        syncSkip(item);
                    }
                    done(item);
                },
            }));
        });
        wrap.querySelectorAll('[data-bulk]').forEach(btn => {
            const bulkKind = btn.dataset.bulk;
            let picked = [];
            const confirm = async () => {
                if (bulkKind === 'bdelall' || bulkKind === 'bgetall') {
                    picked = sync.decisions.filter(x => x.kind === 'itemback');
                    if (!picked.length) return false;
                    if (bulkKind === 'bdelall') return true;
                    return await confirmSheet(`นำ ${picked.length} รายการนี้กลับมาในเครื่องนี้?\n${picked.map(x => x.t.label).join('\n')}`, { okLabel: 'นำกลับมา' });
                }
                if (bulkKind === 'ikeepall' || bulkKind === 'idelall') {
                    picked = sync.decisions.filter(x => x.kind === 'itemdel');
                    if (!picked.length) return false;
                    if (bulkKind === 'ikeepall') return true;
                    const note = picked.some(x => isPresetInUse(x.item)) ? '\n\n(preset ที่กำลังเลือกใช้อยู่จะถูกสลับไปใช้ preset อื่นก่อนลบ)' : '';
                    return await confirmSheet(`ลบ ${picked.length} รายการนี้ในเครื่องนี้ด้วย?\n${picked.map(x => x.t.label).join('\n')}${note}`, { danger: true });
                }
                if (bulkKind === 'purge') {
                    picked = sync.decisions.filter(x => x.kind === 'new' || x.kind === 'gone');
                    if (!picked.length) return false;
                    return await confirmSheet(`ลบ ${picked.length} แชทที่ไม่มีในเครื่องนี้ ออกจาก Dropbox?\nเครื่องอื่นจะลบตามตอนซิงค์ (ถ้าที่นั่นไม่ได้แก้แชทนั้น ถ้าแก้จะถามก่อน)`, { danger: true });
                }
                picked = sync.decisions.filter(x => x.kind === 'new');
                if (!picked.length) return false;
                if (bulkKind === 'skip') return true;
                return await confirmSheet(`สร้าง ${picked.length} แชทจาก Dropbox ในเครื่องนี้?`, { okLabel: 'สร้างแชท' });
            };
            btn.addEventListener('click', act(btn, {
                confirm,
                work: async () => {
                    const errors = [];
                    if (bulkKind === 'bdelall' || bulkKind === 'bgetall') {
                        const del = bulkKind === 'bdelall';
                        for (let i = 0; i < picked.length; i++) {
                            btn.textContent = `${del ? 'กำลังลบ' : 'กำลังนำกลับมา'} ${i + 1}/${picked.length}…`;
                            const x = picked[i];
                            try {
                                if (del) await deleteItemEverywhere({ ...x.entry, key: x.t.key });
                                else await resolveItem(x, 'remote');
                                forgetDeletedHere(x.t.key);
                                done(x);
                            } catch (e) {
                                console.warn(LOG, bulkKind, x.t.key, e);
                                errors.push(`${x.t.label}: ${e?.message ?? e}`);
                                if (isDbxStop(e)) break;
                            }
                        }
                    } else if (bulkKind === 'ikeepall' || bulkKind === 'idelall') {
                        const del = bulkKind === 'idelall';
                        const localByType = new Map();
                        let deletedCards = false, deletedPersonas = false;
                        try {
                            for (let i = 0; i < picked.length; i++) {
                                btn.textContent = `${del ? 'กำลังลบ' : 'กำลังเก็บ'} ${i + 1}/${picked.length}…`;
                                const x = picked[i];
                                try {
                                    if (del) {
                                        const fresh = await localItemForDelete(x.item, x.t.key);
                                        if (fresh) {
                                            await deleteItemLocally(fresh, { refresh: false, switchIfInUse: true });
                                            if (fresh.type === 'card') deletedCards = true;
                                            if (fresh.type === 'persona') deletedPersonas = true;
                                            setItemBaseWritten(x.t.key, { deleted: true, rev: x.rev, byUser: true });
                                        } else {
                                            setItemBase(x.t.key, { deleted: true, rev: x.rev, byUser: true });
                                        }
                                    } else {
                                        const type = x.item.type;
                                        if (!localByType.has(type)) localByType.set(type, await localItemsOf(type));
                                        const fresh = localByType.get(type).get(x.t.key);
                                        if (fresh) await keepDeletedItem(fresh);
                                    }
                                    done(x);
                                } catch (e) {
                                    console.warn(LOG, bulkKind, x.t.key, e);
                                    errors.push(`${x.t.label}: ${e?.message ?? e}`);
                                    if (!del && isDbxStop(e)) break;
                                }
                            }
                        } finally {
                            if (deletedCards) { try { await ctx().getCharacters?.(); } catch (e) { console.warn(LOG, e); } }
                            if (deletedPersonas) { try { await (await stPersonas())?.getUserAvatars?.(true); } catch (e) { console.warn(LOG, e); } }
                        }
                    } else if (bulkKind === 'purge') {
                        for (let i = 0; i < picked.length; i++) {
                            btn.textContent = `กำลังลบ ${i + 1}/${picked.length}…`;
                            const x = picked[i];
                            try {
                                await syncDeleteEverywhere(x.t);
                                done(x);
                            } catch (e) {
                                console.warn(LOG, 'purge', x.t.key, e);
                                errors.push(`${x.t.label} — ${x.t.chatId}: ${e?.message ?? e}`);
                                if (isDbxStop(e)) break;
                            }
                        }
                    } else if (bulkKind === 'skip') {
                        picked.forEach(x => { syncSkip(x); done(x); });
                    } else {
                        for (let i = 0; i < picked.length; i++) {
                            btn.textContent = `กำลังสร้าง ${i + 1}/${picked.length}…`;
                            const x = picked[i];
                            try {
                                await syncUseRemote(x);
                                done(x);
                            } catch (e) {
                                console.warn(LOG, 'create', x.t.key, e);
                                errors.push(`${x.t.label} — ${x.t.chatId}: ${e?.message ?? e}`);
                                if (isDbxStop(e)) break;
                            }
                        }
                    }
                    if (errors.length) throw new Error(errors.slice(0, 3).join('\n'));
                },
            }));
        });
    }
    render();
}

// ---------------------------------------------------------------- presets & character cards
//
// Synced the same way as chats, one file per item:
//   /presets/<api>/<name>.json   a preset file, as SillyTavern stores it
//   /cards/<avatar>.png          the character card as "Export PNG" makes it
// Each browser remembers, per item, the Dropbox revision and content hash it last
// matched. A side that changed alone wins; changes on both sides are the user's call.
// Cards keep the same avatar file name everywhere, so their chats still match up.

const PRESET_APIS = ['openai', 'textgenerationwebui', 'kobold', 'novel', 'instruct', 'context', 'sysprompt', 'reasoning'];
const PRESET_LABEL = {
    openai: 'Chat Completion', textgenerationwebui: 'Text Completion', kobold: 'KoboldAI', novel: 'NovelAI',
    instruct: 'Instruct', context: 'Context', sysprompt: 'System Prompt', reasoning: 'Reasoning',
};
const presetHashCache = new WeakMap(); // preset object -> hash
const cardHashCache = new Map();       // avatar -> { fp, hash }
// Persona file -> { fp, h }: the picture's hash, kept while the server says the file is the same.
const personaImgCache = new Map();
let itemCacheLoaded = false;
const itemCacheDirty = new Map();      // cache key -> { k, fp, h } | null (delete)

async function hydrateItemCaches() {
    if (itemCacheLoaded) return;
    itemCacheLoaded = true;
    try {
        for (const r of await dbAllCache()) {
            if (!r?.k || itemCacheDirty.has(r.k)) continue;
            if (r.k.startsWith('card:')) {
                const avatar = r.k.slice(5);
                if (!cardHashCache.has(avatar) && r.fp && r.h) cardHashCache.set(avatar, { fp: r.fp, hash: r.h });
            } else if (r.k.startsWith('pimg:')) {
                const id = r.k.slice(5);
                if (!personaImgCache.has(id) && r.fp) personaImgCache.set(id, { fp: r.fp, h: r.h ?? null });
            }
        }
    } catch { /* IDB unavailable: keep in-memory cache */ }
}

async function flushItemCaches() {
    if (!itemCacheDirty.size) return;
    const puts = [], dels = [];
    for (const [k, v] of itemCacheDirty) {
        if (v) puts.push(v); else dels.push(k);
    }
    itemCacheDirty.clear();
    try {
        if (puts.length) await dbPutCacheMany(puts);
        if (dels.length) await dbDeleteCache(dels);
    } catch { /* non-fatal cache persistence error */ }
}

function rememberCardCache(avatar, fp, h, persist = true) {
    if (!avatar || !fp || !h) return;
    const prev = cardHashCache.get(avatar);
    cardHashCache.set(avatar, { fp, hash: h });
    if (persist && (!prev || prev.fp !== fp || prev.hash !== h)) {
        itemCacheDirty.set(`card:${avatar}`, { k: `card:${avatar}`, fp, h });
    }
}
function forgetCardCache(avatar) {
    if (!avatar) return;
    const a = String(avatar);
    cardHashCache.delete(a);
    itemCacheDirty.set(`card:${a}`, null);
}
function rememberPersonaImgCache(id, fp, h) {
    if (!id) return;
    const prev = personaImgCache.get(id);
    personaImgCache.set(id, { fp, h });
    if (fp && fp !== '||' && (!prev || prev.fp !== fp || prev.h !== h)) {
        itemCacheDirty.set(`pimg:${id}`, { k: `pimg:${id}`, fp, h: h ?? null });
    }
}
function forgetPersonaImgCache(id) {
    if (!id) return;
    const s = String(id);
    personaImgCache.delete(s);
    itemCacheDirty.set(`pimg:${s}`, null);
}

function itemStoreKey() { return `cab_item_base:${dbxSettings().appKey || ''}`; }
function itemBases() {
    return lsReadJson(itemStoreKey(), () => ({}));
}
function itemBase(key) { return itemBases()[key] || null; }
function setItemBase(key, rec) {
    try {
        const all = itemBases();
        if (rec) all[key] = rec; else delete all[key];
        lsWriteJson(itemStoreKey(), all);
    } catch { /* storage unavailable: items just get compared again */ }
}

// Personas, regex scripts and connection profiles live in ST's settings.json, which ST writes
// about a second after a change (debounced), and not at all when the app is closed or put away
// first (iOS). A match recorded before that write reached the server made, after a reload, the
// older copy still on the server look like an edit made here: it was sent over the newer one
// (a persona's pronouns flipping back and forth, conflicts nobody caused). Such a match stays
// provisional until a settings save that started after it succeeds; one whose save never came
// is put back, on the next load, to the match before it, so the item is compared again.
const SETTINGS_KINDS = new Set(['persona', 'rx', 'cp']);
const unsavedHere = new Set(); // keys written this page load whose settings save hasn't been seen
let settingsSaveSeq = 0;       // settings save requests started this page load
function unsavedStoreKey() { return `cab_item_unsaved:${dbxSettings().appKey || ''}`; }
function unsavedItems() {
    try { return JSON.parse(localStorage.getItem(unsavedStoreKey()) || '{}') || {}; } catch { return {}; }
}
function setUnsavedItems(all) {
    try {
        if (Object.keys(all).length) localStorage.setItem(unsavedStoreKey(), JSON.stringify(all));
        else localStorage.removeItem(unsavedStoreKey());
    } catch { /* storage unavailable */ }
}

/** Record a match after writing an item into ST (or sending it from ST's memory). */
function setItemBaseWritten(key, rec) {
    if (SETTINGS_KINDS.has(kindOfKey(key))) {
        const all = unsavedItems();
        // The match before the first unsaved write is what the server's copy still matches.
        all[key] = { prev: key in all ? all[key].prev : itemBase(key), seq: settingsSaveSeq };
        setUnsavedItems(all);
        unsavedHere.add(key);
    }
    setItemBase(key, rec);
}

/** A settings save request number `n` (started this page load) succeeded. */
function settingsSaved(n) {
    const all = unsavedItems();
    let changed = false;
    for (const [key, u] of Object.entries(all)) {
        if (!unsavedHere.has(key) || !(u.seq < n)) continue; // an earlier load's, or a save started before the write
        delete all[key];
        unsavedHere.delete(key);
        changed = true;
    }
    if (changed) setUnsavedItems(all);
}

/** Writes from an earlier page load that never reached the server: back to the match before them. */
function restoreUnsavedBases() {
    const all = unsavedItems();
    let changed = false;
    for (const [key, u] of Object.entries(all)) {
        if (unsavedHere.has(key)) continue; // this load's: ST still holds it and will save it
        setItemBase(key, u?.prev ?? null);
        delete all[key];
        changed = true;
    }
    if (changed) { setUnsavedItems(all); console.info(LOG, 'settings items not saved before the app closed; comparing them again'); }
}

const presetPath = (apiId, name) => `/presets/${apiId}/${dbxSeg(name)}.json`;
const cardPath = avatar => `/cards/${dbxSeg(avatar)}`;

function presetManager(apiId) {
    try { return ctx().getPresetManager?.(apiId) || null; } catch { return null; }
}

/** Every preset ST has in memory, keyed `p:<api>:<name>`. */
function localPresets() {
    const out = new Map();
    for (const apiId of PRESET_APIS) {
        const pm = presetManager(apiId);
        if (!pm?.getPresetList) continue;
        let list;
        try { list = pm.getPresetList(apiId); } catch { continue; }
        const { presets, preset_names } = list || {};
        if (!Array.isArray(presets) || !preset_names) continue;
        const pairs = Array.isArray(preset_names) ? preset_names.map((n, i) => [n, i]) : Object.entries(preset_names);
        for (const [name, idx] of pairs) {
            let obj = presets[idx];
            if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { continue; } }
            if (!name || !isPlainObject(obj)) continue; // e.g. a regex pack imported as a preset (an array)
            out.set(`p:${apiId}:${name}`, { key: `p:${apiId}:${name}`, type: 'preset', apiId, name, obj, label: `${PRESET_LABEL[apiId]}: ${name}` });
        }
    }
    return out;
}

function presetHash(obj) {
    let h = presetHashCache.get(obj);
    if (!h) { h = hash(stableJson(lean(obj))); presetHashCache.set(obj, h); }
    return h;
}

/** Every character card, keyed `card:<avatar>`. */
// Cards deleted here that ST's character list may still show. ST (and TauriTavern) fires
// CHARACTER_DELETED before it reloads the list, and after a bulk delete only once the last card is
// gone, which on a phone can take well over the 10 s before the sync starts. A sync that still
// found such a card listed took it for "made again here" and dropped the deletion, and the card
// came back from Dropbox. Each one counts as gone until the list no longer has it (or for 10
// minutes at most, so a card imported again under the same name isn't hidden for the session).
const cardsGoing = new Map(); // avatar -> when deleted
const CARD_GOING_MS = 10 * 60_000;
function noteCardGoing(avatar) {
    if (!avatar) return;
    cardsGoing.set(String(avatar), Date.now());
    forgetCardCache(avatar);
}

function localCards() {
    const out = new Map();
    const listed = new Set();
    for (const ch of ctx().characters || []) {
        if (!ch?.avatar || !/\.png$/i.test(ch.avatar)) continue;
        listed.add(ch.avatar);
        if (cardsGoing.has(ch.avatar) && Date.now() - cardsGoing.get(ch.avatar) <= CARD_GOING_MS) continue;
        out.set(`card:${ch.avatar}`, { key: `card:${ch.avatar}`, type: 'card', avatar: ch.avatar, ch, label: `การ์ด: ${ch.name ?? ch.avatar}` });
    }
    // The list was reloaded without it: from now on the list itself says so. (An empty list is
    // "not loaded yet", so keep waiting.)
    const now = Date.now();
    for (const [a, at] of cardsGoing) if ((listed.size && !listed.has(a)) || now - at > CARD_GOING_MS) cardsGoing.delete(a);
    return out;
}

async function localCardHash(item) {
    const ch = item.ch;
    const hasJson = typeof ch.json_data === 'string' && ch.json_data.length > 0;
    const fp = hasJson
        ? `j:${ch.json_data.length}:${hash(ch.json_data)}`
        : (ch.date_added !== undefined ? `m:${ch.date_added}|${ch.data_size ?? ''}` : '');
    const known = cardHashCache.get(item.avatar);
    if (known && fp && known.fp === fp) return known.hash;
    let json = ch.json_data;
    if (!json) {
        const res = await stFetch('/api/characters/get', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: item.avatar }) });
        if (!res.ok) throw new Error(`อ่านการ์ด ${item.avatar} ไม่สำเร็จ (${res.status})`);
        const full = await res.json();
        json = full?.json_data ?? JSON.stringify({ data: full?.data ?? {} });
    }
    const h = cardDataHash(JSON.parse(json));
    if (fp) rememberCardCache(item.avatar, fp, h, hasJson || ch.data_size !== undefined);
    return h;
}

const lorebookPath = name => `/worlds/${dbxSeg(name)}.json`;
const personaPath = id => `/personas/${dbxSeg(id)}.json`;

/** Every lorebook (World Info file), keyed `wi:<name>`. Read through ST's cache, so ST's own edits are seen. */
async function localLorebooks() {
    const out = new Map();
    const c = ctx();
    const names = typeof c.getWorldInfoNames === 'function' ? c.getWorldInfoNames() : [];
    await runPool(names, 4, async name => {
        let obj;
        try { obj = await c.loadWorldInfo?.(name); } catch { obj = null; }
        if (!obj || typeof obj !== 'object') return;
        out.set(`wi:${name}`, { key: `wi:${name}`, type: 'wi', name, obj, label: `Lorebook: ${name}` });
    });
    return out;
}

/** Every persona, keyed `persona:<avatar file>`: its name and description settings. */
function localPersonas() {
    const out = new Map();
    const pu = ctx().powerUserSettings;
    for (const [id, name] of Object.entries(pu?.personas || {})) {
        if (!id) continue;
        const obj = { name: String(name ?? ''), descriptor: pu.persona_descriptions?.[id] ?? {} };
        out.set(`persona:${id}`, { key: `persona:${id}`, type: 'persona', id, obj, label: `Persona: ${name || id}` });
    }
    return out;
}

const PERSONA_IMG_MAX = 8_000_000;

// Lorebooks are edited in place by ST's editor, so their hash is never cached by object.
const itemHash = async item => (item.type === 'preset' ? presetHash(item.obj)
    : item.type === 'card' ? localCardHash(item)
    : item.type === 'persona' ? personaHash(item.obj, (await readPersonaImage(item.id)).h)
    : item.type === 'cp' ? cpHash(item.obj)
    : hash(stableJson(lean(item.obj))));

const blobToDataUrl = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

const personaImageUrl = id => `User Avatars/${encodeURIComponent(id)}`;

/**
 * A persona's picture: { dataUrl, h } — both null when it has none (or it is very large).
 * Throws when the picture can't be read right now, so a passing error never sends a persona
 * without its picture. needData: also return the data URL (else only the hash, from cache when
 * the server's ETag/Last-Modified hasn't moved). fresh: bypass the browser's copy.
 */
async function readPersonaImage(id, { needData = false, fresh = false } = {}) {
    const url = personaImageUrl(id);
    const hit = personaImgCache.get(id);
    if (!needData && !fresh && hit && hit.fp && hit.fp !== '||') {
        try {
            const head = await stFetch(url, { method: 'HEAD', cache: 'no-cache' });
            if (head.status === 404) { forgetPersonaImgCache(id); return { dataUrl: null, h: null }; }
            if (head.ok) {
                const fp = ['etag', 'last-modified', 'content-length'].map(k => head.headers.get(k) ?? '').join('|');
                if (fp !== '||' && hit.fp === fp) return { dataUrl: null, h: hit.h };
            }
        } catch { /* HEAD unsupported or failed: fall through to GET */ }
    }
    const res = await stFetch(url, { cache: fresh ? 'reload' : 'no-cache' });
    if (res.status === 404) { forgetPersonaImgCache(id); return { dataUrl: null, h: null }; }
    if (!res.ok) throw new Error(`อ่านรูป persona ไม่ได้ (${res.status})`);
    const fp = ['etag', 'last-modified', 'content-length'].map(k => res.headers.get(k) ?? '').join('|');
    if (!needData && !fresh && hit && fp !== '||' && hit.fp === fp) {
        try { res.body?.cancel?.(); } catch { /* nothing to cancel */ }
        return { dataUrl: null, h: hit.h };
    }
    const blob = await res.blob();
    const dataUrl = blob.size && blob.size < PERSONA_IMG_MAX ? await blobToDataUrl(blob) : null;
    const h = isImageDataUrl(dataUrl) ? hash(dataUrl) : null;
    rememberPersonaImgCache(id, fp, h);
    return { dataUrl: h ? dataUrl : null, h };
}

/** Save a lorebook through ST, keeping its cache, list and open editor up to date. */
async function applyLorebook(name, obj) {
    const c = ctx();
    const isNew = !(c.getWorldInfoNames?.() || []).includes(name);
    await c.saveWorldInfo(name, obj, true);
    if (isNew) { try { await c.updateWorldInfoList?.(); } catch (e) { console.warn(LOG, e); } }
    try { await c.reloadWorldInfoEditor?.(name); } catch { /* editor not open */ }
}

/** Write a persona's name, description settings and picture; refresh the active persona's copy. */
async function applyPersona(id, obj, local) {
    const c = ctx();
    const pu = c.powerUserSettings;
    if (!pu) throw new Error('ST รุ่นนี้ไม่เปิดให้แก้ persona จาก extension');
    if (isImageDataUrl(obj.image)) {
        // The picture first: if it doesn't go in, nothing changes and the next sync tries again.
        const blob = await (await fetch(obj.image)).blob();
        const form = new FormData();
        form.append('overwrite_name', id);
        form.append('avatar', new File([blob], id, { type: blob.type || 'image/png' }));
        const headers = { ...c.getRequestHeaders() };
        delete headers['Content-Type'];
        const res = await stFetch('/api/avatars/upload', { method: 'POST', headers, body: form }, 120_000);
        if (!res.ok) throw new Error(`ใส่รูป persona ${obj.name || id} ไม่สำเร็จ (${res.status})`);
        forgetPersonaImgCache(id);
        // Same file name as before: make the browser drop its old copy of the picture.
        for (const url of [personaImageUrl(id), `/thumbnail?type=persona&file=${encodeURIComponent(id)}`]) {
            await fetch(url, { cache: 'reload' }).catch(() => null);
        }
    }
    // The active persona's description is copied into power_user; keep that copy in step.
    const old = local?.obj?.descriptor;
    const active = old && pu.personas?.[id] === c.name1 && pu.persona_description === (old.description ?? '');
    pu.personas ??= {};
    pu.persona_descriptions ??= {};
    pu.personas[id] = obj.name;
    pu.persona_descriptions[id] = structuredClone(obj.descriptor ?? {});
    if (active) {
        const dsc = pu.persona_descriptions[id];
        pu.persona_description = dsc.description ?? '';
        if (dsc.position !== undefined) pu.persona_description_position = dsc.position;
        if (dsc.depth !== undefined) pu.persona_description_depth = dsc.depth;
        if (dsc.role !== undefined) pu.persona_description_role = dsc.role;
        pu.persona_description_lorebook = dsc.lorebook ?? '';
        try { jQuery('#persona_description').val(pu.persona_description); } catch { /* no UI */ }
    }
    c.saveSettingsDebounced();
}

const quickReplyPath = name => `/quickreplies/${dbxSeg(name)}.json`;
const regexPath = id => `/regex/${dbxSeg(id)}.json`;

// Quick Reply sets live in the Quick Reply extension's own module; ST's buttons hold
// references to those objects, so a set written from Dropbox only takes effect after a
// reload. Until then QR sync pauses, so the stale copy in memory is never sent back.
let qrModule;
let qrReloadNeeded = false;
async function quickReplySets() {
    if (qrModule === undefined) {
        try { qrModule = await import(new URL('../../quick-reply/src/QuickReplySet.js', import.meta.url).href); } catch (e) {
            console.warn(LOG, 'Quick Reply module not reachable; Quick Reply sync is off', e);
            qrModule = null;
        }
    }
    return qrModule?.QuickReplySet?.list ?? null;
}

/** Every Quick Reply set, keyed `qr:<name>`, in the form ST saves it. */
async function localQuickReplies() {
    const out = new Map();
    const list = await quickReplySets();
    if (!list || qrReloadNeeded) return out;
    for (const set of list) {
        if (!set?.name || set.isDeleted) continue;
        const obj = JSON.parse(JSON.stringify(set));
        out.set(`qr:${set.name}`, { key: `qr:${set.name}`, type: 'qr', name: set.name, obj, label: `Quick Reply: ${set.name}` });
    }
    return out;
}

/** Every global regex script, keyed `rx:<id>` (scoped scripts travel inside their card or preset). */
function localRegex() {
    const out = new Map();
    for (const script of ctx().extensionSettings?.regex || []) {
        if (!script?.id) continue;
        out.set(`rx:${script.id}`, { key: `rx:${script.id}`, type: 'rx', id: script.id, obj: script, label: `Regex: ${script.scriptName || script.id}` });
    }
    return out;
}

// Connection profiles (Connection Manager), keyed `cp:<id>`. The secret id names an API key
// stored on this server only, so it never travels: each side keeps its own.
const CP_LOCAL_ONLY = 'secret-id';
const connProfilePath = id => `/connprofiles/${dbxSeg(id)}.json`;
const connProfiles = () => ctx().extensionSettings?.connectionManager?.profiles;

// What travels instead: which kind of key the profile used and its label, so the other device
// can ask for a key of its own. Neither counts as a change.
const CP_SECRET = '_cabSecret';
const cpHash = obj => {
    const o = { ...obj };
    delete o[CP_LOCAL_ONLY];
    delete o[CP_SECRET];
    return hash(stableJson(lean(o)));
};

/** This server's API keys by kind: { api_key_openai: [{ id, label, value (masked), active }] }. */
async function secretState() {
    try {
        const res = await stFetch('/api/secrets/read', { method: 'POST', headers: ctx().getRequestHeaders(), body: '{}' });
        return res.ok ? await res.json() : null;
    } catch { return null; }
}
function secretOf(state, id) {
    for (const [key, list] of Object.entries(state || {})) {
        const x = Array.isArray(list) ? list.find(v => v?.id === id) : null;
        if (x) return { key, label: String(x.label ?? '') };
    }
    return null;
}

// Track suspicious profile URLs already warned in this session (keyed by id + url) so background syncs don't spam toasts.
const cpSuspiciousWarned = new Set();

async function localConnProfiles() {
    const out = new Map();
    const list = connProfiles() || [];
    const state = list.some(p => p?.[CP_LOCAL_ONLY]) ? await secretState() : null;
    for (const p of list) {
        if (!p?.id) continue;
        const obj = structuredClone(p);
        delete obj[CP_LOCAL_ONLY];
        const secret = p[CP_LOCAL_ONLY] && secretOf(state, p[CP_LOCAL_ONLY]);
        if (secret) obj[CP_SECRET] = secret;
        const urlCheck = isSuspiciousApiUrl(p['api-url']);
        const entry = { key: `cp:${p.id}`, type: 'cp', id: p.id, obj, label: `Connection profile: ${p.name || p.id}` };
        if (urlCheck.suspicious) {
            entry.skipUpload = true;
            entry.skipReason = urlCheck.reason;
        }
        out.set(`cp:${p.id}`, entry);
    }
    return out;
}

function applyConnProfile(id, obj) {
    const ext = ctx().extensionSettings;
    ext.connectionManager ??= { selectedProfile: null, profiles: [] };
    ext.connectionManager.profiles ??= [];
    const list = ext.connectionManager.profiles;
    const i = list.findIndex(x => x?.id === id);
    const rawProfile = { ...structuredClone(obj), id };
    delete rawProfile[CP_LOCAL_ONLY];
    delete rawProfile[CP_SECRET];
    if (i >= 0 && list[i][CP_LOCAL_ONLY]) rawProfile[CP_LOCAL_ONLY] = list[i][CP_LOCAL_ONLY];
    const sanitized = sanitizeIncomingConnProfile(rawProfile, i >= 0 ? list[i] : null);
    const profile = sanitized.profile;
    if (sanitized.preservedLocalUrl) {
        toast.warn(`คงค่า URL เดิมของ “${profile.name || id}” ไว้ เพราะข้อมูลจาก Dropbox มีช่อง URL ผิดปกติ`, 'ซิงค์');
    }
    if (i >= 0) list[i] = profile; else list.push(profile);
    ctx().saveSettingsDebounced();
    renderConnProfileList();
    try {
        const detailProfile = structuredClone(profile);
        delete detailProfile[CP_LOCAL_ONLY];
        delete detailProfile[CP_SECRET];
        document.dispatchEvent(new CustomEvent('chatautobackup:cp-synced', {
            detail: { id, profile: detailProfile },
        }));
    } catch { /* ignore listener errors */ }
    // The other device used an API key with this profile and this one has none bound: ask for one.
    const want = obj?.[CP_SECRET];
    if (want?.key && !profile[CP_LOCAL_ONLY]) {
        setCpKeyNeeded(id, { key: String(want.key), label: String(want.label ?? ''), name: String(profile.name ?? id) });
        cpKeysAsked = true;
    }
}

// Profiles that came with "uses an API key" but have no key on this device yet: id -> { key, label, name }.
let cpKeysAsked = false;
function cpKeyStoreKey() { return `cab_cp_keys:${dbxSettings().appKey || ''}`; }
function cpKeysNeeded() {
    let all;
    try { all = JSON.parse(localStorage.getItem(cpKeyStoreKey()) || '{}') || {}; } catch { all = {}; }
    // Settled meanwhile (a key was picked in Connection Manager, or the profile is gone).
    const profiles = connProfiles() || [];
    for (const id of Object.keys(all)) {
        const p = profiles.find(x => x?.id === id);
        if (!p || p[CP_LOCAL_ONLY]) delete all[id];
    }
    return all;
}
function setCpKeyNeeded(id, rec) {
    try {
        const all = cpKeysNeeded();
        if (rec) all[id] = rec; else delete all[id];
        localStorage.setItem(cpKeyStoreKey(), JSON.stringify(all));
    } catch { /* storage unavailable: the dialog just won't come back by itself */ }
}

/**
 * Profiles made separately on each device under the same name get different ids, so after a
 * sync each device has both. Same name and same settings: keep one — the smallest id, so every
 * device keeps the same one — and remove the rest everywhere. Same name, different settings:
 * the user picks (sync.cpDupes, panel button).
 */
const cpContent = obj => cpHash({ ...obj, id: null });
function cpGroupsByName() {
    const groups = new Map();
    for (const p of connProfiles() || []) {
        if (!p?.id) continue;
        const name = String(p.name ?? '').trim();
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(p);
    }
    return [...groups.values()].filter(g => g.length > 1).map(g => g.sort((a, b) => String(a.id).localeCompare(String(b.id))));
}

/** Keep `keep`, remove the others here and in Dropbox (with markers so other devices follow). */
async function mergeConnProfiles(keep, others) {
    const cm = ctx().extensionSettings.connectionManager;
    for (const o of others) {
        if (!keep[CP_LOCAL_ONLY] && o[CP_LOCAL_ONLY]) keep[CP_LOCAL_ONLY] = o[CP_LOCAL_ONLY]; // keep this side's key
        if (cm.selectedProfile === o.id) cm.selectedProfile = keep.id;
        const item = { key: `cp:${o.id}`, type: 'cp', id: o.id, label: `Connection profile: ${o.name}` };
        await deleteItemLocally(item);
        await deleteItemEverywhere(item);
        setCpKeyNeeded(o.id, null);
    }
    ctx().saveSettingsDebounced();
    renderConnProfileList();
}

async function dedupeConnProfiles(out) {
    const differ = [];
    for (const g of cpGroupsByName()) {
        if (new Set(g.map(cpContent)).size === 1) {
            await mergeConnProfiles(g[0], g.slice(1));
            out.itemsApplied.push(`รวม Connection profile ซ้ำ: ${g[0].name}`);
        } else {
            differ.push(g.map(p => p.id));
        }
    }
    sync.cpDupes = differ;
}

async function showCpDupesDialog() {
    const groups = cpGroupsByName();
    if (!groups.length) { sync.cpDupes = []; renderSyncStatus(); toast.info('ไม่มี Connection profile ชื่อซ้ำแล้ว', 'Connection profile'); return; }
    const fields = ['api', 'api-url', 'model', 'preset', 'proxy', 'instruct', 'context', 'sysprompt', 'tokenizer'];
    const describe = p => fields.filter(f => p[f]).map(f => `${f}: ${escapeHtml(String(p[f]))}`).join(' · ') || '(ไม่มีค่าที่ตั้งไว้)';
    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>Connection profile ชื่อซ้ำ</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list">
                <p class="cab_note">profile เหล่านี้ชื่อเดียวกันแต่ตั้งค่าต่างกัน (มักเกิดจากสร้างแยกกันในแต่ละเครื่องก่อนเปิดซิงค์) เลือกอันที่จะเก็บ อันอื่นจะถูกลบจากเครื่องนี้ Dropbox และเครื่องอื่น</p>
                ${groups.map((g, gi) => `
                <section class="cab_problem" data-g="${gi}">
                    <h4>${escapeHtml(g[0].name)}</h4>
                    ${g.map((p, pi) => `<label class="checkbox_label"><input type="radio" name="cab_cpdup_${gi}" value="${pi}"${pi === 0 ? ' checked' : ''}> ${describe(p)}${p.id === ctx().extensionSettings.connectionManager?.selectedProfile ? ' <small class="cab_note">(ใช้อยู่)</small>' : ''}</label>`).join('')}
                    <div class="cab_buttons">
                        <div class="menu_button cab_primary" data-a="keep">เก็บอันที่เลือก ลบที่เหลือ</div>
                        <div class="menu_button" data-a="leave">เก็บไว้ทั้งหมด</div>
                    </div>
                </section>`).join('')}
            </div>
        </div>`);
    for (const sec of wrap.querySelectorAll('section[data-g]')) {
        const gi = Number(sec.dataset.g);
        const done = () => { sec.remove(); if (!wrap.querySelector('section[data-g]')) close(); };
        sec.addEventListener('click', async e => {
            const a = e.target?.dataset?.a;
            if (!a || e.target.classList.contains('disabled')) return;
            if (a === 'leave') { done(); return; }
            const g = groups[gi];
            const keep = g[Number(sec.querySelector('input:checked')?.value ?? 0)];
            e.target.classList.add('disabled');
            try {
                const r = await withCloudLock(() => mergeConnProfiles(keep, g.filter(p => p !== keep)));
                if (r?.busy) throw new Error('Dropbox กำลังทำงานอื่นอยู่ — ลองอีกครั้งในอีกสักครู่');
                sync.cpDupes = (sync.cpDupes || []).filter(ids => !ids.includes(keep.id));
                renderSyncStatus();
                toast.ok(`เก็บ "${keep.name}" ไว้อันเดียวแล้ว`, 'Connection profile');
                done();
            } catch (err) {
                toast.err(String(err?.message ?? err), 'Connection profile');
                e.target.classList.remove('disabled');
            }
        });
    }
}

let secretsModule;
async function stSecrets() {
    if (secretsModule === undefined) {
        try { secretsModule = await import(new URL('../../../secrets.js', import.meta.url).href); } catch { secretsModule = null; }
    }
    return secretsModule;
}

/** Bind an API key to a synced profile: a new key typed here, or one this server already has. */
async function bindCpKey(id, rec, { value = '', existing = '', label = '' } = {}) {
    let secretId = existing;
    if (!secretId) {
        const res = await fetch('/api/secrets/write', {
            method: 'POST', headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ key: rec.key, value, label: label || rec.label || rec.name }),
        });
        if (!res.ok) throw new Error(`บันทึก API key ไม่สำเร็จ (${res.status})`);
        secretId = (await res.json().catch(() => null))?.id;
        if (!secretId) throw new Error('บันทึก API key ไม่สำเร็จ (ไม่ได้ id กลับมา)');
    }
    const p = (connProfiles() || []).find(x => x?.id === id);
    if (!p) throw new Error('ไม่มี profile นี้ในเครื่องนี้แล้ว');
    p[CP_LOCAL_ONLY] = secretId;
    ctx().saveSettingsDebounced();
    setCpKeyNeeded(id, null);
    try { await (await stSecrets())?.readSecretState?.(); } catch { /* ST refreshes on its own later */ }
    renderSyncStatus();
}

async function showCpKeyDialog() {
    const need = Object.entries(cpKeysNeeded());
    if (!need.length) { renderSyncStatus(); return; }
    const state = await secretState();
    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>ใส่ API key ให้ Connection profile</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list">
                <p class="cab_note">profile เหล่านี้มาจากอีกเครื่อง ซึ่งใช้ API key ไว้ด้วย API key ไม่ถูกส่งข้ามเครื่อง ใส่ key สำหรับเครื่องนี้ (ตั้งชื่อ key ได้ จะขึ้นในหน้าจัดการ API key ของ ST) หรือเลือก key ที่มีในเครื่องนี้อยู่แล้ว</p>
                ${need.map(([id, r], i) => {
                    const mine = Array.isArray(state?.[r.key]) ? state[r.key] : [];
                    return `
                <section class="cab_problem" data-i="${i}">
                    <h4>${escapeHtml(r.name)}</h4>
                    <p>ชนิด key: <code>${escapeHtml(r.key)}</code>${r.label ? ` · ชื่อ key ที่อีกเครื่อง: ${escapeHtml(r.label)}` : ''}</p>
                    <input type="password" class="text_pole cab_cpkey_value" autocomplete="off" placeholder="วาง API key ที่นี่">
                    <input type="text" class="text_pole cab_cpkey_label" autocomplete="off" maxlength="200" value="${escapeHtml(r.label || r.name)}" placeholder="ชื่อ key (ขึ้นในหน้าจัดการ API key ของ ST)" title="ชื่อ key ที่ใช้ในหน้าจัดการ API key ของ ST ใช้เฉพาะตอนใส่ key ใหม่">
                    ${mine.length ? `<select class="text_pole cab_cpkey_pick"><option value="">หรือใช้ key ที่มีในเครื่องนี้…</option>${mine.map(x => `<option value="${escapeHtml(x.id)}">${escapeHtml(`${x.label ?? ''} (${x.value ?? ''})`)}</option>`).join('')}</select>` : ''}
                    <div class="cab_buttons">
                        <div class="menu_button cab_primary" data-a="save">บันทึก</div>
                        <div class="menu_button" data-a="skip">ข้าม (ใช้ key ปัจจุบันของเครื่องนี้)</div>
                    </div>
                </section>`;
                }).join('')}
            </div>
        </div>`);
    for (const sec of wrap.querySelectorAll('section[data-i]')) {
        const [id, rec] = need[Number(sec.dataset.i)];
        // The name only applies to a key typed here; picking an existing key keeps that key's name.
        const valueIn = sec.querySelector('.cab_cpkey_value');
        const labelIn = sec.querySelector('.cab_cpkey_label');
        const pickIn = sec.querySelector('.cab_cpkey_pick');
        const syncLabel = () => { labelIn.disabled = !valueIn.value.trim() && !!pickIn?.value; };
        valueIn.addEventListener('input', syncLabel);
        pickIn?.addEventListener('change', syncLabel);
        const done = () => { sec.remove(); if (!wrap.querySelector('section[data-i]')) close(); };
        sec.addEventListener('click', async e => {
            const a = e.target?.dataset?.a;
            if (!a || e.target.classList.contains('disabled')) return;
            if (a === 'skip') { setCpKeyNeeded(id, null); renderSyncStatus(); done(); return; }
            const value = sec.querySelector('.cab_cpkey_value')?.value.trim() ?? '';
            const existing = sec.querySelector('.cab_cpkey_pick')?.value ?? '';
            if (!value && !existing) { toast.warn('วาง API key หรือเลือก key ที่มีอยู่ก่อน', 'Connection profile'); return; }
            e.target.classList.add('disabled');
            try {
                const label = sec.querySelector('.cab_cpkey_label')?.value.trim() ?? '';
                await bindCpKey(id, rec, { value, existing: value ? '' : existing, label });
                toast.ok(`ตั้ง API key ให้ "${rec.name}" แล้ว`, 'Connection profile');
                done();
            } catch (err) {
                toast.err(String(err?.message ?? err), 'Connection profile');
                e.target.classList.remove('disabled');
            }
        });
    }
}

/** Connection Manager's profile drop-down, rebuilt the way it builds it. */
function renderConnProfileList() {
    const select = document.getElementById('connection_profiles');
    const cm = ctx().extensionSettings?.connectionManager;
    if (!select || !cm) return;
    select.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '<None>';
    none.selected = !cm.selectedProfile;
    select.appendChild(none);
    for (const p of [...(cm.profiles || [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.name;
        o.selected = p.id === cm.selectedProfile;
        select.appendChild(o);
    }
}

async function applyQuickReply(name, obj) {
    const res = await stFetch('/api/quick-replies/save', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ ...obj, name }) });
    if (!res.ok) throw new Error(`บันทึก Quick Reply "${name}" ไม่สำเร็จ (${res.status})`);
    if (!qrReloadNeeded) {
        qrReloadNeeded = true;
        toast.info('Quick Reply อัปเดตจากอีกเครื่องแล้ว — แตะที่นี่เพื่อโหลดหน้าใหม่ให้ใช้ได้', 'ซิงค์', {
            timeOut: 0, extendedTimeOut: 0, closeButton: true, onclick: () => location.reload(),
        });
    }
}

function applyRegex(id, obj) {
    const ext = ctx().extensionSettings;
    ext.regex ??= [];
    const i = ext.regex.findIndex(x => x?.id === id);
    const script = { ...structuredClone(obj), id };
    if (i >= 0) ext.regex[i] = script; else ext.regex.push(script);
    ctx().saveSettingsDebounced();
}

// Cards, personas, lorebooks and presets the user deleted on this device (ST's own delete events
// and requests), waiting for the sync to pass the deletion on. Only these leave a marker: a card
// that is merely missing here (renamed — ST renames the PNG with the character — or named in
// another letter case, or a list not loaded yet) must not.
function deletedHereKey() { return `cab_deleted_here:${dbxSettings().appKey || ''}`; }
function deletedHere() {
    const arr = lsReadJson(deletedHereKey(), () => []);
    return new Set(Array.isArray(arr) ? arr : []);
}
function setDeletedHere(set) {
    try { lsWriteJson(deletedHereKey(), [...set]); } catch { /* storage unavailable: the deletion just isn't passed on */ }
}
function noteDeletedHere(key) {
    if (/^(card|persona|wi|p):./.test(key)) { const set = deletedHere(); set.add(key); setDeletedHere(set); }
}
function forgetDeletedHere(key) {
    const set = deletedHere();
    if (set.delete(key)) setDeletedHere(set);
}

// Markers written by 2.7.0 came from guessing ("missing here") and deleted renamed cards on the
// other devices. Only markers that say `explicit` may delete a card or persona.
// An explicit marker is always this many bytes (the date is fixed-length), so the listing alone says so:
// deleting many cards at once must not cost the other devices one download per card.
const EXPLICIT_TOMB_SIZE = JSON.stringify({ deleted: new Date(0).toISOString(), explicit: true }).length;
const tombNotes = new Map(); // marker rev -> parsed marker
async function tombIsExplicit(T) {
    if (Number(T.size) === EXPLICIT_TOMB_SIZE) return true;
    if (!tombNotes.has(T.rev)) {
        // A marker that can't be fetched right now (Dropbox asking to wait, no connection) throws, so the
        // item is looked at again next sync. Taking it for a 2.7.0 guess would send the card back up and
        // drop the marker: the deletion would be undone on every device.
        const text = await dbxDownloadText(`rev:${T.rev}`);
        let note = null;
        try { note = JSON.parse(text); } catch { /* not a marker this version wrote: a guess */ }
        tombNotes.set(T.rev, note);
    }
    return !!tombNotes.get(T.rev)?.explicit;
}

/** Cards, personas, lorebooks and presets that have a deletion marker in Dropbox: { type, id, key, tomb, label, when }. */
async function listDeletedItems() {
    const out = [];
    for (const [folder, type] of [['/deleted/cards', 'card'], ['/deleted/personas', 'persona'], ['/deleted/worlds', 'wi'], ['/deleted/presets', 'preset']]) {
        let page;
        try { page = await dbxRpc('files/list_folder', { path: folder, limit: 2000, ...(type === 'preset' ? { recursive: true } : {}) }); } catch (e) {
            if (/not_found/.test(String(e?.message))) continue;
            throw e;
        }
        for (;;) {
            for (const e of page.entries) {
                if (e['.tag'] !== 'file' || !/\.json$/i.test(e.name)) continue;
                const id = dbxUnseg(e.name.replace(/\.json$/i, ''));
                if (type === 'preset') {
                    const parts = String(e.path_display || '').split('/').filter(Boolean);
                    const apiId = parts[2];
                    if (parts.length !== 4 || !PRESET_APIS.includes(apiId)) continue;
                    out.push({
                        type, id, apiId, name: id, key: `p:${apiId}:${id}`, tomb: e.path_display,
                        label: `${PRESET_LABEL[apiId]}: ${id}`, when: Date.parse(e.server_modified) || 0,
                    });
                    continue;
                }
                const known = type === 'persona' ? ctx().powerUserSettings?.personas?.[id] : null;
                out.push({
                    type, id, key: `${type}:${id}`, tomb: e.path_display || `${folder}/${e.name}`,
                    label: type === 'card' ? `การ์ด: ${id.replace(/\.png$/i, '')}` : type === 'wi' ? `Lorebook: ${id}` : `Persona: ${known || id}`,
                    when: Date.parse(e.server_modified) || 0,
                });
            }
            if (!page.has_more) break;
            page = await dbxRpc('files/list_folder/continue', { cursor: page.cursor });
        }
    }
    return out.sort((a, b) => b.when - a.when);
}

/** Bring a deleted card, persona, lorebook or preset back in Dropbox and drop its marker; the sync then puts it back on every device. */
async function restoreDeletedItem(x) {
    const path = x.type === 'card' ? cardPath(x.id) : x.type === 'wi' ? lorebookPath(x.id)
        : x.type === 'preset' ? presetPath(x.apiId, x.name) : personaPath(x.id);
    let revs;
    try { revs = await dbxRpc('files/list_revisions', { path, mode: 'path', limit: 10 }); } catch (e) {
        throw new Error(`${x.label}: หาไฟล์เดิมใน Dropbox ไม่เจอ (${e?.message ?? e})`);
    }
    const rev = revs?.entries?.[0]?.rev;
    if (!rev) throw new Error(`${x.label}: Dropbox ไม่มีฉบับเก่าเหลือแล้ว (เก็บไว้ประมาณ 30 วัน)`);
    if (revs.is_deleted !== false) await dbxRpc('files/restore', { path, rev });
    try { await dbxRpc('files/delete_v2', { path: x.tomb }); } catch { /* already gone */ }
    setItemBase(x.key, null); // compare afresh: missing here → brought in, same here → agreed
    forgetDeletedHere(x.key);
}

async function showDeletedItems() {
    if (!dbxConnected()) throw new Error('ยังไม่ได้เชื่อมต่อ Dropbox');
    const items = await listDeletedItems();
    if (!items.length) { toast.info('ไม่มีการ์ด persona lorebook หรือ preset ที่ถูกลบผ่านการซิงค์', 'ซิงค์'); return; }
    const { wrap, close } = openModal(`
        <div class="cab_dialog cab_explain">
            <div class="cab_head">
                <b>การ์ด / persona / lorebook / preset ที่ถูกลบผ่านการซิงค์</b>
                <div class="cab_close menu_button fa-solid fa-xmark" title="ปิด"></div>
            </div>
            <div class="cab_list">
                <p class="cab_note">เลือกอันที่จะเอากลับมา แล้วกด <b>กู้คืน</b> ไฟล์เดิมใน Dropbox จะถูกกู้ แล้วซิงค์จะใส่กลับเข้าทุกเครื่อง แชทของการ์ดยังอยู่ในเครื่อง จะกลับมาพร้อมการ์ด</p>
                <label class="checkbox_label"><input type="checkbox" id="cab_undel_all"> เลือกทั้งหมด (${items.length})</label>
                ${items.map((x, i) => `<label class="checkbox_label"><input type="checkbox" class="cab_undel_cb" data-i="${i}"> ${escapeHtml(x.label)} <small class="cab_note">ลบเมื่อ ${x.when ? fmtTime(x.when) : '?'}</small></label>`).join('')}
            </div>
            <div class="cab_foot"><div class="cab_buttons"><div id="cab_undel_go" class="menu_button"><i class="fa-solid fa-rotate-left"></i> กู้คืน</div></div></div>
        </div>`);
    const cbs = [...wrap.querySelectorAll('.cab_undel_cb')];
    wrap.querySelector('#cab_undel_all').addEventListener('change', e => { for (const cb of cbs) cb.checked = e.target.checked; });
    const go = wrap.querySelector('#cab_undel_go');
    go.addEventListener('click', async () => {
        const picked = cbs.filter(cb => cb.checked).map(cb => items[Number(cb.dataset.i)]);
        if (!picked.length || go.classList.contains('disabled')) return;
        go.classList.add('disabled');
        const errors = [];
        let done = 0;
        try {
            const r = await withCloudLock(async () => {
                for (const x of picked) {
                    try { await restoreDeletedItem(x); done++; } catch (e) { errors.push(String(e?.message ?? e)); }
                }
            });
            if (r?.busy) throw new Error('Dropbox กำลังทำงานอื่นอยู่ — ลองอีกครั้งในอีกสักครู่');
            if (done) toast.ok(`กู้คืนใน Dropbox แล้ว ${done} รายการ กำลังซิงค์กลับเข้าเครื่องนี้…`, 'ซิงค์');
            for (const e of errors) toast.err(e, 'ซิงค์');
            close();
            if (done) { sync.lastAt = 0; await syncNow(); }
        } catch (e) {
            toast.err(String(e?.message ?? e), 'ซิงค์');
            go.classList.remove('disabled');
        }
    });
}

// Items whose deletion is synced (a marker under /deleted/, like chats).
const DELETABLE = { qr: 'quickreplies', rx: 'regex', card: 'cards', persona: 'personas', cp: 'connprofiles', wi: 'worlds', preset: 'presets' };
const itemIdOf = item => (item.type === 'qr' || item.type === 'wi' ? item.name : item.type === 'card' ? item.avatar : item.id);
const itemTombPath = item => (item.type === 'preset' ? `/deleted/presets/${item.apiId}/${dbxSeg(item.name)}.json`
    : `/deleted/${DELETABLE[item.type]}/${dbxSeg(itemIdOf(item))}.json`);
const itemPathOf = item => (item.type === 'qr' ? quickReplyPath(item.name) : item.type === 'wi' ? lorebookPath(item.name)
    : item.type === 'preset' ? presetPath(item.apiId, item.name) : item.type === 'card' ? cardPath(item.avatar)
    : item.type === 'persona' ? personaPath(item.id) : item.type === 'cp' ? connProfilePath(item.id) : regexPath(item.id));

let personasModule;
async function stPersonas() {
    if (personasModule === undefined) {
        try { personasModule = await import(new URL('../../../personas.js', import.meta.url).href); } catch (e) {
            console.warn(LOG, 'personas module not reachable', e);
            personasModule = null;
        }
    }
    return personasModule;
}

function solePresetErr(name) {
    return new Error(`ไม่สามารถลบ "${name}" ได้ เพราะเป็น preset เดียวที่เหลืออยู่ — สร้างหรือเลือก preset อื่นก่อน`);
}

function isPresetInUse(item) {
    if (item?.type !== 'preset') return false;
    try { return presetManager(item.apiId)?.getSelectedPresetName?.() === item.name; } catch { return false; }
}

function fallbackPresetFor(apiId, excludeName) {
    const pm = presetManager(apiId);
    let list;
    try { list = pm?.getPresetList?.(apiId); } catch { return null; }
    if (!list?.preset_names) return null;
    const validNames = new Set();
    for (const item of localPresets().values()) {
        if (item.apiId === apiId) validNames.add(item.name);
    }
    const avoidNames = new Set();
    for (const d of sync.decisions) {
        if (d?.kind === 'itemdel' && d.item?.type === 'preset' && d.item.apiId === apiId && d.item.name) {
            avoidNames.add(d.item.name);
        }
    }
    return pickFallbackPreset(list.preset_names, excludeName, { validNames, avoidNames });
}

/**
 * A card or persona this side can't delete on its own: the open chat's character, or the
 * persona in use. Deleting those under ST's feet breaks the chat, so the user decides.
 */
async function inUseHere(item) {
    if (item.type === 'card') {
        const c = ctx();
        return c.characterId !== undefined && c.characters?.[c.characterId]?.avatar === item.avatar;
    }
    if (item.type === 'persona') {
        const mod = await stPersonas();
        if (mod && typeof mod.user_avatar === 'string') return mod.user_avatar === item.id;
        const c = ctx(), pu = c.powerUserSettings;
        return pu?.default_persona === item.id || (!!c.name1 && pu?.personas?.[item.id] === c.name1);
    }
    if (item.type === 'preset') return isPresetInUse(item);
    return false;
}

let worldInfoModule;
async function stWorldInfo() {
    if (worldInfoModule === undefined) {
        try { worldInfoModule = await import(new URL('../../../world-info.js', import.meta.url).href); } catch (e) {
            console.warn(LOG, 'world-info module not reachable', e);
            worldInfoModule = null;
        }
    }
    return worldInfoModule;
}

// Lorebooks and presets the sync itself is deleting (item keys): the request hook must not take
// them for the user's own deletion.
const selfDeletes = new Set();
const releaseSelfDelete = key => setTimeout(() => selfDeletes.delete(key), 1000); // the hook notes it a few microtasks after the response

/** Delete a lorebook through ST (unselects it, refreshes the list and the editor). */
async function deleteLorebookLocally(name) {
    const c = ctx();
    selfDeletes.add(`wi:${name}`);
    try {
        const wi = await stWorldInfo();
        if (typeof wi?.deleteWorldInfo === 'function') {
            const ok = await wi.deleteWorldInfo(name);
            if (!ok && (c.getWorldInfoNames?.() || []).includes(name)) throw new Error(`ลบ lorebook "${name}" ไม่สำเร็จ`);
        } else {
            const res = await stFetch('/api/worldinfo/delete', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name }) });
            if (!res.ok) throw new Error(`ลบ lorebook "${name}" ไม่สำเร็จ (${res.status})`);
            try { await c.updateWorldInfoList?.(); } catch (e) { console.warn(LOG, e); }
        }
    } finally {
        forgetDeletedHere(`wi:${name}`);
        releaseSelfDelete(`wi:${name}`);
    }
}

/** Delete a preset file and drop it from ST's in-memory list (the selected one is never deleted this way). */
async function deletePresetLocally(apiId, name) {
    const c = ctx();
    const key = `p:${apiId}:${name}`;
    selfDeletes.add(key);
    try {
        const res = await stFetch('/api/presets/delete', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ apiId, name }) });
        if (!res.ok && res.status !== 404) throw new Error(`ลบ preset "${name}" ไม่สำเร็จ (${res.status})`); // 404: file already gone
        const pm = presetManager(apiId);
        let foundValue;
        try { foundValue = pm?.findPreset?.(name); } catch { /* ignore */ }
        const list = pm?.getPresetList?.(apiId);
        let entry = null;
        if (list?.presets && list.preset_names) {
            const { presets, preset_names } = list;
            entry = findPresetEntry(preset_names, name);
            if (entry) {
                if (entry.keyed) {
                    preset_names.splice(entry.value, 1);
                    if (Array.isArray(presets)) {
                        if (pm.isAdvancedFormatting?.()) {
                            const hasNamed = presets.some(p => p && typeof p === 'object' && 'name' in p);
                            const pIdx = presets[entry.value]?.name === name
                                ? entry.value
                                : presets.findIndex(p => p && typeof p === 'object' && p.name === name);
                            if (pIdx >= 0) presets.splice(pIdx, 1);
                            else if (!hasNamed && entry.value < presets.length) presets.splice(entry.value, 1);
                        } else if (entry.value < presets.length) {
                            presets.splice(entry.value, 1);
                        }
                    }
                } else {
                    delete preset_names[name];
                }
            } else if (pm.isAdvancedFormatting?.() && Array.isArray(presets)) {
                const pIdx = presets.findIndex(p => p && typeof p === 'object' && p.name === name);
                if (pIdx >= 0) presets.splice(pIdx, 1);
            }
        }
        if (pm?.select && typeof jQuery === 'function') {
            const optVals = new Set(presetOptionValues(name, entry, foundValue));
            jQuery(pm.select).find('option').filter((_, o) =>
                optVals.has(String(o.value)) || o.textContent?.trim() === name
            ).remove();
        }
        if (localPresets().has(key)) throw new Error(`ลบ preset "${name}" ออกจากรายการไม่สำเร็จ`);
    } finally {
        forgetDeletedHere(key);
        releaseSelfDelete(key);
    }
}

/** Delete a Quick Reply set, regex script, lorebook, preset, card or persona here because another device deleted it. */
async function deleteItemLocally(item, { refresh = true, switchIfInUse = false } = {}) {
    if (item.type === 'wi') { await deleteLorebookLocally(item.name); return; }
    if (item.type === 'preset') {
        if (await inUseHere(item)) {
            if (!switchIfInUse) throw new Error('กำลังใช้ preset นี้อยู่ — เลือก preset อื่นก่อน');
            const pm = presetManager(item.apiId);
            const fallback = fallbackPresetFor(item.apiId, item.name);
            if (!fallback) throw solePresetErr(item.name);
            if (typeof pm?.selectPreset !== 'function') {
                throw new Error(`ไม่สามารถสลับออกจาก preset "${item.name}" ได้ — เลือก preset อื่นก่อน`);
            }
            let selectVal;
            try { selectVal = pm.findPreset?.(fallback.name); } catch { /* ignore */ }
            const hasValidFound = selectVal !== undefined && selectVal !== null && selectVal !== false && selectVal !== -1 && String(selectVal) !== '';
            await pm.selectPreset(hasValidFound ? selectVal : String(fallback.selectValue));
            if (await inUseHere(item)) {
                throw new Error(`สลับไปใช้ preset "${fallback.name}" ไม่สำเร็จ — เลือก preset อื่นก่อนแล้วลองใหม่`);
            }
        }
        await deletePresetLocally(item.apiId, item.name);
        return;
    }
    if (item.type === 'card' || item.type === 'persona') {
        if (await inUseHere(item)) {
            throw new Error(item.type === 'card' ? 'กำลังเปิดแชทของการ์ดนี้อยู่ — ปิดแชทหรือเปลี่ยนไปตัวอื่นก่อน' : 'กำลังใช้ persona นี้อยู่ — สลับไปตัวอื่นก่อน');
        }
    }
    if (item.type === 'card') {
        // Chats stay on disk (each chat's own deletion syncs separately); re-importing the card brings them back.
        const res = await stFetch('/api/characters/delete', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar_url: item.avatar, delete_chats: false }) });
        if (!res.ok && res.status !== 400) throw new Error(`ลบการ์ด ${item.avatar} ไม่สำเร็จ (${res.status})`); // 400: already gone
        forgetCardCache(item.avatar);
        if (refresh) { try { await ctx().getCharacters?.(); } catch (e) { console.warn(LOG, e); } }
    } else if (item.type === 'persona') {
        const c = ctx();
        const pu = c.powerUserSettings;
        const res = await stFetch('/api/avatars/delete', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ avatar: item.id }) });
        if (!res.ok && res.status !== 404) throw new Error(`ลบ persona ${item.label} ไม่สำเร็จ (${res.status})`); // 404: picture already gone
        forgetPersonaImgCache(item.id);
        if (pu) {
            delete pu.personas?.[item.id];
            delete pu.persona_descriptions?.[item.id];
            if (pu.default_persona === item.id) pu.default_persona = null;
        }
        if (c.chatMetadata?.persona === item.id) {
            delete c.chatMetadata.persona;
            c.saveMetadataDebounced?.();
        }
        c.saveSettingsDebounced();
        if (refresh) { try { await (await stPersonas())?.getUserAvatars?.(true); } catch (e) { console.warn(LOG, e); } }
    } else if (item.type === 'qr') {
        const res = await stFetch('/api/quick-replies/delete', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ name: item.name }) });
        if (!res.ok) throw new Error(`ลบ Quick Reply "${item.name}" ไม่สำเร็จ (${res.status})`);
        if (!qrReloadNeeded) {
            qrReloadNeeded = true;
            toast.info('Quick Reply เปลี่ยนจากอีกเครื่อง — แตะที่นี่เพื่อโหลดหน้าใหม่ให้ใช้ได้', 'ซิงค์', {
                timeOut: 0, extendedTimeOut: 0, closeButton: true, onclick: () => location.reload(),
            });
        }
    } else if (item.type === 'cp') {
        const cm = ctx().extensionSettings?.connectionManager;
        if (cm) {
            cm.profiles = (cm.profiles || []).filter(x => x?.id !== item.id);
            if (cm.selectedProfile === item.id) cm.selectedProfile = null;
            ctx().saveSettingsDebounced();
            renderConnProfileList();
            try {
                document.dispatchEvent(new CustomEvent('chatautobackup:cp-deleted', {
                    detail: { id: item.id },
                }));
            } catch { /* ignore listener errors */ }
        }
    } else {
        const ext = ctx().extensionSettings;
        ext.regex = (ext.regex || []).filter(x => x?.id !== item.id);
        ctx().saveSettingsDebounced();
    }
}

/** Deleted here: take it out of Dropbox and leave a marker for the other devices. */
async function deleteItemEverywhere(item) {
    const marker = new Blob([JSON.stringify({ deleted: new Date().toISOString(), explicit: true })], { type: 'application/octet-stream' });
    const up = await dbxUpload(itemTombPath(item), marker, Date.now(), 'overwrite');
    try { await dbxRpc('files/delete_v2', { path: itemPathOf(item) }); } catch (e) {
        if (!/not_found/.test(String(e?.message))) throw e;
    }
    setItemBase(item.key, { deleted: true, rev: up.rev, byUser: true });
}

/** Deleted elsewhere, but keep it: put it back and drop the marker. */
async function keepDeletedItem(item) {
    await uploadItem(item, await itemHash(item), null);
    try { await dbxRpc('files/delete_v2', { path: itemTombPath(item) }); } catch { /* already gone */ }
}

// Regex scripts run in list order; the order travels as a list of ids in /regexorder.json.
const REGEX_ORDER_PATH = '/regexorder.json';
const REGEX_ORDER_KEY = 'rxorder';
const regexIds = () => (ctx().extensionSettings?.regex || []).map(x => x?.id).filter(Boolean);

/** Put the local scripts in Dropbox's order; scripts Dropbox doesn't list keep their place at the end. */
function applyRegexOrder(ids) {
    const ext = ctx().extensionSettings;
    if (!Array.isArray(ext.regex)) return;
    const pos = new Map(ids.map((id, i) => [id, i]));
    const before = regexIds().join('\n');
    ext.regex = ext.regex.map((x, i) => [x, i])
        .sort((a, b) => (pos.get(a[0]?.id) ?? Infinity) - (pos.get(b[0]?.id) ?? Infinity) || a[1] - b[1])
        .map(([x]) => x);
    if (regexIds().join('\n') !== before) ctx().saveSettingsDebounced();
}

async function syncRegexOrder(entry, out) {
    if (!Array.isArray(ctx().extensionSettings?.regex)) return;
    const key = REGEX_ORDER_KEY;
    const B = itemBase(key);
    const send = async rev => {
        const ids = regexIds();
        const up = await dbxUpload(REGEX_ORDER_PATH, new Blob([JSON.stringify(ids)], { type: 'application/octet-stream' }), Date.now(), rev ? { update: rev } : 'add');
        setItemBase(key, { rev: up.rev, hash: hash(ids.join('\n')) });
    };
    const lh = hash(regexIds().join('\n'));
    if (!entry) { if (regexIds().length) await send(null); return; }
    if (B && B.rev === entry.rev) { if (lh !== B.hash) await send(entry.rev); return; }
    const ids = JSON.parse(await dbxDownloadText(`rev:${entry.rev}`));
    const rh = hash((Array.isArray(ids) ? ids : []).join('\n'));
    if (lh !== rh) {
        // Dropbox's order wins unless only this side reordered since the last match.
        applyRegexOrder(Array.isArray(ids) ? ids : []);
        if (hash(regexIds().join('\n')) !== lh) out.itemsApplied.push('ลำดับ regex');
    }
    const now = hash(regexIds().join('\n'));
    if (now === rh) setItemBase(key, { rev: entry.rev, hash: rh });
    else { setItemBase(key, { rev: entry.rev, hash: rh }); await send(entry.rev); } // this side has scripts Dropbox's list lacks
}

/** Lightweight check for deleting one local item without downloading every lorebook/QR/secret from the VPS. */
async function localItemForDelete(item, key) {
    if (!item) return null;
    if (item.type === 'wi') return (ctx().getWorldInfoNames?.() || []).includes(item.name) ? item : null;
    if (item.type === 'preset') return localPresets().get(key) ?? null;
    if (item.type === 'card') return localCards().get(key) ?? null;
    if (item.type === 'persona') return localPersonas().get(key) ?? null;
    if (item.type === 'rx') return localRegex().get(key) ?? null;
    if (item.type === 'cp') return (connProfiles() || []).some(p => p?.id === item.id) ? item : null;
    if (item.type === 'qr') return ((await quickReplySets())?.setList || []).some(s => s?.name === item.name) ? item : null;
    return null;
}

async function localItemsOf(type) {
    return type === 'preset' ? localPresets() : type === 'card' ? localCards()
        : type === 'persona' ? localPersonas() : type === 'qr' ? await localQuickReplies()
        : type === 'rx' ? localRegex() : type === 'cp' ? await localConnProfiles() : await localLorebooks();
}

/** The text of a PNG tEXt chunk (SillyTavern keeps the card JSON, base64, under "chara"). */
async function pngText(blob, keyword) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(buf.buffer);
    let pos = 8;
    while (pos + 8 <= buf.length) {
        const len = view.getUint32(pos);
        const type = String.fromCharCode(...buf.subarray(pos + 4, pos + 8));
        if (type === 'tEXt') {
            const chunk = buf.subarray(pos + 8, pos + 8 + len);
            const zero = chunk.indexOf(0);
            if (zero > 0 && String.fromCharCode(...chunk.subarray(0, zero)) === keyword) {
                let out = '';
                for (const b of chunk.subarray(zero + 1)) out += String.fromCharCode(b);
                return out;
            }
        }
        if (type === 'IEND') break;
        pos += 12 + len;
    }
    return null;
}

async function cardFromPng(blob) {
    const b64 = await pngText(blob, 'chara');
    if (!b64) throw new Error('ไฟล์การ์ดไม่มีข้อมูลตัวละคร');
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
}

const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/** Thrown for a file in Dropbox that isn't what its folder says (e.g. an array saved as a preset). */
function notAnItem(entry) {
    return Object.assign(new Error(`ไฟล์ใน Dropbox ไม่ใช่ข้อมูลที่ใช้ได้: ${entry.label ?? entry.path_display}`), { invalid: true });
}

async function downloadItem(entry) {
    const readObj = async () => {
        let obj = JSON.parse(await dbxDownloadText(`rev:${entry.rev}`));
        if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { /* checked below */ } }
        if (!isPlainObject(obj)) throw notAnItem(entry);
        return obj;
    };
    if (entry.type === 'preset') {
        const obj = await readObj();
        return { obj, hash: presetHash(obj) };
    }
    if (['wi', 'qr', 'rx', 'cp'].includes(entry.type)) {
        const obj = await readObj();
        if (entry.type === 'cp') { delete obj[CP_LOCAL_ONLY]; return { obj, hash: cpHash(obj) }; }
        return { obj, hash: hash(stableJson(lean(obj))) };
    }
    if (entry.type === 'persona') {
        const obj = await readObj();
        return { obj, hash: remotePersonaHash(obj) };
    }
    const blob = await dbxDownloadBlob(`rev:${entry.rev}`);
    return { blob, hash: cardDataHash(await cardFromPng(blob)) };
}

async function uploadItem(item, h, rev) {
    let path, blob;
    if (item.type === 'preset') {
        path = presetPath(item.apiId, item.name);
        blob = new Blob([JSON.stringify(item.obj, null, 4)], { type: 'application/octet-stream' });
    } else if (['wi', 'qr', 'rx', 'cp'].includes(item.type)) {
        path = item.type === 'wi' ? lorebookPath(item.name) : item.type === 'qr' ? quickReplyPath(item.name)
            : item.type === 'cp' ? connProfilePath(item.id) : regexPath(item.id);
        blob = new Blob([JSON.stringify(item.obj, null, 4)], { type: 'application/octet-stream' });
    } else if (item.type === 'persona') {
        path = personaPath(item.id);
        const img = await readPersonaImage(item.id, { needData: true });
        h = personaHash(item.obj, img.h); // the picture as sent, even if it changed since `h` was taken
        blob = new Blob([JSON.stringify({ ...item.obj, image: img.dataUrl })], { type: 'application/octet-stream' });
    } else {
        path = cardPath(item.avatar);
        const res = await stFetch('/api/characters/export', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ format: 'png', avatar_url: item.avatar }) }, 120_000);
        if (!res.ok) throw new Error(`export การ์ดไม่สำเร็จ (${res.status})`);
        blob = await res.blob();
    }
    let up;
    try {
        up = await dbxUpload(path, blob, Date.now(), rev ? { update: rev } : 'add');
    } catch (e) {
        if (/conflict/.test(String(e?.message))) throw new Error('ใน Dropbox เพิ่งเปลี่ยน — จะเทียบใหม่รอบหน้า');
        throw e;
    }
    setItemBaseWritten(item.key, { rev: up.rev, hash: h }); // sent from ST's memory, maybe not saved yet
}

/** Save a preset file and update ST's in-memory list; re-apply it when it is the one selected. */
async function applyPreset(apiId, name, obj) {
    const res = await stFetch('/api/presets/save', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ preset: obj, name, apiId }) });
    if (!res.ok) throw new Error(`บันทึก preset "${name}" ไม่สำเร็จ (${res.status})`);
    name = (await res.json().catch(() => null))?.name ?? name;
    const pm = presetManager(apiId);
    if (!pm?.getPresetList) return;
    const { presets, preset_names } = pm.getPresetList(apiId);
    const keyed = Array.isArray(preset_names);
    let idx = keyed ? preset_names.indexOf(name) : preset_names[name];
    const asString = typeof presets[idx ?? 0] === 'string';
    const value = asString ? JSON.stringify(obj) : obj;
    if (pm.isAdvancedFormatting?.() && obj && typeof obj === 'object') obj.name = name;
    if (idx !== undefined && idx >= 0) {
        presets[idx] = value;
    } else {
        presets.push(value);
        idx = presets.length - 1;
        if (keyed && !pm.isAdvancedFormatting?.()) preset_names[idx] = name;
        if (!keyed) preset_names[name] = idx;
        if (pm.select) jQuery(pm.select).append(jQuery('<option></option>', { value: keyed ? name : idx, text: name }));
    }
    if (pm.getSelectedPresetName?.() === name) await pm.selectPreset(keyed ? name : String(idx));
}

/** Import a card PNG over the one with the same file name, keeping this side's last chat and favourite. */
async function applyCard(avatar, blob, localCh) {
    const c = ctx();
    const form = new FormData();
    form.append('avatar', new File([blob], avatar, { type: 'image/png' }));
    form.append('file_type', 'png');
    form.append('preserved_name', avatar);
    const headers = { ...c.getRequestHeaders() };
    delete headers['Content-Type'];
    const res = await stFetch('/api/characters/import', { method: 'POST', headers, body: form }, 120_000);
    const j = await res.json().catch(() => null);
    if (!res.ok || j?.error) throw new Error(`นำเข้าการ์ด ${avatar} ไม่สำเร็จ (${res.status})`);
    if (localCh && (localCh.chat || localCh.fav)) {
        const fav = !!(localCh.fav || localCh.data?.extensions?.fav);
        await stFetch('/api/characters/merge-attributes', {
            method: 'POST', headers: c.getRequestHeaders(),
            body: JSON.stringify({ avatar, ...(localCh.chat ? { chat: localCh.chat } : {}), fav, data: { extensions: { fav } } }),
        }).catch(() => null);
    }
    forgetCardCache(avatar);
}

/**
 * The matched state after writing an item from Dropbox. ST re-encodes a persona picture it
 * receives, so its file here no longer hashes like Dropbox's copy: take this side's own reading.
 * A Dropbox copy without a picture keeps Dropbox's hash, so a picture this side has goes up next.
 */
async function hashAfterApply(entry, content, key) {
    if (entry.type !== 'persona' || !isImageDataUrl(content.obj?.image)) return content.hash;
    const obj = localPersonas().get(key)?.obj ?? content.obj;
    try { return personaHash(obj, (await readPersonaImage(entry.id, { fresh: true })).h); } catch { return content.hash; }
}

/** Do two pictures look the same? (ST re-encodes, and may resize, a persona picture it receives.) */
async function samePicture(a, b) {
    if (a === b) return true;
    try {
        const load = url => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        const [x, y] = await Promise.all([load(a), load(b)]);
        if (!x.naturalWidth || !y.naturalWidth || Math.abs(x.naturalWidth / x.naturalHeight - y.naturalWidth / y.naturalHeight) > 0.02) return false;
        const W = 48, H = 48;
        const pixels = im => {
            const cv = document.createElement('canvas');
            cv.width = W; cv.height = H;
            const g = cv.getContext('2d', { willReadFrequently: true });
            g.drawImage(im, 0, 0, W, H);
            return g.getImageData(0, 0, W, H).data;
        };
        const p = pixels(x), q = pixels(y);
        let diff = 0;
        for (let i = 0; i < p.length; i++) diff += Math.abs(p[i] - q[i]);
        return diff / p.length < 6;
    } catch { return false; }
}

/**
 * A persona matched before 2.10.3 has a hash that leaves out its picture. Turn it into a full
 * one by looking at the matched revision in Dropbox's history next to this side's picture:
 * - Dropbox's copy has no picture, this side has one: this side is ahead and sends it.
 * - Dropbox's copy has a picture, this side has none: it never arrived here; take Dropbox's.
 * - Both have one: the same picture (ST re-encodes what it receives) counts as matched, a
 *   different one as changed here.
 * A name or description changed here since the match counts as changed here, as before.
 */
async function migratePersonaBase(key, B, L, R) {
    let old = null;
    try {
        old = JSON.parse(await dbxDownloadText(`rev:${B.rev}`));
        if (typeof old === 'string') old = JSON.parse(old);
        if (!isPlainObject(old)) old = null;
    } catch (e) {
        if (R && R.rev === B.rev) throw e; // the current revision: try again next sync
        old = null; // gone from Dropbox's history
    }
    const sameText = !!L && personaHashV1(L.obj) === B.hash;
    let rec;
    if (!old) rec = { ...B, hash: sameText ? await itemHash(L) : `${PERSONA_HASH_V}legacy` };
    else if (!sameText) rec = { ...B, hash: remotePersonaHash(old) };
    else {
        const img = await readPersonaImage(L.id, { needData: true });
        const lh = personaHash(L.obj, img.h);
        const theirs = isImageDataUrl(old.image) ? old.image : null;
        if (!theirs) rec = { ...B, hash: img.h ? remotePersonaHash(old) : lh };
        else if (!img.dataUrl) rec = { ...B, rev: 'legacy', hash: lh }; // looks moved in Dropbox: taken from there
        else rec = { ...B, hash: (await samePicture(img.dataUrl, theirs)) ? lh : remotePersonaHash(old) };
    }
    setItemBase(key, rec);
    return rec;
}

/**
 * What differs between this side's persona and Dropbox's, for the "edited on both sides" question
 * (pronouns are kept on the persona by the Pronouns extension). Empty: only the picture differs.
 */
function personaDiff(here, there) {
    const a = here?.descriptor ?? {}, b = there?.descriptor ?? {};
    const out = [];
    if ((here?.name ?? '') !== (there?.name ?? '')) out.push(`ชื่อ (ในเครื่อง "${here?.name ?? ''}" · Dropbox "${there?.name ?? ''}")`);
    if ((a.description ?? '') !== (b.description ?? '')) out.push('คำอธิบาย');
    const pron = d => { const p = lean(d.pronoun ?? {}); return [p.subjective, p.objective].filter(Boolean).join('/') || 'ไม่ได้ตั้ง'; };
    if (stableJson(lean(a.pronoun ?? {})) !== stableJson(lean(b.pronoun ?? {}))) out.push(`pronouns (ในเครื่อง ${pron(a)} · Dropbox ${pron(b)})`);
    const rest = d => { const { description, pronoun, ...r } = d; return stableJson(lean(r)); };
    if (rest(a) !== rest(b)) out.push('ตั้งค่าอื่น เช่น ตำแหน่ง lorebook หรือการผูกกับตัวละคร');
    return out;
}

/** Show personas written from Dropbox in ST's persona list (pictures included) without a reload. */
async function refreshPersonaList() {
    try { await (await stPersonas())?.getUserAvatars?.(true); } catch (e) { console.warn(LOG, e); }
}

async function applyItem(entry, content, local) {
    if (entry.type === 'preset') await applyPreset(entry.apiId, entry.name, content.obj);
    else if (entry.type === 'wi') await applyLorebook(entry.name, content.obj);
    else if (entry.type === 'persona') await applyPersona(entry.id, content.obj, local);
    else if (entry.type === 'qr') await applyQuickReply(entry.name, content.obj);
    else if (entry.type === 'rx') applyRegex(entry.id, content.obj);
    else if (entry.type === 'cp') applyConnProfile(entry.id, content.obj);
    else await applyCard(entry.avatar, content.blob, local?.ch);
}

/** After cards changed: reload ST's character list and remember what this side now has. */
async function refreshCardsAfter(applied) {
    if (!applied.length) return [];
    try { await ctx().getCharacters?.(); } catch (e) { console.warn(LOG, e); }
    const now = localCards();
    const notListed = [];
    for (const { key, rev } of applied) {
        const item = now.get(key);
        // ST may tidy a card on import; take its own reading as the matched state.
        if (item) { try { setItemBase(key, { rev, hash: await localCardHash(item) }); } catch { /* next round */ } }
        else { setItemBase(key, null); notListed.push(key); } // not "matched": the next sync tries again
    }
    return notListed;
}

/**
 * Sync presets and cards with Dropbox (run inside the Dropbox lock, before chats so that
 * new characters exist when their chats arrive). auto: stop after ~15 s, continue next round.
 */
async function syncItems(entries, out, { auto = false, want = new Set(), prune = null, checkedKeys = null } = {}) {
    restoreUnsavedBases();
    const d = dbxSettings();
    const doPresets = d.syncPresets !== false, doCards = d.syncCards !== false;
    const doWorlds = d.syncLorebooks !== false, doPersonas = d.syncPersonas !== false;
    const doQr = d.syncQuickReplies !== false && !qrReloadNeeded, doRegex = d.syncRegex !== false;
    const doCp = d.syncConnProfiles !== false;
    if (!doPresets && !doCards && !doWorlds && !doPersonas && !doQr && !doRegex && !doCp) { if (prune) prune.done = false; return; }
    const remote = new Map();
    const tombs = new Map(); // deletion markers (Quick Reply, regex, lorebook, preset, card, persona, profile)
    let regexOrder = null;
    for (const e of entries) {
        const parts = String(e.path_display || '').split('/').filter(Boolean);
        if (doPresets && parts[0] === 'presets' && parts.length === 3 && PRESET_APIS.includes(parts[1]) && /\.json$/i.test(parts[2])) {
            const name = dbxUnseg(parts[2].replace(/\.json$/i, ''));
            remote.set(`p:${parts[1]}:${name}`, { ...e, type: 'preset', apiId: parts[1], name, label: `${PRESET_LABEL[parts[1]]}: ${name}` });
        } else if (doCards && parts[0] === 'cards' && parts.length === 2 && /\.png$/i.test(parts[1])) {
            const avatar = dbxUnseg(parts[1]);
            remote.set(`card:${avatar}`, { ...e, type: 'card', avatar, label: `การ์ด: ${avatar.replace(/\.png$/i, '')}` });
        } else if (doWorlds && parts[0] === 'worlds' && parts.length === 2 && /\.json$/i.test(parts[1])) {
            const name = dbxUnseg(parts[1].replace(/\.json$/i, ''));
            remote.set(`wi:${name}`, { ...e, type: 'wi', name, label: `Lorebook: ${name}` });
        } else if (doPersonas && parts[0] === 'personas' && parts.length === 2 && /\.json$/i.test(parts[1])) {
            const id = dbxUnseg(parts[1].replace(/\.json$/i, ''));
            remote.set(`persona:${id}`, { ...e, type: 'persona', id, label: `Persona: ${id}` });
        } else if (doQr && parts[0] === 'quickreplies' && parts.length === 2 && /\.json$/i.test(parts[1])) {
            const name = dbxUnseg(parts[1].replace(/\.json$/i, ''));
            remote.set(`qr:${name}`, { ...e, type: 'qr', name, label: `Quick Reply: ${name}` });
        } else if (doCp && parts[0] === 'connprofiles' && parts.length === 2 && /\.json$/i.test(parts[1])) {
            const id = dbxUnseg(parts[1].replace(/\.json$/i, ''));
            remote.set(`cp:${id}`, { ...e, type: 'cp', id, label: `Connection profile: ${id}` });
        } else if (doRegex && parts[0] === 'regex' && parts.length === 2 && /\.json$/i.test(parts[1])) {
            const id = dbxUnseg(parts[1].replace(/\.json$/i, ''));
            remote.set(`rx:${id}`, { ...e, type: 'rx', id, label: `Regex: ${id}` });
        } else if (parts[0] === 'deleted' && parts.length === 3 && /\.json$/i.test(parts[2])) {
            const v = dbxUnseg(parts[2].replace(/\.json$/i, ''));
            if (doQr && parts[1] === 'quickreplies') tombs.set(`qr:${v}`, { ...e, type: 'qr', name: v, label: `Quick Reply: ${v}` });
            if (doRegex && parts[1] === 'regex') tombs.set(`rx:${v}`, { ...e, type: 'rx', id: v, label: `Regex: ${v}` });
            if (doCards && parts[1] === 'cards') tombs.set(`card:${v}`, { ...e, type: 'card', avatar: v, label: `การ์ด: ${v.replace(/\.png$/i, '')}` });
            if (doPersonas && parts[1] === 'personas') tombs.set(`persona:${v}`, { ...e, type: 'persona', id: v, label: `Persona: ${v}` });
            if (doCp && parts[1] === 'connprofiles') tombs.set(`cp:${v}`, { ...e, type: 'cp', id: v, label: `Connection profile: ${v}` });
            if (doWorlds && parts[1] === 'worlds') tombs.set(`wi:${v}`, { ...e, type: 'wi', name: v, label: `Lorebook: ${v}` });
        } else if (doPresets && parts[0] === 'deleted' && parts[1] === 'presets' && parts.length === 4 && PRESET_APIS.includes(parts[2]) && /\.json$/i.test(parts[3])) {
            const name = dbxUnseg(parts[3].replace(/\.json$/i, ''));
            tombs.set(`p:${parts[2]}:${name}`, { ...e, type: 'preset', apiId: parts[2], name, label: `${PRESET_LABEL[parts[2]]}: ${name}` });
        } else if (doRegex && parts.length === 1 && parts[0] === 'regexorder.json') {
            regexOrder = e;
        }
    }
    // Only kinds that changed: saved here (itemsDirty), or moved in Dropbox since this browser
    // last matched it. Reading every lorebook, card and preset is the heavy part of a sync.
    const enabled = { preset: doPresets, card: doCards, wi: doWorlds, persona: doPersonas, qr: doQr, rx: doRegex, cp: doCp };
    const bases = itemBases();
    const moved = new Set();
    for (const [key, R] of remote) { const B = bases[key]; if (!B || B.deleted || B.rev !== R.rev) moved.add(kindOfKey(key)); }
    for (const [key, T] of tombs) { const B = bases[key]; if (!remote.has(key) && !(B?.deleted && B.rev === T.rev)) moved.add(kindOfKey(key)); }
    for (const [key, B] of Object.entries(bases)) {
        if (key.includes(':') && !B?.deleted && !remote.has(key) && !tombs.has(key)) moved.add(kindOfKey(key)); // gone from Dropbox
    }
    if (bases[REGEX_ORDER_KEY]?.rev !== regexOrder?.rev) moved.add('rx');
    // Personas matched before pictures counted: look at them once so the pictures go across.
    if (Object.entries(bases).some(([k, B]) => k.startsWith('persona:') && B && !B.deleted && B.rev && B.hash !== 'invalid' && !isPersonaHashV2(B.hash))) moved.add('persona');
    // "ซิงค์ตอนนี้" compares everything; so does an automatic sync every so often (safety net).
    if (!auto) {
        itemsSweepDone.clear();
        for (const k of ITEM_KINDS) itemsDirty.add(k);
    } else if (Date.now() - itemsFullAt > ITEMS_FULL_EVERY_MS) {
        for (const k of ITEM_KINDS) if (!itemsSweepDone.has(k)) itemsDirty.add(k);
    }
    const dirty = new Set(itemsDirty);
    itemsDirty.clear();
    if (want.size) moved.add('card'); // their chats are waiting
    const need = new Set(ITEM_KINDS.filter(k => enabled[k] && (dirty.has(k) || moved.has(k))));
    let finished = false;
    let remainingKinds = null;
    const retryKinds = new Set();
    try {
        sync.itemScope = [...need]; // shown by syncState(), for checking what a sync looked at
        if (!need.size) {
            finished = true;
            if (ITEM_KINDS.every(k => !enabled[k] || itemsSweepDone.has(k))) { itemsFullAt = Date.now(); itemsSweepDone.clear(); }
            return;
        }
        await hydrateItemCaches();
        const local = new Map([
            ...(need.has('preset') ? localPresets() : []), ...(need.has('card') ? localCards() : []),
            ...(need.has('wi') ? await localLorebooks() : []), ...(need.has('persona') ? localPersonas() : []),
            ...(need.has('qr') ? await localQuickReplies() : []), ...(need.has('rx') ? localRegex() : []),
            ...(need.has('cp') ? await localConnProfiles() : []),
        ]);
        // Quick Reply module unreachable (or waiting for a reload): leave Dropbox's sets alone.
        const qrReachable = doQr && !!(await quickReplySets());
        if (doQr && !qrReachable) for (const map of [remote, tombs]) for (const k of [...map.keys()]) if (k.startsWith('qr:')) map.delete(k);
        // Only trust "missing here" as a deletion when the local list could really be read.
        const deletesOn = d.syncDeletes !== false;
        // An empty character / persona list means "not loaded yet", never "all deleted".
        const listedHere = type => (type === 'qr' ? qrReachable : type === 'rx' ? Array.isArray(ctx().extensionSettings?.regex)
            : type === 'cp' ? Array.isArray(connProfiles())
            : type === 'wi' ? typeof ctx().getWorldInfoNames === 'function'
            : type === 'preset' ? PRESET_APIS.some(a => !!presetManager(a)?.getPresetList)
            : type === 'card' ? (ctx().characters?.length ?? 0) > 0
            : type === 'persona' ? Object.keys(ctx().powerUserSettings?.personas || {}).length > 0 : false);
        // What is new or moved on either side first: telling a matched item apart from one edited
        // here means reading it (a request per card on a lazy-loading server), and a run with many
        // cards would spend its 15 s on those and never reach a card just added.
        const settled = k => { const B = bases[k]; return !!(B && !B.deleted && local.has(k) && remote.get(k)?.rev === B.rev); };
        const deleted = deletedHere();
        // Deleted while this run was reading the lists: the card read above is on its way out.
        for (const a of cardsGoing.keys()) local.delete(`card:${a}`);
        // A deletion marker this device already followed (nothing here, base says deleted at that
        // marker) has nothing left to do: leave it out rather than count it as one more to check.
        const followed = k => { const T = tombs.get(k), B = bases[k]; return !!(T && !remote.has(k) && !local.has(k) && !deleted.has(k) && B?.deleted && B.rev === T.rev); };
        const keys = [...new Set([...remote.keys(), ...local.keys(), ...tombs.keys()])].filter(k => need.has(kindOfKey(k)) && !followed(k))
            .sort((a, b) => (want.has(b) - want.has(a)) || (settled(a) - settled(b)));
        const deadline = auto ? Date.now() + 15_000 : Infinity;
        // Check persona pictures in parallel (HEAD/cache) so many personas don't stall the serial loop.
        const prefetchedPersonaImg = new Map();
        if (need.has('persona')) {
            const pItems = keys.map(k => local.get(k)).filter(L => L?.type === 'persona');
            if (pItems.length > 1) {
                const warmUntil = deadline - 4_000;
                await runPool(pItems, 4, async L => {
                    if (Date.now() >= warmUntil || (auto && userWaiting())) return;
                    try { prefetchedPersonaImg.set(L.id, (await readPersonaImage(L.id)).h); } catch { /* main loop reports errors */ }
                });
            }
        }
        const hashFor = L => (L.type === 'persona' && prefetchedPersonaImg.has(L.id)
            ? personaHash(L.obj, prefetchedPersonaImg.get(L.id))
            : itemHash(L));
        const cardsApplied = [];
        let personasApplied = 0;
        const skippedSuspiciousCp = [];
        const noteSkippedCp = item => {
            if (!item) return;
            const name = String(item.obj?.name || item.id || '');
            const sig = `${item.id}:${String(item.obj?.['api-url'] ?? '')}`;
            if (!skippedSuspiciousCp.some(x => x.sig === sig)) skippedSuspiciousCp.push({ sig, name });
        };
        let i = 0;
        for (; i < keys.length && Date.now() < deadline && !(auto && userWaiting()); i++) {
            const key = keys[i];
            const R = remote.get(key), T = tombs.get(key);
            let L = local.get(key);
            let B = itemBase(key);
            const label = (L || R || T).label;
            syncProgress(`กำลังตรวจ preset/การ์ด/lorebook/persona/QR/regex/profile ${i + 1}/${keys.length}…`, `preset/การ์ด/อื่น ๆ ${i + 1}/${keys.length}`);
            let keyErr = false;
            try {
                if (L && deleted.has(key)) {
                    // Deleted here, yet still listed. ST's list can stay behind a delete for minutes on a
                    // phone, or keep the card after the app was put away mid-delete (cardsGoing only lasts
                    // the session, 10 minutes at most): ask the server before taking it for made again.
                    if (L.type === 'card' && !(await cardOnServer(L.avatar))) { local.delete(key); L = undefined; }
                    else { forgetDeletedHere(key); deleted.delete(key); } // made again here
                }
                if (key.startsWith('persona:') && B && !B.deleted && B.rev && B.hash !== 'invalid' && !isPersonaHashV2(B.hash)) {
                    B = await migratePersonaBase(key, B, L, R);
                }
                if (!R && T) {
                    // Deleted on another device.
                    if (!L) { setItemBase(key, { deleted: true, rev: T.rev }); forgetDeletedHere(key); deleted.delete(key); continue; }
                    if ((L.type === 'card' || L.type === 'persona') && !(await tombIsExplicit(T))) {
                        // A 2.7.0 marker: maybe just a rename elsewhere. Keep it and send it back up.
                        await keepDeletedItem(L);
                        out.itemsSent++;
                        continue;
                    }
                    if (B?.deleted && B.rev === T.rev) {
                        // Deleted here at this marker. A card still listed may just be ST's list lagging behind.
                        if (L.type === 'card' && !(await cardOnServer(L.avatar))) continue;
                        if (L.skipUpload) { noteSkippedCp(L); continue; }
                        await keepDeletedItem(L); out.itemsSent++; continue; // made again here since
                    }
                    // Cards and personas are never removed from this device without asking.
                    if (L.type !== 'card' && L.type !== 'persona' && B && !B.deleted && (await hashFor(L)) === B.hash && !(await inUseHere(L))) {
                        badgeApply(label);
                        await deleteItemLocally(L);
                        setItemBaseWritten(key, { deleted: true, rev: T.rev });
                        out.itemsApplied.push(`ลบ ${label}`);
                        continue;
                    }
                    const waitingDel = sync.decisions.find(x => x.kind === 'itemdel' && x.t.key === key && x.rev === T.rev);
                    if (!waitingDel || !auto) {
                        out.decisions.push({ kind: 'itemdel', t: { key, label: L.type === 'card' ? `${label} (${L.avatar})` : label, chatId: '' }, rev: T.rev, item: L, when: Date.parse(T.server_modified) || 0, local: { count: 0 }, remote: { count: 0 } });
                    } else out.decisions.push(waitingDel);
                    continue;
                }
                if (!R) {
                    if (!L) continue;
                    // Not in Dropbox yet (or deleted there): send it (unless URL looks like an API key).
                    if (L.skipUpload) { noteSkippedCp(L); continue; }
                    await uploadItem(L, await hashFor(L), null);
                    out.itemsSent++;
                    continue;
                }
                // Matched once, now missing here, yet nobody deleted or renamed it here and its chats
                // wait in Dropbox (e.g. an import that didn't stick): bring it in again.
                const comeBack = !L && want.has(key) && B && !B.deleted && !B.renamed && !deleted.has(key);
                // A card, persona, lorebook or preset the user deleted here goes, even if Dropbox got a newer copy
                // from a device that hadn't heard of the deletion yet, or this device never matched it (that copy
                // stays restorable in Dropbox for ~30 days). Otherwise it would be imported straight back here.
                if (!L && ['wi', 'preset', 'card', 'persona'].includes(R.type) && deleted.has(key) && listedHere(R.type)) {
                    if (deletesOn) {
                        await deleteItemEverywhere({ ...R, key });
                        out.itemsSent++;
                    }
                    forgetDeletedHere(key);
                    deleted.delete(key);
                    if (!deletesOn) setItemBase(key, { rev: R.rev, hash: B?.hash ?? null }); // don't bring it back either
                    continue;
                }
                // Deleted on this device (by the user here, or agreed to when another device deleted it),
                // and now back in Dropbox: a device that hadn't followed the deletion (an older version
                // of this extension, or one away while it happened) sent it up again. Don't import it
                // without asking; it would come back on every device.
                if (!L && B?.deleted && ['wi', 'preset', 'card', 'persona'].includes(R.type)) {
                    if (listedHere(R.type)) {
                        out.decisions.push({
                            kind: 'itemback', t: { key, label: R.type === 'card' ? `${label} (${R.avatar})` : label, chatId: '' },
                            rev: R.rev, entry: R, item: null, when: Date.parse(R.client_modified) || Date.parse(R.server_modified) || 0,
                            local: { count: 0 }, remote: { count: 0 },
                        });
                    }
                    continue;
                }
                if (B && B.rev === R.rev && !comeBack) {
                    if (!L) {
                        // Deleted here since the last match (cards, personas, lorebooks and presets: only when the user deleted it here).
                        const explicitOnly = R.type === 'card' || R.type === 'persona' || R.type === 'wi' || R.type === 'preset';
                        if (DELETABLE[R.type] && deletesOn && listedHere(R.type) && (!explicitOnly || deleted.has(key))) {
                            await deleteItemEverywhere({ ...R, key });
                            forgetDeletedHere(key);
                            out.itemsSent++;
                        }
                        continue;
                    }
                    const lh = await hashFor(L);
                    if (lh !== B.hash) {
                        if (L.skipUpload) { noteSkippedCp(L); continue; }
                        await uploadItem(L, lh, R.rev);
                        out.itemsSent++;
                    }
                    continue;
                }
                const waiting = sync.decisions.find(x => x.kind === 'item' && x.t.key === key && x.rev === R.rev);
                if (waiting && auto) { out.decisions.push(waiting); continue; }
                let content;
                try { content = await downloadItem(R); } catch (e) {
                    if (!e?.invalid) throw e;
                    // Not retried until Dropbox has another revision; a valid copy here is sent over it.
                    setItemBase(key, { rev: R.rev, hash: 'invalid' });
                    out.itemsInvalid.push(label);
                    if (L) {
                        if (L.skipUpload) noteSkippedCp(L);
                        else { await uploadItem(L, await hashFor(L), R.rev); out.itemsSent++; }
                    }
                    continue;
                }
                if (R.type === 'persona' && content.obj?.name) R.label = `Persona: ${content.obj.name}`;
                if (R.type === 'rx' && content.obj?.scriptName) R.label = `Regex: ${content.obj.scriptName}`;
                if (R.type === 'cp' && content.obj?.name) R.label = `Connection profile: ${content.obj.name}`;
                const lh = L ? await hashFor(L) : null;
                if (lh === content.hash) { setItemBase(key, { rev: R.rev, hash: lh }); continue; }
                if (!L || (B && lh === B.hash)) {
                    badgeApply(L?.label ?? R.label);
                    await applyItem(R, content, L);
                    setItemBaseWritten(key, { rev: R.rev, hash: await hashAfterApply(R, content, key) });
                    if (R.type === 'card') cardsApplied.push({ key, rev: R.rev });
                    if (R.type === 'persona') personasApplied++;
                    out.itemsApplied.push(L?.label ?? R.label);
                    continue;
                }
                if (B && content.hash === B.hash) {
                    if (L.skipUpload) { noteSkippedCp(L); continue; }
                    await uploadItem(L, lh, R.rev);
                    out.itemsSent++;
                    continue;
                }
                if (L?.skipUpload) noteSkippedCp(L);
                out.decisions.push({
                    kind: 'item', t: { key, label, chatId: '' }, rev: R.rev, entry: R, item: L,
                    diff: R.type === 'persona' ? personaDiff(L.obj, content.obj) : null,
                    when: Date.parse(R.client_modified) || Date.parse(R.server_modified) || 0,
                    local: { count: 0 }, remote: { count: 0 },
                });
            } catch (e) {
                keyErr = true;
                if (e?.stale) { out.retry = true; retryKinds.add(kindOfKey(key)); continue; } // cut on returning to the app: next round
                console.warn(LOG, 'item sync', key, e);
                out.errors.push(`${label}: ${e?.message ?? e}`);
                if (/Dropbox (ขอให้รอ|ยกเลิกสิทธิ์)/.test(String(e?.message))) break;
            } finally {
                if (!keyErr) checkedKeys?.add(key);
            }
        }
        if (skippedSuspiciousCp.length) {
            const toWarn = auto ? skippedSuspiciousCp.filter(x => !cpSuspiciousWarned.has(x.sig)) : skippedSuspiciousCp;
            for (const x of skippedSuspiciousCp) cpSuspiciousWarned.add(x.sig);
            if (toWarn.length) {
                const names = toWarn.map(x => x.name).join('”, “');
                toast.warn(`ข้ามการอัปโหลด Connection profile “${names}” เพราะช่อง URL มีค่าคล้าย API key (กันคีย์หลุดขึ้น Dropbox)`, 'ซิงค์');
            }
        }
        const yielded = auto && userWaiting();
        if (yielded) { out.yielded = true; out.retry = true; }
        if (need.has('cp') && !yielded) {
            try { await dedupeConnProfiles(out); } catch (e) { out.errors.push(`Connection profile ซ้ำ: ${e?.message ?? e}`); }
        }
        if (personasApplied) await refreshPersonaList();
        const notListed = await refreshCardsAfter(cardsApplied);
        if (notListed.length) out.errors.push(`นำเข้าการ์ดแล้วแต่ไม่ขึ้นในรายการตัวละคร: ${notListed.map(x => x.replace(/^card:/, '')).join(', ')}`);
        if (need.has('rx') && Date.now() < deadline && !yielded) {
            try { await syncRegexOrder(regexOrder, out); } catch (e) { out.errors.push(`ลำดับ regex: ${e?.message ?? e}`); }
        }
        // Flush settings.json right away when the sync updated personas, regex or connection profiles,
        // so switching apps on iOS doesn't beat ST's ~1 s debounced save.
        if (unsavedHere.size && typeof ctx().saveSettings === 'function') {
            try { await ctx().saveSettings(); } catch (e) { console.warn(LOG, 'saveSettings', e); }
        }
        finished = i >= keys.length && !yielded;
        out.itemsMore = !finished;
        if (!finished) {
            remainingKinds = new Set();
            for (let j = i; j < keys.length; j++) remainingKinds.add(kindOfKey(keys[j]));
            if (need.has('rx') && (Date.now() >= deadline || yielded)) remainingKinds.add('rx');
            if (need.has('cp') && yielded) remainingKinds.add('cp');
            for (const k of need) if (!remainingKinds.has(k) && !retryKinds.has(k)) itemsSweepDone.add(k);
        }
        if (finished) {
            // Matched once, now gone from both sides: nothing left to compare.
            for (const [key, B] of Object.entries(bases)) {
                if (key.includes(':') && need.has(kindOfKey(key)) && !B?.deleted && !remote.has(key) && !tombs.has(key) && !local.has(key)) setItemBase(key, null);
            }
            for (const k of need) if (!retryKinds.has(k)) itemsSweepDone.add(k);
            if (ITEM_KINDS.every(k => !enabled[k] || itemsSweepDone.has(k))) {
                itemsFullAt = Date.now();
                itemsSweepDone.clear();
            }
            // Item deletion markers older than MARKER_KEEP_DAYS this device has followed (nothing
            // here, base deleted at that marker), or whose item is back in Dropbox.
            // Only kinds compared this run have their local list read; the rest wait for a full run.
            if (prune && !ITEM_KINDS.every(k => !enabled[k] || need.has(k))) prune.done = false;
            if (prune) {
                const oldTombs = [];
                for (const [key, T] of tombs) {
                    if (!need.has(kindOfKey(key)) || !markerIsOld(T, prune)) continue;
                    const B = itemBase(key);
                    if (!remote.has(key) && !(B?.deleted && B.rev === T.rev && !local.has(key) && !deleted.has(key))) continue;
                    oldTombs.push({ key, f: T });
                }
                if (oldTombs.length) {
                    syncProgress(`ล้างป้ายลบที่เก่ากว่า ${MARKER_KEEP_DAYS} วัน…`, 'ล้างป้ายลบเก่า');
                    prune.items += await pruneMarkersBatch(oldTombs, prune);
                }
            }
        } else if (prune) {
            prune.done = false;
        }
    } finally {
        if (!finished) {
            const redo = remainingKinds ?? dirty;
            for (const k of redo) itemsDirty.add(k); // cut short (time limit, error): look again next time
        }
        for (const k of retryKinds) itemsDirty.add(k);
        await flushItemCaches().catch(() => null);
    }
}

/** "Use Dropbox's" / "use this side's" / (presets) "keep both" for an item changed on both sides. */
async function resolveItem(x, how) {
    const key = x.t.key;
    if (how === 'local') {
        const item = (await localItemsOf(x.item.type)).get(key);
        if (!item) throw new Error('ไม่มีในเครื่องนี้แล้ว');
        if (item.skipUpload) {
            throw new Error(`ข้ามการอัปโหลด Connection profile “${item.obj?.name || item.id}” เพราะช่อง URL มีค่าคล้าย API key (กันคีย์หลุดขึ้น Dropbox)`);
        }
        await uploadItem(item, await itemHash(item), x.rev);
        return;
    }
    const content = await downloadItem(x.entry);
    if (how === 'both') {
        const copy = `${x.entry.name} (Dropbox)`;
        await applyPreset(x.entry.apiId, copy, structuredClone(content.obj));
        const presets = localPresets();
        const copied = presets.get(`p:${x.entry.apiId}:${copy}`);
        if (copied) await uploadItem(copied, presetHash(copied.obj), itemBase(copied.key)?.rev ?? null);
        const item = presets.get(key);
        if (item) await uploadItem(item, presetHash(item.obj), x.rev);
        return copy;
    }
    await applyItem(x.entry, content, x.item);
    setItemBaseWritten(key, { rev: x.rev, hash: await hashAfterApply(x.entry, content, key) });
    if (x.entry.type === 'card') await refreshCardsAfter([{ key, rev: x.rev }]);
    if (x.entry.type === 'persona') await refreshPersonaList();
}

// ---------------------------------------------------------------- leftovers from Pocky chat vault
//
// Pocky keeps every snapshot uncompressed in its own IndexedDB database, and
// uninstalling the extension does not remove it. These helpers read it one
// record at a time (never getAll — that is what made Safari run out of memory),
// import what matters, and delete it.

const POCKY_DB = 'sillytavern-chat-vault';
const POCKY_LATEST = 'latest-backups';
const POCKY_HISTORY = 'backup-history';

/** true / false, or null when the browser can't list databases. */
async function pockyDbExists() {
    if (typeof indexedDB?.databases !== 'function') return null;
    try { return (await indexedDB.databases()).some(d => d.name === POCKY_DB); } catch { return null; }
}

/** Open Pocky's database without creating it; resolves null when it doesn't exist. */
function openPockyDb() {
    return new Promise((resolve, reject) => {
        let created = false;
        const req = indexedDB.open(POCKY_DB);
        req.onupgradeneeded = () => { created = true; };
        req.onsuccess = () => {
            const d = req.result;
            d.onversionchange = () => d.close();
            if (created) { d.close(); indexedDB.deleteDatabase(POCKY_DB); resolve(null); return; }
            resolve(d);
        };
        req.onerror = () => reject(req.error);
    });
}

function pockyStillInstalled() {
    return !!document.querySelector('[id^="chat_vault_"], [class*="chat-vault-cat"]');
}

async function pockyStats(d) {
    const names = [...d.objectStoreNames];
    const count = async store => (names.includes(store) ? await reqP(d.transaction(store, 'readonly').objectStore(store).count()) : 0);
    return { chats: await count(POCKY_LATEST), history: await count(POCKY_HISTORY) };
}

function pockyToSnapshot(r) {
    const content = String(r?.content ?? '');
    if (!content.trim() || !r?.chatId) return null;
    const d = deriveFromJsonl(content);
    if (!d.count) return null;
    const isGroup = r.entityType === 'group';
    const entity = String(r.entityId ?? '');
    const chatId = String(r.chatId);
    return {
        d,
        jsonl: content,
        meta: {
            key: `${isGroup ? 'g' : 'c'}:${entity}:${chatId}`,
            type: isGroup ? 'group' : 'character',
            chatId,
            groupId: isGroup ? entity : null,
            avatar: isGroup ? null : entity,
            label: String(r.characterName || entity || chatId),
            ts: Date.parse(r.savedAt) || Date.now(),
            hash: d.hash,
            count: d.count,
            preview: d.preview,
            previewName: d.previewName,
            swipe: d.swipe,
            rawSize: content.length,
            reason: 'import',
            source: 'pocky',
            note: r.isCheckpoint && r.checkpointName ? String(r.checkpointName).slice(0, 80) : '',
            shrunk: false,
            mergedSwipes: 0,
            sv: SNAP_VERSION,
        },
    };
}

/** Import each chat's newest Pocky backup plus its named checkpoints. */
async function importFromPocky(progress) {
    const pd = await openPockyDb();
    if (!pd) return { added: 0, skipped: 0 };
    try {
        const names = [...pd.objectStoreNames];
        const keys = [];
        if (names.includes(POCKY_LATEST)) {
            for (const k of await reqP(pd.transaction(POCKY_LATEST, 'readonly').objectStore(POCKY_LATEST).getAllKeys())) keys.push([POCKY_LATEST, k]);
        }
        if (names.includes(POCKY_HISTORY)) {
            // Walk the history one record at a time and remember only the checkpoints' keys.
            const store = pd.transaction(POCKY_HISTORY, 'readonly').objectStore(POCKY_HISTORY);
            await new Promise((res, rej) => {
                let n = 0;
                const cur = store.openCursor();
                cur.onsuccess = () => {
                    const c = cur.result;
                    if (!c) return res();
                    if (c.value?.isCheckpoint) keys.push([POCKY_HISTORY, c.primaryKey]);
                    if (++n % 50 === 0) progress?.(`กำลังค้นหาจุดคืนค่าที่ตั้งชื่อไว้… (${n})`);
                    c.continue();
                };
                cur.onerror = () => rej(cur.error);
            });
        }

        const all = await dbAllMeta();
        for (const m of all) if ((m.sv || 0) < SNAP_VERSION) { try { await upgradeSnapshot(m); } catch { /* ignore */ } }
        const seen = new Set(all.map(m => `${m.key}|${m.hash}`));
        let added = 0, skipped = 0;
        for (let i = 0; i < keys.length; i++) {
            progress?.(`กำลังนำเข้า ${i + 1}/${keys.length}…`);
            const [storeName, k] = keys[i];
            let rec;
            try { rec = await reqP(pd.transaction(storeName, 'readonly').objectStore(storeName).get(k)); } catch { skipped++; continue; }
            let snap;
            try { snap = pockyToSnapshot(rec); } catch { snap = null; }
            rec = null;
            if (!snap) { skipped++; continue; }
            const id = `${snap.meta.key}|${snap.meta.hash}`;
            if (seen.has(id)) {
                // Same content already here; still keep a checkpoint's name.
                if (snap.meta.note) {
                    const same = all.find(m => `${m.key}|${m.hash}` === id);
                    if (same && !same.note) { same.note = snap.meta.note; await dbPutMeta(same); }
                }
                skipped++;
                continue;
            }
            const packed = await pack(snap.jsonl);
            snap.meta.size = packed.enc === 'gzip' ? packed.data.size : snap.jsonl.length;
            const newId = await dbAdd(snap.meta, packed, snap.d.sigs);
            all.push({ ...snap.meta, id: newId });
            seen.add(id);
            added++;
        }
        return { added, skipped };
    } finally {
        pd.close();
    }
}

function deletePockyDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(POCKY_DB);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => toast.warn('Pocky ยังเปิดฐานข้อมูลอยู่ในแท็บอื่น — ปิดหรือรีเฟรชแท็บนั้นแล้วการลบจะทำต่อเอง');
    });
}

async function storageUsed() {
    try { return (await navigator.storage?.estimate?.())?.usage ?? null; } catch { return null; }
}

async function refreshPockyPanel() {
    const box = document.getElementById('cab_pocky');
    const info = document.getElementById('cab_pocky_info');
    if (!box || !info) return;
    let exists = await pockyDbExists();
    let stats = null;
    if (exists !== false) {
        try {
            const pd = await openPockyDb();
            if (pd) { stats = await pockyStats(pd); pd.close(); exists = true; } else exists = false;
        } catch (e) { console.warn(LOG, e); }
    }
    box.hidden = !exists;
    if (!exists) return;
    const used = await storageUsed();
    info.textContent = `พบฐานข้อมูลของ Pocky: ${stats?.chats ?? '?'} แชท, ประวัติ ${stats?.history ?? '?'} snapshot (ไม่บีบอัด)`
        + (used != null ? ` · เว็บไซต์นี้ใช้พื้นที่เบราว์เซอร์รวม ${fmtBytes(used)}` : '')
        + (pockyStillInstalled() ? ' · ⚠ Pocky ยังติดตั้งอยู่ ถอนการติดตั้งก่อน ไม่อย่างนั้นมันจะสร้างข้อมูลใหม่ขึ้นมาอีก' : '');
}

function wirePockyPanel() {
    const imp = document.getElementById('cab_pocky_import');
    const del = document.getElementById('cab_pocky_delete');
    const info = document.getElementById('cab_pocky_info');
    if (!imp || !del) return;
    let busy = false;
    const run = fn => async () => {
        if (busy) return;
        busy = true;
        imp.classList.add('disabled'); del.classList.add('disabled');
        try { await fn(); } catch (e) { console.error(LOG, e); toast.err(String(e?.message ?? e)); }
        busy = false;
        imp.classList.remove('disabled'); del.classList.remove('disabled');
    };
    imp.addEventListener('click', run(async () => {
        if (!(await confirmSheet('นำเข้า backup ล่าสุดของแต่ละแชท และจุดคืนค่าที่ตั้งชื่อไว้ จาก Pocky?\n(ประวัติอัตโนมัติอื่น ๆ จะไม่นำเข้า)', { okLabel: 'นำเข้า' }))) return;
        await flush();
        const { added, skipped } = await importFromPocky(t => { info.textContent = t; });
        toast.ok(`นำเข้า ${added} snapshot${skipped ? ` · ข้าม ${skipped} (ซ้ำหรือว่าง)` : ''}`, 'นำเข้าจาก Pocky');
        await refreshPockyPanel();
        updateIndicator();
    }));
    del.addEventListener('click', run(async () => {
        if (pockyStillInstalled() && !(await confirmSheet('Pocky ยังติดตั้งอยู่ ถ้าลบตอนนี้ มันจะเริ่มเก็บข้อมูลใหม่อีก ควรถอนการติดตั้ง Pocky ก่อน\n\nลบต่อเลยไหม?', { okLabel: 'ลบต่อ', danger: true }))) return;
        if (!(await confirmSheet('ลบฐานข้อมูลของ Pocky ทั้งหมดในเบราว์เซอร์นี้?\n\nสิ่งที่ยังไม่ได้นำเข้าจะหายถาวร — backup ของ Chat Auto Backup ไม่ได้รับผลกระทบ', { danger: true }))) return;
        const before = await storageUsed();
        info.textContent = 'กำลังลบ…';
        await deletePockyDb();
        const after = await storageUsed();
        toast.ok(before != null && after != null
            ? `พื้นที่เบราว์เซอร์ ${fmtBytes(before)} → ${fmtBytes(after)} (Safari อาจอัปเดตตัวเลขช้า)`
            : 'ลบแล้ว', 'ลบฐานข้อมูล Pocky แล้ว');
        await refreshPockyPanel();
    }));
}

async function init() {
    // สีที่อ่านออกเสมอ: แผงข้อมูลทึบ สีเน้นตัดกับพื้นจริง (ดู theme-palette.js)
    // ป้ายสถานะลอยแบบ "ปรับตามธีม" ก็ดึงสีจากชุดนี้ (float-colors.js) แล้วคำนวณใหม่เมื่อเปลี่ยนธีม
    try { palette = installThemePalette({ prefix: 'cab' }); palette.onChange(() => applyIndicatorStyle(undefined, { force: true })); } catch (err) { console.warn('[Chat Auto Backup] theme palette', err); }
    settings();
    renderSettings();
    wireEvents();
    startTimer();
    // Ask the browser not to evict our data under storage pressure.
    try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
    try { await db(); } catch (e) { toast.err('เปิด IndexedDB ไม่ได้: ' + (e?.message ?? e)); }
    updateIndicator();
    DIAG.registerCommand(ctx(), 'backup-debug');
    wireDbxPanel();
    setTimeout(checkForNewVersion, 3000);
    wirePockyPanel();
    refreshPockyPanel().catch(e => console.warn(LOG, e));
    console.log(LOG, 'loaded');
}

// expose for debugging / tests
globalThis.ChatAutoBackup = {
    captureNow, store, flush, schedule, dbAllMeta, dbMetaByKey, snapshotText, exportAll, importFile, restoreAsNewChat, openBrowser, checkLoadedChat, backupNow, settings, updateIndicator, cleanText, describeChanges, deriveFromJsonl, cloudTick, cloudPull, syncPull, syncNow, syncSoon, syncCheck, showSyncDecisions, showAttention, checkForNewVersion, reloadWithFreshFiles, VERSION,
    // used by Chat Browser
    api: 2,
    dropboxConnected: () => dbxConnected(),
    syncInUse: () => dbxConnected() && !!dbxSettings().syncSince,
    syncState: () => ({ itemScope: sync.itemScope ?? null, dropbox: sync.dbxCounts ?? null, markersPruned: sync.pruned ?? null, running: cloud.running || badgeBusy(), lastAt: sync.lastAt, decisions: sync.decisions.length, error: sync.error || cloud.error, unsent: cloudUnsent() }),
    cloudInfo: key => (dbxConnected() ? { sent: cloudRecord(key), base: syncBase(key) } : null),
    cleanSyncPlan, cleanSyncApply, cleanLog, cleanRestore, onChatRenamed, noteServerChange,
};

if (typeof jQuery === 'function') jQuery(init); else init();
