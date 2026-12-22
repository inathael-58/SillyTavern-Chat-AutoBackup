import test from 'node:test';
import assert from 'node:assert/strict';
import {
    hash, escapeHtml, fmtBytes, safeFileName, runPool,
    cleanText, msgSig, deriveFromJsonl, fmtIds, describeChanges,
    dbxArg, dbxSeg, dbxUnseg, dbxPathOf, dbxTombPathOf, parseChatPath,
    syncMsgKey, parseJsonl, toJsonl, jsonlHash,
    stableJson, metaSig, metaEq, metaKeySigs, chatState, mergeChatMeta, isAncestor,
    classifyChatSync, filterDeltaChatEntries,
    lean, cardDataHash, isPersonaHashV2, personaHashV1, personaHash, remotePersonaHash,
    decisionMatches, removeDecision, mergeSyncDecisions,
    isSuspiciousApiUrl, sanitizeIncomingConnProfile,
    findPresetEntry, pickFallbackPreset, presetOptionValues,
} from '../lib.js';

const msg = (mes, extra = {}) => ({ name: 'Alice', is_user: false, is_system: false, mes, ...extra });
const head = (meta = {}) => ({ user_name: 'Kitima', character_name: 'Alice', create_date: '2026-01-01', chat_metadata: meta });

