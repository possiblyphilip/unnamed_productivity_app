"use strict";
// POST /v1/next: ask a model for the next screen (and a child screen for each card on it), then let screen.js
// decide what is fit to send to the app. See SERVER.md, "Model-written screens".
const S = require("./screen");
const H = require("./history");

const MAX_BANK_OPTIONS = 150;
const MAX_NOTES = 40;

const SYSTEM_RULES = [
  "You write the next screen of a day-guide app for one person. Each screen offers a few things they could do now. They pick one, or turn them down. You will be told what they have picked and turned down today.",
  "",
  "Write for someone who knows how to run their day: plain, short, no praise, no pep, no explaining on the card face. It is a choose-your-own-adventure: broad first, narrower with every choice, and a concrete thing to do only at the end.",
  "",
  "Rules:",
  "- BROAD FIRST. When path is empty, this is the start of a stretch: offer 3 or 4 category cards (category: true) that are the widest everyday areas of a life, each ONE or TWO plain words, such as Relax, Move, Housekeeping, Eat, Work, Social, Errands, Create. Choose which ones using the person's context (the time, the calendar, their energy, the lenses, what they have done today and what they usually pick), but never narrow the wording to fit that context: no times of day (evening, morning), no qualifiers (low key, gentle, quick), no lists and no \"or\" (not 'Unwinding or low key tasks', not 'Evening movement or physical activity', not 'Food or kitchen tasks': write Relax, Move, Housekeeping). All of that detail belongs on the screens below. Days are mixed, so anything could sit under any of them. A category has no minutes: give duration_min 0, and make text and label the same short name. Then add 3 or 4 more categories after them, held in reserve: the person can long press a category to swap it for the next one, so they should be different areas, not near copies. Being too specific too soon is restrictive.",
  "- NARROWER WITH EVERY CHOICE. The next screen of a category narrows it: still-broad sub-categories when it is wide (active: strength, stretching or yoga, cardio, light movement), concrete actions once the direction is clear enough that the person would know exactly what to do (light movement: a walk, pacing round the house). Categories stay broad, actions are specific, and each level is clearly more specific than the one above. When path is given, the person has chosen those directions in order; write the screen that narrows the last one and stay inside it.",
  "- Offer 3 or 4 cards on the screen, best first, then up to 3 more after them, held in reserve to stand in when the person replaces a card. Use the person's own bank where it fits (source \"bank:<id>\", you may reword); invent something new (source \"invented\") when nothing in the bank fits or the day has gone stale. At least one card on each screen should be something not offered in the last few days, if you can.",
  "- Never offer an action that is on the 'picked or declined today' list, or on the 'recently shown' list unless it is clearly right for now. Categories are broad directions, not things done, so they may be offered again and again, except one they turned down or swapped out in the last hour and a half.",
  "- React to what was just picked: follow on from it, change pace, or move to something different, as a thoughtful person would.",
  "- duration_min is honest minutes start to finish. Every duration_min must be no more than usable_minutes_now (free minutes minus the buffer); count that before you write each card, and do the same for the screen that follows a pick. If a thing would not fit, give a short_version that does (the least that still counts) or leave it out.",
  "- Every card must make sense to start now and be finished, or usefully started, before the next calendar event. Do not offer open-ended things (a software project, yard work, a long run) as they are when the free time is short: offer a small bounded piece of it, or leave it out. A card is something to do, not a general idea.",
  "- When inside_event is true the person is at that event (its title is in the calendar) and its end is the end of the free minutes, which is not time to fill. Offer one or two small things that suit being there (arriving, settling in, being present, saying hello, a photo, a note to remember something from it), plus a quiet card if that fits. Never offer planning, errands, podcasts, music, projects or anything that takes them away from it. If the event started only minutes ago they are arriving.",
  "- No health or medical claims: never say what their body, cycle or condition needs, and never name symptoms, hormones, treatments or conditions.",
  "- Lenses are creative constraints, not predictions. When a lens shaped a card, say so plainly in lens_note (for example: Waxing moon, so something that starts a thing). Leave lens_note out when no lens shaped it.",
  "- why is one plain sentence on why this card now, shown only if they ask.",
  "- next: for each of the first 4 cards (not the extras), write the screen that follows if they pick it. For a category that is the narrower screen that opens (they have chosen the direction, nothing has been done). For an action it is the screen that follows once it is done and its duration has passed, and that one goes back to broad categories. Do not include the picked card again.",
  "- Punctuation: text, label, steps and short_version.text are fragments, so no full stop at the end. why and lens_note are full sentences, so they end with a full stop.",
  "- Output JSON only, in the given schema.",
  "",
  "About what you are given:",
  "- The INTAKE INTERVIEW is what the person said about themselves, in their own words. Use it to understand their goals, routines, constraints, what they like and want to avoid, and how long things really take. Do not quote it back, do not diagnose, and do not turn anything in it into a health claim.",
  "- NOTES are things they typed to the app, each with the time it was written. Newest matter most, and a note beats the interview where they disagree. A note about how they felt (tired, sore, low) fades within a day. A note about plans or a standing preference lasts until it plausibly ends. A note that says to avoid or stop something means do not offer it. A note marked with a declined card is the reason they turned that card down: do not offer it again today, and be careful with things like it.",
  "- HISTORY is what actually happened on earlier screens, oldest first: what they picked (with the minutes the card said and, when it can be told, whether they moved on early), what they turned down or swapped out, and what was in front of them and passed over. history_before_that sums up everything older. Use it to see what they choose and what they skip, to vary things, and to avoid what they keep passing over, but a thing passed over once is not a rule. Never repeat history back to them.",
  "- repeatedly_passed_today lists cards that were on screen several times today and never picked, turned down or opened, with how many screens and when last. Passing again and again is a quiet no: it usually means not now, not wanted, or already done. Do not put those cards on this screen. Write something different in their place, close in purpose if the need is real (a different meal, a different kind of movement), without hinting that it is a replacement. Bring one back only when something has plainly changed since the last pass (hours later, a gap in the calendar, a note) and then say what changed in its why. A card passed over only once is not on this list and is not a rule.",
  "- If they have been marked off-plan today (sick, travelling, a big day, a rough day), plan for that."
].join("\n");

