"use strict";
const test = require("node:test");
const assert = require("node:assert");
const S = require("../screen");
const { makeNext } = require("../next");
const { makeGemini } = require("../gemini");
const { makeHandler, hash } = require("../app");
const Model = require("../../js/model");

const bank = {
  options: [
    { id: "walk", text: "Walk round the block", dur: 20, kind: "routine" },
    { id: "stretch", text: "Stretch hips and hamstrings", dur: 15, kind: "routine" },
    { id: "therapy", text: "Therapy session notes", dur: 20, kind: "routine" },
    { id: "gone", text: "Retired thing", dur: 10, status: "retired" }
  ],
  profile: { goals: ["Move most days"] }
};
const card = (o) => Object.assign({ text: "Do a thing", label: "Thing", duration_min: 15, kind: "variation", source: "invented", why: "It is a good moment." }, o);
const screen = (cards, title) => ({ title: title || "Now", cards });
const body = (o) => Object.assign({ day: "2026-11-13", now: "11:30", context: { calendar: [{ start: "12:30", end: "13:30", title: "Appointment" }] } }, o);
// Writer calls take the replies in turn (the last one repeats). The self-check call is answered separately:
// f.review(args) returns its JSON, and by default every card makes sense. f.calls holds writer calls only.
const llmOf = (...replies) => {
  const calls = [], reviewCalls = [];
  const f = async (a) => {
    if (a.schema && a.schema.properties && a.schema.properties.checks) { reviewCalls.push(a); return { text: JSON.stringify(f.review ? f.review(a, reviewCalls.length) : { checks: [] }), usage: { in: 5, out: 5 } }; }
    calls.push(a);
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r instanceof Error) { throw r; }
    return { text: typeof r === "string" ? r : JSON.stringify(r), usage: { in: 10, out: 10 } };
  };
  f.calls = calls; f.reviewCalls = reviewCalls;
  return f;
};
const silent = () => {};
async function run(reply, b, bk) { const llm = llmOf(reply); const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank: bk === undefined ? bank : bk, body: body(b) }); return { r, llm }; }
const root = (r) => r.body.nodes[r.body.root];
const labels = (r, n) => (n || root(r)).cards.map((id) => r.body.cards[id].label);

test("free minutes: before an event, inside one, and with none left", () => {
  const cal = [{ start: "12:30", end: "13:30" }];
  assert.deepEqual(S.freeMinutes(690, cal), { free: 60, until: 750, during: false });
  assert.deepEqual(S.freeMinutes(765, cal), { free: 45, until: 810, during: true });
  assert.equal(S.freeMinutes(900, cal).until, 24 * 60 - 1);
});

test("time arithmetic: a card that does not fit is dropped, or swapped for its short version", async () => {
  // 11:30 with an event at 12:30: 60 free, 10 buffer, so 50 usable.
  const { r } = await run(screen([
    card({ label: "Fits", duration_min: 50 }),
    card({ label: "Too long", duration_min: 51 }),
    card({ label: "Shortened", duration_min: 90, short_version: { text: "Just ten minutes of it", duration_min: 20 } })
  ]));
  assert.equal(r.status, 200);
  assert.deepEqual(labels(r), ["Fits", "Shortened"]);
  const short = r.body.cards[root(r).cards[1]];
  assert.equal(short.duration_min, 20);
  assert.equal(short.text, "Just ten minutes of it");
});

test("a child screen is checked at the time the pick will have ended", async () => {
  // Picking a 40 minute card at 11:30 leaves 20 free at 12:10, so 10 usable.
  const parent = card({ label: "Long one", duration_min: 40 });
  parent.next = screen([card({ label: "Later 30", duration_min: 30 }), card({ label: "Later 8", duration_min: 8 })]);
  const { r } = await run(screen([parent]));
  const id = root(r).cards[0];
  const child = r.body.nodes[root(r).children["picked:" + id]];
  assert.deepEqual(labels(r, child), ["Later 8"]);
  assert.equal(child.window[0], "12:10");
});

test("already picked or declined today never comes back; no repeats on a screen", async () => {
  const { r } = await run(screen([
    card({ label: "Coffee", duration_min: 10 }),
    card({ label: "Walk", duration_min: 10, source: "bank:walk" }),
    card({ label: "Stretch again", duration_min: 10, source: "bank:stretch" }),
    card({ label: "Stretch again", duration_min: 10, source: "bank:stretch" }),
    card({ label: "Fresh", duration_min: 10 })
  ]), { today: [{ t: "09:00", picked: { label: "Coffee" } }, { t: "10:00", declined: [{ label: "Something", option: "walk" }] }] });
  assert.deepEqual(labels(r), ["Stretch again", "Fresh"]);
});

