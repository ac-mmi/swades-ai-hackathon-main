# Reliable audio recording → upload → transcribe

Browser-based recording split into **ordered WAV chunks**, uploaded to a **Hono (Bun)** API with **retry** and **idempotent** storage, **finalize** gap detection, and optional **local Whisper** transcription with **optional pyannote speaker diarization** (Hugging Face) plus safe fallbacks.

## What this project does

1. **Record** — Next.js `/recorder` captures 16 kHz PCM WAV in timed chunks.
2. **Upload** — Each chunk is sent with `sessionId` + `sequenceNumber`; failures retry with backoff.
3. **Store** — PostgreSQL holds `sessions`, `audio_chunks` (base64 WAV per chunk), and `transcripts`.
4. **Finalize** — `POST .../finalize` verifies every index `0..N-1` exists; returns `missing: [...]` until complete.
5. **Transcribe (optional)** — `/recordings` → **Transcribe** merges chunk audio server-side, runs **local Whisper**, then:
   - **`diarization`** — if `HF_TOKEN` is set and pyannote can run (`pyannote/speaker-diarization-3.1`), per-segment labels like `Speaker A: ...`
   - **`manual`** — if any chunk was uploaded with `speakerId`, Whisper runs per chunk with those labels
   - **`fallback`** — otherwise `User1: <full transcript>`

Transcription is **not** tied to finalize on purpose (Whisper can take minutes). Finalize writes a short placeholder transcript; run **Transcribe** when you want real text.

## Tech stack

| Layer | Technology |
|--------|------------|
| Frontend | Next.js 16 (App Router), React 19, Tailwind, shared UI package |
| API | Hono on **Bun** (`export default` serve with `idleTimeout: 0` for long transcribe) |
| Database | PostgreSQL + **Drizzle ORM** (`packages/db`) |
| Transcription | **Python 3** — `openai-whisper`, `numpy`, `soundfile`; optional `pyannote.audio` |
| Monorepo | Turborepo (`npm run dev` starts web + server) |

## Prerequisites

- **Node.js** + **npm** (see `packageManager` in root `package.json`)
- **Bun** (used by `apps/server` dev script)
- **PostgreSQL** reachable from your machine
- **Python 3** + **venv** (for Whisper / diarization scripts invoked by the server)
- **ffmpeg** (Whisper dependency) — e.g. `brew install ffmpeg`
- **libsndfile** (for `soundfile` on macOS) — e.g. `brew install libsndfile`

## Environment variables

### `apps/server/.env` (required)

Create from this template (use your real values):

```env
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE_NAME
CORS_ORIGIN=http://localhost:3001
NODE_ENV=development
```

Optional — **speaker diarization** (Hugging Face gated model):

```env
HF_TOKEN=hf_your_token_here
```

- Create a token: Hugging Face → **Settings → Access tokens** (read access is enough for model download).
- Accept model access: open **`https://huggingface.co/pyannote/speaker-diarization-3.1`** (and any linked gated repos HF prompts for), complete the form, then **Agree and access**.
- Without `HF_TOKEN` (or without accepting terms), transcription still works in **`fallback`** or **`manual`** mode.

Never commit real `.env` files or tokens.

### `apps/web/.env.local` (required)

```env
NEXT_PUBLIC_SERVER_URL=http://localhost:3000
```

Must match where the Hono API listens (default **3000**).

## Python setup (transcription)

Install into a venv **before** starting the API, and start dev with that venv activated so `python3` finds the packages:

```bash
cd /path/to/Swades-AI-Hackathon-main
python3 -m venv apps/server/.venv
source apps/server/.venv/bin/activate
pip install -r requirements-transcription.txt
```

Equivalent path: `apps/server/scripts/requirements-transcription.txt` (same packages).

Verify:

```bash
python3 -c "import whisper, soundfile, numpy; print('ok')"
# optional:
python3 -c "import pyannote.audio; print('diarization ok')"
```

## Database schema

```bash
npm install
npm run db:push
```

Tables: `sessions`, `audio_chunks`, `transcripts` (including optional `transcripts.mode`: `diarization` | `manual` | `fallback`).

## Run the app

From the **repository root**, with the **Python venv activated** (so transcribe can spawn `python3` with Whisper installed):

```bash
source apps/server/.venv/bin/activate
npm run dev
```

- **Web:** http://localhost:3001  
  - `/recorder` — record, upload, finalize  
  - `/recordings` — list sessions, **Transcribe**, view / download transcript  
- **API:** http://localhost:3000  

Other useful commands:

```bash
npm run dev:web      # Next.js only
npm run dev:server   # API only
npm run check-types
npm run db:studio
```

## API reference (high level)

| Method | Path | Purpose |
|--------|------|--------|
| `POST` | `/sessions` | Create session; returns `{ sessionId }` |
| `GET` | `/sessions` | List sessions |
| `POST` | `/sessions/:sessionId/chunks` | Multipart: `sequenceNumber`, `audio` (file), optional `speakerId` |
| `POST` | `/sessions/:sessionId/finalize` | Body `{ "totalChunks": N }` → `{ complete, missing? }` |
| `POST` | `/sessions/:sessionId/transcribe` | Local Whisper (+ optional diarization); returns `{ ok, mode, transcript }` |
| `GET` | `/sessions/:sessionId/transcript` | JSON: `transcript`, `mode` |
| `GET` | `/sessions/:sessionId/transcript/download` | Plain text download |

## Demo script (judges / yourself)

1. `npm run db:push` once; configure `.env` files as above.
2. Activate venv; `pip install -r requirements-transcription.txt`; `brew install ffmpeg libsndfile` if needed.
3. `npm run dev`.
4. Open **http://localhost:3001/recorder** → Record → Stop → **Finalize upload** (fast; placeholder transcript).
5. Open **http://localhost:3001/recordings** → find session **complete** → **Transcribe** (wait 1–3+ minutes first run downloads Whisper weights).
6. **View text** / **Download** — check `mode` line (`diarization` / `manual` / `fallback`).
7. Optional: toggle **`HF_TOKEN`** + HF model access to compare **diarization** vs **fallback**.

## Project layout

```
├── apps/
│   ├── web/                 # Next.js frontend
│   └── server/              # Hono API (Bun), scripts/transcribe_with_speakers.py
├── packages/
│   ├── db/                  # Drizzle schema & db client
│   ├── env/                 # Typed env (server + web)
│   ├── ui/                  # Shared components
│   └── config/              # TS config
├── requirements-transcription.txt   # Python deps (repo root)
└── README.md
```

## Load testing (optional)

Earlier templates referenced a different architecture (OPFS + bucket). For this codebase, point your load tool at **`POST /sessions/:id/chunks`** with multipart bodies if you want stress tests; adjust paths and payloads accordingly.

## License / credits

- **OpenAI Whisper** — local ASR weights and code subject to their licenses.
- **pyannote.audio** — gated on Hugging Face; follow their terms for `pyannote/speaker-diarization-3.1`.
