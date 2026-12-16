import fs from "node:fs";
import path from "node:path";
import { db, MonitorRuleRecord, AgentPlanRunRecord, AgentPlanStepRecord } from "./db/database.js";
import { vectorMemory } from "./rag/vectorMemory.js";
import {
  assertNotSensitiveMemory,
  attachSecurityPersistence,
  decryptBuffer,
  encryptBuffer,
  maskSensitivePii,
  recordSecurityAudit,
} from "./core/security.js";
import { attachPushPersistence } from "./core/pushService.js";
import {
  APP_TIMEZONE,
  type ZonedTimeParts,
  formatIsoWithOffset,
  getActiveTimezone,
  getZonedParts,
  localNow,
  parseWallTimeInZone,
  toLocalIsoMinutes,
  toLocalIsoSeconds,
  toUtcIsoSeconds,
} from "./core/time.js";

export type { ZonedTimeParts, MonitorRuleRecord, AgentPlanRunRecord, AgentPlanStepRecord };
export {
  APP_TIMEZONE,
  getActiveTimezone,
  getZonedParts,
  localNow,
  parseWallTimeInZone,
  toLocalIsoMinutes,
  toLocalIsoSeconds,
  toUtcIsoSeconds,
};

export function parseStoredTimestamp(raw?: string | null, fallbackTz: string = getActiveTimezone()): Date | null {
  if (!raw || !String(raw).trim()) return null;
  return parseWallTimeInZone(String(raw).trim(), fallbackTz);
}

export type TodoRecurrence = "once" | "daily" | "weekdays" | "weekly" | "monthly";

export interface TodoItem {
  id: number;
  task: string;
  status: "pending" | "completed";
  due_time: string | null;
  recurrence: TodoRecurrence;
  reminded: number;
  pre_reminded: number;
  pre_reminded_30: number;
  pre_reminded_5: number;
  remind_before_mins: number;
  snoozed_until?: string | null;
  priority?: "normal" | "high";
  created_at: string;
  completed_at: string | null;
  mins_left?: number;
  late_mins?: number;
  number?: number;
  due_readable?: string;
  snoozed_readable?: string | null;
}

export interface TaskCompletion {
  id: number;
  todo_id: number | null;
  task: string;
  recurrence: string;
  completed_at: string;
  completed_readable?: string;
}

export interface MemoryFact {
  key: string;
  value: string;
  category: string;
  updated_at: string;
}

export interface ContactRecord {
  key: string;
  name: string;
  display_name: string;
  phone: string;
  email: string;
  instagram: string;
  facebook: string;
  tiktok: string;
  twitter: string;
  linkedin: string;
  notes: string;
  updated_at: string;
}

export interface SkillRecord {
  name: string;
  trigger_phrase: string;
  instructions: string;
  category: string;
  usage_count: number;
  updated_at: string;
}

export interface WorkspaceFileRecord {
  id: string;
  filename: string;
  format: string;
  mime_type: string;
  size_bytes: number;
  local_path: string | null;
  saved_to_documents: boolean;
  summary: string;
  created_at: string;
  buffer: Buffer;
}

export interface EpisodeRecord {
  id: number;
  summary: string;
  importance: number;
  created_at: string;
}

export interface SystemIssue {
  id: number;
  issue_type: string;
  component: string;
  details: string;
  latency_ms: number | null;
  resolved: number;
  created_at: string;
}

export interface PendingAction {
  id: number;
  action_type: string;
  payload: Record<string, any>;
  summary: string;
  status: string;
  created_at: string;
}

export interface ChatMessage {
  id: number;
  role: string;
  content: string;
  action_url: string | null;
  created_at: string;
}

export class MemoryManager {
  private todos: TodoItem[] = [];
  private taskCompletions: TaskCompletion[] = [];
  private memoriesMap = new Map<string, MemoryFact>();
  private contactsMap = new Map<string, ContactRecord>();
  private skillsMap = new Map<string, SkillRecord>();
  private episodes: EpisodeRecord[] = [];
  private systemIssues: SystemIssue[] = [];
  private pendingActions: PendingAction[] = [];
  private chatMessages: ChatMessage[] = [];
  private workspaceFiles: WorkspaceFileRecord[] = [];
  private monitors: MonitorRuleRecord[] = [];
  private agentPlanRuns: AgentPlanRunRecord[] = [];

  private nextTodoId = 1;
  private nextCompletionId = 1;
  private nextEpisodeId = 1;
  private nextIssueId = 1;
  private nextPendingId = 1;
  private nextChatId = 1;
  private nextFileId = 1;
  private nextMonitorId = 1;
  private nextPlanId = 1;

  private promptCache: string | null = null;
  private promptCacheTs = 0;

  public get isPostgres(): boolean {
    return db.getMode() === "postgres";
  }

  public get storageMode(): "postgres" | "local-file" {
    return db.getMode();
  }

  constructor() {
    this.seedStarterSkills(false);
  }

  private seedStarterSkills(persist: boolean): void {
    if (!this.skillsMap.has("executive_briefing")) {
      const s1: SkillRecord = {
        name: "executive_briefing",
        trigger_phrase: "executive summary",
        instructions:
          "Deliver current local time, live weather, pending tasks count, and system key readiness in 2 crisp sentences.",
        category: "productivity",
        usage_count: 0,
        updated_at: toUtcIsoSeconds(),
      };
      this.skillsMap.set(s1.name, s1);
      if (persist) db.saveSkill(s1);
    }
    if (!this.skillsMap.has("excel_report_builder")) {
      const s2: SkillRecord = {
        name: "excel_report_builder",
        trigger_phrase: "export tasks to excel",
        instructions:
          "Gather pending and completed tasks and call create_excel_file so a formatted .xlsx report saves cleanly.",
        category: "automation",
        usage_count: 0,
        updated_at: toUtcIsoSeconds(),
      };
      this.skillsMap.set(s2.name, s2);
      if (persist) db.saveSkill(s2);
    }
  }