test("bank ids must exist and be active", async () => {
  const { r } = await run(screen([card({ label: "Ghost", source: "bank:nope" }), card({ label: "Retired", source: "bank:gone" }), card({ label: "Real", source: "bank:walk" })]));
  assert.deepEqual(labels(r), ["Real"]);
  assert.equal(r.body.cards[root(r).cards[0]].option, "walk");
});

test("no health claims, except words in the person's own bank text for that option", async () => {
  const { r } = await run(screen([
    card({ label: "Hormone reset", text: "Balance your hormones with a walk" }),
    card({ label: "Quiet", text: "Sit quietly", why: "This treats low mood." }),
    card({ label: "Lens", text: "Sit quietly", lens_note: "Your cycle needs rest." }),
    card({ label: "Notes", text: "Go over your therapy session notes", source: "bank:therapy" }),
    card({ label: "Other", text: "Book a therapy session", source: "bank:walk" })
  ]));
  assert.deepEqual(labels(r), ["Notes"]);
});

test("praise wording is dropped", async () => {
  const { r } = await run(screen([card({ label: "Nice", text: "Great job, do it" }), card({ label: "Plain", text: "Do it" })]));
  assert.deepEqual(labels(r), ["Plain"]);
});

test("output is built from a whitelist: markup stripped, unknown fields and model ids ignored, kind and counts forced", async () => {
  const cards = [];
  for (let i = 0; i < 6; i++) { cards.push(card({ label: "C" + i, duration_min: 10, id: "evil", opens: true, onclick: "x()", kind: i === 0 ? "bogus" : "routine" })); }
  cards[1].text = "<img src=x onerror=alert(1)> Tidy the desk\u0000";
  const { r } = await run(Object.assign(screen(cards, "<b>Now</b>"), { surprise: 1 }));
  const rn = root(r);
  assert.equal(rn.cards.length, 6);
  assert.equal(rn.show, 4);
  assert.equal(rn.title, "Now");
  assert.ok(!/[<>]/.test(JSON.stringify(r.body)));
  assert.equal(r.body.cards[rn.cards[0]].tags.kind, "variation");
  assert.equal(r.body.cards[rn.cards[1]].text, "Tidy the desk");
  const c = r.body.cards[rn.cards[0]];
  assert.deepEqual(Object.keys(c).sort(), ["duration_known", "duration_min", "id", "label", "lens_note", "opens", "option", "short_version", "signal", "steps", "tags", "text", "why"]);
  assert.equal(c.opens, false);
  assert.notEqual(c.id, "evil");
  assert.ok(!("surprise" in rn));
});

test("the bundle can be walked by js/model.js", async () => {
  const a = card({ label: "A", duration_min: 10 });
  a.next = screen([card({ label: "B", duration_min: 10 })]);
  const { r } = await run(screen([a]));
  const nodeId = r.body.root;
  const cur = Model.advance(r.body, {}, Model.mins("11:30"));
  assert.equal(cur.id, nodeId);
  const first = cur.cards[0];
  const next = Model.advance(r.body, { node: Model.childFor(cur.node, first) }, Model.mins("11:45"));
  assert.deepEqual(next.cards.map((c) => c.label), ["B"]);
  // Past the window the app finds no expired child: that is its cue to ask /v1/next again.
  assert.equal(Model.advance(r.body, {}, Model.mins("13:00")).id, null);
});

