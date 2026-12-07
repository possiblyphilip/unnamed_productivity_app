"use strict";
// The person's history as the model reads it (SERVER.md, "History"). Three kinds of stored item feed it:
//   SCREEN#<t>#<root id>  every card of a screen the model wrote, saved when it was written (screenItem)
//   IMP#<t0>#<id>         what the phone says happened to each set of cards (written by POST /v1/log)
//   HISTSUM               a rolling count of everything older than the detail window (foldSummary)
// Nothing here talks to the store; app.js reads the items and passes them in, so each step can be tested alone.
const S = require("./screen");

const DETAIL_MS = 36 * 3600 * 1000;      // how far back the prompt gets screen by screen
const LINES_MAX_CHARS = 4000;            // the most the detail block may take of the prompt
const SUMMARY_MAX_CHARS = 1800;
const FOLD_MAX = 2000;                   // impressions folded into the summary per request, oldest first
const KEEP_LABELS = 150;                 // distinct labels kept in each count map of the summary
const GLANCE_MS = 3000;                  // a screen looked at for less than this, with nothing done, says little
const SEEN_MS = 1000;                    // a card in view for at least this long counts as seen, when the phone reports it
const SCREEN_LEAD_MS = 24 * 3600 * 1000; // a screen may be walked into hours after it was written

// "2026-11-28 14:05" in the person's own time zone.
function stamp(t, tz) {
  try { return new Date(t).toLocaleString("sv-SE", { timeZone: tz || "UTC" }).slice(0, 16); } catch (e) { return new Date(t).toISOString().slice(0, 16); }
}

// The screen as stored: only what is needed to say later what a card was. Card text, steps and the reasons stay out.
// extra.path: the choices that led to this screen (from the request). extra.meta: what produced it (server/next.js).
// Each node keeps `ch`: card id -> the node that card opens or leads to, so the tree needs no guessing from pick order.
function screenItem(user, bundle, t, extra) {
  const nodes = {}, cards = {}, x = extra || {};
  for (const nid of Object.keys(bundle.nodes)) {
    const n = bundle.nodes[nid], ch = {};
    for (const link of Object.keys(n.children || {})) {
      if (/^picked:/.test(link) && n.children[link]) { ch[link.slice(7)] = n.children[link]; }
    }
    nodes[nid] = Object.keys(ch).length ? { w: n.window, c: n.cards, ch } : { w: n.window, c: n.cards };
  }
  for (const cid of Object.keys(bundle.cards)) {
    const c = bundle.cards[cid], tg = c.tags || {};
    cards[cid] = { l: c.label, d: c.duration_min, k: tg.kind || null, g: tg.goal || null, o: /^(gen|added):/.test(c.option || "") ? null : c.option, c: c.opens ? 1 : 0 };
  }
  const item = { pk: "USER#" + user, sk: "SCREEN#" + String(Math.floor(t)).padStart(13, "0") + "#" + bundle.root, t, root: bundle.root, nodes, cards };
  if (Array.isArray(x.path)) { item.path = x.path.map((l) => String(l).slice(0, 60)).slice(0, 6); }
  if (x.meta && typeof x.meta === "object") { item.meta = x.meta; }
  return item;
}

// card id -> { l, d, k, g, o } across every stored screen given (a later screen wins for the same id).
function cardIndex(screens) {
  const idx = {};
  for (const s of (screens || []).slice().sort((a, b) => a.t - b.t)) { Object.assign(idx, s.cards || {}); }
  return idx;
}

