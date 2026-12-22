/*
 * Chat Auto Backup — pure sync, hashing, diffing, and path logic (no DOM, no SillyTavern imports).
 * Kept self-contained so it runs directly under `node --test` and is imported by index.js.
 */

export const PREVIEW_LEN = 200;

// cyrb53 — fast non-crypto 53-bit hash, good enough for change detection
export function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function safeFileName(s) {
    return String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'chat';
}

/** Run `fn(item, index)` over `items` with at most `limit` in flight at once. */
export async function runPool(items, limit, fn) {
    const arr = Array.isArray(items) ? items : [...items];
    if (!arr.length) return [];
    const results = new Array(arr.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, limit | 0), arr.length) }, async () => {
        for (;;) {
            const idx = next++;
            if (idx >= arr.length) break;
            results[idx] = await fn(arr[idx], idx);
        }
    });
    await Promise.all(workers);
    return results;
}

// ---------------------------------------------------------------- message text & signatures

// HTML formatting tags: drop the tag, keep the words inside. Every other tag —
// <scene>, <status>, <thinking>, <details>, <div>… (usually regex-rendered
// blocks) — is dropped together with its content.
const INLINE_TAGS = ['a', 'abbr', 'b', 'big', 'blockquote', 'br', 'center', 'cite', 'code', 'del', 'em', 'font',
    'hr', 'i', 'ins', 'kbd', 'mark', 'p', 'q', 'rp', 'rt', 'ruby', 's', 'small', 'span', 'strike', 'strong',
    'sub', 'sup', 'tt', 'u', 'wbr'];
const BLOCK_RE = new RegExp(`<(?!(?:${INLINE_TAGS.join('|')})(?=[\\s/>]))([a-zA-Z][\\w:-]*)(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
const ANY_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;

export function decodeEntities(t) {
    return t.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (_, e) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" }[e]));
}

/** Readable text of a message for previews: tag blocks removed, formatting tags unwrapped. */
export function cleanText(text, { keepLines = false } = {}) {
    const src = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
    const finish = t => {
        t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p\s*>/gi, '\n').replace(ANY_TAG_RE, '');
        t = decodeEntities(t);
        return keepLines
            ? t.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
            : t.replace(/\s+/g, ' ').trim();
    };
    let out = src;
    for (let i = 0; i < 25; i++) { // repeat for nested blocks
        const next = out.replace(BLOCK_RE, ' ');
        if (next === out) break;
        out = next;
    }
    // Whole message wrapped in one custom tag? Then keep the words instead of nothing.
    return finish(out) || finish(src);
}

/** mes-hash | swipe count | selected swipe | whole-message hash */
export function msgSig(m, json, mesHash = hash(String(m?.mes ?? ''))) {
    const sw = Array.isArray(m?.swipes) ? m.swipes.length : 0;
    return `${mesHash}|${sw}|${Number(m?.swipe_id) || 0}|${hash(json)}`;
}

export function sigHash(sigs) {
    return hash(`${sigs.head}\n${sigs.msgs.join('\n')}`);
}

export function lastMsgInfo(m) {
    const sw = Array.isArray(m?.swipes) ? m.swipes.length : 0;
    return {
        preview: cleanText(m?.mes).slice(0, PREVIEW_LEN),
        previewName: m?.name ?? '',
        swipe: sw > 1 ? [(Number(m.swipe_id) || 0) + 1, sw] : null,
    };
}

/** Rebuild signatures + preview from a stored JSONL snapshot. */
export function deriveFromJsonl(text) {
    const lines = String(text).split('\n').filter(l => l.trim());
    let head = '';
    let start = 0;
    if (lines.length) {
        const first = JSON.parse(lines[0]);
        if (first && typeof first === 'object' && !('mes' in first)) { head = hash(lines[0]); start = 1; }
    }
    const msgs = [];
    let last = null;
    for (let i = start; i < lines.length; i++) {
        last = JSON.parse(lines[i]);
        msgs.push(msgSig(last, lines[i]));
    }
    const sigs = { head, msgs };
    return { sigs, hash: sigHash(sigs), count: msgs.length, ...lastMsgInfo(last) };
}

export function fmtIds(ids) {
    const parts = [];
    for (let i = 0; i < ids.length; i++) {
        let j = i;
        while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++;
        parts.push(j > i ? `#${ids[i]}–#${ids[j]}` : `#${ids[i]}`);
        i = j;
    }
    return parts.length > 3 ? `${parts.slice(0, 3).join(', ')} …` : parts.join(', ');
}