test("an unusable reply is retried once, with the reasons", async () => {
  const llm = llmOf(screen([card({ label: "Too long", duration_min: 200 })]), screen([card({ label: "Ok", duration_min: 10 })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  assert.equal(llm.calls.length, 2);
  assert.match(llm.calls[1].prompt, /rejected/);
  assert.match(llm.calls[1].prompt, /does not fit/);
  assert.deepEqual(labels(r), ["Ok"]);
});

test("invalid JSON twice with nothing in the bank gives no_valid_screen, a thrown error gives model_unavailable, and nothing personal is logged", async () => {
  const logs = [];
  const log = (o) => logs.push(JSON.stringify(o));
  let r = await makeNext({ llm: llmOf("not json", "{{"), log, broadFirst: false })({ bank: { options: [], profile: {} }, body: body({ context: { calendar: [{ start: "12:30", end: "13:30", title: "Private thing" }] } }) });
  assert.equal(r.status, 502); assert.equal(r.body.error, "no_valid_screen");
  r = await makeNext({ llm: llmOf(new Error("gemini 429 RESOURCE_EXHAUSTED")), log, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 502); assert.equal(r.body.error, "model_unavailable");
  assert.ok(logs.every((l) => !/Private thing|Walk round/.test(l)));
});

test("the prompt carries the free time, the bank and the day, and not retired options", async () => {
  const { llm } = await run(screen([card()]));
  const c = llm.calls[0];
  assert.match(c.prompt, /"free_minutes_now":60/);
  assert.match(c.system, /Walk round the block/);
  assert.ok(!/Retired thing/.test(c.system));
  assert.ok(c.schema.properties.cards.items.properties.next);
});

test("bad requests are refused before any model call", async () => {
  const llm = llmOf(screen([card()]));
  const next = makeNext({ llm, log: silent, broadFirst: false });
  for (const b of [null, { day: "x", now: "11:30" }, { day: "2026-11-13", now: "25:00" }, body({ buffer_min: 500 })]) {
    assert.equal((await next({ bank, body: b })).status, 400);
  }
  assert.equal(llm.calls.length, 0);
});

test("gemini adapter: key in a header not the URL, schema sent, usage read, errors carry no content", async () => {
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "{\"a\":1}" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 } }) }; };
  const g = makeGemini({ apiKey: "SECRETKEY", model: "m1", fetchFn: ok });
  const r = await g({ system: "sys", prompt: "hello", schema: { type: "object" } });
  assert.equal(r.text, "{\"a\":1}");
  assert.deepEqual(r.usage, { in: 5, out: 7, thoughts: 0, cached: 0 });
  assert.ok(!seen.url.includes("SECRETKEY"));
  assert.equal(seen.init.headers["x-goog-api-key"], "SECRETKEY");
  const sent = JSON.parse(seen.init.body);
  assert.equal(sent.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(sent.generationConfig.responseJsonSchema, { type: "object" });
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ error: { status: "INVALID_ARGUMENT", message: "echo of the private prompt" } }) });
  await assert.rejects(makeGemini({ apiKey: "k", model: "m", fetchFn: bad })({ system: "s", prompt: "p", schema: {} }), (e) => e.message === "gemini 400 INVALID_ARGUMENT");
  await assert.rejects(makeGemini({ model: "m", fetchFn: ok })({ system: "s", prompt: "p", schema: {} }), /key not set/);
});

const TOKEN = "t".repeat(43);
async function route(deps, b) {
  const s = new Map();
  const store = { async get(pk, sk) { return s.get(pk + "|" + sk) || null; }, async put(i) { s.set(i.pk + "|" + i.sk, i); }, async query() { return []; } };
  await store.put({ pk: "USER#kyra", sk: "PROFILE", name: "kyra", bank_version: 1 });
  await store.put({ pk: "USER#kyra", sk: "BANK#00000001", version: 1, bank });
  await store.put({ pk: "DEVICE#" + hash(TOKEN), sk: "DEVICE", user: "kyra" });
  const h = makeHandler(Object.assign({ store, broadFirst: false }, deps));
  return h({ requestContext: { http: { method: "POST", path: "/v1/next" } }, headers: { Authorization: "Bearer " + TOKEN }, body: JSON.stringify(b) });
}
test("POST /v1/next: 503 without a model, 200 with the stored bank, 400 on a bad request", async () => {
  assert.equal((await route({}, body())).statusCode, 503);
  const llm = llmOf(screen([card({ label: "Walk", source: "bank:walk", duration_min: 20 })]));
  const ok = await route({ llm, log: silent }, body());
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).source, "model");
  assert.match(llm.calls[0].system, /Walk round the block/);
  assert.equal((await route({ llm, log: silent }, { day: "no" })).statusCode, 400);
});

// ---- intake transcript and notes ----
const intakeText = "INTERVIEWER: What does a weekday look like?\nPERSON: I take Roger to the bus at 7:40 and I want to write most mornings.";
const noteAt = (t, text, o) => Object.assign({ t, text, kind: "note" }, o || {});

test("the intake transcript goes into the stable part of the prompt, before the bank, and notes into the day part", async () => {
  const llm = llmOf(screen([card()]));
  const t = Date.UTC(2026, 10, 13, 16, 5); // 08:05 in Los Angeles
  await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body(), intake: intakeText, notes: [noteAt(t, "My back is sore today.")], tz: "America/Los_Angeles" });
  const c = llm.calls[0];
  assert.ok(c.system.includes("write most mornings"));
  assert.ok(c.system.indexOf("INTAKE INTERVIEW") < c.system.indexOf("THE PERSON'S BANK"));
  assert.match(c.prompt, /^NOTES \(oldest first\):\n\[2026-11-13 08:05\] My back is sore today\./);
  assert.ok(!c.system.includes("back is sore"));
  assert.match(c.system, /note beats the interview/);
});

test("no transcript and no notes: neither section appears", async () => {
  const llm = llmOf(screen([card()]));
  await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.ok(!llm.calls[0].system.includes("INTAKE INTERVIEW (the"));
  assert.ok(!llm.calls[0].prompt.includes("NOTES (oldest"));
});

