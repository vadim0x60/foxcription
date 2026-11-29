# Foxcription

Speech-to-text for every text field in Firefox that reads the page first.

Recognisers get names and jargon wrong because they have never seen them. The page
you are typing into usually has: the issue you are replying to, the email thread,
the field's label, the sentence you already started. Foxcription picks the rare
terms from the page, ranks them by how close they are to the field, and sends them
with your audio together with the text before the cursor.

In the end-to-end test (real Firefox, synthesised speech, Whisper small.en, an
issue page full of Irish names and infrastructure jargon), rare terms came out
right 27 of 36 times with context and 6 of 36 without, over three runs, and mean
word error rate fell from 0.34 to 0.14. Examples from one run:

| Said | Without context | With context |
| --- | --- | --- |
| Could Aoife confirm that the Zarr shards are readable from Ljubljana? | Could **IFA** confirm that the **Tsar** shards are readable from Ljubljana? | Could Aoife confirm that the Zarr shards are readable from Ljubljana? |
| Niamh benchmarked the Tsetlin machine against XGBoost. | **Niam** benchmark that **settle and** machine against XGBoost. | Niamh benchmark the Tsetlin machine against XGBoost. |

See [docs/decisions/0001](docs/decisions/0001-context-via-prompt-and-ranked-terms.md)
for the design and the research behind it.

## Use

1. Install: `about:debugging` → This Firefox → Load Temporary Add-on → `extension/manifest.json`
   (or `npm run build` and install the zip from `dist/`).
2. Open the settings (`about:addons` → Foxcription → Preferences) and choose a server:
   * **OpenAI**: base URL `https://api.openai.com/v1`, your API key, model `gpt-transcribe`.
   * **Local**: run the bundled server and use base URL `http://localhost:8765/v1`,
     no key, model `small.en`. Audio stays on your machine.
   * Any other OpenAI-compatible transcription server (Groq, speaches, …).
3. Click into any text field, press **Alt+Shift+D** or the microphone button, speak,
   press it again. **Esc** cancels.

The text goes in at the cursor, with spacing and capitalisation adjusted to the
surrounding sentence, and stays undoable with Ctrl+Z.

### Local server

```sh
pip install -r server/requirements.txt
python server/foxcription_server.py   # FOXCRIPTION_MODEL=medium.en, FOXCRIPTION_DEVICE=cuda
```

### Optional correction pass

Set a **correction model** (any chat model on the same server) to have it reread
the transcript with the page context and fix misheard names. Corrections that
change more than about a third of the words are thrown away.

## What is sent

With context on, each dictation sends the audio, up to ~480 characters of text
before the cursor, and up to 20 terms from the page; with the correction pass on,
also the page title, field label, and ~1,200 characters of nearby page text. All of
it goes only to the server you configured. Turn context off in the settings to send
audio alone.

## Limitations

* The microphone is opened from the page, so Firefox asks for permission once per
  site, and sites that forbid microphone use through `Permissions-Policy` cannot
  be dictated into.
* Recognition starts after you stop speaking; there is no live streaming yet.
* Works in `<textarea>`, text-like `<input>`s, and `contenteditable` editors,
  including inside iframes. Editors that draw their own text (Google Docs' canvas)
  are not supported.

## Development

```sh
npm test            # unit tests for term ranking, prompts, and insertion
npm run lint        # web-ext lint
python tests/e2e/run_e2e.py   # real Firefox + virtual microphone + local server
```

The end-to-end test needs Firefox, geckodriver, PulseAudio, `piper` with a voice
(`PIPER_VOICE`), Selenium, and the local server running. It dictates each case in
[tests/e2e/cases.json](tests/e2e/cases.json) with context off and on and prints how
many rare terms were spelled right.
