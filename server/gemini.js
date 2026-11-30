"use strict";
// Gemini over plain REST (Node 22 has fetch; no dependency). The key goes in a header, never in the URL, and
// nothing from the prompt or the reply is put in an error message, so logs stay free of personal content.
const BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

function makeGemini({ apiKey, model, fetchFn, timeoutMs }) {
  const f = fetchFn || fetch;
  return async function generate({ system, prompt, schema, maxTokens }) {
    if (!apiKey) { throw new Error("gemini key not set"); }
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, maxOutputTokens: maxTokens || 4000 }
    };
    const r = await f(BASE + encodeURIComponent(model) + ":generateContent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs || 20000)
    });
    if (!r.ok) {
      let msg = "";
      try { msg = String(((await r.json()).error || {}).status || ""); } catch (e) { /* not json */ }
      throw new Error("gemini " + r.status + (msg ? " " + msg : ""));
    }
    const j = await r.json();
    const cand = (j.candidates || [])[0];
    if (!cand || !cand.content || !Array.isArray(cand.content.parts)) { throw new Error("gemini returned no candidate" + (cand && cand.finishReason ? " (" + cand.finishReason + ")" : "")); }
    const text = cand.content.parts.map((p) => p.text || "").join("");
    const u = j.usageMetadata || {};
    return { text, finish: cand.finishReason || null, usage: { in: u.promptTokenCount || 0, out: u.candidatesTokenCount || 0, thoughts: u.thoughtsTokenCount || 0, cached: u.cachedContentTokenCount || 0 } };
  };
}

module.exports = { makeGemini };
