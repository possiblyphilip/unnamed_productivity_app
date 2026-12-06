"use strict";
const crypto = require("crypto");

const MAX_BODY = 1024 * 1024;       // Function URL allows 6 MB; nothing here needs more than 1 MB
const MAX_IMPRESSIONS = 200;        // per POST /log
const MAX_IMPRESSION_BYTES = 100 * 1024; // DynamoDB items cap at 400 KB

const MAX_INTAKE_BYTES = 300 * 1024; // one DynamoDB item; the prompt itself takes at most 150,000 characters
const MAX_INTAKE_CHARS = 150000;    // same as next.js: what the model is given
const NOTE_DAYS = 14;
const MAX_BANK_BYTES = 350 * 1024;  // items cap at 400 KB; past this the bank moves to S3
const BANKS_KEPT = 10;              // older versions are pruned

const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");
const bankSk = (v) => "BANK#" + String(v).padStart(8, "0");
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validateBank(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) { return "bank must be an object"; }
  if (!Array.isArray(b.options) || b.options.length > 2000) { return "bank.options must be an array of at most 2000"; }
  for (const o of b.options) {
    if (!o || typeof o.id !== "string" || o.id.length > 64 || typeof o.text !== "string") { return "each option needs a string id and text"; }
  }
  if (b.keep !== undefined && !Array.isArray(b.keep)) { return "bank.keep must be an array"; }
  if (b.recurring !== undefined && !Array.isArray(b.recurring)) { return "bank.recurring must be an array"; }
  return null;
}

// The cycle shape and dates are the most precise health data in a bank. They are taken out of it and stored
// encrypted on their own (the CYCLE item). The person's own phase rules stay in the bank. A person who declined
// (profile.cycle.shared false) has no cycle data kept at all.
function splitCycle(bank) {
  const out = JSON.parse(JSON.stringify(bank));
  const p = out.profile;
  if (!p || p.cycle === undefined || p.cycle === null) { return { bank: out, shape: null }; }
  const c = p.cycle;
  if (c.shared === false) { delete p.cycle; return { bank: out, shape: null }; }
  const shape = { length_days: c.length_days || null, bleed_days: c.bleed_days || null, last_start: c.last_start || null };
  delete c.length_days; delete c.bleed_days; delete c.last_start;
  return { bank: out, shape: shape.length_days || shape.bleed_days || shape.last_start ? shape : null };
}

