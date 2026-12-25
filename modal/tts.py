import hmac
import os
import threading
from pathlib import Path

import modal

MODEL_ID = "unsloth/csm-1b"
MODEL_REVISION = "39e8c756bec133ad7eb9ea1097c84a2bd891c949"
VOICE_NAME = "conversational_a"
VOICE_TRANSCRIPT = "Hello, I am the disco fleet. Tell me what you would like me to build today."
VOICE_PATH = "/root/voices/conversational_a.wav"

app = modal.App("disco-tts")


def download_model():
    from huggingface_hub import snapshot_download

    snapshot_download(repo_id=MODEL_ID, revision=MODEL_REVISION)


image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install(
        "torch==2.7.1",
        "torchaudio==2.7.1",
        "transformers==4.52.4",
        "accelerate==1.7.0",
        "huggingface-hub==0.32.4",
        "librosa==0.10.2.post1",
        "soundfile==0.13.1",
        "safetensors==0.5.3",
        "numpy==1.26.4",
        "fastapi==0.115.12",
    )
    .run_commands("mkdir -p /root/voices")
    .run_function(download_model)
    .add_local_file(str(Path(__file__).parent / "voices" / "conversational_a.wav"), VOICE_PATH)
)


@app.cls(
    image=image,
    gpu="L4",
    scaledown_window=300,
    min_containers=0,
    max_containers=1,
    secrets=[modal.Secret.from_name("disco-tts")],
)
class SesameTTS:
    @modal.enter()
    def load(self):
        import soundfile as sf
        import torch
        from transformers import AutoProcessor, CsmForConditionalGeneration

        self.device = "cuda"
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        self.processor = AutoProcessor.from_pretrained(
            MODEL_ID,
            revision=MODEL_REVISION,
            local_files_only=True,
        )
        self.model = CsmForConditionalGeneration.from_pretrained(
            MODEL_ID,
            revision=MODEL_REVISION,
            torch_dtype=dtype,
            device_map=self.device,
            local_files_only=True,
        ).eval()
        self.reference_audio, self.sample_rate = sf.read(VOICE_PATH, dtype="float32")
        self.generation_lock = threading.Lock()

    @modal.asgi_app()
    def web(self):
        import numpy as np
        import torch
        from fastapi import FastAPI, Header, HTTPException
        from fastapi.responses import Response
        from pydantic import BaseModel

        api = FastAPI()

        class SpeechRequest(BaseModel):
            model: str | None = None
            input: str
            voice: str = VOICE_NAME
            response_format: str = "pcm"

        def authorize(authorization: str | None) -> None:
            expected = os.environ.get("TTS_TOKEN", "")
            supplied = authorization.removeprefix("Bearer ") if authorization else ""
            if not expected or not authorization or not authorization.startswith("Bearer ") or not hmac.compare_digest(supplied, expected):
                raise HTTPException(status_code=401, detail="unauthorized")

        @api.get("/health")
        def health(authorization: str | None = Header(default=None)):
            authorize(authorization)
            return {"ok": True}

        @api.post("/audio/speech")
        def speech(body: SpeechRequest, authorization: str | None = Header(default=None)):
            authorize(authorization)
            if body.response_format != "pcm":
                raise HTTPException(status_code=400, detail="only pcm is supported")
            if body.voice != VOICE_NAME:
                raise HTTPException(status_code=400, detail="unknown voice")
            if len(body.input) > 1000:
                raise HTTPException(status_code=400, detail="input exceeds 1000 characters")

            conversation = [
                {
                    "role": "0",
                    "content": [
                        {"type": "text", "text": VOICE_TRANSCRIPT},
                        {"type": "audio", "path": self.reference_audio},
                    ],
                },
                {"role": "0", "content": [{"type": "text", "text": body.input}]},
            ]
            inputs = self.processor.apply_chat_template(
                conversation,
                tokenize=True,
                return_dict=True,
            ).to(self.device)
            inputs["input_values"] = inputs["input_values"].to(dtype=self.model.dtype)
            with self.generation_lock, torch.inference_mode():
                audio = self.model.generate(**inputs, output_audio=True)[0].float().cpu().numpy()
            pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
            return Response(content=pcm, media_type="audio/pcm;rate=24000;channels=1")

        return api
