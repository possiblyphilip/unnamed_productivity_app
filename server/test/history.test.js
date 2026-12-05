"use strict";
const test = require("node:test");
const assert = require("node:assert");
const H = require("../history");
const { makeHandler, hash } = require("../app");

const MIN = 60000, HOUR = 3600000;
const T0 = Date.parse("2026-12-03T17:00:00Z"); // 09:00 in Los Angeles

function memStore(withRange) {
  const m = new Map();
  const k = (pk, sk) => pk + "|" + sk;
  const s = {
    m,
    async get(pk, sk) { return m.get(k(pk, sk)) || null; },
    async put(i) { m.set(k(i.pk, i.sk), i); },
    async del(pk, sk) { m.delete(k(pk, sk)); },
    async putMany(items) { items.forEach((i) => m.set(k(i.pk, i.sk), i)); },
    async query(pk, prefix) { return [...m.values()].filter((i) => i.pk === pk && i.sk.startsWith(prefix)).sort((a, b) => (a.sk < b.sk ? -1 : 1)); },
    async update(pk, sk, f) { Object.assign(m.get(k(pk, sk)), f); }
  };
  if (withRange) { s.range = async (pk, a, b) => [...m.values()].filter((i) => i.pk === pk && i.sk >= a && i.sk <= b).sort((x, y) => (x.sk < y.sk ? -1 : 1)); }
  return s;
}

const bundle = (labels, root) => {
  const cards = {}, ids = [];
  labels.forEach((l, i) => { const id = "c" + root + i; ids.push(id); cards[id] = { id, option: "gen:" + id, label: l, duration_min: 15 + i, tags: { kind: "variation", goal: "move" } }; });
  return { root: "n" + root, cards, nodes: { ["n" + root]: { id: "n" + root, window: ["09:00", "09:30"], cards: ids } } };
};
const imp = (id, t0, cards, events, extra) => Object.assign({
  id, node: "n1", t0, t1: t0 + 20000, day: "2026-12-03", source: "live", outcome: "picked", views: [[t0, t0 + 20000]],
  cards: cards.map((c, i) => ({ card: c, option: "gen:" + c, pos: i, onScreen: true })), events: events || []
}, extra || {});

test("a pick resolves to the card on the saved screen, with what was passed over and what came of it", () => {
  const b = bundle(["Stretch by the window", "Write one email", "Walk"], 1);
  const idx = H.cardIndex([H.screenItem("kyra", b, T0)]);
  const imps = [
    imp("a", T0 + MIN, ["c10", "c11", "c12"], [{ t: T0 + 2 * MIN, type: "tap", card: "c10" }]),
    imp("b", T0 + 3 * MIN, ["c11", "c12"], [{ t: T0 + 4 * MIN, type: "tap", card: "c11" }])
  ];
  const list = H.withOutcomes(H.entries(imps, idx, {}));
  assert.equal(list[0].picked.label, "Stretch by the window");
  assert.deepEqual(list[0].ignored, ["Write one email", "Walk"]);
  assert.match(list[0].picked.outcome, /moved on after about 2 of 15 min/);
  const lines = H.detailLines(list, "America/Los_Angeles");
  assert.match(lines[0], /^2026-12-03 09:01 picked "Stretch by the window" \(15 min, variation\), moved on after about 2 of 15 min; passed over "Write one email", "Walk"$/);
});

test("a screen that was never saved falls back to the bank's name, then to saying so", () => {
  const imps = [imp("a", T0, ["g1", "g2"], [{ t: T0 + 1000, type: "tap", card: "g1" }], { cards: [{ card: "g1", option: "walk", onScreen: true }, { card: "g2", option: "gen:g2", onScreen: true }] })];
  const list = H.entries(imps, {}, { walk: "Walk round the block" });
  assert.equal(list[0].picked.label, "Walk round the block");
  assert.deepEqual(list[0].ignored, []);
  assert.equal(list[0].unnamed, 1);
  const none = H.entries([imp("b", T0, ["g2"], [{ t: T0 + 1000, type: "tap", card: "g2" }])], {}, {});
  assert.equal(none[0].picked.label, null);
  assert.match(H.detailLines(none, "UTC")[0], /a card no longer on record/);
});