function validateShape(s) {
  if (!s || typeof s !== "object") { return "body must be an object"; }
  if (s.last_start != null && (typeof s.last_start !== "string" || !DATE.test(s.last_start))) { return "last_start must be YYYY-MM-DD"; }
  for (const k of ["length_days", "bleed_days"]) {
    const r = s[k];
    if (r == null) { continue; }
    if (typeof r !== "object" || [r.min, r.max].some((x) => x != null && (typeof x !== "number" || x < 1 || x > 100))) { return k + " must be { min, max } in days"; }
  }
  return null;
}
const json = (status, body) => ({ statusCode: status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const pad = (n) => String(Math.max(0, Math.floor(n))).padStart(13, "0");

async function authenticate(store, headers) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(headers.authorization || "");
  if (!m) { return null; }
  const dev = await store.get("DEVICE#" + hash(m[1]), "DEVICE");
  return dev ? dev.user : null;
}

function rand() { return crypto.randomBytes(24).toString("base64url"); }
const redirect = (url) => ({ statusCode: 302, headers: { location: url, "cache-control": "no-store" }, body: "" });

// deps: { store, kms: {encrypt, decrypt}, secrets(): {clientId, clientSecret}, fetchFn, now(), appUrl }
function makeHandler(deps) {
  const store = deps.store, G = require("./google");
  const now = deps.now || Date.now, fetchFn = deps.fetchFn || fetch;
  const nextFn = deps.llm ? require("./next").makeNext({ llm: deps.llm, log: deps.log, broadFirst: deps.broadFirst, model: deps.model }) : null;
  // Items under `prefix` (IMP#, SCREEN#) whose time, padded into the sort key, is from..to. Oldest first.
  async function range(pk, prefix, from, to) {
    if (from > to) { return []; }
    const a = prefix + pad(Math.max(0, from)), b = prefix + pad(to) + "#\uffff";
    if (store.range) { return store.range(pk, a, b); }
    return (await store.query(pk, prefix)).filter((i) => i.sk >= a && i.sk <= b).sort((x, y) => (x.sk < y.sk ? -1 : 1));
  }
  // What the model reads of the person's earlier screens: screen by screen for the last day and a half, and a rolling
  // summary of everything before that (server/history.js). Only records from `history_since` on count, so a big change
  // of life can start the history again without deleting it. Any failure leaves the model with what the phone sends.
  async function loadHistory(pk, p, bank, tz) {
    try {
      const H = require("./history"), nowMs = now(), since = p.history_since || 0;
      const labels = {}, byId = bank ? require("./next").bankView(bank).byId : {};
      Object.keys(byId).forEach((id) => { labels[id] = byId[id].label || byId[id].text; });
      const winStart = Math.max(nowMs - H.DETAIL_MS, since);
      const imps = (await range(pk, "IMP#", winStart, nowMs + 60000)).map((i) => i.rec);
      const screens = await range(pk, "SCREEN#", winStart - H.SCREEN_LEAD_MS, nowMs + 60000);
      const entries = H.withOutcomes(H.entries(imps, H.cardIndex(screens), labels));
      let sum = await store.get(pk, "HISTSUM");
      if (!sum || sum.since !== since) { sum = H.emptySummary(since); }
      // Fold what has aged out of the window into the summary, oldest first and a bounded amount per request.
      const old = (await range(pk, "IMP#", Math.max(sum.upto + 1, since), winStart - 1)).map((i) => i.rec).slice(0, H.FOLD_MAX);
      if (old.length) {
        const oldScreens = await range(pk, "SCREEN#", old[0].t0 - H.SCREEN_LEAD_MS, old[old.length - 1].t0 + 60000);
        sum = H.foldSummary(sum, H.entries(old, H.cardIndex(oldScreens), labels), tz);
        sum.upto = Math.max(sum.upto, old[old.length - 1].t0);
        await store.put(Object.assign({}, sum, { pk, sk: "HISTSUM", updated: nowMs }));
      }
      return { entries, summary: H.renderSummary(sum, tz) };
    } catch (e) { console.log(JSON.stringify({ evt: "history", ok: false, error: String(e.message || e).slice(0, 80) })); return null; }
  }
  // Per-day counts of how screens were made, for the admin tree (STATS#<day>). Never returned by any GET.
  async function countStats(pk, body, r, tz) {
    try {
      const m = r.meta || {}, day = /^\d{4}-\d{2}-\d{2}$/.test(String(body && body.day)) ? body.day : new Date(now()).toISOString().slice(0, 10);
      const key = r.status !== 200 ? "model_errors" : m.src === "bank_fallback" ? "bank_fallbacks" : m.src === "quiet" ? "quiet" : m.src === "model_pruned" ? "model_pruned" : "model_ok";
      const row = (await store.get(pk, "STATS#" + day)) || { pk, sk: "STATS#" + day, day, model_ok: 0, model_pruned: 0, bank_fallbacks: 0, quiet: 0, model_errors: 0, checker_flagged: 0 };
      row[key] = (row[key] || 0) + 1;
      row.checker_flagged += typeof m.flagged === "number" ? m.flagged : 0;
      await store.put(row);
    } catch (e) { console.log(JSON.stringify({ evt: "stats", ok: false })); }
  }
  // Notes from the last two weeks, oldest first. The model judges which still apply.
  async function recentNotes(pk) {
    const cutoff = now() - NOTE_DAYS * 24 * 3600 * 1000;
    return (await store.query(pk, "NOTE#")).filter((n) => n.t >= cutoff).sort((a, b) => a.t - b.t).slice(-200)
      .map((n) => ({ t: n.t, text: n.text, kind: n.kind, about: n.about || null }));
  }
  const callbackUri = (event) => "https://" + event.requestContext.domainName + "/auth/google/callback";

  const routes = {
    "GET /v1/me": async (user) => {
      const p = await store.get("USER#" + user, "PROFILE");
      if (!p) { return json(404, { error: "no such user" }); }
      const cal = await store.get("USER#" + user, "CAL#google");
      return json(200, {
        user: { id: user, name: p.name }, profile_version: p.profile_version || 0,
        bank_version: p.bank_version || null, calendar: cal ? cal.status : "none"
      });
    },
    // The person's time zone, sent by the phone. It decides what "today" is for the calendar and what time the model is told.
    // Only a real IANA zone name is kept; anything else is refused and the earlier value stays.
    "PUT /v1/tz": async (user, body) => {
      const tz = body && body.tz;
      let ok = typeof tz === "string" && tz.length > 0 && tz.length <= 64;
      if (ok) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch (e) { ok = false; } }
      if (!ok) { return json(400, { error: "tz must be a time zone name such as America/Los_Angeles" }); }
      if (!(await store.get("USER#" + user, "PROFILE"))) { return json(404, { error: "no such user" }); }
      await store.update("USER#" + user, "PROFILE", { tz });
      return json(200, { tz });
    },
    // The option bank, one version per upload. The previous version is kept so it can be switched back.
    "PUT /v1/bank": async (user, body) => {
      const err = validateBank(body && body.bank);
      if (err) { return json(400, { error: err }); }
      if (JSON.stringify(body.bank).length > MAX_BANK_BYTES) { return json(413, { error: "bank is too large" }); }
      const { bank, shape } = splitCycle(body.bank);
      const shapeErr = shape && validateShape(shape);
      if (shapeErr) { return json(400, { error: "profile.cycle: " + shapeErr }); }
      const pk = "USER#" + user;
      const p = await store.get(pk, "PROFILE");
      if (!p) { return json(404, { error: "no such user" }); }
      if (shape) {
        if (!deps.kms) { return json(500, { error: "server error" }); }
        await store.put({ pk, sk: "CYCLE", data: await deps.kms.encrypt(JSON.stringify(shape), { user, item: "cycle" }), updated: now() });
      }
      const v = (p.bank_version || 0) + 1;
      await store.put({ pk, sk: bankSk(v), version: v, created: now(), bank });
      await store.update(pk, "PROFILE", { bank_version: v });
      await store.bumpVersion(pk);
      const old = (await store.query(pk, "BANK#")).map((r) => r.version).sort((a, b) => a - b);
      for (const ov of old.slice(0, Math.max(0, old.length - BANKS_KEPT))) { await store.del(pk, bankSk(ov)); }
      return json(200, { version: v, options: bank.options.length, cycle_stored: !!shape });
    },
    "GET /v1/bank": async (user, body, event) => {
      const pk = "USER#" + user;
      const p = await store.get(pk, "PROFILE");
      const want = Number((event.queryStringParameters || {}).version) || (p && p.bank_version);
      if (!want) { return json(404, { error: "no bank" }); }
      const row = await store.get(pk, bankSk(want));
      if (!row) { return json(404, { error: "no such version" }); }
      return json(200, { version: row.version, active: want === (p && p.bank_version), bank: row.bank });
    },
    "GET /v1/bank/versions": async (user) => {
      const pk = "USER#" + user;
      const p = await store.get(pk, "PROFILE");
      const rows = (await store.query(pk, "BANK#")).sort((a, b) => a.version - b.version);
      return json(200, { active: (p && p.bank_version) || null, versions: rows.map((r) => ({ version: r.version, created: r.created, options: r.bank.options.length })) });
    },
    "POST /v1/bank/activate": async (user, body) => {
      const pk = "USER#" + user, v = body && Number(body.version);
      if (!v || !(await store.get(pk, bankSk(v)))) { return json(404, { error: "no such version" }); }
      await store.update(pk, "PROFILE", { bank_version: v });
      await store.bumpVersion(pk);
      return json(200, { active: v });
    },
    // Cycle shape and dates. Encrypted with the KMS key, never logged, deletable. Without this item the server
    // cannot place a future day in the cycle and the phone sends derived phase bands only.
    "GET /v1/cycle": async (user) => {
      const row = await store.get("USER#" + user, "CYCLE");
      if (!row) { return json(200, { stored: false }); }
      return json(200, { stored: true, updated: row.updated, shape: JSON.parse(await deps.kms.decrypt(row.data, { user, item: "cycle" })) });
    },
    "PUT /v1/cycle": async (user, body) => {
      const err = validateShape(body);
      if (err) { return json(400, { error: err }); }
      const pk = "USER#" + user;
      const old = await store.get(pk, "CYCLE");
      const prev = old ? JSON.parse(await deps.kms.decrypt(old.data, { user, item: "cycle" })) : {};
      const shape = { length_days: body.length_days || prev.length_days || null, bleed_days: body.bleed_days || prev.bleed_days || null, last_start: body.last_start || prev.last_start || null };
      await store.put({ pk, sk: "CYCLE", data: await deps.kms.encrypt(JSON.stringify(shape), { user, item: "cycle" }), updated: now() });
      await store.bumpVersion(pk);
      return json(200, { stored: true });
    },
    // Removes the dates and shape, and the phase rules from every stored bank version.
    "POST /v1/cycle/delete": async (user) => {
      const pk = "USER#" + user;
      await store.del(pk, "CYCLE");
      for (const r of await store.query(pk, "BANK#")) {
        if (r.bank && r.bank.profile && r.bank.profile.cycle !== undefined) { delete r.bank.profile.cycle; await store.put(r); }
      }
      await store.bumpVersion(pk);
      return json(200, { deleted: true });
    },
    "POST /v1/auth/google/start": async (user, body, event) => {
      const state = rand();
      await store.put({ pk: "STATE#" + state, sk: "STATE", user, ttl: Math.floor(now() / 1000) + 600 });
      return json(200, { url: G.authUrl(await deps.secrets(), callbackUri(event), state) });
    },
    "POST /v1/auth/google/disconnect": async (user) => {
      await store.del("USER#" + user, "CAL#google");
      await store.bumpVersion("USER#" + user);
      return json(200, { status: "none" });
    },
    "GET /v1/calendar": async (user) => {
      const { localDate } = G;
      const p = (await store.get("USER#" + user, "PROFILE")) || {};
      const tz = p.tz || "America/Los_Angeles";
      const today = localDate(now(), tz), tomorrow = G.addDays(today, 1);
      const [a, b, cal] = await Promise.all([store.get("USER#" + user, "CALDAY#" + today), store.get("USER#" + user, "CALDAY#" + tomorrow), store.get("USER#" + user, "CAL#google")]);
      return json(200, { status: cal ? cal.status : "none", last_sync: cal ? cal.last_sync || null : null, calendars: cal ? cal.calendars || [] : [], failed: cal ? cal.failed || [] : [], days: { [today]: cal && a ? a.events : [], [tomorrow]: cal && b ? b.events : [] } });
    },
    // Options the person added themselves (long press on a card). One item per option, counted each time it is used,
    // so the planner can offer it as a card later. Kept apart from the impression log, which stays raw.
    "POST /v1/added": async (user, body) => {
      const list = body && body.items;
      if (!Array.isArray(list) || list.length > 50) { return json(400, { error: "items must be an array of at most 50" }); }
      for (const a of list) {
        if (!a || typeof a.id !== "string" || !/^added:[a-z0-9-]{1,40}$/.test(a.id) || typeof a.text !== "string" || !a.text.trim() || a.text.length > 1000 || typeof a.t !== "number") {
          return json(400, { error: "each item needs id (added:...), text and numeric t" });
        }
      }
      for (const a of list) {
        const old = await store.get("USER#" + user, "ADDED#" + a.id);
        const uses = old && old.uses || [];
        // The same use sent twice (a retry) is counted once.
        if (uses.indexOf(a.t) === -1) { uses.push(a.t); }
        await store.put({
          pk: "USER#" + user, sk: "ADDED#" + a.id, id: a.id, text: old ? old.text : a.text.trim(),
          from: a.from || (old && old.from) || null, slice: a.slice || null, dow: a.dow == null ? null : a.dow, minutes: a.minutes == null ? null : a.minutes,
          uses: uses.slice(-200), first: old ? old.first : a.t, last: Math.max(a.t, old ? old.last : 0)
        });
        // One row per use, in time order: when it happened, how (a card long press, or "what I am doing now"), and
        // what came just before and how many minutes earlier, so gaps between things can be learned later.
        await store.put({
          pk: "USER#" + user, sk: "USE#" + pad(a.t) + "#" + a.id,
          id: a.id, text: a.text.trim(), t: a.t, via: a.via === "now" ? "now" : "card", from: a.from || null,
          day: a.day || null, slice: a.slice || null, dow: a.dow == null ? null : a.dow, minutes: a.minutes == null ? null : a.minutes,
          prev: a.prev && typeof a.prev === "object" ? { option: a.prev.option || null, label: String(a.prev.label || "").slice(0, 200), at: a.prev.at == null ? null : a.prev.at } : null,
          since: typeof a.since === "number" ? a.since : null
        });
      }
      return json(200, { stored: list.length });
    },
    "GET /v1/added": async (user) => {
      const rows = await store.query("USER#" + user, "ADDED#");
      return json(200, { items: rows.map((r) => ({ id: r.id, text: r.text, from: r.from, uses: r.uses.length, times: r.uses, last: r.last })) });
    },
    // The next screen, written by a model and checked by screen.js before anything reaches the phone.
    "POST /v1/next": async (user, body) => {
      if (!nextFn) { return json(503, { error: "model not configured" }); }
      const pk = "USER#" + user;
      const p = await store.get(pk, "PROFILE");
      if (!p) { return json(404, { error: "no such user" }); }
      const row = p.bank_version ? await store.get(pk, bankSk(p.bank_version)) : null;
      const intake = await store.get(pk, "INTAKE");
      const notes = await recentNotes(pk);
      const tz = p.tz || "America/Los_Angeles";
      const history = await loadHistory(pk, p, row ? row.bank : null, tz);
      const r = await nextFn({ bank: row ? row.bank : null, body, intake: intake ? intake.text : "", notes, tz, history });
      await countStats(pk, body, r, tz);
      // Keep the cards of every screen that goes out, so a later pick can be read back by name.
      if (r.status === 200 && r.body && r.body.cards && Object.keys(r.body.cards).length) {
        try {
          const cr = require("./screen").cleanRequest(body);
          await store.put(require("./history").screenItem(user, r.body, now(), { path: cr.req ? cr.req.path : [], meta: r.meta }));
        } catch (e) { console.log(JSON.stringify({ evt: "screen_save", ok: false })); }
      }
      return json(r.status, r.body);
    },
    // The interview transcript, kept as text so the model can read the person's own words (SERVER.md, "Model-written
    // screens"). Saving adds to what is stored, under a dated divider, unless the body says replace: true. The model is
    // given at most MAX_INTAKE_CHARS from the start, so an addition that would push the total past that is refused
    // rather than letting the newest text fall off the end. Only its size and date are ever read back.
    "PUT /v1/intake": async (user, body) => {
      let text = body && body.text;
      if (typeof text !== "string" || !text.trim()) { return json(400, { error: "text must be a non-empty string" }); }
      const replace = !!(body && body.replace === true);
      const row = replace ? null : await store.get("USER#" + user, "INTAKE");
      if (row && typeof row.text === "string" && row.text.trim()) {
        text = row.text.replace(/\s+$/, "") + "\n\n--- Added " + new Date(now()).toISOString().slice(0, 10) + " ---\n\n" + text.trim();
        if (text.length > MAX_INTAKE_CHARS) { return json(413, { error: "adding this would pass the limit", limit: MAX_INTAKE_CHARS, chars: text.length }); }
      }
      if (Buffer.byteLength(text) > MAX_INTAKE_BYTES) { return json(413, { error: "transcript is too large" }); }
      await store.put({ pk: "USER#" + user, sk: "INTAKE", text, chars: text.length, updated: now() });
      return json(200, { stored: true, chars: text.length, added: !!row });
    },
    "GET /v1/intake": async (user) => {
      const row = await store.get("USER#" + user, "INTAKE");
      return json(200, row ? { stored: true, chars: row.chars, updated: row.updated } : { stored: false });
    },
    // "Tell it something" notes, and the reason typed when a card is turned down. Queued on the phone and sent in
    // batches; the same note sent twice is stored once.
    "POST /v1/notes": async (user, body) => {
      const list = body && body.notes;
      if (!Array.isArray(list) || list.length > 50) { return json(400, { error: "notes must be an array of at most 50" }); }
      const clean = require("./screen").cleanNotes(list, 50);
      if (clean.length !== list.length) { return json(400, { error: "each note needs numeric t and non-empty text of at most 1000 characters" }); }
      for (const n of clean) {
        await store.put({ pk: "USER#" + user, sk: "NOTE#" + pad(n.t) + "#" + n.kind, t: n.t, text: n.text, kind: n.kind, about: n.about });
      }
      if (clean.length && store.bumpVersion) { await store.bumpVersion("USER#" + user); }
      return json(200, { stored: clean.length });
    },
    "GET /v1/notes": async (user) => {
      return json(200, { notes: await recentNotes("USER#" + user) });
    },
    "POST /v1/log": async (user, body) => {
      const list = body && body.impressions;
      if (!Array.isArray(list) || list.length > MAX_IMPRESSIONS) { return json(400, { error: "impressions must be an array of at most " + MAX_IMPRESSIONS }); }
      const items = [];
      for (const r of list) {
        if (!r || typeof r.id !== "string" || r.id.length > 64 || typeof r.t0 !== "number") { return json(400, { error: "each impression needs a string id and numeric t0" }); }
        if (JSON.stringify(r).length > MAX_IMPRESSION_BYTES) { return json(413, { error: "impression " + r.id + " is too large" }); }
        // Same id and t0 give the same key, so a re-upload (or an update to a set that was still open) overwrites.
        items.push({ pk: "USER#" + user, sk: "IMP#" + pad(r.t0) + "#" + r.id, rec: r });
      }
      await store.putMany(items);
      return json(200, { stored: items.length });
    }
  };

  async function callback(event) {
    const q = event.queryStringParameters || {};
    const back = (r) => redirect(deps.appUrl + "#cal=" + r);
    if (!q.state) { return json(400, { error: "missing state" }); }
    const st = await store.get("STATE#" + q.state, "STATE");
    if (!st || st.ttl < Math.floor(now() / 1000)) { return json(400, { error: "unknown or expired state" }); }
    await store.del("STATE#" + q.state, "STATE"); // single use
    if (q.error || !q.code) { return back("denied"); }
    const t = await G.exchangeCode(fetchFn, await deps.secrets(), q.code, callbackUri(event));
    if (!t.ok || !t.body.refresh_token) { console.error("code exchange failed", t.body && t.body.error); return back("error"); }
    const pk = "USER#" + st.user;
    await store.put({ pk, sk: "CAL#google", token: await deps.kms.encrypt(t.body.refresh_token, { user: st.user }), status: "ok", connected: now() });
    await store.bumpVersion(pk);
    return back("connected");
  }

  return async function handler(event) {
    const http = event.requestContext && event.requestContext.http;
    if (!http) { return json(400, { error: "unsupported event" }); } // calendar poll and nightly events arrive in later steps
    const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (http.method === "GET" && http.path === "/auth/google/callback") { return callback(event); }
    const route = routes[http.method + " " + http.path.replace(/\/+$/, "")];
    if (!route) { return json(404, { error: "not found" }); }
    let user;
    try { user = await authenticate(store, headers); } catch (e) { console.error("auth failed", e.name); return json(500, { error: "server error" }); }
    if (!user) { return json(401, { error: "unauthorized" }); }
    let body = null;
    if (event.body) {
      const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
      if (raw.length > MAX_BODY) { return json(413, { error: "body too large" }); }
      try { body = JSON.parse(raw); } catch (e) { return json(400, { error: "invalid json" }); }
    }
    try { return await route(user, body, event); } catch (e) { console.error("route failed", http.method, http.path, e.name); return json(500, { error: "server error" }); }
  };
}

module.exports = { makeHandler, hash };
