# offline-pwa-kit

A starter kit for web apps that work **fully offline** and sync when a
connection returns — designed for low-connectivity regions where always-on
broadband cannot be assumed.

You get: a service-worker app shell (cache-first), an IndexedDB local store,
a persistent sync queue with retry + exponential backoff, an
online/offline indicator, an install prompt, an update-available toast, and
a tiny sync server. Vanilla JS, no build step, no external assets.

An **example notes app** is included so you can see the whole pattern
working (create/edit/delete offline, syncs on reconnect). The kit is the
product; the notes app is an example built on it.

**Live service:** <https://offline-pwa-kit.100kelick.workers.dev> — the
example notes app running as a live service on a Cloudflare Worker with
real sync (see "Hosted service" below for how it differs from running
`server.py` yourself). Each visitor gets their own **space ID**
(generated in the browser, stored in localStorage, shown in the UI with
a copy button) so notes don't mix between people — paste the same ID on
another device to see the same notes there. Try it: create a note,
toggle airplane mode / DevTools "Offline", create more, reload (they're
still there), go back online (they sync).

## Why this stack

- **Backend: Python 3 standard library only** (`http.server` + `sqlite3`).
  Zero installs — it runs in Termux, on a Raspberry Pi, or any machine with
  Python 3. No `pip install`, no Node runtime needed for the server.
- **Frontend: vanilla JS, no build step.** The files in `web/` are served
  as-is. Nothing to compile, nothing fetched from a CDN — which is the
  point: the app must work with the network cable pulled out.

## Quick start

### Termux (Android)

```bash
pkg update -y && pkg install -y git python
git clone https://github.com/k3lick/offline-pwa-kit.git
cd offline-pwa-kit
bash install.sh
```

Then open <http://127.0.0.1:8901> in your phone browser. Run
`termux-wake-lock` first so Android doesn't kill Termux in the background.
Stop the server with `bash stop.sh`.

### Linux (bash)

```bash
git clone https://github.com/k3lick/offline-pwa-kit.git
cd offline-pwa-kit
bash install.sh
```

Then open <http://127.0.0.1:8901>. If Python 3 is missing, the script
installs it via apt-get. `bash install.sh --foreground` runs the server in
the terminal instead. Stop the background server with `bash stop.sh`.

### macOS

```bash
git clone https://github.com/k3lick/offline-pwa-kit.git
cd offline-pwa-kit
bash install.sh
```

Then open <http://127.0.0.1:8901>. If Python 3 is missing, the script
installs it via Homebrew (or run `xcode-select --install` first).
`bash install.sh --foreground` runs the server in the terminal instead.
Stop the background server with `bash stop.sh`.

### Windows (PowerShell)

```powershell
git clone https://github.com/k3lick/offline-pwa-kit.git
cd offline-pwa-kit
.\install.ps1
```

