/* EXAMPLE APP (not kit): a tiny notes app built on offline-pwa-kit.
 *
 * Shows the whole pattern: create/edit/delete offline, records live in
 * IndexedDB, every change is queued and synced when a connection returns.
 * Delete this file (and its <script> tag) when building your own app.
 */
(function () {
  'use strict';

  var db = OfflineKit.db.createDb();
  var statusEl = document.getElementById('sync-status');
  var listEl = document.getElementById('notes-list');
  var titleEl = document.getElementById('note-title');
  var bodyEl = document.getElementById('note-body');
  var saveBtn = document.getElementById('note-save');
  var newBtn = document.getElementById('note-new');
  var editingId = null;

  var engine = OfflineKit.sync.createBrowserSyncEngine({
    db: db,
    endpoint: '',
    onStatus: function (status, detail) {
      var labels = {
        offline: 'Offline — will sync when you reconnect',
        syncing: 'Syncing…',
        synced: 'All changes synced',
        pending: 'Changes waiting to sync',
        error: 'Sync error — will retry automatically'
      };
      statusEl.textContent = labels[status] || status;
      if (status === 'synced' || status === 'pending') render();
    }
  });

  function newId() {
    return 'note-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 8);
  }

  function render() {
    return db.getAllRecords().then(function (records) {
      var notes = records
        .filter(function (r) { return !r.deleted; })
        .sort(function (a, b) { return b.updated_at - a.updated_at; });
      listEl.innerHTML = '';
      if (!notes.length) {
        listEl.innerHTML = '<li class="empty">No notes yet. Write one above — ' +
          'it works offline.</li>';
        return;
      }
      notes.forEach(function (note) {
        var li = document.createElement('li');
        var title = document.createElement('strong');
        title.textContent = (note.data && note.data.title) || '(untitled)';
        var body = document.createElement('p');
        body.textContent = (note.data && note.data.body) || '';
        var meta = document.createElement('small');
        meta.textContent = 'Updated ' + new Date(note.updated_at).toLocaleString();
        var editBtn = document.createElement('button');
        editBtn.textContent = 'Edit';
        editBtn.onclick = function () {
          editingId = note.id;
          titleEl.value = (note.data && note.data.title) || '';
          bodyEl.value = (note.data && note.data.body) || '';
          titleEl.focus();
        };
        var delBtn = document.createElement('button');
        delBtn.textContent = 'Delete';
        delBtn.onclick = function () {
          engine.save({
            id: note.id,
            data: note.data || {},
            updated_at: Date.now(),
            deleted: true
          }).then(render);
        };
        li.appendChild(title);
        li.appendChild(body);
        li.appendChild(meta);
        li.appendChild(document.createElement('br'));
        li.appendChild(editBtn);
        li.appendChild(delBtn);
        listEl.appendChild(li);
      });
    });
  }

  saveBtn.addEventListener('click', function () {
    var record = {
      id: editingId || newId(),
      data: { title: titleEl.value.trim(), body: bodyEl.value.trim() },
      updated_at: Date.now(),
      deleted: false
    };
    editingId = null;
    titleEl.value = '';
    bodyEl.value = '';
    engine.save(record).then(render);
  });

  newBtn.addEventListener('click', function () {
    editingId = null;
    titleEl.value = '';
    bodyEl.value = '';
    titleEl.focus();
  });

  render().then(function () { return engine.syncNow(); }).then(render);
})();
