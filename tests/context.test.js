"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../extension/lib/context.js");

const BODY = `Home · Projects · Issues · Settings · Help
Since we upgraded Traefik last week, the pyannote diarization job cannot read the Zarr shards.
Siobhan Ní Bhriain said the people discussed it. Siobhan Ní Bhriain will check XGBoost results.
We talked about the weather, the meeting, and lunch plans for the team.`;

test("ranks rare page terms and drops everyday words, including inflected ones", () => {
  const k = C.extractKeywords([{ text: BODY, weight: 1 }]);
  for (const t of ["Traefik", "pyannote", "Zarr", "XGBoost"]) assert.ok(k.includes(t), `${t} in ${k}`);
  for (const t of ["upgraded", "discussed", "talked", "meeting", "weather", "Settings", "people"]) {
    assert.ok(!k.map((x) => x.toLowerCase()).includes(t.toLowerCase()), `${t} not in ${k}`);
  }
});

test("keeps full names that recur as phrases", () => {
  const k = C.extractKeywords([{ text: BODY, weight: 1 }]);
  assert.ok(k.includes("Siobhan Ní Bhriain"), String(k));
});

test("terms near the field outrank terms elsewhere on the page", () => {
  const k = C.extractKeywords([
    { text: "Zarr Zarr Traefik", weight: 1 },
    { text: "Reply to Caoimhe", weight: 3 },
  ], { limit: 2 });
  assert.deepEqual(k, ["Caoimhe", "Zarr"]);
});

test("prompt lists terms, then ends with the most recent text before the cursor", () => {
  const before = "old opening words that should be cut. " + "filler ".repeat(200) + "and finally the last words";
  const p = C.buildPrompt({ keywords: ["Traefik", "Zarr"], before, budget: 300 });
  assert.ok(p.length <= 300, p.length);
  assert.ok(p.startsWith("Traefik, Zarr."), p);
  assert.ok(p.endsWith("and finally the last words"), p);
  assert.ok(!p.includes("opening"), p);
});

test("prompt drops terms that do not fit instead of cutting the preceding text", () => {
  const p = C.buildPrompt({ keywords: ["a".repeat(50), "b".repeat(50)], before: "hello there", budget: 80 });
  assert.equal(p, `${"a".repeat(50)}. hello there`);
});

test("keyword cleanup removes characters the API rejects", () => {
  assert.deepEqual(C.cleanKeywords(["<b>Zarr</b>", "a\nb", " "]), ["b Zarr /b", "a b"]);
});

test("transcript continues the sentence it is inserted into", () => {
  assert.equal(C.fitInsertion("Then we restart it.", "I think", " and wait"), " then we restart it");
  assert.equal(C.fitInsertion("London is fine.", "I think", ""), " London is fine.");
  assert.equal(C.fitInsertion("I agree.", "Well,", ""), " I agree.");
  assert.equal(C.fitInsertion("hello there.", "Done.", ""), " Hello there.");
  assert.equal(C.fitInsertion("hello", "", ""), "Hello");
  assert.equal(C.fitInsertion("see below", "(", ")"), "see below");
  assert.equal(C.fitInsertion("The", "x", "y"), " the ");
  assert.equal(C.fitInsertion(", right?", "Fine", ""), ", right?");
  assert.equal(C.fitInsertion("one\ntwo", "", "", { singleLine: true }), "One two");
  assert.equal(C.fitInsertion("   ", "a", "b"), "");
});

test("word distance counts word edits, ignoring case and spacing", () => {
  assert.deepEqual(C.wordDistance("The Tsar shards", "the  Zarr shards"), { distance: 1, words: 3 });
  assert.deepEqual(C.wordDistance("a b c", "c"), { distance: 2, words: 3 });
});

test("recognises a site's dictation button but not voice messages or look-alike words", () => {
  for (const s of ["Search by voice", "Dictate button", "micButton", "voice-search-icon", "Start dictation", "Use microphone", "speech_to_text"]) {
    assert.ok(C.isMicControl(s), s);
  }
  for (const s of ["Send voice message", "Start voice mode", "Record voice note", "Microsoft", "Dynamic", "speech-bubble comments", "Attach files", ""]) {
    assert.ok(!C.isMicControl(s), s);
  }
});
