"use client";

import { useCallback, useEffect, useState } from "react";

import { env } from "@my-better-t-app/env/web";
import { Button } from "@my-better-t-app/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@my-better-t-app/ui/components/card";

type RecordingRow = {
  id: string;
  status: string;
  totalChunks: number;
  createdAt: string;
};

type SessionsResponse = {
  sessions: RecordingRow[];
};

type TranscriptResponse = {
  sessionId: string;
  transcript: string;
  mode?: string | null;
};

function formatDate(iso: string) {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toLocaleString();
}

export default function RecordingsPage() {
  const [rows, setRows] = useState<RecordingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState("");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [transcriptText, setTranscriptText] = useState("");
  const [transcriptMode, setTranscriptMode] = useState<string | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setErrorMessage("");
    try {
      const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions`);
      if (!response.ok) {
        throw new Error("Failed to load recordings");
      }
      const data = (await response.json()) as SessionsResponse;
      setRows(data.sessions);
    } catch {
      setErrorMessage("Unable to load recordings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const handleViewTranscript = useCallback(async (sessionId: string) => {
    setTranscriptLoading(true);
    setSelectedSessionId(sessionId);
    setTranscriptText("");
    setTranscriptMode(null);

    try {
      const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions/${sessionId}/transcript`);
      if (!response.ok) {
        setTranscriptText("Transcript not found.");
        return;
      }
      const data = (await response.json()) as TranscriptResponse;
      setTranscriptText(data.transcript);
      setTranscriptMode(data.mode ?? null);
    } catch {
      setTranscriptText("Failed to fetch transcript.");
    } finally {
      setTranscriptLoading(false);
    }
  }, []);

  const handleTranscribe = useCallback(
    async (sessionId: string) => {
      setBusySessionId(sessionId);
      setTranscriptLoading(true);
      setSelectedSessionId(sessionId);
      try {
        const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/sessions/${sessionId}/transcribe`, {
          method: "POST",
        });
        if (!response.ok) {
          const payload = (await response.json()) as { error?: string };
          setTranscriptText(payload.error ?? "Transcription failed.");
          setTranscriptMode(null);
          return;
        }
        await handleViewTranscript(sessionId);
      } catch {
        setTranscriptText("Failed to start transcription.");
      } finally {
        setBusySessionId(null);
        setTranscriptLoading(false);
      }
    },
    [handleViewTranscript]
  );

  return (
    <div className="container mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <Card>
        <CardHeader>
          <CardTitle>Recordings</CardTitle>
          <CardDescription>
            Transcribe runs locally (Whisper) and can take 1–2 minutes. Use Transcribe only when status is complete.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex justify-end">
            <Button variant="outline" onClick={loadSessions}>
              Refresh
            </Button>
          </div>

          {loading ? <p className="text-sm text-muted-foreground">Loading recordings...</p> : null}
          {errorMessage ? <p className="text-sm text-destructive">{errorMessage}</p> : null}

          {!loading && rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No recordings found.</p>
          ) : null}

          {rows.length > 0 ? (
            <div className="overflow-x-auto rounded-sm border border-border/60">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40">
                  <tr>
                    <th className="px-3 py-2">Session ID</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Chunks</th>
                    <th className="px-3 py-2">Created</th>
                    <th className="px-3 py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className="border-t border-border/40">
                      <td className="px-3 py-2 font-mono text-xs">{row.id}</td>
                      <td className="px-3 py-2">{row.status}</td>
                      <td className="px-3 py-2">{row.totalChunks}</td>
                      <td className="px-3 py-2">{formatDate(row.createdAt)}</td>
                      <td className="px-3 py-2">
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => void handleTranscribe(row.id)}
                            disabled={busySessionId === row.id || row.status !== "complete"}
                            title={
                              row.status !== "complete"
                                ? "Finalize the session first (status must be complete)"
                                : "Run local Whisper transcription (may take 1–2 minutes)"
                            }
                          >
                            {busySessionId === row.id ? "Transcribing..." : "Transcribe"}
                          </Button>
                          <Button size="sm" variant="secondary" onClick={() => void handleViewTranscript(row.id)}>
                            View text
                          </Button>
                          <a
                            href={`${env.NEXT_PUBLIC_SERVER_URL}/sessions/${row.id}/transcript/download`}
                            target="_blank"
                            rel="noopener"
                          >
                            <Button size="sm" variant="outline">
                              Download .txt
                            </Button>
                          </a>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {selectedSessionId ? (
        <Card>
          <CardHeader>
            <CardTitle>Transcript</CardTitle>
            <CardDescription className="font-mono text-xs">{selectedSessionId}</CardDescription>
            {transcriptMode ? (
              <p className="text-xs text-muted-foreground">Mode: {transcriptMode}</p>
            ) : null}
          </CardHeader>
          <CardContent>
            {transcriptLoading ? (
              <p className="text-sm text-muted-foreground">Loading transcript...</p>
            ) : (
              <pre className="whitespace-pre-wrap text-sm">{transcriptText || "No transcript."}</pre>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
