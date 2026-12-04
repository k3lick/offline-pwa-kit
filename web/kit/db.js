/* offline-pwa-kit — IndexedDB local store (KIT file).
 *
 * Stores:
 *   records — your app's records, keyed by `id`
 *   queue   — pending sync entries, keyed by record `id`
 *   meta    — small key/value state (e.g. the sync cursor)
 *
 * Promise-based wrapper around the callback IndexedDB API. No dependencies.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'offline-pwa-kit';
  var DB_VERSION = 1;

  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('records')) {
          db.createObjectStore('records', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('queue')) {
          db.createObjectStore('queue', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function tx(db, storeName, mode, fn) {
    return new Promise(function (resolve, reject) {
      var transaction = db.transaction(storeName, mode);
      var store = transaction.objectStore(storeName);
      var request = fn(store);
      transaction.oncomplete = function () { resolve(request && request.result); };
      transaction.onerror = function () { reject(transaction.error); };
      transaction.onabort = function () { reject(transaction.error); };
    });
  }

  function createDb() {
    var dbPromise = openDb();
    function withDb(fn) { return dbPromise.then(fn); }

    return {
      putRecord: function (record) {
        return withDb(function (db) {
          return tx(db, 'records', 'readwrite', function (s) { return s.put(record); });
        });
      },
      getRecord: function (id) {
        return withDb(function (db) {
          return tx(db, 'records', 'readonly', function (s) { return s.get(id); });
        });
      },
      getAllRecords: function () {
        return withDb(function (db) {
          return tx(db, 'records', 'readonly', function (s) { return s.getAll(); });
        }).then(function (rows) { return rows || []; });
      },
      /** Remove every local record (e.g. when switching sync space).
       *  Does not touch the queue or meta stores. */
      clearRecords: function () {
        return withDb(function (db) {
          return tx(db, 'records', 'readwrite', function (s) { return s.clear(); });
        });
      },
      getQueueEntries: function () {
        return withDb(function (db) {
          return tx(db, 'queue', 'readonly', function (s) { return s.getAll(); });
        }).then(function (rows) { return rows || []; });
      },
      replaceQueueEntries: function (entries) {
        return withDb(function (db) {
          return new Promise(function (resolve, reject) {
            var transaction = db.transaction('queue', 'readwrite');
            var store = transaction.objectStore('queue');
            store.clear();
            entries.forEach(function (e) { store.put(e); });
            transaction.oncomplete = resolve;
            transaction.onerror = function () { reject(transaction.error); };
          });
        });
      },
      getMeta: function (key) {
        return withDb(function (db) {
          return tx(db, 'meta', 'readonly', function (s) { return s.get(key); });
        }).then(function (row) { return row ? row.value : undefined; });
      },
      setMeta: function (key, value) {
        return withDb(function (db) {
          return tx(db, 'meta', 'readwrite', function (s) {
            return s.put({ key: key, value: value });
          });
        });
      }
    };
  }

  global.OfflineKit = global.OfflineKit || {};
  global.OfflineKit.db = { createDb: createDb };
})(typeof window !== 'undefined' ? window : globalThis);
