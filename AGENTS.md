# Foxcription

Foxcription is a Firefox extension. Test browser behaviour in real Firefox with the
extension installed, not in Chromium or with the extension scripts injected into a page:
Chromium has different security rules for content scripts and no `browser.*` APIs.

In an Amp orb, `.agents/setup` installs Firefox, geckodriver, piper, and a venv with
Selenium and the server's dependencies at `~/.venv-foxcription`.

```sh
npm test                                            # unit tests
amp orb services ensure                             # local Whisper server on :8765
~/.venv-foxcription/bin/python tests/e2e/run_e2e.py # real Firefox, end to end
```

For one-off checks (a new fixture page, screenshots), reuse `firefox()` and `configure()`
from `tests/e2e/run_e2e.py`, which load the extension as a temporary add-on.
