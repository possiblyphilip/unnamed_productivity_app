"use strict";
// Keeps the Help screen (js/help.js) in step with the app (js/app.js). Fails when the app has a gesture, action, lens
// or menu screen that the help neither covers nor skips, and when the help names one the app no longer has.
// Run after any change to what a person can do: node tools/check-help.js
const fs = require("fs");
const path = require("path");
const Help = require("../js/help.js");
const Log = require("../js/log.js");
const src = fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf8");

const found = new Set();
Log.EVENT_TYPES.forEach((t) => found.add("g:" + t));
for (const m of src.matchAll(/\bact === "([a-z]+)"/g)) { found.add("a:" + m[1]); }
for (const m of src.matchAll(/data-act="([a-z]+)"/g)) { found.add("a:" + m[1]); }
for (const m of src.matchAll(/\bact = "([a-z]+)"/g)) { found.add("a:" + m[1]); }
for (const m of src.matchAll(/\bitem\("([a-z]+)",/g)) { found.add("m:" + m[1]); }
const lensLine = src.match(/var LENS_IDS = \{([^}]*)\}/);
if (!lensLine) { console.error("FAIL could not find LENS_IDS in js/app.js; update tools/check-help.js"); process.exit(1); }
for (const m of lensLine[1].matchAll(/([a-z]+):/g)) { found.add("l:" + m[1]); }

const covered = new Set();
Help.sections.forEach((s) => s.items.forEach((it) => {
  if (!it.title || !it.text || !Array.isArray(it.keys) || !it.keys.length) { console.error("FAIL help item needs a title, text and keys:", JSON.stringify(it.title)); process.exitCode = 1; }
  it.keys.forEach((k) => covered.add(k));
}));
const skipped = new Set(Object.keys(Help.skip));

let bad = 0;
const missing = [...found].filter((k) => !covered.has(k) && !skipped.has(k)).sort();
const stale = [...covered, ...skipped].filter((k) => !found.has(k)).sort();
const both = [...skipped].filter((k) => covered.has(k)).sort();
if (missing.length) { bad++; console.log("FAIL the app has these, and js/help.js neither covers nor skips them (add an item, or add to skip with a reason):\n  " + missing.join("\n  ")); }
if (stale.length) { bad++; console.log("FAIL js/help.js names these, and js/app.js no longer has them (remove them):\n  " + stale.join("\n  ")); }
if (both.length) { bad++; console.log("FAIL these are both covered and skipped in js/help.js:\n  " + both.join("\n  ")); }
Object.keys(Help.skip).forEach((k) => { if (!Help.skip[k]) { bad++; console.log("FAIL skip needs a reason:", k); } });

if (!bad && !process.exitCode) { console.log("help covers " + found.size + " things in the app (" + covered.size + " described, " + skipped.size + " skipped)"); }
else { process.exitCode = 1; }