Then open <http://127.0.0.1:8901>. Stop with `.\install.ps1 -Stop` (or
`.\stop.ps1`). Python 3 must be on your PATH
(<https://www.python.org/downloads/>). If PowerShell complains about script
execution policy, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`
once. (The PowerShell scripts were syntax-reviewed but not executed on the
build machine, which has no PowerShell.)

You can also run the server directly on any platform: `python3 server.py`.

## Architecture

```
┌──────────────────────────── browser ────────────────────────────┐
│                                                                 │
│  your app UI ──► IndexedDB (records)     ◄── reads/writes       │
│       │              ▲                                          │
│       │ save()       │ pull applies newer server versions       │
│       ▼              │                                          │
│  sync queue (IndexedDB, survives reload)                        │
│       │                                                         │
│       │ POST /sync (batch)        GET /changes?since=<cursor>   │
└───────┼──────────────────────────────────┬──────────────────────┘
        │        (only when online)        │
┌───────▼──────────────────────────────────▼──────────────────────┐
│  server.py (Python stdlib, 127.0.0.1:8901)                      │
│    last-write-wins per record · conflict log · SQLite (data.db) │
└─────────────────────────────────────────────────────────────────┘

  service worker: app shell cache-first · API requests network-only
```

How a change flows:

1. The user edits something. The app writes it to **IndexedDB immediately**
   (with `updated_at = Date.now()`) and adds it to the **sync queue**. The
   UI updates instantly — online or not.
2. When online, the sync engine POSTs queued records to **`/sync`** in one
   batch. Failures stay queued and retry with **exponential backoff**
   (1s → 2s → 4s … capped at 60s, with jitter).
3. The engine then GETs **`/changes?since=<cursor>`** and applies any
   server records that are newer than the local copies.
4. The server resolves conflicts **last-write-wins** per record (comparing
   `updated_at`) and writes every discarded version to a **conflict log**
   you can read at `GET /conflicts` — nothing is silently lost.

## Kit vs example — file map

| File | Kit or example | What it does |
|---|---|---|
| `server.py` | **kit** | Sync API + static server (stdlib only) |
| `web/sw.js` | **kit** | Service worker: cache-first shell, API network-only |
| `web/kit/db.js` | **kit** | IndexedDB wrapper (records / queue / meta stores) |
| `web/kit/sync.js` | **kit** | Sync queue (backoff, dedupe) + browser sync engine |
| `web/kit/app-shell.js` | **kit** | SW registration, online/offline indicator, install prompt, update toast |
| `web/manifest.webmanifest`, `web/icon.svg` | **kit** | PWA manifest + icon (rename/replace for your app) |
| `web/index.html` | example | Notes app page (labelled EXAMPLE in the UI) |
| `web/example-notes.js` | example | Notes CRUD built on the kit — delete when building your own |
| `examples/ai-notes/` | example (optional) | AI summarise example; off unless `OPENAI_API_KEY` is set |
| `install.sh` / `stop.sh` | **kit** | bash + Termux install/start/stop |
| `install.ps1` / `stop.ps1` | **kit** | PowerShell install/start/stop |
| `tests/` | **kit** | Python API tests + Node logic/SW tests |

## Build your own app on this kit

1. **Copy the kit files** into your project: `server.py`, `web/sw.js`,
   `web/kit/*.js`, `web/manifest.webmanifest`, and the install scripts.
   (Or clone this repo and delete `web/example-notes.js`.)
2. **Rename the app**: edit `web/manifest.webmanifest` (name, colours,
   icon) and the `<title>` in `web/index.html`.
3. **Design your records.** Every record is
   `{ id, data: {...}, updated_at, deleted }`. `id` is a string you choose
   (the example uses `note-<time>-<random>`), `data` is your own JSON
   object, `updated_at` is epoch milliseconds, `deleted: true` is a
   tombstone so deletes sync too.
4. **Wire the UI** like `web/example-notes.js` does:
   ```js
   const db = OfflineKit.db.createDb();
   const engine = OfflineKit.sync.createBrowserSyncEngine({ db, endpoint: '' });
   OfflineKit.appShell.init();
   // save locally + queue for sync:
   engine.save({ id, data, updated_at: Date.now(), deleted: false });
   // read for display:
   const records = await db.getAllRecords();
   ```
   Keep the three shell elements in your HTML: `#net-status`,
   `#install-btn`, `#update-toast` (see `web/index.html`).
5. **Update the shell list**: if you add/rename files, update `APP_SHELL`
   in `web/sw.js` and bump `CACHE_VERSION` so clients get the update toast.
6. **Run it**: `bash install.sh` (or `.\install.ps1`), open
   <http://127.0.0.1:8901>, then test the offline flow: load once, switch
   to airplane mode / DevTools "Offline", create records, reload the page
   (they're still there), go back online (they sync).

## Sync API

| Endpoint | What it does |
|---|---|
| `POST /sync` | Body `{"records": [{id, data, updated_at, deleted?}, …], "space": "optional-space-id"}`. Last-write-wins per record. Returns `{accepted, stale, conflicts, cursor, server_time}`. |
| `GET /changes?since=<cursor>&space=<id>` | Records changed after the given server sequence (start with `0`). Returns `{records, cursor}` — pass the returned cursor next time. |
| `GET /conflicts?space=<id>` | Conflict log, newest first: kept vs discarded version of every record that lost a race. |
| `GET /healthz?space=<id>` | `{"status": "ok", "records": n, "cursor": n}` |

The optional `space` namespaces records, conflicts and the cursor per
user (used by the hosted service; the local `server.py` ignores it and
stays single-space). Omit it (or use `default`) for the shared default
space.
| `POST /api/ai/summarize` | Optional ai-notes example only. `501` unless `OPENAI_API_KEY` is set in `.env`. |

## Configuration (`.env`)

Copy `.env.example` to `.env` (the installers do this for you). Defaults
work with no changes: `HOST=127.0.0.1`, `PORT=8901`, database at `data.db`.

**Optional AI example:** set `OPENAI_API_KEY` (and optionally
`OPENAI_BASE_URL` / `OPENAI_MODEL` for any OpenAI-compatible provider) to
enable `examples/ai-notes/`. The key is read from `.env` only — never
committed (`.env` is git-ignored), never printed, redacted in logs. With no
key, the endpoint returns an honest `501` and the example page says so.

## Tests

```bash
python3 -m unittest discover -s tests   # backend API (real server)
node tests/test_sync_logic.js           # sync queue + backoff logic
node tests/test_sw.js                   # service worker static checks
```

What is verified where (honest split):

- **Headless-verified:** sync upsert, last-write-wins, conflict-log entries,
  `/changes` cursors, deletes, validation, static/PWA serving, AI-off 501;
  queue dedupe, retry/backoff timing, queue persistence across a simulated
  reload; service-worker file contents (shell list, cache-first, API
  exclusion).
- **Browser-only (not covered by the automated tests):** actual IndexedDB
  and Cache Storage behaviour, the install prompt, the update toast, and
  the full "create offline → reconnect → synced" flow in a real browser.
  Test those manually with the steps in "Build your own app" above.

## Hosted service (Cloudflare Worker)

The live service at <https://offline-pwa-kit.100kelick.workers.dev> runs
the same frontend and the same sync API as `server.py`, re-implemented
as a Cloudflare Worker (`worker.js`, deployed with Wrangler; the
frontend files are embedded in the Worker so they are byte-identical to
`web/` here). Storage is **Cloudflare KV**, so synced records persist
across visits and devices — create a note on your phone, open the
service on a laptop with the same space ID, and it pulls down.

How it differs from the local server:

- **Per-user spaces, no accounts.** The browser generates a space ID
  and stores it in localStorage; the UI shows it with a copy button and
  lets you paste an existing one to join that space. Records, conflicts
  and the sync cursor are namespaced per space, so different people's
  notes never mix. But there is no login: **anyone who knows a space ID
  can read and write that space** — treat it like a password and don't
  put anything in it you couldn't afford to leak. Requests without a
  space ID use the shared default space (kept for backwards
  compatibility). The hosted service is provided as-is; data may be
  wiped without notice — self-host for anything important.
- **KV is eventually consistent.** Writes are visible to the writer
  immediately (the Worker maintains a record index so the pull step
  doesn't depend on KV's slower list operation), but another device in
  another region can take up to ~60 seconds to see a change, and the
  sequence counter is read-modify-write, so two devices syncing in the
  same instant can theoretically race. The local SQLite server does not
  have these caveats.
- **The AI example is off.** `POST /api/ai/summarize` returns `501` on
  the hosted service (no `OPENAI_API_KEY` secret is set), exactly like a
  local server with no key in `.env`.

## Honest limits

- **Last-write-wins is simple, not magic.** If two devices edit the same
  record while offline, the one with the later `updated_at` wins and the
  other edit goes to the conflict log — it is *not* merged. This bites when
  clocks are skewed (a device with a fast clock wins races it shouldn't),
  when two people edit different fields of the same record (one field's
  edit is lost from the live record, though preserved in the log), and when
  edits are rapid (same-millisecond ties keep the server's copy). If your
  app needs field-level merging or CRDTs, this kit is the wrong tool.
- **No authentication.** The server binds to localhost by default and has
  no user accounts — anyone who can reach it can read/write all records.
  Put it behind your own auth/reverse proxy before exposing it.
- **Single-process SQLite.** Fine for personal/small-team use; not built
  for heavy concurrent write load.
- **Service workers need a secure context** (HTTPS or localhost). On a
  plain-HTTP LAN address the app still works online, but offline caching
  and install won't activate.
- **The manifest icon is SVG.** Chromium accepts it; some browsers prefer
  PNG icons at 192px/512px — add those if install prompts matter to you.
- **PowerShell scripts** were syntax-reviewed, not executed, on the build
  machine (no PowerShell available there).

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Kelick (Obi Emeka).