  hydrateFromDatabase(): void {
    const s = db.getState();
    attachSecurityPersistence(s.securityState, (nextSec) => {
      db.saveSecurityState(nextSec);
    });
    attachPushPersistence(s.pushConfig, (nextPush) => {
      db.savePushConfig(nextPush);
    });

    // Share underlying arrays so local JSON flush always captures latest state
    this.todos = s.todos;
    this.taskCompletions = s.taskCompletions;
    this.episodes = s.episodes;
    this.systemIssues = s.systemIssues;
    this.pendingActions = s.pendingActions;
    this.chatMessages = s.chatMessages;
    this.monitors = s.monitors;
    this.agentPlanRuns = s.agentPlanRuns;

    this.memoriesMap = new Map(s.memories.map((m) => [m.key, m]));
    this.contactsMap = new Map(s.contacts.map((c) => [c.key, c]));
    this.skillsMap = new Map(s.skills.map((sk) => [sk.name, sk]));

    this.nextTodoId = s.counters.nextTodoId;
    this.nextCompletionId = s.counters.nextCompletionId;
    this.nextEpisodeId = s.counters.nextEpisodeId;
    this.nextIssueId = s.counters.nextIssueId;
    this.nextPendingId = s.counters.nextPendingId;
    this.nextChatId = s.counters.nextChatId;
    this.nextMonitorId = s.counters.nextMonitorId || 1;
    this.nextPlanId = s.counters.nextPlanId || 1;

    this.seedStarterSkills(true);
    this.syncMapArraysToDbState();
    this.pruneByRetentionDays(s.securityState.retentionDays || 90);
    this.invalidatePromptCache();
  }

  private syncMapArraysToDbState(): void {
    const s = db.getState();
    s.memories = Array.from(this.memoriesMap.values());
    s.contacts = Array.from(this.contactsMap.values());
    s.skills = Array.from(this.skillsMap.values());
    s.monitors = this.monitors;
    s.agentPlanRuns = this.agentPlanRuns;
    s.counters.nextTodoId = this.nextTodoId;
    s.counters.nextCompletionId = this.nextCompletionId;
    s.counters.nextEpisodeId = this.nextEpisodeId;
    s.counters.nextIssueId = this.nextIssueId;
    s.counters.nextPendingId = this.nextPendingId;
    s.counters.nextChatId = this.nextChatId;
    s.counters.nextMonitorId = this.nextMonitorId;
    s.counters.nextPlanId = this.nextPlanId;
  }

  invalidatePromptCache(): void {
    this.promptCache = null;
    this.promptCacheTs = 0;
  }

  // ------------------ To-Do & Scheduled Task Management ------------------
  private normalizeRecurrence(raw?: string | null): TodoRecurrence {
    const v = String(raw || "once").trim().toLowerCase();
    if (v === "daily" || v === "weekdays" || v === "weekly" || v === "monthly") return v;
    return "once";
  }

  private advanceRecurringDate(dueDt: Date, recurrence: TodoRecurrence, tz: string, nowDt: Date): Date {
    let cursor = new Date(dueDt.getTime());
    let guard = 0;
    const stepOnce = (d: Date): Date => {
      if (recurrence === "daily") return new Date(d.getTime() + 24 * 3600_000);
      if (recurrence === "weekly") return new Date(d.getTime() + 7 * 24 * 3600_000);
      if (recurrence === "weekdays") {
        let next = new Date(d.getTime() + 24 * 3600_000);
        for (let i = 0; i < 4; i++) {
          const wd = getZonedParts(tz, next).weekday.toLowerCase();
          if (wd !== "saturday" && wd !== "sunday") break;
          next = new Date(next.getTime() + 24 * 3600_000);
        }
        return next;
      }
      if (recurrence === "monthly") {
        const z = getZonedParts(tz, d);
        const targetYear = z.month === 12 ? z.year + 1 : z.year;
        const targetMonth = z.month === 12 ? 1 : z.month + 1;
        const maxDays = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
        const clampedDay = Math.min(z.day, maxDays);
        const pad = (n: number) => String(n).padStart(2, "0");
        const parsed = parseWallTimeInZone(
          `${targetYear}-${pad(targetMonth)}-${pad(clampedDay)}T${pad(z.hour)}:${pad(z.minute)}:${pad(z.second)}`,
          tz
        );
        return parsed || new Date(d.getTime() + 30 * 24 * 3600_000);
      }
      return new Date(d.getTime() + 24 * 3600_000);
    };

    do {
      cursor = stepOnce(cursor);
      guard++;
    } while (cursor <= nowDt && guard < 400);
    return cursor;
  }

  addTodo(
    task: string,
    dueTime: string | null = null,
    recurrence: string = "once",
    remindBeforeMins: number = 30,
    priority: "normal" | "high" = "normal"
  ): TodoItem {
    const cleanRec = this.normalizeRecurrence(recurrence);
    const mins = Number.isFinite(Number(remindBeforeMins))
      ? Math.max(0, Math.min(1440, Math.floor(Number(remindBeforeMins))))
      : 30;
    const item: TodoItem = {
      id: this.nextTodoId++,
      task: task.trim(),
      status: "pending",
      due_time: dueTime,
      recurrence: cleanRec,
      reminded: 0,
      pre_reminded: 0,
      pre_reminded_30: 0,
      pre_reminded_5: 0,
      remind_before_mins: mins,
      snoozed_until: null,
      priority: priority === "high" ? "high" : "normal",
      created_at: toUtcIsoSeconds(),
      completed_at: null,
    };
    this.todos.push(item);
    this.syncMapArraysToDbState();
    db.saveTodo(item);
    return { ...item };
  }

  getTodos(status: string | null = "pending"): TodoItem[] {
    const list = status ? this.todos.filter((t) => t.status === status) : this.todos;
    return list.map((t) => ({ ...t }));
  }

  getTodoById(todoId: number): TodoItem | null {
    const found = this.todos.find((t) => t.id === Number(todoId));
    return found ? { ...found } : null;
  }

  getCompletedHistory(limit: number = 30): TaskCompletion[] {
    return [...this.taskCompletions].reverse().slice(0, limit).map((c) => ({ ...c }));
  }

