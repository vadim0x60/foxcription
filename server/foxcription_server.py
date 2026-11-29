"""Local OpenAI-compatible transcription server for Foxcription.

Runs faster-whisper on this machine, so audio never leaves it.

    pip install faster-whisper fastapi uvicorn python-multipart
    python server/foxcription_server.py          # http://localhost:8765/v1

Environment: FOXCRIPTION_MODEL (default small.en), FOXCRIPTION_DEVICE (cpu or cuda),
FOXCRIPTION_PORT (8765).
"""

import os
import tempfile
from typing import List, Optional

import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from faster_whisper import WhisperModel

MODEL = os.environ.get("FOXCRIPTION_MODEL", "small.en")
DEVICE = os.environ.get("FOXCRIPTION_DEVICE", "cpu")
whisper = WhisperModel(MODEL, device=DEVICE, compute_type="int8" if DEVICE == "cpu" else "float16")
app = FastAPI()


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model: str = Form(MODEL),
    prompt: Optional[str] = Form(None),
    language: Optional[str] = Form(None),
    keywords: List[str] = Form([], alias="keywords[]"),
    response_format: str = Form("json"),
):
    suffix = os.path.splitext(file.filename or "")[1] or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix) as f:
        f.write(await file.read())
        f.flush()
        segments, _ = whisper.transcribe(
            f.name,
            language=language or None,
            initial_prompt=prompt or None,
            hotwords=", ".join(keywords) or None,
            beam_size=5,
            vad_filter=True,
        )
        text = "".join(s.text for s in segments).strip()
    return {"text": text}


@app.get("/v1/models")
def models():
    return {"data": [{"id": MODEL, "object": "model"}]}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("FOXCRIPTION_PORT", "8765")))