// One entry per impression the person did something with or looked at, in time order. labelOf(cardId, option) gives a card's
// name or null. Impressions made in test mode, and ones glanced at with nothing done, are left out (glanced is counted).
function entries(imps, idx, bankLabel) {
  const out = []; let glanced = 0;
  const labelOf = (cid, opt) => (idx[cid] && idx[cid].l) || (opt && bankLabel && bankLabel[opt]) || null;
  for (const r of (imps || []).slice().sort((a, b) => a.t0 - b.t0)) {
    if (!r || r.source === "test" || !Array.isArray(r.cards)) { continue; }
    const ev = Array.isArray(r.events) ? r.events : [];
    const dwell = (r.views || []).reduce((s, v) => s + Math.max(0, (v[1] || 0) - (v[0] || 0)), 0);
    const pickEv = ev.find((e) => e.type === "tap" || e.type === "swipe_right");
    const nowEv = ev.find((e) => e.type === "now");
    const decl = new Set(ev.filter((e) => e.type === "swipe_left" || (e.type === "reject_reason" && e.reason !== "replaced")).map((e) => e.card).filter(Boolean));
    const repl = new Set();
    // A carousel step: a card that went out and was brought back is not swapped out; it was only viewed.
    ev.filter((e) => e.type === "replace").forEach((e) => { (e.out || []).forEach((c) => repl.add(c)); (e.in || []).forEach((c) => repl.delete(c)); });
    ev.filter((e) => e.type === "reject_reason" && e.reason === "replaced" && e.card).forEach((e) => repl.add(e.card));
    if (!pickEv && !nowEv && !decl.size && !repl.size && dwell < GLANCE_MS) { glanced++; continue; }
    const byCard = {}; r.cards.forEach((c) => { byCard[c.card] = c; });
    const name = (cid) => labelOf(cid, byCard[cid] && byCard[cid].option);
    const lab = (set) => [...set].map(name).filter(Boolean);
    const e = { t: r.t0, day: r.day || null, dwell };
    if (pickEv) {
      const m = idx[pickEv.card] || {}, l = name(pickEv.card);
      e.picked = { card: pickEv.card, category: !!m.c, label: l, option: pickEv.option || m.o || null, dur: m.d || null, kind: m.k || null, at: pickEv.t || r.t0 };
    }
    if (nowEv) { e.now = { text: S.clean(nowEv.text, 80) || null, at: nowEv.t || r.t0 }; }
    e.declined = lab(decl); e.replaced = lab(repl);
    const acted = new Set([...(pickEv ? [pickEv.card] : []), ...decl, ...repl]);
    // Passed over means it was in front of them: on screen and, when the phone says how long (`ms`), looked at for a moment.
    // A card the phone says was never in view (below the edge) is not passed over, only not reached.
    const seen = (c) => c.onScreen && (c.ms === undefined || (c.seenAt && c.ms >= SEEN_MS));
    e.ignored = r.cards.filter((c) => seen(c) && !acted.has(c.card)).map((c) => name(c.card)).filter(Boolean);
    e.unnamed = r.cards.filter((c) => seen(c) && !name(c.card)).length;
    e.below = r.cards.filter((c) => !seen(c)).length;
    out.push(e);
  }
  out.glanced = glanced;
  return out;
}

// What came of each pick, read from the clock: when the next thing was picked (or typed in as "what I am doing now")
// against the minutes the card said it takes. It is a reading, not a report: nothing in the app says "done".
function withOutcomes(list) {
  const acts = [];
  list.forEach((e) => { if (e.picked && !e.picked.category) { acts.push(e.picked.at); } if (e.now) { acts.push(e.now.at); } });
  acts.sort((a, b) => a - b);
  list.forEach((e) => {
    if (!e.picked || e.picked.category || !e.picked.dur) { return; }
    const next = acts.find((a) => a > e.picked.at);
    if (next === undefined) { return; }
    const gap = Math.round((next - e.picked.at) / 60000);
    if (gap < 0.8 * e.picked.dur) { e.picked.outcome = "moved on after about " + Math.max(1, gap) + " of " + e.picked.dur + " min"; }
    else if (gap <= e.picked.dur + 30) { e.picked.outcome = "gave it its time"; }
  });
  return list;
}

const list = (a, n) => a.slice(0, n).map((x) => '"' + x + '"').join(", ") + (a.length > n ? " and " + (a.length - n) + " more" : "");

function lineOf(e, tz) {
  const bits = [];
  if (e.picked && e.picked.category) { bits.push("opened the direction " + (e.picked.label ? '"' + e.picked.label + '"' : "a card no longer on record")); }
  else if (e.picked) {
    bits.push("picked " + (e.picked.label ? '"' + e.picked.label + '"' : "a card no longer on record") + (e.picked.dur || e.picked.kind ? " (" + [e.picked.dur ? e.picked.dur + " min" : null, e.picked.kind].filter(Boolean).join(", ") + ")" : "") + (e.picked.outcome ? ", " + e.picked.outcome : ""));
  }
  if (e.now) { bits.push("said they were doing" + (e.now.text ? ': "' + e.now.text + '"' : " something of their own")); }
  if (e.declined.length) { bits.push("turned down " + list(e.declined, 4)); }
  if (e.replaced.length) { bits.push("swapped out " + list(e.replaced, 4)); }
  if (e.ignored.length) { bits.push((e.picked || e.now ? "passed over " : "looked and left ") + list(e.ignored, 6)); }
  if (!bits.length) { bits.push("looked at a screen and left it" + (e.unnamed ? " (" + e.unnamed + " cards not on record)" : "")); }
  return stamp(e.t, tz) + " " + bits.join("; ");
}

