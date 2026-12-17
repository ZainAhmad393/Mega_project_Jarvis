import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { logger } from "../core/logger.js";
import {
  createDefaultSecurityState,
  decryptJson,
  decryptString,
  encryptJson,
  encryptString,
  generateRuntimeKeys,
  setPersistedRuntimeKeys,
  type PersistedRuntimeKeys,
  type PersistedSecurityState,
} from "../core/security.js";
import { createDefaultPushConfig, type PersistedPushConfig } from "../core/pushService.js";
import type {
  TodoItem,
  TaskCompletion,
  MemoryFact,
  ContactRecord,
  SkillRecord,
  EpisodeRecord,
  SystemIssue,
  PendingAction,
  ChatMessage,
} from "../memory.js";

export interface PersistedVirtualLifeState {
  energy: number;
  hunger: number;
  focus: number;
  curiosity: number;
  xp: number;
  autonomousMode: boolean;
  currentFocusGoal: string | null;
  overrideState: {
    room: "quarters" | "kitchen" | "lab" | "observatory";
    activity: string;
    thought: string;
    mood: string;
    isSleeping: boolean;
    expiresAt: number;
  } | null;
  worldUpdates: Array<{
    id: number;
    topic: string;
    summary: string;
    sourceUrl?: string;
    sourceTitle?: string;
    createdAt: string;
  }>;
  nextUpdateId: number;
  updatedAt: string;
}

export interface VectorMemoryRecord {
  id: number;
  content: string;
  source_type: "chat" | "fact" | "episode" | "skill";
  role: string;
  metadata: Record<string, unknown>;
  embedding: number[];
  embedding_provider: "gemini" | "local";
  created_at: string;
}

export interface PersistedDatabaseState {
  todos: TodoItem[];
  taskCompletions: TaskCompletion[];
  memories: MemoryFact[];
  contacts: ContactRecord[];
  skills: SkillRecord[];
  episodes: EpisodeRecord[];
  systemIssues: SystemIssue[];
  pendingActions: PendingAction[];
  chatMessages: ChatMessage[];
  virtualLife: PersistedVirtualLifeState | null;
  vectorMemories: VectorMemoryRecord[];
  monitors: MonitorRuleRecord[];
  agentPlanRuns: AgentPlanRunRecord[];
  securityState: PersistedSecurityState;
  pushConfig: PersistedPushConfig;
  runtimeKeys: PersistedRuntimeKeys | null;
  counters: {
    nextTodoId: number;
    nextCompletionId: number;
    nextEpisodeId: number;
    nextIssueId: number;
    nextPendingId: number;
    nextChatId: number;
    nextVectorId: number;
    nextMonitorId: number;
    nextPlanId: number;
  };
}

export interface MonitorRuleRecord {
  id: number;
  label: string;
  kind: "url" | "news" | "weather" | "schedule";
  target: string;
  condition: string;
  interval_mins: number;
  last_checked_at: string | null;
  last_value: string | null;
  last_digest: string | null;
  enabled: number;
  created_at: string;
}

export interface AgentPlanStepRecord {
  index: number;
  title: string;
  tool?: string;
  args?: Record<string, unknown>;
  status: "pending" | "running" | "verified" | "failed" | "paused";
  outputSummary?: string;
}

export interface AgentPlanRunRecord {
  id: number;
  goal: string;
  status: "planning" | "running" | "verifying" | "paused_confirmation" | "completed" | "failed";
  steps: AgentPlanStepRecord[];
  report: string;
  created_at: string;
  updated_at: string;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function emptyState(): PersistedDatabaseState {
  return {
    todos: [],
    taskCompletions: [],
    memories: [],
    contacts: [],
    skills: [],
    episodes: [],
    systemIssues: [],
    pendingActions: [],
    chatMessages: [],
    virtualLife: null,
    vectorMemories: [],
    monitors: [],
    agentPlanRuns: [],
    securityState: createDefaultSecurityState(),
    pushConfig: createDefaultPushConfig(),
    runtimeKeys: null,
    counters: {
      nextTodoId: 1,
      nextCompletionId: 1,
      nextEpisodeId: 1,
      nextIssueId: 1,
      nextPendingId: 1,
      nextChatId: 1,
      nextVectorId: 1,
      nextMonitorId: 1,
      nextPlanId: 1,
    },
  };
}

function resolveLocalDbFile(): string {
  const configuredDir = (process.env.JARVIS_DATA_DIR || "").trim();
  const baseDir = configuredDir ? path.resolve(configuredDir) : path.resolve(process.cwd(), "data");
  const target = path.resolve(baseDir, "jarvis-db.json");
  if (!target.startsWith(baseDir + path.sep)) {
    throw new Error("Invalid data directory path");
  }
  return target;
}

export class JarvisDatabase {
  private pool: Pool | null = null;
  private pgVectorEnabled = false;
  private mode: "postgres" | "local-file" = "local-file";
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private state: PersistedDatabaseState = emptyState();
  private localFilePath = resolveLocalDbFile();
  private localFlushTimer: NodeJS.Timeout | null = null;
  private pgWriteChain: Promise<void> = Promise.resolve();

