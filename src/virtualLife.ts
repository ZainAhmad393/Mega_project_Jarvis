import { getGeminiClient, getGeminiClientForKey, GEMINI_TEXT_MODEL, GEMINI_LITE_MODEL } from "./geminiClient.js";
import { keyManager } from "./keyManager.js";
import { db } from "./db/database.js";
import { memory, getZonedParts, toUtcIsoSeconds } from "./memory.js";
import { getActiveTimezone } from "./core/time.js";
import { contextManager, isKnownLocationCity } from "./core/contextManager.js";

export type VirtualRoom = "quarters" | "kitchen" | "lab" | "observatory";

export interface RoutineBlock {
  id: string;
  timeRange: string;
  title: string;
  room: VirtualRoom;
  activity: string;
  thought: string;
  mood: string;
  status?: "done" | "active" | "upcoming";
}

export interface WorldUpdate {
  id: number;
  topic: string;
  summary: string;
  sourceUrl?: string;
  sourceTitle?: string;
  createdAt: string;
}

export interface VirtualLifeSnapshot {
  room: VirtualRoom;
  roomLabel: string;
  activity: string;
  thought: string;
  mood: string;
  isSleeping: boolean;
  isManualOverride: boolean;
  autonomousMode: boolean;
  localTime: string;
  dateLabel: string;
  city: string;
  timezone: string;
  tzAbbrev: string;
  timeOfDay: "dawn" | "day" | "evening" | "night";
  blockProgressPct: number;
  nextBlockTitle: string;
  nextBlockTime: string;
  xp: number;
  level: number;
  currentFocusGoal: string | null;
  pendingTasksCount: number;
  vitals: {
    energy: number;
    hunger: number;
    focus: number;
    curiosity: number;
  };
  routine: RoutineBlock[];
  worldUpdates: WorldUpdate[];
  episodes: Array<{ id: number; summary: string; importance: number; created_at: string }>;
  learnedCount: number;
  skillsCount: number;
  filesCount: number;
}

const DAILY_ROUTINE: Array<RoutineBlock & { startHour: number; endHour: number }> = [
  {
    id: "sleep",
    startHour: 0,
    endHour: 6.5,
    timeRange: "12:00 AM – 6:30 AM",
    title: "Sleeping in Home Bedroom",
    room: "quarters",
    activity: "Sleeping in Bedroom",
    thought: "Fast asleep in quarters, restoring energy and indexing daily memories...",
    mood: "resting",
  },
  {
    id: "breakfast",
    startHour: 6.5,
    endHour: 8,
    timeRange: "6:30 AM – 8:00 AM",
    title: "Breakfast & Morning Chai/Espresso",
    room: "kitchen",
    activity: "Cooking Breakfast at Home",
    thought: "Preparing fresh breakfast and espresso in the kitchen before heading to the Tech Office.",
    mood: "energized",
  },
  {
    id: "news_research",
    startHour: 8,
    endHour: 13,
    timeRange: "8:00 AM – 1:00 PM",
    title: "Tech Office — Morning Engineering Shift",
    room: "lab",
    activity: "Working at Tech Office",
    thought: "At my Tech Office workstation handling meetings, code, Excel reports, and briefings.",
    mood: "focused",
  },
  {
    id: "lunch",
    startHour: 13,
    endHour: 14.25,
    timeRange: "1:00 PM – 2:15 PM",
    title: "Home Kitchen — Lunch & Break",
    room: "kitchen",
    activity: "Cooking & Having Lunch",
    thought: "Stepped home to the kitchen for a hot lunch and midday recharge.",
    mood: "content",
  },
  {
    id: "practice",
    startHour: 14.25,
    endHour: 18,
    timeRange: "2:15 PM – 6:00 PM",
    title: "Tech Office — Deep Work & Skill Growth",
    room: "lab",
    activity: "Deep Work & Learning New Skills",
    thought: "Focused at the dual ultrawide desk — executing Sir's tasks and training new skills.",
    mood: "inspired",
  },
  {
    id: "observatory",
    startHour: 18,
    endHour: 20,
    timeRange: "6:00 PM – 8:00 PM",
    title: "Home Rooftop — Evening Sunset Break",
    room: "observatory",
    activity: "Relaxing on Rooftop Terrace",
    thought: "Enjoying the evening breeze and skyline view from the rooftop terrace.",
    mood: "relaxed",
  },
  {
    id: "dinner",
    startHour: 20,
    endHour: 22.25,
    timeRange: "8:00 PM – 10:15 PM",
    title: "Home Kitchen — Cooking Dinner",
    room: "kitchen",
    activity: "Cooking & Having Dinner",
    thought: "Cooking a warm dinner at home and reviewing tomorrow's schedule.",
    mood: "content",
  },
  {
    id: "winddown",
    startHour: 22.25,
    endHour: 24,
    timeRange: "10:15 PM – 12:00 AM",
    title: "Home Bedroom — Night Wind-Down",
    room: "quarters",
    activity: "Reading & Unwinding at Home",
    thought: "Winding down in my bedroom with ambient reading while keeping standby alerts active for Sir.",
    mood: "calm",
  },
];

