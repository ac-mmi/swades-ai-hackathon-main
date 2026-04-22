#!/usr/bin/env python3
import json
import sys

import whisper


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Missing audio file path"}))
        return 1

    audio_path = sys.argv[1]

    try:
        model = whisper.load_model("base")
        result = model.transcribe(audio_path)
        transcript = str(result.get("text", "")).strip()
        print(json.dumps({"transcript": transcript}))
        return 0
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"error": str(error)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
