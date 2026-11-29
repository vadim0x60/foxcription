// Context handling for Foxcription: ranks rare page terms, builds the
// transcription prompt, and fits a transcript into the surrounding text.
// Runs in content scripts, the background page, and Node tests.
(function (root) {
  "use strict";

  const COMMON = root.FOX_COMMON_WORDS ||
    (typeof require === "function" ? require("./common-words.js") : []);
  const RANK = new Map(COMMON.map((w, i) => [w, i]));

  // Words this frequent never help: the model already gets them right.
  const COMMON_CUTOFF = 3000;

  const TOKEN = /[\p{L}\p{N}](?:[\p{L}\p{N}'’+#]|[._-](?=[\p{L}\p{N}]))*/gu;

  // The list has base forms only, so "dashboards" or "discussed" must match too.
  const INFLECTIONS = [[/ies$/, "y"], [/es$/, ""], [/s$/, ""], [/ied$/, "y"], [/ed$/, ""], [/d$/, ""],
    [/ing$/, ""], [/ing$/, "e"], [/(\p{L})\1ing$/u, "$1"], [/(\p{L})\1ed$/u, "$1"], [/ly$/, ""], [/er$/, ""], [/est$/, ""]];

  function rank(lower) {
    let best = RANK.get(lower);
    for (const [re, rep] of INFLECTIONS) {
      if (!re.test(lower)) continue;
      const r = RANK.get(lower.replace(re, rep));
      if (r !== undefined && (best === undefined || r < best)) best = r;
    }
    return best;
  }

  function rarity(lower) {
    const r = rank(lower);
    if (r === undefined) return 1;
    if (r < COMMON_CUTOFF) return 0;
    return 0.5 * (r - COMMON_CUTOFF) / (COMMON.length - COMMON_CUTOFF);
  }

  function shape(form) {
    if (/^[\p{Lu}\p{N}]{2,}$/u.test(form)) return 1.5;                 // NASA, GPT4
    if (/\p{Ll}\p{Lu}|\p{L}\p{N}|\p{N}\p{L}|[._+#-]/u.test(form)) return 1.5; // iPhone, gpt-4o, Node.js
    return 1;
  }

  const isCap = (t) => /^\p{Lu}/u.test(t);

  // sources: [{ text, weight }]. Higher weight = closer to the text field.
  // Returns the most useful terms (rare words and capitalised phrases),
  // best first, in the casing the page uses most.
  function extractKeywords(sources, { limit = 20 } = {}) {
    const terms = new Map(); // lower -> { forms, freq, caps, count }
    const phrases = new Map();
    const bump = (map, key, form, weight, capital) => {
      let t = map.get(key);
      if (!t) map.set(key, (t = { forms: new Map(), freq: 0, caps: 0, count: 0 }));
      t.forms.set(form, (t.forms.get(form) || 0) + weight);
      t.freq += weight;
      t.count += 1;
      if (capital) t.caps += 1;
    };

    for (const { text, weight } of sources) {
      if (!text || !weight) continue;
      let run = [];
      let lastEnd = -1;
      const flush = () => {
        for (let n = 2; n <= 3; n++) {
          for (let i = 0; i + n <= run.length; i++) {
            const words = run.slice(i, i + n);
            const form = words.join(" ");
            bump(phrases, form.toLowerCase(), form, weight, true);
          }
        }
        run = [];
      };
      for (const m of text.matchAll(TOKEN)) {
        let form = m[0].replace(/['’]s$/u, "");
        const gap = lastEnd < 0 ? "" : text.slice(lastEnd, m.index);
        lastEnd = m.index + m[0].length;
        if (gap !== " ") flush();
        if (!/\p{L}/u.test(form) || form.length > 32) { flush(); continue; }
        const lower = form.toLowerCase();
        const acronym = /^[\p{Lu}\p{N}]{2,}$/u.test(form);
        if (isCap(form)) run.push(form); else flush();
        // Short words still join a name ("Siobhan Ní Bhriain") but are not terms.
        if (form.length < 3 && !acronym) continue;
        bump(terms, lower, form, weight, isCap(form));
      }
      flush();
    }

    const scoreTerm = (lower, t) => {
      const rare = rarity(lower);
      if (!rare) return 0;
      const form = bestForm(t);
      // Capitalised mid-sentence too: likely a name, not just a long word.
      const proper = 1 + 0.5 * (t.caps / t.count);
      return rare * shape(form) * proper * Math.log2(1 + t.freq);
    };

    const ranked = [];
    const termScore = new Map();
    for (const [lower, t] of terms) {
      const s = scoreTerm(lower, t);
      termScore.set(lower, s);
      if (s > 0) ranked.push({ term: bestForm(t), score: s, parts: [lower] });
    }
    for (const [lower, p] of phrases) {
      if (p.count < 2) continue; // one-off capitalised runs are usually headings
      const parts = lower.split(" ");
      // A phrase is worth its rarest word, scaled by how often that word
      // appears inside the phrase; longer complete names win ties.
      let best = 0;
      for (const w of parts) {
        const s = termScore.get(w) || 0;
        if (s > 0) best = Math.max(best, s * Math.min(1, p.freq / terms.get(w).freq));
      }
      if (best > 0) ranked.push({ term: bestForm(p), score: best * (1 + 0.05 * parts.length), parts });
    }
    ranked.sort((a, b) => b.score - a.score);

    // A chosen phrase covers its words; a chosen word makes its phrases redundant
    // only when the phrase adds nothing rare.
    const out = [];
    const covered = new Set();
    for (const r of ranked) {
      if (out.length >= limit) break;
      if (r.parts.length === 1 && covered.has(r.parts[0])) continue;
      if (r.parts.length > 1 && r.parts.every((w) => covered.has(w) || !rarity(w))) continue;
      out.push(r.term);
      r.parts.forEach((w) => covered.add(w));
    }
    return out;
  }

  function bestForm(t) {
    let best = "", n = -1;
    for (const [f, c] of t.forms) if (c > n) { best = f; n = c; }
    return best;
  }

  const squash = (s) => s.replace(/\s+/g, " ").trim();

  function tail(text, max) {
    const t = squash(text);
    if (t.length <= max) return t;
    const cut = t.slice(t.length - max);
    const sp = cut.indexOf(" ");
    return sp >= 0 ? cut.slice(sp + 1) : cut;
  }

  // Whisper-style models read the prompt as "the transcript so far": a short
  // spelling list, then the text right before the cursor, closest to the audio.
  // Budget is in characters; Whisper allows about 224 tokens (~800 chars).
  function buildPrompt({ keywords = [], before = "", description = "", budget = 800 }) {
    const prev = tail(before, Math.floor(budget * 0.6));
    let room = budget - prev.length - (description ? description.length + 1 : 0) - 2;
    const kept = [];
    for (const k of keywords) {
      if (k.length + 2 > room) break;
      kept.push(k);
      room -= k.length + 2;
    }
    const parts = [];
    if (description) parts.push(description);
    if (kept.length) parts.push(kept.join(", ") + ".");
    if (prev) parts.push(prev);
    return parts.join(" ");
  }

  // The gpt-transcribe keywords field rejects these characters.
  const cleanKeywords = (list) =>
    list.map((k) => k.replace(/[<>\r\n]+/g, " ").trim()).filter(Boolean);

  const EVERYDAY = new Set(COMMON.slice(0, 500));

  // Adjust spacing, capitalisation, and final punctuation so the transcript
  // reads as a continuation of `before` and runs into `after`.
  function fitInsertion(text, before = "", after = "", { singleLine = false } = {}) {
    let t = text.trim();
    if (singleLine) t = t.replace(/\s*\n+\s*/g, " ");
    if (!t) return "";

    const sentenceStart = /^\s*$/.test(before) || /[.!?…]["'”’)]?\s*$/u.test(before) || /\n\s*$/.test(before);
    const first = t.match(/^\p{L}[\p{L}'’]*/u);
    if (sentenceStart) {
      t = t.charAt(0).toUpperCase() + t.slice(1);
    } else if (first) {
      const w = first[0];
      const pronounI = /^I(['’]|$)/.test(w);
      if (!pronounI && /^\p{Lu}\p{Ll}*$/u.test(w) && EVERYDAY.has(w.toLowerCase())) {
        t = w.toLowerCase() + t.slice(w.length);
      }
    }

    if (/^\s*\p{Ll}/u.test(after)) t = t.replace(/[.。]$/u, "");

    if (before && !/[\s(\[{"'“‘\/-]$/u.test(before) && !/^[,.;:!?)\]}]/.test(t)) t = " " + t;
    if (after && !/^[\s,.;:!?)\]}"'”’]/u.test(after)) t = t + " ";
    return t;
  }

  // Word-level edit distance, used to reject over-eager LLM corrections.
  function wordDistance(a, b) {
    const x = squash(a).toLowerCase().split(" ").filter(Boolean);
    const y = squash(b).toLowerCase().split(" ").filter(Boolean);
    let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
    for (let i = 1; i <= x.length; i++) {
      const cur = [i];
      for (let j = 1; j <= y.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return { distance: prev[y.length], words: x.length };
  }

  // Whether a control's label, title, class, or icon name says it is the
  // site's own dictation button ("Search by voice", "Dictate button",
  // class "micButton"). Voice-message recorders and voice-chat modes are not
  // dictation, so they do not count.
  function isMicControl(text) {
    const t = String(text || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
    if (/\bvoice\s*(message|note|memo|mode|chat|call)/i.test(t)) return false;
    return /\b(mic|microphone|dictat\w*|voice|speech\s*(to\s*text|input|recognition))\b/i.test(t);
  }

  const api = { extractKeywords, buildPrompt, cleanKeywords, fitInsertion, wordDistance, tail, isMicControl };
  root.FoxContext = api;
  if (typeof module !== "undefined") module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
