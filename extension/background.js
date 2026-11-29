"use strict";
/* global FoxContext */

const DEFAULTS = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-transcribe",
  language: "",
  useContext: true,
  // auto: send a separate keywords field to gpt-transcribe, fold the terms
  // into the prompt for Whisper-style servers.
  keywordsMode: "auto",
  maxKeywords: 20,
  correctionModel: "",
  showButton: true,
};

async function settings() {
  return { ...DEFAULTS, ...(await browser.storage.local.get(Object.keys(DEFAULTS))) };
}

browser.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-dictation") return;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab) browser.tabs.sendMessage(tab.id, { type: "toggle" }).catch(() => {});
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === "settings") return settings();
  if (msg.type === "transcribe") {
    return transcribe(msg).catch((e) => ({ error: e.message || String(e) }));
  }
  return false;
});

const endpoint = (s, path) => s.baseUrl.replace(/\/+$/, "") + path;

function headers(s) {
  return s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {};
}

async function transcribe({ audio, mime, context }) {
  const s = await settings();
  const isGpt = /^gpt-.*transcribe/.test(s.model);
  const keywordField = s.keywordsMode === "field" || (s.keywordsMode === "auto" && isGpt);

  let prompt = "";
  let keywords = [];
  if (s.useContext && context) {
    keywords = FoxContext.cleanKeywords(context.keywords || []).slice(0, s.maxKeywords);
    prompt = FoxContext.buildPrompt({
      keywords: keywordField ? [] : keywords,
      before: context.before,
      // Instruction-following models benefit from a description; Whisper
      // would only copy it into the transcript.
      description: isGpt ? context.description : "",
    });
  }

  const form = new FormData();
  const ext = /ogg/.test(mime) ? "ogg" : /mp4/.test(mime) ? "mp4" : "webm";
  form.append("file", new Blob([audio], { type: mime }), `speech.${ext}`);
  form.append("model", s.model);
  form.append("response_format", "json");
  if (prompt) form.append("prompt", prompt);
  if (keywordField) for (const k of keywords) form.append("keywords[]", k);
  if (s.language) {
    if (isGpt) form.append("languages[]", s.language);
    else form.append("language", s.language);
  }

  const url = endpoint(s, "/audio/transcriptions");
  const res = await fetch(url, { method: "POST", headers: headers(s), body: form }).catch(() => {
    throw new Error(`Could not reach the transcription server at ${s.baseUrl}. Check Foxcription's settings.`);
  });
  if (!res.ok) throw new Error(`Transcription failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  let text = ((await res.json()).text || "").trim();

  // Whisper can echo its prompt back on silence or noise.
  if (prompt && text.length > 20 && squash(prompt).includes(squash(text))) text = "";

  let corrected = null;
  if (text && s.correctionModel && s.useContext) {
    corrected = await correct(s, text, context, keywords).catch(() => null);
  }
  return { text: corrected ?? text, raw: text, prompt, keywords };
}

const squash = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const CORRECTION_SYSTEM = `You fix speech recognition errors in dictated text.
You get a raw transcript and context from the web page where it will be typed.
Correct only words that were clearly misheard, especially names and terms whose
spelling the context shows, and fix obvious punctuation. Never rephrase, answer,
summarise, or add content. If nothing needs fixing, return the transcript as is.
Reply with the corrected transcript only.`;

async function correct(s, text, context, keywords) {
  const user = [
    context.title && `Page title: ${context.title}`,
    context.label && `Text field: ${context.label}`,
    context.before && `Text before the cursor: …${FoxContext.tail(context.before, 600)}`,
    keywords.length && `Terms on the page: ${keywords.join(", ")}`,
    context.nearby && `Nearby page text: ${FoxContext.tail(context.nearby, 1200)}`,
    `\nTranscript:\n${text}`,
  ].filter(Boolean).join("\n");

  const res = await fetch(endpoint(s, "/chat/completions"), {
    method: "POST",
    headers: { ...headers(s), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: s.correctionModel,
      messages: [{ role: "system", content: CORRECTION_SYSTEM }, { role: "user", content: user }],
    }),
  });
  if (!res.ok) return null;
  const out = ((await res.json()).choices?.[0]?.message?.content || "").trim();
  // Keep the correction only if it changed a few words, not the meaning.
  const { distance, words } = FoxContext.wordDistance(text, out);
  return out && distance <= Math.max(2, Math.ceil(words * 0.34)) ? out : null;
}
