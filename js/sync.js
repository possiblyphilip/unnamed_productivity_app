(function (root) {
  "use strict";
  // The link to the server (see SERVER.md). A setup link (#setup=<device token>&api=<function url>) stores the
  // token on this device. After that the impression log is uploaded and the calendar comes from the server.
  // Without a token none of this runs and the app works as it always has.
  var KEY = "cc.sync", MARK = "cc.syncmark";
  var CALKEY = "cc.calstatus";
  // The last status the server gave, so a fresh page load (or a failed request) does not look like a sign-out.
  var cal = { status: "", last: 0 };
  var timer = null, busy = false;

  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } }

  function setStatus(s) { cal.status = s; save(CALKEY, s); }
  function cfg() { var c = load(KEY, null); return c && c.token && c.api ? c : null; }
  function enabled() { return !!cfg(); }

  // Returns true if the hash was a setup link. The token is removed from the address bar straight away.
  function takeSetupLink() {
    if (location.hash.indexOf("setup=") === -1) { return false; }
    var h = new URLSearchParams(location.hash.replace(/^#/, ""));
    var token = h.get("setup"), api = h.get("api");
    history.replaceState(null, "", location.pathname + location.search);
    if (!token || !api || !/^https:\/\/[^/]+\.on\.aws\/?$/.test(api)) { return false; }
    save(KEY, { token: token, api: api.replace(/\/$/, "") });
    return true;
  }
  // Returns "connected", "denied" or "error" after the Google round trip, else "".
  function takeCalendarResult() {
    var m = /^#cal=(connected|denied|error)$/.exec(location.hash);
    if (!m) { return ""; }
    history.replaceState(null, "", location.pathname + location.search);
    return m[1];
  }

  function call(method, path, body, keepalive) {
    var c = cfg();
    if (!c) { return Promise.reject(new Error("not set up")); }
    return fetch(c.api + path, {
      method: method, keepalive: !!keepalive,
      headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) { var e = new Error("server " + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }

  // ---- log ----
  // An impression changes while it is open, so it is sent again whenever its fingerprint changes.
  function fingerprint(r) { return [r.outcome, r.t1, r.events.length, r.views.length].join("|"); }
  function uploadLog(list, keepalive) {
    if (!enabled() || busy) { return Promise.resolve(0); }
    var mark = load(MARK, {}), next = {}, todo = [];
    list.forEach(function (r) {
      var f = fingerprint(r);
      next[r.id] = f;
      if (mark[r.id] !== f) { todo.push(r); }
    });
    if (!todo.length) { return Promise.resolve(0); }
    busy = true;
    var sent = {}, chain = Promise.resolve();
    for (var i = 0; i < todo.length; i += 50) {
      (function (batch) {
        chain = chain.then(function () {
          return call("POST", "/v1/log", { impressions: batch }, keepalive).then(function () { batch.forEach(function (r) { sent[r.id] = next[r.id]; }); });
        });
      })(todo.slice(i, i + 50));
    }
    return chain.then(function () { return todo.length; }, function () { return 0; }).then(function (n) {
      // Keep the marks of what went through; drop marks for records that have left the list.
      var keep = {};
      Object.keys(next).forEach(function (id) { if (sent[id]) { keep[id] = sent[id]; } else if (mark[id]) { keep[id] = mark[id]; } });
      save(MARK, keep); busy = false; return n;
    });
  }
  function uploadSoon(list) {
    if (!enabled() || timer) { return; }
    timer = setTimeout(function () { timer = null; uploadLog(list()); }, 5000);
  }

  // ---- added options ----
  // What the person typed after a long press. Queued on the device until the server has it, so a dropped
  // connection loses nothing; each use is sent with its time and the server counts it once.
  var AQ = "cc.addedq";
  function addedFlush(keepalive) {
    var q = load(AQ, []);
    if (!enabled() || !q.length || addedBusy) { return Promise.resolve(0); }
    addedBusy = true;
    var batch = q.slice(0, 50);
    return call("POST", "/v1/added", { items: batch }, keepalive).then(function () {
      var now = load(AQ, []).filter(function (a) { return !batch.some(function (b) { return b.id === a.id && b.t === a.t; }); });
      save(AQ, now); addedBusy = false; return batch.length;
    }, function () { addedBusy = false; return 0; });
  }
  var addedBusy = false;
  // The server's list of added options, with the times each was used.
  function addedList() { return call("GET", "/v1/added").then(function (r) { return r.items || []; }, function () { return null; }); }
  function addedSend(item) {
    var q = load(AQ, []); q.push(item); save(AQ, q.slice(-200));
    return addedFlush();
  }

  // ---- notes ----
  // "Tell it something" and the reasons typed when a card is turned down. Queued on the device until the server
  // has them (the same note sent twice is stored once), so the model reads them on the next screen it writes.
  var NQ = "cc.notesq";
  var notesBusy = false;
  function notesFlush(keepalive) {
    var q = load(NQ, []);
    if (!enabled() || !q.length || notesBusy) { return Promise.resolve(0); }
    notesBusy = true;
    var batch = q.slice(0, 50);
    return call("POST", "/v1/notes", { notes: batch }, keepalive).then(function () {
      var rest = load(NQ, []).filter(function (a) { return !batch.some(function (b) { return b.t === a.t && b.kind === a.kind; }); });
      save(NQ, rest); notesBusy = false; return batch.length;
    }, function () { notesBusy = false; return 0; });
  }
  // item: { t, text, kind: "note" | "reason", about }
  function noteSend(item) {
    var q = load(NQ, []); q.push(item); save(NQ, q.slice(-200));
    return notesFlush();
  }
  // Notes still waiting to go up. They are also sent with the next screen request, so none is missed.
  function notesPending() { return load(NQ, []); }

  // ---- about me ----
  // The interview transcript (or any text the person wrote about themselves). One document: a save adds to it,
  // and replace = true starts it over. The server only ever reads back its size and date.
  function intakeGet() { return call("GET", "/v1/intake"); }
  function intakePut(text, replace) { return call("PUT", "/v1/intake", replace ? { text: text, replace: true } : { text: text }); }

  // ---- model-written screens ----
  // POST /v1/next returns a bundle the app walks like any other. Rejects with an error carrying `status`
  // (502 when the model could not write a usable screen), or after 35 seconds.
  function nextScreen(body) {
    return Promise.race([
      call("POST", "/v1/next", body),
      new Promise(function (resolve, reject) { setTimeout(function () { var e = new Error("timeout"); e.status = 0; reject(e); }, 35000); })
    ]);
  }

  // ---- time zone ----
  // The server needs the person's time zone to know what "today" is for their calendar and what time to tell the
  // model. Sent when it changes (and again if the last send did not get through); the last one sent is kept.
  var TZK = "cc.tzsent";
  function tzSend() {
    if (!enabled()) { return Promise.resolve(); }
    var tz = ""; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* no Intl */ }
    if (!tz || load(TZK, "") === tz) { return Promise.resolve(); }
    return call("PUT", "/v1/tz", { tz: tz }).then(function () { save(TZK, tz); }, function () { /* tried again next time */ });
  }

  // ---- calendar ----
  function loadCalendar() {
    return call("GET", "/v1/calendar").then(function (r) { setStatus(r.status); cal.last = r.last_sync; return r; });
  }
  function connectCalendar() {
    return call("POST", "/v1/auth/google/start").then(function (r) { location.assign(r.url); });
  }
  function disconnectCalendar() {
    return call("POST", "/v1/auth/google/disconnect").then(function () { setStatus("none"); });
  }
  function profileVersion() { return call("GET", "/v1/me").then(function (r) { setStatus(r.calendar); return r.profile_version; }); }

  // ---- option bank ----
  // The bank lives on the server once there is an account. This device keeps a copy (cc.mybank) so the app
  // works offline, and remembers which server version the copy is (cc.bankver). A bank loaded from a file while
  // the server could not be reached is marked pending and sent the next time.
  var BANKVER = "cc.bankver", BANKPEND = "cc.bankpending";
  // Resolves { version, bank }, or { none: true } when the server has no bank yet. Rejects on any other failure.
  function bankGet() {
    return call("GET", "/v1/bank").then(function (r) { return { version: r.version, bank: r.bank }; }, function (e) {
      if (e.status === 404) { return { none: true }; }
      throw e;
    });
  }
  function bankPut(bank) {
    return call("PUT", "/v1/bank", { bank: bank }).then(function (r) {
      save(BANKVER, r.version); save(BANKPEND, false); return r;
    }, function (e) { save(BANKPEND, true); throw e; });
  }
  function bankSaved(version) { save(BANKVER, version); save(BANKPEND, false); }
  function bankPending() { return !!load(BANKPEND, false); }
  function bankVersion() { return load(BANKVER, 0); }
  function bankServerVersion() { return call("GET", "/v1/me").then(function (r) { return r.bank_version || 0; }); }

  cal.status = load(CALKEY, "") || "";

  root.Sync = {
    enabled: enabled, takeSetupLink: takeSetupLink, takeCalendarResult: takeCalendarResult,
    uploadLog: uploadLog, uploadSoon: uploadSoon, addedSend: addedSend, addedFlush: addedFlush, addedList: addedList,
    noteSend: noteSend, tzSend: tzSend, notesFlush: notesFlush, notesPending: notesPending, nextScreen: nextScreen, intakeGet: intakeGet, intakePut: intakePut,
    calendar: { load: loadCalendar, connect: connectCalendar, disconnect: disconnectCalendar, status: function () { return cal.status; } },
    profileVersion: profileVersion,
    bankGet: bankGet, bankPut: bankPut, bankSaved: bankSaved, bankPending: bankPending, bankVersion: bankVersion, bankServerVersion: bankServerVersion
  };
})(window);
