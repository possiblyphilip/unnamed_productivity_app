#!/usr/bin/env node
"use strict";
// Run from your machine with your AWS credentials (AWS_PROFILE=unconscious).
//   node server/admin.js add-user kyra
//   node server/admin.js add-device kyra-ab12
//   node server/admin.js revoke <token>
//   node server/admin.js set-intake <user id> <file>   (replaces)   |   add-intake <user id> <file>   (adds)
//   node server/admin.js get-intake <user id> <file>   (saves the stored text to a file; refuses to overwrite one)
//   get-history <user id> <file>   (saves what the model reads of earlier screens, newest 14 days, as text; refuses to overwrite)
//   get-tree <user id> [YYYY-MM-DD] [file]   (what she was shown, in order, as a tree per screen, newest day first; default last 7 days; with a file it is saved, and refuses to overwrite)
//   new-life-epoch <user id>       (history before now stops being read in detail or counted; nothing is deleted)
//   delete-history <user id> <YYYY-MM-DD>   (permanently deletes saved screens and impressions before that date, and the summary)
// Needs UC_API (the function URL) and, for setup links, UC_APP (where the app is hosted).
// The SDK is not installed locally: run `npm i --no-save @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb` once in server/.
const crypto = require("crypto");
const { dynamo } = require("./store");
const { hash } = require("./app");

const store = dynamo(process.env.TABLE || "uc-data");
const [cmd, arg] = process.argv.slice(2);