  getUpcomingAndDueReminders(nowInput?: Date): {
    pre_custom: TodoItem[];
    pre_30: TodoItem[];
    pre_5: TodoItem[];
    pre_due: TodoItem[];
    due_now: TodoItem[];
    missed: TodoItem[];
    snoozed_due: TodoItem[];
  } {
    const now = nowInput || new Date();
    const tz = getActiveTimezone();
    const pre_custom: TodoItem[] = [];
    const pre_5: TodoItem[] = [];
    const due_now: TodoItem[] = [];
    const missed: TodoItem[] = [];
    const snoozed_due: TodoItem[] = [];

    for (const row of this.todos) {
      if (row.status !== "pending") continue;

      if (row.snoozed_until) {
        const snzDt = parseStoredTimestamp(row.snoozed_until, tz);
        if (snzDt) {
          if (snzDt <= now) {
            snoozed_due.push({ ...row });
          }
          continue; // Suppress regular buckets while actively snoozed
        }
      }

      if (!row.due_time) continue;
      const dueDt = parseStoredTimestamp(row.due_time, tz);
      if (!dueDt) continue;

      const leadMins = Number.isFinite(Number(row.remind_before_mins)) ? Math.max(0, Number(row.remind_before_mins)) : 30;
      const tLead = leadMins > 0 ? new Date(dueDt.getTime() - leadMins * 60_000) : null;
      const t5 = leadMins > 5 ? new Date(dueDt.getTime() - 5 * 60_000) : null;
      const item = { ...row };

      if ((item.reminded || 0) === 0 && dueDt <= now) {
        const lateMins = Math.max(0, Math.round((now.getTime() - dueDt.getTime()) / 60_000));
        item.late_mins = lateMins;
        if (lateMins > 15) {
          missed.push(item);
        } else {
          due_now.push(item);
        }
      } else if (t5 && (item.pre_reminded_5 || 0) === 0 && t5 <= now && now < dueDt) {
        item.mins_left = Math.max(1, Math.round((dueDt.getTime() - now.getTime()) / 60_000));
        pre_5.push(item);
      } else if (
        tLead &&
        (item.pre_reminded_30 || 0) === 0 &&
        tLead <= now &&
        now < (t5 || dueDt)
      ) {
        item.mins_left = Math.max(1, Math.round((dueDt.getTime() - now.getTime()) / 60_000));
        pre_custom.push(item);
      }
    }

    return {
      pre_custom,
      pre_30: pre_custom,
      pre_5,
      pre_due: [...pre_custom, ...pre_5],
      due_now,
      missed,
      snoozed_due,
    };
  }

