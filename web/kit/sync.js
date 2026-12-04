/* offline-pwa-kit — sync engine (KIT file).
 *
 * Two layers:
 *   1. A pure, environment-agnostic core (nextBackoff + SyncQueue) with an
 *      injected storage adapter. This is what the Node tests exercise.
 *   2. Browser glue (createBrowserSyncEngine) that wires the queue to
 *      IndexedDB (via kit/db.js), fetch(), and online/offline events.
 *
 * Conflict rule (same on client and server): last-write-wins per record,
 * compared on the client-supplied `updated_at` (epoch milliseconds). The
 * server keeps a conflict log of every discarded version.
 */
(function (global) {
  'use strict';

  // ------------------------------------------------------------------------
  // Core: exponential backoff
  // ------------------------------------------------------------------------

  function nextBackoff(attempt, opts) {
    opts = opts || {};
    var base = opts.base != null ? opts.base : 1000;      // ms
    var max = opts.max != null ? opts.max : 60000;        // ms
    var random = opts.random || Math.random;
    var exp = Math.min(base * Math.pow(2, attempt), max);
    // +/- 25% jitter so many clients don't retry in lockstep.
    var jitter = exp * 0.25 * (random() * 2 - 1);
    return Math.max(0, Math.round(exp + jitter));
  }

  // ------------------------------------------------------------------------
  // Core: persistent sync queue
  //
  // Storage adapter contract (all async):
  //   load()          -> array of entries
  //   save(entries)   -> persists the full entry list
  // Entry shape: { id, record, attempts, nextRetryAt }
  // ------------------------------------------------------------------------

  function SyncQueue(adapter, opts) {
    this._adapter = adapter;
    this._opts = opts || {};
    this._entries = null; // loaded lazily
  }

  SyncQueue.prototype._load = function () {
    var self = this;
    if (this._entries) return Promise.resolve(this._entries);
    return Promise.resolve(this._adapter.load()).then(function (entries) {
      self._entries = Array.isArray(entries) ? entries : [];
      return self._entries;
    });
  };

  SyncQueue.prototype._save = function () {
    return Promise.resolve(this._adapter.save(this._entries.slice()));
  };

  /** Queue a record for sync. Re-queueing the same id replaces the pending
   *  snapshot with the newest one (the queue never holds two versions). */
  SyncQueue.prototype.enqueue = function (record) {
    var self = this;
    return this._load().then(function (entries) {
      var existing = null;
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].id === record.id) { existing = entries[i]; break; }
      }
      if (existing) {
        existing.record = record;
        existing.nextRetryAt = 0; // fresh edit: try promptly
      } else {
        entries.push({ id: record.id, record: record, attempts: 0, nextRetryAt: 0 });
      }
      return self._save();
    });
  };

  SyncQueue.prototype.pending = function () {
    return this._load().then(function (entries) { return entries.length; });
  };

  SyncQueue.prototype.entries = function () {
    return this._load().then(function (entries) { return entries.slice(); });
  };

  /**
   * Try to send every due entry in one batch.
   * sendFn(records) must resolve to { accepted: [ids], stale: [ids] }.
   * Accepted and stale entries are both dropped from the queue (stale means
   * the server already holds a newer version; the pull step overwrites the
   * local copy). On failure, entries stay queued with backoff applied.
   * Returns { sent, dropped, remaining, nextRetryAt }.
   */
  SyncQueue.prototype.flush = function (sendFn, now) {
    var self = this;
    now = now != null ? now : Date.now();
    return this._load().then(function (entries) {
      var due = entries.filter(function (e) { return (e.nextRetryAt || 0) <= now; });
      if (!due.length) {
        return { sent: 0, dropped: 0, remaining: entries.length,
                 nextRetryAt: entries.length ? Math.min.apply(null, entries.map(function (e) { return e.nextRetryAt || 0; })) : null };
      }
      var records = due.map(function (e) { return e.record; });
      return Promise.resolve()
        .then(function () { return sendFn(records); })
        .then(function (result) {
          var done = {};
          (result.accepted || []).forEach(function (id) { done[id] = true; });
          (result.stale || []).forEach(function (id) { done[id] = true; });
          var before = self._entries.length;
          self._entries = self._entries.filter(function (e) { return !done[e.id]; });
          return self._save().then(function () {
            return { sent: due.length, dropped: before - self._entries.length,
                     remaining: self._entries.length,
                     nextRetryAt: self._entries.length ? Math.min.apply(null, self._entries.map(function (e) { return e.nextRetryAt || 0; })) : null };
          });
        })
        .catch(function (err) {
          due.forEach(function (e) {
            e.attempts = (e.attempts || 0) + 1;
            e.nextRetryAt = now + nextBackoff(e.attempts, self._opts);
          });
          return self._save().then(function () {
            return { sent: 0, dropped: 0, remaining: self._entries.length,
                     nextRetryAt: Math.min.apply(null, due.map(function (e) { return e.nextRetryAt; })),
                     error: String(err && err.message || err) };
          });
        });
    });
  };

  // ------------------------------------------------------------------------
  // Browser glue
  // ------------------------------------------------------------------------

  function createBrowserSyncEngine(options) {
    var db = options.db;
    var endpoint = options.endpoint || '';
    var onStatus = options.onStatus || function () {};
    var timer = null;

    // Optional per-user space: a string, or a function returning the
    // current space id (so the app can switch spaces at runtime). When
    // set, it is sent with every sync/pull so the server namespaces
    // records per space, and the pull cursor is stored per space.
    // Servers that don't know spaces (e.g. the local server.py) simply
    // ignore it and stay single-space.
    function currentSpace() {
      var s = typeof options.space === 'function' ? options.space() : options.space;
      return s ? String(s) : '';
    }
    function cursorKey() {
      var s = currentSpace();
      return s ? 'cursor:' + s : 'cursor';
    }

    var adapter = {
      load: function () { return db.getQueueEntries(); },
      save: function (entries) { return db.replaceQueueEntries(entries); }
    };
    var queue = new SyncQueue(adapter, options.backoff);

    function sendBatch(records) {
      var payload = { records: records };
      var space = currentSpace();
      if (space) payload.space = space;
      return fetch(endpoint + '/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (!res.ok) throw new Error('sync failed: HTTP ' + res.status);
        return res.json();
      });
    }

    function pull() {
      var space = currentSpace();
      var key = cursorKey();
      return db.getMeta(key).then(function (cursor) {
        var url = endpoint + '/changes?since=' + (cursor || 0) +
          (space ? '&space=' + encodeURIComponent(space) : '');
        return fetch(url)
          .then(function (res) {
            if (!res.ok) throw new Error('changes failed: HTTP ' + res.status);
            return res.json();
          })
          .then(function (payload) {
            var chain = Promise.resolve();
            (payload.records || []).forEach(function (remote) {
              chain = chain.then(function () {
                return db.getRecord(remote.id).then(function (local) {
                  // Server already resolved conflicts; take its version
                  // unless we hold a strictly newer local edit.
                  if (!local || remote.updated_at >= local.updated_at) {
                    return db.putRecord(remote);
                  }
                });
              });
            });
            return chain.then(function () {
              return db.setMeta(key, payload.cursor);
            });
          });
      });
    }

    function scheduleRetry(at) {
      if (timer) clearTimeout(timer);
      if (at == null) return;
      var delay = Math.max(250, at - Date.now());
      timer = setTimeout(function () { syncNow(); }, delay);
    }

    function syncNow() {
      if (!navigator.onLine) { onStatus('offline'); return Promise.resolve(); }
      onStatus('syncing');
      return queue.flush(sendBatch)
        .then(function (r) {
          if (r.error) { onStatus('error', r); scheduleRetry(r.nextRetryAt); return r; }
          return pull().then(function () {
            onStatus(r.remaining ? 'pending' : 'synced', r);
            scheduleRetry(r.nextRetryAt);
            return r;
          });
        })
        .catch(function (err) { onStatus('error', { error: String(err) }); });
    }

    window.addEventListener('online', syncNow);
    window.addEventListener('offline', function () { onStatus('offline'); });

    return {
      queue: queue,
      /** Save a record locally and queue it for sync. */
      save: function (record) {
        return db.putRecord(record)
          .then(function () { return queue.enqueue(record); })
          .then(function () { return syncNow(); });
      },
      syncNow: syncNow,
      pull: pull
    };
  }

  var api = {
    nextBackoff: nextBackoff,
    SyncQueue: SyncQueue,
    createBrowserSyncEngine: createBrowserSyncEngine
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.OfflineKit = global.OfflineKit || {};
  global.OfflineKit.sync = api;
})(typeof window !== 'undefined' ? window : globalThis);