test("test-mode and glanced screens are left out; declined and swapped cards are named", () => {
  const idx = H.cardIndex([H.screenItem("kyra", bundle(["A", "B", "C"], 2), T0)]);
  const imps = [
    imp("t", T0, ["c20"], [{ t: T0, type: "tap", card: "c20" }], { source: "test" }),
    imp("g", T0 + MIN, ["c20"], [], { views: [[T0, T0 + 500]] }),
    imp("d", T0 + 2 * MIN, ["c20", "c21", "c22"], [{ t: T0, type: "swipe_left", card: "c20" }, { t: T0, type: "replace", out: ["c21"] }], { outcome: "expired" })
  ];
  const list = H.entries(imps, idx, {});
  assert.equal(list.length, 1);
  assert.equal(list.glanced, 1);
  assert.deepEqual(list[0].declined, ["A"]);
  assert.deepEqual(list[0].replaced, ["B"]);
  assert.deepEqual(list[0].ignored, ["C"]);
});

// ---- through the handler ----
const TOKEN = "t".repeat(43);
const reply = (labels) => JSON.stringify({ title: "Now", cards: labels.map((l) => ({ text: l + " now", label: l, duration_min: 15, kind: "variation", source: "invented", why: "It suits the moment." })) });
async function setup(opts) {
  const o = opts || {};
  const s = memStore(o.range);
  await s.put({ pk: "USER#kyra", sk: "PROFILE", name: "kyra", profile_version: 1, tz: "America/Los_Angeles", history_since: o.since });
  await s.put({ pk: "DEVICE#" + hash(TOKEN), sk: "DEVICE", user: "kyra" });
  const prompts = [], systems = []; let nowMs = o.now || T0, replies = [];
  const llm = async (a) => {
    if (a.schema && a.schema.properties && a.schema.properties.checks) { return { text: JSON.stringify({ checks: [] }), usage: { in: 1, out: 1 } }; }
    prompts.push(a.prompt); systems.push(a.system || ""); return { text: replies.shift() || reply(["Fresh thing"]), usage: { in: 1, out: 1 } };
  };
  const h = makeHandler({ store: s, llm, log: () => {}, now: () => nowMs, broadFirst: false });
  const call = (method, path, body) => h({ requestContext: { http: { method, path } }, headers: { Authorization: "Bearer " + TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
  const next = (b) => call("POST", "/v1/next", Object.assign({ day: "2026-12-03", now: "09:00", context: { calendar: [] } }, b));
  return { s, call, next, prompts, systems, setNow: (t) => { nowMs = t; }, reply: (...r) => { replies = r; } };
}
const dayOf = (p) => JSON.parse(p.slice(p.indexOf("THE DAY\n") + 8, p.indexOf("\n\nWrite the screen")));

for (const withRange of [true, false]) {
  test("yesterday's pick shows up by name with the phone's storage cleared (store " + (withRange ? "with" : "without") + " range)", async () => {
    const x = await setup({ range: withRange, now: T0 - 24 * HOUR });
    x.reply(reply(["Stretch by the window", "Write one email", "Walk"]));
    const r1 = await x.next({ now: "09:00" });
    assert.equal(r1.statusCode, 200);
    const sent = JSON.parse(r1.body), ids = sent.nodes[sent.root].cards;
    assert.equal([...x.s.m.keys()].filter((k) => k.includes("|SCREEN#")).length, 1);
    // The phone reports what it did, then a day goes by.
    const t = T0 - 24 * HOUR + MIN;
    await x.call("POST", "/v1/log", { impressions: [imp("a", t, ids, [{ t: t + 2000, type: "tap", card: ids[0] }], { day: "2026-12-02", cards: ids.map((c, i) => ({ card: c, option: "gen:" + c, pos: i, onScreen: true })) })] });
    x.setNow(T0);
    await x.next({ day: "2026-12-03", now: "09:00" }); // a request with no `today` and no `recent`
    const day = dayOf(x.prompts[x.prompts.length - 1]);
    assert.equal(day.history.length, 1);
    assert.match(day.history[0], /picked "Stretch by the window" \(15 min, variation\); passed over "Write one email", "Walk"$/);
    assert.equal(day.history_before_that, undefined);
  });
}

test("a pick made today is not offered again even when the phone does not say so", async () => {
  const x = await setup({ range: true });
  x.reply(reply(["Stretch by the window", "Write one email"]));
  const sent = JSON.parse((await x.next({})).body), ids = sent.nodes[sent.root].cards;
  await x.call("POST", "/v1/log", { impressions: [imp("a", T0 + MIN, ids, [{ t: T0 + MIN + 1000, type: "tap", card: ids[0] }])] });
  x.setNow(T0 + 20 * MIN);
  // The model tries the picked card again and a different one; only the different one survives.
  x.reply(reply(["Stretch by the window", "Tidy the desk"]));
  const r = await x.next({ now: "09:20" });
  const out = JSON.parse(r.body), labels = out.nodes[out.root].cards.map((c) => out.cards[c].label);
  assert.deepEqual(labels, ["Tidy the desk"]);
});

test("older screens are folded into the summary once, and the summary is what the prompt reads", async () => {
  const x = await setup({ range: true });
  const b = bundle(["Walk round the block", "Read a chapter"], 3);
  await x.s.put(H.screenItem("kyra", b, T0 - 10 * 24 * HOUR));
  const imps = [];
  for (let i = 0; i < 4; i++) { const t = T0 - (10 - i) * 24 * HOUR; imps.push(imp("o" + i, t, ["c30", "c31"], [{ t: t + 1000, type: "tap", card: "c30" }], { day: "x" })); }
  await x.call("POST", "/v1/log", { impressions: imps });
  await x.next({});
  const sum = x.s.m.get("USER#kyra|HISTSUM");
  assert.equal(sum.n, 4);
  assert.equal(sum.picked["Walk round the block"].n, 4);
  assert.equal(sum.passed["Read a chapter"].n, 4);
  await x.next({});
  assert.equal(x.s.m.get("USER#kyra|HISTSUM").n, 4, "a second request does not count them again");
  const day = dayOf(x.prompts[1]);
  assert.match(day.history_before_that, /Picked most: Walk round the block x4/);
  assert.match(day.history_before_that, /Shown several times and never picked: Read a chapter x4/);
  assert.equal(day.history, undefined);
});

test("history before the life-epoch date is not read, in detail or in the summary", async () => {
  const x = await setup({ range: true, since: T0 - 12 * HOUR });
  await x.s.put(H.screenItem("kyra", bundle(["Old thing", "New thing"], 4), T0 - 30 * HOUR));
  await x.call("POST", "/v1/log", { impressions: [
    imp("old", T0 - 30 * HOUR, ["c40"], [{ t: T0 - 30 * HOUR + 1000, type: "tap", card: "c40" }]),
    imp("new", T0 - 6 * HOUR, ["c41"], [{ t: T0 - 6 * HOUR + 1000, type: "tap", card: "c41" }])
  ] });
  await x.next({});
  const day = dayOf(x.prompts[0]);
  assert.equal(day.history.length, 1);
  assert.match(day.history[0], /New thing/);
  assert.doesNotMatch(JSON.stringify(day), /Old thing/);
});

test("if the history cannot be read the model still gets a screen", async () => {
  const x = await setup({ range: true });
  x.s.range = async () => { throw new Error("boom"); };
  assert.equal((await x.next({})).statusCode, 200);
  assert.equal(dayOf(x.prompts[0]).history, undefined);
});

test("opening a direction is navigation: it is not a pick for outcomes, today's list or the summary", () => {
  const b = bundle(["Something active", "Walk"], 5);
  b.cards.c50.opens = true;
  const idx = H.cardIndex([H.screenItem("kyra", b, T0)]);
  const imps = [
    imp("p", T0, ["c50"], [{ t: T0 + 1000, type: "tap", card: "c50" }]),
    imp("q", T0 + 2 * MIN, ["c51"], [{ t: T0 + 2 * MIN + 1000, type: "tap", card: "c51" }]),
    imp("r", T0 + 40 * MIN, ["c51"], [{ t: T0 + 40 * MIN + 1000, type: "tap", card: "c51" }])
  ];
  const list = H.withOutcomes(H.entries(imps, idx, {}));
  assert.equal(list[0].picked.category, true);
  assert.equal(list[1].picked.outcome, "gave it its time", "opening a direction 1 second earlier did not count as moving on");
  assert.match(H.detailLines(list, "UTC")[0], /opened the direction "Something active"/);
  assert.deepEqual(H.todayEvents(list.slice(0, 1), "2026-12-03", "UTC"), []);
  const sum = H.foldSummary(null, list, "UTC");
  assert.equal(sum.picked["Something active"], undefined);
  assert.equal(sum.opened["Something active"].n, 1, "directions are counted on their own");
  assert.match(H.renderSummary(sum, "UTC"), /Broad directions opened most: Something active x1/);
  assert.equal(H.foldSummary({ upto: 0, n: 0, first: null, days: {}, picked: {}, passed: {}, declined: {}, kinds: {}, hours: new Array(24).fill(0) }, list, "UTC").opened["Something active"].n, 1, "a summary stored before this existed still folds");
  assert.equal(sum.picked["Walk"].n, 2);
});

test("a card passed over on several screens today, and never picked, is listed with how often", () => {
  const b = bundle(["Breakfast", "Walk", "Portfolio", "Messages"], 2);
  const idx = H.cardIndex([H.screenItem("kyra", b, T0)]);
  // c20 Breakfast, c21 Walk, c22 Portfolio, c23 Messages
  const imps = [
    imp("a", T0 + MIN, ["c20", "c21", "c22"], [{ t: T0 + 2 * MIN, type: "tap", card: "c22" }]),
    imp("b", T0 + 4 * MIN, ["c20", "c21", "c23"], [{ t: T0 + 5 * MIN, type: "tap", card: "c21" }]),
    imp("c", T0 + 7 * MIN, ["c20", "c23"], [{ t: T0 + 8 * MIN, type: "swipe_left", card: "c23" }]),
    imp("d", T0 + 10 * MIN, ["c20"], [], { views: [[T0 + 10 * MIN, T0 + 10 * MIN + 500]] }) // glanced at: left out
  ];
  const list = H.entries(imps, idx, {});
  const out = H.passedToday(list, "2026-12-03", "America/Los_Angeles");
  assert.deepEqual(out, [{ card: "Breakfast", passed_over_screens: 3, last_at: "09:07" }]);
  // Walk and Portfolio were picked, Messages was turned down, and Walk/Messages were each passed over only once or twice.
  assert.deepEqual(H.passedToday(list, "2026-12-04", "UTC"), [], "another day starts clean");
});

test("one pass is not listed, and a card picked later in the day comes off the list", () => {
  const b = bundle(["Breakfast", "Walk"], 3);
  const idx = H.cardIndex([H.screenItem("kyra", b, T0)]);
  const once = H.entries([imp("a", T0 + MIN, ["c30", "c31"], [{ t: T0 + 2 * MIN, type: "tap", card: "c31" }])], idx, {});
  assert.deepEqual(H.passedToday(once, "2026-12-03", "UTC"), []);
  const imps = [
    imp("a", T0 + MIN, ["c30", "c31"], [{ t: T0 + 2 * MIN, type: "tap", card: "c31" }]),
    imp("b", T0 + 4 * MIN, ["c30", "c31"], [{ t: T0 + 5 * MIN, type: "tap", card: "c31" }]),
    imp("c", T0 + 7 * MIN, ["c30"], [{ t: T0 + 8 * MIN, type: "tap", card: "c30" }])
  ];
  assert.deepEqual(H.passedToday(H.entries(imps, idx, {}), "2026-12-03", "UTC"), []);
});

test("the prompt carries the repeatedly passed cards, and the rule that says what to do with them", async () => {
  const x = await setup({ range: true });
  x.reply(reply(["Breakfast", "Walk", "Portfolio"]));
  const r1 = await x.next({ now: "09:00" });
  const sent = JSON.parse(r1.body), ids = sent.nodes[sent.root].cards;
  const evs = (card) => [{ t: T0 + 3000, type: "tap", card }];
  const mk = (id, t, pick) => imp(id, t, ids, evs(pick), { day: "2026-12-03", cards: ids.map((c, i) => ({ card: c, option: "gen:" + c, pos: i, onScreen: true })) });
  await x.call("POST", "/v1/log", { impressions: [mk("a", T0 + MIN, ids[1]), mk("b", T0 + 3 * MIN, ids[2])] });
  x.setNow(T0 + 6 * MIN);
  await x.next({ now: "09:06" });
  const p = x.prompts[x.prompts.length - 1];
  const day = dayOf(p);
  assert.deepEqual(day.repeatedly_passed_today, [{ card: "Breakfast", passed_over_screens: 2, last_at: "09:03" }]);
  assert.match(x.systems[x.systems.length - 1], /repeatedly_passed_today lists cards/);
});