/** Human summary of what changed between two snapshots of the same chat. */
export function describeChanges(prev, cur) {
    const A = prev.msgs, B = cur.msgs;
    let p = 0;
    while (p < A.length && p < B.length && A[p] === B[p]) p++;
    let q = 0;
    while (q < A.length - p && q < B.length - p && A[A.length - 1 - q] === B[B.length - 1 - q]) q++;
    const aEnd = A.length - q, bEnd = B.length - q;
    const pairs = Math.min(aEnd, bEnd) - p;

    const out = [];
    const edits = [];
    const swipes = [];
    for (let k = 0; k < pairs; k++) {
        const i = p + k;
        const [, aSw, aSid] = A[i].split('|').map(Number);
        const [, bSw, bSid] = B[i].split('|').map(Number);
        if (bSw > aSw && bSw > 1) swipes.push(`+${bSw - aSw} swipe ที่ #${i} (เลือก ${bSid + 1}/${bSw})`);
        else if (bSw < aSw && aSw > 1) swipes.push(`ลบ swipe ที่ #${i} (เหลือ ${bSw})`);
        else if (bSid !== aSid && bSw > 1) swipes.push(`เปลี่ยนไปใช้ swipe ${bSid + 1}/${bSw} ที่ #${i}`);
        else edits.push(i);
    }
    if (bEnd - p > pairs) {
        const from = p + pairs, to = bEnd - 1;
        out.push(`+${to - from + 1} ข้อความ (${fmtIds(from === to ? [from] : [from, to]).replace(', ', '–')})`);
    }
    if (aEnd - p > pairs) {
        const from = p + pairs, to = aEnd - 1;
        out.push(`ลบ ${to - from + 1} ข้อความ (${fmtIds(from === to ? [from] : [from, to]).replace(', ', '–')})`);
    }
    out.push(...swipes);
    if (edits.length) out.push(`แก้ ${fmtIds(edits)}`);
    if (!out.length) out.push(prev.head !== cur.head ? 'ข้อมูลแชทเปลี่ยน (ไม่มีข้อความเปลี่ยน)' : 'ไม่มีอะไรเปลี่ยน');
    return out;
}

// ---------------------------------------------------------------- Dropbox path & header encoding

