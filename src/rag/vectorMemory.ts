import { getGeminiClientForKey } from "../geminiClient.js";
import { keyManager } from "../keyManager.js";
import { db, VectorMemoryRecord } from "../db/database.js";
import { logger } from "../core/logger.js";
import { APP_TIMEZONE, getZonedParts } from "../core/time.js";

export const EMBEDDING_DIM = 256;

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "he",
  "in", "is", "it", "its", "of", "on", "that", "the", "to", "was", "were", "will",
  "with", "i", "me", "my", "you", "your", "sir", "jarvis", "please", "can", "do",
]);

function normalizeVector(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm <= 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

function fnv1a(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function localEmbedText(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIM).fill(0);
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return vec;

  const tokens = cleaned.split(" ").filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  for (const tok of tokens) {
    const idx = fnv1a(`w:${tok}`) % EMBEDDING_DIM;
    vec[idx] += 2.0;

    // Character trigrams capture Urdu/Roman-Urdu spelling variations cleanly
    if (tok.length >= 3) {
      for (let i = 0; i <= tok.length - 3; i++) {
        const tri = tok.slice(i, i + 3);
        const triIdx = fnv1a(`t:${tri}`) % EMBEDDING_DIM;
        vec[triIdx] += 0.65;
      }
    }
  }

  return normalizeVector(vec);
}

export async function generateEmbedding(
  text: string
): Promise<{ vector: number[]; provider: "gemini" | "local" }> {
  const clean = (text || "").trim().slice(0, 1500);
  if (!clean) {
    return { vector: new Array<number>(EMBEDDING_DIM).fill(0), provider: "local" };
  }

  // Free-tier quota protection: default to zero-cost local trigram embeddings (0 API calls).
  // Set RAG_REMOTE_EMBEDDINGS=true only if using a dedicated background/paid key.
  if (process.env.RAG_REMOTE_EMBEDDINGS === "true") {
    const candidates = keyManager
      .getBackgroundCandidates({ preferGroq: false, allowPrimaryFallback: false })
      .filter((k) => k.provider === "gemini");
    for (const slot of candidates.slice(0, 2)) {
      const client = getGeminiClientForKey(slot.apiKey);
      if (!client) continue;
      for (const model of ["gemini-embedding-001", "text-embedding-004"]) {
        const started = performance.now();
        try {
          const res = await client.models.embedContent({
            model,
            contents: clean,
            config: { outputDimensionality: EMBEDDING_DIM },
          });
          const values = res.embeddings?.[0]?.values;
          if (Array.isArray(values) && values.length >= 64) {
            const sized = values.slice(0, EMBEDDING_DIM);
            while (sized.length < EMBEDDING_DIM) sized.push(0);
            keyManager.recordApiCall({
              feature: "rag_embed",
              slot,
              model,
              outcome: "ok",
              durationMs: performance.now() - started,
            });
            return { vector: normalizeVector(sized), provider: "gemini" };
          }
        } catch (err) {
          const es = String(err);
          const isRl = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
          keyManager.recordApiCall({
            feature: "rag_embed",
            slot,
            model,
            outcome: isRl ? "rate_limit" : "error",
            durationMs: performance.now() - started,
            detail: es,
          });
        }
      }
    }
  }

  keyManager.recordSkippedFeature("rag_embed", "local", "Zero-quota local trigram vector", "local-trigram-256d");
  return { vector: localEmbedText(clean), provider: "local" };
}

export class VectorMemoryService {
  private recentHashes = new Set<string>();
  private indexQueue: Promise<void> = Promise.resolve();

  shouldIndex(text: string): boolean {
    const clean = (text || "").trim();
    if (clean.length < 10) return false;
    if (/^(hi|hello|hey|ok|okay|yes|no|haan|nahi|shukriya|thanks)\.?$/i.test(clean)) return false;
    return true;
  }

  enqueueIndex(params: {
    content: string;
    sourceType: "chat" | "fact" | "episode" | "skill";
    role?: string;
    metadata?: Record<string, unknown>;
  }): void {
    const content = (params.content || "").trim();
    if (!this.shouldIndex(content)) return;

    const dedupeKey = `${params.sourceType}:${content.toLowerCase().slice(0, 160)}`;
    if (this.recentHashes.has(dedupeKey)) return;
    this.recentHashes.add(dedupeKey);
    if (this.recentHashes.size > 500) {
      const first = this.recentHashes.values().next().value;
      if (first) this.recentHashes.delete(first);
    }

    this.indexQueue = this.indexQueue
      .then(async () => {
        await this.indexNow(params);
      })
      .catch((err) => {
        logger.debug("rag", "Background vector indexing skipped", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  async indexNow(params: {
    content: string;
    sourceType: "chat" | "fact" | "episode" | "skill";
    role?: string;
    metadata?: Record<string, unknown>;
  }): Promise<VectorMemoryRecord | null> {
    const content = (params.content || "").trim();
    if (!this.shouldIndex(content)) return null;

    const { vector, provider } = await generateEmbedding(content);
    const state = db.getState();
    const z = getZonedParts(APP_TIMEZONE);
    const rec: VectorMemoryRecord = {
      id: state.counters.nextVectorId++,
      content: content.slice(0, 1200),
      source_type: params.sourceType,
      role: params.role || "system",
      metadata: params.metadata || {},
      embedding: vector,
      embedding_provider: provider,
      created_at: z.isoSeconds,
    };

    db.saveVectorMemory(rec);
    return rec;
  }

  async search(
    query: string,
    topK: number = 5,
    minScore: number = 0.24
  ): Promise<Array<{ id: number; content: string; source_type: string; role: string; score: number; created_at: string }>> {
    const clean = (query || "").trim();
    if (clean.length < 3) return [];

    try {
      const { vector } = await generateEmbedding(clean);
      return await db.searchVectorMemories(vector, topK, minScore);
    } catch (err) {
      logger.warn("rag", "Semantic search fallback error", {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }
}

export const vectorMemory = new VectorMemoryService();
