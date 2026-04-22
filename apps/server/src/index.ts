import { env } from "@my-better-t-app/env/server";
import { audioChunks, db, sessions, transcripts } from "@my-better-t-app/db";
import { and, asc, eq } from "drizzle-orm";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { z } from "zod";

const app = new Hono();

type ParsedWav = {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  pcmData: Buffer;
};

function parseWavData(buffer: Buffer): ParsedWav {
  if (buffer.length < 44) {
    throw new Error("WAV buffer is too small");
  }
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV header");
  }

  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let pcmData: Buffer | null = null;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkSize;

    if (chunkEnd > buffer.length) {
      break;
    }

    if (chunkId === "fmt ") {
      channels = buffer.readUInt16LE(chunkStart + 2);
      sampleRate = buffer.readUInt32LE(chunkStart + 4);
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14);
    }

    if (chunkId === "data") {
      pcmData = buffer.subarray(chunkStart, chunkEnd);
    }

    offset = chunkEnd + (chunkSize % 2);
  }

  if (!pcmData || sampleRate === 0 || channels === 0 || bitsPerSample === 0) {
    throw new Error("WAV data chunk not found");
  }

  return { sampleRate, channels, bitsPerSample, pcmData };
}

function buildMergedWav(chunks: Buffer[]): Buffer {
  if (chunks.length === 0) {
    throw new Error("No chunks to merge");
  }

  const parsed = chunks.map(parseWavData);
  const first = parsed[0];
  if (!first) {
    throw new Error("Missing first audio chunk");
  }

  for (const chunk of parsed) {
    if (
      chunk.sampleRate !== first.sampleRate ||
      chunk.channels !== first.channels ||
      chunk.bitsPerSample !== first.bitsPerSample
    ) {
      throw new Error("Inconsistent WAV format across chunks");
    }
  }

  const mergedPcm = Buffer.concat(parsed.map((chunk) => chunk.pcmData));
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + mergedPcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(first.channels, 22);
  header.writeUInt32LE(first.sampleRate, 24);
  header.writeUInt32LE((first.sampleRate * first.channels * first.bitsPerSample) / 8, 28);
  header.writeUInt16LE((first.channels * first.bitsPerSample) / 8, 32);
  header.writeUInt16LE(first.bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(mergedPcm.length, 40);

  return Buffer.concat([header, mergedPcm]);
}

async function storeTranscriptForSession(
  sessionId: string,
  transcriptContent: string,
  transcriptionMode?: string | null,
) {
  await db
    .insert(transcripts)
    .values({
      sessionId,
      content: transcriptContent,
      mode: transcriptionMode ?? null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: transcripts.sessionId,
      set: {
        content: transcriptContent,
        mode: transcriptionMode ?? null,
        updatedAt: new Date(),
      },
    });
}

const speakerTranscriptionResultSchema = z.object({
  mode: z.enum(["diarization", "manual", "fallback"]),
  transcript: z.string(),
});

async function runSpeakerTranscription(scriptArgs: string[]): Promise<z.infer<typeof speakerTranscriptionResultSchema>> {
  return await new Promise((resolve, reject) => {
    const scriptPath = join(process.cwd(), "scripts", "transcribe_with_speakers.py");
    const child = spawn("python3", [scriptPath, ...scriptArgs], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(env.HF_TOKEN ? { HF_TOKEN: env.HF_TOKEN, HUGGINGFACE_TOKEN: env.HF_TOKEN } : {}),
      },
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      if (code !== 0) {
        try {
          const errRaw = JSON.parse(stdout) as { error?: string };
          if (typeof errRaw.error === "string" && errRaw.error.length > 0) {
            reject(new Error(errRaw.error));
            return;
          }
        } catch {
          // ignore parse errors and fall back to stderr message
        }
        reject(new Error(stderr || `Whisper speaker script failed with code ${code ?? "unknown"}`));
        return;
      }

      try {
        const raw = JSON.parse(stdout) as unknown;
        const parsed = speakerTranscriptionResultSchema.safeParse(raw);
        if (parsed.success) {
          resolve(parsed.data);
          return;
        }
        const errObj = z.object({ error: z.string() }).safeParse(raw);
        if (errObj.success) {
          reject(new Error(errObj.data.error));
          return;
        }
        reject(new Error("Invalid speaker transcription output"));
      } catch (error) {
        reject(error);
      }
    });
  });
}