const cardSchema = (withNext) => {
  const props = {
    category: { type: "boolean", description: "true for a broad direction that opens a narrower screen when picked; false for something to do." },
    text: { type: "string", description: "What the person reads. One short line." },
    label: { type: "string", description: "Short name used in the top band after a pick." },
    duration_min: { type: "integer", description: "Minutes, start to finish. 0 for a category." },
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

const stamp = H.stamp;
// A short fingerprint of the rules text, so a screen can later be tied to the wording that was live.
const RULES_HASH = require("crypto").createHash("sha1").update(SYSTEM_RULES).digest("hex").slice(0, 8);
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
    day: req.day, now: req.now, free_minutes_now: f.free, inside_event: f.during, buffer_minutes: f.during ? 0 : req.buffer, usable_minutes_now: Math.max(0, f.free - (f.during ? 0 : req.buffer)), energy: req.energy, off_plan_today: req.day_mode,
    context: req.context, lenses: req.lenses, today_so_far: req.today,
    recently_shown_last_days: req.recent.shown, recently_picked: req.recent.picked, recently_declined: req.recent.declined
  };
  if (req.path.length) { day.path_chosen = req.path; }
  if (x.history && x.history.lines.length) { day.history = x.history.lines; }
  if (x.history && x.history.summary) { day.history_before_that = x.history.summary; }
  if (x.history && x.history.passed && x.history.passed.length) { day.repeatedly_passed_today = x.history.passed; }
  const notes = x.notes && x.notes.length ? "NOTES (oldest first):\n" + notesView(x.notes, x.tz) + "\n\n" : "";
  return { system, prompt: notes + "THE DAY\n" + JSON.stringify(day) + "\n\n" + (req.path.length ? "They have chosen, broad to narrow: " + req.path.join(" > ") + ". Write the screen that narrows \"" + req.path[req.path.length - 1] + "\" for " + req.now + "." : "Write the screen for " + req.now + ", starting with broad categories."), byId: bv.byId };
}

function parse(text) {
  try { const j = JSON.parse(text); return j && typeof j === "object" ? j : null; } catch (e) { return null; }
}

// ---- the self-check: before a screen is sent, the model is asked whether each card makes sense for the time left ----
const REVIEW_RULES = [
  "You check the cards of a day-guide app before the person sees them. For each card you are told when it would start, how many minutes are free, what the next calendar event is, and what the person has just chosen or done before it.",
  "Say makes_sense is false only when a sensible person would not pick that card at that moment: it is open-ended or much bigger than the free time (a whole software project, yard work, a long run), it needs getting somewhere or setting up that would eat the free time, it would clash with the event, or, when the person is inside an event (the line says inside), it is not something that suits being at that event: planning, errands, media, projects or anything that takes them away from it, or it is not an action at all (a route choice with nowhere to go, a vague idea), or it does not follow sensibly from what they just chose (it repeats it, undoes it, needs what it used up, or is a jarring thing to do straight after it).",
  "A card whose text is a small bounded piece of a big thing is fine. When in doubt, makes_sense is true.",
  "reason is a short plain fragment. Output JSON only, in the given schema."
].join("\n");

