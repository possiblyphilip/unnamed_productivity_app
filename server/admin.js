#!/usr/bin/env node
"use strict";
// Run from your machine with your AWS credentials (AWS_PROFILE=unconscious).
//   node server/admin.js add-user kyra
//   node server/admin.js add-device kyra-ab12
//   node server/admin.js revoke <token>
//   node server/admin.js set-intake <user id> <file>   (replaces)   |   add-intake <user id> <file>   (adds)
//   node server/admin.js get-intake <user id> <file>   (saves the stored text to a file; refuses to overwrite one)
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
  } else { console.error("usage: add-user <name> | add-device <user id> | revoke <token> | set-intake <user id> <file> | add-intake <user id> <file> | get-intake <user id> <file>"); process.exit(2); }
})().catch((e) => { console.error(e.message); process.exit(1); });
