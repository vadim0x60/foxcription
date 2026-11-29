"use strict";

const fields = ["baseUrl", "apiKey", "model", "language", "useContext", "keywordsMode", "maxKeywords", "correctionModel", "showButton"];

browser.runtime.sendMessage({ type: "settings" }).then((s) => {
  for (const f of fields) {
    const el = document.getElementById(f);
    if (el.type === "checkbox") el.checked = s[f];
    else el.value = s[f];
  }
});

document.getElementById("save").addEventListener("click", async () => {
  const out = {};
  for (const f of fields) {
    const el = document.getElementById(f);
    out[f] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value.trim();
  }
  await browser.storage.local.set(out);
  const status = document.getElementById("status");
  status.textContent = "Saved";
  setTimeout(() => { status.textContent = ""; }, 1500);
});
