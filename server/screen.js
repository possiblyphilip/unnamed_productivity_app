"use strict";
// The deterministic side of model-written screens. The model's JSON is untrusted: nothing in it reaches the app
// except through build(), which copies a whitelist of fields after checking them. See SERVER.md, "Model-written
// screens".
const crypto = require("crypto");

const KINDS = ["routine", "variation", "wild", "checklist", "info", "quiet", "flirty"];
const PRAISE = /great job|well done|good job|proud of you|amazing|you did it|nailed it|awesome/i;
const HEALTH = /\b(cure[sd]?|treat(?:s|ed|ment|ments)?|diagnos\w*|symptoms?|hormon\w*|medicat\w*|medicine|dosage|therap(?:y|ist|ies)|disorders?|clinical|prescri\w*|deficien\w*|inflammation|immune|(?:your|their)\s+(?:body|cycle|period))\b/gi;

const LIMITS = {
  title: 60, text: 160, label: 48, step: 140, steps: 8, goal: 40, why: 240, lens_note: 160,
  minDur: 1, maxDur: 240, quietBelow: 5, cardsPerScreen: 4, cardsMax: 7, windowMin: 90, defaultBuffer: 10, dayEnd: 24 * 60 - 1
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function mins(s) { const p = s.split(":"); return Number(p[0]) * 60 + Number(p[1]); }
function hhmm(m) {
  m = Math.max(0, Math.min(LIMITS.dayEnd, Math.round(m)));
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
}

// Plain text only: no control characters, no angle brackets, one line, capped.
function clean(v, max) {
  if (typeof v !== "string") { return ""; }
  const s = v.replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}
// Wording rule (SPEC.md, "Punctuation"): a full sentence ends with punctuation, anything else does not.
// frag() is for card faces, labels, steps and titles: it drops a single trailing full stop (not an ellipsis, not an
// abbreviation such as "a.m."). sent() is for why and lens_note: it adds a full stop when the text has no ending mark.
const frag = (s) => (/[^.]\.$/.test(s) && !/\b[a-z]{1,2}\.[a-z]{1,2}\.$/i.test(s) ? s.slice(0, -1).trim() : s);
const sent = (s) => (s && !/[.!?\u2026]["\u201d')]?$/.test(s) ? s + "." : s);
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
const flagged = (s) => (String(s || "").match(HEALTH) || []).map((x) => x.toLowerCase());

// Minutes free from `nowMin`: to the next event's start, to the end of the event we are inside, or to the end of the day.
function freeMinutes(nowMin, calendar) {
  let next = null;
  for (const e of calendar || []) {
    const s = mins(e.start), en = mins(e.end);
    if (nowMin >= s && nowMin < en) { return { free: en - nowMin, until: en, during: true }; }
    if (s > nowMin && (next === null || s < next)) { next = s; }
  }
  const until = next === null ? LIMITS.dayEnd : next;
  return { free: Math.max(0, until - nowMin), until, during: false };
}

// The full card if it fits, else its short version if that fits, else null.
function fit(card, free, buffer) {
  if (card.duration_min + buffer <= free) { return card; }
  const sv = card.short_version;
  if (sv && sv.duration_min + buffer <= free) {
    return Object.assign({}, card, { text: sv.text, duration_min: sv.duration_min, short_version: null, used_short: true });
  }
  return null;
}

// One raw card from the model. Returns { card } or { problem }.
function cleanCard(raw, ctx, free, buffer) {
  if (!raw || typeof raw !== "object") { return { problem: "card is not an object" }; }
  const label = frag(clean(raw.label, LIMITS.label)), text = frag(clean(raw.text, LIMITS.text));
  const name = label || text.slice(0, 30) || "(unnamed)";
  if (!text || !label) { return { problem: name + ": missing text or label" }; }
  // A category is a broad direction ("Something active"). Picking it opens a narrower screen; it is not an activity, so it
  // has no minutes, is not fitted to the free time, and may be offered again after it was turned down.
  const isCat = raw.category === true;
  const dur = isCat ? 0 : Math.round(Number(raw.duration_min));
  if (!isCat && !(dur >= LIMITS.minDur && dur <= LIMITS.maxDur)) { return { problem: name + ": no usable duration" }; }

  let source = typeof raw.source === "string" ? raw.source.trim() : "";
  let option, bankOpt = null;
  if (source === "invented") { option = null; }
  else if (/^bank:/.test(source)) {
    const id = source.slice(5);
    bankOpt = ctx.bank[id];
    if (!bankOpt) { return { problem: name + ": names a bank option that does not exist (" + id.slice(0, 40) + ")" }; }
    option = id;
  } else { return { problem: name + ": source must be 'invented' or 'bank:<id>'" }; }

  // A category turned down or swapped out in the last 90 minutes does not come straight back.
  if (isCat && ctx.bannedCats && ctx.bannedCats.has(norm(label))) { return { problem: name + ": a direction they just turned down" }; }
  if (!isCat && (ctx.banned.has(norm(label)) || (option && ctx.banned.has("bank:" + option)))) { return { problem: name + ": already picked or declined today" }; }
  if (ctx.seen.has(norm(label)) || (option && ctx.seen.has("bank:" + option))) { return { problem: name + ": repeated on this screen" }; }

  const steps = isCat ? [] : (Array.isArray(raw.steps) ? raw.steps : []).slice(0, LIMITS.steps).map((s) => frag(clean(s, LIMITS.step))).filter(Boolean);
  const why = sent(clean(raw.why, LIMITS.why)) || null, lensNote = sent(clean(raw.lens_note, LIMITS.lens_note)) || null;
  let sv = null;
  if (!isCat && raw.short_version && typeof raw.short_version === "object") {
    const st = frag(clean(raw.short_version.text, LIMITS.text)), sd = Math.round(Number(raw.short_version.duration_min));
    if (st && sd >= LIMITS.minDur && sd < dur) { sv = { text: st, duration_min: sd }; }
  }

  const all = [text, label, why || "", lensNote || ""].concat(steps).concat(sv ? [sv.text] : []).join(" . ");
  if (PRAISE.test(all)) { return { problem: name + ": praise wording" }; }
  // Medical words are allowed only where the person's own bank text for this option used them.
  const own = new Set(bankOpt ? flagged((bankOpt.text || "") + " " + (bankOpt.label || "")) : []);
  const bad = flagged(all).filter((w) => !own.has(w));
  if (bad.length) { return { problem: name + ": health wording (" + bad[0] + ")" }; }

  const goal = clean(raw.goal, LIMITS.goal) || null;
  const card = {
    option, text, label, duration_min: dur, steps: steps.length ? steps : null, short_version: sv,
    kind: KINDS.indexOf(raw.kind) === -1 ? "variation" : raw.kind, goal, why, lens_note: lensNote, novel: !option, category: isCat
  };
  if (isCat) { return { card }; }
  const fitted = fit(card, free, buffer);
  if (!fitted) { return { problem: name + ": does not fit (" + dur + " min plus " + buffer + " buffer, " + free + " free)" }; }
  return { card: fitted };
}

const sid = (parts) => "g" + crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 10);

// Builds the bundle the app walks from the model's two-level output. ctx:
//   { day, nowMin, calendar, buffer, bank: {id: option}, banned: Set }
// Returns { bundle, problems, droppedCards }. bundle is null if the first screen has no usable card.
function build(raw, ctx) {
  const problems = [];
  const cards = {}, nodes = {};
  const root = screenNode(raw, ctx.nowMin, ctx.banned, "root");
  if (!root || !root.cards.length) { return { bundle: null, problems }; }

  function screenNode(rs, nowMin, banned, path) {
    if (!rs || typeof rs !== "object" || !Array.isArray(rs.cards)) { problems.push(path + ": screen has no cards array"); return null; }
    const f = freeMinutes(nowMin, ctx.calendar);
    const buffer = f.during ? 0 : ctx.buffer;
    const local = Object.assign({}, ctx, { banned, seen: new Set() });
    const kept = [];
    for (const rc of rs.cards) {
      if (kept.length >= LIMITS.cardsMax) { break; }
      const r = cleanCard(rc, local, f.free, buffer);
      if (r.problem) { problems.push(path + " " + r.problem); continue; }
      local.seen.add(norm(r.card.label));
      if (r.card.option) { local.seen.add("bank:" + r.card.option); }
      kept.push({ card: r.card, rc });
    }
    const nodeId = sid([ctx.day, path, String(nowMin)]);
    const node = {
      id: nodeId, title: frag(clean(rs.title, LIMITS.title)) || (f.during ? "During" : "Now"),
      window: [hhmm(nowMin), hhmm(Math.min(f.until, nowMin + LIMITS.windowMin))],
      cards: [], quiet: frag(clean(rs.quiet, LIMITS.text)) || null, show: 0, children: { expired: null }, facts: []
    };
    nodes[nodeId] = node;
    for (const k of kept) {
      const id = sid([ctx.day, path, String(nowMin), norm(k.card.label)]);
      cards[id] = {
        id, option: k.card.option || "gen:" + id, text: k.card.text, label: k.card.label, duration_min: k.card.duration_min,
        steps: k.card.steps, opens: !!k.card.category, duration_known: true, short_version: k.card.short_version,
        tags: { horizon: k.card.duration_min <= 30 ? "short" : k.card.duration_min <= 90 ? "medium" : "long", goal: k.card.goal, kind: k.card.kind, novel: k.card.novel },
        signal: null, why: k.card.why, lens_note: k.card.lens_note
      };
      node.cards.push(id);
      k.id = id;
    }
    // The first few are on screen; any more wait below until the person pushes the cards up.
    node.show = Math.min(node.cards.length, LIMITS.cardsPerScreen);
    // Children: the screen after each pick, planned for the time the pick will have taken. A child that comes back
    // with nothing usable is left out; the app asks again when it gets there.
    if (path === "root") {
      for (const k of kept) {
        if (!k.rc.next) { continue; }
        // A category is not done by picking it, so it adds nothing to what is banned and takes no time.
        const c = screenNode(k.rc.next, nowMin + k.card.duration_min, k.card.category ? banned : new Set([...banned, norm(k.card.label)].concat(k.card.option ? ["bank:" + k.card.option] : [])), "root>" + k.id);
        if (c && c.cards.length) { node.children["picked:" + k.id] = c.id; }
        else if (c) { delete nodes[c.id]; }
      }
    }
    return node;
  }

  const dropped = problems.length;
  return {
    bundle: { schema: 2, source: "model", root: root.id, cards, nodes },
    problems, dropped
  };
}

// A screen with no cards, only a line of text the app shows as a still card. Used when the usable minutes are too few
// for anything worth offering (LIMITS.quietBelow), so the model is not asked and the person is not shown an error.
function quietBundle(ctx, f) {
  const ev = (ctx.calendar || []).find((e) => (f.during ? mins(e.end) === f.until : mins(e.start) === f.until));
  const name = ev && ev.title ? frag(clean(ev.title, 60)) : "";
  const text = f.during ? "Nearly time to wrap up here" : ev ? (name ? "Get ready for " + name : "Get ready for what is next") : "Nothing needed right now";
  const nodeId = sid([ctx.day, "quiet", String(ctx.nowMin)]);
  const node = {
    id: nodeId, title: f.during ? "Nearly done" : ev ? "Get ready" : "Now",
    window: [hhmm(ctx.nowMin), hhmm(Math.min(f.until, ctx.nowMin + LIMITS.windowMin))],
    cards: [], quiet: text, show: 0, children: { expired: null }, facts: []
  };
  return { schema: 2, source: "model", root: nodeId, cards: {}, nodes: { [nodeId]: node } };
}

// Typed notes ("Tell it something", and the reason given when a card is turned down). Whatever the source, they
// are trimmed to the same shape: { t (ms), text, kind: note | reason, about (option id or null) }.
const NOTE_MAX = 1000;
function cleanNotes(list, max) {
  const out = [];
  for (const n of Array.isArray(list) ? list : []) {
    if (!n || typeof n !== "object") { continue; }
    const text = clean(n.text, NOTE_MAX), t = Number(n.t);
    if (!text || !Number.isFinite(t) || t <= 0) { continue; }
    out.push({ t: Math.round(t), text, kind: n.kind === "reason" ? "reason" : "note", about: clean(n.about, 64) || null });
    if (out.length >= max) { break; }
  }
  return out;
}

// Request validation: everything the phone sends is checked and trimmed before it reaches a prompt.
function cleanRequest(b) {
  if (!b || typeof b !== "object") { return { error: "body must be an object" }; }
  if (typeof b.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.day)) { return { error: "day must be YYYY-MM-DD" }; }
  if (typeof b.now !== "string" || !HHMM.test(b.now)) { return { error: "now must be HH:MM" }; }
  const c = b.context && typeof b.context === "object" ? b.context : {};
  const cal = [];
  for (const e of Array.isArray(c.calendar) ? c.calendar.slice(0, 30) : []) {
    // An event the phone could not give a usable start and end for (all-day, overnight) is skipped, not an error.
    if (!e || !HHMM.test(e.start || "") || !HHMM.test(e.end || "") || mins(e.end) <= mins(e.start)) { continue; }
    cal.push({ start: e.start, end: e.end, title: clean(e.title, 80) });
  }
  const weather = [];
  for (const w of Array.isArray(c.weather) ? c.weather.slice(0, 12) : []) {
    if (w && HHMM.test(w.from || "") && HHMM.test(w.to || "")) { weather.push({ from: w.from, to: w.to, sky: clean(w.sky, 20) }); }
  }
  const list = (a, n, m) => (Array.isArray(a) ? a : []).slice(0, n).map((x) => clean(typeof x === "string" ? x : x && x.label, m)).filter(Boolean);
  const today = [];
  for (const t of Array.isArray(b.today) ? b.today.slice(-40) : []) {
    if (!t || typeof t !== "object") { continue; }
    const o = { t: HHMM.test(t.t || "") ? t.t : null };
    if (t.picked && typeof t.picked === "object") { o.picked = { label: clean(t.picked.label, LIMITS.label), option: clean(t.picked.option, 64) || null }; if (!o.picked.label) { delete o.picked; } }
    if (Array.isArray(t.declined)) {
      o.declined = t.declined.slice(0, 8).map((d) => ({ label: clean(d && d.label, LIMITS.label), option: clean(d && d.option, 64) || null, reason: clean(d && d.reason, 80) || null })).filter((d) => d.label);
    }
    today.push(o);
  }
  // The broad choices already made on the way down to this screen, oldest first.
  const path = (Array.isArray(b.path) ? b.path.slice(0, 6) : []).map((x) => clean(typeof x === "string" ? x : x && x.label, LIMITS.label)).filter(Boolean);
  const buffer = b.buffer_min == null ? LIMITS.defaultBuffer : Number(b.buffer_min);
  if (!(buffer >= 0 && buffer <= 60)) { return { error: "buffer_min must be 0 to 60" }; }
  return {
    req: {
      path, notes: cleanNotes(b.notes, 20), day_mode: clean(b.day_mode, 40) || null,
      day: b.day, now: b.now, buffer: Math.round(buffer), energy: ["low", "normal", "high"].indexOf(b.energy) === -1 ? null : b.energy,
      context: {
        place: clean(c.place && (c.place.band || c.place), 60) || null, sunrise: HHMM.test(c.sunrise || "") ? c.sunrise : null, sunset: HHMM.test(c.sunset || "") ? c.sunset : null,
        moon: c.moon && typeof c.moon === "object" ? { phase: clean(c.moon.phase, 30), sign: clean(c.moon.sign, 20) } : null, weather, calendar: cal
      },
      lenses: (Array.isArray(b.lenses) ? b.lenses.slice(0, 20) : []).map((l) => ({ name: clean(l && l.name, 30), state: clean(l && String(l.state), 60), note: clean(l && l.note, 120) || null })).filter((l) => l.name),
      today,
      recent: { shown: list(b.recent && b.recent.shown, 60, LIMITS.label), picked: list(b.recent && b.recent.picked, 40, LIMITS.label), declined: list(b.recent && b.recent.declined, 40, LIMITS.label) }
    }
  };
}

// Labels and bank ids already picked or declined today. These never come back today.
function bannedToday(req) {
  const s = new Set();
  for (const t of req.today) {
    if (t.picked) { s.add(norm(t.picked.label)); if (t.picked.option) { s.add("bank:" + t.picked.option); } }
    for (const d of t.declined || []) { s.add(norm(d.label)); if (d.option) { s.add("bank:" + d.option); } }
  }
  return s;
}

// Labels of cards turned down or swapped out in the 90 minutes before `now` (HH:MM). Used for categories only: they may
// come back later in the day, but not straight after being refused.
function recentlyDeclined(req, minutes) {
  const s = new Set(), now = mins(req.now);
  for (const t of req.today) {
    if (!t.t || !t.declined) { continue; }
    const at = mins(t.t);
    if (at <= now && now - at <= (minutes || 90)) { for (const d of t.declined) { s.add(norm(d.label)); } }
  }
  return s;
}

module.exports = { recentlyDeclined, quietBundle, cleanNotes, NOTE_MAX, build, cleanRequest, bannedToday, freeMinutes, fit, clean, frag, sent, norm, flagged, mins, hhmm, KINDS, LIMITS };