// The detail block: one line per screen, oldest first, trimmed from the old end to fit.
function detailLines(list_, tz) {
  const lines = list_.map((e) => lineOf(e, tz));
  while (lines.length > 1 && lines.join("\n").length > LINES_MAX_CHARS) { lines.shift(); }
  return lines;
}

// Cards that were in front of the person on several screens today and were never picked, opened, turned down or
// swapped out. One pass is nothing; the same card passed over again and again is the person saying "not now" (or "already
// done") without a word, and the model cannot count that from separate lines. Each label counts once per screen.
const PASSED_MIN = 2;      // screens a card must have been passed over on, today, before it is listed
const PASSED_MAX = 8;      // the most labels listed
function passedToday(list_, day, tz) {
  const key = (l) => S.norm(l);
  const used = new Set(), n = {}, last = {}, name = {};
  for (const e of list_) {
    if (e.day !== day) { continue; }
    if (e.picked && e.picked.label) { used.add(key(e.picked.label)); }
    e.declined.concat(e.replaced).forEach((l) => used.add(key(l)));
    new Set(e.ignored.map(key)).forEach((k) => { n[k] = (n[k] || 0) + 1; last[k] = e.t; });
    e.ignored.forEach((l) => { name[key(l)] = l; });
  }
  return Object.keys(n).filter((k) => k && n[k] >= PASSED_MIN && !used.has(k))
    .sort((a, b) => n[b] - n[a] || last[b] - last[a]).slice(0, PASSED_MAX)
    .map((k) => ({ card: name[k], passed_over_screens: n[k], last_at: stamp(last[k], tz).slice(11, 16) }));
}

// ---- the admin tree: what was shown, in what order, and what came of it (admin.js get-tree) ----
// What happened to each card of one impression: picked, opened (a category picked), turned down, swapped out, passed
// over (on screen, nothing done) or below (never scrolled to).
function cardFates(r) {
  const ev = Array.isArray(r.events) ? r.events : [], fate = {};
  (r.cards || []).forEach((c) => { fate[c.card] = c.onScreen === false ? "below" : "passed"; });
  ev.forEach((e) => {
    if (!e.card || !(e.card in fate)) { return; }
    if (e.type === "tap" || e.type === "swipe_right") { fate[e.card] = "picked"; }
    else if (e.type === "swipe_left" || (e.type === "reject_reason" && e.reason !== "replaced")) { if (fate[e.card] !== "picked") { fate[e.card] = "turned down"; } }
    else if (e.type === "reject_reason" && e.reason === "replaced") { if (fate[e.card] !== "picked") { fate[e.card] = "swapped out"; } }
  });
  const away = new Set();
  ev.filter((e) => e.type === "replace").forEach((e) => { (e.out || []).forEach((c) => away.add(c)); (e.in || []).forEach((c) => away.delete(c)); });
  away.forEach((c) => { if (c in fate && fate[c] !== "picked") { fate[c] = "swapped out"; } });
  return fate;
}

