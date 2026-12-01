"use strict";
// POST /v1/next: ask a model for the next screen (and a child screen for each card on it), then let screen.js
// decide what is fit to send to the app. See SERVER.md, "Model-written screens".
const S = require("./screen");

const MAX_BANK_OPTIONS = 150;
const MAX_NOTES = 40;

const SYSTEM_RULES = [
  "You write the next screen of a day-guide app for one person. Each screen offers a few things they could do now. They pick one, or turn them down. You will be told what they have picked and turned down today.",
  "",
  "Write for someone who knows how to run their day: plain, short, no praise, no pep, no explaining on the card face. Broad on the first screen of a stretch, more specific once they have chosen a direction.",
  "",
  "Rules:",
  "- Offer 3 or 4 cards on the screen, best first, then up to 3 more after them, held in reserve to stand in when the person replaces a card. Use the person's own bank where it fits (source \"bank:<id>\", you may reword); invent something new (source \"invented\") when nothing in the bank fits or the day has gone stale. At least one card on each screen should be something not offered in the last few days, if you can.",
  "- Never offer anything on the 'picked or declined today' list, or anything already on the 'recently shown' list unless it is clearly right for now.",
  "- React to what was just picked: follow on from it, change pace, or move to something different, as a thoughtful person would.",
  "- duration_min is honest minutes start to finish. Everything must fit in the free minutes given, with the buffer left over. If a thing would not fit, give a short_version that does (the least that still counts) or leave it out.",
  "- No health or medical claims: never say what their body, cycle or condition needs, and never name symptoms, hormones, treatments or conditions.",
  "- Lenses are creative constraints, not predictions. When a lens shaped a card, say so plainly in lens_note (for example: Waxing moon, so something that starts a thing). Leave lens_note out when no lens shaped it.",
  "- why is one plain sentence on why this card now, shown only if they ask.",
  "- next: for each of the first 4 cards (not the extras), write the screen that should follow if they pick it, as if the pick has been done and its duration has passed. Do not include the picked card again.",
  "- Punctuation: text, label, steps and short_version.text are fragments, so no full stop at the end. why and lens_note are full sentences, so they end with a full stop.",
  "- Output JSON only, in the given schema.",
  "",
  "About what you are given:",
  "- The INTAKE INTERVIEW is what the person said about themselves, in their own words. Use it to understand their goals, routines, constraints, what they like and want to avoid, and how long things really take. Do not quote it back, do not diagnose, and do not turn anything in it into a health claim.",
  "- NOTES are things they typed to the app, each with the time it was written. Newest matter most, and a note beats the interview where they disagree. A note about how they felt (tired, sore, low) fades within a day. A note about plans or a standing preference lasts until it plausibly ends. A note that says to avoid or stop something means do not offer it. A note marked with a declined card is the reason they turned that card down: do not offer it again today, and be careful with things like it.",
  "- If they have been marked off-plan today (sick, travelling, a big day, a rough day), plan for that."
].join("\n");

const cardSchema = (withNext) => {
  const props = {
    text: { type: "string", description: "What the person reads. One short line." },
    label: { type: "string", description: "Short name used in the top band after a pick." },
    duration_min: { type: "integer", description: "Minutes, start to finish." },
    steps: { type: "array", items: { type: "string" }, description: "Optional ordered checklist." },
    short_version: { type: "object", properties: { text: { type: "string" }, duration_min: { type: "integer" } }, required: ["text", "duration_min"] },
    kind: { type: "string", enum: S.KINDS },
    goal: { type: "string" },
    source: { type: "string", description: "invented, or bank:<id>" },
    lens_note: { type: "string" },
    why: { type: "string" }
  };
  const required = ["text", "label", "duration_min", "kind", "source", "why"];
  if (withNext) { props.next = screenSchema(false); }
  return { type: "object", properties: props, required };
};
const screenSchema = (withNext) => ({
  type: "object",
  properties: { title: { type: "string" }, cards: { type: "array", items: cardSchema(withNext) } },
  required: ["title", "cards"]
});
const SCHEMA = screenSchema(true);

// The bank as the model sees it: enough to choose and reword, nothing else.
function bankView(bank) {
  const byId = {}, view = [];
  for (const o of (bank && bank.options) || []) {
    if (!o || typeof o.id !== "string" || o.opens || o.status === "paused" || o.status === "retired") { continue; }
    byId[o.id] = o;
    if (view.length < MAX_BANK_OPTIONS) { view.push({ id: o.id, text: S.clean(o.text, 160), dur: o.dur || o.duration_min || null, kind: o.kind || null, goal: o.goal || null }); }
  }
  return { byId, view };
}

function profileView(bank) {
  const p = (bank && bank.profile) || {};
  const out = {};
  if (Array.isArray(p.goals)) { out.goals = p.goals.slice(0, 12).map((g) => S.clean(typeof g === "string" ? g : g && (g.text || g.name), 120)).filter(Boolean); }
  if (Array.isArray(p.habits)) { out.habits_to_reduce = p.habits.slice(0, 12).map((g) => S.clean(typeof g === "string" ? g : g && (g.text || g.name), 120)).filter(Boolean); }
  return out;
}

// Stable text goes first (rules, bank, profile) so it can be cached; the day follows.
const MAX_INTAKE_CHARS = 150000;

