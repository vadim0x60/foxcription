"use strict";
/* global FoxContext */

(() => {
  if (window.__foxcription) return;
  window.__foxcription = true;

  const TEXT_INPUTS = new Set(["text", "search", "email", "url", "tel", ""]);
  const MAX_PAGE_TEXT = 100000;

  let state = "idle"; // idle | recording | busy
  let field = null;   // the field being dictated into, or the focused one
  let saved = null;   // caret position when recording started
  let recorder = null;
  let cancelled = false;
  let context = null;
  let showButton = true;

  browser.runtime.sendMessage({ type: "settings" }).then((s) => { showButton = s.showButton; });
  browser.storage.onChanged.addListener((c) => { if (c.showButton) { showButton = c.showButton.newValue; render(); } });

  // ---- fields --------------------------------------------------------------

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function editableOf(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.tagName === "TEXTAREA") return el.readOnly || el.disabled ? null : el;
    if (el.tagName === "INPUT") {
      return TEXT_INPUTS.has((el.getAttribute("type") || "").toLowerCase()) && !el.readOnly && !el.disabled ? el : null;
    }
    if (!el.isContentEditable) return null;
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    return el;
  }

  const isFormField = (el) => el.tagName === "INPUT" || el.tagName === "TEXTAREA";

  function saveSelection(el) {
    if (isFormField(el)) {
      const end = el.value.length;
      return { start: el.selectionStart ?? end, end: el.selectionEnd ?? end };
    }
    const sel = window.getSelection();
    if (sel.rangeCount && el.contains(sel.getRangeAt(0).startContainer)) return { range: sel.getRangeAt(0).cloneRange() };
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    return { range };
  }

  function aroundCaret(el, pos) {
    if (isFormField(el)) return { before: el.value.slice(0, pos.start), after: el.value.slice(pos.end) };
    const pre = document.createRange();
    pre.selectNodeContents(el);
    pre.setEnd(pos.range.startContainer, pos.range.startOffset);
    const post = document.createRange();
    post.selectNodeContents(el);
    post.setStart(pos.range.endContainer, pos.range.endOffset);
    return { before: pre.toString(), after: post.toString() };
  }

  function insert(el, text, pos) {
    el.focus();
    if (isFormField(el)) {
      el.setSelectionRange(pos.start, pos.end);
      // execCommand keeps undo history and notifies frameworks like React.
      if (!document.execCommand("insertText", false, text)) {
        el.setRangeText(text, pos.start, pos.end, "end");
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      }
      return;
    }
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(pos.range);
    if (!document.execCommand("insertText", false, text)) {
      pos.range.deleteContents();
      const node = document.createTextNode(text);
      pos.range.insertNode(node);
      pos.range.setStartAfter(node);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
  }

  // ---- context -------------------------------------------------------------

  function labelOf(el) {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(l.innerText);
    for (const attr of ["aria-labelledby", "aria-describedby"]) {
      for (const id of (el.getAttribute(attr) || "").split(/\s+/).filter(Boolean)) {
        const ref = document.getElementById(id);
        if (ref) parts.push(ref.innerText);
      }
    }
    for (const attr of ["aria-label", "placeholder", "title", "name"]) {
      const v = el.getAttribute(attr);
      if (v) parts.push(v);
    }
    return parts.join(" · ").replace(/\s+/g, " ").trim().slice(0, 300);
  }

  // The smallest ancestor with a fair amount of text: the email being
  // replied to, the issue above a comment box, the form around an input.
  function nearbyText(el) {
    let node = el.parentElement;
    while (node && node !== document.body) {
      const t = node.innerText || "";
      if (t.length > 1500) return t.slice(0, 20000);
      node = node.parentElement;
    }
    return "";
  }

  function gather(el, pos) {
    const { before, after } = aroundCaret(el, pos);
    const label = labelOf(el);
    const nearby = nearbyText(el);
    const sel = window.getSelection().toString();
    const meta = document.querySelector('meta[name="description"], meta[property="og:description"]');
    const headings = [...document.querySelectorAll("h1, h2, h3")].slice(0, 40).map((h) => h.innerText).join("\n");
    const sources = [
      { text: sel && !el.contains(window.getSelection().anchorNode) ? sel : "", weight: 4 },
      { text: label, weight: 3 },
      { text: before + "\n" + after, weight: 3 },
      { text: nearby, weight: 2 },
      { text: [document.title, meta && meta.content, headings].filter(Boolean).join("\n"), weight: 2 },
      { text: (document.body ? document.body.innerText : "").slice(0, MAX_PAGE_TEXT), weight: 1 },
    ];
    const keywords = FoxContext.extractKeywords(sources, { limit: 30 });
    const title = document.title.trim();
    const description = [label && `Dictation into the field "${label}"`, title && `on the page "${title}"`]
      .filter(Boolean).join(" ") + (label || title ? "." : "");
    return { before, after, label, title, nearby, keywords, description };
  }

  // ---- recording -----------------------------------------------------------

  async function start() {
    const el = editableOf(deepActive());
    if (!el) return toast("Click into a text field first.");
    field = el;
    saved = saveSelection(el);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      return toast(`Microphone unavailable: ${e.message}`);
    }
    const chunks = [];
    cancelled = false;
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (!cancelled) finish(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
    };
    recorder.start();
    state = "recording";
    render();
    // Read the page while the user talks, so it costs no latency.
    context = gather(el, saved);
  }

  function stop(cancel) {
    if (state !== "recording") return;
    cancelled = cancel;
    recorder.stop();
    state = cancel ? "idle" : "busy";
    render();
  }

  async function finish(blob) {
    try {
      const res = await browser.runtime.sendMessage({
        type: "transcribe",
        audio: await blob.arrayBuffer(),
        mime: blob.type,
        context,
      });
      if (res.error) throw new Error(res.error);
      if (!res.text) toast("No speech recognised.");
      else {
        const { before, after } = aroundCaret(field, saved);
        const text = FoxContext.fitInsertion(res.text, before, after, { singleLine: field.tagName === "INPUT" });
        insert(field, text, saved);
      }
    } catch (e) {
      toast(e.message);
    } finally {
      state = "idle";
      render();
    }
  }

  function toggle() {
    if (state === "recording") stop(false);
    else if (state === "idle") start();
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "toggle") return;
    // The command reaches every frame; only the one with the focused field acts.
    if (state === "recording" || (document.hasFocus() && editableOf(deepActive()))) toggle();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state === "recording") { e.stopPropagation(); stop(true); }
  }, true);

  // ---- floating button -----------------------------------------------------

  let host, button, toastEl, toastTimer;

  function ensureUi() {
    if (host) return;
    host = document.createElement("foxcription-ui");
    host.style.cssText = "all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        button { position: fixed; width: 28px; height: 28px; border-radius: 50%; border: 1px solid #0003;
          background: #fff; color: #333; box-shadow: 0 1px 4px #0003; cursor: pointer; padding: 0;
          display: flex; align-items: center; justify-content: center; opacity: .75; }
        button:hover { opacity: 1; }
        button[data-state=recording] { background: #e22850; color: #fff; opacity: 1; animation: pulse 1.2s infinite; }
        button[data-state=busy] { opacity: 1; cursor: progress; }
        button svg { display: none; }
        button[data-state=idle] .idle, button[data-state=recording] .recording, button[data-state=busy] .busy { display: block; }
        button[data-state=busy] svg { animation: spin 1s linear infinite; }
        @keyframes pulse { 50% { box-shadow: 0 0 0 6px #e2285044; } }
        @keyframes spin { to { transform: rotate(360deg); } }
        .toast { position: fixed; max-width: 320px; padding: 8px 12px; border-radius: 6px; background: #222; color: #fff;
          font: 13px system-ui, sans-serif; box-shadow: 0 2px 8px #0005; }
      </style>
      <button title="Dictate (Alt+Shift+D)" aria-label="Dictate">
        <svg class="idle" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V22h2v-3.1a7 7 0 0 0 6-6.9h-2z"/></svg>
        <svg class="recording" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>
        <svg class="busy" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M12 3a9 9 0 1 0 9 9"/></svg>
      </button>
      <div class="toast" hidden></div>`;
    button = shadow.querySelector("button");
    toastEl = shadow.querySelector(".toast");
    // Keep focus (and the caret) in the text field.
    button.addEventListener("mousedown", (e) => e.preventDefault());
    button.addEventListener("click", (e) => { e.preventDefault(); toggle(); });
    document.documentElement.appendChild(host);
  }

  // The site's own mic button next to the field (ChatGPT, Google Search). The
  // user would rather use it, since the site knows more than the page shows.
  // Searches the field's composer: its ancestors until one grows much taller
  // than the field (Gemini's mic is six levels up), and its form.
  function hasSiteMic(el) {
    const height = el.getBoundingClientRect().height;
    const form = el.closest("form");
    for (let node = el.parentElement, i = 0; node && node !== document.body && i < 10; node = node.parentElement, i++) {
      if (node !== form && node.getBoundingClientRect().height > height + 160) break;
      if (hasMicButton(node)) return true;
    }
    return !!form && hasMicButton(form);
  }

  function hasMicButton(scope) {
    for (const b of scope.querySelectorAll("button, [role=button], input[type=button], input[type=image]")) {
      if (!b.getBoundingClientRect().width) continue;
      const icon = b.querySelector("svg");
      const use = b.querySelector("use");
      const label = [
        b.getAttribute("aria-label"), b.title, b.id, b.getAttribute("data-testid"), b.getAttribute("alt"),
        b.className?.baseVal ?? b.className, icon && icon.getAttribute("aria-label"),
        icon && (icon.className?.baseVal ?? ""), use && use.getAttribute("href"), b.textContent.trim().slice(0, 40),
      ].join(" ");
      if (FoxContext.isMicControl(label)) return true;
    }
    return false;
  }

  function render() {
    const visible = field && field.isConnected &&
      (state !== "idle" || (showButton && editableOf(deepActive()) === field && !hasSiteMic(field)));
    if (!visible) { if (button) button.hidden = true; return; }
    ensureUi();
    const r = field.getBoundingClientRect();
    button.hidden = false;
    button.dataset.state = state;
    button.title = state === "recording" ? "Stop and transcribe (Esc cancels)" : "Dictate (Alt+Shift+D)";
    const size = 28;
    const top = r.height > 2 * size + 8 ? r.bottom - size - 4 : r.top + (r.height - size) / 2;
    button.style.top = `${Math.max(0, top)}px`;
    // Clear of the textarea resize grip and scrollbar.
    button.style.left = `${Math.max(0, r.right - size - (field.tagName === "TEXTAREA" ? 22 : 6))}px`;
  }

  function toast(message) {
    ensureUi();
    const r = field && field.isConnected ? field.getBoundingClientRect() : { left: 16, bottom: 16 };
    toastEl.textContent = message;
    toastEl.style.left = `${Math.max(8, r.left)}px`;
    toastEl.style.top = `${Math.min(window.innerHeight - 48, r.bottom + 6)}px`;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 5000);
  }

  function onFocus() {
    if (state !== "idle") return;
    const el = editableOf(deepActive());
    if (el) field = el;
    render();
  }
  document.addEventListener("focusin", onFocus, true);
  onFocus(); // a field may have been focused (autofocus) before this script ran
  document.addEventListener("focusout", () => setTimeout(render, 0), true);
  window.addEventListener("scroll", () => render(), { capture: true, passive: true });
  window.addEventListener("resize", () => render());
})();