// Screens (saved items) and impressions for one stretch of time, as a list of trees, oldest first. Each node says which
// impressions showed it and what its cards came to. Exact links come from `ch`; a node whose screen has none gets links
// inferred from pick order (the next screen shown after a pick) and is marked inferred.
function treeOf(screens, imps) {
  const live = (imps || []).filter((r) => r && r.source !== "test" && Array.isArray(r.cards)).sort((a, b) => a.t0 - b.t0);
  const out = [];
  for (const sc of (screens || []).slice().sort((a, b) => a.t - b.t)) {
    const nodeIds = Object.keys(sc.nodes || {});
    const mine = live.filter((r) => nodeIds.indexOf(r.node) !== -1);
    const exact = nodeIds.some((n) => sc.nodes[n].ch);
    const link = {}, inferred = {};
    nodeIds.forEach((n) => { link[n] = Object.assign({}, sc.nodes[n].ch || {}); });
    if (!exact) {
      const taken = new Set([sc.root]);
      mine.forEach((r, i) => {
        const pick = (r.events || []).find((e) => e.type === "tap" || e.type === "swipe_right");
        if (!pick) { return; }
        const nxt = mine.slice(i + 1).find((q) => q.node !== r.node && !taken.has(q.node));
        if (nxt && !link[r.node][pick.card]) { link[r.node][pick.card] = nxt.node; inferred[r.node + ">" + pick.card] = true; taken.add(nxt.node); }
      });
    }
    const seen = new Set();
    const build = (nid) => {
      if (!sc.nodes[nid] || seen.has(nid)) { return null; }
      seen.add(nid);
      const shown = mine.filter((r) => r.node === nid), fate = {};
      shown.forEach((r) => { const f = cardFates(r); Object.keys(f).forEach((c) => { const rank = { picked: 4, "turned down": 3, "swapped out": 3, passed: 2, below: 1 }; if (!fate[c] || rank[f[c]] > rank[fate[c]]) { fate[c] = f[c]; } }); });
      const dwell = shown.reduce((t, r) => t + (r.views || []).reduce((a, v) => a + Math.max(0, (v[1] || 0) - (v[0] || 0)), 0), 0);
      return {
        id: nid, window: sc.nodes[nid].w, shown: shown.length, t0: shown.length ? shown[0].t0 : null, visit: shown.length ? shown[0].visit || null : null, dwell,
        cards: (sc.nodes[nid].c || []).map((cid) => {
          const m = (sc.cards || {})[cid] || {};
          const kid = link[nid][cid] || null;
          return { id: cid, label: m.l || null, min: m.d || 0, category: !!m.c, fate: shown.length ? (fate[cid] || "not shown") : "not shown", child: kid ? build(kid) : null, inferred: !!(kid && inferred[nid + ">" + cid]) };
        })
      };
    };
    out.push({ t: sc.t, root: sc.root, path: sc.path || [], meta: sc.meta || null, exact, tree: build(sc.root) });
  }
  return out;
}

// The trees as indented text.
function renderTree(trees, tz) {
  const lines = [];
  const walk = (n, ind) => {
    if (!n) { return; }
    const pad = "  ".repeat(ind);
    lines.push(pad + "screen " + (n.window ? n.window.join("-") : "") + (n.shown ? ", shown " + n.shown + "x" + (n.t0 ? " from " + stamp(n.t0, tz).slice(11, 16) : "") + ", " + Math.round(n.dwell / 1000) + " s looked at" : ", never shown"));
    for (const c of n.cards) {
      lines.push(pad + "  - " + (c.label || c.id) + (c.category ? " [direction]" : c.min ? " (" + c.min + " min)" : "") + ": " + c.fate + (c.inferred ? " (inferred)" : ""));
      if (c.child) { walk(c.child, ind + 2); }
    }
  };
  for (const t of trees) {
    const m = t.meta;
    lines.push(stamp(t.t, tz).slice(11, 16) + " " + (t.path.length ? "after " + t.path.join(" > ") : "start of a stretch") + " | " +
      (m ? [m.src, "attempts " + m.attempts, m.flagged != null ? m.flagged + " flagged" : null, "rules " + m.rules, m.model, "history " + m.history_lines + " lines, " + m.passed_count + " passed, summary " + m.summary_chars + " chars"].filter(Boolean).join(", ") : "source not recorded") + (t.exact ? "" : " | links inferred"));
    walk(t.tree, 1);
  }
  return lines.join("\n");
}

// Events for today that the phone did not send (its storage was cleared, or a second device), shaped like `today` in
// the request, so "already picked or declined today" holds whichever device asked.
function todayEvents(list_, day, tz) {
  const out = [];
  for (const e of list_) {
    if (e.day !== day || ((!e.picked || e.picked.category) && !e.declined.length)) { continue; }
    const hm = stamp(e.t, tz).slice(11, 16);
    const ev = { t: /^\d{2}:\d{2}$/.test(hm) ? hm : null };
    if (e.picked && !e.picked.category && e.picked.label) { ev.picked = { label: e.picked.label, option: e.picked.option }; }
    if (e.declined.length) { ev.declined = e.declined.map((l) => ({ label: l, option: null, reason: null })); }
    if (ev.picked || ev.declined) { out.push(ev); }
  }
  return out;
}