  markTodoPreReminded30(todoId: number): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (item) {
      item.pre_reminded_30 = 1;
      item.pre_reminded = 1;
      db.saveTodo(item);
    }
  }

  markTodoPreReminded5(todoId: number): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (item) {
      item.pre_reminded_5 = 1;
      item.pre_reminded_30 = 1;
      db.saveTodo(item);
    }
  }

  markTodoSnoozedFired(todoId: number): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (!item) return;
    item.snoozed_until = null;
    item.reminded = 1;
    db.saveTodo(item);
  }

  snoozeTodo(todoId: number, minutes: number = 15): TodoItem | null {
    const item = this.todos.find((t) => t.id === Number(todoId) && t.status === "pending");
    if (!item) return null;
    const tz = getActiveTimezone();
    const clamped = Math.max(1, Math.min(1440, Math.round(Number(minutes) || 15)));
    const targetDt = new Date(Date.now() + clamped * 60_000);
    item.snoozed_until = formatIsoWithOffset(targetDt, tz);
    item.reminded = 0;
    db.saveTodo(item);
    return { ...item };
  }

  updateTodo(
    todoId: number,
    patch: {
      task?: string;
      due_time?: string | null;
      recurrence?: string;
      remind_before_mins?: number;
      priority?: "normal" | "high";
    }
  ): TodoItem | null {
    const item = this.todos.find((t) => t.id === Number(todoId));
    if (!item) return null;
    if (typeof patch.task === "string" && patch.task.trim()) {
      item.task = patch.task.trim();
    }
    if (patch.due_time !== undefined) {
      item.due_time = patch.due_time;
      item.reminded = 0;
      item.pre_reminded = 0;
      item.pre_reminded_30 = 0;
      item.pre_reminded_5 = 0;
      item.snoozed_until = null;
    }
    if (patch.recurrence !== undefined) {
      item.recurrence = this.normalizeRecurrence(patch.recurrence);
    }
    if (patch.remind_before_mins !== undefined && Number.isFinite(Number(patch.remind_before_mins))) {
      item.remind_before_mins = Math.max(0, Math.min(1440, Math.floor(Number(patch.remind_before_mins))));
    }
    if (patch.priority === "high" || patch.priority === "normal") {
      item.priority = patch.priority;
    }
    db.saveTodo(item);
    return { ...item };
  }

  markTodoReminded(todoId: number, recurrence: string = "once", currentDue: string | null = null): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (!item) return;
    const cleanRec = this.normalizeRecurrence(recurrence || item.recurrence);
    if (cleanRec !== "once" && currentDue) {
      const tz = getActiveTimezone();
      const dueDt = parseStoredTimestamp(currentDue, tz);
      if (dueDt) {
        const nextDt = this.advanceRecurringDate(dueDt, cleanRec, tz, new Date());
        item.due_time = formatIsoWithOffset(nextDt, tz);
        item.reminded = 0;
        item.pre_reminded = 0;
        item.pre_reminded_30 = 0;
        item.pre_reminded_5 = 0;
        item.snoozed_until = null;
        db.saveTodo(item);
        return;
      }
    }
    item.reminded = 1;
    item.pre_reminded_30 = 1;
    item.pre_reminded_5 = 1;
    item.snoozed_until = null;
    db.saveTodo(item);
  }

  completeTodo(todoId?: number | null, taskName?: string | null): TodoItem | null {
    let item: TodoItem | undefined;
    if (todoId !== undefined && todoId !== null) {
      item = this.todos.find((t) => t.id === Number(todoId) && t.status === "pending");
    } else if (taskName && taskName.trim()) {
      const needle = taskName.trim().toLowerCase();
      item = this.todos.find((t) => t.status === "pending" && t.task.toLowerCase().includes(needle));
    }
    if (!item) return null;

    const tz = getActiveTimezone();
    const nowDt = new Date();
    const nowIso = toUtcIsoSeconds(nowDt);

    const comp: TaskCompletion = {
      id: this.nextCompletionId++,
      todo_id: item.id,
      task: item.task,
      recurrence: item.recurrence || "once",
      completed_at: nowIso,
    };
    this.taskCompletions.push(comp);
    this.syncMapArraysToDbState();
    db.saveCompletion(comp);

    const cleanRec = this.normalizeRecurrence(item.recurrence);
    if (cleanRec !== "once") {
      let nextDue: string | null = null;
      if (item.due_time) {
        const dueDt = parseStoredTimestamp(item.due_time, tz);
        if (dueDt) {
          const nextDt = this.advanceRecurringDate(dueDt, cleanRec, tz, nowDt);
          nextDue = formatIsoWithOffset(nextDt, tz);
        }
      }
      item.due_time = nextDue;
      item.reminded = 0;
      item.pre_reminded = 0;
      item.pre_reminded_30 = 0;
      item.pre_reminded_5 = 0;
      item.snoozed_until = null;
      item.completed_at = nowIso;
    } else {
      item.status = "completed";
      item.snoozed_until = null;
      item.completed_at = nowIso;
    }

    db.saveTodo(item);
    return { ...item };
  }

  deleteTodo(todoId: number): boolean {
    const id = Number(todoId);
    const idx = this.todos.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.todos.splice(idx, 1);
    db.removeTodo(id);
    return true;
  }

  getTaskReport(period: string = "daily"): Record<string, any> {
    const tz = getActiveTimezone();
    const now = new Date();
    const zNow = getZonedParts(tz, now);
    const startOfTodayStr = `${zNow.year}-${String(zNow.month).padStart(2, "0")}-${String(zNow.day).padStart(2, "0")}T00:00:00`;
    const cutoff =
      period === "daily"
        ? (parseWallTimeInZone(startOfTodayStr, tz) || new Date(now.getTime() - 24 * 3600_000))
        : new Date(now.getTime() - 7 * 24 * 3600_000);

    const pending = this.getTodos("pending");
    const completedPeriod = this.getCompletedHistory(200).filter((c) => {
      const dt = parseStoredTimestamp(c.completed_at, tz);
      return Boolean(dt && dt >= cutoff);
    });

    const total = pending.length + completedPeriod.length;
    const rate = total ? Math.round((completedPeriod.length / total) * 100) : 0;

    return {
      period,
      timezone: tz,
      pending_count: pending.length,
      completed_count: completedPeriod.length,
      completion_rate: rate,
      completed_tasks: completedPeriod,
      pending_tasks: pending,
    };
  }

  // ------------------ Contacts Management ------------------
  saveContact(params: {
    name: string;
    phone?: string;
    email?: string;
    instagram?: string;
    facebook?: string;
    tiktok?: string;
    twitter?: string;
    linkedin?: string;
    notes?: string;
    overwriteEmpty?: boolean;
  }): ContactRecord {
    const key = params.name.trim().toLowerCase();
    const existing = this.contactsMap.get(key);
    const overwrite = Boolean(params.overwriteEmpty);

    const pick = (val: string | undefined, col: keyof ContactRecord): string => {
      const cleaned = (val || "").trim();
      if (overwrite) return cleaned;
      return cleaned || (existing ? String(existing[col] || "") : "");
    };

    const record: ContactRecord = {
      key,
      name: params.name.trim(),
      display_name: params.name.trim(),
      phone: pick(params.phone, "phone"),
      email: pick(params.email, "email"),
      instagram: pick(params.instagram, "instagram").replace(/^@+/, ""),
      facebook: pick(params.facebook, "facebook"),
      tiktok: pick(params.tiktok, "tiktok").replace(/^@+/, ""),
      twitter: pick(params.twitter, "twitter").replace(/^@+/, ""),
      linkedin: pick(params.linkedin, "linkedin"),
      notes: pick(params.notes, "notes"),
      updated_at: toUtcIsoSeconds(),
    };

    this.contactsMap.set(key, record);
    this.syncMapArraysToDbState();
    db.saveContact(record);
    this.invalidatePromptCache();
    return { ...record };
  }

  updateContactByKey(contactKey: string, fields: Record<string, string>): ContactRecord | null {
    const oldKey = contactKey.trim().toLowerCase();
    const existing = this.contactsMap.get(oldKey);
    if (!existing) return null;

    const newName = (fields.name || fields.display_name || "").trim();
    if (newName && newName.toLowerCase() !== oldKey) {
      this.contactsMap.delete(oldKey);
      db.removeContact(oldKey);
    }

    return this.saveContact({
      name: newName || existing.display_name,
      phone: fields.phone || "",
      email: fields.email || "",
      instagram: fields.instagram || "",
      facebook: fields.facebook || "",
      tiktok: fields.tiktok || "",
      twitter: fields.twitter || "",
      linkedin: fields.linkedin || "",
      notes: fields.notes || "",
      overwriteEmpty: true,
    });
  }

  deleteContact(contactKey: string): boolean {
    const key = contactKey.trim().toLowerCase();
    const ok = this.contactsMap.delete(key);
    if (ok) {
      this.syncMapArraysToDbState();
      db.removeContact(key);
      this.invalidatePromptCache();
    }
    return ok;
  }

  getContact(name: string): ContactRecord | null {
    const rawKey = name.trim().toLowerCase();
    if (!rawKey) return null;
    const exact = this.contactsMap.get(rawKey);
    if (exact) return { ...exact };

    const honorifics = /\b(bhai|bro|sir|sahab|sb|janab|ji|ustad|uncle|auntie|api|baji|mr|mrs|ms)\b/gi;
    const stripped = rawKey.replace(honorifics, " ").replace(/\s+/g, " ").trim();
    const candidates = [rawKey, ...(stripped && stripped !== rawKey ? [stripped] : [])];

    for (const key of candidates) {
      const direct = this.contactsMap.get(key);
      if (direct) return { ...direct };

      const all = Array.from(this.contactsMap.values()).filter(
        (c) => c.display_name.toLowerCase().includes(key) || key.includes(c.display_name.toLowerCase())
      );
      if (all.length) {
        all.sort((a, b) => {
          const aStarts = a.display_name.toLowerCase().startsWith(key) ? 0 : 1;
          const bStarts = b.display_name.toLowerCase().startsWith(key) ? 0 : 1;
          if (aStarts !== bStarts) return aStarts - bStarts;
          return a.display_name.length - b.display_name.length;
        });
        return { ...all[0] };
      }
    }
    return null;
  }

  listContacts(): ContactRecord[] {
    return Array.from(this.contactsMap.values())
      .sort((a, b) => a.display_name.localeCompare(b.display_name))
      .map((c) => ({ ...c }));
  }

  clearIssues(): number {
    const count = this.systemIssues.length;
    this.systemIssues.length = 0;
    db.clearAllIssues();
    return count;
  }

  // ------------------ Skills, Episodes & Self-Diagnostics ------------------
  learnSkill(
    name: string,
    triggerPhrase: string,
    instructions: string,
    category: string = "general"
  ): SkillRecord {
    const key = name.trim().toLowerCase().replace(/\s+/g, "_");
    const prev = this.skillsMap.get(key);
    const skill: SkillRecord = {
      name: key,
      trigger_phrase: triggerPhrase.trim(),
      instructions: instructions.trim(),
      category: (category || prev?.category || "general").trim().toLowerCase(),
      usage_count: prev ? prev.usage_count : 0,
      updated_at: toUtcIsoSeconds(),
    };
    this.skillsMap.set(key, skill);
    this.syncMapArraysToDbState();
    db.saveSkill(skill);
    vectorMemory.enqueueIndex({
      content: `Skill ${skill.name} (trigger: ${skill.trigger_phrase}): ${skill.instructions}`,
      sourceType: "skill",
      role: "system",
    });
    this.invalidatePromptCache();
    return { ...skill };
  }

  getSkills(): SkillRecord[] {
    return Array.from(this.skillsMap.values())
      .sort((a, b) => b.usage_count - a.usage_count || a.name.localeCompare(b.name))
      .map((s) => ({ ...s }));
  }

  deleteSkill(name: string): boolean {
    const key = decodeURIComponent(name || "").trim().toLowerCase();
    const deleted = this.skillsMap.delete(key);
    if (deleted) {
      this.syncMapArraysToDbState();
      db.removeSkill(key);
      this.invalidatePromptCache();
    }
    return deleted;
  }

  incrementSkillUsage(name: string): void {
    const key = (name || "").trim().toLowerCase();
    const existing = this.skillsMap.get(key);
    if (existing) {
      existing.usage_count += 1;
      existing.updated_at = toUtcIsoSeconds();
      this.syncMapArraysToDbState();
      db.saveSkill(existing);
      this.invalidatePromptCache();
    }
  }

  // ------------------ Enterprise Workspace Files Vault (Confined + Encrypted) ------------------
  private getConfinedVaultDir(): string {
    const rawDir = (process.env.JARVIS_VAULT_DIR || "").trim();
    const base = rawDir ? path.resolve(rawDir) : path.resolve(process.cwd(), "data", "vault");
    const faceDir = path.resolve(process.cwd(), "face");
    if (base === faceDir || base.startsWith(faceDir + path.sep)) {
      throw new Error("Vault directory must reside outside web root.");
    }
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    return base;
  }

  private getVaultDiskPath(id: string): string {
    const vaultDir = this.getConfinedVaultDir();
    const cleanId = path.basename(id).replace(/[^a-zA-Z0-9_-]/g, "");
    if (!cleanId) throw new Error("Invalid vault file identifier");
    const target = path.resolve(vaultDir, `${cleanId}.jvault`);
    if (!target.startsWith(vaultDir + path.sep)) {
      throw new Error("Path traversal blocked");
    }
    return target;
  }

  saveWorkspaceFile(params: {
    filename: string;
    format: string;
    mime_type: string;
    local_path: string | null;
    saved_to_documents: boolean;
    summary: string;
    buffer: Buffer;
  }): Omit<WorkspaceFileRecord, "buffer"> {
    const id = `file-${this.nextFileId++}-${Date.now().toString(36)}`;
    const safeName = path.basename(String(params.filename || "output.bin")).replace(/[^\w.\- ]+/g, "_").slice(0, 96) || "output.bin";
    const record: WorkspaceFileRecord = {
      id,
      filename: safeName,
      format: params.format,
      mime_type: params.mime_type,
      size_bytes: params.buffer.length,
      local_path: params.local_path,
      saved_to_documents: params.saved_to_documents,
      summary: params.summary,
      created_at: toUtcIsoSeconds(),
      buffer: params.buffer,
    };
    try {
      const diskPath = this.getVaultDiskPath(id);
      fs.writeFileSync(diskPath, encryptBuffer(params.buffer), { mode: 0o600 });
    } catch {
      // non-fatal if read-only fs; kept encrypted in memory vault
    }
    this.workspaceFiles.unshift(record);
    if (this.workspaceFiles.length > 30) {
      const dropped = this.workspaceFiles.slice(30);
      this.workspaceFiles = this.workspaceFiles.slice(0, 30);
      for (const old of dropped) {
        try { fs.unlinkSync(this.getVaultDiskPath(old.id)); } catch {}
      }
    }
    const { buffer: _buf, ...meta } = record;
    return meta;
  }

  listWorkspaceFiles(): Array<Omit<WorkspaceFileRecord, "buffer">> {
    return this.workspaceFiles.map(({ buffer: _buf, ...meta }) => meta);
  }

  getWorkspaceFile(id: string): WorkspaceFileRecord | null {
    const found = this.workspaceFiles.find((f) => f.id === id);
    if (!found) return null;
    if (found.buffer?.length) return found;
    try {
      const diskPath = this.getVaultDiskPath(id);
      if (fs.existsSync(diskPath)) {
        found.buffer = decryptBuffer(fs.readFileSync(diskPath));
        return found;
      }
    } catch {
      return null;
    }
    return found;
  }

  deleteWorkspaceFile(id: string): boolean {
    const idx = this.workspaceFiles.findIndex((f) => f.id === id);
    if (idx === -1) return false;
    this.workspaceFiles.splice(idx, 1);
    try {
      fs.unlinkSync(this.getVaultDiskPath(id));
    } catch {}
    return true;
  }

  logEpisode(summary: string, importance: number = 1): number {
    const ep: EpisodeRecord = {
      id: this.nextEpisodeId++,
      summary: summary.trim(),
      importance,
      created_at: toUtcIsoSeconds(),
    };
    this.episodes.push(ep);
    if (this.episodes.length > 200) {
      this.episodes.splice(0, this.episodes.length - 200);
    }
    this.syncMapArraysToDbState();
    db.saveEpisode(ep);
    if (importance >= 2) {
      vectorMemory.enqueueIndex({
        content: ep.summary,
        sourceType: "episode",
        role: "assistant",
      });
    }
    this.invalidatePromptCache();
    return ep.id;
  }

  getRecentEpisodes(limit: number = 8): EpisodeRecord[] {
    return [...this.episodes].reverse().slice(0, limit).map((e) => ({ ...e }));
  }

  logIssue(issueType: string, component: string, details: string, latencyMs: number | null = null): number {
    const iss: SystemIssue = {
      id: this.nextIssueId++,
      issue_type: issueType,
      component,
      details: (details || "").slice(0, 400),
      latency_ms: latencyMs,
      resolved: 0,
      created_at: toUtcIsoSeconds(),
    };
    this.systemIssues.push(iss);
    if (this.systemIssues.length > 300) {
      this.systemIssues.splice(0, this.systemIssues.length - 300);
    }
    this.syncMapArraysToDbState();
    db.saveIssue(iss);
    return iss.id;
  }

  resolveIssue(issueId: number): boolean {
    const iss = this.systemIssues.find((i) => i.id === Number(issueId));
    if (!iss) return false;
    iss.resolved = 1;
    db.saveIssue(iss);
    return true;
  }

  getSystemReport(period: string = "weekly"): Record<string, any> {
    const days = period === "monthly" ? 30 : 7;
    const cutoff = new Date(Date.now() - days * 24 * 3600_000);
    const tz = getActiveTimezone();
    const allIssues = [...this.systemIssues].reverse().slice(0, 200);

    const recentIssues: SystemIssue[] = [];
    const byComponent: Record<string, number> = {};

    for (const iss of allIssues) {
      const dt = parseStoredTimestamp(iss.created_at, tz);
      if (dt && dt >= cutoff) {
        recentIssues.push(iss);
        if (!iss.resolved) {
          byComponent[iss.component] = (byComponent[iss.component] || 0) + 1;
        }
      }
    }

    const unresolved = recentIssues.filter((i) => !i.resolved);
    return {
      period,
      days,
      total_issues: recentIssues.length,
      unresolved_count: unresolved.length,
      by_component: byComponent,
      issues: recentIssues.slice(0, 25),
    };
  }

  // ------------------ User Memory & Facts ------------------
  remember(key: string, value: string, category: string = "general"): MemoryFact {
    const cleanKey = key.trim().toLowerCase();
    const cleanValue = value.trim();
    if (!cleanKey.startsWith("__jarvis_")) {
      assertNotSensitiveMemory(cleanKey, cleanValue);
    }
    const fact: MemoryFact = {
      key: cleanKey,
      value: cleanValue,
      category,
      updated_at: toUtcIsoSeconds(),
    };
    this.memoriesMap.set(cleanKey, fact);
    this.syncMapArraysToDbState();
    db.saveMemoryFact(fact);
    if (!cleanKey.startsWith("__jarvis_")) {
      vectorMemory.enqueueIndex({
        content: `${fact.key}: ${fact.value}`,
        sourceType: "fact",
        role: "user",
      });
    }
    this.invalidatePromptCache();
    return { ...fact };
  }

  recall(key?: string | null): MemoryFact | MemoryFact[] | null {
    if (key) {
      const found = this.memoriesMap.get(key.trim().toLowerCase());
      return found ? { ...found } : null;
    }
    return Array.from(this.memoriesMap.values())
      .sort((a, b) => a.category.localeCompare(b.category) || a.key.localeCompare(b.key))
      .map((m) => ({ ...m }));
  }

  forgetMemory(key: string): boolean {
    const cleanKey = decodeURIComponent(key || "").trim().toLowerCase();
    if (!cleanKey) return false;
    const deleted = this.memoriesMap.delete(cleanKey);
    if (deleted) {
      this.syncMapArraysToDbState();
      db.removeMemoryFact(cleanKey);
      this.invalidatePromptCache();
    }
    return deleted;
  }

  clearMemories(): number {
    const count = this.memoriesMap.size;
    if (count > 0) {
      this.memoriesMap.clear();
      this.syncMapArraysToDbState();
      db.clearMemoryFacts();
      this.invalidatePromptCache();
    }
    return count;
  }

  async searchSemanticMemory(query: string, topK: number = 5) {
    return vectorMemory.search(query, topK, 0.24);
  }

  getSystemPromptContext(): string {
    const now = Date.now();
    if (this.promptCache !== null && now - this.promptCacheTs < 20_000) {
      return this.promptCache;
    }

    const sections: string[] = [];
    const memories = this.recall() as MemoryFact[];
    if (memories.length) {
      sections.push("FACTS:\n" + memories.slice(0, 25).map((m) => `- ${m.key}: ${m.value}`).join("\n"));
    }

    const contacts = this.listContacts();
    if (contacts.length) {
      const cLines = contacts.slice(0, 25).map((c) => {
        const socials = (["instagram", "facebook", "tiktok", "twitter", "linkedin"] as const).filter((s) => Boolean(c[s]));
        const socTxt = socials.length ? `, socials: ${socials.join("/")}` : "";
        return `- ${c.display_name} (phone: ${c.phone || "N/A"}, email: ${c.email || "N/A"}${socTxt})`;
      });
      sections.push("CONTACTS:\n" + cLines.join("\n"));
    }

    const skills = this.getSkills();
    if (skills.length) {
      sections.push(
        "LEARNED SKILLS:\n" +
          skills.slice(0, 15).map((s) => `- [${s.name}] When '${s.trigger_phrase}': ${s.instructions}`).join("\n")
      );
    }

    const episodes = this.getRecentEpisodes(5);
    if (episodes.length) {
      sections.push("VIRTUAL LIFE JOURNAL:\n" + episodes.map((e) => `- ${e.summary}`).join("\n"));
    }

    const result = sections.length ? sections.join("\n\n") : "No previous memories recorded.";
    this.promptCache = result;
    this.promptCacheTs = now;
    return result;
  }

  async getSystemPromptContextWithRag(query?: string): Promise<string> {
    const base = this.getSystemPromptContext();
    const cleanQuery = (query || "").trim();
    if (cleanQuery.length < 4) return base;

    const hits = await this.searchSemanticMemory(cleanQuery, 4);
    if (!hits.length) return base;

    const ragLines = hits.map(
      (h) => `- [${h.source_type}, score ${h.score.toFixed(2)}] ${h.content}`
    );
    return `${base}\n\nRELEVANT SEMANTIC RECALL (RAG):\n${ragLines.join("\n")}`;
  }

  // ------------------ Pending Action Confirmations ------------------
  createPendingAction(actionType: string, payload: Record<string, any>, summary: string): number {
    const act: PendingAction = {
      id: this.nextPendingId++,
      action_type: actionType,
      payload,
      summary,
      status: "pending",
      created_at: toUtcIsoSeconds(),
    };
    this.pendingActions.push(act);
    this.syncMapArraysToDbState();
    db.savePendingAction(act);
    return act.id;
  }

  getLatestPendingAction(): PendingAction | null {
    for (let i = this.pendingActions.length - 1; i >= 0; i--) {
      if (this.pendingActions[i].status === "pending") {
        return { ...this.pendingActions[i], payload: { ...this.pendingActions[i].payload } };
      }
    }
    return null;
  }

  resolvePendingAction(actionId: number, status: string): boolean {
    const act = this.pendingActions.find((a) => a.id === actionId);
    if (!act) return false;
    act.status = status;
    db.savePendingAction(act);
    return true;
  }

  // ------------------ Persistent Chat History ------------------
  saveChatMessage(role: string, content: string, actionUrl: string | null = null): number {
    if (!content || !content.trim()) return 0;
    const maskedContent = maskSensitivePii(content.trim());
    const msg: ChatMessage = {
      id: this.nextChatId++,
      role: role.trim(),
      content: maskedContent,
      action_url: actionUrl,
      created_at: toUtcIsoSeconds(),
    };
    this.chatMessages.push(msg);
    if (this.chatMessages.length > 300) {
      this.chatMessages.splice(0, this.chatMessages.length - 300);
    }
    this.syncMapArraysToDbState();
    db.saveChatMessage(msg);
    vectorMemory.enqueueIndex({
      content: `${msg.role === "user" ? "User" : "Jarvis"}: ${msg.content}`,
      sourceType: "chat",
      role: msg.role,
    });
    return msg.id;
  }

  getRecentChatMessages(limit: number = 30): ChatMessage[] {
    return this.chatMessages.slice(-limit).map((m) => ({ ...m }));
  }

  clearChatMessages(): void {
    this.chatMessages.length = 0;
    db.clearAllChatMessages();
  }

  // ------------------ Privacy Retention, Export & Wipe ------------------
  pruneByRetentionDays(days: number): { removedChat: number; removedEpisodes: number; removedIssues: number } {
    const cleanDays = Math.max(1, Math.min(3650, Math.round(Number(days) || 90)));
    const cutoffMs = Date.now() - cleanDays * 24 * 3600_000;
    const keepAfter = (iso: string): boolean => {
      const t = Date.parse(iso);
      return !Number.isFinite(t) || t >= cutoffMs;
    };

    const prevChat = this.chatMessages.length;
    const nextChat = this.chatMessages.filter((m) => keepAfter(m.created_at));
    if (nextChat.length !== prevChat) {
      this.chatMessages.splice(0, this.chatMessages.length, ...nextChat);
    }

    const prevEp = this.episodes.length;
    const nextEp = this.episodes.filter((e) => keepAfter(e.created_at));
    if (nextEp.length !== prevEp) {
      this.episodes.splice(0, this.episodes.length, ...nextEp);
    }

    const prevIss = this.systemIssues.length;
    const nextIss = this.systemIssues.filter((i) => keepAfter(i.created_at));
    if (nextIss.length !== prevIss) {
      this.systemIssues.splice(0, this.systemIssues.length, ...nextIss);
    }

    if (prevChat !== nextChat.length || prevEp !== nextEp.length || prevIss !== nextIss.length) {
      this.syncMapArraysToDbState();
      db.flushLocalSync();
    }
    return {
      removedChat: prevChat - nextChat.length,
      removedEpisodes: prevEp - nextEp.length,
      removedIssues: prevIss - nextIss.length,
    };
  }

  exportAllUserData(): Record<string, any> {
    return {
      exported_at: toUtcIsoSeconds(),
      todos: this.getTodos(null),
      completed_tasks: this.getCompletedHistory(500),
      memories: this.recall(),
      contacts: this.listContacts(),
      skills: this.getSkills(),
      episodes: [...this.episodes],
      monitors: this.listMonitors(),
      chat_messages: [...this.chatMessages],
    };
  }

  wipeAllUserData(preserveSecurityAuth = true): void {
    for (const f of this.workspaceFiles) {
      try { fs.unlinkSync(this.getVaultDiskPath(f.id)); } catch {}
    }
    this.workspaceFiles = [];
    db.wipeAllUserTables(preserveSecurityAuth);
    this.hydrateFromDatabase();
    recordSecurityAudit("user_data_wiped", "critical", "owner", "owner", "local", "Owner initiated full data wipe");
  }

  // ------------------ Proactive Watchers / Monitors ------------------
  addMonitor(params: {
    label: string;
    kind: "url" | "news" | "weather" | "schedule";
    target: string;
    condition?: string;
    interval_mins?: number;
  }): MonitorRuleRecord {
    const mon: MonitorRuleRecord = {
      id: this.nextMonitorId++,
      label: params.label.trim(),
      kind: params.kind,
      target: params.target.trim(),
      condition: (params.condition || "").trim(),
      interval_mins: Math.max(5, Math.min(1440, Math.round(Number(params.interval_mins) || 30))),
      last_checked_at: null,
      last_value: null,
      last_digest: null,
      enabled: 1,
      created_at: toUtcIsoSeconds(),
    };
    this.monitors.push(mon);
    this.syncMapArraysToDbState();
    db.saveMonitor(mon);
    return { ...mon };
  }

  listMonitors(): MonitorRuleRecord[] {
    return this.monitors.map((m) => ({ ...m }));
  }

  getMonitor(id: number): MonitorRuleRecord | null {
    const found = this.monitors.find((m) => m.id === Number(id));
    return found ? { ...found } : null;
  }

  updateMonitor(id: number, patch: Partial<MonitorRuleRecord>): MonitorRuleRecord | null {
    const mon = this.monitors.find((m) => m.id === Number(id));
    if (!mon) return null;
    Object.assign(mon, patch);
    this.syncMapArraysToDbState();
    db.saveMonitor(mon);
    return { ...mon };
  }

  deleteMonitor(id: number): boolean {
    const numId = Number(id);
    const idx = this.monitors.findIndex((m) => m.id === numId);
    if (idx === -1) return false;
    this.monitors.splice(idx, 1);
    this.syncMapArraysToDbState();
    db.removeMonitor(numId);
    return true;
  }

  // ------------------ Multi-Step Agent Plan Runs ------------------
  createAgentPlanRun(goal: string, steps: AgentPlanRunRecord["steps"]): AgentPlanRunRecord {
    const nowIso = toUtcIsoSeconds();
    const run: AgentPlanRunRecord = {
      id: this.nextPlanId++,
      goal: goal.trim(),
      status: "planning",
      steps,
      report: "",
      created_at: nowIso,
      updated_at: nowIso,
    };
    this.agentPlanRuns.unshift(run);
    if (this.agentPlanRuns.length > 40) {
      this.agentPlanRuns = this.agentPlanRuns.slice(0, 40);
    }
    this.syncMapArraysToDbState();
    db.saveAgentPlanRun(run);
    return JSON.parse(JSON.stringify(run));
  }

  updateAgentPlanRun(id: number, patch: Partial<AgentPlanRunRecord>): AgentPlanRunRecord | null {
    const run = this.agentPlanRuns.find((r) => r.id === Number(id));
    if (!run) return null;
    Object.assign(run, patch, { updated_at: toUtcIsoSeconds() });
    this.syncMapArraysToDbState();
    db.saveAgentPlanRun(run);
    return JSON.parse(JSON.stringify(run));
  }

  listAgentPlanRuns(limit: number = 12): AgentPlanRunRecord[] {
    return this.agentPlanRuns.slice(0, limit).map((r) => JSON.parse(JSON.stringify(r)));
  }

  // ------------------ Proactive Pattern & Habit Analysis ------------------
  analyzeUserPatterns(): {
    overdue_count: number;
    pending_count: number;
    completed_7d: number;
    peak_productivity_hour: number | null;
    repeated_tasks: string[];
    top_skills: string[];
    suggestions: Array<{ id: string; title: string; detail: string; suggested_prompt: string }>;
  } {
    const now = new Date();
    const tz = getActiveTimezone();
    const zNow = getZonedParts(tz, now);
    const pending = this.getTodos("pending");
    const overdue = pending.filter((t) => {
      if (!t.due_time) return false;
      const dt = parseStoredTimestamp(t.due_time, tz);
      return Boolean(dt && dt.getTime() < now.getTime());
    });

    const cutoff7d = now.getTime() - 7 * 24 * 3600_000;
    const recentCompletions = this.taskCompletions.filter((c) => {
      const dt = parseStoredTimestamp(c.completed_at, tz);
      return Boolean(dt && dt.getTime() >= cutoff7d);
    });

    const hourBuckets = new Map<number, number>();
    const normalizedCounts = new Map<string, { label: string; count: number; recurrence: string }>();

    for (const c of this.taskCompletions) {
      const dt = parseStoredTimestamp(c.completed_at, tz);
      if (dt) {
        const zC = getZonedParts(tz, dt);
        hourBuckets.set(zC.hour, (hourBuckets.get(zC.hour) || 0) + 1);
      }
      const norm = c.task.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
      if (norm) {
        const cur = normalizedCounts.get(norm) || { label: c.task, count: 0, recurrence: c.recurrence };
        cur.count += 1;
        normalizedCounts.set(norm, cur);
      }
    }

    let peakHour: number | null = null;
    let peakCount = 0;
    for (const [hr, cnt] of hourBuckets.entries()) {
      if (cnt > peakCount) {
        peakCount = cnt;
        peakHour = hr;
      }
    }

    const repeated = Array.from(normalizedCounts.values())
      .filter((v) => v.count >= 2 && v.recurrence !== "daily")
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map((v) => v.label);

    const topSkills = this.getSkills()
      .filter((s) => s.usage_count > 0)
      .slice(0, 3)
      .map((s) => s.name);

    const suggestions: Array<{ id: string; title: string; detail: string; suggested_prompt: string }> = [];

    if (overdue.length > 0) {
      suggestions.push({
        id: "overdue_cleanup",
        title: `${overdue.length} Overdue Task${overdue.length > 1 ? "s" : ""} Need Attention`,
        detail: `First overdue: "${overdue[0].task}". Want me to reschedule or mark completed?`,
        suggested_prompt: `Review my ${overdue.length} overdue tasks and help me reschedule or complete them`,
      });
    }

    if (repeated.length > 0) {
      suggestions.push({
        id: "automate_habit",
        title: `Turn "${repeated[0]}" into a Daily Habit`,
        detail: `You completed "${repeated[0]}" multiple times manually.`,
        suggested_prompt: `Schedule "${repeated[0]}" as a daily recurring task at 9 AM`,
      });
    }

    if (peakHour !== null && peakCount >= 2) {
      const hr12 = peakHour % 12 || 12;
      const ampm = peakHour >= 12 ? "PM" : "AM";
      suggestions.push({
        id: "peak_focus_window",
        title: `Peak Focus Window Detected (${hr12}:00 ${ampm})`,
        detail: `You finish most tasks around ${hr12}:00 ${ampm} ${zNow.tzAbbrev}. Protect this block on Google Calendar.`,
        suggested_prompt: `Run a plan to check my Google Calendar and schedule deep work around ${hr12} ${ampm}`,
      });
    }

    if (!this.monitors.length) {
      suggestions.push({
        id: "starter_monitor",
        title: "Add Your First Proactive Watcher",
        detail: "Ask Jarvis to monitor AI news, currency/gold updates, or a live webpage automatically.",
        suggested_prompt: "Watch latest AI and tech news updates every 60 minutes",
      });
    }

    return {
      overdue_count: overdue.length,
      pending_count: pending.length,
      completed_7d: recentCompletions.length,
      peak_productivity_hour: peakHour,
      repeated_tasks: repeated,
      top_skills: topSkills,
      suggestions,
    };
  }
}

export const memory = new MemoryManager();
