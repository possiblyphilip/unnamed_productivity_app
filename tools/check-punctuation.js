"use strict";
// Checks the wording rule in SPEC.md ("Punctuation"): a full sentence ends with punctuation, anything else does not.
// Covers the Help screen, the option bank, and the placeholders in js/app.js. Run: node tools/check-punctuation.js
const fs = require("fs");
const path = require("path");
const Help = require("../js/help.js");
const src = fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf8");
const END = /[.!?…]["”')]?$/;
const STOP = /[^.]\.$/;
let bad = 0, n = 0;
const fail = (where, what, s) => { bad++; console.log("FAIL " + where + ": " + what + ": " + JSON.stringify(s)); };
const fragment = (where, s) => { n++; if (STOP.test(s)) { fail(where, "a fragment ends with a full stop", s); } };
const sentence = (where, s) => { n++; if (!END.test(s)) { fail(where, "a sentence needs end punctuation", s); } };

Help.sections.forEach((sec) => {
  fragment("help section title", sec.title);
  if (sec.intro) { sentence("help intro of " + sec.title, sec.intro); }
  sec.items.forEach((it) => { fragment("help title", it.title); sentence("help text of " + it.title, it.text); });
});

for (const m of src.matchAll(/placeholder="([^"]*)"/g)) { fragment("placeholder", m[1]); }

for (const f of ["../private/bank.json", "../day_guide_intake_v2.json"]) {
  const file = path.join(__dirname, f);
  if (!fs.existsSync(file)) { continue; }
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const list = Array.isArray(j) ? j : (j.options || []);
  list.forEach((o) => { if (o && o.text) { fragment(path.basename(f) + " option text", o.text); } if (o && o.label) { fragment(path.basename(f) + " option label", o.label); } });
}

if (bad) { process.exitCode = 1; console.log(bad + " problem(s)"); } else { console.log("punctuation ok (" + n + " strings checked)"); }