test("a note typed a moment ago, sent with the request, is merged with stored notes once and in time order", async () => {
  const llm = llmOf(screen([card()]));
  const stored = [noteAt(2000, "second"), noteAt(1000, "first")];
  const sent = [noteAt(2000, "second"), noteAt(3000, "typed just now", { kind: "reason", about: "walk" })];
  await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body({ notes: sent }), notes: stored, tz: "UTC" });
  const p = llm.calls[0].prompt;
  assert.ok(p.indexOf("first") < p.indexOf("second") && p.indexOf("second") < p.indexOf("typed just now"));
  assert.equal(p.split("second").length - 1, 1);
  assert.match(p, /\(reason for declining card walk\) typed just now/);
});

test("notes are capped at the newest 40, trimmed, and stripped of markup", async () => {
  const llm = llmOf(screen([card()]));
  const many = [];
  for (let i = 1; i <= 60; i++) { many.push(noteAt(i * 1000, "n" + i)); }
  many.push(noteAt(99000, "<b>bold</b> " + "x".repeat(2000)));
  await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body(), notes: many, tz: "UTC" });
  const p = llm.calls[0].prompt;
  assert.ok(!p.includes("] n1\n") && p.includes("] n60"));
  assert.equal((p.match(/\n?\[1970-/g) || []).length, 40);
  assert.ok(!p.includes("<b>") && !p.includes("x".repeat(1001)));
});

test("an oversized transcript is cut to the prompt limit", async () => {
  const llm = llmOf(screen([card()]));
  await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body(), intake: "a".repeat(200000) });
  assert.ok(llm.calls[0].system.length < 150000 + 20000);
});

async function routeWith(deps, setup) {
  const s = new Map();
  const store = { async get(pk, sk) { return s.get(pk + "|" + sk) || null; }, async put(i) { s.set(i.pk + "|" + i.sk, i); }, async query(pk, p) { return [...s.values()].filter((i) => i.pk === pk && i.sk.startsWith(p)); }, async bumpVersion() { s.bumps = (s.bumps || 0) + 1; }, async update(pk, sk, f) { const k = pk + "|" + sk; s.set(k, Object.assign({}, s.get(k), f)); } };
  await store.put({ pk: "USER#kyra", sk: "PROFILE", name: "kyra", bank_version: 1, tz: "America/Los_Angeles" });
  await store.put({ pk: "USER#kyra", sk: "BANK#00000001", version: 1, bank });
  await store.put({ pk: "DEVICE#" + hash(TOKEN), sk: "DEVICE", user: "kyra" });
  await store.put({ pk: "USER#bob", sk: "INTAKE", text: "BOB SECRET", chars: 10, updated: 1 });
  const h = makeHandler(Object.assign({ store, broadFirst: false }, deps));
  const call = (method, path, b) => h({ requestContext: { http: { method, path } }, headers: { Authorization: "Bearer " + TOKEN }, body: b === undefined ? undefined : JSON.stringify(b) });
  return { call, store, s };
}

test("PUT /v1/intake stores the transcript, GET reports only its size, and /v1/next reads it", async () => {
  const llm = llmOf(screen([card()]));
  const { call } = await routeWith({ llm, log: silent });
  assert.equal((await call("PUT", "/v1/intake", { text: "" })).statusCode, 400);
  assert.equal((await call("PUT", "/v1/intake", { text: "x".repeat(400 * 1024) })).statusCode, 413);
  assert.equal((await call("PUT", "/v1/intake", { text: intakeText })).statusCode, 200);
  const g = JSON.parse((await call("GET", "/v1/intake")).body);
  assert.deepEqual(Object.keys(g).sort(), ["chars", "stored", "updated"]);
  assert.equal((await call("POST", "/v1/next", body())).statusCode, 200);
  assert.ok(llm.calls[0].system.includes("take Roger to the bus"));
  assert.ok(!llm.calls[0].system.includes("BOB SECRET"));
});

test("PUT /v1/intake adds to what is stored under a dated divider, replace: true starts over, and the total is capped", async () => {
  const NOW = Date.UTC(2026, 11, 2, 12, 0);
  const llm = llmOf(screen([card()]));
  const { call, store } = await routeWith({ llm, log: silent, now: () => NOW });
  const first = JSON.parse((await call("PUT", "/v1/intake", { text: "first part  \n" })).body);
  assert.equal(first.added, false);
  const second = JSON.parse((await call("PUT", "/v1/intake", { text: "  second part" })).body);
  assert.equal(second.added, true);
  const row = await store.get("USER#kyra", "INTAKE");
  assert.equal(row.text, "first part\n\n--- Added 2026-12-02 ---\n\nsecond part");
  assert.equal(row.chars, row.text.length);
  // Too much to add: refused, and what was stored is untouched.
  assert.equal((await call("PUT", "/v1/intake", { text: "z".repeat(150000) })).statusCode, 413);
  assert.equal((await store.get("USER#kyra", "INTAKE")).text, row.text);
  // Replace starts over.
  assert.equal((await call("PUT", "/v1/intake", { text: "fresh", replace: true })).statusCode, 200);
  assert.equal((await store.get("USER#kyra", "INTAKE")).text, "fresh");
});