app.use(logger());
app.use(
  "/*",
  cors({
    origin: env.CORS_ORIGIN,
    allowMethods: ["GET", "POST", "OPTIONS"],
  }),
);

app.get("/", (c) => {
  return c.text("OK");
});

app.post("/sessions", async (c) => {
  const sessionId = crypto.randomUUID();

  await db.insert(sessions).values({
    id: sessionId,
  });

  return c.json({ sessionId });
});

app.get("/sessions", async (c) => {
  const rows = await db
    .select({
      id: sessions.id,
      status: sessions.status,
      totalChunks: sessions.totalChunks,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .orderBy(asc(sessions.createdAt));

  const data = rows.reverse().map((row) => ({
    id: row.id,
    status: row.status,
    totalChunks: row.totalChunks ?? 0,
    createdAt: row.createdAt,
  }));

  return c.json({ sessions: data });
});

app.post("/sessions/:sessionId/chunks", async (c) => {
  const sessionId = c.req.param("sessionId");
  const formData = await c.req.formData();
  const sequenceRaw = formData.get("sequenceNumber");
  const speakerRaw = formData.get("speakerId");
  const audioRaw = formData.get("audio");

  const parsedSequence = z.coerce.number().int().min(0).safeParse(sequenceRaw);
  if (!parsedSequence.success) {
    return c.json({ error: "Invalid sequenceNumber" }, 400);
  }

  if (!(audioRaw instanceof File)) {
    return c.json({ error: "Missing audio file" }, 400);
  }

  const sequenceNumber = parsedSequence.data;
  const speakerId = typeof speakerRaw === "string" && speakerRaw.length > 0 ? speakerRaw : null;
  const audioData = Buffer.from(await audioRaw.arrayBuffer()).toString("base64");

  try {
    await db.insert(audioChunks).values({
      sessionId,
      sequenceNumber,
      speakerId,
      audioData,
    });

    return c.json({ ack: true, sequenceNumber, duplicate: false });
  } catch {
    const existing = await db
      .select({ sequenceNumber: audioChunks.sequenceNumber })
      .from(audioChunks)
      .where(and(eq(audioChunks.sessionId, sessionId), eq(audioChunks.sequenceNumber, sequenceNumber)))
      .limit(1);

    if (existing.length > 0) {
      return c.json({ ack: true, sequenceNumber, duplicate: true });
    }

    return c.json({ error: "Failed to store chunk" }, 500);
  }
});

const finalizeSchema = z.object({
  totalChunks: z.number().int().min(0),
});

app.post("/sessions/:sessionId/finalize", async (c) => {
  const sessionId = c.req.param("sessionId");
  const body = await c.req.json();
  const parsed = finalizeSchema.safeParse(body);

  if (!parsed.success) {
    return c.json({ error: "Invalid finalize payload" }, 400);
  }

  const { totalChunks } = parsed.data;

  await db
    .update(sessions)
    .set({
      totalChunks,
      status: "finalized",
    })
    .where(eq(sessions.id, sessionId));

  const rows = await db
    .select({ sequenceNumber: audioChunks.sequenceNumber })
    .from(audioChunks)
    .where(eq(audioChunks.sessionId, sessionId));

  const present = new Set(rows.map((row) => row.sequenceNumber));
  const missing: number[] = [];

  for (let i = 0; i < totalChunks; i++) {
    if (!present.has(i)) {
      missing.push(i);
    }
  }

  if (missing.length > 0) {
    return c.json({ complete: false, missing });
  }

  await db
    .update(sessions)
    .set({
      status: "complete",
    })
    .where(eq(sessions.id, sessionId));

  const transcriptLines = rows
    .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
    .map(({ sequenceNumber }) => {
      return `Speaker: [Audio chunk ${sequenceNumber}]`;
    });
  const transcriptContent =
    transcriptLines.length > 0
      ? transcriptLines.join("\n")
      : "No audio chunks found for this session.";

  await storeTranscriptForSession(sessionId, transcriptContent);

  return c.json({ complete: true, missing: [] });
});

app.post("/sessions/:sessionId/transcribe", async (c) => {
  const sessionId = c.req.param("sessionId");
  const sessionRows = await db
    .select({
      status: sessions.status,
      totalChunks: sessions.totalChunks,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);

  const session = sessionRows[0];
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  if (session.status !== "complete") {
    return c.json({ error: "Session must be complete before transcription" }, 400);
  }

  const totalChunks = session.totalChunks ?? 0;
  const chunkRows = await db
    .select({
      sequenceNumber: audioChunks.sequenceNumber,
      audioData: audioChunks.audioData,
      speakerId: audioChunks.speakerId,
    })
    .from(audioChunks)
    .where(eq(audioChunks.sessionId, sessionId))
    .orderBy(asc(audioChunks.sequenceNumber));

  if (chunkRows.length === 0) {
    return c.json({ error: "No chunks available for transcription" }, 400);
  }

  const present = new Set(chunkRows.map((row) => row.sequenceNumber));
  const missing: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    if (!present.has(i)) {
      missing.push(i);
    }
  }
  if (missing.length > 0) {
    return c.json({ error: "Session has missing chunks", missing }, 400);
  }

  try {
    const wavBuffers = chunkRows.map((row) => Buffer.from(row.audioData, "base64"));
    const mergedWav = buildMergedWav(wavBuffers);
    const hasManualSpeakers = chunkRows.some(
      (row) => row.speakerId !== null && row.speakerId.trim().length > 0,
    );

    let result: z.infer<typeof speakerTranscriptionResultSchema>;

    if (hasManualSpeakers) {
      const manifestChunks: { path: string; speaker: string }[] = [];
      const tempPaths: string[] = [];

      for (const row of chunkRows) {
        const wavPath = join(tmpdir(), `${sessionId}-chunk-${row.sequenceNumber}-${crypto.randomUUID()}.wav`);
        await writeFile(wavPath, Buffer.from(row.audioData, "base64"));
        tempPaths.push(wavPath);
        const speakerLabel = row.speakerId?.trim() || "User1";
        manifestChunks.push({ path: wavPath, speaker: speakerLabel });
      }

      const manifestPath = join(tmpdir(), `${sessionId}-manifest-${crypto.randomUUID()}.json`);
      await writeFile(manifestPath, JSON.stringify({ chunks: manifestChunks }));
      tempPaths.push(manifestPath);

      try {
        result = await runSpeakerTranscription(["--manifest", manifestPath]);
      } finally {
        for (const path of tempPaths) {
          await unlink(path).catch(() => undefined);
        }
      }
    } else {
      const tempFilePath = join(tmpdir(), `${sessionId}-${Date.now()}.wav`);
      await writeFile(tempFilePath, mergedWav);
      try {
        result = await runSpeakerTranscription([tempFilePath]);
      } finally {
        await unlink(tempFilePath).catch(() => undefined);
      }
    }

    await storeTranscriptForSession(sessionId, result.transcript, result.mode);
    return c.json({ ok: true, sessionId, mode: result.mode, transcript: result.transcript });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected transcription failure";
    return c.json({ error: message }, 500);
  }
});

app.get("/sessions/:sessionId/transcript", async (c) => {
  const sessionId = c.req.param("sessionId");
  const rows = await db
    .select({ content: transcripts.content, mode: transcripts.mode })
    .from(transcripts)
    .where(eq(transcripts.sessionId, sessionId))
    .limit(1);

  if (rows.length === 0) {
    return c.json({ error: "Transcript not found" }, 404);
  }

  const transcriptRow = rows[0];
  if (!transcriptRow) {
    return c.json({ error: "Transcript not found" }, 404);
  }

  return c.json({
    sessionId,
    transcript: transcriptRow.content,
    mode: transcriptRow.mode ?? null,
  });
});

app.get("/sessions/:sessionId/transcript/download", async (c) => {
  const sessionId = c.req.param("sessionId");
  const rows = await db
    .select({ content: transcripts.content })
    .from(transcripts)
    .where(eq(transcripts.sessionId, sessionId))
    .limit(1);

  const transcriptRow = rows[0];
  if (!transcriptRow) {
    return c.json({ error: "Transcript not found" }, 404);
  }

  c.header("Content-Type", "text/plain; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="${sessionId}.txt"`);
  return c.body(transcriptRow.content);
});

const serverPort = Number(process.env.PORT) || 3000;

// Bun closes idle HTTP connections after ~10s by default; Whisper runs longer with no bytes written.
export default {
  port: serverPort,
  idleTimeout: 0,
  fetch: app.fetch,
};