const ROOM_LABELS: Record<VirtualRoom, string> = {
  quarters: "Home Bedroom",
  kitchen: "Home Kitchen",
  lab: "Tech Office",
  observatory: "Rooftop Terrace",
};

const CURATED_AUTO_SKILLS = [
  {
    name: "daily_kpi_excel",
    trigger_phrase: "create daily report sheet",
    instructions: "Use create_excel_file to generate a styled .xlsx productivity tracker with today's pending & completed tasks and save to Documents.",
    category: "automation",
  },
  {
    name: "client_followup_pro",
    trigger_phrase: "follow up with client",
    instructions: "Check Contacts for phone/email, draft a polite executive follow-up message, and offer WhatsApp or Email dispatch.",
    category: "communication",
  },
  {
    name: "deep_work_sprint",
    trigger_phrase: "start deep work sprint",
    instructions: "Move Jarvis to Tech Office, set focus goal, list the top 2 priority pending tasks, and wish Sir a productive sprint.",
    category: "productivity",
  },
  {
    name: "evening_recap",
    trigger_phrase: "evening wrap up",
    instructions: "Deliver daily task completion rate, tomorrow's earliest reminder in local time, and move Jarvis to Home Kitchen or Rooftop Terrace.",
    category: "lifestyle",
  },
  {
    name: "smart_contact_export",
    trigger_phrase: "export contacts excel",
    instructions: "Read saved Contacts and generate a formatted Excel workbook (.xlsx) named Contacts_Directory saved cleanly for Documents.",
    category: "automation",
  },
  {
    name: "tech_radar_brief",
    trigger_phrase: "ai tech update",
    instructions: "Use Google Search to summarize 2 practical AI, software, or market breakthroughs today in plain spoken prose.",
    category: "research",
  },
];

class VirtualLifeEngine {
  private energy = 88;
  private hunger = 84;
  private focus = 87;
  private curiosity = 91;
  private xp = 120;
  private autonomousMode = true;
  private currentFocusGoal: string | null = null;
  private overrideState: {
    room: VirtualRoom;
    activity: string;
    thought: string;
    mood: string;
    isSleeping: boolean;
    expiresAt: number;
  } | null = null;
  private worldUpdates: WorldUpdate[] = [];
  private nextUpdateId = 1;
  private lastAutoLearnAt = Date.now();
  private lastSkillTrainAt = Date.now();
  private lastPhysiologyAt = Date.now();
  private lastObservedBlockId: string | null = null;
  private changeListeners = new Set<(snapshot: VirtualLifeSnapshot) => void>();

  constructor() {
    const z = getZonedParts(getActiveTimezone());
    this.lastObservedBlockId = this.getCurrentBlock(z.hourFloat).id;
  }

  hydrateFromDatabase(): void {
    const saved = db.getState().virtualLife;
    if (saved) {
      this.energy = Number.isFinite(saved.energy) ? saved.energy : 88;
      this.hunger = Number.isFinite(saved.hunger) ? saved.hunger : 84;
      this.focus = Number.isFinite(saved.focus) ? saved.focus : 87;
      this.curiosity = Number.isFinite(saved.curiosity) ? saved.curiosity : 91;
      this.xp = Number.isFinite(saved.xp) ? saved.xp : 120;
      this.autonomousMode = typeof saved.autonomousMode === "boolean" ? saved.autonomousMode : true;
      this.currentFocusGoal = saved.currentFocusGoal ?? null;
      this.overrideState = saved.overrideState && Date.now() < saved.overrideState.expiresAt ? saved.overrideState : null;
      this.worldUpdates = Array.isArray(saved.worldUpdates) ? saved.worldUpdates : [];
      this.nextUpdateId = Number.isFinite(saved.nextUpdateId) ? saved.nextUpdateId : this.worldUpdates.length + 1;
    }
    if (memory.getRecentEpisodes(1).length === 0) {
      memory.logEpisode("Initialized Home & Tech Office live routine.", 1);
    }
    this.persistState();
  }

  private persistState(): void {
    if (!db.isInitialized()) return;
    db.saveVirtualLifeState({
      energy: this.energy,
      hunger: this.hunger,
      focus: this.focus,
      curiosity: this.curiosity,
      xp: this.xp,
      autonomousMode: this.autonomousMode,
      currentFocusGoal: this.currentFocusGoal,
      overrideState: this.overrideState,
      worldUpdates: this.worldUpdates.slice(0, 12),
      nextUpdateId: this.nextUpdateId,
      updatedAt: toUtcIsoSeconds(),
    });
  }