  getMode(): "postgres" | "local-file" {
    return this.mode;
  }

  hasPgVector(): boolean {
    return this.pgVectorEnabled;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  getState(): PersistedDatabaseState {
    return this.state;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._initInternal();
    return this.initPromise;
  }

  private async _initInternal(): Promise<void> {
    this.localFilePath = resolveLocalDbFile();
    const dbUrl = (process.env.DATABASE_URL || "").trim();

    if (dbUrl) {
      try {
        const isLocalHost = /localhost|127\.0\.0\.1/i.test(dbUrl);
        const disableSsl = /sslmode=disable/i.test(dbUrl);
        this.pool = new Pool({
          connectionString: dbUrl,
          max: 5,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 8_000,
          ssl: !isLocalHost && !disableSsl ? { rejectUnauthorized: false } : undefined,
        });
        await this.pool.query("SELECT 1");
        await this.ensurePostgresSchema();
        await this.loadFromPostgres();
        this.mode = "postgres";
        this.initialized = true;
        logger.info("db", "Connected to PostgreSQL persistent database", {
          pgvector: this.pgVectorEnabled,
          todos: this.state.todos.length,
          contacts: this.state.contacts.length,
          memories: this.state.memories.length,
          vectorMemories: this.state.vectorMemories.length,
        });
        return;
      } catch (err) {
        logger.warn("db", "PostgreSQL unavailable, falling back to local disk store", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (this.pool) {
          await this.pool.end().catch(() => undefined);
          this.pool = null;
        }
      }
    }

    this.loadFromLocalFile();
    this.mode = "local-file";
    this.initialized = true;
    logger.info("db", "Using local disk persistent database", {
      file: path.basename(this.localFilePath),
      todos: this.state.todos.length,
      contacts: this.state.contacts.length,
      memories: this.state.memories.length,
      vectorMemories: this.state.vectorMemories.length,
    });
  }

  private async ensurePostgresSchema(): Promise<void> {
    if (!this.pool) return;

    try {
      await this.pool.query("CREATE EXTENSION IF NOT EXISTS vector;");
      this.pgVectorEnabled = true;
    } catch {
      this.pgVectorEnabled = false;
      logger.warn("db", "pgvector extension not enabled; using DOUBLE PRECISION[] vector storage with cosine similarity");
    }

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS jarvis_todos (
        id INTEGER PRIMARY KEY,
        task TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        due_time TEXT,
        recurrence TEXT NOT NULL DEFAULT 'once',
        reminded INTEGER NOT NULL DEFAULT 0,
        pre_reminded INTEGER NOT NULL DEFAULT 0,
        pre_reminded_30 INTEGER NOT NULL DEFAULT 0,
        pre_reminded_5 INTEGER NOT NULL DEFAULT 0,
        remind_before_mins INTEGER NOT NULL DEFAULT 30,
        snoozed_until TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      ALTER TABLE jarvis_todos ADD COLUMN IF NOT EXISTS snoozed_until TEXT;
      ALTER TABLE jarvis_todos ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';

      CREATE TABLE IF NOT EXISTS jarvis_task_completions (
        id INTEGER PRIMARY KEY,
        todo_id INTEGER,
        task TEXT NOT NULL,
        recurrence TEXT NOT NULL DEFAULT 'once',
        completed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_memories (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_contacts (
        key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        instagram TEXT NOT NULL DEFAULT '',
        facebook TEXT NOT NULL DEFAULT '',
        tiktok TEXT NOT NULL DEFAULT '',
        twitter TEXT NOT NULL DEFAULT '',
        linkedin TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_skills (
        name TEXT PRIMARY KEY,
        trigger_phrase TEXT NOT NULL,
        instructions TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        usage_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_episodes (
        id INTEGER PRIMARY KEY,
        summary TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_system_issues (
        id INTEGER PRIMARY KEY,
        issue_type TEXT NOT NULL,
        component TEXT NOT NULL,
        details TEXT NOT NULL,
        latency_ms DOUBLE PRECISION,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_pending_actions (
        id INTEGER PRIMARY KEY,
        action_type TEXT NOT NULL,
        payload JSONB NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_chat_messages (
        id INTEGER PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        action_url TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_virtual_life (
        id INTEGER PRIMARY KEY DEFAULT 1,
        state JSONB NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_monitors (
        id INTEGER PRIMARY KEY,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        condition TEXT NOT NULL DEFAULT '',
        interval_mins INTEGER NOT NULL DEFAULT 30,
        last_checked_at TEXT,
        last_value TEXT,
        last_digest TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_agent_runs (
        id INTEGER PRIMARY KEY,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        steps JSONB NOT NULL DEFAULT '[]'::jsonb,
        report TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_security_state (
        id INTEGER PRIMARY KEY DEFAULT 1,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_push_state (
        id INTEGER PRIMARY KEY DEFAULT 1,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_runtime_keys (
        id INTEGER PRIMARY KEY DEFAULT 1,
        jwt_secret TEXT NOT NULL,
        enc_secret TEXT NOT NULL,
        vault_secret TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    if (this.pgVectorEnabled) {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS jarvis_vector_memories (
          id INTEGER PRIMARY KEY,
          content TEXT NOT NULL,
          source_type TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          embedding vector(256) NOT NULL,
          embedding_provider TEXT NOT NULL DEFAULT 'local',
          created_at TEXT NOT NULL
        );
      `);
    } else {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS jarvis_vector_memories (
          id INTEGER PRIMARY KEY,
          content TEXT NOT NULL,
          source_type TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          embedding DOUBLE PRECISION[] NOT NULL,
          embedding_provider TEXT NOT NULL DEFAULT 'local',
          created_at TEXT NOT NULL
        );
      `);
    }
  }

  private async loadFromPostgres(): Promise<void> {
    if (!this.pool) return;
    const s = emptyState();

    // Ensure runtime encryption/JWT fallback keys are loaded BEFORE decrypting any persisted rows
    try {
      const keyRes = await this.pool.query(
        "SELECT jwt_secret, enc_secret, vault_secret FROM jarvis_runtime_keys WHERE id = 1"
      );
      if (keyRes.rows[0]?.jwt_secret && keyRes.rows[0]?.enc_secret && keyRes.rows[0]?.vault_secret) {
        s.runtimeKeys = {
          jwtSecret: String(keyRes.rows[0].jwt_secret),
          encSecret: String(keyRes.rows[0].enc_secret),
          vaultSecret: String(keyRes.rows[0].vault_secret),
        };
      } else {
        const gen = generateRuntimeKeys();
        await this.pool.query(
          `INSERT INTO jarvis_runtime_keys (id, jwt_secret, enc_secret, vault_secret, created_at)
           VALUES (1, $1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [gen.jwtSecret, gen.encSecret, gen.vaultSecret, new Date().toISOString()]
        );
        const recheck = await this.pool.query(
          "SELECT jwt_secret, enc_secret, vault_secret FROM jarvis_runtime_keys WHERE id = 1"
        );
        s.runtimeKeys = recheck.rows[0]
          ? {
              jwtSecret: String(recheck.rows[0].jwt_secret),
              encSecret: String(recheck.rows[0].enc_secret),
              vaultSecret: String(recheck.rows[0].vault_secret),
            }
          : gen;
      }
      setPersistedRuntimeKeys(s.runtimeKeys);
    } catch {
      const gen = generateRuntimeKeys();
      s.runtimeKeys = gen;
      setPersistedRuntimeKeys(gen);
    }

    const [
      todosRes,
      compRes,
      memRes,
      contactRes,
      skillRes,
      epRes,
      issueRes,
      pendingRes,
      chatRes,
      lifeRes,
      vecRes,
      monRes,
      planRes,
      secRes,
      pushRes,
    ] = await Promise.all([
      this.pool.query("SELECT * FROM jarvis_todos ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_task_completions ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_memories"),
      this.pool.query("SELECT * FROM jarvis_contacts"),
      this.pool.query("SELECT * FROM jarvis_skills"),
      this.pool.query("SELECT * FROM jarvis_episodes ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_system_issues ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_pending_actions ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_chat_messages ORDER BY id ASC"),
      this.pool.query("SELECT state FROM jarvis_virtual_life WHERE id = 1"),
      this.pool.query(
        "SELECT id, content, source_type, role, metadata, embedding::text AS embedding_raw, embedding_provider, created_at FROM jarvis_vector_memories ORDER BY id DESC LIMIT 1000"
      ),
      this.pool.query("SELECT * FROM jarvis_monitors ORDER BY id ASC"),
      this.pool.query("SELECT * FROM jarvis_agent_runs ORDER BY id ASC"),
      this.pool.query("SELECT payload FROM jarvis_security_state WHERE id = 1"),
      this.pool.query("SELECT payload FROM jarvis_push_state WHERE id = 1"),
    ]);

    s.todos = todosRes.rows;
    s.taskCompletions = compRes.rows;
    s.memories = memRes.rows.map((r) => ({
      ...r,
      value: decryptString(String(r.value || "")),
    }));
    s.contacts = contactRes.rows.map((r) => ({
      ...r,
      phone: decryptString(String(r.phone || "")),
      email: decryptString(String(r.email || "")),
      notes: decryptString(String(r.notes || "")),
    }));
    s.skills = skillRes.rows;
    s.episodes = epRes.rows.map((r) => ({
      ...r,
      summary: decryptString(String(r.summary || "")),
    }));
    s.systemIssues = issueRes.rows;
    s.pendingActions = pendingRes.rows.map((r) => {
      const parsedPayload = typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload || {};
      return {
        ...r,
        summary: decryptString(String(r.summary || "")),
        payload: decryptJson<Record<string, any>>(parsedPayload, {}),
      };
    });
    s.chatMessages = chatRes.rows.map((r) => ({
      ...r,
      content: decryptString(String(r.content || "")),
    }));
    if (lifeRes.rows[0]?.state) {
      s.virtualLife =
        typeof lifeRes.rows[0].state === "string"
          ? JSON.parse(lifeRes.rows[0].state)
          : lifeRes.rows[0].state;
    }

    s.vectorMemories = vecRes.rows
      .reverse()
      .map((r) => ({
        id: Number(r.id),
        content: decryptString(String(r.content || "")),
        source_type: (r.source_type || "chat") as VectorMemoryRecord["source_type"],
        role: String(r.role || "user"),
        metadata: typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata || {},
        embedding: this.parsePgVector(r.embedding_raw),
        embedding_provider: (r.embedding_provider === "gemini" ? "gemini" : "local") as "gemini" | "local",
        created_at: String(r.created_at || ""),
      }))
      .filter((v) => v.embedding.length > 0);

    s.monitors = monRes.rows;
    s.agentPlanRuns = planRes.rows.map((r) => ({
      ...r,
      steps: typeof r.steps === "string" ? JSON.parse(r.steps) : r.steps || [],
    }));
    if (secRes.rows[0]?.payload) {
      s.securityState = {
        ...createDefaultSecurityState(),
        ...decryptJson<Partial<PersistedSecurityState>>(secRes.rows[0].payload, {}),
      };
    }
    if (pushRes.rows[0]?.payload) {
      s.pushConfig = {
        ...createDefaultPushConfig(),
        ...decryptJson<Partial<PersistedPushConfig>>(pushRes.rows[0].payload, {}),
      };
    }

    s.counters = {
      nextTodoId: this.maxId(s.todos) + 1,
      nextCompletionId: this.maxId(s.taskCompletions) + 1,
      nextEpisodeId: this.maxId(s.episodes) + 1,
      nextIssueId: this.maxId(s.systemIssues) + 1,
      nextPendingId: this.maxId(s.pendingActions) + 1,
      nextChatId: this.maxId(s.chatMessages) + 1,
      nextVectorId: this.maxId(s.vectorMemories) + 1,
      nextMonitorId: this.maxId(s.monitors) + 1,
      nextPlanId: this.maxId(s.agentPlanRuns) + 1,
    };

    this.state = s;
  }

  private parsePgVector(raw: unknown): number[] {
    if (Array.isArray(raw)) return raw.map(Number).filter(Number.isFinite);
    const txt = String(raw || "").trim();
    if (!txt) return [];
    const cleaned = txt.replace(/^[\[{]|[\]}]$/g, "");
    if (!cleaned) return [];
    return cleaned.split(",").map((n) => Number(n.trim())).filter(Number.isFinite);
  }

  private maxId(arr: Array<{ id: number }>): number {
    let m = 0;
    for (const item of arr) {
      if (Number(item.id) > m) m = Number(item.id);
    }
    return m;
  }

  private loadFromLocalFile(): void {
    try {
      if (!fs.existsSync(this.localFilePath)) {
        const fresh = emptyState();
        fresh.runtimeKeys = generateRuntimeKeys();
        setPersistedRuntimeKeys(fresh.runtimeKeys);
        this.state = fresh;
        return;
      }
      const raw = fs.readFileSync(this.localFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedDatabaseState> & {
        securityStateEnc?: string;
        pushConfigEnc?: string;
      };
      const s = emptyState();
      if (parsed.runtimeKeys?.jwtSecret && parsed.runtimeKeys?.encSecret && parsed.runtimeKeys?.vaultSecret) {
        s.runtimeKeys = parsed.runtimeKeys;
      } else {
        s.runtimeKeys = generateRuntimeKeys();
      }
      setPersistedRuntimeKeys(s.runtimeKeys);
      if (Array.isArray(parsed.todos)) s.todos = parsed.todos;
      if (Array.isArray(parsed.taskCompletions)) s.taskCompletions = parsed.taskCompletions;
      if (Array.isArray(parsed.memories)) {
        s.memories = parsed.memories.map((m) => ({ ...m, value: decryptString(m.value) }));
      }
      if (Array.isArray(parsed.contacts)) {
        s.contacts = parsed.contacts.map((c) => ({
          ...c,
          phone: decryptString(c.phone),
          email: decryptString(c.email),
          notes: decryptString(c.notes),
        }));
      }
      if (Array.isArray(parsed.skills)) s.skills = parsed.skills;
      if (Array.isArray(parsed.episodes)) {
        s.episodes = parsed.episodes.map((e) => ({ ...e, summary: decryptString(e.summary) }));
      }
      if (Array.isArray(parsed.systemIssues)) s.systemIssues = parsed.systemIssues;
      if (Array.isArray(parsed.pendingActions)) {
        s.pendingActions = parsed.pendingActions.map((a) => ({
          ...a,
          summary: decryptString(a.summary),
          payload: decryptJson<Record<string, any>>(a.payload, {}),
        }));
      }
      if (Array.isArray(parsed.chatMessages)) {
        s.chatMessages = parsed.chatMessages.map((m) => ({ ...m, content: decryptString(m.content) }));
      }
      if (parsed.virtualLife) s.virtualLife = parsed.virtualLife;
      if (Array.isArray(parsed.vectorMemories)) {
        s.vectorMemories = parsed.vectorMemories.map((v) => ({ ...v, content: decryptString(v.content) }));
      }
      if (Array.isArray(parsed.monitors)) s.monitors = parsed.monitors;
      if (Array.isArray(parsed.agentPlanRuns)) s.agentPlanRuns = parsed.agentPlanRuns;
      if (typeof parsed.securityStateEnc === "string") {
        s.securityState = {
          ...createDefaultSecurityState(),
          ...decryptJson<Partial<PersistedSecurityState>>(parsed.securityStateEnc, {}),
        };
      } else if (parsed.securityState) {
        s.securityState = { ...createDefaultSecurityState(), ...parsed.securityState };
      }
      if (typeof parsed.pushConfigEnc === "string") {
        s.pushConfig = {
          ...createDefaultPushConfig(),
          ...decryptJson<Partial<PersistedPushConfig>>(parsed.pushConfigEnc, {}),
        };
      } else if (parsed.pushConfig) {
        s.pushConfig = { ...createDefaultPushConfig(), ...parsed.pushConfig };
      }
      s.counters = {
        nextTodoId: Math.max(parsed.counters?.nextTodoId || 1, this.maxId(s.todos) + 1),
        nextCompletionId: Math.max(parsed.counters?.nextCompletionId || 1, this.maxId(s.taskCompletions) + 1),
        nextEpisodeId: Math.max(parsed.counters?.nextEpisodeId || 1, this.maxId(s.episodes) + 1),
        nextIssueId: Math.max(parsed.counters?.nextIssueId || 1, this.maxId(s.systemIssues) + 1),
        nextPendingId: Math.max(parsed.counters?.nextPendingId || 1, this.maxId(s.pendingActions) + 1),
        nextChatId: Math.max(parsed.counters?.nextChatId || 1, this.maxId(s.chatMessages) + 1),
        nextVectorId: Math.max(parsed.counters?.nextVectorId || 1, this.maxId(s.vectorMemories) + 1),
        nextMonitorId: Math.max(parsed.counters?.nextMonitorId || 1, this.maxId(s.monitors) + 1),
        nextPlanId: Math.max(parsed.counters?.nextPlanId || 1, this.maxId(s.agentPlanRuns) + 1),
      };
      this.state = s;
    } catch (err) {
      logger.warn("db", "Failed to read local DB snapshot; starting clean", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.state = emptyState();
    }
  }

  private scheduleLocalFlush(): void {
    if (this.mode !== "local-file") return;
    if (this.localFlushTimer) return;
    this.localFlushTimer = setTimeout(() => {
      this.localFlushTimer = null;
      this.flushLocalSync();
    }, 120);
  }

  flushLocalSync(): void {
    if (this.mode !== "local-file") return;
    try {
      const dir = path.dirname(this.localFilePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const encryptedSnapshot = {
        todos: this.state.todos,
        taskCompletions: this.state.taskCompletions,
        memories: this.state.memories.map((m) => ({ ...m, value: encryptString(m.value) })),
        contacts: this.state.contacts.map((c) => ({
          ...c,
          phone: encryptString(c.phone),
          email: encryptString(c.email),
          notes: encryptString(c.notes),
        })),
        skills: this.state.skills,
        episodes: this.state.episodes.map((e) => ({ ...e, summary: encryptString(e.summary) })),
        systemIssues: this.state.systemIssues,
        pendingActions: this.state.pendingActions.map((a) => ({
          ...a,
          summary: encryptString(a.summary),
          payload: { __enc: encryptJson(a.payload || {}) },
        })),
        chatMessages: this.state.chatMessages.map((m) => ({ ...m, content: encryptString(m.content) })),
        virtualLife: this.state.virtualLife,
        vectorMemories: this.state.vectorMemories.map((v) => ({ ...v, content: encryptString(v.content) })),
        monitors: this.state.monitors,
        agentPlanRuns: this.state.agentPlanRuns,
        securityStateEnc: encryptJson(this.state.securityState),
        pushConfigEnc: encryptJson(this.state.pushConfig),
        runtimeKeys: this.state.runtimeKeys,
        counters: this.state.counters,
      };
      const tmp = `${this.localFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(encryptedSnapshot, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.localFilePath);
    } catch (err) {
      logger.error("db", "Failed to flush local DB snapshot", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private enqueuePg(label: string, fn: (pool: Pool) => Promise<void>): void {
    if (this.mode !== "postgres" || !this.pool) {
      this.scheduleLocalFlush();
      return;
    }
    const pool = this.pool;
    this.pgWriteChain = this.pgWriteChain
      .then(() => fn(pool))
      .catch((err) => {
        logger.error("db", `Postgres persistence error (${label})`, {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  // ------------------ Granular Persistence Operations ------------------
  saveTodo(item: TodoItem): void {
    this.enqueuePg("saveTodo", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_todos
          (id, task, status, due_time, recurrence, reminded, pre_reminded, pre_reminded_30, pre_reminded_5, remind_before_mins, snoozed_until, priority, created_at, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
          task = EXCLUDED.task,
          status = EXCLUDED.status,
          due_time = EXCLUDED.due_time,
          recurrence = EXCLUDED.recurrence,
          reminded = EXCLUDED.reminded,
          pre_reminded = EXCLUDED.pre_reminded,
          pre_reminded_30 = EXCLUDED.pre_reminded_30,
          pre_reminded_5 = EXCLUDED.pre_reminded_5,
          remind_before_mins = EXCLUDED.remind_before_mins,
          snoozed_until = EXCLUDED.snoozed_until,
          priority = EXCLUDED.priority,
          completed_at = EXCLUDED.completed_at`,
        [
          item.id,
          item.task,
          item.status,
          item.due_time,
          item.recurrence,
          item.reminded,
          item.pre_reminded,
          item.pre_reminded_30,
          item.pre_reminded_5,
          item.remind_before_mins,
          item.snoozed_until || null,
          item.priority || "normal",
          item.created_at,
          item.completed_at,
        ]
      );
    });
  }

  removeTodo(id: number): void {
    this.enqueuePg("removeTodo", async (pool) => {
      await pool.query("DELETE FROM jarvis_todos WHERE id = $1", [id]);
    });
  }

  saveCompletion(comp: TaskCompletion): void {
    this.enqueuePg("saveCompletion", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_task_completions (id, todo_id, task, recurrence, completed_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO NOTHING`,
        [comp.id, comp.todo_id, comp.task, comp.recurrence, comp.completed_at]
      );
    });
  }

  saveMemoryFact(fact: MemoryFact): void {
    this.enqueuePg("saveMemoryFact", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_memories (key, value, category, updated_at)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           category = EXCLUDED.category,
           updated_at = EXCLUDED.updated_at`,
        [fact.key, encryptString(fact.value), fact.category, fact.updated_at]
      );
    });
  }

  removeMemoryFact(key: string): void {
    this.enqueuePg("removeMemoryFact", async (pool) => {
      await pool.query("DELETE FROM jarvis_memories WHERE key = $1", [key]);
    });
  }

  clearMemoryFacts(): void {
    this.enqueuePg("clearMemoryFacts", async (pool) => {
      await pool.query("DELETE FROM jarvis_memories");
    });
  }

  saveContact(contact: ContactRecord): void {
    this.enqueuePg("saveContact", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_contacts
          (key, name, display_name, phone, email, instagram, facebook, tiktok, twitter, linkedin, notes, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (key) DO UPDATE SET
          name = EXCLUDED.name,
          display_name = EXCLUDED.display_name,
          phone = EXCLUDED.phone,
          email = EXCLUDED.email,
          instagram = EXCLUDED.instagram,
          facebook = EXCLUDED.facebook,
          tiktok = EXCLUDED.tiktok,
          twitter = EXCLUDED.twitter,
          linkedin = EXCLUDED.linkedin,
          notes = EXCLUDED.notes,
          updated_at = EXCLUDED.updated_at`,
        [
          contact.key,
          contact.name,
          contact.display_name,
          encryptString(contact.phone),
          encryptString(contact.email),
          contact.instagram,
          contact.facebook,
          contact.tiktok,
          contact.twitter,
          contact.linkedin,
          encryptString(contact.notes),
          contact.updated_at,
        ]
      );
    });
  }

  removeContact(key: string): void {
    this.enqueuePg("removeContact", async (pool) => {
      await pool.query("DELETE FROM jarvis_contacts WHERE key = $1", [key]);
    });
  }

  saveSkill(skill: SkillRecord): void {
    this.enqueuePg("saveSkill", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_skills (name, trigger_phrase, instructions, category, usage_count, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (name) DO UPDATE SET
          trigger_phrase = EXCLUDED.trigger_phrase,
          instructions = EXCLUDED.instructions,
          category = EXCLUDED.category,
          usage_count = EXCLUDED.usage_count,
          updated_at = EXCLUDED.updated_at`,
        [skill.name, skill.trigger_phrase, skill.instructions, skill.category, skill.usage_count, skill.updated_at]
      );
    });
  }

  removeSkill(name: string): void {
    this.enqueuePg("removeSkill", async (pool) => {
      await pool.query("DELETE FROM jarvis_skills WHERE name = $1", [name]);
    });
  }

  saveEpisode(ep: EpisodeRecord): void {
    this.enqueuePg("saveEpisode", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_episodes (id, summary, importance, created_at)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO NOTHING`,
        [ep.id, encryptString(ep.summary), ep.importance, ep.created_at]
      );
    });
  }

  saveIssue(issue: SystemIssue): void {
    this.enqueuePg("saveIssue", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_system_issues (id, issue_type, component, details, latency_ms, resolved, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET resolved = EXCLUDED.resolved`,
        [issue.id, issue.issue_type, issue.component, issue.details, issue.latency_ms, issue.resolved, issue.created_at]
      );
    });
  }

  clearAllIssues(): void {
    this.enqueuePg("clearAllIssues", async (pool) => {
      await pool.query("DELETE FROM jarvis_system_issues");
    });
  }

  savePendingAction(action: PendingAction): void {
    this.enqueuePg("savePendingAction", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_pending_actions (id, action_type, payload, summary, status, created_at)
         VALUES ($1,$2,$3::jsonb,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`,
        [
          action.id,
          action.action_type,
          JSON.stringify({ __enc: encryptJson(action.payload || {}) }),
          encryptString(action.summary),
          action.status,
          action.created_at,
        ]
      );
    });
  }

  saveChatMessage(msg: ChatMessage): void {
    this.enqueuePg("saveChatMessage", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_chat_messages (id, role, content, action_url, created_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO NOTHING`,
        [msg.id, msg.role, encryptString(msg.content), msg.action_url, msg.created_at]
      );
    });
  }

  clearAllChatMessages(): void {
    this.enqueuePg("clearAllChatMessages", async (pool) => {
      await pool.query("DELETE FROM jarvis_chat_messages");
    });
  }

  saveVirtualLifeState(life: PersistedVirtualLifeState): void {
    this.state.virtualLife = life;
    this.enqueuePg("saveVirtualLifeState", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_virtual_life (id, state, updated_at)
         VALUES (1, $1::jsonb, $2)
         ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(life), life.updatedAt]
      );
    });
  }

  saveSecurityState(sec: PersistedSecurityState): void {
    this.state.securityState = sec;
    this.enqueuePg("saveSecurityState", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_security_state (id, payload, updated_at)
         VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
        [encryptJson(sec), new Date().toISOString()]
      );
    });
  }

  savePushConfig(cfg: PersistedPushConfig): void {
    this.state.pushConfig = cfg;
    this.enqueuePg("savePushConfig", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_push_state (id, payload, updated_at)
         VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
        [encryptJson(cfg), new Date().toISOString()]
      );
    });
  }

  wipeAllUserTables(preserveSecurityAuth = true): void {
    const keptSec = preserveSecurityAuth ? this.state.securityState : createDefaultSecurityState();
    const s = emptyState();
    s.securityState = keptSec;
    if (preserveSecurityAuth && this.state.pushConfig) {
      s.pushConfig = {
        ...createDefaultPushConfig(),
        vapidPublicKey: this.state.pushConfig.vapidPublicKey,
        vapidPrivateKeyEnc: this.state.pushConfig.vapidPrivateKeyEnc,
        vapidSubject: this.state.pushConfig.vapidSubject,
      };
    }
    this.state = s;
    if (this.mode !== "postgres") {
      this.flushLocalSync();
      return;
    }
    this.enqueuePg("wipeAllUserTables", async (pool) => {
      await pool.query(`
        TRUNCATE TABLE
          jarvis_todos,
          jarvis_task_completions,
          jarvis_memories,
          jarvis_contacts,
          jarvis_skills,
          jarvis_episodes,
          jarvis_system_issues,
          jarvis_pending_actions,
          jarvis_chat_messages,
          jarvis_vector_memories,
          jarvis_monitors,
          jarvis_agent_runs,
          jarvis_virtual_life
      `);
      if (!preserveSecurityAuth) {
        await pool.query("TRUNCATE TABLE jarvis_security_state, jarvis_push_state");
      } else {
        await pool.query(
          `INSERT INTO jarvis_push_state (id, payload, updated_at)
           VALUES (1, $1, $2)
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
          [encryptJson(s.pushConfig), new Date().toISOString()]
        );
      }
    });
  }

  saveVectorMemory(rec: VectorMemoryRecord): void {
    this.state.vectorMemories.push(rec);
    if (this.state.vectorMemories.length > 1000) {
      this.state.vectorMemories = this.state.vectorMemories.slice(-1000);
    }

    this.enqueuePg("saveVectorMemory", async (pool) => {
      const vecArg = this.pgVectorEnabled ? `[${rec.embedding.join(",")}]` : rec.embedding;
      await pool.query(
        `INSERT INTO jarvis_vector_memories
          (id, content, source_type, role, metadata, embedding, embedding_provider, created_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
         ON CONFLICT (id) DO NOTHING`,
        [
          rec.id,
          encryptString(rec.content),
          rec.source_type,
          rec.role,
          JSON.stringify(rec.metadata || {}),
          vecArg,
          rec.embedding_provider,
          rec.created_at,
        ]
      );
    });
  }

  async searchVectorMemories(
    queryEmbedding: number[],
    topK: number = 5,
    minScore: number = 0.22
  ): Promise<Array<{ id: number; content: string; source_type: string; role: string; score: number; created_at: string }>> {
    if (this.mode === "postgres" && this.pool && this.pgVectorEnabled) {
      try {
        const vecLiteral = `[${queryEmbedding.join(",")}]`;
        const res = await this.pool.query(
          `SELECT id, content, source_type, role, created_at,
                  1 - (embedding <=> $1::vector) AS score
           FROM jarvis_vector_memories
           ORDER BY embedding <=> $1::vector ASC
           LIMIT $2`,
          [vecLiteral, topK]
        );
        return res.rows
          .map((r) => ({
            id: Number(r.id),
            content: decryptString(String(r.content || "")),
            source_type: String(r.source_type),
            role: String(r.role),
            score: Number(r.score || 0),
            created_at: String(r.created_at),
          }))
          .filter((r) => r.score >= minScore);
      } catch (err) {
        logger.warn("db", "pgvector SQL search failed, falling back to in-memory cosine", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const scored = this.state.vectorMemories
      .map((rec) => ({
        id: rec.id,
        content: rec.content,
        source_type: rec.source_type,
        role: rec.role,
        score: cosineSimilarity(queryEmbedding, rec.embedding),
        created_at: rec.created_at,
      }))
      .filter((r) => r.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    return scored;
  }

  saveMonitor(mon: MonitorRuleRecord): void {
    this.enqueuePg("saveMonitor", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_monitors
          (id, label, kind, target, condition, interval_mins, last_checked_at, last_value, last_digest, enabled, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET
          label = EXCLUDED.label,
          kind = EXCLUDED.kind,
          target = EXCLUDED.target,
          condition = EXCLUDED.condition,
          interval_mins = EXCLUDED.interval_mins,
          last_checked_at = EXCLUDED.last_checked_at,
          last_value = EXCLUDED.last_value,
          last_digest = EXCLUDED.last_digest,
          enabled = EXCLUDED.enabled`,
        [
          mon.id,
          mon.label,
          mon.kind,
          mon.target,
          mon.condition,
          mon.interval_mins,
          mon.last_checked_at,
          mon.last_value,
          mon.last_digest,
          mon.enabled,
          mon.created_at,
        ]
      );
    });
  }

  removeMonitor(id: number): void {
    this.enqueuePg("removeMonitor", async (pool) => {
      await pool.query("DELETE FROM jarvis_monitors WHERE id = $1", [id]);
    });
  }

  saveAgentPlanRun(run: AgentPlanRunRecord): void {
    this.enqueuePg("saveAgentPlanRun", async (pool) => {
      await pool.query(
        `INSERT INTO jarvis_agent_runs (id, goal, status, steps, report, created_at, updated_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          steps = EXCLUDED.steps,
          report = EXCLUDED.report,
          updated_at = EXCLUDED.updated_at`,
        [run.id, run.goal, run.status, JSON.stringify(run.steps || []), run.report, run.created_at, run.updated_at]
      );
    });
  }

  async close(): Promise<void> {
    this.flushLocalSync();
    await this.pgWriteChain.catch(() => undefined);
    if (this.pool) {
      await this.pool.end().catch(() => undefined);
      this.pool = null;
    }
  }
}

export const db = new JarvisDatabase();
