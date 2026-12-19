export interface TurnApiCallsBreakdown {
  chat: number;
  tts: number;
  stt: number;
  learn: number;
  total: number;
}

export interface TurnLatencyRecord {
  requestId: string;
  timestamp: string;
  route: string;
  model: string;
  keyLabel: string;
  promptMs: number;
  sttMs?: number;
  llmTtftMs: number;
  llmTotalMs: number;
  ttsFirstMs: number;
  ttsTotalMs: number;
  serverTtfaMs: number;
  serverTotalMs: number;
  cachedTts: boolean;
  chunkCount: number;
  apiCalls?: TurnApiCallsBreakdown;
}

export interface LatencySummaryStats {
  totalMeasuredTurns: number;
  lastTurn: TurnLatencyRecord | null;
  avgPromptMs: number;
  avgLlmTtftMs: number;
  avgLlmTotalMs: number;
  avgTtsFirstMs: number;
  avgServerTtfaMs: number;
  avgServerTotalMs: number;
  p95ServerTtfaMs: number;
  p95ServerTotalMs: number;
}

export interface LatencyTelemetrySnapshot {
  summary: LatencySummaryStats;
  recentTurns: TurnLatencyRecord[];
}

const MAX_LATENCY_TURNS = 30;

function roundMs(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 10) / 10;
}

function mean(vals: number[]): number {
  if (!vals.length) return 0;
  return roundMs(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function p95(vals: number[]): number {
  if (!vals.length) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return roundMs(sorted[idx]);
}

class LatencyTracker {
  private turns: TurnLatencyRecord[] = [];
  private totalTurnsCount = 0;

  recordTurn(input: Omit<TurnLatencyRecord, "timestamp">): TurnLatencyRecord {
    const rec: TurnLatencyRecord = {
      ...input,
      timestamp: new Date().toISOString(),
      promptMs: roundMs(input.promptMs),
      llmTtftMs: roundMs(input.llmTtftMs),
      llmTotalMs: roundMs(input.llmTotalMs),
      ttsFirstMs: roundMs(input.ttsFirstMs),
      ttsTotalMs: roundMs(input.ttsTotalMs),
      serverTtfaMs: roundMs(input.serverTtfaMs),
      serverTotalMs: roundMs(input.serverTotalMs),
    };
    this.totalTurnsCount += 1;
    this.turns.unshift(rec);
    if (this.turns.length > MAX_LATENCY_TURNS) {
      this.turns.length = MAX_LATENCY_TURNS;
    }
    return rec;
  }

  getSummary(): LatencySummaryStats {
    const lastTurn = this.turns[0] || null;
    return {
      totalMeasuredTurns: this.totalTurnsCount,
      lastTurn,
      avgPromptMs: mean(this.turns.map((t) => t.promptMs)),
      avgLlmTtftMs: mean(this.turns.map((t) => t.llmTtftMs)),
      avgLlmTotalMs: mean(this.turns.map((t) => t.llmTotalMs)),
      avgTtsFirstMs: mean(this.turns.map((t) => t.ttsFirstMs)),
      avgServerTtfaMs: mean(this.turns.map((t) => t.serverTtfaMs)),
      avgServerTotalMs: mean(this.turns.map((t) => t.serverTotalMs)),
      p95ServerTtfaMs: p95(this.turns.map((t) => t.serverTtfaMs)),
      p95ServerTotalMs: p95(this.turns.map((t) => t.serverTotalMs)),
    };
  }

  getTelemetry(): LatencyTelemetrySnapshot {
    return {
      summary: this.getSummary(),
      recentTurns: this.turns.map((t) => ({ ...t })),
    };
  }
}

export const latencyTracker = new LatencyTracker();
