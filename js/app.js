(function () {
  "use strict";

  var app = document.getElementById("app");

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }
  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } }

  // A refresh keeps the day going: the last pick, the screen you were on, and the labels shown, picked and turned down (these reset on a new day). Also kept: the Google Calendar sign-in, the settings on the Integrations
  // screen, the impression log (a record of what was shown and done, which must outlive a refresh), the options the
  // person added and the queue of them not yet sent, and the server link (device token and upload marks, see sync.js). Anything Sync stores under cc. must be listed here.
  var KEEP = { "cc.state": 1, "cc.mbundle": 1, "cc.mrecent": 1, "cc.gcal": 1, "cc.lenses": 1, "cc.profile": 1, "cc.you": 1, "cc.log": 1, "cc.mybank": 1, "cc.sync": 1, "cc.syncmark": 1, "cc.calstatus": 1, "cc.added": 1, "cc.addedq": 1, "cc.snooze.cal": 1, "cc.snooze.about": 1, "cc.snooze.loc": 1, "cc.tzsent": 1 };
  try {
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf("cc.") === 0 && !KEEP[k]) { localStorage.removeItem(k); } });
  } catch (e) { /* storage blocked */ }

  // Only what works today. The rows tagged "manual" are set by the person, not read from a device.
  var INTEGRATIONS = [
    ["Schedule", [["gcal", "Google Calendar"]]],
    ["Place and sky", [["weather", "Weather and location"], ["moon", "Moon phase"]]],
    ["You, set by hand", [["energy", "Energy today"], ["sleep", "Sleep hours"], ["cycle", "Cycle days"]]],
    ["Astrology", [["birthday", "Birthday"], ["zodiac", "Moon sign and season"], ["sign", "Your sign and the moon"]]]
  ];
  var LENS_IDS = { sleep: true, moon: true, cycle: true, zodiac: true, sign: true };
  var LENS_NOTE = { sleep: "Choose last night's sleep to show it.", cycle: "Choose a day to show it.", moon: "It is calculated.", zodiac: "It is calculated.", sign: "Compares your Sun sign with today's moon sign." };
  var DAY_MODES = [["sick", "Sick"], ["travel", "Travelling"], ["big", "Big day"], ["rough", "Rough day"]];
  var DOWS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var STOPS = [["8:10a", 490], ["11:40a", 700], ["12:40p", 760], ["2:10p", 850], ["6:10p", 1090], ["8:30p", 1230]];
  function quietCard(x) { return { id: "q_auto", option: "quiet", text: (x.view.node && x.view.node.quiet) || "Nothing needed right now.", tags: { kind: "quiet" }, signal: {} }; }

  var bundle = null;
  var sess = null;
  var sessions = {};
  var precomputed = "";
  var S = load("cc.state", {});
  var offers = load("cc.offers", []).filter(function (o) { return o.source !== "sample"; });
  // Every set of cards shown, with the order, every lens that is true, how long it was looked at, and what was done.
  var log = Log.create({ list: load("cc.log", []) });
  var logTimer = null;
  function flushLog() { clearTimeout(logTimer); logTimer = null; save("cc.log", log.all()); Sync.uploadSoon(log.all); }
  function flushLogSoon() { if (!logTimer) { logTimer = setTimeout(flushLog, 800); } }
  // A made-up history is baked in, so learned chips and ordering show from the first open.
  var baked = Sim.demoHistory();
  function history() { return baked.concat(offers); }
  var lenses = Object.assign({ sleep: { enabled: true }, moon: { enabled: true }, cycle: { enabled: true }, zodiac: { enabled: true }, sign: { enabled: false } }, load("cc.lenses", {}));
  var profile = Object.assign({ birth: "", cals: {} }, load("cc.profile", {}));
  var notes = load("cc.notes", []);

  // ---- model-written screens (SERVER.md, "Model-written screens") ----
  // With an account, the server's model writes each screen, and a child screen for every card on it, so a pick from
  // the first screen is instant. A pick from a child screen, a turn-down, or a screen whose time has passed asks
  // the server again. If it cannot be reached there is a retry button; the built-in planner is used only when
  // the person switches this off in the menu.
  var M = { bundle: null, loading: false, error: "", seq: 0 };
  (function () { var s = load("cc.mbundle", null); if (s && s.day === todayIso() && s.b && s.b.nodes) { M.bundle = s.b; } })();
  function modelOn() { return Sync.enabled() && load("cc.model", true) !== false; }
  function modelOption(card) { return card.option && !/^(gen|added):/.test(card.option) ? card.option : null; }
  function recordModel(ev, m) {
    S.model = S.model || { events: [] };
    ev.m = m;
    S.model.events.push(ev);
    S.model.events = S.model.events.slice(-40);
  }
  // Labels shown, picked and turned down over the last five days, so the model does not repeat itself.
  function noteRecent(kind, label) {
    var r = load("cc.mrecent", {}), d = todayIso();
    var e = r[d] = r[d] || { shown: [], picked: [], declined: [] };
    if (e[kind].indexOf(label) === -1) { e[kind].push(label); }
    e[kind] = e[kind].slice(-60);
    Object.keys(r).sort().slice(0, -5).forEach(function (k) { delete r[k]; });
    save("cc.mrecent", r);
  }
  function modelRecent() {
    var r = load("cc.mrecent", {}), out = { shown: [], picked: [], declined: [] };
    Object.keys(r).sort().forEach(function (d) {
      ["shown", "picked", "declined"].forEach(function (k) { (r[d][k] || []).forEach(function (l) { if (out[k].indexOf(l) === -1) { out[k].push(l); } }); });
    });
    return out;
  }
  // The broad directions picked on the way down to the screen being asked for, oldest first. An action clears it, and
  // so does half an hour of nothing.
  function modelPath() {
    var p = S.model && S.model.path;
    return p && nowMin() - p.at <= 30 ? p.labels : [];
  }
  function setModelPath(label, m) {
    S.model = S.model || { events: [] };
    var cur = label ? (modelPath().concat([label])).slice(-6) : [];
    S.model.path = cur.length ? { labels: cur, at: m } : null;
  }
  // The time the next screen is for: now, or when what was just picked ends.
  function modelNow(m) { return S.activity && S.activity.until > m ? S.activity.until : m; }
  function modelBody(m) {
    var c = ctxNow(), st = lensStates(c);
    return {
      day: c.day, now: Model.hhmm(m), energy: test.energy, day_mode: S.dayMode ? S.dayMode.label : undefined,
      context: { sunrise: c.sunrise, sunset: c.sunset, moon: { phase: c.moon.name, sign: c.moon.sign }, weather: c.weather, calendar: c.calendar },
      lenses: Object.keys(st).map(function (id) { return { name: id, state: lensText(id, c) }; }),
      today: ((S.model && S.model.events) || []).map(function (e) { var o = { t: Model.hhmm(e.m) }; if (e.picked) { o.picked = e.picked; } if (e.declined) { o.declined = e.declined; } return o; }),
      recent: modelRecent(),
      path: modelPath(),
      notes: Sync.notesPending()
    };
  }
  function fetchNext(m) {
    if (M.loading) { return; }
    M.loading = true; M.error = "";
    var seq = ++M.seq;
    Sync.nextScreen(modelBody(m)).then(function (b) {
      if (seq !== M.seq) { return; }
      M.bundle = b; M.loading = false; M.error = "";
      S.cursor = { node: b.root, setAt: nowMin() };
      b.nodes[b.root].cards.forEach(function (id) { if (!b.cards[id].opens) { noteRecent("shown", b.cards[id].label); } });
      saveAll(); ui.enterOnce = true; render();
    }, function (e) {
      if (seq !== M.seq) { return; }
      M.loading = false; M.error = e && e.status === 502 ? "model" : "network";
      render();
    });
  }

  // Options the person added ("what I am doing now"), with every time each was used.
  // They go to the planner as cards. The server keeps the same list so it survives a change of phone.
  var added = load("cc.added", {});
  function addedIdFor(text) { return "added:" + (text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "something"); }
  function applyAdded() {
    Planner.setAdded(Object.keys(added).map(function (k) { return added[k]; }));
    sessions = {}; precomputed = "";
  }
  function rememberAdded(id, text, t) {
    var a = added[id] = added[id] || { id: id, text: text, times: [] };
    if (a.times.indexOf(t) === -1) { a.times.push(t); }
    a.times = a.times.slice(-200);
    save("cc.added", added);
    applyAdded();
  }
  function mergeServerAdded() {
    Sync.addedList().then(function (items) {
      if (!items) { return; }
      var changed = false;
      items.forEach(function (it) {
        var a = added[it.id] = added[it.id] || { id: it.id, text: it.text, times: [] };
        (it.times || []).forEach(function (t) { if (a.times.indexOf(t) === -1) { a.times.push(t); changed = true; } });
      });
      if (changed) { save("cc.added", added); applyAdded(); render(); }
    });
  }
  // The thing the person was doing just before now, and how many minutes ago it started, so the gaps between things can be learned.
  function previousThing(x) {
    var a = S.activity;
    return a ? { prev: { option: a.option || null, label: a.label, at: a.at }, since: x.m - a.at } : { prev: null, since: null };
  }
  var test = Object.assign({ on: false, minutes: null, dow: null, live: true, energy: "normal", sleep: 7, cycleDay: 0, sleepDay: "", pause: true, auto: false }, load("cc.test", {}));
  // What the person sets by hand on the Integrations screen is kept. Last night's sleep only counts for the day it was set.
  (function () {
    var you = load("cc.you", {});
    ["sleep", "cycleDay", "energy", "sleepDay"].forEach(function (k) { if (you[k] !== undefined) { test[k] = you[k]; } });
    if (test.sleepDay !== todayKey()) { test.sleep = 7; test.sleepDay = ""; }
  })();
  test.sleep = snapSleep(test.sleep);
  // Colour palettes. Each is a set of roles in css/app.css, picked from the menu and kept on this device.
  var PALETTES = [
    { id: "sand", name: "Sand and sage", note: "Richer sand, green as the accent", c: ["#E3D5BA", "#FAF6EC", "#6F8F78"] },
    { id: "sage", name: "Sage", note: "The first prototype", c: ["#667F70", "#f7f4f0", "#9DB8A6"] },
    { id: "robin", name: "Robin's egg", note: "Pastel blue-green and teal", c: ["#CFE6E4", "#FBF8F1", "#3E9A9C"] },
    { id: "eggshell", name: "Eggshell and teal", note: "Light, with teal", c: ["#F4EEE1", "#FFFDF8", "#2A8C86"] },
    { id: "brown", name: "Soft brown", note: "Warm and low-key", c: ["#7A6354", "#F6EFE6", "#C9A27E"] },
    { id: "lively", name: "Lively", note: "Sunny, for comparison", c: ["#F4C95D", "#FFF9EA", "#E4572E"] }
  ];
  function paletteById(id) { return PALETTES.filter(function (q) { return q.id === id; })[0] || PALETTES[0]; }
  var palette = paletteById(load("cc.palette", "sand")).id;
  function applyPalette() {
    document.documentElement.setAttribute("data-palette", palette);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) { meta.setAttribute("content", paletteById(palette).c[0]); }
  }
  applyPalette();

  var ui = { diag: null, sheet: null, menu: false, screen: "today", drawer: false, draft: "", noteSent: false, calMsg: "", hold: false, exiting: null, enterOnce: false, titleNew: false, swap: null, trail: [], fwd: [], fresh: null, now: false };
  var holdTimer = null;
  var exitTimer = null;
  var live = { weather: [], sunrise: "07:00", sunset: "17:00", calendar: [], other: [], allDay: [], cals: [], calFailed: [], calState: "", place: null, moon: Ctx.moonFor(new Date()) };

  // ---- time and context ----
  function todayKey() { var d = new Date(); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); }
  function realMinutes() { var d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
  function nowMin() { return Math.min(1438, (test.minutes !== null ? test.minutes : realMinutes()) + (S.skew || 0)); }
  function dowNow() { return test.dow !== null ? test.dow : new Date().getDay(); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function hm(h) { var t = Math.round(h * 60), m = t % 60; return Math.floor(t / 60) + "h" + (m ? " " + m + "m" : ""); }
  function snapSleep(h) { return h < 6 ? 5 : h < 8 ? 7 : 9; }

  // Commitments that repeat (from a personal bank), added to the day's calendar on the days they apply.
  var recurring = [], bankName = "";
  function recurringFor(day) {
    var dow = new Date(day + "T12:00:00").getDay(), type = dow === 0 || dow === 6 ? "weekend" : "weekday";
    return recurring.filter(function (e) { return e.days === "any" || e.days === type; }).map(function (e) { return { start: e.start, end: e.end, title: e.title }; });
  }

  function ctxNow() {
    if (!test.live) {
      var c = Sample.context;
      return { day: c.day, weather: c.weather, sunrise: c.sunrise, sunset: c.sunset, calendar: c.calendar.concat(recurringFor(c.day)), moon: { name: cap(c.moon.phase), group: Learner.moonGroup(c.moon.phase), sign: c.moon.sign } };
    }
    var d = new Date();
    var day = d.getFullYear() + "-" + (d.getMonth() < 9 ? "0" : "") + (d.getMonth() + 1) + "-" + (d.getDate() < 10 ? "0" : "") + d.getDate();
    return { day: day, weather: live.weather, sunrise: live.sunrise, sunset: live.sunset, calendar: live.calendar.concat(recurringFor(day)), moon: { name: live.moon.name, group: Learner.moonGroupFromElongation(live.moon.elongation), sign: live.moon.sign } };
  }

  function sleepSet() { return test.sleepDay === todayKey(); }

  function lensStates(c) {
    var s = {};
    if (lenses.sleep.enabled && sleepSet()) { s.sleep = Learner.sleepState(test.sleep); }
    if (lenses.moon.enabled) { s.moon = c.moon.group; }
    if (lenses.cycle.enabled && test.cycleDay > 0) { s.cycle = Learner.cyclePhase(test.cycleDay); }
    if (lenses.sign.enabled && hasSign()) { s.sign = Astro.relation(sunSign(profile.birth), c.moon.sign) || undefined; }
    return s;
  }

  // Everything true right now, whether or not the lens is switched on, so any of it can be tested later.
  function lensAll(x) {
    var c = x.c, out = { enabled: {}, energy: test.energy, dayMode: (S.dayMode && S.dayMode.mode) || null };
    Object.keys(lenses).forEach(function (id) { out.enabled[id] = !!lenses[id].enabled; });
    out.moon = { group: c.moon.group, name: c.moon.name, sign: c.moon.sign || null };
    out.sleep = sleepSet() ? { hours: test.sleep, state: Learner.sleepState(test.sleep) } : null;
    out.cycle = test.cycleDay > 0 ? { day: test.cycleDay, phase: Learner.cyclePhase(test.cycleDay) } : null;
    var seg = (c.weather || []).filter(function (w) { return x.m >= Model.mins(w.from) && x.m < Model.mins(w.to); })[0];
    out.weather = seg ? seg.sky : null;
    out.daylight = x.m >= Model.mins(c.sunrise) && x.m < Model.mins(c.sunset);
    out.nextEventIn = x.live.next ? Model.mins(x.live.next.start) - x.m : null;
    out.astro = Astro.snapshot(profile.birth, c);
    return out;
  }

  // Called after every render of the cards. Opens an impression when a new set appears, and says
  // whether the set is on screen right now.
  function syncLog() {
    var now = Date.now();
    var cards = ui.screen === "today" && !ui.hold && !ui.exiting && current && current.view && current.view.node;
    shownKey = cards ? current.view.id : null;
    if (cards) {
      var x = current, all = cardsFor(x), onScreen = {};
      shownCards(x).forEach(function (c) { onScreen[c.id] = true; });
      log.open({
        key: x.view.id, node: x.view.id, bank: bankName || "built-in", slice: x.slice, dow: dowNow(), minutes: x.m,
        lenses: lensAll(x), ctx: ctxSnap(x), source: test.minutes !== null ? "test" : "live",
        cards: all.map(function (c) { return { card: c.id, option: c.option, active: isActive(c), onScreen: !!onScreen[c.id] }; })
      }, now);
    }
    log.look(!!cards && !ui.menu && document.visibilityState === "visible", now, cards ? inWindow() : null);
    flushLogSoon();
  }

  // Which cards are inside the window right now (any part of the card), by id, so a card pushed below the edge of
  // the phone is not counted as looked at.
  function inWindow() {
    var seen = {}, els = app.querySelectorAll(".card[data-id]"), h = window.innerHeight || document.documentElement.clientHeight, i, r;
    for (i = 0; i < els.length; i++) {
      r = els[i].getBoundingClientRect();
      if (r.height > 0 && r.bottom > 0 && r.top < h) { seen[els[i].getAttribute("data-id")] = true; }
    }
    return seen;
  }
  var scrollTimer = null;
  window.addEventListener("scroll", function () { if (!scrollTimer) { scrollTimer = setTimeout(function () { scrollTimer = null; if (ui.screen === "today") { syncLog(); } }, 300); } }, true);

  var sunSign = Astro.sunSign;
  function hasSign() { return Astro.validBirth(profile.birth); }

  function lensText(id, c) {
    if (id === "sleep") { return "Slept " + hm(test.sleep); }
    if (id === "moon") { return c.moon.name; }
    if (id === "sign") { return "Moon in " + c.moon.sign + ", your " + sunSign(profile.birth) + " Sun"; }
    return cap(Learner.cyclePhase(test.cycleDay)) + " phase, day " + test.cycleDay;
  }

  // One plan per sleep band (about 5, 7 or 9 hours), kept for the context it was made for. Switching
  // between them is instant, and the new plan restores the node the user was on.
  function planFor(c, sleep) {
    var sig = [c.day, test.live ? 1 : 0, test.energy, sleep, live.weather.length, c.calendar.map(function (e) { return e.start + e.end; }).join(), live.sunrise, live.sunset].join("|");
    latest[sig] = { c: c, sleep: sleep };
    if (!sessions[sig]) {
      sessions[sig] = Staging.create({
        first: function () { return makeSession(latest[sig].c, latest[sig].sleep, learnedFor(latest[sig].c)); },
        // Stand-in for the server: plan again with everything the log now says, then plan two levels ahead of
        // where the person is. Run later, not now, so the screen they are going to is never held up by it.
        build: function (rev, done) {
          var lz = learnedFor(latest[sig].c);
          setTimeout(function () { var s = makeSession(latest[sig].c, latest[sig].sleep, lz); warm(s); done(s); }, replanDelay);
        },
        ready: function () { render(); }
      });
    }
    return sessions[sig].get(learnedFor(c).rev, canSwap());
  }

  var latest = {}, replanDelay = 0, shownKey = null;
  function makeSession(c, sleep, l) { return Planner.session(Object.assign({}, c, l.counts), { energy: test.energy, sleep: sleep, learned: l.taste }); }
  // Plan the node the person is on and the two levels below it.
  function warm(s) {
    var key = S.cursor && S.cursor.node && s.restore(S.cursor.node);
    s.expand(key || s.bundle.root, 2);
  }
  // A new plan may only replace the old one while no set of cards is on screen (see js/staging.js).
  function canSwap() { return !(shownKey && S.cursor && S.cursor.node === shownKey); }

  // What the person has taken up, turned down and passed over (js/taste.js), read from the impression log, with
  // the lens states that are true now. It is read again whenever a set closes with a pick, a turn-down, back or
  // navigation, or a lens changes. The result is a new revision; planFor stages a new plan for it.
  var learnedMemo = null;
  function learnedFor(c) {
    var n = 0, states = lensStates(c || ctxNow());
    log.all().forEach(function (r) { if (r.outcome === "picked" || r.outcome === "rejected" || r.outcome === "back" || r.outcome === "nav") { n += 1; } });
    var rev = n + "|" + JSON.stringify(states);
    if (!learnedMemo || learnedMemo.rev !== rev) {
      var now = Date.now();
      learnedMemo = { rev: rev, taste: Taste.build(log.all(), Planner.OPTIONS, now, { states: states }), counts: Taste.counts(log.all(), now) };
    }
    return learnedMemo;
  }

  function precompute() {
    var c = ctxNow();
    [5, 7, 9].forEach(function (h) { var s = planFor(c, h); s.expand(s.bundle.root, 2); });
  }

  function compute() {
    var m = nowMin();
    var c = ctxNow();
    if (S.day !== todayKey()) { S = { day: todayKey() }; }
    if (S.cursor && S.cursor.setAt > m) { S = { day: S.day, dayMode: S.dayMode }; }
    var cursor, view;
    if (modelOn()) {
      sess = null;
      bundle = M.bundle || { root: null, nodes: {}, cards: {} };
      cursor = S.cursor || { node: bundle.root, setAt: 0 };
      view = Model.advance(bundle, cursor, m);
      // No screen, or its time has passed: ask for one.
      if (!view.node && !M.loading && !M.error && ui.screen === "today") { fetchNext(modelNow(m)); }
    } else {
      sess = planFor(c, test.sleep);
      bundle = sess.bundle;
      cursor = S.cursor || { node: bundle.root, setAt: 0 };
      if (cursor.node && !bundle.nodes[cursor.node]) { sess.restore(cursor.node); }
      view = Model.advance(bundle, cursor, m, sess.ensure);
    }
    return { m: m, c: c, cursor: cursor, view: view, live: Model.liveFor(c, m), states: lensStates(c), slice: Learner.sliceOf(dowNow(), m) };
  }

  function isActive(card) { return !!(card.signal && card.signal.energy > 0); }

  // Every card on the node. The first `show` are on screen; the rest wait in reserve to replace a card the person
  // long presses. The learned order only reorders within each group.
  function cardsFor(x) {
    var cards = x.view.cards.slice();
    if (!cards.length) { return [quietCard(x)]; }
    var p = Learner.tilt(history(), x.slice, x.states);
    if (p === null) { return cards; }
    var activeFirst = p >= 0.5;
    var show = x.view.node.show || cards.length;
    function order(list) {
      return list.map(function (c, i) { return { c: c, i: i }; }).sort(function (a, b) {
        var aa = isActive(a.c) ? 1 : 0, bb = isActive(b.c) ? 1 : 0;
        if (aa !== bb) { return activeFirst ? bb - aa : aa - bb; }
        return a.i - b.i;
      }).map(function (o) { return o.c; });
    }
    return order(cards.slice(0, show)).concat(order(cards.slice(show)));
  }

  // What is on screen: the first `show` cards, with any the person has replaced swapped for one from the reserve
  // (the cards after the first `show`). Nothing else is shown.
  function swapOf(x) { return ui.swap && ui.swap.view === x.view.id ? ui.swap : null; }
  function newSwap(x) { return (ui.swap = { view: x.view.id, slots: {}, used: {}, fresh: {}, added: [] }); }
  // Reserve cards not yet on screen. "Another option" takes the next one and keeps everything already shown.
  function reserveLeft(x) {
    var node = x.view.node, sw = swapOf(x);
    if (!node || !node.show) { return []; }
    return cardsFor(x).slice(node.show).filter(function (c) { return !(sw && sw.used[c.id]); });
  }
  function shownCards(x) {
    var all = cardsFor(x), node = x.view.node;
    if (!node || !node.show) { return all; }
    var sw = swapOf(x), byId = {};
    all.forEach(function (c) { byId[c.id] = c; });
    var ids = all.slice(0, node.show).map(function (c) { return c.id; }).concat(sw && sw.added ? sw.added : []);
    return ids.map(function (id) {
      var slot = sw && sw.slots[id];
      return byId[slot ? slot.chain[slot.pos] : id];
    }).filter(Boolean);
  }

  function operational(x) {
    var out = [], m = x.m, c = x.c, next = x.live.next;
    if (next) {
      var n = Model.mins(next.start) - m;
      out.push(n <= 90 ? next.title + " in " + n + " min" : next.title + " at " + Model.clock(Model.mins(next.start)));
    }
    var segs = c.weather || [], cur = null, i;
    for (i = 0; i < segs.length; i++) { if (m >= Model.mins(segs[i].from) && m < Model.mins(segs[i].to)) { cur = segs[i]; } }
    if (cur && cur.sky === "rain") {
      var dry = segs.filter(function (s) { return s.sky === "dry" && Model.mins(s.from) >= m; })[0];
      out.push(dry ? "Rain until about " + Model.clock(Model.mins(dry.from)) : "Rain for the rest of the day");
    } else if (cur) {
      var rain = segs.filter(function (s) { return s.sky === "rain" && Model.mins(s.from) > m && Model.mins(s.from) - m <= 240; })[0];
      if (rain) { out.push("Dry until " + Model.clock(Model.mins(rain.from))); }
    }
    var toSunset = Model.mins(c.sunset) - m;
    if (toSunset > 0 && toSunset <= 180) { out.push("Sunset " + Model.clock(Model.mins(c.sunset))); }
    return out;
  }

  // Context is consolidated into a few chips. Patterns the app has learned come first. The rest are one line
  // per lens, rotating through the day, grouped: sleep, cycle, and moon with zodiac. Lenses switched off never show.
  var LENS_ORDER = ["sleep", "cycle", "moon", "zodiac", "sign"];
  var LENS_GROUPS = [["sleep"], ["cycle"], ["moon", "zodiac", "sign"]];
  function lensChips(x) {
    var hidden = {}, learned = {}, out = [];
    Object.keys(lenses).forEach(function (id) { if (!lenses[id].enabled) { hidden[id] = true; } });
    Learner.chipsFor(history(), x.slice, x.states, hidden, 3).forEach(function (f) {
      if (f.kind === "pair") {
        out.push(f.lens.map(function (id) { return lensText(id, x.c); }).join(" · "));
        f.lens.forEach(function (id) { learned[id] = "pair"; });
      } else { learned[f.lens] = true; }
    });
    var hour = Math.floor(x.m / 30);
    function rotate(id, options) { return options.length ? options[(hour + LENS_ORDER.indexOf(id)) % options.length] : null; }
    var texts = {
      sleep: sleepSet() ? "Slept " + hm(test.sleep) : null,
      cycle: test.cycleDay > 0 ? lensText("cycle", x.c) : null,
      moon: x.c.moon.name,
      zodiac: x.c.moon.sign ? rotate("zodiac", (lenses.sign.enabled && hasSign() ? [] : ["Moon in " + x.c.moon.sign]).concat([sunSign(x.c.day) + " season"])) : null,
      sign: lenses.sign.enabled && hasSign() && x.c.moon.sign ? lensText("sign", x.c) : null
    };
    var groups = [];
    LENS_GROUPS.forEach(function (ids) {
      var parts = ids.filter(function (id) { return !hidden[id] && texts[id] && learned[id] !== "pair"; });
      if (!parts.length) { return; }
      groups.push({ text: parts.map(function (id) { return texts[id]; }).join(" · "), learned: parts.some(function (id) { return learned[id] === true; }) });
    });
    groups.sort(function (p, q) { return (q.learned ? 1 : 0) - (p.learned ? 1 : 0); });
    return out.concat(groups.map(function (g) { return g.text; })).slice(0, 4);
  }

  // ---- rendering ----
  function hamburger() {
    return '<button type="button" class="hamburger" data-act="navmenu" aria-label="Menu" aria-expanded="' + (ui.menu ? "true" : "false") + '"><span></span><span></span><span></span></button>';
  }

  function topHtml(x) {
    var v = x.view, title, sub;
    if (S.dayMode) {
      title = "Quiet day";
      sub = "Day mode: " + S.dayMode.label.toLowerCase() + " \u00b7 Ends at midnight";
    } else {
      title = v.node ? v.node.title : "Today";
      var a = S.activity;
      if (a && x.m < a.until) {
        title = a.label;
        sub = (a.steps ? a.steps.join(", ") + " \u00b7 " : "") + "Until " + Model.clock(a.until);
      }
      else if (a) { sub = "Last selection: " + a.label; }
      else { sub = v.id === bundle.root ? "Start of day" : ""; }
    }
    return '<header class="top"><div class="row">' + hamburger() + '<h1' + (ui.titleNew ? ' class="new"' : '') + '>' + esc(title) + '</h1>' +
      '</div>' +
      '<p class="sub">' + esc(sub) + "</p></header>";
  }

  // While cards leave and the next set is on its way, the box keeps its height so nothing jumps.
  function boxStyle() { return ui.boxHeight ? ' style="min-height:' + ui.boxHeight + 'px"' : ""; }

  // A greeting above the first choices of a block. Not inside a category, and not while the cards are away.
  function greetingHtml(x) {
    var node = x.view.node;
    if (!node || node.children.back || node.type === "during_event" || !node.cards.length) { return ""; }
    var h = Math.floor(x.m / 60);
    var word = h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : h < 22 ? "Good evening" : "Hello";
    return '<h2 class="greeting">' + word + "</h2>" + setupPromptHtml();
  }

  // ---- asking for what is missing ----
  // A signed-in person with no calendar connected, or nothing stored under About me, is asked once at the top of
  // the first screen of a block. One ask at a time, calendar, then location, then About me. "Not now" quiets it for three days; connecting
  // or saving removes it for good. Nothing is asked until the server has said what is missing, so it never flashes.
  var SNOOZE_MS = 3 * 24 * 3600 * 1000;
  var aboutStored = null; // null until the server has answered; then true or false
  function snoozed(what) { return Date.now() < load("cc.snooze." + what, 0); }
  function missingWhat() {
    if (!Sync.enabled()) { return null; }
    if (ui.calChecked && Sync.calendar.status() !== "ok" && !snoozed("cal")) { return "cal"; }
    if (live.place && live.place.label !== "your location" && !snoozed("loc")) { return "loc"; }
    if (aboutStored === false && !snoozed("about")) { return "about"; }
    return null;
  }
  function setupPromptHtml() {
    var what = missingWhat();
    if (!what) { return ""; }
    var text, act, label;
    if (what === "cal") {
      var renew = Sync.calendar.status() === "needs_reconnect";
      text = renew ? "Your calendar sign-in has run out. Reconnect it so suggestions keep working around your day." : "Connect your calendar so suggestions work around what is already planned.";
      act = "calconnect"; label = renew ? "Reconnect calendar" : "Connect calendar";
    } else if (what === "loc" && ui.locTried === "asked") {
      // Tapped, and the browser is still finding the position: show it straight away instead of looking unresponsive.
      return '<div class="setup"><p>Finding your location. Your browser may ask you to allow it.</p><div class="actions"><button type="button" class="pill" disabled>Finding your location\u2026</button></div></div>';
    } else if (what === "loc") {
      text = ui.locTried === "failed"
        ? "Your location did not come through. Allow location for this site in your browser settings, then tap again."
        : "Share your location so the weather, sunrise and sunset are yours and not a default city.";
      act = "locate"; label = ui.locTried === "failed" ? "Try again" : "Share location";
    } else {
      text = "Tell me a little about yourself, such as your routines and what matters to you, so suggestions fit your life.";
      act = "aboutsheet"; label = "Add About me";
    }
    return '<div class="setup"><p>' + esc(text) + '</p><div class="actions"><button type="button" class="pill" data-act="' + act + '">' + label + '</button>' +
      '<button type="button" class="quiet" data-act="snoozeask" data-what="' + what + '">Not now</button></div></div>';
  }
  function checkAbout() {
    if (!Sync.enabled()) { return; }
    Sync.intakeGet().then(function (r) { aboutStored = !!(r && r.stored); render(); }, function () { /* offline: ask nothing */ });
  }

  function midHtml(x, cards) {
    var v = x.view;
    if (S.dayMode) { return '<div class="card still">Nothing needed today.</div><div><button class="pill" data-act="enddaymode">End day mode</button></div>'; }
    if (!v.node && modelOn()) {
      if (M.error) {
        return '<div class="card still">' + (M.error === "model" ? "The model could not write a screen." : "Could not reach the server.") + '</div><div><button type="button" class="pill" data-act="retrynext">Try again</button></div>';
      }
      return '<div class="card still">Writing the next screen.</div>';
    }
    if (!v.node) { return '<div class="card still">Nothing needed.</div>'; }
    if (ui.exiting) {
      var ex = ui.exiting;
      return greetingHtml(x) + '<div class="stack"' + boxStyle() + '>' + ex.cards.map(function (c) {
        var cls = "card ghost", style = "";
        if (ex.pickedId === c.id) {
          cls += ex.how === "swipe" ? " slide-right" : " keep";
          if (ex.how === "swipe" && ex.dx) { style = ' style="--x:' + Math.round(ex.dx) + 'px"'; }
        } else if (ex.goneId === c.id) { cls += " gone"; }
        else if (ex.pickedId) { cls += " fade"; }
        return '<div class="' + cls + '"' + style + '>' + esc(c.text) + "</div>";
      }).join("") + "</div>";
    }
    if (ui.hold) { return greetingHtml(x) + '<div class="stack empty"' + boxStyle() + "></div>"; }
    return greetingHtml(x) + '<div class="stack' + (ui.enterOnce ? " enter" : "") + '">' + cards.map(function (c, i) {
      if (c.tags && c.tags.kind === "quiet") { return '<div class="card still">' + esc(c.text) + "</div>"; }
      var btn = '<button class="card' + (ui.fresh && ui.fresh[c.id] ? " fresh" : "") + '" data-act="pick" data-id="' + esc(c.id) + '">' + esc(c.text) + "</button>";
      return btn;
    }).join("") + "</div>" + addMoreHtml(x);
  }

  // Which section of the stats screen a chip opens onto.
  function focusFor(text) {
    if (/moon|season/i.test(text)) { return "sky"; }
    if (/^All day:|rain|dry|sunset|\bin \d+ min|\bat \d/i.test(text)) { return "now"; }
    return "body";
  }

  function bottomHtml(x) {
    var ops = operational(x).slice(0, 2);
    function chip(text, cls) { return '<button type="button" class="chip' + cls + '" data-act="stats" data-focus="' + focusFor(text) + '">' + esc(text) + "</button>"; }
    var days = test.live ? live.allDay.slice(0, 2).map(allDayLabel) : [];
    var chips = (days.length ? [chip("All day: " + days.join(" \u00b7 "), "")] : [])
      .concat(ops.length ? [chip(ops.join(" \u00b7 "), "")] : [])
      .concat(lensChips(x).map(function (t) { return chip(t, " lens"); }));
    return '<footer class="bottom">' + chips.join("") + "</footer>";
  }

  // The stats screen. Everything here is invented: the day comes from the sample, the body numbers from the
  // test settings, and the goal progress is a placeholder until there is a real model behind it.
  function statRow(label, value) { return '<div class="stat-row"><span>' + esc(label) + "</span><b>" + esc(value) + "</b></div>"; }
  function goalRow(label, value, pct) {
    return '<div class="stat-row goal"><span>' + esc(label) + "</span><b>" + esc(value) + '</b><i class="bar"><i style="width:' + pct + '%"></i></i></div>';
  }

  function statsHtml(x) {
    var c = x.c, rows;
    var nowRows = operational(x).map(function (t) { return statRow("", t); });
    var calendar = (c.calendar || []).map(function (e) { return statRow(e.title, Model.clock(Model.mins(e.start)) + " to " + Model.clock(Model.mins(e.end))); });
    var body = sleepSet() ? [statRow("Sleep", hm(test.sleep))] : [];
    if (test.cycleDay > 0) { body.push(statRow("Cycle", cap(Learner.cyclePhase(test.cycleDay)) + " phase, day " + test.cycleDay)); }
    var sky = [statRow("Moon", c.moon.name)];
    if (c.moon.sign) { sky.push(statRow("Moon sign", c.moon.sign), statRow("Season", sunSign(c.day))); }
    sky.push(statRow("Sunrise and sunset", Model.clock(Model.mins(c.sunrise)) + " and " + Model.clock(Model.mins(c.sunset))));
    var goals = [goalRow("Today", "13\u00b0 closer", 28), goalRow("This week", "5 steps closer", 40), goalRow("This year", "45\u00b0 off trajectory", 55)];
    var sections = {
      now: ["Right now", nowRows.concat(calendar)],
      body: ["Body", body],
      sky: ["Sky", sky],
      goals: ["Goals", goals, "Placeholder numbers. There is no progress model behind them yet."]
    };
    var order = ["now", "body", "sky", "goals"];
    if (ui.statsFocus && sections[ui.statsFocus]) { order = [ui.statsFocus].concat(order.filter(function (k) { return k !== ui.statsFocus; })); }
    var html = order.map(function (k) {
      var sec = sections[k];
      return '<section class="stat"><h2>' + sec[0] + "</h2>" + (sec[1].length ? sec[1].join("") : '<p class="note">Nothing right now.</p>') + (sec[2] ? '<p class="note">' + sec[2] + "</p>" : "") + "</section>";
    }).join("");
    return '<header class="top"><div class="row">' + hamburger() + "<h1>Stats</h1></div>" +
      '<p class="sub"></p></header><div class="screen">' + html + "</div>";
  }

  // Why a card is on offer. Only what the app really knows: the goal on the option, what it does for energy and
  // mood, and any nudge from the lenses that are on now or from past picks. The planner does not keep which lens
  // caused a nudge, so the lenses are listed together.
  var GOAL_NAMES = {
    g_body: "Looking after your body", g_calm: "Staying calm", g_followthrough: "Following through", g_creative: "Making things",
    g_admin: "Keeping life in order", g_nutrition: "Eating well", g_rest: "Resting", g_joy: "Joy", g_event: "Getting to what is on today",
    g_ready: "Being ready", g_writing: "Writing"
  };
  var SIGNAL_LINES = { energy: ["Takes some energy.", "Gentle on your energy."], overwhelm: ["Can add to overwhelm.", "Eases overwhelm."], mood: ["Can lift your mood.", "Can weigh on your mood."], social: ["Brings other people in.", "Time on your own."] };
  var HORIZONS = { short: "Pays off today", medium: "Pays off over the next few weeks", long: "Pays off over months" };
  function whyHtml(x, id) {
    var card = cardsFor(x).filter(function (c) { return c.id === id; })[0];
    if (!card) { return "<h2>Why this</h2><p class=\"ask\">That card has moved on.</p>"; }
    var t = card.tags || {}, rows = [];
    // A model-written card carries its own reason and the lens that shaped it.
    if (modelOn() && M.bundle) {
      rows.push(["Why", card.why || "No reason given"]);
      if (card.lens_note) { rows.push(["Lens", card.lens_note]); }
      if (card.duration_min) { rows.push(["Takes", "about " + card.duration_min + " min"]); }
      rows.push(["From", t.novel ? "A new idea" : "Your option bank"]);
      return "<h2>“" + esc(card.text) + "”</h2>" + rows.map(function (r) {
        return '<div class="why-row"><b>' + esc(r[0]) + "</b><span>" + esc(r[1]) + "</span></div>";
      }).join("");
    }
    // Most options inherit their goal from the category they sit under.
    var gid = t.goal, opt = Planner.OPTIONS.filter(function (o) { return o.id === card.option; })[0], hops = 0, via = null;
    while (!gid && opt && opt.under && hops++ < 6) {
      var up = Planner.OPTIONS.filter(function (o) { return o.id === opt.under || o.opens === opt.under; })[0];
      if (!up) { break; }
      gid = up.goal; via = up; opt = up;
    }
    var goal = gid ? (GOAL_NAMES[gid] || gid.replace(/^g_/, "")) : null;
    rows.push(["Toward", goal ? goal + (via ? " (through \u201c" + via.label + "\u201d)" : "") : "No goal set on this one yet"]);
    if (HORIZONS[t.horizon]) { rows.push(["When", HORIZONS[t.horizon]]); }
    var sig = [];
    Object.keys(card.signal || {}).forEach(function (k) { var v = card.signal[k]; if (SIGNAL_LINES[k] && v) { sig.push(SIGNAL_LINES[k][v > 0 ? 0 : 1]); } });
    if (sig.length) { rows.push(["Effect", sig.join(" ")]); }
    if (card.duration_min) { rows.push(["Takes", "about " + card.duration_min + " min"]); }
    var taste = learnedFor(x.c).taste || {}, slice = x.slice;
    var lensShift = ((taste.lens || {})[slice] || {})[card.option] || 0;
    var chips = Object.keys(x.states || {}).map(function (k) { return lensText(k, x.c); });
    if (Math.abs(lensShift) >= 0.1 && chips.length) {
      rows.push(["Lenses", (lensShift < 0 ? "Moved up" : "Moved down") + " for " + chips.join(" \u00b7 ") + ", from what you have chosen in states like these."]);
    } else if (chips.length) {
      rows.push(["Lenses", "Not enough history yet for " + chips.join(" \u00b7 ") + " to change where this sits."]);
    } else { rows.push(["Lenses", "None switched on"]); }
    var past = (taste.slices && taste.slices[slice] && taste.slices[slice][card.option]) != null ? taste.slices[slice][card.option] : (taste.any || {})[card.option];
    if (past && Math.abs(past) >= 0.1) { rows.push(["Your picks", past < 0 ? "You have chosen this at this time of day, so it sits higher." : "You have turned this down or passed it over at this time of day, so it sits lower."]); }
    return "<h2>\u201c" + esc(card.text) + "\u201d</h2>" + rows.map(function (r) {
      return '<div class="why-row"><b>' + esc(r[0]) + "</b><span>" + esc(r[1]) + "</span></div>";
    }).join("");
  }

  var ABOUT_MAX = 150000; // the most the model is given; the server uses the same limit
  function sheetHtml(x) {
    if (!ui.sheet) { return ""; }
    var body;
    if (ui.sheet === "note") {
      body = "<h2>Tell it something</h2>" +
        (ui.noteSent
          ? '<p style="margin:0">Got it.</p>' + (Sync.enabled() ? "" : '<p class="note-line" style="color:var(--hatch)">Test build: saved on this device only. No planner is connected yet.</p>')
          : '<textarea id="note" maxlength="1000" placeholder="What is off, or what you are about to do instead">' + esc(ui.draft) + '</textarea>' +
            '<div class="actions"><button class="pill" data-act="sendnote">Send</button><span class="count" id="count">' + ui.draft.length + " / 1000</span></div>");
    } else if (ui.sheet === "about") {
      var ab = ui.about || {}, info = ab.info;
      body = "<h2>About me</h2>" +
        '<p class="ask">Paste the conversation where you told an AI about your life and routines, or choose a text file. It is kept in your account and read with every screen. Saving adds to what is already stored. Longer text costs more per screen.</p>' +
        '<p class="detail">' + (info ? (info.stored ? "Stored: " + info.chars.toLocaleString() + " characters, saved " + new Date(info.updated).toLocaleDateString() + "." : "Nothing stored yet.") : "Checking what is stored.") + "</p>" +
        '<textarea id="aboutdoc" placeholder="Paste here">' + esc(ui.draft) + "</textarea>" +
        '<div class="actions"><button class="pill" data-act="aboutsave"' + (ab.busy ? " disabled" : "") + '>' + (ab.busy ? "Saving" : (info && info.stored ? "Add" : "Save")) + '</button><button type="button" class="quiet" data-act="aboutfile">Choose a file</button>' + (info && info.stored ? '<button type="button" class="quiet" data-act="aboutreplace"' + (ab.busy ? " disabled" : "") + '>Replace everything</button>' : "") + '<span class="count" id="aboutcount">' + ui.draft.length.toLocaleString() + " / " + ABOUT_MAX.toLocaleString() + "</span></div>" +
        (ab.msg ? '<p class="note-line">' + esc(ab.msg) + "</p>" : "");
    } else if (ui.sheet === "now") {
      body = "<h2>What are you doing right now?</h2>" +
        '<textarea id="note" maxlength="1000" placeholder="For example: messaging someone">' + esc(ui.draft) + '</textarea>' +
        '<div class="actions"><button class="pill" data-act="nowsend">Log it</button><span class="count" id="count">' + ui.draft.length + " / 1000</span></div>";
    } else if (ui.sheet === "why" && ui.why) {
      body = whyHtml(x, ui.why);
    } else if (ui.sheet === "palette") {
      body = "<h2>Colors</h2>" + PALETTES.map(function (q) {
        return '<button type="button" class="row-btn" data-act="palette" data-id="' + q.id + '" aria-pressed="' + (q.id === palette ? "true" : "false") + '">' +
          '<span class="swatch-row"><span class="swatch" aria-hidden="true">' + q.c.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join("") + "</span>" +
          "<span>" + esc(q.name) + "<small>" + esc(q.note) + "</small></span></span></button>";
      }).join("");
    } else {
      body = "<h2>Today is off-plan</h2>" + DAY_MODES.map(function (d) {
        return '<button class="row-btn" data-act="daymode" data-mode="' + d[0] + '">' + d[1] + "</button>";
      }).join("");
    }
    var full = ui.sheet === "why" ? " full" : "";
    return '<div class="scrim" data-act="closesheet"></div><div class="sheet' + full + '">' + body + '<button class="quiet" data-act="closesheet">Close</button></div>';
  }

  // A web page cannot hide the browser's address bar by itself. Added to the home screen it opens without
  // one (see manifest.webmanifest). Where the browser allows it, this goes full screen instead.
  // The service worker does nothing but make the app installable.
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () { /* optional */ }); });
  }

  // Chrome on Android and desktop tells the page when it can be installed. The menu then offers it.
  var installEvent = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    installEvent = e;
    window.__installReady = true;
    if (ui.menu) { render(); }
  });
  window.addEventListener("appinstalled", function () { installEvent = null; });

  function fullscreenOk() { return !!(document.documentElement.requestFullscreen && document.fullscreenEnabled !== false); }
  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) { document.exitFullscreen(); }
      else { document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(function () { /* not allowed */ }); }
    } catch (e) { /* not allowed */ }
  }

  function menuHtml() {
    if (!ui.menu) { return ""; }
    var item = function (id, label) {
      return '<button type="button" class="item" data-act="screen" data-screen="' + id + '"' + (ui.screen === id ? ' aria-current="true"' : "") + ">" + label + "</button>";
    };
    return '<button type="button" class="scrim" data-act="navmenu" aria-label="Close menu"></button>' +
      '<nav class="menu" aria-label="Menu"><button type="button" class="hamburger" data-act="navmenu" aria-label="Close menu"><span></span><span></span><span></span></button>' +
      '<p class="horizon">Unconscious</p>' + item("today", "Today") + item("stats", "Stats") + item("integrations", "Integrations") + item("help", "Help") + item("install", "Install help") +
      '<button type="button" class="item" data-act="palettesheet">Colors</button>' +
      '<button type="button" class="item" data-act="notesheet">Tell it something</button>' +
      (Sync.enabled() ? '<button type="button" class="item" data-act="aboutsheet">About me</button>' : "") +
      '<button type="button" class="item" data-act="daysheet">Off-plan today</button>' +
      (Sync.enabled() ? '<button type="button" class="item" data-act="modeltoggle">Model-written screens: ' + (modelOn() ? "on" : "off") + "</button>" : "") +
      '<button type="button" class="item" data-act="exportlog">Export my log</button>' +
      '<button type="button" class="item" data-act="bankpick">Load my option bank</button>' +
      (load("cc.mybank", null) && !Sync.enabled() ? '<button type="button" class="item" data-act="removebank">Remove my option bank</button>' : "") +
      (installEvent ? '<button type="button" class="item" data-act="install">Install app</button>' : "") +
      (fullscreenOk() ? '<button type="button" class="item" data-act="fullscreen">' + (document.fullscreenElement ? "Exit full screen" : "Full screen") + "</button>" : "") +
      '<button type="button" class="foot" data-act="clearall">Clear data on this device</button></nav>';
  }

  // Downloads everything the app has recorded on this device: every set of cards shown (with the lenses
  // that were true, views and actions) and the picks the learner uses. The made-up history is left out.
  function exportLog() {
    flushLog();
    var data = { exported: new Date().toISOString(), bank: bankName || "built-in", impressions: log.all(), offers: offers, notes: notes.length };
    var blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "unconscious-log-" + todayIso() + ".json";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  function todayIso() { var d = new Date(); return d.getFullYear() + "-" + (d.getMonth() < 9 ? "0" : "") + (d.getMonth() + 1) + "-" + (d.getDate() < 10 ? "0" : "") + d.getDate(); }

  function allDayLabel(e) { return e.of > 1 ? e.title + " (day " + e.day + " of " + e.of + ")" : e.title; }
  var MODE_TEXT = { plan: "Plans around its events", show: "Shown only", off: "Off" };
  var MODE_NEXT = { plan: "show", show: "off", off: "plan" };
  function calendarListHtml() {
    if (!live.cals.length) { return ""; }
    return '<div class="integ-extra cal-list"><p class="detail">Calendars. Tap one to change how it is used.</p>' + live.cals.map(function (c) {
      return '<button type="button" class="integ small" data-act="calmode" data-cal="' + esc(c.id) + '"><span class="name">' + esc(c.name) + '</span><span class="detail">' + MODE_TEXT[c.mode] + "</span></button>";
    }).join("") + "</div>";
  }

  // What the calendar gave back today, so it is clear it is being read.
  function calSummary() {
    if (live.calState && live.calState !== "ok") { return live.calState; }
    if (live.calState !== "ok") { return "Reading today."; }
    var t = live.calendar.length, o = live.other.length, a = live.allDay.length;
    var tail = live.calFailed.length ? " Could not read: " + live.calFailed.join(", ") + "." : "";
    if (!t && !a && !o) { return "Nothing on today." + tail; }
    var parts = [];
    if (t) { parts.push(t + " planned: " + live.calendar.map(function (e) { return e.title; }).join(", ")); }
    if (o) { parts.push(o + " shown only: " + live.other.map(function (e) { return e.title; }).join(", ")); }
    if (a) { parts.push(a + " all-day: " + live.allDay.map(allDayLabel).join(", ")); }
    return "Today: " + parts.join("; ") + "." + tail;
  }

  function integrationRow(id, name) {
    var on, detail, act, attrs = "", extra = "";
    if (id === "gcal") {
      on = Ctx.calendar.connected();
      detail = on ? "Connected. " + calSummary() : (/alendar|sign-in/.test(ui.calMsg) ? ui.calMsg : "Not connected.");
      act = on ? "caldisconnect" : "calconnect";
      if (on) { extra = calendarListHtml(); }
    } else if (id === "weather") {
      on = !!live.place;
      detail = live.place ? "Using " + live.place.label + "." : "Tap to use your location.";
      act = "locate";
    } else if (id === "energy") {
      return '<div class="integ"><label class="name" for="energy">Energy today</label><span class="detail">Low energy takes out demanding options and puts gentle ones first.</span>' +
        '<select id="energy" class="dateinput" data-test="energy"><option value="normal"' + (test.energy === "normal" ? " selected" : "") + '>Normal</option><option value="low"' + (test.energy === "low" ? " selected" : "") + ">Low</option></select></div>";
    } else if (id === "birthday") {
      return '<div class="integ"><label class="name" for="birth">Birthday</label><span class="detail">Used on this device for the astrology rows. Optional.</span>' +
        '<input id="birth" class="dateinput" type="date" data-profile="birth" max="' + todayIso() + '" value="' + esc(profile.birth) + '"></div>';
    } else if (LENS_IDS[id]) {
      var needsBirth = id === "sign" && !hasSign();
      on = lenses[id].enabled && !needsBirth;
      detail = needsBirth ? "Add your birthday first." : (on ? "On" : "Off") + " \u00b7 " + LENS_NOTE[id];
      act = needsBirth ? "" : "lens";
      attrs = ' data-lens="' + id + '"' + (needsBirth ? " disabled" : "");
      var control = "";
      if (id === "sleep") {
        control = '<label class="small-label">Last night <select class="dateinput" data-test="sleep"><option value=""' + (sleepSet() ? "" : " selected") + ' disabled>Not set today</option>' +
          [5, 7, 9].map(function (h) { return '<option value="' + h + '"' + (sleepSet() && test.sleep === h ? " selected" : "") + ">About " + h + " hours</option>"; }).join("") + "</select></label> ";
      } else if (id === "cycle") {
        control = '<label class="small-label">Cycle day <select class="dateinput" data-test="cycleDay"><option value="0"' + (test.cycleDay ? "" : " selected") + ">Off</option>" +
          Array.apply(null, Array(28)).map(function (_, i) { return '<option value="' + (i + 1) + '"' + (test.cycleDay === i + 1 ? " selected" : "") + ">Day " + (i + 1) + "</option>"; }).join("") + "</select></label> ";
      }
      if (control) { extra = '<div class="integ-extra">' + control + "</div>"; }
    } else {
      return "";
    }
    var pressed = LENS_IDS[id] ? ' aria-pressed="' + (on ? "true" : "false") + '"' : "";
    return '<button type="button" class="integ" data-act="' + act + '"' + attrs + pressed + '><span class="name">' + esc(name) + '</span><span class="detail">' + esc(detail) + "</span></button>" + extra;
  }

  // Why a phone may not offer to install the app. Checks what Chrome needs and says what is missing.
  function runDiag() {
    ui.diag = null;
    var ua = navigator.userAgent;
    var chrome = /Chrome\/(\d+)/.exec(ua);
    var other = /EdgA|SamsungBrowser|OPR\/|Firefox|DuckDuckGo/.test(ua);
    var inApp = /; wv\)|FBAN|FBAV|Instagram|Snapchat|Line\/|GSA\/|Twitter|TikTok/i.test(ua);
    var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
    var rows = [
      ["Opened in Chrome" + (chrome ? " (version " + chrome[1] + ")" : ""), !!chrome && !other, "This is not Chrome. Open the address in Chrome."],
      ["Not inside another app", !inApp, "This looks like a browser built into another app. Open the address in Chrome itself."],
      ["Secure address (https)", window.isSecureContext === true, "Use the https address."]
    ];
    var sw = ("serviceWorker" in navigator)
      ? navigator.serviceWorker.getRegistration().then(function (r) { return !!r; }).catch(function () { return false; })
      : Promise.resolve(false);
    var manifest = fetch("manifest.webmanifest").then(function (r) { return r.json(); }).then(function (m) {
      var sizes = (m.icons || []).map(function (i) { return i.sizes; }).join(" ");
      return !!(m.name && m.start_url && /standalone|fullscreen/.test(m.display) && sizes.indexOf("192x192") !== -1 && sizes.indexOf("512x512") !== -1);
    }).catch(function () { return false; });
    Promise.all([sw, manifest]).then(function (r) {
      rows.push(["Helper registered (service worker)", r[0], "Not registered yet. Reload the page once or twice, then check again."]);
      rows.push(["Install details readable (manifest)", r[1], "The manifest could not be read."]);
      rows.push(["Chrome says it can be installed", !!installEvent, "Chrome decides when to offer it. After the rows above are all Yes, reload once more, then open Chrome's menu (three dots)."]);
      rows.push(["Already running as an installed app", standalone, ""]);
      ui.diag = { rows: rows };
      if (ui.screen === "install") { render(); }
    });
  }

  function installHtml() {
    var d = ui.diag;
    var rows = !d ? '<div class="integ"><span class="name">Checking</span></div>' : d.rows.map(function (r) {
      return '<div class="integ"><span class="name">' + esc(r[0]) + ": " + (r[1] ? "Yes" : "No") + "</span>" + (!r[1] && r[2] ? '<span class="detail">' + esc(r[2]) + "</span>" : "") + "</div>";
    }).join("");
    return '<header class="top"><div class="row">' + hamburger() + "<h1>Install help</h1></div>" +
      '<p class="sub">In Chrome, open the menu (three dots), then Install app or Add to Home screen.</p></header>' +
      '<div class="screen"><section class="integ-group">' + rows + '<button type="button" class="pill only-pill" data-act="rediag">Check again</button></section></div>';
  }

  // The Help screen. Its text and the list of what it must cover live in js/help.js; tools/check-help.js keeps the
  // two in step with this file.
  function helpHtml() {
    var groups = Help.sections.map(function (g) {
      return '<section class="integ-group"><h2>' + esc(g.title) + "</h2>" + (g.intro ? '<p class="help-intro">' + esc(g.intro) + "</p>" : "") +
        g.items.map(function (it) { return '<div class="integ"><span class="name">' + esc(it.title) + '</span><span class="detail">' + esc(it.text) + "</span></div>"; }).join("") + "</section>";
    }).join("");
    return '<header class="top"><div class="row">' + hamburger() + "<h1>Help</h1></div>" +
      '<p class="sub">What you can do with the cards, the strip at the bottom, the lenses and the menu.</p></header>' +
      '<div class="screen">' + groups + "</div>";
  }

  function integrationsHtml() {
    var groups = INTEGRATIONS.map(function (g) {
      return '<section class="integ-group"><h2>' + esc(g[0]) + "</h2>" + g[1].map(function (r) { return integrationRow(r[0], r[1]); }).join("") + "</section>";
    }).join("");
    return '<header class="top"><div class="row">' + hamburger() + "<h1>Integrations</h1></div>" +
      '<p class="sub">What the app can use right now. Anything switched on sits in the mix when a choice is made.' + (ui.calMsg ? " " + esc(ui.calMsg) : "") + "</p></header>" +
      '<div class="screen">' + groups + "</div>";
  }

    function testHtml() {
    if (!test.on) { return ""; }
    var stops = STOPS.map(function (s) { return '<button class="' + (test.minutes === s[1] ? "on" : "") + '" data-act="time" data-m="' + s[1] + '">' + s[0] + "</button>"; }).join("");
    stops += '<button class="' + (test.minutes === null ? "on" : "") + '" data-act="time" data-m="now">Now</button>';
    var bar = '<div class="testbar"><div class="tag">TEST ONLY</div><div class="clockread">' + Model.clock(nowMin()).replace(" am", "a").replace(" pm", "p") + '</div><div class="stops">' + stops + '</div><button class="' + (ui.drawer ? "on" : "") + '" data-act="drawer">More</button></div>';
    var drawer = "";
    if (ui.drawer) {
      var real = DOWS[new Date().getDay()];
      var dowOpts = '<option value="">Today (' + real + ")</option>" + DOWS.map(function (d, i) { return '<option value="' + i + '"' + (test.dow === i ? " selected" : "") + ">" + d + "</option>"; }).join("");
      drawer = '<div class="drawer"><h3>TEST TOOLS</h3>' +
        '<div class="ctl"><span>Day of week</span><select data-test="dow">' + dowOpts + "</select></div>" +
        '<div class="ctl"><span>Context</span><select data-test="live"><option value="0"' + (!test.live ? " selected" : "") + '>Sample day (Seattle, invented)</option><option value="1"' + (test.live ? " selected" : "") + ">Live weather and calendar</option></select></div>" +
        '<div class="ctl"><span>Energy</span><select data-test="energy"><option value="normal"' + (test.energy === "normal" ? " selected" : "") + '>Normal</option><option value="low"' + (test.energy === "low" ? " selected" : "") + ">Low</option></select></div>" +
        '<div class="ctl"><span>Sleep last night: <b id="sleepv">' + hm(test.sleep) + '</b></span><input type="range" min="5" max="9" step="2" value="' + test.sleep + '" data-test="sleep" data-out="sleepv"><div class="ticks"><span>5h</span><span>7h</span><span>9h</span></div></div>' +
        '<div class="ctl"><span>Cycle day: <b id="cyclev">' + (test.cycleDay || "off") + '</b></span><input type="range" min="0" max="28" step="1" value="' + test.cycleDay + '" data-test="cycleDay" data-out="cyclev"></div>' +
        '<div class="btns"><label class="chk"><input type="checkbox" data-test="pause"' + (test.pause ? " checked" : "") + '> Pause 3 seconds after a pick</label><label class="chk"><input type="checkbox" data-test="auto"' + (test.auto ? " checked" : "") + '> Move time on 30 minutes after every pick</label><button data-act="resetday">Replay the day (back to 8:10a, picks cleared)</button><button data-act="clearhistory">Clear picks</button><button data-act="hidetest">Hide test tools</button></div>' +
        "<p>Add #test to the address to bring these back.</p></div>";
    }
    return bar + drawer;
  }

  function render() {
    var html;
    if (ui.screen === "integrations") {
      html = integrationsHtml();
    } else if (ui.screen === "install") {
      html = installHtml();
    } else if (ui.screen === "help") {
      html = helpHtml();
    } else if (ui.screen === "stats") {
      var sx = compute();
      sx.shown = [];
      current = sx;
      html = statsHtml(sx) + testHtml();
    } else {
      var x = compute();
      var cards = shownCards(x);
      html = topHtml(x) + '<section class="mid">' + midHtml(x, cards) + "</section>" + bottomHtml(x) + sheetHtml(x) + testHtml();
      x.shown = cards;
      current = x;
    }
        app.innerHTML = html + menuHtml();
    ui.enterOnce = false;
    ui.titleNew = false;
    syncLog();
    if (bundle && sess && precomputed !== sess && ui.screen === "today") { precomputed = sess; setTimeout(precompute, 30); }
  }
  var current = null;

  // ---- actions ----
  function saveAll() { save("cc.mbundle", M.bundle ? { day: todayIso(), b: M.bundle } : null); save("cc.state", S); save("cc.offers", offers); save("cc.lenses", lenses); save("cc.profile", profile); save("cc.notes", notes); save("cc.test", test); flushLog(); save("cc.you", { sleep: test.sleep, cycleDay: test.cycleDay, energy: test.energy, sleepDay: test.sleepDay }); }

  // A clean run for testing: back to the first stop of the morning, nothing picked, no day mode, no sheet open.
  // Picks made today during testing are dropped so they do not feed the learner; made-up history and
  // picks from earlier days stay.
  function replayDay() {
    var start = new Date();
    start.setHours(0, 0, 0, 0);
    offers = offers.filter(function (o) { return o.t < start.getTime(); });
    log.dropSince(start.getTime());
    S = { day: todayKey() };
    test.minutes = 490;
    ui.sheet = null; ui.noteSent = false; ui.draft = "";
    clearTimeout(holdTimer); ui.hold = false;
  }

  // Everything computable for this moment, kept with each pick. All-day events are counted, not named.
  function ctxSnap(x) {
    var o = Astro.snapshot(profile.birth, x.c);
    if (test.live) { o.allDay = live.allDay.length; o.multiDay = live.allDay.some(function (e) { return e.of > 1; }); }
    return o;
  }

  function pick(id, how, dx) {
    ui.trail = []; ui.fwd = []; ui.addUsed = false;
    var x = compute();
    var cards = shownCards(x);
    var card = cardsFor(x).filter(function (c) { return c.id === id; })[0];
    if (!card || !x.view.node) { return; }
    var before = previousThing(x);
    log.act(how === "swipe" ? "swipe_right" : "tap", { card: card.id, option: card.option, dx: dx || 0 }, Date.now());
    offers.push({
      t: Date.now(), slice: x.slice, lens: Object.assign({}, x.states), ctx: ctxSnap(x),
      shown: cards.map(function (c) { return { o: c.option, a: isActive(c) }; }),
      picked: card.option, pickedActive: isActive(card), prev: before.prev, since: before.since, source: test.minutes !== null ? "test" : "live"
    });
    if (offers.length > 3000) { offers = offers.slice(offers.length - 3000); }
    var child = Model.childFor(x.view.node, card);
    // Opening a category is only navigation: it is not an activity and it does not move the day on.
    if (!card.opens) {
      S.activity = { option: card.option, label: card.label || card.text, steps: card.steps || null, at: x.m, until: Model.untilFor(x.c.calendar, x.m, card.duration_min || 0) };
      if (test.auto) { S.advance = 30; }
    }
    if (modelOn()) {
      if (!card.opens) {
        var plabel = card.label || card.text;
        recordModel({ picked: { label: plabel, option: modelOption(card) } }, x.m);
        noteRecent("picked", plabel);
        setModelPath(null, x.m);
      } else { setModelPath(card.label || card.text, x.m); }
      // A first-screen pick has its next screen already. Anything else asks the server again.
      if (!child) { M.bundle = null; S.cursor = null; }
      else { S.cursor = { node: child, setAt: x.m }; }
    } else { S.cursor = { node: child || x.view.id, setAt: x.m }; }

    saveAll();
    var box = document.querySelector(".mid .stack");
    ui.boxHeight = box ? box.offsetHeight : 0;
    how = how || "tap";
    ui.exiting = { cards: cards.filter(function (c) { return !(c.tags && c.tags.kind === "quiet"); }), pickedId: card.id, how: how, dx: dx || 0 };
    ui.titleNew = !card.opens;
    clearTimeout(holdTimer);
    clearTimeout(exitTimer);
    ui.hold = !!test.pause && !card.opens;
    exitTimer = setTimeout(function () { ui.exiting = null; if (!ui.hold) { applyAdvance(); ui.enterOnce = true; } render(); }, card.opens ? 350 : how === "swipe" ? 450 : 900);
    if (ui.hold) { holdTimer = setTimeout(function () { ui.hold = false; applyAdvance(); ui.enterOnce = true; render(); }, 3000); }
    render();
  }

  // Every second pick moves the day on by the time the two things took. It lands when the next set appears,
  // so the title keeps showing what was just picked until then.
  function applyAdvance() {
    if (!S.advance) { return; }
    S.skew = (S.skew || 0) + S.advance;
    delete S.advance;
    saveAll();
  }

  // "More options" and "Back" only move the cursor to another node the planner already made.
  function goTo(which) {
    ui.trail = []; ui.fwd = []; ui.addUsed = false;
    if (ui.hold || ui.exiting || ui.sheet) { return; }
    var x = compute();
    var to = x.view.node && x.view.node.children[which];
    if (!to) { return; }
    log.act(which === "back" ? "back" : "nav", { to: which }, Date.now());
    S.cursor = { node: to, setAt: x.m };
    saveAll();
    ui.enterOnce = true;
    render();
  }

  // Long press on a card: the full-screen info about it.
  function startWhy(id) {
    var x = compute();
    var card = cardsFor(x).filter(function (c) { return c.id === id; })[0];
    if (!card || (card.tags && card.tags.kind === "quiet")) { return false; }
    var t = Date.now();
    log.act("long_press", { card: card.id, option: card.option }, t);
    ui.why = id; ui.sheet = "why";
    log.act("why_open", { card: id }, t);
    render();
    return true;
  }

  // Each place on screen is a slot holding a carousel of cards: the one that was there, then whatever the reserve
  // supplied each time it was replaced. Swipe right on a card (dir +1) moves its slot forward, left (-1) back.
  // Swipe up and hold moves every slot forward, down and hold moves every slot back. Going back never needs the
  // reserve. Going forward past the end takes the next unused reserve card; when the reserve is empty, a new set
  // is asked for, leaving these out. Moving through the carousel is not a verdict on a card: it only records what
  // was on screen and when (the replace event). Only running out of reserve counts the passed-over cards as declined.
  function slotFor(sw, id) {
    var k, s;
    for (k in sw.slots) { if (sw.slots[k].chain.indexOf(id) >= 0) { return sw.slots[k]; } }
    s = sw.slots[id] = { chain: [id], pos: 0 };
    return s;
  }
  function addMoreHtml(x) {
    if (!x.view.node || !x.view.node.show) { return ""; }
    // Once a card has been added the button is gone, through any swiping up or down, until something is picked.
    if (ui.addUsed) { return ""; }
    if (ui.extraBusy) { return '<button type="button" class="addmore" disabled>Finding another option\u2026</button>'; }
    return '<button type="button" class="addmore" data-act="addone">' + (ui.extraMsg ? esc(ui.extraMsg) : "Another option") + "</button>";
  }

  // The cards of another screen in the up and down carousel (the ones a swipe put aside, or the one a swipe would
  // bring), so "Another option" can take the first one not already on screen: the next one down.
  function viewOf(bun, cursor, m, ensure) {
    var cur = cursor && cursor.node ? cursor : { node: bun.root, setAt: 0 };
    return Model.advance(bun, cur, m, ensure);
  }
  function borrowable(cards, onScreen) {
    return cards.filter(function (c) { return c && !(c.tags && c.tags.kind === "quiet") && onScreen.indexOf(c.text) < 0; })[0] || null;
  }
  // Copies a card from another bundle into this screen, with the screens below it so picking it still goes somewhere.
  function graftCard(src, parent, cid, target, pre) {
    var nid = pre + cid;
    bundle.cards[nid] = Object.assign({}, src.cards[cid], { id: nid });
    target.cards.push(nid);
    var cn = parent.children && parent.children["picked:" + cid], child = cn && src.nodes[cn];
    if (!child) { return; }
    var copy = Object.assign({}, child, { id: pre + cn, cards: [], children: { expired: null } });
    bundle.nodes[copy.id] = copy;
    target.children["picked:" + nid] = copy.id;
    child.cards.forEach(function (gc) { graftCard(src, child, gc, copy, pre); });
  }
  function borrowFrom(x) {
    var node = x.view.node, onScreen = x.view.cards.map(function (c) { return c.text; }), hit = null;
    var snaps = ui.fwd.slice().reverse().concat(ui.trail.slice().reverse());
    snaps.forEach(function (sn) {
      if (hit || (modelOn() && !sn.bundle)) { return; }
      var bun = modelOn() ? sn.bundle : bundle, v = viewOf(bun, sn.cursor, x.m, modelOn() ? null : sess.ensure);
      if (!v.node) { return; }
      var c = borrowable(v.cards.slice(0, v.node.show || v.cards.length), onScreen);
      if (c) { hit = { card: c, bun: bun, parent: v.node }; }
    });
    if (!hit && !modelOn() && sess) {
      // The screen a swipe up would bring: planned now, not shown.
      var key = x.view.id;
      shownCards(x).forEach(function (c) { key = sess.reject(key, c.option); });
      var v2 = viewOf(bundle, { node: key, setAt: x.m }, x.m, sess.ensure);
      if (v2.node) {
        var c2 = borrowable(v2.cards.slice(0, v2.node.show || v2.cards.length), onScreen);
        if (c2) { hit = { card: c2, bun: bundle, parent: v2.node }; }
      }
    }
    if (!hit) { return false; }
    if (hit.bun === bundle) { if (node.cards.indexOf(hit.card.id) < 0) { node.cards.push(hit.card.id); } }
    else { graftCard(hit.bun, hit.parent, hit.card.id, node, "x" + Date.now().toString(36) + "_"); }
    return true;
  }
  // No spare and nothing in the other screens yet: on a model-written screen, ask for the next screen and take its
  // first new card, keeping this screen as it is.
  function borrowFromServer(x) {
    ui.extraBusy = true; render();
    var vid = x.view.id;
    Sync.nextScreen(modelBody(modelNow(x.m))).then(function (b) {
      ui.extraBusy = false;
      var cur = compute();
      if (cur.view.id !== vid) { render(); return; }
      var rn = b.nodes[b.root], onScreen = cur.view.cards.map(function (c) { return c.text; });
      var c = borrowable(rn.cards.map(function (id) { return b.cards[id]; }), onScreen);
      if (!c) { noMore(); return; }
      graftCard(b, rn, c.id, cur.view.node, "x" + Date.now().toString(36) + "_");
      addOne();
    }, function () { ui.extraBusy = false; noMore("Could not get one"); });
  }
  function noMore(msg) {
    ui.extraMsg = msg || "No more options"; render();
    setTimeout(function () { ui.extraMsg = ""; render(); }, 2500);
  }

  // Tap "Another option": one more card from the reserve joins the ones on screen. Replace-all and its undo treat it
  // like any other card.
  function addOne() {
    if (ui.sheet || ui.hold || ui.exiting || ui.screen !== "today" || ui.menu || S.dayMode) { return; }
    if (ui.extraBusy) { return; }
    var x = compute(), extra = reserveLeft(x)[0];
    if (!extra && x.view.node && x.view.node.show) {
      if (borrowFrom(x)) { x = compute(); extra = reserveLeft(x)[0]; }
      else if (modelOn()) { borrowFromServer(x); return; }
    }
    if (!extra) { noMore(); return; }
    var sw = swapOf(x) || newSwap(x);
    ui.addUsed = true;
    sw.used[extra.id] = true; sw.added.push(extra.id);
    sw.fresh = {}; sw.fresh[extra.id] = true;
    log.replace(Date.now(), "add", [], [extra.id], "forward");
    ui.fresh = sw.fresh; saveAll(); render(); ui.fresh = null;
  }
  // A whole screen put aside by a replace-all that needed a new set, so swiping down can bring it back.
  function snapScreen(x) { return { cursor: S.cursor ? Object.assign({}, S.cursor) : null, bundle: M.bundle, swap: ui.swap, setAt: x.m, ids: x.view.node ? x.view.node.cards.slice() : null }; }
  function restoreScreen(e) {
    M.seq += 1; M.loading = false; M.error = "";
    M.bundle = e.bundle; S.cursor = e.cursor; ui.swap = e.swap;
    // The built-in planner plans again after a screen is turned down, so the same screen can come back with other
    // cards. Put back the ones that were there.
    if (!modelOn() && e.ids) {
      var x2 = compute(), n2 = x2.view.node;
      if (n2 && n2.cards.join() !== e.ids.join() && e.ids.every(function (id) { return bundle.cards[id]; })) { n2.cards = e.ids.slice(); }
    }
  }
  function stepCards(dir, onlyId) {
    if (ui.sheet || ui.hold || ui.exiting || ui.screen !== "today" || ui.menu || S.dayMode) { return false; }
    var x = compute(), node = x.view.node;
    if (!node) { return false; }
    var vis = shownCards(x).filter(function (c) { return !(c.tags && c.tags.kind === "quiet"); });
    var targets = onlyId ? vis.filter(function (c) { return c.id === onlyId; }) : vis;
    if (!targets.length) { return false; }
    var sw = swapOf(x) || newSwap(x);
    var t = Date.now(), out = [], inn = [], scope = onlyId ? "one" : "all";
    var pairs = targets.map(function (c) { return { c: c, slot: slotFor(sw, c.id) }; });
    if (dir < 0) {
      pairs = pairs.filter(function (p) { return p.slot.pos > 0; });
      if (!pairs.length) {
        // Down and hold with nothing to step back to on this screen: return to the screen before the last whole replacement.
        if (onlyId || !ui.trail.length) { return false; }
        ui.fwd.push(snapScreen(x));
        restoreScreen(ui.trail.pop());
        log.act("replace", { scope: "all", out: [], in: [], dir: "back", screen: true }, t);
        saveAll(); ui.enterOnce = true; render();
        return true;
      }
      sw.fresh = {};
      pairs.forEach(function (p) {
        out.push(p.slot.chain[p.slot.pos]); p.slot.pos -= 1; inn.push(p.slot.chain[p.slot.pos]); sw.fresh[inn[inn.length - 1]] = true;
      });
      log.replace(t, scope, out, inn, "back");
      ui.fresh = sw.fresh; saveAll(); render(); ui.fresh = null;
      return true;
    }
    var fresh = pairs.filter(function (p) { return p.slot.pos >= p.slot.chain.length - 1; });
    var extras = cardsFor(x).slice(node.show || 0).filter(function (c) { return !sw.used[c.id]; });
    if (extras.length >= fresh.length) {
      var n = 0;
      sw.fresh = {};
      pairs.forEach(function (p) {
        if (p.slot.pos >= p.slot.chain.length - 1) {
          var e = extras[n++];
          p.slot.chain.push(e.id); sw.used[e.id] = true;
        }
        out.push(p.slot.chain[p.slot.pos]); p.slot.pos += 1; inn.push(p.slot.chain[p.slot.pos]); sw.fresh[inn[inn.length - 1]] = true;
      });
      log.replace(t, scope, out, inn, "forward");
      ui.fresh = sw.fresh; saveAll(); render(); ui.fresh = null;
      return true;
    }
    if (!onlyId && ui.fwd.length) {
      // Up and hold again after going back: the screen that was put aside comes back instead of a new one.
      ui.trail.push(snapScreen(x));
      restoreScreen(ui.fwd.pop());
      log.act("replace", { scope: "all", out: [], in: [], dir: "forward", screen: true }, t);
      saveAll(); ui.enterOnce = true; render();
      return true;
    }
    ui.trail.push(snapScreen(x)); ui.fwd = [];
    log.act("reject_reason", { card: fresh[0].c.id, option: fresh[0].c.option, reason: "replaced" }, t);
    if (modelOn()) {
      recordModel({ declined: fresh.map(function (p) { return { label: p.c.label || p.c.text, option: modelOption(p.c), reason: null }; }) }, x.m);
      fresh.forEach(function (p) { noteRecent("declined", p.c.label || p.c.text); });
      M.bundle = null; S.cursor = null;
    } else {
      var key = x.view.id;
      fresh.forEach(function (p) { key = sess.reject(key, p.c.option); });
      S.cursor = { node: key, setAt: x.m };
    }
    ui.enterOnce = true;
    saveAll();
    render();
    return true;
  }

  // Long press on the background: tell the app what is happening right now. Nothing on screen changes except the
  // title; the time, and what came before and how long ago, are recorded.
  function startNow() {
    if (ui.screen !== "today" || ui.menu || ui.sheet || ui.hold || ui.exiting || ui.drawer || S.dayMode) { return false; }
    log.act("long_press_bg", {}, Date.now());
    ui.now = true; ui.sheet = "now"; ui.draft = "";
    render();
    return true;
  }
  function doNow(text) {
    var x = compute(), cards = shownCards(x), id = addedIdFor(text), before = previousThing(x), t = Date.now();
    log.act("now", { option: id, text: text, prev: before.prev, since: before.since }, t);
    rememberAdded(id, text, t);
    Sync.addedSend({ id: id, text: text, from: null, t: t, via: "now", day: todayKey(), slice: x.slice, dow: new Date().getDay(), minutes: x.m, prev: before.prev, since: before.since });
    offers.push({
      t: t, slice: x.slice, lens: Object.assign({}, x.states), ctx: ctxSnap(x),
      shown: cards.map(function (c) { return { o: c.option, a: isActive(c) }; }),
      picked: null, now: { option: id, text: text }, prev: before.prev, since: before.since, source: test.minutes !== null ? "test" : "live"
    });
    S.activity = { option: id, label: text, steps: null, at: x.m, until: Model.untilFor(x.c.calendar, x.m, 15) };
    ui.sheet = null; ui.now = false; ui.draft = "";
    saveAll();
    render();
  }

  // Swipe right on a card replaces it, swipe left brings the one before back. Swipe up and hold replaces every card,
  // swipe down and hold brings them all back. A long press opens the full-screen info. Tap chooses.
  // Arrow keys do the same on a focused card: right and left for one card, up and down for all.
  var drag = null, swallowClick = false, pressTimer = null, vg = null, lastTap = null;
  function cardEl(e) { return e.target && e.target.closest ? e.target.closest('button.card[data-act="pick"]') : null; }
  function offCard(e) { return e.target && e.target.closest && !e.target.closest(".card, .testbar, .drawer, .chip, .bottom, .top, .sheet, .scrim, .menu, [data-act], textarea, input, select"); }
  function canGesture() { return ui.screen === "today" && !ui.sheet && !ui.menu && !ui.hold && !ui.exiting && !ui.drawer && !S.dayMode; }

  app.addEventListener("pointerdown", function (e) {
    var el = cardEl(e);
    if (!el || ui.hold || ui.exiting || ui.sheet || (e.pointerType === "mouse" && e.button !== 0)) { return; }
    drag = { el: el, id: el.getAttribute("data-id"), x: e.clientX, y: e.clientY, dx: 0, moved: false, pid: e.pointerId };
    clearTimeout(pressTimer);
    var pd = drag;
    pressTimer = setTimeout(function () {
      if (drag !== pd || pd.moved) { return; }
      drag = null;
      if (startWhy(pd.id)) { swallowClick = true; }
    }, 500);
  });
  app.addEventListener("pointermove", function (e) {
    if (!drag || e.pointerId !== drag.pid) { return; }
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved) {
      // The direction is decided once, at 10px: mostly across is a swipe of this card, mostly up or down belongs to
      // the swipe-and-hold that moves every card (below).
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) { return; }
      clearTimeout(pressTimer);
      if (Math.abs(dy) > Math.abs(dx)) { drag = null; return; }
      drag.moved = true;
      drag.el.classList.add("drag");
      try { drag.el.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointers cannot be captured */ }
    }
    drag.dx = dx;
    drag.el.style.transform = "translateX(" + dx + "px)";
    drag.el.classList.toggle("right", dx > 50);
    drag.el.classList.toggle("left", dx < -50);
  });
  function endDrag(e, cancelled) {
    clearTimeout(pressTimer);
    if (swallowClick && !drag) { setTimeout(function () { swallowClick = false; }, 60); }
    if (!drag || e.pointerId !== drag.pid) { return; }
    var d = drag;
    drag = null;
    if (!d.moved) { return; }
    swallowClick = true;
    setTimeout(function () { swallowClick = false; }, 60);
    var done = false;
    if (!cancelled && d.dx > 90) { done = stepCards(1, d.id); }
    else if (!cancelled && d.dx < -90) { done = stepCards(-1, d.id); }
    if (!done) { d.el.classList.remove("drag", "right", "left"); d.el.style.transform = ""; }
  }
  app.addEventListener("pointerup", function (e) { endDrag(e, false); });
  app.addEventListener("pointercancel", function (e) { endDrag(e, true); });

  // Swipe up or down, then hold still: every card moves. Starts anywhere on the Today screen except controls.
  app.addEventListener("pointerdown", function (e) {
    if (vg) { clearTimeout(vg.timer); }
    vg = null;
    if (!canGesture() || e.target.closest(".testbar, .drawer, .chip, .bottom, .top, .sheet, .scrim, .menu") || (e.pointerType === "mouse" && e.button !== 0)) { return; }
    vg = { x: e.clientX, y: e.clientY, ay: e.clientY, ax: e.clientX, pid: e.pointerId, dir: 0, fired: false, timer: null };
  });
  // While the finger is going up or down, every card follows it by up to half a card height, so it is clear that
  // holding will replace them all. They settle back if the finger lets go first.
  function lift(dy) {
    var cards = app.querySelectorAll(".mid > *"), first = app.querySelector(".stack .card");
    if (!cards.length || !first) { return; }
    var max = first.offsetHeight / 2, v = Math.max(-max, Math.min(max, dy * 0.6));
    Array.prototype.forEach.call(cards, function (c) { c.style.transition = "none"; c.style.transform = "translateY(" + v + "px)"; });
  }
  function unlift() {
    var cards = app.querySelectorAll(".mid > *");
    Array.prototype.forEach.call(cards, function (c) {
      c.style.transition = "transform 0.2s ease"; c.style.transform = "";
      setTimeout(function () { c.style.transition = ""; }, 240);
    });
  }
  app.addEventListener("pointermove", function (e) {
    if (!vg || e.pointerId !== vg.pid || vg.fired) { return; }
    var dx = e.clientX - vg.x, dy = e.clientY - vg.y;
    if (!vg.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) { return; }
      vg.axis = Math.abs(dy) > Math.abs(dx) ? "v" : "h";
      if (vg.axis === "h") { vg = null; return; }
    }
    vg.lifted = true; lift(dy);
    if (Math.abs(dy) < 60) { clearTimeout(vg.timer); vg.dir = 0; swallowClick = true; return; }
    var dir = dy < 0 ? 1 : -1;
    if (dir !== vg.dir || Math.abs(e.clientY - vg.ay) > 14 || Math.abs(e.clientX - vg.ax) > 14) {
      vg.dir = dir; vg.ax = e.clientX; vg.ay = e.clientY;
      clearTimeout(vg.timer);
      var mine = vg;
      mine.timer = setTimeout(function () {
        if (vg !== mine || mine.fired) { return; }
        mine.fired = true; clearTimeout(pressTimer); drag = null;
        swallowClick = true; setTimeout(function () { swallowClick = false; }, 400);
        log.act(mine.dir > 0 ? "swipe_up" : "swipe_down", {}, Date.now());
        stepCards(mine.dir);
        unlift();
        try { if (navigator.vibrate) { navigator.vibrate(15); } } catch (err) { /* optional */ }
      }, 350);
    }
    swallowClick = true;
  });
  function vgEnd() { if (vg) { clearTimeout(vg.timer); if (vg.lifted) { unlift(); } } vg = null; setTimeout(function () { swallowClick = false; }, 60); }
  app.addEventListener("pointerup", vgEnd);
  app.addEventListener("pointercancel", vgEnd);

  // Long press anywhere that is not a card or a control: tell it what is happening right now.
  var bgTimer = null, bgDown = null;
  app.addEventListener("pointerdown", function (e) {
    clearTimeout(bgTimer);
    if (!offCard(e) || ui.screen !== "today" || ui.sheet || ui.menu || (e.pointerType === "mouse" && e.button !== 0)) { return; }
    bgDown = { x: e.clientX, y: e.clientY, pid: e.pointerId };
    bgTimer = setTimeout(function () { bgDown = null; if (startNow()) { swallowClick = true; } }, 500);
  });
  app.addEventListener("pointermove", function (e) { if (bgDown && e.pointerId === bgDown.pid && (Math.abs(e.clientX - bgDown.x) > 8 || Math.abs(e.clientY - bgDown.y) > 8)) { clearTimeout(bgTimer); bgDown = null; } });
  function bgEnd() { clearTimeout(bgTimer); bgDown = null; if (swallowClick) { setTimeout(function () { swallowClick = false; }, 60); } }
  app.addEventListener("pointerup", bgEnd);
  app.addEventListener("pointercancel", bgEnd);

  // Double tap anywhere off the cards: the Tell it something sheet.
  app.addEventListener("pointerup", function (e) {
    if (!canGesture() || !offCard(e) || (e.pointerType === "mouse" && e.button !== 0) || (vg && vg.fired)) { lastTap = null; return; }
    var now = Date.now();
    if (lastTap && now - lastTap.t < 350 && Math.abs(e.clientX - lastTap.x) < 30 && Math.abs(e.clientY - lastTap.y) < 30) {
      lastTap = null;
      log.act("double_tap_bg", {}, Date.now());
      ui.sheet = "note"; ui.noteSent = false;
      swallowClick = true; setTimeout(function () { swallowClick = false; }, 400);
      render();
    } else { lastTap = { t: now, x: e.clientX, y: e.clientY }; }
  });

  // Phones fire contextmenu at about the same moment as the press timer, and some cancel the pointer when it does,
  // which can clear the timer first. So the context menu counts as a long press too.
  app.addEventListener("contextmenu", function (e) {
    var el = cardEl(e);
    if (el || offCard(e)) { e.preventDefault(); }
    if (ui.sheet || ui.hold || ui.exiting) { return; }
    if (el) { clearTimeout(pressTimer); drag = null; if (startWhy(el.getAttribute("data-id"))) { swallowClick = true; setTimeout(function () { swallowClick = false; }, 400); } }
    else if (offCard(e)) { clearTimeout(bgTimer); bgDown = null; if (startNow()) { swallowClick = true; setTimeout(function () { swallowClick = false; }, 400); } }
  });
  app.addEventListener("keydown", function (e) {
    var el = cardEl(e);
    if (!el || ui.hold || ui.exiting || ui.sheet) { return; }
    var id = el.getAttribute("data-id");
    if (e.key === "ArrowRight") { e.preventDefault(); stepCards(1, id); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); stepCards(-1, id); }
    else if (e.key === "ArrowUp") { e.preventDefault(); stepCards(1); }
    else if (e.key === "ArrowDown") { e.preventDefault(); stepCards(-1); }
  });

  document.addEventListener("visibilitychange", function () { if (ui.screen === "today") { syncLog(); } if (document.visibilityState === "hidden") { flushLog(); } });
  window.addEventListener("pagehide", flushLog);

  function loadLive() {
    live.moon = Ctx.moonFor(new Date());
    Ctx.locate().then(function (place) {
      live.place = place;
      if (ui.locTried) { ui.locTried = place.label === "your location" ? "" : "failed"; render(); }
      return Ctx.loadWeather(place);
    }).then(function (w) {
      live.weather = w.weather; live.sunrise = w.sunrise; live.sunset = w.sunset;
      render();
    }).catch(function () { ui.calMsg = "Weather didn't answer."; render(); });
    loadCal();
  }
  function loadCal() {
    Ctx.calendar.load(profile.cals).then(function (r) {
      live.calendar = r ? r.events : []; live.other = r ? r.other : []; live.allDay = r ? r.allDay : [];
      live.cals = r ? r.calendars : []; live.calFailed = r ? r.failed : []; live.calState = r ? "ok" : "";
      if (r) { ui.calChecked = true; }
      if (r && r.status === "needs_reconnect") { ui.calMsg = "Calendar sign-in needs renewing. Tap Connect."; }
      render();
    }).catch(function (err) { live.calState = "Could not read it (" + (err && err.message || "error") + ")."; render(); });
  }

  app.addEventListener("click", function (e) {
    if (swallowClick) { swallowClick = false; return; }
    if (ui.drawer && !e.target.closest(".drawer, .testbar")) { ui.drawer = false; render(); return; }
    var el = e.target.closest("[data-act]");
    // Nothing on the stats screen is interactive, so a tap anywhere on it (menu button aside) goes back.
    if (!el && ui.screen === "stats" && !ui.menu && !e.target.closest(".testbar, .drawer")) { ui.screen = "today"; render(); return; }
    // Inside a category, a tap on the background (off the cards) goes back.
    if (!el && ui.screen === "today" && !ui.menu && !ui.sheet && !e.target.closest(".card, .testbar, .drawer, .chip, .bottom, .top")) { goTo("back"); return; }
    if (!el || el.disabled) { return; }
    var act = el.getAttribute("data-act");
    if (act === "pick") { pick(el.getAttribute("data-id"), "tap"); return; }
    if (act === "addone") { addOne(); return; }
    if (act === "nav") { goTo(el.getAttribute("data-to")); return; }
    if (act === "nowsend") { var doing = ui.draft.trim(); if (doing) { doNow(doing); } return; }
    if (act === "aboutsheet") {
      ui.sheet = "about"; ui.menu = false; ui.screen = "today"; ui.draft = ""; ui.about = { info: null, msg: "", busy: false };
      Sync.intakeGet().then(function (info) { if (ui.about) { ui.about.info = info; } }, function () { if (ui.about) { ui.about.info = { stored: false }; ui.about.msg = "Could not reach the server."; } }).then(render);
      render();
      return;
    }
    if (act === "aboutfile") { var ap = document.getElementById("aboutpick"); if (ap) { ap.value = ""; ap.click(); } return; }
    if (act === "aboutsave" || act === "aboutreplace") {
      var doc = ui.draft.trim(), ab2 = ui.about || (ui.about = {});
      if (ab2.busy) { return; }
      if (!doc) { ab2.msg = "Paste some text or choose a file first."; render(); return; }
      if (doc.length > ABOUT_MAX) { ab2.msg = "That is " + doc.length.toLocaleString() + " characters. The limit is " + ABOUT_MAX.toLocaleString() + "."; render(); return; }
      var wipe = act === "aboutreplace";
      if (wipe && !window.confirm("Replace all " + (ab2.info && ab2.info.chars ? ab2.info.chars.toLocaleString() + " characters " : "") + "already stored with this text?")) { return; }
      ab2.busy = true; ab2.msg = ""; render();
      Sync.intakePut(doc, wipe).then(function (r) {
        aboutStored = true; ab2.busy = false; ab2.info = { stored: true, chars: r.chars, updated: Date.now() }; ab2.msg = wipe ? "Replaced." : "Added."; ui.draft = ""; render();
      }, function (e) {
        ab2.busy = false; ab2.msg = e && e.status === 413 ? "That would pass the " + ABOUT_MAX.toLocaleString() + " character limit. Shorten it, or use Replace everything." : "Could not save. Check the connection and try again."; render();
      });
      return;
    }
    if (act === "closesheet") {
      if (ui.sheet === "now") { log.act("now_cancel", {}, Date.now()); ui.now = false; }
      if (ui.sheet === "about") { ui.draft = ""; ui.about = null; }
      ui.sheet = null; ui.noteSent = false; ui.why = null;
    }
    else if (act === "notesheet") { ui.sheet = "note"; ui.noteSent = false; ui.menu = false; ui.screen = "today"; }
    else if (act === "palettesheet") { ui.sheet = "palette"; ui.menu = false; ui.screen = "today"; }
    else if (act === "palette") { palette = paletteById(el.getAttribute("data-id")).id; save("cc.palette", palette); applyPalette(); }
    else if (act === "retrynext") { M.error = ""; }
    else if (act === "modeltoggle") { save("cc.model", !modelOn()); S.cursor = null; M.error = ""; M.seq += 1; M.loading = false; ui.menu = false; ui.screen = "today"; saveAll(); }
    else if (act === "daysheet") { ui.sheet = "day"; ui.menu = false; ui.screen = "today"; }
    else if (act === "daymode") {
      var mode = el.getAttribute("data-mode");
      S.dayMode = { mode: mode, label: DAY_MODES.filter(function (d) { return d[0] === mode; })[0][1] };
      ui.sheet = null;
    }
    else if (act === "enddaymode") { delete S.dayMode; }
    else if (act === "sendnote") {
      var text = ui.draft.trim();
      if (!text) { return; }
      var nt = Date.now();
      notes.push({ t: nt, text: text });
      Sync.noteSend({ t: nt, text: text, kind: "note", about: null });
      // The next screen is written with the note in front of the model, so it takes effect straight away.
      if (modelOn()) { M.bundle = null; S.cursor = null; }
      ui.draft = ""; ui.noteSent = true;
    }
    else if (act === "stats") { ui.screen = "stats"; ui.statsFocus = el.getAttribute("data-focus"); }
    else if (act === "navmenu") { ui.menu = !ui.menu; }
    else if (act === "rediag") { runDiag(); }
    else if (act === "exportlog") { exportLog(); ui.menu = false; }
    else if (act === "bankpick") { var pk = document.getElementById("bankpick"); if (pk) { pk.value = ""; pk.click(); } return; }
    else if (act === "removebank") { try { localStorage.removeItem("cc.mybank"); } catch (err) { /* storage blocked */ } applyBank(null); ui.menu = false; }
    else if (act === "fullscreen") { toggleFullscreen(); ui.menu = false; }
    else if (act === "install") { if (installEvent) { installEvent.prompt(); installEvent = null; } ui.menu = false; }
    else if (act === "screen") { ui.screen = el.getAttribute("data-screen"); ui.statsFocus = null; ui.menu = false; if (ui.screen === "install") { runDiag(); } }
    else if (act === "lens") { var lid = el.getAttribute("data-lens"); lenses[lid].enabled = !lenses[lid].enabled; }
    else if (act === "time") {
      var m = el.getAttribute("data-m");
      test.minutes = m === "now" ? null : Number(m);
      S.skew = 0; delete S.advance;
    }
    else if (act === "drawer") { ui.drawer = !ui.drawer; }
    else if (act === "resetday") { replayDay(); }
    else if (act === "clearhistory") { offers = []; log.clear(); }
    else if (act === "hidetest") { test.on = false; ui.drawer = false; }
    else if (act === "locate") { ui.locTried = "asked"; loadLive(); ui.calMsg = "Asking for your location."; }
    else if (act === "calconnect") {
      Ctx.calendar.connect(function (msg) {
        ui.calMsg = msg;
        if (!msg) { test.live = true; saveAll(); loadLive(); }
        render();
      });
      return;
    }
    else if (act === "snoozeask") { save("cc.snooze." + el.getAttribute("data-what"), Date.now() + SNOOZE_MS); }
    else if (act === "caldisconnect") { Promise.resolve(Ctx.calendar.disconnect()).then(function () { render(); }); live.calendar = []; live.other = []; live.allDay = []; live.cals = []; live.calState = ""; ui.calMsg = ""; }
    else if (act === "calmode") {
      var cid = el.getAttribute("data-cal"), cur = live.cals.filter(function (c) { return c.id === cid; })[0];
      if (cur) { cur.mode = MODE_NEXT[cur.mode]; profile.cals[cid] = cur.mode; live.calState = ""; loadCal(); }
    }
    else if (act === "clearall") {
      if (!confirm("Clear picks, settings and notes stored in this browser?")) { return; }
      Object.keys(localStorage).filter(function (k) { return k.indexOf("cc.") === 0; }).forEach(function (k) { localStorage.removeItem(k); });
      location.reload();
      return;
    }
    saveAll();
    render();
  });

  app.addEventListener("input", function (e) {
    var t = e.target;
    if (t.id === "note") {
      ui.draft = t.value;
      var c = document.getElementById("count");
      if (c) { c.textContent = ui.draft.length + " / 1000"; }
    } else if (t.id === "aboutdoc") {
      ui.draft = t.value;
      var ac = document.getElementById("aboutcount");
      if (ac) { ac.textContent = ui.draft.length.toLocaleString() + " / " + ABOUT_MAX.toLocaleString(); }
    } else if (t.getAttribute("data-out")) {
      var out = document.getElementById(t.getAttribute("data-out"));
      var v = Number(t.value);
      if (out) { out.textContent = t.getAttribute("data-test") === "sleep" ? hm(v) : (v || "off"); }
    }
  });

  // The file input lives outside the part of the page that is redrawn, so a redraw while the file picker is
  // open cannot remove it.
  var bankInput = document.getElementById("bankpick");
  if (bankInput) {
    bankInput.addEventListener("change", function () {
      var f = bankInput.files && bankInput.files[0];
      if (!f) { return; }
      f.text().then(function (txt) {
        var b = JSON.parse(txt);
        if (!validBank(b)) { throw new Error("not an option bank"); }
        save("cc.mybank", b);
        applyBank(b);
        ui.menu = false; ui.screen = "today"; ui.enterOnce = true;
        render();
        if (Sync.enabled()) {
          Sync.bankPut(b).then(function (r) { window.alert("Option bank saved to your account (version " + r.version + ")."); },
            function () { window.alert("Option bank loaded on this device, but your account did not take it. It will be sent the next time the app opens with a connection."); });
        }
      }).catch(function () { window.alert("That file is not an option bank. Choose the bank file made by tools/convert-intake.js (unconscious-bank.json)."); });
    });
  }

  // A text file chosen for "About me" goes into the box for the person to look at; Save sends it.
  var aboutInput = document.getElementById("aboutpick");
  if (aboutInput) {
    aboutInput.addEventListener("change", function () {
      var f = aboutInput.files && aboutInput.files[0];
      if (!f || ui.sheet !== "about") { return; }
      f.text().then(function (txt) {
        ui.draft = txt;
        if (ui.about) { ui.about.msg = txt.length > ABOUT_MAX ? "That file is " + txt.length.toLocaleString() + " characters. The limit is " + ABOUT_MAX.toLocaleString() + "; shorten it first." : ""; }
        render();
      }, function () { if (ui.about) { ui.about.msg = "Could not read that file."; } render(); });
    });
  }

  app.addEventListener("change", function (e) {
    var t = e.target;
    var key = t.getAttribute("data-test");
    if (t.getAttribute("data-profile") === "birth") {
      profile.birth = Astro.validBirth(t.value) ? t.value : "";
      if (profile.birth) { lenses.sign.enabled = true; }
    } else if (key) {
      var val = t.type === "checkbox" ? t.checked : t.value;
      if (key === "pause") { test.pause = !!val; }
      else if (key === "auto") { test.auto = !!val; delete S.advance; }
      else if (key === "dow") { test.dow = val === "" ? null : Number(val); }
      else if (key === "live") { test.live = val === "1"; if (test.live) { loadLive(); } }
      else if (key === "energy") { test.energy = val; }
      else if (key === "sleep") { test.sleep = snapSleep(Number(val)); test.sleepDay = todayKey(); }
      else { test[key] = Number(val); }
    } else { return; }
    saveAll();
    render();
  });

  // ---- start ----
  Sync.addedFlush(); Sync.notesFlush(); Sync.tzSend(); applyAdded(); mergeServerAdded();
  if (Sync.takeSetupLink()) { test.live = true; }
  var calResult = Sync.takeCalendarResult();
  if (calResult === "connected") { test.live = true; } else if (calResult) { ui.calMsg = "Calendar connection stopped."; }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") { save("cc.log", log.all()); Sync.uploadLog(log.all(), true); }
    else if (Sync.enabled()) { loadCal(); checkAbout(); Sync.tzSend(); Sync.addedFlush(); Sync.notesFlush(); mergeServerAdded(); refreshBank(); }
  });
  var tokenMsg = Ctx.calendar.takeRedirectToken();
  if (tokenMsg === "") { test.live = true; } else if (tokenMsg) { ui.calMsg = tokenMsg; }
  if (location.hash === "#clean") { test.on = false; }
  if (location.hash === "#test") { test.on = true; }

  // A person's own option bank. It comes from the Load my option bank item in the menu (kept on this device
  // only) or, when running from a local server, from private/bank.json. Neither is ever published. Without
  // one the built-in sample bank is used. A different bank starts the day again from the top.
  function applyBank(b) {
    // How long things really take comes from what the person has done, once there is enough of it (js/durations.js).
    Planner.useBank(b ? Durations.adjust(b.options, log.all()) : undefined, b ? b.keep : undefined);
    sessions = {}; precomputed = ""; learnedMemo = null;
    recurring = (b && b.recurring) || [];
    bankName = b ? b.id : "";
    var key = b ? b.id : "built-in";
    if (load("cc.bank", "") !== key) { delete S.cursor; save("cc.bank", key); saveAll(); }
  }
  function validBank(b) {
    return !!(b && Array.isArray(b.options) && b.options.length && b.options.every(function (o) { return o && o.id && o.text && o.label; }));
  }
  function localBank() {
    var mine = load("cc.mybank", null);
    if (validBank(mine)) { applyBank(mine); return Promise.resolve(); }
    var give = new Promise(function (res) { setTimeout(res, 2000, null); });
    var got = fetch("private/bank.json", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    return Promise.race([got, give]).then(function (b) { if (validBank(b)) { applyBank(b); } });
  }
  // With an account the server's bank is the bank: take it, keep a copy on this device, and use the copy when the
  // server cannot be reached. A bank loaded from a file that never reached the server goes up first. If the server
  // has none yet, this device's bank is sent.
  function loadBank() {
    if (!Sync.enabled()) { return localBank(); }
    var mine = load("cc.mybank", null);
    var wait = new Promise(function (res) { setTimeout(res, 4000, "timeout"); });
    var step = Sync.bankPending() && validBank(mine) ? Sync.bankPut(mine).then(function () { return null; }) : Promise.race([Sync.bankGet(), wait]);
    return step.then(function (r) {
      if (r && r !== "timeout" && r.bank && validBank(r.bank)) { save("cc.mybank", r.bank); Sync.bankSaved(r.version); applyBank(r.bank); return; }
      if (r && r.none && validBank(mine)) { Sync.bankPut(mine).catch(function () { /* retried next load */ }); }
      return localBank();
    }).catch(function () { return localBank(); });
  }
  // When the app comes back to the front, take a newer bank if the server has one.
  function refreshBank() {
    if (!Sync.enabled() || Sync.bankPending()) { return; }
    Sync.bankServerVersion().then(function (v) {
      if (!v || v === Sync.bankVersion()) { return; }
      return Sync.bankGet().then(function (r) {
        if (r && r.bank && validBank(r.bank)) { save("cc.mybank", r.bank); Sync.bankSaved(r.version); applyBank(r.bank); render(); }
      });
    }).catch(function () { /* offline: keep the copy on this device */ });
  }
  loadBank().then(function () {
    if (test.live) { loadLive(); } else if (Sync.enabled()) { loadCal(); }
    render();
  });
  checkAbout();
  setInterval(function () {
    if (test.minutes === null && !ui.sheet && !ui.menu && (ui.screen === "today" || ui.screen === "stats") && !ui.drawer) { render(); }
  }, 30000);
})();