// ---- the rolling summary of everything older than the detail window ----
function emptySummary(since) { return { since: since || 0, upto: 0, n: 0, first: null, days: {}, picked: {}, opened: {}, passed: {}, declined: {}, kinds: {}, hours: new Array(24).fill(0) }; }

function bump(map, label, t) { const m = map[label] = map[label] || { n: 0, last: 0 }; m.n++; m.last = Math.max(m.last, t); }
function prune(map) {
  const keys = Object.keys(map);
  if (keys.length <= KEEP_LABELS) { return; }
  keys.sort((a, b) => map[b].n - map[a].n || map[b].last - map[a].last).slice(KEEP_LABELS).forEach((k) => { delete map[k]; });
}

// Adds entries (all older than the detail window) to the summary. Run each impression into it once: `upto` is the
// start time of the last one folded, and anything at or before it is skipped.
function foldSummary(sum, list_, tz) {
  const s = sum && sum.upto !== undefined ? sum : emptySummary(0);
  for (const e of list_) {
    if (e.t <= s.upto) { continue; }
    s.n++; s.upto = e.t; s.first = s.first || e.t;
    const day = stamp(e.t, tz).slice(0, 10); s.days[day] = 1;
    s.opened = s.opened || {};
    if (e.picked && e.picked.category && e.picked.label) { bump(s.opened, e.picked.label, e.t); }
    if (e.picked && !e.picked.category) {
      if (e.picked.label) { bump(s.picked, e.picked.label, e.t); }
      if (e.picked.kind) { s.kinds[e.picked.kind] = (s.kinds[e.picked.kind] || 0) + 1; }
      s.hours[Number(stamp(e.t, tz).slice(11, 13)) || 0]++;
    }
    e.ignored.forEach((l) => bump(s.passed, l, e.t));
    e.declined.concat(e.replaced).forEach((l) => bump(s.declined, l, e.t));
  }
  prune(s.picked); prune(s.opened); prune(s.passed); prune(s.declined);
  return s;
}

function renderSummary(s, tz) {
  if (!s || !s.n) { return ""; }
  const top = (map, n, f) => Object.keys(map).filter(f || (() => true)).sort((a, b) => map[b].n - map[a].n || map[b].last - map[a].last).slice(0, n);
  const parts = ["Before that: " + s.n + " screens acted on or looked at over " + Object.keys(s.days).length + " days, from " + stamp(s.first, tz).slice(0, 10) + " to " + stamp(s.upto, tz).slice(0, 10) + "."];
  const p = top(s.picked, 15);
  if (p.length) { parts.push("Picked most: " + p.map((l) => l + " x" + s.picked[l].n + " (last " + stamp(s.picked[l].last, tz).slice(0, 10) + ")").join(", ") + "."); }
  const op = top(s.opened || {}, 12);
  if (op.length) { parts.push("Broad directions opened most: " + op.map((l) => l + " x" + s.opened[l].n).join(", ") + "."); }
  const ig = top(s.passed, 12, (l) => s.passed[l].n >= 3 && !s.picked[l]);
  if (ig.length) { parts.push("Shown several times and never picked: " + ig.map((l) => l + " x" + s.passed[l].n).join(", ") + "."); }
  const dc = top(s.declined, 10);
  if (dc.length) { parts.push("Turned down or swapped out most: " + dc.map((l) => l + " x" + s.declined[l].n).join(", ") + "."); }
  const total = Object.keys(s.kinds).reduce((a, k) => a + s.kinds[k], 0);
  if (total) { parts.push("Kinds picked: " + Object.keys(s.kinds).sort((a, b) => s.kinds[b] - s.kinds[a]).map((k) => k + " " + Math.round(100 * s.kinds[k] / total) + "%").join(", ") + "."); }
  const hot = s.hours.map((n, h) => [h, n]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => String(x[0]).padStart(2, "0") + ":00").sort();
  if (hot.length) { parts.push("Busiest pick hours: " + hot.join(", ") + "."); }
  return parts.join(" ").slice(0, SUMMARY_MAX_CHARS);
}

module.exports = { DETAIL_MS, FOLD_MAX, SCREEN_LEAD_MS, screenItem, cardIndex, entries, withOutcomes, detailLines, passedToday, todayEvents, cardFates, treeOf, renderTree, emptySummary, foldSummary, renderSummary, stamp };
