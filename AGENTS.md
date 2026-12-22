# Chat Auto Backup — handoff for coding agents

Repo `inathael-58/SillyTavern-Chat-AutoBackup` (public) · SillyTavern extension · version **2.16.4** · default branch `main` · handoff written 2026-12-09.

The README is the user guide (Thai). This file is for whoever changes the code.

## What it does

Rolling snapshots of every chat in the browser's IndexedDB (copied from the chat on screen, not from the server), plus optional Dropbox backup and **sync between devices** (hosted ST ↔ TauriTavern): chats, presets, cards, lorebooks, personas, Quick Replies, regex, connection profiles.

## Where its data lives

IndexedDB (snapshots and item fingerprint cache). localStorage `cab_cloud_state`, `cab_dbx_verifier` (Dropbox OAuth PKCE). Dropbox app folder. Deletion markers in Dropbox, pruned after 60 days.

## Talks to

`globalThis.ChatAutoBackup`. Dispatches `chatautobackup:synced` (Reverie listens and drops chats a sync deleted), `chatautobackup:cp-synced`, and `chatautobackup:cp-deleted` (PresetFormatting listens to keep Connection Profile snapshots in sync). Bulk Manager notifies it.

## Files

- `README.md` (312 lines) — User guide (Thai).
- `diagnostics.js` (161 lines) — Shared file (same in every repo). Copy whole; never edit here only.
- `float-colors.js` (93 lines) — Shared file (same in every repo). Copy whole; never edit here only.
- `index.js` — Chat Auto Backup — SillyTavern UI extension: IndexedDB backup, Dropbox two-way sync, floating status button, in-app modals and confirm sheets.
- `lib.js` — Pure logic (no DOM, no SillyTavern imports): hashing, message signatures/diffing, Dropbox path encoding, chat state & 3-way metadata merge, `classifyChatSync`, `filterDeltaChatEntries`, card/persona hashing, connection profile URL guard (`isSuspiciousApiUrl`, `sanitizeIncomingConnProfile`), preset list lookup & fallback helpers (`findPresetEntry`, `pickFallbackPreset`, `presetOptionValues`).
- `manifest.json` (12 lines) — ST extension manifest.
- `package.json` — `npm test` runs `node --test test/*.test.mjs`.
- `style.css` — Chat Auto Backup — uses SillyTavern theme variables and `theme-palette.js` so it follows any theme.
- `test/lib.test.mjs` — Unit tests for `lib.js`.
- `theme-palette.js` (247 lines) — Shared file (same in every repo). Copy whole; never edit here only.

## Build, test, release

- Tests: `npm test` (runs `node --test test/*.test.mjs`). Run before every commit.
- Release: bump `manifest.json` version **and** `const VERSION` in `index.js` together (also keep `package.json` in sync).

## Watch out

- **Highest-risk repo: it can delete or overwrite the user's data on every device.** Run `npm test` and reason through every sync change for both devices and for a sync that runs while the list is still loading.
- Recent fixes were all about deletions coming back or being lost across devices (2.13.x). Read `git log` before touching deletion markers.
- A request frozen by switching apps (iOS) must not block every later sync (2.13.1).
- Personas, regex and connection profiles live in ST's settings.json, saved ~1 s after a change. A match recorded after writing one is provisional until a settings save is seen (`setItemBaseWritten`); use it, not `setItemBase`, after writing these into ST (2.13.5).
- Never use `window.confirm()`, `window.alert()`, or `window.prompt()` — use `confirmSheet()` so iOS WKWebView / TauriTavern never blocks or fails silently.
- index.js is 6000+ lines; edit locally, don't restructure.

## Latest changes (newest first)

- 2026-12-22 Fix preset deletion from sync decision dialog, switch in-use preset on confirmation, and surface modal errors inline (2.16.4)
- 2026-12-20 Guard connection profile URLs from leaking API keys and emit cp sync events (2.16.3)
- 2026-12-15 Fix sync deletion stalls and lock contention on slow VPS servers (2.16.2)
- 2026-12-15 Replace window.confirm with in-app confirmSheet and extract pure sync logic into lib.js with unit tests (2.16.0)
- 2026-12-15 Add delta chat sync, 1-RTT uploads, batch pruning, and persisted item caches (2.15.0)
- 2026-12-15 Speed up sync and capture, and harden TauriTavern cold-swipe uploads (2.14.0)
- 2026-12-10 Keep a persona applied by the sync when the app closes before ST saves it (2.13.5)
- 2026-12-07 Stop deleted cards coming back after a trip to another device (2.13.4)
- 2026-12-03 Keep a card deletion when the sync runs before the list reloads (2.13.3)
- 2026-11-29 Name the chats a sync deleted in the synced event (2.13.2)
- 2026-11-29 Stop a request frozen by switching apps from holding every sync (2.13.1)
- 2026-11-25 Restore manifest.json, which the 2.13.0 commit left empty
- 2026-11-25 Remove deletion markers older than 60 days from Dropbox (2.13.0)

---

## Rules shared by every inathael-58 SillyTavern extension

These repos were built as one family. The same rules hold in all of them.