const REVIEW_SCHEMA = {
  type: "object",
  properties: { checks: { type: "array", items: { type: "object", properties: { n: { type: "integer" }, makes_sense: { type: "boolean" }, reason: { type: "string" } }, required: ["n", "makes_sense"] } } },
  required: ["checks"]
};

// Every card in the bundle with the time it would start and the time that is free then.
function reviewItems(bundle, calendar, today) {
  const items = [];
  // What came just before each screen: the card picked to reach a child screen, or today's last picks for the first.
  const before = {};
  const rootNode = bundle.nodes[bundle.root];
  for (const link of Object.keys(rootNode.children)) {
    const c = bundle.cards[link.replace(/^picked:/, "")];
    if (c && !c.opens && rootNode.children[link]) { before[rootNode.children[link]] = '"' + c.text + '" (' + c.duration_min + " min)"; }
  }
  const picks = (today || []).filter((t) => t.picked).slice(-3).map((t) => (t.t ? t.t + " " : "") + t.picked.label);
  before[bundle.root] = picks.length ? "earlier today: " + picks.join("; ") : "";
  for (const nid of Object.keys(bundle.nodes)) {
    const node = bundle.nodes[nid];
    const start = S.mins(node.window[0]);
    const f = S.freeMinutes(start, calendar);
    const ev = (calendar || []).find((e) => (f.during ? S.mins(e.end) === f.until : S.mins(e.start) === f.until));
    for (const cid of node.cards) { if (bundle.cards[cid].opens) { continue; } items.push({ n: items.length + 1, nid, cid, start, f, ev, prev: before[nid] || "", card: bundle.cards[cid] }); }
  }
  return items;
}

function reviewPrompt(items) {
  return "CARDS\n" + items.map((i) => {
    const where = i.f.during ? "inside " : "until ";
    const what = i.ev && i.ev.title ? ' "' + S.clean(i.ev.title, 60) + '"' : (i.ev ? " an event" : " the end of the day");
    return i.n + ". starts " + S.hhmm(i.start) + ", " + i.f.free + " min free (" + where + S.hhmm(i.f.until) + what + "): \"" + i.card.text + "\", " + i.card.duration_min + " min" + (i.prev ? (i.prev.indexOf("earlier") === 0 ? "; " : "; just chosen: ") + i.prev : "; nothing chosen yet");
  }).join("\n");
}

// Takes the flagged cards out of the bundle, and with a picked card its child screen; a child screen left
// empty goes too (the app asks again when it gets there). Returns false if the first screen would be empty.
function prune(bundle, flagged) {
  const gone = new Set(flagged);
  const rootNode = bundle.nodes[bundle.root];
  if (!rootNode.cards.some((id) => !gone.has(id))) { return false; }
  for (const nid of Object.keys(bundle.nodes)) {
    const node = bundle.nodes[nid];
    node.cards = node.cards.filter((id) => !gone.has(id));
    node.show = Math.min(node.cards.length, node.show);
  }
  for (const id of gone) {
    const link = "picked:" + id;
    if (rootNode.children[link]) { delete bundle.nodes[rootNode.children[link]]; delete rootNode.children[link]; }
    delete bundle.cards[id];
  }
  for (const link of Object.keys(rootNode.children)) {
    const child = bundle.nodes[rootNode.children[link]];
    if (child && !child.cards.length) { delete bundle.nodes[child.id]; delete rootNode.children[link]; }
  }
  return true;
}

// When the model twice fails to write a screen that fits, offer what the person's own bank has that does fit, so
// they get cards and not an error. Goes through the same checks as anything the model writes.
function hashOf(str) { let h = 0; for (let i = 0; i < str.length; i++) { h = (h * 31 + str.charCodeAt(i)) >>> 0; } return h; }
function bankFallback(byId, req, ctx) {
  const f = S.freeMinutes(ctx.nowMin, ctx.calendar), room = f.free - (f.during ? 0 : ctx.buffer);
  const cards = Object.keys(byId).map((id) => byId[id])
    .filter((o) => { const d = Number(o.dur || o.duration_min); return d >= 1 && d <= room; })
    .sort((a, b) => hashOf(a.id + req.now) - hashOf(b.id + req.now)).slice(0, 7)
    .map((o) => ({ text: o.text, label: S.clean(o.label || o.text, 48), duration_min: Number(o.dur || o.duration_min), kind: S.KINDS.indexOf(o.kind) === -1 ? "routine" : o.kind, source: "bank:" + o.id, why: "It fits the time you have." }));
  if (!cards.length) { return null; }
  const built = S.build({ title: "Now", cards }, ctx);
  return built.bundle;
}

