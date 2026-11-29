"""End-to-end test: real Firefox, the real extension, speech played into a
virtual PulseAudio microphone, transcribed by the local Foxcription server.

Each case is dictated twice, with page context on and off, and the script
reports how many of the case's rare terms came out spelled right.

Needs: Firefox + geckodriver on PATH (or FIREFOX_BIN), pulseaudio, paplay,
piper (with PIPER_VOICE pointing at a .onnx voice), selenium, and the local
server running at http://localhost:8765/v1.

    python tests/e2e/run_e2e.py [--out results.json]
"""

import argparse
import functools
import http.server
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
EXT_ID = "foxcription@vadim0x60"
EXT_UUID = "6d1d3b0e-4a8c-4f4e-9a61-2b7f6c1e0f11"
SINK = "foxcription_mic"


def sh(*args, **kw):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kw).stdout


def setup_audio():
    subprocess.run(["pulseaudio", "--start", "--exit-idle-time=-1"], check=False)
    if SINK not in sh("pactl", "list", "short", "sinks"):
        sh("pactl", "load-module", "module-null-sink", f"sink_name={SINK}")
    sh("pactl", "set-default-source", f"{SINK}.monitor")


def synthesize(cases, workdir):
    voice = os.environ.get("PIPER_VOICE", os.path.expanduser("~/voices/en_US-lessac-medium.onnx"))
    for c in cases:
        wav = workdir / f"{c['id']}.wav"
        subprocess.run([os.environ.get("PIPER_BIN", "piper"), "-m", voice, "-f", str(wav)],
                       input=c["say"], text=True, check=True, capture_output=True)
        # Pad with silence so recording start and stop do not clip words.
        padded = workdir / f"{c['id']}-padded.wav"
        sh("sox", str(wav), str(padded), "pad", "0.4", "0.6") if shutil.which("sox") else shutil.copy(wav, padded)
        c["wav"] = padded


def serve_fixtures():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(HERE / "fixtures"))
    handler.log_message = lambda *a: None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://localhost:{server.server_address[1]}"


def firefox():
    opts = Options()
    opts.add_argument("-headless")
    os.environ["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] = "1"  # to open the options page
    if os.environ.get("FIREFOX_BIN"):
        opts.binary_location = os.environ["FIREFOX_BIN"]
    opts.set_preference("media.navigator.permission.disabled", True)
    opts.set_preference("media.navigator.streams.fake", False)
    opts.set_preference("extensions.webextensions.uuids", json.dumps({EXT_ID: EXT_UUID}))
    driver = webdriver.Firefox(options=opts)
    driver.install_addon(str(ROOT / "extension"), temporary=True)
    return driver


def configure(driver, **settings):
    # WebDriver may not navigate to extension pages, but browser chrome may.
    url = f"moz-extension://{EXT_UUID}/options.html"
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_script(
            "gBrowser.selectedTab = gBrowser.addTab(arguments[0],"
            " {triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()});", url)
    time.sleep(1)
    driver.switch_to.window(driver.window_handles[-1])
    driver.execute_async_script(
        "const done = arguments[1]; browser.storage.local.set(arguments[0]).then(() => done());", settings)
    driver.close()
    driver.switch_to.window(driver.window_handles[0])


def mic_button(driver):
    host = driver.find_element(By.CSS_SELECTOR, "foxcription-ui")
    return host.shadow_root.find_element(By.CSS_SELECTOR, "button")


def field_text(driver, field_id):
    return driver.execute_script(
        "const el = document.getElementById(arguments[0]);"
        "return el.isContentEditable ? el.innerText : el.value;", field_id)


def dictate(driver, url, case):
    driver.get(url)
    driver.execute_script("""
        const el = document.getElementById(arguments[0]);
        el.focus();
        if (el.isContentEditable) {
          const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
          const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        } else { el.setSelectionRange(el.value.length, el.value.length); }
    """, case["field"])
    before = field_text(driver, case["field"])
    time.sleep(0.3)
    mic_button(driver).click()
    wait_state(driver, "recording")
    time.sleep(0.3)
    subprocess.run(["paplay", "--device", SINK, str(case["wav"])], check=True)
    mic_button(driver).click()
    wait_state(driver, "idle", timeout=120)
    after = field_text(driver, case["field"])
    toast = driver.execute_script(
        "const t = document.querySelector('foxcription-ui').shadowRoot.querySelector('.toast');"
        "return t.hidden ? '' : t.textContent;")
    return before, after, toast


def wait_state(driver, state, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        if mic_button(driver).get_attribute("data-state") == state or (
                state == "idle" and mic_button(driver).get_attribute("data-state") in (None, "idle")):
            return
        time.sleep(0.1)
    raise TimeoutError(f"button never reached {state}")


def words(t):
    return re.findall(r"[\w']+", t.lower())


def wer(ref, hyp):
    r, h = words(ref), words(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
    return d[len(h)] / len(r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / ".amp/in/artifacts/e2e-results.json"))
    ap.add_argument("--model", default="small.en")
    ap.add_argument("--keywords-mode", default="prompt", choices=["prompt", "field"])
    args = ap.parse_args()

    cases = json.loads((HERE / "cases.json").read_text())
    work = Path(tempfile.mkdtemp(prefix="foxcription-e2e-"))
    setup_audio()
    synthesize(cases, work)
    url = serve_fixtures() + "/issue.html"
    driver = firefox()
    results = []
    try:
        for use_context in (False, True):
            configure(driver, baseUrl="http://localhost:8765/v1", apiKey="", model=args.model,
                      useContext=use_context, keywordsMode=args.keywords_mode, correctionModel="")
            for c in cases:
                before, after, toast = dictate(driver, url, c)
                inserted = after[len(before):] if after.startswith(before) else after
                hits = [t for t in c["terms"] if re.search(rf"\b{re.escape(t)}\b", inserted, re.IGNORECASE)]
                results.append({
                    "case": c["id"], "context": use_context, "before": before, "after": after,
                    "inserted": inserted, "terms": c["terms"], "hits": hits,
                    "wer": round(wer(c["say"], inserted), 3), "toast": toast,
                })
                print(f"{'ctx' if use_context else 'raw'} {c['id']:20} {len(hits)}/{len(c['terms'])} "
                      f"WER {results[-1]['wer']:.2f}  {after!r} {toast}")
    finally:
        driver.quit()

    for use_context in (False, True):
        rs = [r for r in results if r["context"] == use_context]
        hit = sum(len(r["hits"]) for r in rs)
        total = sum(len(r["terms"]) for r in rs)
        print(f"context={use_context}: terms right {hit}/{total}, mean WER {sum(r['wer'] for r in rs) / len(rs):.3f}")
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(results, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
