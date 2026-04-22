#!/usr/bin/env python3
"""
Transcribe with optional speaker handling.

Modes:
- diarization: pyannote speaker-diarization + Whisper per segment (needs HF_TOKEN + pip pyannote.audio).
- manual:    Whisper per uploaded chunk with client-provided speaker labels (--manifest).
- fallback:  single full-file Whisper, formatted as User1: <text>.

Install (venv recommended):
  pip install openai-whisper numpy soundfile
Optional diarization:
  pip install pyannote.audio torch
  export HF_TOKEN=...   # Hugging Face token; accept model terms for pyannote/speaker-diarization-3.1

Usage:
  python3 transcribe_with_speakers.py /path/to/merged.wav
  python3 transcribe_with_speakers.py --manifest /path/to/manifest.json
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from typing import Any

import numpy as np
import soundfile as sf
import whisper


def whisper_model():
    return whisper.load_model("base")


def transcribe_file(model, path: str) -> str:
    return str(model.transcribe(path).get("text", "")).strip()


def try_diarize_segments(audio_path: str) -> list[tuple[float, float, str]] | None:
    token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_TOKEN")
    if not token:
        return None
    try:
        from pyannote.audio import Pipeline  # type: ignore[import-not-found]

        try:
            pipeline = Pipeline.from_pretrained(
                "pyannote/speaker-diarization-3.1",
                use_auth_token=token,
            )
        except TypeError:
            pipeline = Pipeline.from_pretrained(
                "pyannote/speaker-diarization-3.1",
                token=token,
            )
        diarization = pipeline(audio_path)
        segments: list[tuple[float, float, str]] = []
        for turn, _, speaker in diarization.itertracks(yield_label=True):
            segments.append((float(turn.start), float(turn.end), str(speaker)))
        return segments if segments else None
    except Exception:
        return None


def speaker_labels_for_ids(segment_speakers: list[str]) -> dict[str, str]:
    letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    mapping: dict[str, str] = {}
    for spk in segment_speakers:
        if spk in mapping:
            continue
        idx = len(mapping)
        label = letters[idx] if idx < len(letters) else str(idx + 1)
        mapping[spk] = f"Speaker {label}"
    return mapping


def run_merged_path(model, merged_path: str) -> dict[str, Any]:
    full_text = transcribe_file(model, merged_path)
    segments = try_diarize_segments(merged_path)

    if not segments:
        body = full_text if full_text else "(no speech detected)"
        return {"mode": "fallback", "transcript": f"User1: {body}"}

    data, sr = sf.read(merged_path, always_2d=True)
    if data.ndim != 2:
        return {"mode": "fallback", "transcript": f"User1: {full_text}"}
    mono = np.mean(data.astype(np.float32), axis=1)

    ordered_speakers: list[str] = []
    for start, end, spk in segments:
        if spk not in ordered_speakers:
            ordered_speakers.append(spk)
    label_map = speaker_labels_for_ids(ordered_speakers)

    lines: list[str] = []
    for start, end, spk in segments:
        start_i = max(0, int(start * sr))
        end_i = min(len(mono), int(end * sr))
        chunk = mono[start_i:end_i]
        if chunk.size < max(800, int(0.05 * sr)):
            continue

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = tmp.name
        try:
            sf.write(tmp_path, chunk, sr, subtype="PCM_16")
            seg_text = transcribe_file(model, tmp_path)
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

        if not seg_text:
            continue
        display = label_map.get(spk, "Speaker")
        lines.append(f"{display}: {seg_text}")

    if not lines:
        body = full_text if full_text else "(no speech detected)"
        return {"mode": "fallback", "transcript": f"User1: {body}"}

    return {"mode": "diarization", "transcript": "\n".join(lines)}


def run_manifest_path(model, manifest_path: str) -> dict[str, Any]:
    with open(manifest_path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    chunks = manifest.get("chunks")
    if not isinstance(chunks, list) or not chunks:
        return {"mode": "fallback", "transcript": "User1: "}

    lines: list[str] = []
    for item in chunks:
        if not isinstance(item, dict):
            continue
        path = item.get("path")
        speaker = item.get("speaker") or "User1"
        if not isinstance(path, str) or not path:
            continue
        seg_text = transcribe_file(model, path)
        if seg_text:
            lines.append(f"{speaker}: {seg_text}")

    if not lines:
        return {"mode": "manual", "transcript": "User1: (no speech detected)"}

    return {"mode": "manual", "transcript": "\n".join(lines)}


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Missing arguments"}))
        return 1

    try:
        model = whisper_model()

        if sys.argv[1] == "--manifest":
            if len(sys.argv) < 3:
                print(json.dumps({"error": "Missing manifest path"}))
                return 1
            result = run_manifest_path(model, sys.argv[2])
        else:
            merged_path = sys.argv[1]
            result = run_merged_path(model, merged_path)

        print(json.dumps(result))
        return 0
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"error": str(error)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