### Who uses this and where
- Owner: Kitima (GitHub `inathael-58`), Thai. User-facing text (UI labels, toasts, README) is **Thai**; code comments and commit messages are **English**.
- Runs on **hosted SillyTavern** (a VPS the owner cannot configure: no server plugins, no config changes) and **TauriTavern** (native SillyTavern port) on iPhone and iPad. Phones are the main screen. Every iPhone browser is WebKit, so test assumptions against iOS Safari, not desktop Chrome.
- Installed through SillyTavern → Extensions → Install extension → repo URL. Anything that needs a server plugin is not an option.

### Workflow
- Work on a branch, open a PR, merge into the default branch. Past branches are named `claude/<name>`; use any name you like.
- Commit messages: one English line in the imperative, with the new version in parentheses when it is a release, e.g. `Keep the tray under Quick Dock's z-index (1.6.4)`.
- Change only what the task asks. Do not rewrite or reformat whole files; these files are tuned by hand and a rewrite loses fixes that are not obvious from the code.

### Versions (this has broken several times)
- A release bumps **both** `manifest.json` → `"version"` **and** `const VERSION` in the code (see the repo section for which file). The update toast compares the two; if they differ it loops forever ("tap to load the new version" never goes away).
- After editing `manifest.json`, check it still parses (`node -e "JSON.parse(require('fs').readFileSync('manifest.json'))"`). A commit once left it empty and the extension stopped loading.

### Shared files: copy whole, never edit in one repo only
These files are identical across repos. Never patch them locally. If one must change, bump its version constant and copy the same file to every repo that has it.
- `theme-palette.js` (`PALETTE_VERSION 4`): readable, opaque colors computed from the user's theme.
- `float-colors.js`: adaptive colors for floating buttons.
- `night-palette.js` (`NIGHT_VERSION 1`): dark-room night mode.
- `diagnostics.js`: on-screen Diagnose button (phones have no console).

### Code layout
- Pure logic lives in `lib.js` / `core.js` / `engine.js` with **no DOM and no SillyTavern imports**, so it runs under `node --test`. Keep it that way: put new logic there and test it.
- Run the tests before every commit when the repo has them (`npm test` or `node --test …`, see the repo section).
- Prefer `SillyTavern.getContext()` over importing ST's internal modules (`../../../script.js` etc.); internal imports break when ST updates.
- Each extension exposes itself on `globalThis.<Name>` and some talk to each other (see "Talks to"). Do not rename those globals, events or element ids.

### Phone UI rules (each one cost a release)
- **No `transform` on `position: fixed` elements.** ST puts a 3D perspective on `<html>`; WebKit then draws fixed layers wrongly. Place floating buttons in px from `visualViewport`.
- Size full-screen layers with `100vh` then `100dvh`, never `height: 100%` or `top:0; bottom:0` (can be 0px tall on iPhone).
- Open panels from `click`, not `pointerup`/`touchend` (the same tap otherwise closes it). Let the backdrop ignore clicks for ~450 ms after opening.
- Un-hide the panel first, then render, and catch render errors so they show on screen.
- Settings panel (Extensions tab): long dropdown options and unbroken Thai text widen the whole column on iPhone. Constrain width (`min-width: 0`, `max-width: 100%`, `overflow-wrap: anywhere`) and test at 375 px.
- Respect Reduced Motion, but keep busy spinners turning (slower).

### Look: one visual system
- Information panels are **opaque**; floating buttons may stay translucent.
- Contrast floor on panels: text 4.5:1; icons, accent borders, state colors 3:1. Take colors from the palette variables, never literal hex.
- One accent per extension. One grey family. At most four border radii, defined once as tokens on `:root`.
- Icons are Font Awesome classes (ST already loads them), not emoji. No decorative gradients, glow, sparkles or confetti on extension chrome.
- Old code breaks some of these; apply them to what you touch, don't mass-rewrite.

Full guides are in the `skills/` folder of the handoff pack: `sillytavern-extension-overlays`, `sillytavern-extension-settings-ui`, `sillytavern-theme-colors`. Read the matching one before UI work.

### Thai text
- When writing Thai text that a chat model will read (prompts, greetings), put no space before or after names or `{{user}}`; models copy the spacing.
- Thai has no word spaces. Word splitting uses `Intl.Segmenter('th')`. Keep this in mind for search, keyword matching and line wrapping.

## Efficient Execution & Token Budget
- **Targeted Reads:** Read only files directly relevant to the task. Avoid broad codebase scans when target files are known.
- **No Redundant Reads:** Do not reread an already-inspected file unless it was modified, new evidence requires it, or prior details were lost after context compaction.
- **No Loop Verification:** Reuse findings from previous reads and tool outputs. Do not repeatedly summarize, re-plan, or re-verify established facts.
- **Strict Subagent & Browser Policy:** Never spawn subagents, browser agents, or Playwright unless explicitly requested or strictly required for the task.
- **Scoped Testing:** Run only tests directly related to the changed files or functions (e.g., skip full test suites for CSS/UI tweaks).
- **Stop When Done:** Make focused edits, verify once, then stop immediately and report. If blocked, state the exact blocker instead of repeating the same checks.
