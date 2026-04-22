"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { Download, Mic, Pause, Play, Square, Trash2 } from "lucide-react"

import { env } from "@my-better-t-app/env/web"
import { Button } from "@my-better-t-app/ui/components/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@my-better-t-app/ui/components/card"
import { LiveWaveform } from "@/components/ui/live-waveform"
import { useRecorder, type WavChunk } from "@/hooks/use-recorder"

function formatTime(seconds: number) {
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  const ms = Math.floor((seconds % 1) * 10)
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${ms}`
}

function formatDuration(seconds: number) {
  return `${seconds.toFixed(1)}s`
}

function ChunkRow({ chunk, index }: { chunk: WavChunk; index: number }) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)

  const toggle = () => {
    const el = audioRef.current
    if (!el) return
    if (playing) {
      el.pause()
      el.currentTime = 0
      setPlaying(false)
    } else {
      el.play()
      setPlaying(true)
    }
  }

  const download = () => {
    const a = document.createElement("a")
    a.href = chunk.url
    a.download = `chunk-${index + 1}.wav`
    a.click()
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-sm border border-border/50 bg-muted/30 px-3 py-2">
      <audio
        ref={audioRef}
        src={chunk.url}
        onEnded={() => setPlaying(false)}
        preload="none"
      />
      <span className="text-xs font-medium text-muted-foreground tabular-nums">
        #{index + 1}
      </span>
      <span className="text-xs tabular-nums">{formatDuration(chunk.duration)}</span>
      <span className="text-[10px] text-muted-foreground">16kHz PCM</span>
      <div className="ml-auto flex gap-1">
        <Button variant="ghost" size="icon-xs" onClick={toggle}>
          {playing ? <Square className="size-3" /> : <Play className="size-3" />}
        </Button>
        <Button variant="ghost" size="icon-xs" onClick={download}>
          <Download className="size-3" />
        </Button>
      </div>
    </div>
  )
}

export default function RecorderPage() {
  const [deviceId] = useState<string | undefined>()
  const { status, start, stop, pause, resume, chunks, elapsed, stream, clearChunks } =
    useRecorder({ chunkDuration: 5, deviceId })
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [finalizeMessage, setFinalizeMessage] = useState<string>("")
  const [isFinalizing, setIsFinalizing] = useState(false)
  const [transcriptText, setTranscriptText] = useState<string>("")

  const chunkStoreRef = useRef<Map<number, WavChunk>>(new Map())
  const pendingQueueRef = useRef<number[]>([])
  const retryCountRef = useRef<Map<number, number>>(new Map())
  const isUploadWorkerRunningRef = useRef(false)
  const knownChunkCountRef = useRef(0)

  const isRecording = status === "recording"
  const isPaused = status === "paused"
  const isActive = isRecording || isPaused

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  const uploadChunk = useCallback(
    async (session: string, sequenceNumber: number) => {
      const chunk = chunkStoreRef.current.get(sequenceNumber)
      if (!chunk) {
        return
      }

      const formData = new FormData()
      formData.append("sequenceNumber", String(sequenceNumber))
      formData.append("audio", chunk.blob, `chunk-${sequenceNumber}.wav`)

      const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions/${session}/chunks`, {
        method: "POST",
        body: formData,
      })

      if (!response.ok) {
        throw new Error(`Chunk upload failed for #${sequenceNumber}`)
      }
    },
    []
  )

  const runUploadWorker = useCallback(
    async (session: string) => {
      if (isUploadWorkerRunningRef.current) {
        return
      }

      isUploadWorkerRunningRef.current = true

      try {
        while (pendingQueueRef.current.length > 0) {
          const sequenceNumber = pendingQueueRef.current[0]

          try {
            await uploadChunk(session, sequenceNumber)
            pendingQueueRef.current.shift()
            retryCountRef.current.delete(sequenceNumber)
          } catch {
            const retries = (retryCountRef.current.get(sequenceNumber) ?? 0) + 1
            retryCountRef.current.set(sequenceNumber, retries)
            const delayMs = Math.min(1000 * 2 ** (retries - 1), 5000)
            await wait(delayMs)
          }
        }
      } finally {
        isUploadWorkerRunningRef.current = false
      }
    },
    [uploadChunk]
  )

  useEffect(() => {
    if (!sessionId) {
      return
    }

    for (let i = knownChunkCountRef.current; i < chunks.length; i++) {
      chunkStoreRef.current.set(i, chunks[i])
      pendingQueueRef.current.push(i)
    }
    knownChunkCountRef.current = chunks.length

    void runUploadWorker(sessionId)
  }, [chunks, runUploadWorker, sessionId])

  const handlePrimary = useCallback(async () => {
    if (isActive) {
      stop()
      return
    }

    const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions`, {
      method: "POST",
    })
    if (!response.ok) {
      setFinalizeMessage("Failed to create recording session")
      return
    } else {
      const data = (await response.json()) as { sessionId: string }
      setSessionId(data.sessionId)
      setFinalizeMessage("")
      chunkStoreRef.current = new Map()
      pendingQueueRef.current = []
      retryCountRef.current = new Map()
      knownChunkCountRef.current = 0
      await start()
    }
  }, [isActive, start, stop])

  const finalizeSession = useCallback(async () => {
    if (!sessionId) {
      setFinalizeMessage("Start recording first")
      return
    }

    setIsFinalizing(true)

    try {
      await runUploadWorker(sessionId)

      let attempts = 0
      while (attempts < 5) {
        const finalizeResponse = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions/${sessionId}/finalize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ totalChunks: chunks.length }),
        })

        if (!finalizeResponse.ok) {
          throw new Error("Finalize failed")
        }

        const result = (await finalizeResponse.json()) as { complete: boolean; missing: number[] }
        if (result.complete) {
          setFinalizeMessage(
            `Finalize complete. Uploaded ${chunks.length} chunks. For speech-to-text, open Recordings and click Transcribe (can take 1–2 minutes).`
          )
          const transcriptResponse = await fetch(
            `${env.NEXT_PUBLIC_SERVER_URL}/sessions/${sessionId}/transcript`
          )
          if (transcriptResponse.ok) {
            const transcriptData = (await transcriptResponse.json()) as {
              sessionId: string
              transcript: string
            }
            setTranscriptText(transcriptData.transcript)
          } else {
            setTranscriptText("")
          }
          return
        }

        for (const missingSequence of result.missing) {
          if (!pendingQueueRef.current.includes(missingSequence)) {
            pendingQueueRef.current.push(missingSequence)
          }
        }

        await runUploadWorker(sessionId)
        attempts += 1
      }

      setFinalizeMessage("Finalize failed after retries; try again.")
    } catch {
      setFinalizeMessage("Finalize request failed.")
    } finally {
      setIsFinalizing(false)
    }
  }, [chunks.length, runUploadWorker, sessionId])

  return (
    <div className="container mx-auto flex max-w-lg flex-col items-center gap-6 px-4 py-8">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Recorder</CardTitle>
          <CardDescription>16 kHz / 16-bit PCM WAV — chunked every 5 s</CardDescription>
        </CardHeader>

        <CardContent className="flex flex-col gap-6">
          {/* Waveform */}
          <div className="overflow-hidden rounded-sm border border-border/50 bg-muted/20 text-foreground">
            <LiveWaveform
              active={isRecording}
              processing={isPaused}
              stream={stream}
              height={80}
              barWidth={3}
              barGap={1}
              barRadius={2}
              sensitivity={1.8}
              smoothingTimeConstant={0.85}
              fadeEdges
              fadeWidth={32}
              mode="static"
            />
          </div>

          {/* Timer */}
          <div className="text-center font-mono text-3xl tabular-nums tracking-tight">
            {formatTime(elapsed)}
          </div>

          {/* Controls */}
          <div className="flex items-center justify-center gap-3">
            {/* Record / Stop */}
            <Button
              size="lg"
              variant={isActive ? "destructive" : "default"}
              className="gap-2 px-5"
              onClick={handlePrimary}
              disabled={status === "requesting"}
            >
              {isActive ? (
                <>
                  <Square className="size-4" />
                  Stop
                </>
              ) : (
                <>
                  <Mic className="size-4" />
                  {status === "requesting" ? "Requesting..." : "Record"}
                </>
              )}
            </Button>

            {/* Pause / Resume */}
            {isActive && (
              <Button
                size="lg"
                variant="outline"
                className="gap-2"
                onClick={isPaused ? resume : pause}
              >
                {isPaused ? (
                  <>
                    <Play className="size-4" />
                    Resume
                  </>
                ) : (
                  <>
                    <Pause className="size-4" />
                    Pause
                  </>
                )}
              </Button>
            )}
            {!isActive && chunks.length > 0 && (
              <Button size="lg" variant="secondary" onClick={finalizeSession} disabled={isFinalizing}>
                {isFinalizing ? "Finalizing..." : "Finalize Upload"}
              </Button>
            )}
          </div>
          {finalizeMessage ? (
            <p className="text-center text-xs text-muted-foreground">{finalizeMessage}</p>
          ) : null}
        </CardContent>
      </Card>

      {transcriptText ? (
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Transcript (preview)</CardTitle>
            <CardDescription>
              Placeholder lines after finalize. For real speech-to-text, go to{" "}
              <Link href="/recordings" className="underline underline-offset-2">
                Recordings
              </Link>{" "}
              and click Transcribe.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <pre className="whitespace-pre-wrap text-sm text-foreground">{transcriptText}</pre>
          </CardContent>
        </Card>
      ) : null}

      {/* Chunks */}
      {chunks.length > 0 && (
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Chunks</CardTitle>
            <CardDescription>{chunks.length} recorded</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {chunks.map((chunk, i) => (
              <ChunkRow key={chunk.id} chunk={chunk} index={i} />
            ))}
            <Button
              variant="ghost"
              size="sm"
              className="mt-2 gap-1.5 self-end text-destructive"
              onClick={clearChunks}
            >
              <Trash2 className="size-3" />
              Clear all
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