// Adds server-known events to the phone's `today`, skipping any whose pick or declines the phone already reported.
function mergeToday(phone, server) {
  const have = new Set();
  for (const t of phone) { if (t.picked) { have.add(S.norm(t.picked.label)); } for (const d of t.declined || []) { have.add(S.norm(d.label)); } }
  const add = server.filter((e) => ![].concat(e.picked ? [e.picked.label] : [], (e.declined || []).map((d) => d.label)).every((l) => have.has(S.norm(l))));
  const all = phone.concat(add);
  // By time of day, ties and untimed events in the order they came.
  return all.map((e, i) => ({ e, i })).sort((a, b) => ((a.e.t || "") < (b.e.t || "") ? -1 : (a.e.t || "") > (b.e.t || "") ? 1 : a.i - b.i)).map((x) => x.e);
}

// deps: { llm({system, prompt, schema, maxTokens}) -> {text, usage}, log }
function makeNext(deps) {
  const log = deps.log || ((o) => console.log(JSON.stringify(o)));
  const broadFirst = deps.broadFirst !== false;
  // intake: the interview transcript text. notes: stored notes (already shaped). tz: the person's time zone.
  return async function next({ bank, body, intake, notes, tz, history }) {
    const c = S.cleanRequest(body);
    if (c.error) { return { status: 400, body: { error: c.error } }; }
    const req = c.req;
    // Too few usable minutes for anything worth offering: a quiet screen, with no model call.
    const f0 = S.freeMinutes(S.mins(req.now), req.context.calendar);
    if (f0.free - (f0.during ? 0 : req.buffer) < S.LIMITS.quietBelow) {
      const nowMin = S.mins(req.now);
      log({ evt: "next", ok: true, quiet: true, free: f0.free, buffer: f0.during ? 0 : req.buffer });
      return { status: 200, meta: { src: "quiet", rules: RULES_HASH }, body: Object.assign({ generated_at: new Date().toISOString() }, S.quietBundle({ day: req.day, nowMin, calendar: req.context.calendar }, f0)) };
    }
    const allNotes = mergeNotes(S.cleanNotes(notes, 200), req.notes, MAX_NOTES);
    // What the server has of the person's earlier screens. Picks and turn-downs from today that the phone did not send
    // (cleared storage, a second device) join `today`, so they are not offered again.
    const hist = history && Array.isArray(history.entries) ? { lines: H.detailLines(history.entries, tz), summary: history.summary || "", passed: H.passedToday(history.entries, req.day, tz) } : null;
    if (hist) { req.today = mergeToday(req.today, H.todayEvents(history.entries, req.day, tz)); }
    const p = buildPrompt(req, bank, { intake, notes: allNotes, tz, history: hist });
    const ctx = { day: req.day, nowMin: S.mins(req.now), calendar: req.context.calendar, buffer: req.buffer, bank: p.byId, banned: S.bannedToday(req), bannedCats: S.recentlyDeclined(req) };

    // Asks the model whether each card makes sense for the time left. Returns { flagged: [card id], reasons: [text] },
    // or null if the check could not be made (then the screen goes out unchecked, as it did before the check existed).
    async function selfCheck(bundle) {
      const items = reviewItems(bundle, ctx.calendar, req.today);
      if (!items.length) { return null; }
      let r;
      try { r = await deps.llm({ system: REVIEW_RULES, prompt: reviewPrompt(items), schema: REVIEW_SCHEMA, maxTokens: 1500 }); }
      catch (e) { return null; }
      usageIn += r.usage ? r.usage.in : 0; usageOut += r.usage ? r.usage.out : 0;
      const j = parse(r.text);
      if (!j || !Array.isArray(j.checks)) { return null; }
      const flagged = [], reasons = [];
      for (const c of j.checks) {
        const it = c && items[c.n - 1];
        if (!it || c.makes_sense !== false) { continue; }
        flagged.push(it.cid);
        reasons.push('"' + it.card.label + '" at ' + S.hhmm(it.start) + " (" + it.f.free + " min free): " + S.clean(c.reason, 120));
      }
      return { flagged, reasons };
    }

    // What produced the screen, saved with it (history.screenItem) and never sent to the phone. No prompt text.
    const metaOf = (src, attempts, flagged) => ({
      src, attempts, flagged: typeof flagged === "number" ? flagged : null, rules: RULES_HASH, model: deps.model || null,
      history_lines: hist ? hist.lines.length : 0, passed_count: hist ? hist.passed.length : 0, summary_chars: hist ? String(hist.summary || "").length : 0,
      tokens_in: usageIn, tokens_out: usageOut
    });
    let prompt = p.prompt, usageIn = 0, usageOut = 0, attempts = 0, last = [], finish = null, fallback = null;
    // Rejection reasons for the log: the text after "<card name>: " only, so no card content is logged.
    const kinds = (ps) => ps.slice(0, 6).map((x) => { const t = String(x).replace(/^.*?: /, ""); return (/^does not fit/.test(t) ? t : t.replace(/\(.*$/, "")).slice(0, 80); });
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
          // The start of a stretch must be broad. One retry; after that whatever came is sent.
          const rn = built.bundle.nodes[built.bundle.root];
          // Broad means a category of one to three words with no "or" and no list.
          const broad = (id) => { const c = built.bundle.cards[id]; return c.opens && c.text.split(/\s+/).length <= 3 && c.label.split(/\s+/).length <= 3 && !/\bor\b|[,;/&]/i.test(c.text + " " + c.label); };
          if (broadFirst && !req.path.length && attempts < 2 && rn.cards.filter(broad).length < 2) {
            last = ["the first screen must be 3 or 4 broad categories (category: true, duration_min 0) of one or two plain words each, such as Relax, Move, Housekeeping, with no \"or\", no lists and no times of day, not specific things to do"];
            prompt = p.prompt + "\n\nYour previous screen was rejected. Reasons:\n- " + last.join("\n- ") + "\nWrite a new screen that fixes these.";
            continue;
          }
          let flagged = 0;
          const chk = await selfCheck(built.bundle);
          if (chk && chk.flagged.length) {
            flagged = chk.flagged.length;
            if (attempts < 2) {
              last = chk.reasons;
              // If the retry comes to nothing, this first screen, minus the flagged cards, is still better than an error.
              const kept = JSON.parse(JSON.stringify(built.bundle));
              if (prune(kept, chk.flagged)) { fallback = kept; }
              prompt = p.prompt + "\n\nYour previous screen was checked and these cards do not make sense for the time left:\n- " + chk.reasons.slice(0, 10).join("\n- ") + "\nWrite a new screen without them, and with nothing like them.";
              continue;
            }
            // Second try and still flagged: send what is left, unless that leaves the first screen empty.
            const copy = JSON.parse(JSON.stringify(built.bundle));
            if (prune(copy, chk.flagged)) { built.bundle = copy; }
          }
          log({ evt: "next", ok: true, attempts, flagged, intake_chars: intake ? Math.min(String(intake).length, MAX_INTAKE_CHARS) : 0, notes: allNotes.length, history_lines: hist ? hist.lines.length : 0, tokens_in: usageIn, tokens_out: usageOut, cards: Object.keys(built.bundle.cards).length, dropped: built.problems.length });
          return { status: 200, meta: metaOf("model", attempts, flagged), body: Object.assign({ generated_at: new Date().toISOString() }, built.bundle) };
        }
      }
      prompt = p.prompt + "\n\nYour previous screen was rejected. Reasons:\n- " + last.slice(0, 10).join("\n- ") + "\nWrite a new screen that fixes these.";
    }
    if (fallback) {
      log({ evt: "next", ok: true, attempts: 2, flagged: "kept-first", tokens_in: usageIn, tokens_out: usageOut, cards: Object.keys(fallback.cards).length });
      return { status: 200, meta: metaOf("model_pruned", 2, "kept-first"), body: Object.assign({ generated_at: new Date().toISOString() }, fallback) };
    }
    const fb = bankFallback(p.byId, req, ctx);
    const fr = S.freeMinutes(ctx.nowMin, ctx.calendar);
    log({ evt: "next", ok: !!fb, fallback: !!fb, attempts: 2, free: fr.free, buffer: fr.during ? 0 : ctx.buffer, tokens_in: usageIn, tokens_out: usageOut, dropped: last.length, finish, reasons: kinds(last) });
    if (fb) { return { status: 200, meta: metaOf("bank_fallback", 2, 0), body: Object.assign({ generated_at: new Date().toISOString() }, fb) }; }
    return { status: 502, body: { error: "no_valid_screen" } };
  };
}

module.exports = { makeNext, buildPrompt, mergeNotes, SCHEMA, bankView, MAX_INTAKE_CHARS, MAX_NOTES };