function link(token) {
  const app = process.env.UC_APP || "<app url>";
  return app + "#setup=" + token + "&api=" + encodeURIComponent(process.env.UC_API || "<function url>");
}
async function device(user) {
  const token = crypto.randomBytes(32).toString("base64url");
  await store.put({ pk: "DEVICE#" + hash(token), sk: "DEVICE", user, created: Date.now() });
  return token;
}
(async () => {
  if (cmd === "add-user" && arg) {
    const user = arg.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24) + "-" + crypto.randomBytes(3).toString("hex");
    await store.put({ pk: "USER#" + user, sk: "PROFILE", name: arg, profile_version: 0, created: Date.now() });
    console.log("user id:", user, "\nsetup link:", link(await device(user)));
  } else if (cmd === "add-device" && arg) {
    if (!(await store.get("USER#" + arg, "PROFILE"))) { throw new Error("no such user id"); }
    console.log("setup link:", link(await device(arg)));
  } else if (cmd === "revoke" && arg) {
    await store.del("DEVICE#" + hash(arg), "DEVICE"); console.log("revoked");
  } else if (cmd === "set-intake" && arg && process.argv[4]) {
    // Stores an interview transcript as text for the model to read. Replaces any earlier one. Prints only the size.
    const text = require("fs").readFileSync(process.argv[4], "utf8");
    if (!text.trim() || Buffer.byteLength(text) > 300 * 1024) { throw new Error("transcript is empty or over 300 KB"); }
    if (!(await store.get("USER#" + arg, "PROFILE"))) { throw new Error("no such user id"); }
    await store.put({ pk: "USER#" + arg, sk: "INTAKE", text, chars: text.length, updated: Date.now() });
    console.log("stored", text.length, "characters");
  } else if (cmd === "add-intake" && arg && process.argv[4]) {
    // Adds a file to the stored text under a dated divider (what the app's Save does). Prints only the size.
    const add = require("fs").readFileSync(process.argv[4], "utf8").trim();
    const row = await store.get("USER#" + arg, "INTAKE");
    if (!add) { throw new Error("file is empty"); }
    if (!row) { throw new Error("nothing stored yet: use set-intake first"); }
    const text = row.text.replace(/\s+$/, "") + "\n\n--- Added " + new Date().toISOString().slice(0, 10) + " ---\n\n" + add;
    if (text.length > 150000) { throw new Error("would pass the 150,000 character limit"); }
    await store.put({ pk: "USER#" + arg, sk: "INTAKE", text, chars: text.length, updated: Date.now() });
    console.log("stored", text.length, "characters");
  } else if (cmd === "get-intake" && arg && process.argv[4]) {
    // Saves the stored text to a file so it can be edited and put back with set-intake. Prints only the size.
    const fs = require("fs");
    const row = await store.get("USER#" + arg, "INTAKE");
    if (!row) { throw new Error("nothing stored for that user id"); }
    if (fs.existsSync(process.argv[4])) { throw new Error("that file already exists: choose a new name"); }
    fs.writeFileSync(process.argv[4], row.text, { mode: 0o600 });
    console.log("saved", row.text.length, "characters to", process.argv[4]);
  } else if (cmd === "get-history" && arg && process.argv[4]) {
    // The same join the model reads, as plain text, so you can see what it was told. Prints only the size.
    const fs = require("fs"), H = require("./history");
    if (fs.existsSync(process.argv[4])) { throw new Error("that file already exists: choose a new name"); }
    const pk = "USER#" + arg, p = await store.get(pk, "PROFILE");
    if (!p) { throw new Error("no such user id"); }
    const tz = p.tz || "America/Los_Angeles", to = Date.now(), from = Math.max(to - 14 * 24 * 3600 * 1000, p.history_since || 0);
    const pad = (n) => String(Math.max(0, Math.floor(n))).padStart(13, "0");
    const rows = (prefix, a, b) => store.range(pk, prefix + pad(a), prefix + pad(b) + "#\uffff");
    const imps = (await rows("IMP#", from, to)).map((i) => i.rec), screens = await rows("SCREEN#", from - H.SCREEN_LEAD_MS, to);
    const list = H.withOutcomes(H.entries(imps, H.cardIndex(screens), {}));
    const sum = await store.get(pk, "HISTSUM");
    const text = H.renderSummary(sum, tz) + "\n\n" + list.map((e) => H.stamp(e.t, tz) + " " + JSON.stringify(e)).join("\n") + "\n";
    fs.writeFileSync(process.argv[4], text, { mode: 0o600 });
    console.log("saved", list.length, "screens to", process.argv[4]);
  } else if (cmd === "get-tree" && arg) {
    const fs = require("fs"), H = require("./history");
    const a = process.argv.slice(4), day = a.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)), file = a.find((x) => x !== day);
    if (file && fs.existsSync(file)) { throw new Error("that file already exists: choose a new name"); }
    const pk = "USER#" + arg, p = await store.get(pk, "PROFILE");
    if (!p) { throw new Error("no such user id"); }
    const tz = p.tz || "America/Los_Angeles", DAY = 24 * 3600 * 1000;
    const base = day ? Date.parse(day + "T12:00:00Z") : Date.now();
    const from = day ? base - 18 * 3600 * 1000 : base - 7 * DAY, to = day ? base + 18 * 3600 * 1000 : base;
    const pad = (n) => String(Math.max(0, Math.floor(n))).padStart(13, "0");
    const rows = (prefix, x, y) => store.range(pk, prefix + pad(x), prefix + pad(y) + "#\uffff");
    const imps = (await rows("IMP#", from, to + DAY)).map((i) => i.rec), screens = await rows("SCREEN#", from - H.SCREEN_LEAD_MS, to);
    const byDay = {};
    H.treeOf(screens, imps).forEach((t) => { const d = H.stamp(t.t, tz).slice(0, 10); if (!day || d === day) { (byDay[d] = byDay[d] || []).push(t); } });
    const out = [];
    for (const d of Object.keys(byDay).sort().reverse()) {
      const st = await store.get(pk, "STATS#" + d);
      out.push("== " + d + (st ? "  model ok " + st.model_ok + ", pruned " + (st.model_pruned || 0) + ", bank fallback " + st.bank_fallbacks + ", quiet " + st.quiet + ", model errors " + st.model_errors + ", cards the checker flagged " + st.checker_flagged : "  (no counts)"));
      // Group by visit when the phone sent one; the rest (older screens) are listed together at the end.
      const groups = {}, order = [];
      byDay[d].forEach((t) => { const v = (t.tree && t.tree.visit) || "no visit id"; if (!groups[v]) { groups[v] = []; order.push(v); } groups[v].push(t); });
      for (const v of order) { out.push("-- visit " + (v === "no visit id" ? v : v.slice(-5)) + (groups[v][0].t ? ", from " + H.stamp(groups[v][0].t, tz).slice(11, 16) : "")); out.push(H.renderTree(groups[v], tz)); }
    }
    const text = (out.join("\n") || "nothing found") + "\n";
    if (file) { fs.writeFileSync(file, text, { mode: 0o600 }); console.log("saved", out.length, "lines to", file); } else { process.stdout.write(text); }
  } else if (cmd === "new-life-epoch" && arg) {
    // Starts the history again from now. The old summary is kept under HISTSUM#<old start>; raw items stay.
    const pk = "USER#" + arg, p = await store.get(pk, "PROFILE");
    if (!p) { throw new Error("no such user id"); }
    const old = await store.get(pk, "HISTSUM");
    if (old) { await store.put(Object.assign({}, old, { sk: "HISTSUM#" + String(old.since || 0).padStart(13, "0") })); await store.del(pk, "HISTSUM"); }
    await store.update(pk, "PROFILE", { history_since: Date.now() });
    console.log("history now starts", new Date().toISOString());
  } else if (cmd === "delete-history" && arg && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[4] || "")) {
    const pk = "USER#" + arg, before = Date.parse(process.argv[4] + "T00:00:00Z");
    if (!(await store.get(pk, "PROFILE"))) { throw new Error("no such user id"); }
    let n = 0;
    for (const prefix of ["IMP#", "SCREEN#"]) {
      const rows = await store.range(pk, prefix, prefix + String(before).padStart(13, "0"));
      for (const r of rows) { await store.del(r.pk, r.sk); n++; }
    }
    await store.del(pk, "HISTSUM");
    console.log("deleted", n, "items and the summary (it is rebuilt from what is left)");
  } else { console.error("usage: add-user <name> | add-device <user id> | revoke <token> | set-intake <user id> <file> | add-intake <user id> <file> | get-intake <user id> <file> | get-history <user id> <file> | get-tree <user id> [YYYY-MM-DD] [file] | new-life-epoch <user id> | delete-history <user id> <YYYY-MM-DD>"); process.exit(2); }
})().catch((e) => { console.error(e.message); process.exit(1); });