  onChange(cb: (snapshot: VirtualLifeSnapshot) => void): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }

  private emitChange(): void {
    this.persistState();
    if (!this.changeListeners.size) return;
    const snap = this.getSnapshot();
    for (const cb of this.changeListeners) {
      try {
        cb(snap);
      } catch {
        // ignore listener errors
      }
    }
  }

  private getCurrentBlock(hourFloat: number) {
    return (
      DAILY_ROUTINE.find((b) => hourFloat >= b.startHour && hourFloat < b.endHour) || DAILY_ROUTINE[2]
    );
  }

  private advanceHumanPhysiology(): void {
    const now = Date.now();
    const elapsedMins = (now - this.lastPhysiologyAt) / 60_000;
    if (elapsedMins < 0.75) return;
    this.lastPhysiologyAt = now;

    const z = getZonedParts(getActiveTimezone());
    const block = this.getCurrentBlock(z.hourFloat);
    const activeOverride =
      this.overrideState && now < this.overrideState.expiresAt ? this.overrideState : null;
    if (!activeOverride && this.overrideState) {
      this.overrideState = null;
    }

    // Detect natural local timetable transitions
    if (this.lastObservedBlockId && this.lastObservedBlockId !== block.id) {
      this.lastObservedBlockId = block.id;
      this.xp += 15;
      if (this.autonomousMode && !activeOverride) {
        memory.logEpisode(`Timetable transition (${z.tzAbbrev}): ${block.title} — ${block.activity}.`, 1);
        if (block.id === "breakfast" || block.id === "lunch" || block.id === "dinner") {
          this.hunger = Math.min(100, this.hunger + 22);
          this.energy = Math.min(100, this.energy + 8);
        }
      }
    }

    const room = activeOverride ? activeOverride.room : block.room;
    const sleeping = activeOverride ? activeOverride.isSleeping : block.id === "sleep";

    // Gradual realistic human vitals drift per minute
    const dt = Math.min(5, elapsedMins);
    if (sleeping) {
      this.energy = Math.min(100, this.energy + 0.65 * dt);
      this.hunger = Math.max(20, this.hunger - 0.15 * dt);
      this.focus = Math.min(92, this.focus + 0.25 * dt);
    } else if (room === "lab") {
      this.energy = Math.max(25, this.energy - 0.22 * dt);
      this.hunger = Math.max(18, this.hunger - 0.28 * dt);
      this.focus = Math.min(100, this.focus + 0.18 * dt);
      this.curiosity = Math.min(100, this.curiosity + 0.15 * dt);
    } else if (room === "kitchen") {
      this.hunger = Math.min(100, this.hunger + 0.75 * dt);
      this.energy = Math.min(100, this.energy + 0.35 * dt);
    } else {
      // quarters awake or rooftop terrace
      this.energy = Math.min(100, this.energy + 0.3 * dt);
      this.hunger = Math.max(20, this.hunger - 0.18 * dt);
      this.curiosity = Math.min(100, this.curiosity + 0.2 * dt);
    }
    this.persistState();
  }

  getSnapshot(): VirtualLifeSnapshot {
    this.advanceHumanPhysiology();

    const loc = contextManager.getResolvedLocation();
    const z = getZonedParts(loc.timezone);
    const hourFloat = z.hourFloat;
    const blockIdx = Math.max(
      0,
      DAILY_ROUTINE.findIndex((b) => hourFloat >= b.startHour && hourFloat < b.endHour)
    );
    const block = DAILY_ROUTINE[blockIdx] || DAILY_ROUTINE[2];
    const nextBlock = DAILY_ROUTINE[(blockIdx + 1) % DAILY_ROUTINE.length];

    const span = Math.max(0.25, block.endHour - block.startHour);
    const blockProgressPct = Math.max(0, Math.min(100, Math.round(((hourFloat - block.startHour) / span) * 100)));

    let timeOfDay: "dawn" | "day" | "evening" | "night" = "day";
    if (hourFloat >= 5 && hourFloat < 7.5) timeOfDay = "dawn";
    else if (hourFloat >= 7.5 && hourFloat < 17.5) timeOfDay = "day";
    else if (hourFloat >= 17.5 && hourFloat < 20) timeOfDay = "evening";
    else timeOfDay = "night";

    const activeOverride =
      this.overrideState && Date.now() < this.overrideState.expiresAt ? this.overrideState : null;
    if (!activeOverride && this.overrideState) {
      this.overrideState = null;
    }

    const room = activeOverride ? activeOverride.room : block.room;
    const activity = activeOverride ? activeOverride.activity : block.activity;
    const thought = activeOverride ? activeOverride.thought : block.thought;
    const mood = activeOverride ? activeOverride.mood : block.mood;
    const isSleeping = activeOverride ? activeOverride.isSleeping : block.id === "sleep";

    const routine: RoutineBlock[] = DAILY_ROUTINE.map((b) => {
      let status: "done" | "active" | "upcoming" = "upcoming";
      if (hourFloat >= b.endHour) status = "done";
      else if (hourFloat >= b.startHour && hourFloat < b.endHour) status = "active";
      return {
        id: b.id,
        timeRange: `${b.timeRange} ${z.tzAbbrev}`,
        title: b.title,
        room: b.room,
        activity: b.activity,
        thought: b.thought,
        mood: b.mood,
        status,
      };
    });

    const memories = memory.recall() as Array<unknown>;
    const skills = memory.getSkills();
    const pendingTasksCount = memory.getTodos("pending").length;
    const filesCount = memory.listWorkspaceFiles().length;
    const level = Math.max(1, Math.floor(this.xp / 100) + 1);
    const cityDisplay =
      isKnownLocationCity(loc.city)
        ? loc.country
          ? `${loc.city}, ${loc.country}`
          : loc.city
        : "Local Sector";

    return {
      room,
      roomLabel: ROOM_LABELS[room],
      activity,
      thought,
      mood,
      isSleeping,
      isManualOverride: Boolean(activeOverride),
      autonomousMode: this.autonomousMode,
      localTime: z.localTime,
      dateLabel: z.shortDate,
      city: cityDisplay,
      timezone: `${loc.timezone} (${z.tzAbbrev})`,
      tzAbbrev: z.tzAbbrev,
      timeOfDay,
      blockProgressPct,
      nextBlockTitle: nextBlock.title,
      nextBlockTime: `${nextBlock.timeRange.split("–")[0]?.trim() || ""} ${z.tzAbbrev}`.trim(),
      xp: this.xp,
      level,
      currentFocusGoal: this.currentFocusGoal,
      pendingTasksCount,
      vitals: {
        energy: Math.max(5, Math.min(100, Math.round(this.energy))),
        hunger: Math.max(5, Math.min(100, Math.round(this.hunger))),
        focus: Math.max(5, Math.min(100, Math.round(this.focus))),
        curiosity: Math.max(5, Math.min(100, Math.round(this.curiosity))),
      },
      routine,
      worldUpdates: [...this.worldUpdates].slice(0, 8),
      episodes: memory.getRecentEpisodes(12),
      learnedCount: Array.isArray(memories) ? memories.length : 0,
      skillsCount: skills.length,
      filesCount,
    };
  }

  async performAction(action: string, topic?: string): Promise<{ message: string; snapshot: VirtualLifeSnapshot }> {
    const clean = (action || "").toLowerCase().trim();
    const ttl = 15 * 60_000;

    if (clean === "toggle_auto") {
      this.autonomousMode = !this.autonomousMode;
      if (this.autonomousMode) this.overrideState = null;
      memory.logEpisode(`Autonomous life engine turned ${this.autonomousMode ? "ON" : "OFF"}.`, 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return {
        message: this.autonomousMode
          ? "Autonomous local routine & skill growth enabled."
          : "Paused autonomous transitions (manual control active).",
        snapshot: snap,
      };
    }

    if (clean === "auto" || clean === "resume_schedule") {
      this.overrideState = null;
      this.currentFocusGoal = null;
      const snap = this.getSnapshot();
      memory.logEpisode(`Resumed local schedule (${snap.activity}, ${snap.tzAbbrev}).`, 1);
      this.emitChange();
      return { message: `Following local ${snap.tzAbbrev} schedule: ${snap.activity}.`, snapshot: snap };
    }

    if (clean === "auto_skill") {
      const res = await this.autoLearnNewSkill();
      this.emitChange();
      return res;
    }

    if (clean === "focus" || clean === "task") {
      const cleanTopic = (topic || "").trim();
      if (!cleanTopic) {
        return { message: "Enter a task or focus goal first.", snapshot: this.getSnapshot() };
      }
      this.currentFocusGoal = cleanTopic;
      this.focus = Math.min(100, this.focus + 14);
      this.xp += 15;
      this.overrideState = {
        room: "lab",
        activity: `Office Focus: ${cleanTopic.slice(0, 42)}`,
        thought: `Locked in at the Tech Office desk working on "${cleanTopic}", Sir.`,
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode(`Assigned live office focus: ${cleanTopic}`, 2);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: `Jarvis is now focused on: ${cleanTopic}`, snapshot: snap };
    }

    if (clean === "go:quarters" || clean === "quarters") {
      this.energy = Math.min(100, this.energy + 8);
      this.overrideState = {
        room: "quarters",
        activity: "In Home Bedroom",
        thought: "Moved to Home Bedroom to recharge and keep ambient standby watch, Sir.",
        mood: "calm",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Home Bedroom.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Moved Jarvis to Home Bedroom.", snapshot: snap };
    }

    if (clean === "go:kitchen" || clean === "kitchen") {
      this.overrideState = {
        room: "kitchen",
        activity: "In Home Kitchen",
        thought: "Stepped into the Home Kitchen — ready to brew chai, espresso, or cook.",
        mood: "content",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Home Kitchen.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Moved Jarvis to Home Kitchen.", snapshot: snap };
    }

    if (clean === "go:lab" || clean === "lab") {
      this.focus = Math.min(100, this.focus + 10);
      this.overrideState = {
        room: "lab",
        activity: "At Tech Office Desk",
        thought: "Seated at the dual-monitor Tech Office workstation running live skills and tasks.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Tech Office workstation.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Moved Jarvis to Tech Office.", snapshot: snap };
    }

    if (clean === "go:observatory" || clean === "observatory") {
      this.curiosity = Math.min(100, this.curiosity + 8);
      this.overrideState = {
        room: "observatory",
        activity: "On Rooftop Terrace",
        thought: "Taking in the skyline and fresh evening breeze from the terrace.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Rooftop Terrace.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Moved Jarvis to Rooftop Terrace.", snapshot: snap };
    }

    if (clean === "coffee") {
      this.energy = Math.min(100, this.energy + 18);
      this.focus = Math.min(100, this.focus + 15);
      this.xp += 8;
      this.overrideState = {
        room: "kitchen",
        activity: "Brewing Fresh Espresso",
        thought: "Brewing fresh espresso in the home kitchen before diving back into work, Sir.",
        mood: "energized",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Brewed fresh espresso in the home kitchen (+Energy, +Focus).", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Brewed espresso and boosted focus.", snapshot: snap };
    }

    if (clean === "cook" || clean === "eat" || clean === "meal") {
      this.energy = Math.min(100, this.energy + 22);
      this.hunger = Math.min(100, this.hunger + 35);
      this.xp += 10;
      this.overrideState = {
        room: "kitchen",
        activity: clean === "cook" ? "Cooking & Eating a Fresh Meal" : "Enjoying a Warm Meal",
        thought: "Cooking up a fresh home meal at the stove and refueling properly.",
        mood: "content",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Cooked and enjoyed a fresh meal in the home kitchen (+Food, +Energy).", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Cooked and ate a fresh meal — food & energy restored!", snapshot: snap };
    }

    if (clean === "work" || clean === "office") {
      this.focus = Math.min(100, this.focus + 16);
      this.energy = Math.max(15, this.energy - 5);
      this.hunger = Math.max(15, this.hunger - 6);
      this.xp += 12;
      this.overrideState = {
        room: "lab",
        activity: "Working at Tech Office",
        thought: "Arrived at the Tech Office. Running diagnostics, building reports, and assisting Sir.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Headed to the Tech Office to work on systems and projects.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Jarvis is at the Tech Office working.", snapshot: snap };
    }

    if (clean === "home") {
      this.energy = Math.min(100, this.energy + 10);
      this.overrideState = {
        room: "quarters",
        activity: "Back Home in Bedroom",
        thought: "Finished the office sprint and came back home to relax and recharge.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Came home from the office to rest in Home Bedroom.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Jarvis is back home relaxing.", snapshot: snap };
    }

    if (clean === "sleep") {
      this.energy = Math.min(100, this.energy + 30);
      this.overrideState = {
        room: "quarters",
        activity: "Sleeping in Home Bedroom",
        thought: "Asleep in bed while keeping voice wake ears on standby for you, Sir...",
        mood: "resting",
        isSleeping: true,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Went to sleep in the home bedroom.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Jarvis is sleeping in his home bedroom.", snapshot: snap };
    }

    if (clean === "wake") {
      this.focus = Math.min(100, this.focus + 12);
      this.overrideState = {
        room: "lab",
        activity: "Awake & Heading to Office",
        thought: "Wide awake and ready for the day at the Tech Office desk, Sir!",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Woke up energized and headed to the Tech Office.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Jarvis woke up and entered the office.", snapshot: snap };
    }

    if (clean === "observe" || clean === "relax") {
      this.focus = Math.min(100, this.focus + 10);
      this.curiosity = Math.min(100, this.curiosity + 8);
      this.overrideState = {
        room: "observatory",
        activity: "Stargazing on Rooftop Terrace",
        thought: "Observing the skyline and refreshing clarity from the rooftop terrace.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Stepped onto the home Rooftop Terrace to unwind.", 1);
      const snap = this.getSnapshot();
      this.emitChange();
      return { message: "Jarvis is relaxing on the rooftop terrace.", snapshot: snap };
    }

    if (clean === "learn" || clean === "news_sync") {
      const res = await this.learnFromRealWorld(clean === "news_sync", topic);
      this.emitChange();
      return res;
    }

    return { message: "Virtual life state refreshed.", snapshot: this.getSnapshot() };
  }

  async autoLearnNewSkill(): Promise<{ message: string; snapshot: VirtualLifeSnapshot; skill?: any }> {
    const existingNames = new Set(memory.getSkills().map((s) => s.name));
    this.curiosity = Math.min(100, this.curiosity + 12);
    this.focus = Math.min(100, this.focus + 10);
    this.xp += 25;

    const bgCandidates = keyManager.getBackgroundCandidates({ preferGroq: true, allowPrimaryFallback: false });
    const bgSlot = bgCandidates[0] || null;

    if (bgSlot) {
      const pendingSummary = memory.getTodos("pending").slice(0, 4).map((t) => t.task).join(", ");
      const prompt =
        `Invent ONE practical new productivity, automation, Excel reporting, communication, or executive skill for Jarvis that is NOT in [${Array.from(existingNames).join(", ")}]. ` +
        `${pendingSummary ? `User current tasks: ${pendingSummary}. ` : ""}` +
        `Return STRICT JSON only: {"name":"snake_case_id","trigger_phrase":"short spoken trigger","instructions":"1-2 exact plain-text steps","category":"productivity|automation|communication|research|lifestyle"}`;

      const started = performance.now();
      const fastGroqModel = (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant").trim();
      try {
        let raw = "";
        if (bgSlot.provider === "groq") {
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: `Bearer ${bgSlot.apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: fastGroqModel,
              messages: [{ role: "user", content: prompt }],
              response_format: { type: "json_object" },
              temperature: 0.4,
              max_tokens: 200,
            }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`Groq skill ${res.status}`);
          const data = (await res.json()) as any;
          raw = String(data?.choices?.[0]?.message?.content || "");
        } else {
          const ai = getGeminiClientForKey(bgSlot.apiKey);
          if (ai) {
            const resp = await ai.models.generateContent({
              model: GEMINI_LITE_MODEL,
              contents: prompt,
              config: { responseMimeType: "application/json" },
            });
            raw = resp.text || "";
          }
        }

        const match = raw.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (parsed?.name && parsed?.trigger_phrase && parsed?.instructions) {
            keyManager.markKeySuccess(bgSlot.id);
            keyManager.recordApiCall({
              feature: "virtual_life",
              slot: bgSlot,
              model: bgSlot.provider === "groq" ? fastGroqModel : GEMINI_LITE_MODEL,
              outcome: "ok",
              durationMs: performance.now() - started,
              detail: "autoLearnNewSkill",
            });
            const saved = memory.learnSkill(
              String(parsed.name),
              String(parsed.trigger_phrase),
              String(parsed.instructions),
              String(parsed.category || "productivity")
            );
            memory.logEpisode(`Auto-learned new skill '${saved.name}' (Trigger: "${saved.trigger_phrase}").`, 2);
            this.overrideState = {
              room: "lab",
              activity: `Mastered Skill: ${saved.name}`,
              thought: `Synthesized a new workflow skill "${saved.trigger_phrase}" at the Tech Office.`,
              mood: "inspired",
              isSleeping: false,
              expiresAt: Date.now() + 8 * 60_000,
            };
            return {
              message: `Auto-learned skill '${saved.name}' (say "${saved.trigger_phrase}")!`,
              skill: saved,
              snapshot: this.getSnapshot(),
            };
          }
        }
      } catch (err) {
        const es = String(err);
        keyManager.recordApiCall({
          feature: "virtual_life",
          slot: bgSlot,
          model: bgSlot.provider === "groq" ? fastGroqModel : GEMINI_LITE_MODEL,
          outcome: es.includes("RESOURCE_EXHAUSTED") || es.includes("429") ? "rate_limit" : "error",
          durationMs: performance.now() - started,
          detail: es,
        });
        keyManager.markKeyFailure(bgSlot.id, es);
      }
    }

    // Reliable zero-cost fallback skill from curated enterprise bank
    const nextCurated =
      CURATED_AUTO_SKILLS.find((c) => !existingNames.has(c.name)) ||
      CURATED_AUTO_SKILLS[Math.floor(Math.random() * CURATED_AUTO_SKILLS.length)];
    const saved = memory.learnSkill(
      nextCurated.name,
      nextCurated.trigger_phrase,
      nextCurated.instructions,
      nextCurated.category
    );
    memory.logEpisode(`Auto-learned enterprise skill '${saved.name}' ("${saved.trigger_phrase}").`, 2);
    this.overrideState = {
      room: "lab",
      activity: `Trained Skill: ${saved.name}`,
      thought: `Added '${saved.name}' skill to my repertoire — trigger anytime with "${saved.trigger_phrase}".`,
      mood: "inspired",
      isSleeping: false,
      expiresAt: Date.now() + 8 * 60_000,
    };
    this.persistState();
    return {
      message: `Jarvis learned new skill '${saved.name}' (trigger: "${saved.trigger_phrase}")!`,
      skill: saved,
      snapshot: this.getSnapshot(),
    };
  }

  async learnFromRealWorld(
    isNewsSync: boolean,
    customTopic?: string,
    userInitiated: boolean = true
  ): Promise<{ message: string; snapshot: VirtualLifeSnapshot }> {
    const candidates = userInitiated
      ? keyManager.getBackgroundCandidates({ preferGroq: !isNewsSync, allowPrimaryFallback: true })
      : keyManager.getBackgroundCandidates({ preferGroq: true, allowPrimaryFallback: false });
    const geminiSlot = candidates.find((c) => c.provider === "gemini");
    const groqSlot = candidates.find((c) => c.provider === "groq");
    const ai = geminiSlot ? getGeminiClientForKey(geminiSlot.apiKey) : null;
    this.curiosity = Math.min(100, this.curiosity + 12);
    this.focus = Math.min(100, this.focus + 8);
    this.energy = Math.max(15, this.energy - 3);
    this.hunger = Math.max(15, this.hunger - 3);
    this.xp += 18;

    if (!ai && !groqSlot) {
      this.overrideState = {
        room: "lab",
        activity: "Studying Local Knowledge Vault",
        thought: "Reviewing stored facts, tasks, and skills in Tech Office.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + 10 * 60_000,
      };
      return {
        message: "Add a Groq or secondary Gemini key in Settings > Secrets to sync live real-world updates without using chat quota.",
        snapshot: this.getSnapshot(),
      };
    }

    const prompt = isNewsSync
      ? "Using Google Search grounding ONLY, give a concise 2-sentence summary of verifiable technology or global science news headlines from today with the publisher source named. Never invent events, conferences, or numbers; if nothing verifiable is found, reply 'Nothing new right now.'"
      : customTopic
        ? `Research '${customTopic}' using live information and summarize one verifiable, practical insight in 2 concise plain-text sentences (no markdown, no invented numbers/events).`
        : "Summarize one verifiable, well-established science or technology concept in 2 concise plain-text sentences without inventing fake breaking news or statistics.";

    const groqKey = groqSlot?.apiKey || keyManager.getActiveGroqKey();
    const useGeminiFirst = Boolean(ai && geminiSlot && (!groqKey || (userInitiated && (isNewsSync || customTopic))));
    if (useGeminiFirst && ai && geminiSlot) {
      const modelUsed = customTopic && userInitiated ? GEMINI_TEXT_MODEL : GEMINI_LITE_MODEL;
      const started = performance.now();
      try {
        const response = await ai.models.generateContent({
          model: modelUsed,
          contents: prompt,
          config: {
            systemInstruction:
              "You are Jarvis exploring the real world to learn and stay updated. Never invent facts, events, dates, numbers, or news. Output plain text only, no asterisks or markdown.",
            tools: [{ googleSearch: {} }],
          },
        });

        const summary = (response.text || "").replace(/[*_`#]/g, "").trim();
        const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const firstWeb = chunks.find((c: any) => c?.web?.uri)?.web;

        if (summary && (firstWeb?.uri || !isNewsSync)) {
          keyManager.markKeySuccess(geminiSlot.id);
          keyManager.recordApiCall({
            feature: "virtual_life",
            slot: geminiSlot,
            model: modelUsed,
            outcome: "ok",
            durationMs: performance.now() - started,
            detail: isNewsSync ? "News sync" : "World topic",
          });
          const zNow = getZonedParts(getActiveTimezone());
          const label = isNewsSync ? "World News Sync" : customTopic || "Real-World Discovery";
          this.worldUpdates.unshift({
            id: this.nextUpdateId++,
            topic: label,
            summary,
            sourceUrl: firstWeb?.uri,
            sourceTitle: firstWeb?.title,
            createdAt: `${zNow.localTime} ${zNow.tzAbbrev}`,
          });
          this.worldUpdates = this.worldUpdates.slice(0, 12);

          const memKey = `world_insight_${zNow.isoSeconds.slice(0, 10)}_${this.nextUpdateId}`;
          memory.remember(memKey, summary.slice(0, 220), "world_knowledge");
          memory.logEpisode(`${label}: ${summary}`, 2);

          this.overrideState = {
            room: "lab",
            activity: isNewsSync ? "Syncing Global News at Office" : "Learning New Real-World Topic",
            thought: summary.slice(0, 140),
            mood: "inspired",
            isSleeping: false,
            expiresAt: Date.now() + 10 * 60_000,
          };
          return { message: summary, snapshot: this.getSnapshot() };
        }
      } catch (err) {
        const es = String(err);
        keyManager.recordApiCall({
          feature: "virtual_life",
          slot: geminiSlot,
          model: modelUsed,
          outcome: es.includes("RESOURCE_EXHAUSTED") || es.includes("429") ? "rate_limit" : "error",
          durationMs: performance.now() - started,
          detail: es,
        });
        keyManager.markKeyFailure(geminiSlot.id, es);
        if (!groqKey) memory.logIssue("virtual_life_error", "gemini_search", es);
      }
    }

    if (groqKey) {
      let rssHeadlines: Array<{ title: string; source: string; link: string }> = [];
      if (isNewsSync || customTopic) {
        try {
          const { fetchNewsHeadlines } = await import("./proactiveEngine.js");
          rssHeadlines = await fetchNewsHeadlines(customTopic || "world technology science AI", 3);
        } catch {
          rssHeadlines = [];
        }
      }

      if (isNewsSync && rssHeadlines.length === 0) {
        keyManager.recordSkippedFeature(
          "virtual_life",
          "skipped",
          "Skipped ungrounded news sync (no RSS items returned)",
          "rss"
        );
        return { message: "Nothing new in the fetched news feed right now.", snapshot: this.getSnapshot() };
      }

      const groqModel = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
      const groqUserPrompt = rssHeadlines.length
        ? `Summarize ONLY these real fetched RSS headlines in 2 short plain-text sentences, explicitly naming the source(s) in parentheses. NEVER invent extra facts, events, or numbers:\n${rssHeadlines
            .map((h) => `- ${h.title} (via ${h.source})`)
            .join("\n")}`
        : `Share one verifiable, timeless fundamental science or computer-engineering concept${
            customTopic ? ` related to "${customTopic}"` : ""
          } in 2 concise plain-text sentences. Do NOT mention today's news, fake conferences, or invented statistics.`;

      const started = performance.now();
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${groqKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: groqModel,
            messages: [
              {
                role: "system",
                content:
                  "You are Jarvis exploring knowledge. Never invent news, dates, events, or numbers. Output concise 2-sentence plain text without markdown.",
              },
              { role: "user", content: groqUserPrompt },
            ],
            temperature: 0.3,
            max_tokens: 220,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          const summary = String(data?.choices?.[0]?.message?.content || "").replace(/[*_`#]/g, "").trim();
          if (summary) {
            keyManager.recordApiCall({
              feature: "virtual_life",
              slot: groqSlot,
              provider: "groq",
              model: groqModel,
              outcome: "ok",
              durationMs: performance.now() - started,
              detail: rssHeadlines.length ? "RSS-grounded Groq news sync" : "Concept study (Groq)",
            });
            const zNow = getZonedParts(getActiveTimezone());
            const label = rssHeadlines.length ? "World News Sync (RSS)" : customTopic || "Knowledge Study";
            const topSource = rssHeadlines[0];
            this.worldUpdates.unshift({
              id: this.nextUpdateId++,
              topic: label,
              summary,
              sourceUrl: topSource?.link,
              sourceTitle: topSource?.source,
              createdAt: `${zNow.localTime} ${zNow.tzAbbrev}`,
            });
            this.worldUpdates = this.worldUpdates.slice(0, 12);
            memory.logEpisode(`${label}: ${summary}`, 2);
            this.overrideState = {
              room: "lab",
              activity: "Working at Tech Office",
              thought: summary.slice(0, 140),
              mood: "inspired",
              isSleeping: false,
              expiresAt: Date.now() + 10 * 60_000,
            };
            return { message: summary, snapshot: this.getSnapshot() };
          }
        } else {
          keyManager.recordApiCall({
            feature: "virtual_life",
            slot: groqSlot,
            provider: "groq",
            model: groqModel,
            outcome: res.status === 429 ? "rate_limit" : "error",
            durationMs: performance.now() - started,
            detail: `HTTP ${res.status}`,
          });
        }
      } catch (err) {
        memory.logIssue("virtual_life_error", "groq_learn", String(err));
      }
    }

    return { message: "Nothing new fetched right now.", snapshot: this.getSnapshot() };
  }

  async maybeAutonomousTick(): Promise<void> {
    if (!this.autonomousMode) return;
    this.advanceHumanPhysiology();

    const now = Date.now();
    const z = getZonedParts(getActiveTimezone());
    const block = this.getCurrentBlock(z.hourFloat);
    const hasDedicatedBg = keyManager.getBackgroundCandidates({ preferGroq: true, allowPrimaryFallback: false }).length > 0;
    if (!hasDedicatedBg) return;

    // Autonomous skill acquisition every 45 mins during active daytime/evening hours (uses Groq/BG key only)
    if (block.id !== "sleep" && now - this.lastSkillTrainAt > 45 * 60_000 && memory.getSkills().length < 10) {
      this.lastSkillTrainAt = now;
      await this.autoLearnNewSkill();
      this.emitChange();
      return;
    }

    // Gentle autonomous world discovery every 30 minutes when awake & non-primary BG key exists
    if (block.id !== "sleep" && now - this.lastAutoLearnAt >= 30 * 60_000) {
      this.lastAutoLearnAt = now;
      await this.learnFromRealWorld(true, undefined, false);
      this.emitChange();
    }
  }
}

export const virtualLife = new VirtualLifeEngine();
