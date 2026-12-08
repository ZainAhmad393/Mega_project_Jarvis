/**
 * In-memory persistent storage mock for JARVIS (migrated from SQLite/PostgreSQL).
 * Data lives in process memory across requests during the active server session.
 */

export interface TodoItem {
  id: number;
  task: string;
  status: "pending" | "completed";
  due_time: string | null;
  recurrence: "once" | "daily";
  reminded: number;
  pre_reminded: number;
  pre_reminded_30: number;
  pre_reminded_5: number;
  remind_before_mins: number;
  created_at: string;
  completed_at: string | null;
  mins_left?: number;
  number?: number;
  due_readable?: string;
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

export const APP_TIMEZONE = (process.env.APP_TIMEZONE || "Asia/Karachi").trim() || "Asia/Karachi";

export interface ZonedTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  hourFloat: number;
  weekday: string;
  shortDate: string;
  localTime: string;
  isoMinutes: string;
  isoSeconds: string;
}

export function getZonedParts(timeZone: string = APP_TIMEZONE, dateInput: Date = new Date()): ZonedTimeParts {
  const pad = (n: number) => String(n).padStart(2, "0");
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "long",
      hour12: false,
    }).formatToParts(dateInput);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
    const year = Number(get("year"));
    const month = Number(get("month"));
    const day = Number(get("day"));
    const rawHour = Number(get("hour"));
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(get("minute"));
    const second = Number(get("second"));
    const weekday = get("weekday") || "Today";

    const shortDate = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(dateInput);

    const ampm = hour >= 12 ? "PM" : "AM";
    const localTime = `${hour % 12 || 12}:${pad(minute)} ${ampm}`;
    const isoMinutes = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
    const isoSeconds = `${isoMinutes}:${pad(second)}`;
    return {
      year,
      month,
      day,
      hour,
      minute,
      second,
      hourFloat: hour + minute / 60,
      weekday,
      shortDate,
      localTime,
      isoMinutes,
      isoSeconds,
    };
  } catch {
    const d = dateInput;
    const hour = d.getHours();
    const minute = d.getMinutes();
    const ampm = hour >= 12 ? "PM" : "AM";
    const isoMinutes = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:${pad(minute)}`;
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour,
      minute,
      second: d.getSeconds(),
      hourFloat: hour + minute / 60,
      weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
      shortDate: d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }),
      localTime: `${hour % 12 || 12}:${pad(minute)} ${ampm}`,
      isoMinutes,
      isoSeconds: `${isoMinutes}:${pad(d.getSeconds())}`,
    };
  }
}

export function localNow(): Date {
  const z = getZonedParts(APP_TIMEZONE);
  const pad = (n: number) => String(n).padStart(2, "0");
  return new Date(`${z.year}-${pad(z.month)}-${pad(z.day)}T${pad(z.hour)}:${pad(z.minute)}:${pad(z.second)}`);
}

export function toLocalIsoMinutes(dt: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function toLocalIsoSeconds(dt: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${toLocalIsoMinutes(dt)}:${pad(dt.getSeconds())}`;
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

  private nextTodoId = 1;
  private nextCompletionId = 1;
  private nextEpisodeId = 1;
  private nextIssueId = 1;
  private nextPendingId = 1;
  private nextChatId = 1;
  private nextFileId = 1;

  private promptCache: string | null = null;
  private promptCacheTs = 0;

  public isPostgres = false;

  constructor() {
    this.learnSkill(
      "executive_briefing",
      "executive summary",
      "Deliver Islamabad PKT time, live weather, pending tasks count, and system key readiness in 2 crisp sentences.",
      "productivity"
    );
    this.learnSkill(
      "excel_report_builder",
      "export tasks to excel",
      "Gather pending and completed tasks and call create_excel_file so a formatted .xlsx report saves cleanly.",
      "automation"
    );
  }

  invalidatePromptCache(): void {
    this.promptCache = null;
    this.promptCacheTs = 0;
  }

  // ------------------ To-Do & Scheduled Task Management ------------------
  addTodo(
    task: string,
    dueTime: string | null = null,
    recurrence: string = "once",
    remindBeforeMins: number = 30
  ): TodoItem {
    const cleanRec: "once" | "daily" = recurrence === "daily" ? "daily" : "once";
    const mins = Number.isFinite(Number(remindBeforeMins)) ? Math.max(0, Math.floor(Number(remindBeforeMins))) : 30;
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
      created_at: toLocalIsoSeconds(localNow()),
      completed_at: null,
    };
    this.todos.push(item);
    return { ...item };
  }

  getTodos(status: string | null = "pending"): TodoItem[] {
    const list = status ? this.todos.filter((t) => t.status === status) : this.todos;
    return list.map((t) => ({ ...t }));
  }

  getCompletedHistory(limit: number = 30): TaskCompletion[] {
    return [...this.taskCompletions].reverse().slice(0, limit).map((c) => ({ ...c }));
  }

  getUpcomingAndDueReminders(nowInput?: Date): {
    pre_30: TodoItem[];
    pre_5: TodoItem[];
    pre_due: TodoItem[];
    due_now: TodoItem[];
  } {
    const now = nowInput || localNow();
    const pre_30: TodoItem[] = [];
    const pre_5: TodoItem[] = [];
    const due_now: TodoItem[] = [];

    for (const row of this.todos) {
      if (row.status !== "pending" || !row.due_time) continue;
      const dueDt = new Date(row.due_time);
      if (Number.isNaN(dueDt.getTime())) continue;

      const t30 = new Date(dueDt.getTime() - 30 * 60_000);
      const t5 = new Date(dueDt.getTime() - 5 * 60_000);
      const item = { ...row };

      if ((item.reminded || 0) === 0 && dueDt <= now) {
        due_now.push(item);
      } else if ((item.pre_reminded_5 || 0) === 0 && t5 <= now && now < dueDt) {
        item.mins_left = Math.max(1, Math.round((dueDt.getTime() - now.getTime()) / 60_000));
        pre_5.push(item);
      } else if ((item.pre_reminded_30 || 0) === 0 && t30 <= now && now < t5) {
        item.mins_left = Math.max(1, Math.round((dueDt.getTime() - now.getTime()) / 60_000));
        pre_30.push(item);
      }
    }

    return { pre_30, pre_5, pre_due: [...pre_30, ...pre_5], due_now };
  }

  markTodoPreReminded30(todoId: number): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (item) {
      item.pre_reminded_30 = 1;
      item.pre_reminded = 1;
    }
  }

  markTodoPreReminded5(todoId: number): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (item) {
      item.pre_reminded_5 = 1;
      item.pre_reminded_30 = 1;
    }
  }

  markTodoReminded(todoId: number, recurrence: string = "once", currentDue: string | null = null): void {
    const item = this.todos.find((t) => t.id === todoId);
    if (!item) return;
    if (recurrence === "daily" && currentDue) {
      const dueDt = new Date(currentDue);
      if (!Number.isNaN(dueDt.getTime())) {
        dueDt.setDate(dueDt.getDate() + 1);
        item.due_time = toLocalIsoMinutes(dueDt);
        item.reminded = 0;
        item.pre_reminded = 0;
        item.pre_reminded_30 = 0;
        item.pre_reminded_5 = 0;
        return;
      }
    }
    item.reminded = 1;
    item.pre_reminded_30 = 1;
    item.pre_reminded_5 = 1;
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

    const nowDt = localNow();
    const nowIso = toLocalIsoSeconds(nowDt);

    this.taskCompletions.push({
      id: this.nextCompletionId++,
      todo_id: item.id,
      task: item.task,
      recurrence: item.recurrence || "once",
      completed_at: nowIso,
    });

    if (item.recurrence === "daily") {
      let nextDue: string | null = null;
      if (item.due_time) {
        const dueDt = new Date(item.due_time);
        if (!Number.isNaN(dueDt.getTime())) {
          while (dueDt <= nowDt) {
            dueDt.setDate(dueDt.getDate() + 1);
          }
          nextDue = toLocalIsoMinutes(dueDt);
        }
      }
      item.due_time = nextDue;
      item.reminded = 0;
      item.pre_reminded = 0;
      item.pre_reminded_30 = 0;
      item.pre_reminded_5 = 0;
      item.completed_at = nowIso;
    } else {
      item.status = "completed";
      item.completed_at = nowIso;
    }

    return { ...item };
  }

  deleteTodo(todoId: number): boolean {
    const idx = this.todos.findIndex((t) => t.id === Number(todoId));
    if (idx === -1) return false;
    this.todos.splice(idx, 1);
    return true;
  }

  getTaskReport(period: string = "daily"): Record<string, any> {
    const now = localNow();
    const cutoff =
      period === "daily"
        ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0)
        : new Date(now.getTime() - 7 * 24 * 3600_000);

    const pending = this.getTodos("pending");
    const completedPeriod = this.getCompletedHistory(200).filter((c) => {
      const dt = new Date(c.completed_at);
      return !Number.isNaN(dt.getTime()) && dt >= cutoff;
    });

    const total = pending.length + completedPeriod.length;
    const rate = total ? Math.round((completedPeriod.length / total) * 100) : 0;

    return {
      period,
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
      updated_at: toLocalIsoSeconds(localNow()),
    };

    this.contactsMap.set(key, record);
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
    const ok = this.contactsMap.delete(contactKey.trim().toLowerCase());
    if (ok) this.invalidatePromptCache();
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
    this.systemIssues = [];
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
      updated_at: toLocalIsoSeconds(localNow()),
    };
    this.skillsMap.set(key, skill);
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
    if (deleted) this.invalidatePromptCache();
    return deleted;
  }

  incrementSkillUsage(name: string): void {
    const key = (name || "").trim().toLowerCase();
    const existing = this.skillsMap.get(key);
    if (existing) {
      existing.usage_count += 1;
      existing.updated_at = toLocalIsoSeconds(localNow());
      this.invalidatePromptCache();
    }
  }

  // ------------------ Enterprise Workspace Files Vault ------------------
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
    const record: WorkspaceFileRecord = {
      id,
      filename: params.filename,
      format: params.format,
      mime_type: params.mime_type,
      size_bytes: params.buffer.length,
      local_path: params.local_path,
      saved_to_documents: params.saved_to_documents,
      summary: params.summary,
      created_at: toLocalIsoSeconds(localNow()),
      buffer: params.buffer,
    };
    this.workspaceFiles.unshift(record);
    if (this.workspaceFiles.length > 30) {
      this.workspaceFiles = this.workspaceFiles.slice(0, 30);
    }
    const { buffer: _buf, ...meta } = record;
    return meta;
  }

  listWorkspaceFiles(): Array<Omit<WorkspaceFileRecord, "buffer">> {
    return this.workspaceFiles.map(({ buffer: _buf, ...meta }) => meta);
  }

  getWorkspaceFile(id: string): WorkspaceFileRecord | null {
    return this.workspaceFiles.find((f) => f.id === id) || null;
  }

  deleteWorkspaceFile(id: string): boolean {
    const idx = this.workspaceFiles.findIndex((f) => f.id === id);
    if (idx === -1) return false;
    this.workspaceFiles.splice(idx, 1);
    return true;
  }

  logEpisode(summary: string, importance: number = 1): number {
    const ep: EpisodeRecord = {
      id: this.nextEpisodeId++,
      summary: summary.trim(),
      importance,
      created_at: toLocalIsoSeconds(localNow()),
    };
    this.episodes.push(ep);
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
      created_at: toLocalIsoSeconds(localNow()),
    };
    this.systemIssues.push(iss);
    return iss.id;
  }

  resolveIssue(issueId: number): boolean {
    const iss = this.systemIssues.find((i) => i.id === Number(issueId));
    if (!iss) return false;
    iss.resolved = 1;
    return true;
  }

  getSystemReport(period: string = "weekly"): Record<string, any> {
    const days = period === "monthly" ? 30 : 7;
    const cutoff = new Date(localNow().getTime() - days * 24 * 3600_000);
    const allIssues = [...this.systemIssues].reverse().slice(0, 200);

    const recentIssues: SystemIssue[] = [];
    const byComponent: Record<string, number> = {};

    for (const iss of allIssues) {
      const dt = new Date(iss.created_at);
      if (!Number.isNaN(dt.getTime()) && dt >= cutoff) {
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
    const fact: MemoryFact = {
      key: cleanKey,
      value: value.trim(),
      category,
      updated_at: toLocalIsoSeconds(localNow()),
    };
    this.memoriesMap.set(cleanKey, fact);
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

  // ------------------ Pending Action Confirmations ------------------
  createPendingAction(actionType: string, payload: Record<string, any>, summary: string): number {
    const act: PendingAction = {
      id: this.nextPendingId++,
      action_type: actionType,
      payload,
      summary,
      status: "pending",
      created_at: toLocalIsoSeconds(localNow()),
    };
    this.pendingActions.push(act);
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
    return true;
  }

  // ------------------ Persistent Chat History ------------------
  saveChatMessage(role: string, content: string, actionUrl: string | null = null): number {
    if (!content || !content.trim()) return 0;
    const msg: ChatMessage = {
      id: this.nextChatId++,
      role: role.trim(),
      content: content.trim(),
      action_url: actionUrl,
      created_at: toLocalIsoSeconds(localNow()),
    };
    this.chatMessages.push(msg);
    return msg.id;
  }

  getRecentChatMessages(limit: number = 30): ChatMessage[] {
    return this.chatMessages.slice(-limit).map((m) => ({ ...m }));
  }

  clearChatMessages(): void {
    this.chatMessages = [];
  }
}

export const memory = new MemoryManager();