test('basic utilities: hash, escapeHtml, fmtBytes, safeFileName, stableJson, lean', () => {
    assert.equal(hash('สวัสดี'), hash('สวัสดี'));
    assert.notEqual(hash('สวัสดี'), hash('สวัสดี!'));
    assert.equal(escapeHtml(`<a href="x">&'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(512), '512 B');
    assert.equal(fmtBytes(2048), '2.0 KB');
    assert.equal(safeFileName('foo/bar:baz*'), 'foo_bar_baz_');
    assert.equal(safeFileName('   '), 'chat');
    assert.equal(stableJson({ b: 2, a: 1 }), stableJson({ a: 1, b: 2 }));
    assert.deepEqual(lean({ a: 1, b: '', c: false, d: null, e: undefined, f: [], g: {}, h: { x: '' } }), { a: 1 });
});

test('runPool preserves order and bounds concurrency', async () => {
    let active = 0;
    let peak = 0;
    const out = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (x, i) => {
        active++;
        if (active > peak) peak = active;
        await new Promise(r => setTimeout(r, 10));
        active--;
        return x * 10 + i;
    });
    assert.deepEqual(out, [10, 21, 32, 43, 54, 65, 76]);
    assert.ok(peak <= 3 && peak >= 2);
    assert.deepEqual(await runPool([], 4, async () => 1), []);
});

test('cleanText strips custom blocks and keeps inline text / Thai prose', () => {
    assert.equal(cleanText('<thinking>แผนลับ</thinking><p>สวัสดี<b>คุณ</b>&nbsp;&amp; โลก</p>'), 'สวัสดีคุณ & โลก');
    // Whole message wrapped in a custom tag falls back to its inner words
    assert.equal(cleanText('<scene>ในคืนฝนตก</scene>'), 'ในคืนฝนตก');
    assert.equal(cleanText('บรรทัดหนึ่ง<br>บรรทัดสอง', { keepLines: true }), 'บรรทัดหนึ่ง\nบรรทัดสอง');
});

test('deriveFromJsonl and describeChanges detect added messages, edits, and swipes', () => {
    const aText = toJsonl([head({ a: 1 }), msg('hi', { swipes: ['hi'], swipe_id: 0 })]);
    const bText = toJsonl([head({ a: 1 }), msg('hi2', { swipes: ['hi', 'hi2'], swipe_id: 1 }), msg('next')]);
    const da = deriveFromJsonl(aText);
    const db = deriveFromJsonl(bText);
    assert.equal(da.count, 1);
    assert.equal(db.count, 2);
    assert.deepEqual(db.swipe, null);
    const changes = describeChanges(da.sigs, db.sigs);
    assert.ok(changes.some(c => c.includes('+1 ข้อความ')));
    assert.ok(changes.some(c => c.includes('+1 swipe ที่ #0')));
    assert.equal(fmtIds([0, 1, 2, 5, 7, 8]), '#0–#2, #5, #7–#8');
    assert.equal(jsonlHash(aText), da.hash);
    assert.equal(parseJsonl(`${JSON.stringify(msg('ok'))}\n{broken\n`).length, 1);
});

test('Dropbox path & header encoding round-trips Thai and reserved characters', () => {
    const seg = 'ตัวละคร: 100% / test.';
    assert.equal(dbxUnseg(dbxSeg(seg)), seg);
    assert.equal(dbxArg({ path: '/แชท/ไทย' }), '{"path":"/\\u0e41\\u0e0a\\u0e17/\\u0e44\\u0e17\\u0e22"}');
    const target = { type: 'character', avatar: 'Alice.png', chatId: '2026-12-15 @10h' };
    const p = dbxPathOf(target);
    assert.equal(p, '/character/Alice.png/2026-12-15 @10h.jsonl');
    assert.equal(dbxTombPathOf(target), '/deleted/character/Alice.png/2026-12-15 @10h.json');
    assert.deepEqual(parseChatPath(p), { tomb: false, type: 'character', owner: 'Alice.png', chatId: '2026-12-15 @10h' });
    assert.deepEqual(parseChatPath(dbxTombPathOf(target)), { tomb: true, type: 'character', owner: 'Alice.png', chatId: '2026-12-15 @10h' });
    assert.equal(parseChatPath('/presets/openai/Main.json'), null);
});

test('metaSig ignores volatile keys and mergeChatMeta performs 3-way per-key merge', () => {
    const h1 = head({ note: 'v1', lore: 'bookA', integrity: 'aaa', tainted: false });
    const h2 = head({ note: 'v1', lore: 'bookA', integrity: 'bbb', tainted: true, lastInContextMessageId: 9 });
    assert.equal(metaSig(h1), metaSig(h2));
    assert.equal(metaEq(null, metaSig(h1)), true);

    const baseKeys = metaKeySigs(h1);
    // Local removed `lore`, remote updated `note` -> 3-way merge keeps both changes!
    const merged = mergeChatMeta(
        { note: 'v1', localOnly: true },
        { note: 'v2', lore: 'bookA' },
        baseKeys,
    );
    assert.equal(merged.note, 'v2');
    assert.equal(merged.localOnly, true);
    assert.equal('lore' in merged, false);
});

test('isAncestor handles appended messages and grew swipes on last message', () => {
    const a = chatState([head(), msg('m0'), msg('m1', { swipes: ['m1'], swipe_id: 0 })]);
    const bMore = chatState([head(), msg('m0'), msg('m1', { swipes: ['m1', 'm1b'], swipe_id: 1 }), msg('m2')]);
    const cDiverged = chatState([head(), msg('m0-edited'), msg('m1')]);
    assert.equal(isAncestor(a, bMore), true);
    assert.equal(isAncestor(bMore, a), false);
    assert.equal(isAncestor(a, cDiverged), false);
});

test('classifyChatSync covers all sync decision branches accurately', () => {
    const empty = chatState([]);
    const m1 = chatState([head({ a: 1 }), msg('one')]);
    const m1MetaRemote = chatState([head({ a: 2 }), msg('one')]);
    const m2 = chatState([head({ a: 1 }), msg('one'), msg('two')]);
    const m6 = chatState([head(), msg('1'), msg('2'), msg('3'), msg('4'), msg('5'), msg('6')]);
    const m2Edited = chatState([head(), msg('1'), msg('2-alt')]);
    const mDiverged = chatState([head({ a: 1 }), msg('one'), msg('different')]);

    // Missing locally
    assert.equal(classifyChatSync({ local: empty, remote: m1, base: { sig: m1.sig } }), 'gone');
    assert.equal(classifyChatSync({ local: empty, remote: m1, base: null, syncSince: 1000, serverModifiedMs: 2000 }), 'create');
    assert.equal(classifyChatSync({ local: empty, remote: m1, base: null, syncSince: 3000, serverModifiedMs: 2000 }), 'new');

    // Same messages, same or different metadata
    assert.equal(classifyChatSync({ local: m1, remote: m1, base: null }), 'agree');
    assert.equal(classifyChatSync({ local: m1MetaRemote, remote: m1, base: { sig: m1.sig, meta: m1.meta } }), 'push');
    assert.equal(classifyChatSync({ local: m1, remote: m1MetaRemote, base: { sig: m1.sig, meta: m1.meta } }), 'meta');

    // Local unchanged since base: forward, changed, or shorter (>40% drop with >=6 msgs)
    assert.equal(classifyChatSync({ local: m1, remote: m2, base: { sig: m1.sig } }), 'forward');
    assert.equal(classifyChatSync({ local: m6, remote: m2Edited, base: { sig: m6.sig } }), 'shorter');
    assert.equal(classifyChatSync({ local: m2, remote: m1, base: { sig: m2.sig } }), 'changed');

    // No matching base: ancestry checks and conflict fallback
    assert.equal(classifyChatSync({ local: m2, remote: m1, base: null }), 'agree');
    assert.equal(classifyChatSync({ local: m1, remote: m2, base: null }), 'forward');
    assert.equal(classifyChatSync({ local: m2, remote: mDiverged, base: null }), 'check_history');
});

test('filterDeltaChatEntries accepts clean chat deltas and falls back on non-chat/missing/ambiguous entries', () => {
    const have = new Set(['alice.png']);
    const resolveTarget = (type, owner, chatId) => ({
        type, owner, chatId,
        key: `${type}:${owner}|${chatId}`,
        missing: type === 'character' && !have.has(owner),
    });
    const opts = {
        ownRevs: new Set(['own1']),
        ownGone: new Set(['/deleted/character/alice.png/old.json']),
        resolveTarget,
    };

    // Single chat update + folder entry
    const delta1 = filterDeltaChatEntries([
        { '.tag': 'folder', path_display: '/character/alice.png' },
        { '.tag': 'file', path_display: '/character/alice.png/c1.jsonl', rev: 'r1', server_modified: '2026-12-15T10:00:00Z' },
    ], opts);
    assert.equal(delta1.length, 1);
    assert.equal(delta1[0].tomb, false);
    assert.equal(delta1[0].t.key, 'character:alice.png|c1');

    // Own changes filtered out -> empty array
    const deltaOwn = filterDeltaChatEntries([
        { '.tag': 'file', path_display: '/character/alice.png/c1.jsonl', rev: 'own1' },
        { '.tag': 'deleted', path_display: '/deleted/character/alice.png/old.json', path_lower: '/deleted/character/alice.png/old.json' },
    ], opts);
    assert.deepEqual(deltaOwn, []);

    // Paired deletion (chat deleted + tomb created)
    const deltaDel = filterDeltaChatEntries([
        { '.tag': 'deleted', path_display: '/character/alice.png/c1.jsonl' },
        { '.tag': 'file', path_display: '/deleted/character/alice.png/c1.json', rev: 't1' },
    ], opts);
    assert.equal(deltaDel.length, 1);
    assert.equal(deltaDel[0].tomb, true);

    // Paired restore (tomb deleted + chat created)
    const deltaRestore = filterDeltaChatEntries([
        { '.tag': 'deleted', path_display: '/deleted/character/alice.png/c1.json' },
        { '.tag': 'file', path_display: '/character/alice.png/c1.jsonl', rev: 'r2' },
    ], opts);
    assert.equal(deltaRestore.length, 1);
    assert.equal(deltaRestore[0].tomb, false);

    // Fallbacks -> null
    assert.equal(filterDeltaChatEntries([{ '.tag': 'file', path_display: '/presets/openai/P.json', rev: 'p1' }], opts), null);
    assert.equal(filterDeltaChatEntries([{ '.tag': 'file', path_display: '/character/missing.png/c1.jsonl', rev: 'r1' }], opts), null);
    assert.equal(filterDeltaChatEntries([{ '.tag': 'deleted', path_display: '/character/alice.png/c1.jsonl' }], opts), null);
    assert.equal(filterDeltaChatEntries([
        { '.tag': 'file', path_display: '/character/alice.png/c1.jsonl', rev: 'r1' },
        { '.tag': 'file', path_display: '/deleted/character/alice.png/c1.json', rev: 't1' },
    ], opts), null);
});

test('cardDataHash ignores per-user fav without mutating input, and personaHash covers image', () => {
    const cardA = { data: { name: 'Alice', extensions: { fav: true, extra: 1 } } };
    const cardB = { data: { name: 'Alice', extensions: { fav: false, extra: 1 } } };
    assert.equal(cardDataHash(cardA), cardDataHash(cardB));
    assert.equal(cardA.data.extensions.fav, true);

    const pObj = { name: 'Kitima', descriptor: { description: 'ผู้เล่น' } };
    const v1 = personaHashV1(pObj);
    const v2NoImg = personaHash(pObj, null);
    const v2Img = remotePersonaHash({ ...pObj, image: 'data:image/png;base64,AAA' });
    assert.equal(isPersonaHashV2(v1), false);
    assert.equal(isPersonaHashV2(v2NoImg), true);
    assert.notEqual(v2NoImg, v2Img);
});

test('removeDecision and mergeSyncDecisions handle cloned references and partial yielded syncs', () => {
    const a = { kind: 'itemdel', t: { key: 'card:alice.png', label: 'Alice' }, rev: 'r1' };
    const b = { kind: 'gone', t: { key: 'c:bob.png:chat1', label: 'Bob' }, rev: 'r2' };
    const aClone = { kind: 'itemdel', t: { key: 'card:alice.png', label: 'Alice' }, rev: 'r1' };
    const aNewRev = { kind: 'itemdel', t: { key: 'card:alice.png', label: 'Alice' }, rev: 'r9' };

    assert.equal(decisionMatches(a, aClone), true);
    assert.equal(decisionMatches(a, aNewRev), false);

    // Removing with an older captured reference still drops the cloned entry after a background sync
    assert.deepEqual(removeDecision([aClone, b], a), [b]);
    // Different rev is preserved
    assert.deepEqual(removeDecision([aNewRev, b], a), [aNewRev, b]);

    // Yielded sync only checked Alice (resolved it), leaving Bob untouched
    assert.deepEqual(mergeSyncDecisions([a, b], [], new Set(['card:alice.png'])), [b]);
    // Yielded sync replaced Alice with a newer rev and kept Bob without duplicating
    assert.deepEqual(mergeSyncDecisions([a, b], [aNewRev], new Set(['card:alice.png'])), [b, aNewRev]);
    // Full sync (checkedKeys = null) replaces entire decision list
    assert.deepEqual(mergeSyncDecisions([a, b], [aNewRev], null), [aNewRev]);
});

test('isSuspiciousApiUrl accepts empty and valid URLs and rejects API keys or malformed URLs', () => {
    // Empty / whitespace-only (native providers leave api-url blank)
    assert.deepEqual(isSuspiciousApiUrl(null), { suspicious: false, reason: 'empty' });
    assert.deepEqual(isSuspiciousApiUrl(undefined), { suspicious: false, reason: 'empty' });
    assert.deepEqual(isSuspiciousApiUrl(''), { suspicious: false, reason: 'empty' });
    assert.deepEqual(isSuspiciousApiUrl('   \t\n '), { suspicious: false, reason: 'empty' });

    // Valid URLs including localhost, IPv4, IPv6, ports
    for (const url of [
        'https://api.openai.com/v1',
        'http://localhost:5000/v1',
        'http://127.0.0.1:8080/v1/chat/completions',
        'http://[::1]:11434/v1',
        'https://proxy.example.co.th:8443/api',
        '  https://openrouter.ai/api/v1  ',
    ]) {
        assert.deepEqual(isSuspiciousApiUrl(url), { suspicious: false, reason: 'ok' }, `expected valid: ${url}`);
    }

    // Known API key prefixes
    for (const key of [
        'sk-proj-abc12345678901234567890',
        'AIzaSyD-1234567890abcdef123456',
        'gsk_abcdef1234567890abcdef12',
        'xai-1234567890abcdef12345678',
        'hf_abcdefghijklmnopqrstuvwxyz',
        'Bearer sk-1234567890abcdef',
        'bearer my-secret-token-value',
    ]) {
        assert.deepEqual(isSuspiciousApiUrl(key), { suspicious: true, reason: 'looks_like_api_key' }, `expected api key: ${key}`);
    }

    // Bare 24+ char token without scheme
    assert.deepEqual(isSuspiciousApiUrl('a1b2c3d4e5f6g7h8i9j0k1l2m3n4'), { suspicious: true, reason: 'looks_like_api_key' });

    // Whitespace + key / internal whitespace
    assert.deepEqual(isSuspiciousApiUrl('https://api.example.com/v1 sk-12345'), { suspicious: true, reason: 'contains_whitespace' });
    assert.deepEqual(isSuspiciousApiUrl('https://api.example.com/v1\nmore'), { suspicious: true, reason: 'contains_whitespace' });

    // Missing scheme
    assert.deepEqual(isSuspiciousApiUrl('api.example.com/v1'), { suspicious: true, reason: 'missing_scheme' });
    assert.deepEqual(isSuspiciousApiUrl('ftp://example.com/v1'), { suspicious: true, reason: 'missing_scheme' });

    // Invalid URL / invalid host
    assert.deepEqual(isSuspiciousApiUrl('https://'), { suspicious: true, reason: 'invalid_url' });
    assert.deepEqual(isSuspiciousApiUrl('https://justahostname/v1'), { suspicious: true, reason: 'invalid_host' });

    // Embedded key in userinfo
    assert.deepEqual(isSuspiciousApiUrl('https://sk-1234567890@api.example.com/v1'), { suspicious: true, reason: 'embedded_key' });
    assert.deepEqual(isSuspiciousApiUrl('https://user:AIzaSy1234567890@api.example.com/v1'), { suspicious: true, reason: 'embedded_key' });
    assert.deepEqual(isSuspiciousApiUrl('https://user:a1b2c3d4e5f6g7h8i9j0k1l2m3n4@api.example.com/v1'), { suspicious: true, reason: 'embedded_key' });
});

test('sanitizeIncomingConnProfile preserves clean local URL when incoming is poisoned and passes through clean URLs', () => {
    const local = { id: 'p1', name: 'Custom', 'api-url': 'https://proxy.example.com/v1', model: 'gpt-4' };
    const poisoned = { id: 'p1', name: 'Custom', 'api-url': 'sk-proj-secret1234567890123456', model: 'gpt-4o' };
    const res1 = sanitizeIncomingConnProfile(poisoned, local);
    assert.equal(res1.preservedLocalUrl, true);
    assert.equal(res1.reason, 'looks_like_api_key');
    assert.equal(res1.profile['api-url'], 'https://proxy.example.com/v1');
    assert.equal(res1.profile.model, 'gpt-4o');
    // Does not mutate incoming object
    assert.equal(poisoned['api-url'], 'sk-proj-secret1234567890123456');

    // Clean incoming URL passes through
    const cleanIncoming = { id: 'p1', name: 'Custom', 'api-url': 'https://new-proxy.example.com/v1', model: 'gpt-4o' };
    const res2 = sanitizeIncomingConnProfile(cleanIncoming, local);
    assert.equal(res2.preservedLocalUrl, false);
    assert.equal(res2.reason, 'ok');
    assert.equal(res2.profile['api-url'], 'https://new-proxy.example.com/v1');

    // Poisoned incoming with no clean local URL does not invent one
    const res3 = sanitizeIncomingConnProfile(poisoned, null);
    assert.equal(res3.preservedLocalUrl, false);
    assert.equal(res3.reason, 'looks_like_api_key');
    assert.equal(res3.profile['api-url'], poisoned['api-url']);
});

test('findPresetEntry and pickFallbackPreset handle keyed arrays, non-keyed numeric/string maps, index 0, and sole preset', () => {
    // Keyed array (e.g. textgenerationwebui, kobold, novel, instruct, context, sysprompt, reasoning)
    const keyed = ['Default', 'Roleplay', 'Creative'];
    assert.deepEqual(findPresetEntry(keyed, 'Default'), { keyed: true, name: 'Default', value: 0, selectValue: 'Default' });
    assert.deepEqual(findPresetEntry(keyed, 'Roleplay'), { keyed: true, name: 'Roleplay', value: 1, selectValue: 'Roleplay' });
    assert.equal(findPresetEntry(keyed, 'Missing'), null);
    assert.deepEqual(pickFallbackPreset(keyed, 'Default'), { keyed: true, name: 'Roleplay', value: 1, selectValue: 'Roleplay' });
    assert.deepEqual(pickFallbackPreset(keyed, 'Roleplay'), { keyed: true, name: 'Default', value: 0, selectValue: 'Default' });
    assert.equal(pickFallbackPreset(['Only'], 'Only'), null);
    assert.equal(pickFallbackPreset(['', 'Only'], 'Only'), null);
    assert.equal(pickFallbackPreset([], 'Only'), null);

    // Non-keyed object with numeric indices (index 0 must be treated as valid, not falsy)
    const numericMap = { Default: 0, Claude: 1, GPT: 2 };
    assert.deepEqual(findPresetEntry(numericMap, 'Default'), { keyed: false, name: 'Default', value: 0, selectValue: '0' });
    assert.deepEqual(findPresetEntry(numericMap, 'Claude'), { keyed: false, name: 'Claude', value: 1, selectValue: '1' });
    assert.equal(findPresetEntry(numericMap, 'Missing'), null);
    assert.equal(findPresetEntry(numericMap, 'toString'), null);
    assert.deepEqual(pickFallbackPreset(numericMap, 'Claude'), { keyed: false, name: 'Default', value: 0, selectValue: '0' });
    assert.deepEqual(pickFallbackPreset(numericMap, 'Default'), { keyed: false, name: 'Claude', value: 1, selectValue: '1' });
    assert.equal(pickFallbackPreset({ Only: 0 }, 'Only'), null);

    // Non-keyed object with non-numeric string values
    const stringMap = { Default: 'Default.json', Custom: 'Custom.json' };
    assert.deepEqual(findPresetEntry(stringMap, 'Default'), { keyed: false, name: 'Default', value: 'Default.json', selectValue: 'Default.json' });
    assert.deepEqual(pickFallbackPreset(stringMap, 'Default'), { keyed: false, name: 'Custom', value: 'Custom.json', selectValue: 'Custom.json' });
    assert.equal(pickFallbackPreset({ Only: 'Only.json' }, 'Only'), null);

    // Null/undefined map values and invalid inputs
    const sparseMap = { Broken: null, Undef: undefined, Valid: 0 };
    assert.equal(findPresetEntry(sparseMap, 'Broken'), null);
    assert.equal(findPresetEntry(sparseMap, 'Undef'), null);
    assert.deepEqual(pickFallbackPreset(sparseMap, 'Other'), { keyed: false, name: 'Valid', value: 0, selectValue: '0' });
    assert.equal(findPresetEntry(null, 'Default'), null);
    assert.equal(pickFallbackPreset(null, 'Default'), null);

    // Option value candidates across keyed, non-keyed, index 0, and findPreset() fallback
    assert.deepEqual(presetOptionValues('Roleplay', findPresetEntry(keyed, 'Roleplay')), ['Roleplay']);
    assert.deepEqual(presetOptionValues('Default', findPresetEntry(numericMap, 'Default'), 0), ['0', 'Default']);
    assert.deepEqual(presetOptionValues('Default', findPresetEntry(stringMap, 'Default'), 'Default.json'), ['Default.json', 'Default']);
    assert.deepEqual(presetOptionValues('Stale', null, 0), ['Stale', '0']);
    assert.deepEqual(presetOptionValues('Stale', null, -1), ['Stale']);
    assert.deepEqual(presetOptionValues('Stale', null, undefined), ['Stale']);

    // Filtering: skip malformed presets not in validNames, prefer non-avoidNames, fall back to valid avoided preset
    const mixedKeyed = ['Active', 'Malformed', 'QueuedDel', 'Healthy'];
    assert.deepEqual(
        pickFallbackPreset(mixedKeyed, 'Active', { validNames: new Set(['Active', 'QueuedDel', 'Healthy']), avoidNames: new Set(['QueuedDel']) }),
        { keyed: true, name: 'Healthy', value: 3, selectValue: 'Healthy' },
    );
    assert.deepEqual(
        pickFallbackPreset(['Active', 'Malformed', 'QueuedDel'], 'Active', { validNames: new Set(['Active', 'QueuedDel']), avoidNames: new Set(['QueuedDel']) }),
        { keyed: true, name: 'QueuedDel', value: 2, selectValue: 'QueuedDel' },
    );
    assert.equal(
        pickFallbackPreset(['Active', 'Malformed'], 'Active', { validNames: new Set(['Active']) }),
        null,
    );
    assert.equal(
        pickFallbackPreset(['Active', 'Other'], 'Active', { validNames: new Set() }),
        null,
    );

    const mixedMap = { Active: 0, Malformed: 1, QueuedDel: 2, Healthy: 3 };
    assert.deepEqual(
        pickFallbackPreset(mixedMap, 'Active', { validNames: new Set(['Active', 'QueuedDel', 'Healthy']), avoidNames: new Set(['QueuedDel']) }),
        { keyed: false, name: 'Healthy', value: 3, selectValue: '3' },
    );
    assert.deepEqual(
        pickFallbackPreset({ Healthy: 0, Active: 1, QueuedDel: 2 }, 'Active', { validNames: new Set(['Healthy', 'Active', 'QueuedDel']), avoidNames: new Set(['QueuedDel']) }),
        { keyed: false, name: 'Healthy', value: 0, selectValue: '0' },
    );
    assert.deepEqual(
        pickFallbackPreset({ Active: 0, Malformed: 1, QueuedDel: 'Q.json' }, 'Active', { validNames: new Set(['Active', 'QueuedDel']), avoidNames: new Set(['QueuedDel']) }),
        { keyed: false, name: 'QueuedDel', value: 'Q.json', selectValue: 'Q.json' },
    );
    assert.equal(
        pickFallbackPreset({ Active: 0, Malformed: 1 }, 'Active', { validNames: new Set(['Active']) }),
        null,
    );
});