/** Dropbox-API-Arg is an HTTP header: JSON with every non-ASCII char as \uXXXX. */
export function dbxArg(obj) {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Path segments: percent-encode only what Dropbox or file systems dislike, so names stay readable.
export function dbxSeg(t) {
    return String(t).replace(/[%\/\\<>:"|?*\u0000-\u001f]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
        .replace(/[. ]$/, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function dbxUnseg(t) {
    return String(t).replace(/%([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function dbxPathOf(m) {
    const entity = m.type === 'group' ? m.groupId : m.avatar;
    return `/${m.type === 'group' ? 'group' : 'character'}/${dbxSeg(entity)}/${dbxSeg(m.chatId)}.jsonl`;
}

/** Marker left when a chat is deleted, so the other devices delete it too: /deleted/<type>/<entity>/<chat>.json */
export function dbxTombPathOf(m) {
    return `/deleted${dbxPathOf(m).replace(/\.jsonl$/, '.json')}`;
}

/** Parse a Dropbox path if it is a chat (.jsonl) or chat deletion marker (/deleted/…/*.json). */
export function parseChatPath(path) {
    const parts = String(path || '').split('/').filter(Boolean);
    const tomb = parts[0] === 'deleted';
    if (tomb) parts.shift();
    if (parts.length !== 3 || !['character', 'group'].includes(parts[0])) return null;
    if (!(tomb ? /\.json$/i : /\.jsonl$/i).test(parts[2])) return null;
    return {
        tomb,
        type: parts[0],
        owner: dbxUnseg(parts[1]),
        chatId: dbxUnseg(parts[2].replace(/\.jsonl?$/i, '')),
    };
}

// ---------------------------------------------------------------- chat sync state & comparison

/** Same layout as msgSig (so describeChanges can read it), but from content only. */
export function syncMsgKey(m) {
    return syncMsgKeyWith(m, hash(String(m?.mes ?? '')));
}

/** syncMsgKey with the message text's hash already made (captureNow has it from msgSig). */
export function syncMsgKeyWith(m, mesHash) {
    const sw = Array.isArray(m?.swipes) ? m.swipes.map(x => String(x ?? '')) : null;
    const sid = sw ? Number(m?.swipe_id) || 0 : 0;
    const body = JSON.stringify([String(m?.name ?? ''), !!m?.is_user, !!m?.is_system, String(m?.mes ?? ''), sw, sid]);
    return `${mesHash}|${sw ? sw.length : 0}|${sid}|${hash(body)}`;
}

export function parseJsonl(text) {
    const out = [];
    for (const line of String(text).split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* skip a broken line, as ST does */ }
    }
    return out;
}

export const toJsonl = arr => arr.map(x => JSON.stringify(x)).join('\n');

/** Snapshot hash of a JSONL text ('' when it can't be read), to recognise this browser's own uploads. */
export function jsonlHash(text) {
    try { return deriveFromJsonl(text).hash; } catch { return ''; }
}

// Chat metadata keys that differ per server or per load and say nothing about the chat.
export const META_VOLATILE = ['integrity', 'tainted', 'lastInContextMessageId'];

export function stableJson(v) {
    if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
    return JSON.stringify(v) ?? 'null';
}

/** Signature of a chat's metadata; null when the file has no header (unknown, never a difference). */
export function metaSig(head) {
    if (!head) return null;
    const m = { ...(head.chat_metadata ?? {}) };
    for (const k of META_VOLATILE) delete m[k];
    return hash(stableJson(m));
}

export const metaEq = (a, b) => a == null || b == null || a === b;

/** Signature of each chat metadata key (volatile ones left out); null when the file has no header. */
export function metaKeySigs(head) {
    if (!head) return null;
    const out = {};
    for (const [k, v] of Object.entries(head.chat_metadata ?? {})) {
        if (!META_VOLATILE.includes(k)) out[k] = hash(stableJson(v));
    }
    return out;
}

/** Header + messages of a chat, with content signatures. */
export function chatState(arr) {
    const list = Array.isArray(arr) ? arr.filter(x => x && typeof x === 'object') : [];
    const head = list.length && !('mes' in list[0]) ? list[0] : null;
    const msgs = head ? list.slice(1) : list;
    const keys = msgs.map(syncMsgKey);
    return { head, msgs, keys, sig: hash(keys.join('\n')), meta: metaSig(head), mk: metaKeySigs(head), count: msgs.length };
}

/**
 * Chat metadata when both sides changed it since the last match. With the last match's key
 * signatures (`baseKeys`) it is a per-key three-way merge: a key changed or REMOVED on one side
 * only keeps that side's change, so a key removed here (e.g. a Chat Lore link) doesn't come back
 * from Dropbox. A key both sides changed goes to Dropbox. Without them: this side's keys that
 * Dropbox lacks are kept, Dropbox wins on keys both have.
 */
export function mergeChatMeta(localMeta, remoteMeta, baseKeys) {
    const local = localMeta ?? {}, remote = remoteMeta ?? {};
    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    if (!baseKeys || typeof baseKeys !== 'object') return { ...local, ...remote };
    const out = {};
    const sig = (o, k) => (has(o, k) ? hash(stableJson(o[k])) : undefined);
    for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
        let side;
        if (META_VOLATILE.includes(k)) side = has(remote, k) ? remote : local;
        else {
            const l = sig(local, k), r = sig(remote, k), b = baseKeys[k];
            side = l === r || r === b ? local : remote;
        }
        if (has(side, k)) out[k] = side[k];
    }
    return out;
}

/** True when b is a continued from a: same messages, then more (b may also have more swipes on a's last). */
export function isAncestor(a, b) {
    const n = a.count;
    if (n > b.count) return false;
    if (n === 0) return true;
    for (let i = 0; i < n - 1; i++) if (a.keys[i] !== b.keys[i]) return false;
    if (a.keys[n - 1] === b.keys[n - 1]) return true;
    const x = a.msgs[n - 1], y = b.msgs[n - 1];
    if (String(x?.name ?? '') !== String(y?.name ?? '') || !!x?.is_user !== !!y?.is_user) return false;
    const swipesOf = m => (Array.isArray(m.swipes) && m.swipes.length ? m.swipes : [m.mes ?? '']).map(t => String(t ?? ''));
    const xs = swipesOf(x), ys = swipesOf(y);
    return xs.length <= ys.length && xs.every((t, i) => ys[i].startsWith(t));
}

/**
 * Pure classification of a remote chat against a local chat and last-synced base.
 * Returns one of: 'agree' | 'gone' | 'create' | 'new' | 'push' | 'meta' |
 * 'forward' | 'shorter' | 'changed' | 'check_history'.
 */
export function classifyChatSync({ local, remote, base, syncSince = 0, serverModifiedMs = 0 }) {
    if (!local.count) {
        if (base && !base.skipped) return 'gone';
        const since = Number(syncSince) || 0;
        return !base && since && (Number(serverModifiedMs) || 0) >= since ? 'create' : 'new';
    }
    if (local.sig === remote.sig) {
        if (metaEq(local.meta, remote.meta)) return 'agree';
        if (base && !base.skipped && base.meta === remote.meta) return 'push';
        return 'meta';
    }
    if (base && !base.skipped && base.sig === local.sig) {
        if (isAncestor(local, remote)) return 'forward';
        return local.count >= 6 && remote.count < local.count * 0.6 ? 'shorter' : 'changed';
    }
    if (isAncestor(remote, local)) return 'agree';
    if (isAncestor(local, remote)) return 'forward';
    return 'check_history';
}

/**
 * Turn remote `list_folder/continue` entries into a chat-only delta list when every remote
 * change is a chat file or chat deletion marker whose character/group is already here.
 * Returns null when any non-chat item, missing character, or ambiguous deletion is present
 * (in which case the caller runs a full syncPull).
 */
export function filterDeltaChatEntries(allEntries, { ownRevs, ownGone, resolveTarget }) {
    const byPath = new Map();
    for (const e of allEntries) {
        if (!e || e['.tag'] === 'folder') continue;
        const p = String(e.path_lower || e.path_display || '').toLowerCase();
        if (p) byPath.set(p, e);
    }
    const parse = e => {
        const parsed = parseChatPath(e?.path_display || e?.path_lower || '');
        return parsed ? { tomb: parsed.tomb, t: resolveTarget(parsed.type, parsed.owner, parsed.chatId) } : null;
    };
    const chatFiles = new Map(); // key -> { f, tomb: false, t }
    const chatTombs = new Map(); // key -> { f, tomb: true, t }
    const deleted = [];
    for (const e of byPath.values()) {
        if (e['.tag'] === 'file') {
            if (ownRevs?.has(e.rev)) continue;
            const parsed = parse(e);
            if (!parsed) return null; // card, preset, lorebook, persona, QR, regex, CP… -> full sync
            if (!parsed.tomb && parsed.t.missing) return null; // character missing -> let full sync fetch card first
            if (parsed.tomb) chatTombs.set(parsed.t.key, { f: e, tomb: true, t: parsed.t });
            else chatFiles.set(parsed.t.key, { f: e, tomb: false, t: parsed.t });
        } else if (e['.tag'] === 'deleted') {
            const p = String(e.path_lower || e.path_display || '').toLowerCase();
            if (ownGone?.has(p)) continue;
            deleted.push(e);
        }
    }
    // Same chat key appearing as both file and tomb in one delta: let full sync resolve.
    for (const k of chatTombs.keys()) if (chatFiles.has(k)) return null;
    // Every remote deletion must pair with a tomb (chat deleted) or restored chat file in this delta.
    for (const e of deleted) {
        const parsed = parse(e);
        if (!parsed) return null;
        if (parsed.tomb) { if (!chatFiles.has(parsed.t.key)) return null; }
        else { if (!chatTombs.has(parsed.t.key)) return null; }
    }
    const list = [...chatFiles.values(), ...chatTombs.values()];
    if (!list.length) return [];
    const modified = x => Date.parse(x.f.server_modified) || 0;
    return list.sort((a, b) => modified(b) - modified(a));
}

// ---------------------------------------------------------------- item hashing

/**
 * Drop empty values (undefined, null, "", false, [], {}) so that SillyTavern filling in
 * defaults when it re-saves a card or preset doesn't count as a change.
 */
export function lean(v) {
    if (Array.isArray(v)) return v.map(lean);
    if (v && typeof v === 'object') {
        const out = {};
        for (const [k, x] of Object.entries(v)) {
            const y = lean(x);
            if (y === undefined || y === null || y === '' || y === false) continue;
            if (Array.isArray(y) && !y.length) continue;
            if (y && typeof y === 'object' && !Array.isArray(y) && !Object.keys(y).length) continue;
            out[k] = y;
        }
        return out;
    }
    return v;
}

/** Hash of a card's content (its "data"), the same whether read from ST or from an exported PNG. */
export function cardDataHash(card) {
    const raw = card?.data ?? card ?? {};
    const data = raw?.extensions && 'fav' in raw.extensions
        ? { ...raw, extensions: { ...raw.extensions, fav: undefined } } // per-user, cleared on export
        : raw;
    return hash(stableJson(lean(data)));
}

// A persona's hash covers its picture too (before 2.10.3 it didn't, so a picture changed or
// added after the persona was first sent never travelled). The prefix tells the two apart.
export const PERSONA_HASH_V = 'p2:';
export const isPersonaHashV2 = h => typeof h === 'string' && h.startsWith(PERSONA_HASH_V);
export const personaHashV1 = obj => hash(stableJson(lean({ name: obj?.name, descriptor: obj?.descriptor })));
export const personaHash = (obj, imgHash) => PERSONA_HASH_V + hash(stableJson(lean({ name: obj?.name, descriptor: obj?.descriptor, img: imgHash ?? null })));
export const isImageDataUrl = v => typeof v === 'string' && v.startsWith('data:image/');
/** The hash of a persona file's picture as it is in Dropbox. */
export const remotePersonaHash = obj => personaHash(obj, isImageDataUrl(obj?.image) ? hash(obj.image) : null);

// ---------------------------------------------------------------- sync decisions

/** Identity of a pending sync decision (survives background sync cloning `{ ...waiting, t }`). */
export function decisionMatches(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const ak = a.t?.key, bk = b.t?.key;
    return !!ak && ak === bk && a.kind === b.kind && a.rev === b.rev;
}

/** Remove one resolved decision from a list, even when a background sync replaced the object reference. */
export function removeDecision(decisions, target) {
    return (decisions || []).filter(x => !decisionMatches(x, target));
}

/**
 * Replace decisions for inspected keys (or all decisions when `checkedKeys` is null/undefined).
 * Preserves untouched decisions when a background sync yields early for a user action.
 */
export function mergeSyncDecisions(prev, next, checkedKeys = null) {
    const incoming = next || [];
    if (!checkedKeys) return [...incoming];
    const kept = (prev || []).filter(x => !checkedKeys.has(x?.t?.key));
    const out = [...kept];
    for (const item of incoming) {
        if (!out.some(x => decisionMatches(x, item))) out.push(item);
    }
    return out;
}

// ---------------------------------------------------------------- connection profile URL guard

const API_KEY_PREFIX_RE = /^(?:sk-|AIza|gsk_|xai-|hf_)/;
const BEARER_PREFIX_RE = /^bearer\s+/i;
const BARE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/;

function looksLikeKeyValue(v) {
    const s = String(v ?? '').trim();
    if (!s) return false;
    return API_KEY_PREFIX_RE.test(s) || BEARER_PREFIX_RE.test(s) || BARE_TOKEN_RE.test(s);
}

/**
 * Inspect a Connection Profile `api-url` value to catch API keys accidentally
 * pasted or AutoFilled into the URL field before they can sync to Dropbox.
 */
export function isSuspiciousApiUrl(raw) {
    if (raw == null) return { suspicious: false, reason: 'empty' };
    const s = String(raw).trim();
    if (!s) return { suspicious: false, reason: 'empty' };
    if (BEARER_PREFIX_RE.test(s) || API_KEY_PREFIX_RE.test(s)) {
        return { suspicious: true, reason: 'looks_like_api_key' };
    }
    if (/\s/.test(s)) return { suspicious: true, reason: 'contains_whitespace' };
    if (!s.includes('://') && BARE_TOKEN_RE.test(s)) {
        return { suspicious: true, reason: 'looks_like_api_key' };
    }
    if (!/^https?:\/\//i.test(s)) return { suspicious: true, reason: 'missing_scheme' };
    let url;
    try { url = new URL(s); } catch { return { suspicious: true, reason: 'invalid_url' }; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { suspicious: true, reason: 'invalid_url' };
    }
    const host = url.hostname.toLowerCase();
    const isIpv6 = /^\[[0-9a-f:]+\]$/.test(host);
    if (!host || (host !== 'localhost' && !isIpv6 && (!host.includes('.') || host === '.'))) {
        return { suspicious: true, reason: 'invalid_host' };
    }
    for (const part of [url.username, url.password]) {
        if (!part) continue;
        let decoded = part;
        try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
        if (looksLikeKeyValue(part) || looksLikeKeyValue(decoded)) {
            return { suspicious: true, reason: 'embedded_key' };
        }
    }
    return { suspicious: false, reason: 'ok' };
}

/**
 * Sanitize an incoming connection profile from Dropbox: if its `api-url` looks
 * suspicious and this device already has a clean local `api-url`, preserve the local URL.
 */
export function sanitizeIncomingConnProfile(incomingObj, existingLocalObj = null) {
    const profile = structuredClone(incomingObj);
    const check = isSuspiciousApiUrl(profile?.['api-url']);
    if (check.suspicious && existingLocalObj && existingLocalObj['api-url']) {
        const localCheck = isSuspiciousApiUrl(existingLocalObj['api-url']);
        if (!localCheck.suspicious && localCheck.reason !== 'empty') {
            profile['api-url'] = existingLocalObj['api-url'];
            return { profile, preservedLocalUrl: true, reason: check.reason };
        }
    }
    return { profile, preservedLocalUrl: false, reason: check.reason };
}

// ---------------------------------------------------------------- preset list helpers

/**
 * Look up a preset by name in SillyTavern's `preset_names` structure.
 * Supports both keyed arrays (`['Default', 'Main']`) and non-keyed object maps
 * (`{ Default: 0, Main: 1 }` or `{ Default: 'Default.json' }`), treating index `0` as valid.
 */
export function findPresetEntry(presetNames, name) {
    if (!presetNames || typeof presetNames !== 'object' || typeof name !== 'string' || !name) return null;
    if (Array.isArray(presetNames)) {
        const idx = presetNames.indexOf(name);
        if (idx < 0) return null;
        return { keyed: true, name, value: idx, selectValue: name };
    }
    if (!Object.prototype.hasOwnProperty.call(presetNames, name)) return null;
    const value = presetNames[name];
    if (value === undefined || value === null) return null;
    return { keyed: false, name, value, selectValue: String(value) };
}

/**
 * Pick another available preset in `preset_names` to switch to before deleting `excludeName`.
 * Optionally restrict candidates to `validNames` (e.g. valid presets in `localPresets()`) and
 * prefer names not in `avoidNames` (e.g. presets queued in `itemdel`), falling back to an
 * avoided-but-valid preset only if no other valid preset exists.
 * Returns `null` when no other valid preset exists (e.g. sole preset in that API).
 */
export function pickFallbackPreset(presetNames, excludeName, { validNames = null, avoidNames = null } = {}) {
    if (!presetNames || typeof presetNames !== 'object') return null;
    const valid = validNames == null ? null : (validNames instanceof Set ? validNames : new Set(validNames));
    const avoid = avoidNames == null ? null : (avoidNames instanceof Set ? avoidNames : new Set(avoidNames));
    let deferred = null;
    const consider = entry => {
        if (valid && !valid.has(entry.name)) return null;
        if (avoid && avoid.has(entry.name)) {
            if (!deferred) deferred = entry;
            return null;
        }
        return entry;
    };
    if (Array.isArray(presetNames)) {
        for (let i = 0; i < presetNames.length; i++) {
            const name = presetNames[i];
            if (typeof name !== 'string' || !name || name === excludeName) continue;
            const picked = consider({ keyed: true, name, value: i, selectValue: name });
            if (picked) return picked;
        }
        return deferred;
    }
    for (const [name, value] of Object.entries(presetNames)) {
        if (!name || name === excludeName) continue;
        if (value === undefined || value === null) continue;
        const picked = consider({ keyed: false, name, value, selectValue: String(value) });
        if (picked) return picked;
    }
    return deferred;
}

/**
 * Candidate `<option value="...">` strings that may represent a preset across ST and TauriTavern.
 */
export function presetOptionValues(name, entry = null, foundValue = undefined) {
    const out = [];
    const add = v => {
        if (v === undefined || v === null || v === false || v === -1) return;
        const s = String(v);
        if (s !== '' && !out.includes(s)) out.push(s);
    };
    if (entry) add(entry.selectValue);
    add(name);
    add(foundValue);
    return out;
}


