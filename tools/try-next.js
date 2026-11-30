"use strict";
// Asks the model for the next screen on the sample day and prints the tree, so freshness can be judged
// without the app. Needs Node 22 and GEMINI_API_KEY in the environment (it is never printed).
//
//   GEMINI_API_KEY=... node tools/try-next.js --now 09:00
//   node tools/try-next.js --now 11:30 --picked "Stretch" --declined "Walk" --bank private/bank.json
//
// Flags: --now HH:MM  --picked label (repeatable)  --declined label (repeatable)  --bank file  --model id  --raw
//        --intake file   the interview transcript, sent as text (try intake_interview_transcript.txt)
//        --note text     a typed note, as if sent from "Tell it something" a minute ago (repeatable)
const fs = require("fs");
const path = require("path");
const Planner = require(path.join(__dirname, "..", "js", "planner.js"));
const Sample = require(path.join(__dirname, "..", "js", "sample.js"));
const { makeNext } = require(path.join(__dirname, "..", "server", "next.js"));
const { makeGemini } = require(path.join(__dirname, "..", "server", "gemini.js"));

const args = process.argv.slice(2);
const get = (k) => { const out = []; args.forEach((a, i) => { if (a === "--" + k && args[i + 1]) { out.push(args[i + 1]); } }); return out; };
const now = get("now")[0] || "09:00";
const model = get("model")[0] || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
if (!process.env.GEMINI_API_KEY) { console.error("Set GEMINI_API_KEY in the environment first."); process.exit(1); }

const bankFile = get("bank")[0];
const bank = bankFile ? JSON.parse(fs.readFileSync(bankFile, "utf8")) : {
  options: Planner.OPTIONS.filter((o) => !o.opens).map((o) => ({ id: o.id, text: o.text, label: o.label, dur: o.dur, kind: o.kind, goal: o.goal }))
};
const intake = get("intake")[0] ? fs.readFileSync(get("intake")[0], "utf8") : "";
const notes = get("note").map((text, i, a) => ({ t: Date.now() - (a.length - i) * 60000, text, kind: "note" }));
const c = Sample.context;
const body = {
  day: c.day, now, context: { place: c.place, sunrise: c.sunrise, sunset: c.sunset, moon: c.moon, weather: c.weather, calendar: c.calendar },
  lenses: [{ name: "moon", state: c.moon.phase + " in " + c.moon.sign }],
  today: [{ t: now, picked: get("picked")[0] ? { label: get("picked")[0] } : undefined, declined: get("declined").map((label) => ({ label })) }].filter((t) => t.picked || t.declined.length)
};

const gen = makeGemini({ apiKey: process.env.GEMINI_API_KEY, model, fetchFn: fetch });
const llm = async (a) => { const t0 = Date.now(); const r = await gen(a); console.error("model " + model + ": " + (Date.now() - t0) + " ms, " + r.usage.in + " in, " + r.usage.out + " out" + (r.usage.thoughts ? ", " + r.usage.thoughts + " thinking" : "")); return r; };

makeNext({ llm, log: (o) => console.error(JSON.stringify(o)) })({ bank, body, intake, notes, tz: "America/Los_Angeles" }).then((r) => {
  if (r.status !== 200) { console.log("status", r.status, JSON.stringify(r.body)); process.exit(1); }
  if (args.indexOf("--raw") !== -1) { console.log(JSON.stringify(r.body, null, 2)); return; }
  const b = r.body;
  const show = (id, indent) => {
    const n = b.nodes[id];
    console.log(indent + n.title + "  [" + n.window.join("-") + "]");
    n.cards.forEach((cid) => {
      const k = b.cards[cid];
      console.log(indent + "  - " + k.label + " (" + k.duration_min + " min" + (k.tags.novel ? ", new" : "") + "): " + k.text + (k.lens_note ? "  | " + k.lens_note : ""));
      const child = n.children["picked:" + cid];
      if (child) { console.log(indent + "    after picking:"); show(child, indent + "      "); }
    });
  };
  show(b.root, "");
}, (e) => { console.error(String(e.message || e)); process.exit(1); });