// "2026-11-28 14:05" in the person's own time zone.
function stamp(t, tz) {
  try { return new Date(t).toLocaleString("sv-SE", { timeZone: tz || "UTC" }).slice(0, 16); } catch (e) { return new Date(t).toISOString().slice(0, 16); }
}
function notesView(notes, tz) {
  return notes.map((n) => "[" + stamp(n.t, tz) + "]" + (n.kind === "reason" ? " (reason for declining " + (n.about ? "card " + n.about : "a card") + ")" : "") + " " + n.text).join("\n");
}

// Merge notes already stored with ones the phone has not uploaded yet, oldest first, each counted once.
function mergeNotes(stored, sent, max) {
  const seen = new Set(), out = [];
  for (const n of [].concat(stored || [], sent || [])) {
    const k = n.t + "|" + n.text;
    if (seen.has(k)) { continue; }
    seen.add(k); out.push(n);
  }
  out.sort((a, b) => a.t - b.t);
  return out.slice(-max);
}

// Stable text goes first (rules, intake interview, bank, profile) so it can be cached; the notes and the day follow.
function buildPrompt(req, bank, extra) {
  const x = extra || {};
  const bv = bankView(bank);
  const intake = typeof x.intake === "string" && x.intake.trim() ? x.intake.trim().slice(0, MAX_INTAKE_CHARS) : "";
  const system = SYSTEM_RULES +
    (intake ? "\n\nINTAKE INTERVIEW (the person's own words):\n" + intake : "") +
    "\n\nTHE PERSON'S BANK (id, text, usual minutes):\n" + JSON.stringify(bv.view) + "\n\nPROFILE:\n" + JSON.stringify(profileView(bank));
  const f = S.freeMinutes(S.mins(req.now), req.context.calendar);
  const day = {
    day: req.day, now: req.now, free_minutes_now: f.free, inside_event: f.during, buffer_minutes: f.during ? 0 : req.buffer, energy: req.energy, off_plan_today: req.day_mode,
    context: req.context, lenses: req.lenses, today_so_far: req.today,
    recently_shown_last_days: req.recent.shown, recently_picked: req.recent.picked, recently_declined: req.recent.declined
  };
  const notes = x.notes && x.notes.length ? "NOTES (oldest first):\n" + notesView(x.notes, x.tz) + "\n\n" : "";
  return { system, prompt: notes + "THE DAY\n" + JSON.stringify(day) + "\n\nWrite the screen for " + req.now + ".", byId: bv.byId };
}

function parse(text) {
  try { const j = JSON.parse(text); return j && typeof j === "object" ? j : null; } catch (e) { return null; }
}

// deps: { llm({system, prompt, schema, maxTokens}) -> {text, usage}, log }
function makeNext(deps) {
  const log = deps.log || ((o) => console.log(JSON.stringify(o)));
  // intake: the interview transcript text. notes: stored notes (already shaped). tz: the person's time zone.
  return async function next({ bank, body, intake, notes, tz }) {
    const c = S.cleanRequest(body);
    if (c.error) { return { status: 400, body: { error: c.error } }; }
    const req = c.req;
    const allNotes = mergeNotes(S.cleanNotes(notes, 200), req.notes, MAX_NOTES);
    const p = buildPrompt(req, bank, { intake, notes: allNotes, tz });
    const ctx = { day: req.day, nowMin: S.mins(req.now), calendar: req.context.calendar, buffer: req.buffer, bank: p.byId, banned: S.bannedToday(req) };

    let prompt = p.prompt, usageIn = 0, usageOut = 0, attempts = 0, last = [], finish = null;
    // Rejection reasons for the log: the text after "<card name>: " only, so no card content is logged.
    const kinds = (ps) => ps.slice(0, 6).map((x) => String(x).replace(/^.*?: /, "").replace(/\(.*$/, "").slice(0, 60));
    for (attempts = 1; attempts <= 2; attempts++) {
      let r;
      try { r = await deps.llm({ system: p.system, prompt, schema: SCHEMA, maxTokens: 6000 }); }
      catch (e) { log({ evt: "next", ok: false, attempts, error: String(e.message || e).slice(0, 80) }); return { status: 502, body: { error: "model_unavailable" } }; }
      usageIn += r.usage ? r.usage.in : 0; usageOut += r.usage ? r.usage.out : 0;
      finish = r.finish || null;
      const raw = parse(r.text);
      if (!raw) { last = ["the reply was not valid JSON"]; }
      else {
        const built = S.build(raw, ctx);
        last = built.problems;
        if (built.bundle) {
          log({ evt: "next", ok: true, attempts, intake_chars: intake ? Math.min(String(intake).length, MAX_INTAKE_CHARS) : 0, notes: allNotes.length, tokens_in: usageIn, tokens_out: usageOut, cards: Object.keys(built.bundle.cards).length, dropped: built.problems.length });
          return { status: 200, body: Object.assign({ generated_at: new Date().toISOString() }, built.bundle) };
        }
      }
      prompt = p.prompt + "\n\nYour previous screen was rejected. Reasons:\n- " + last.slice(0, 10).join("\n- ") + "\nWrite a new screen that fixes these.";
    }
    log({ evt: "next", ok: false, attempts: 2, tokens_in: usageIn, tokens_out: usageOut, dropped: last.length, finish, reasons: kinds(last) });
    return { status: 502, body: { error: "no_valid_screen" } };
  };
}

module.exports = { makeNext, buildPrompt, mergeNotes, SCHEMA, bankView, MAX_INTAKE_CHARS, MAX_NOTES };