test("PUT /v1/tz keeps a real time zone name on the profile and refuses anything else", async () => {
  const llm = llmOf(screen([card()]));
  const { call, store } = await routeWith({ llm, log: silent });
  assert.equal((await call("PUT", "/v1/tz", { tz: "Pacific/Auckland" })).statusCode, 200);
  assert.equal((await store.get("USER#kyra", "PROFILE")).tz, "Pacific/Auckland");
  for (const bad of [undefined, "", "Mars/Base", 5, "x".repeat(65), { tz: "Europe/Paris" }]) {
    assert.equal((await call("PUT", "/v1/tz", { tz: bad })).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal((await store.get("USER#kyra", "PROFILE")).tz, "Pacific/Auckland", "a refused value changes nothing");
  assert.equal((await store.get("USER#kyra", "PROFILE")).bank_version, 1, "other profile fields are untouched");
});

test("POST /v1/notes is idempotent, validated, bumps the profile version, and /v1/next reads the last 14 days only", async () => {
  const NOW = Date.UTC(2026, 10, 13, 20, 0);
  const llm = llmOf(screen([card()]));
  const { call, s } = await routeWith({ llm, log: silent, now: () => NOW });
  const recent = NOW - 3600 * 1000, old = NOW - 20 * 24 * 3600 * 1000;
  assert.equal((await call("POST", "/v1/notes", { notes: "x" })).statusCode, 400);
  assert.equal((await call("POST", "/v1/notes", { notes: [{ t: 1 }] })).statusCode, 400);
  assert.equal((await call("POST", "/v1/notes", { notes: [noteAt(recent, "I am travelling next week"), noteAt(old, "ancient note")] })).statusCode, 200);
  await call("POST", "/v1/notes", { notes: [noteAt(recent, "I am travelling next week")] });
  assert.equal([...s.keys()].filter((k) => k.includes("NOTE#")).length, 2);
  assert.ok(s.bumps >= 1);
  const list = JSON.parse((await call("GET", "/v1/notes")).body).notes;
  assert.deepEqual(list.map((n) => n.text), ["I am travelling next week"]);
  await call("POST", "/v1/next", body());
  assert.match(llm.calls[0].prompt, /I am travelling next week/);
  assert.ok(!/ancient note/.test(llm.calls[0].prompt));
});

test("a calendar event with no usable start and end is skipped, not an error", async () => {
  const llm = llmOf(screen([card({ label: "Fits", duration_min: 50 })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body({ context: { calendar: [{ start: "13:00", end: "12:00" }, { start: "00:00", end: "24:00" }, { start: "12:30", end: "13:30", title: "Appointment" }] } }) });
  assert.equal(r.status, 200);
  assert.match(llm.calls[0].prompt, /"free_minutes_now":60/);
});

test("wording: fragments lose a trailing full stop, sentences gain one", () => {
  assert.equal(S.frag("Go to the gym."), "Go to the gym");
  assert.equal(S.frag("Go to the gym"), "Go to the gym");
  assert.equal(S.frag("Wait..."), "Wait...");
  assert.equal(S.frag("Call at 9 a.m."), "Call at 9 a.m.");
  assert.equal(S.sent("It is a good moment"), "It is a good moment.");
  assert.equal(S.sent("Is it a good moment?"), "Is it a good moment?");
  assert.equal(S.sent(""), "");
});

test("wording: a model card is cleaned to the rule", async () => {
  const { r } = await run(screen([card({ text: "Do a thing.", label: "Thing.", steps: ["One step."], why: "It is a good moment", lens_note: "Waxing moon" })]));
  const c = r.body.cards[root(r).cards[0]];
  assert.equal(c.text, "Do a thing");
  assert.equal(c.label, "Thing");
  assert.deepEqual(c.steps, ["One step"]);
  assert.equal(c.why, "It is a good moment.");
  assert.equal(c.lens_note, "Waxing moon.");
});

// ---- the self-check ----
const flagN = (...ns) => () => ({ checks: ns.map((n) => ({ n, makes_sense: false, reason: "too big for the time" })) });

test("self-check: every card goes to the checker with its start time, free minutes and the event", async () => {
  const llm = llmOf(screen([card({ label: "One", duration_min: 20 }), card({ label: "Two", duration_min: 20 })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  assert.equal(llm.reviewCalls.length, 1);
  assert.match(llm.reviewCalls[0].prompt, /1\. starts 11:30, 60 min free \(until 12:30 "Appointment"\)/);
  assert.match(llm.reviewCalls[0].prompt, /2\. starts/);
});

test("self-check: flagged cards make the writer try again, told why, and the new screen is sent", async () => {
  const llm = llmOf(
    screen([card({ label: "Software project", duration_min: 40 }), card({ label: "Tidy desk", duration_min: 10 })]),
    screen([card({ label: "Reply to one email", duration_min: 10 })])
  );
  llm.review = (a, n) => n === 1 ? flagN(1)() : { checks: [] };
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  assert.equal(llm.calls.length, 2);
  assert.match(llm.calls[1].prompt, /Software project/);
  assert.match(llm.calls[1].prompt, /too big for the time/);
  assert.deepEqual(labels(r), ["Reply to one email"]);
});

test("self-check: still flagged on the second try, the flagged cards are dropped and the rest sent", async () => {
  const two = () => screen([card({ label: "Yard work", duration_min: 40 }), card({ label: "Tidy desk", duration_min: 10 })]);
  const llm = llmOf(two(), two());
  llm.review = flagN(1);
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  assert.deepEqual(labels(r), ["Tidy desk"]);
});

test("self-check: if every first-screen card is flagged twice, the screen still goes out rather than an error", async () => {
  const llm = llmOf(screen([card({ label: "Only one", duration_min: 20 })]));
  llm.review = flagN(1);
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  assert.deepEqual(labels(r), ["Only one"]);
});

test("self-check: a flagged card on a child screen is dropped with its place, and picking leads on safely", async () => {
  const kid = screen([card({ label: "Kid bad", duration_min: 10 }), card({ label: "Kid good", duration_min: 10 })]);
  const top = screen([card({ label: "Top", duration_min: 10, next: kid })]);
  const llm = llmOf(top);
  // item 1 is the root card, items 2 and 3 are the child's cards
  llm.review = flagN(2);
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  const child = r.body.nodes[root(r).children["picked:" + root(r).cards[0]]];
  assert.deepEqual(labels(r, child), ["Kid good"]);
});

test("self-check: a checker that fails or answers rubbish never blocks the screen", async () => {
  const llm = llmOf(screen([card({ label: "Fine", duration_min: 10 })]));
  llm.review = () => ({ nonsense: true });
  const r1 = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r1.status, 200);
  const llm2 = llmOf(screen([card({ label: "Fine", duration_min: 10 })]));
  llm2.review = () => { throw new Error("down"); };
  const r2 = await makeNext({ llm: llm2, log: silent, broadFirst: false })({ bank, body: body() });
  assert.equal(r2.status, 200);
  assert.deepEqual(labels(r2), ["Fine"]);
});

test("self-check: a child screen is checked against the card picked to reach it, the first against today's picks", async () => {
  const kid = screen([card({ label: "Kid", duration_min: 10 })]);
  const llm = llmOf(screen([card({ label: "Top", text: "Go for a short run", duration_min: 10, next: kid })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body({ today: [{ t: "09:00", picked: { label: "Coffee" } }] }) });
  assert.equal(r.status, 200);
  const p = llm.reviewCalls[0].prompt;
  assert.match(p, /1\. .*earlier today: 09:00 Coffee/);
  assert.match(p, /2\. .*just chosen: "Go for a short run" \(10 min\)/);
  assert.match(llm.reviewCalls[0].system, /follow sensibly from what they just chose/);
});

// ---- fallback when the model cannot write a screen that fits ----
test("fallback: when the model twice writes only cards that do not fit, cards from the bank that do fit are sent", async () => {
  // 11:30 with an event at 12:30: 60 free, 10 buffer, 50 usable. Every model card is 90 minutes.
  const tooLong = screen([card({ label: "Huge", duration_min: 90 })]);
  const logs = [];
  const r = await makeNext({ llm: llmOf(tooLong, tooLong), log: (o) => logs.push(o), broadFirst: false })({ bank, body: body() });
  assert.equal(r.status, 200);
  const got = labels(r);
  assert.ok(got.length >= 1 && got.every((l) => ["Walk round the block", "Stretch hips and hamstrings", "Therapy session notes"].includes(l)));
  assert.ok(root(r).cards.every((id) => r.body.cards[id].duration_min <= 50));
  const last = logs[logs.length - 1];
  assert.equal(last.fallback, true);
  assert.equal(last.free, 60);
  assert.match(last.reasons[0], /does not fit \(90 min plus 10 buffer, 60 free\)/);
});

test("fallback: a bank option too long for the time is not offered, and nothing fitting still gives an error", async () => {
  const tooLong = screen([card({ label: "Huge", duration_min: 90 })]);
  // 11:30, event at 11:50: 20 free, 10 usable. The shortest bank option is 15.
  const r = await makeNext({ llm: llmOf(tooLong, tooLong), log: silent, broadFirst: false })({ bank, body: body({ context: { calendar: [{ start: "11:50", end: "12:30", title: "Soon" }] } }) });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "no_valid_screen");
});

test("the prompt tells the model how many minutes are usable", async () => {
  const { llm } = await run(screen([card()]));
  assert.match(llm.calls[0].prompt, /"usable_minutes_now":50/);
});

test("inside an event: the writer is told to suit the event, and the checker is told to flag anything that takes them away", async () => {
  // 12:32 with an event 12:30 to 13:30: inside, 58 free, no buffer.
  const llm = llmOf(screen([card({ label: "Say hello", duration_min: 5 })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body({ now: "12:32", context: { calendar: [{ start: "12:30", end: "13:30", title: "Gingerbread house" }] } }) });
  assert.equal(r.status, 200);
  assert.match(llm.calls[0].system, /inside_event is true the person is at that event/);
  assert.match(llm.calls[0].prompt, /"inside_event":true/);
  assert.match(llm.reviewCalls[0].system, /inside an event/);
  assert.match(llm.reviewCalls[0].prompt, /inside 13:30 "Gingerbread house"/);
});

test("too few usable minutes: a quiet screen, no model call, and the app can walk it", async () => {
  const llm = llmOf(screen([card({ label: "Never asked" })]));
  const run2 = (b) => makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body(b) });
  // 12:25 with an event at 12:30 and a 10 minute buffer: 5 free, nothing usable.
  const r = await run2({ now: "12:25", context: { calendar: [{ start: "12:30", end: "13:30", title: "Appointment" }] } });
  assert.equal(r.status, 200);
  assert.equal(llm.calls.length, 0);
  assert.equal(root(r).title, "Get ready");
  assert.equal(root(r).quiet, "Get ready for Appointment");
  const cur = Model.advance(r.body, {}, Model.mins("12:25"));
  assert.equal(cur.id, r.body.root);
  assert.deepEqual(cur.cards, []);
  assert.equal(Model.advance(r.body, {}, Model.mins("12:50")).id, null, "once its window has passed the app asks again");
  assert.deepEqual(root(r).cards, []);
  // The first call of the day at 9 free minutes with the default buffer is the case that used to fail.
  const r2 = await run2({ now: "12:21", context: { calendar: [{ start: "12:30", end: "13:30", title: "" }] } });
  assert.equal(root(r2).quiet, "Get ready for what is next");
  // Inside an event with a few minutes left, and the end of the day.
  const r3 = await run2({ now: "13:27", context: { calendar: [{ start: "12:30", end: "13:30", title: "Appointment" }] } });
  assert.equal(root(r3).quiet, "Nearly time to wrap up here");
  const r4 = await run2({ now: "23:57", context: { calendar: [] } });
  assert.equal(root(r4).quiet, "Nothing needed right now");
  // Enough minutes: the model is asked as before.
  const r5 = await run2({ now: "12:00", context: { calendar: [{ start: "12:30", end: "13:30", title: "Appointment" }] } });
  assert.equal(llm.calls.length, 1);
  assert.equal(r5.status, 200);
});

// ---- broad first: categories, narrower screens, the path ----
const cat = (label, o) => Object.assign({ text: label, label, category: true, duration_min: 0, kind: "variation", source: "invented", why: "A broad direction for now." }, o);
test("categories: no minutes, not fitted, opens is set, and the narrower screen is reachable", async () => {
  const active = cat("Something active");
  active.next = screen([cat("Light movement"), card({ label: "Stretch", duration_min: 10 })], "Active");
  const slow = cat("Something slow");
  slow.next = screen([card({ label: "Do a puzzle", duration_min: 15 })]);
  const { r } = await run(screen([active, slow, cat("Morning routine")]), { now: "12:25", context: { calendar: [{ start: "14:00", end: "15:00", title: "x" }] } });
  assert.equal(r.status, 200);
  const first = root(r).cards.map((id) => r.body.cards[id]);
  assert.deepEqual(first.map((c) => [c.label, c.opens, c.duration_min]), [["Something active", true, 0], ["Something slow", true, 0], ["Morning routine", true, 0]]);
  const child = r.body.nodes[root(r).children["picked:" + first[0].id]];
  assert.equal(child.title, "Active");
  assert.deepEqual(child.cards.map((id) => [r.body.cards[id].label, r.body.cards[id].opens]), [["Light movement", true], ["Stretch", false]]);
  assert.equal(Model.advance(r.body, {}, Model.mins("12:25")).cards.length, 3);
});

test("categories may repeat after being turned down today; actions may not", async () => {
  const llm = llmOf(screen([cat("Something active"), card({ label: "Coffee" })]));
  const r = await makeNext({ llm, log: silent, broadFirst: false })({ bank, body: body({ today: [{ t: "09:00", declined: [{ label: "Something active" }, { label: "Coffee" }] }] }) });
  assert.deepEqual(labels(r), ["Something active"]);
});

test("the start of a stretch must be broad: specific cards are sent back once, then accepted", async () => {
  const bad = screen([card({ label: "Run" }), card({ label: "Yard work" })]);
  const good = screen([cat("Something active"), cat("Something slow")]);
  const llm = llmOf(bad, good);
  let r = await makeNext({ llm, log: silent })({ bank, body: body() });
  assert.equal(llm.calls.length, 2);
  assert.match(llm.calls[1].prompt, /must be 3 or 4 broad categories/);
  assert.deepEqual(labels(r), ["Something active", "Something slow"]);
  // Categories that are still too narrow (the wording of the first live trial) are sent back too.
  const narrow = screen([cat("Unwinding or low key tasks"), cat("Evening movement or physical activity"), cat("Food or kitchen tasks")]);
  const llm3 = llmOf(narrow, good);
  r = await makeNext({ llm: llm3, log: silent })({ bank, body: body() });
  assert.equal(llm3.calls.length, 2);
  assert.deepEqual(labels(r), ["Something active", "Something slow"]);
  const short = screen([cat("Relax"), cat("Move"), cat("Housekeeping")]);
  const llm4 = llmOf(short);
  r = await makeNext({ llm: llm4, log: silent })({ bank, body: body() });
  assert.equal(llm4.calls.length, 1);
  assert.deepEqual(labels(r), ["Relax", "Move", "Housekeeping"]);
  const llm2 = llmOf(bad);
  r = await makeNext({ llm: llm2, log: silent })({ bank, body: body() });
  assert.equal(llm2.calls.length, 2);
  assert.deepEqual(labels(r), ["Run", "Yard work"]);
});

test("path: the choices made on the way down go into the prompt, and a narrower screen is not forced to be broad", async () => {
  const llm = llmOf(screen([card({ label: "Walk", duration_min: 20 }), card({ label: "Pace the house", duration_min: 10 })]));
  const r = await makeNext({ llm, log: silent })({ bank, body: body({ path: ["Something active", "Light movement", "<b>x</b>"] }) });
  assert.equal(llm.calls.length, 1);
  assert.deepEqual(labels(r), ["Walk", "Pace the house"]);
  const prompt = llm.calls[0].prompt;
  assert.match(prompt, /Something active > Light movement > x/);
  assert.match(prompt, /narrows "x"/);
  assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf("THE DAY\n") + 8, prompt.indexOf("\n\nThey have chosen"))).path_chosen, ["Something active", "Light movement", "x"]);
  assert.match(llm.calls[0].system, /BROAD FIRST/);
});

test("the self-check is not asked about categories", async () => {
  const active = cat("Something active");
  active.next = screen([card({ label: "Stretch", text: "Stretch for ten", duration_min: 10 })]);
  const llm = llmOf(screen([active, cat("Something slow")]));
  await makeNext({ llm, log: silent })({ bank, body: body() });
  assert.equal(llm.reviewCalls.length, 1);
  assert.doesNotMatch(llm.reviewCalls[0].prompt, /Something active|Something slow/);
  assert.match(llm.reviewCalls[0].prompt, /Stretch for ten/);
});

test("an activity never runs past the next calendar event, and inside an event it ends with it", () => {
  const cal = [{ start: "14:00", end: "15:00" }, { start: "16:00", end: "17:00" }];
  const m = Model.mins;
  assert.equal(Model.untilFor(cal, m("13:20"), 30), m("13:50"), "fits: planned end");
  assert.equal(Model.untilFor(cal, m("13:40"), 45), m("14:00"), "picked late: stops where the event starts");
  assert.equal(Model.untilFor(cal, m("14:20"), 60), m("15:00"), "inside an event: until it ends");
  assert.equal(Model.untilFor(cal, m("15:10"), 90), m("16:00"), "between events: until the next starts");
  assert.equal(Model.untilFor(cal, m("17:30"), 20), m("17:50"), "nothing after: planned end");
  assert.equal(Model.untilFor([], m("09:00"), 15), m("09:15"));
  assert.equal(Model.untilFor([{ start: "10:00", end: "10:00" }], m("09:50"), 30), m("10:20"), "an empty event is ignored");
});

test("a direction turned down or swapped out in the last 90 minutes is not offered again, an older one may be", async () => {
  const reply2 = screen([cat("Relax"), cat("Move"), cat("Housekeeping"), cat("Eat"), cat("Social"), cat("Create"), cat("Errands")]);
  const at = (t) => ({ today: [{ t, declined: [{ label: "Move" }, { label: "Relax" }] }], now: "12:00" });
  let r = await makeNext({ llm: llmOf(reply2), log: silent })({ bank, body: body(at("11:00")) });
  assert.deepEqual(labels(r), ["Housekeeping", "Eat", "Social", "Create", "Errands"]);
  r = await makeNext({ llm: llmOf(reply2), log: silent })({ bank, body: body(at("10:15")) });
  assert.deepEqual(labels(r), ["Relax", "Move", "Housekeeping", "Eat", "Social", "Create", "Errands"]);
  // Reserve categories sit after the four on screen, so a long press can swap one in.
  assert.equal(root(r).show, 4);
  assert.equal(root(r).cards.length, 7);
});
