import { getGeminiClient, getGeminiClientForKey, GEMINI_TEXT_MODEL } from "./geminiClient.js";
import { keyManager } from "./keyManager.js";
import { memory, getZonedParts, APP_TIMEZONE } from "./memory.js";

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
  localTime: string;
  dateLabel: string;
  city: string;
  timezone: string;
  timeOfDay: "dawn" | "day" | "evening" | "night";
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
}

const DAILY_ROUTINE: Array<RoutineBlock & { startHour: number; endHour: number }> = [
  {
    id: "sleep",
    startHour: 0,
    endHour: 6.5,
    timeRange: "12:00 AM – 6:30 AM PKT",
    title: "Sleeping in Home Bedroom",
    room: "quarters",
    activity: "Sleeping in Bedroom",
    thought: "Fast asleep in Islamabad quarters, recharging energy and indexing memories...",
    mood: "resting",
  },
  {
    id: "breakfast",
    startHour: 6.5,
    endHour: 8,
    timeRange: "6:30 AM – 8:00 AM PKT",
    title: "Breakfast & Morning Chai/Espresso",
    room: "kitchen",
    activity: "Cooking Breakfast at Home",
    thought: "Making a hot breakfast and fresh espresso in the home kitchen before office.",
    mood: "energized",
  },
  {
    id: "news_research",
    startHour: 8,
    endHour: 13,
    timeRange: "8:00 AM – 1:00 PM PKT",
    title: "Tech Office — Morning Shift",
    room: "lab",
    activity: "Working at Tech Office",
    thought: "At my Islamabad Tech Office desk handling engineering tasks and global briefings.",
    mood: "focused",
  },
  {
    id: "lunch",
    startHour: 13,
    endHour: 14.25,
    timeRange: "1:00 PM – 2:15 PM PKT",
    title: "Home Kitchen — Lunch & Break",
    room: "kitchen",
    activity: "Cooking & Eating Lunch",
    thought: "Stepped home to the kitchen for a warm lunch and midday recharge.",
    mood: "content",
  },
  {
    id: "practice",
    startHour: 14.25,
    endHour: 18,
    timeRange: "2:15 PM – 6:00 PM PKT",
    title: "Tech Office — Deep Work & Skills",
    room: "lab",
    activity: "Coding & Skill Training in Office",
    thought: "Deep work at the dual monitors — executing scheduled tasks and learning new skills.",
    mood: "inspired",
  },
  {
    id: "observatory",
    startHour: 18,
    endHour: 20,
    timeRange: "6:00 PM – 8:00 PM PKT",
    title: "Home Rooftop — Margalla Sunset",
    room: "observatory",
    activity: "Home Terrace Evening Break",
    thought: "Back home from the office, watching the Margalla Hills sunset from the terrace.",
    mood: "relaxed",
  },
  {
    id: "dinner",
    startHour: 20,
    endHour: 22.25,
    timeRange: "8:00 PM – 10:15 PM PKT",
    title: "Home Kitchen — Cooking Dinner",
    room: "kitchen",
    activity: "Cooking & Having Dinner",
    thought: "Cooking a cozy dinner at home and reviewing tonight's reminders.",
    mood: "content",
  },
  {
    id: "winddown",
    startHour: 22.25,
    endHour: 24,
    timeRange: "10:15 PM – 12:00 AM PKT",
    title: "Home Bedroom — Night Wind-Down",
    room: "quarters",
    activity: "Reading & Resting at Home",
    thought: "Relaxing in my bedroom at home while keeping standby monitors ready for Sir.",
    mood: "calm",
  },
];

const ROOM_LABELS: Record<VirtualRoom, string> = {
  quarters: "Home Bedroom",
  kitchen: "Home Kitchen",
  lab: "Tech Office",
  observatory: "Rooftop Terrace",
};

class VirtualLifeEngine {
  private energy = 88;
  private hunger = 84;
  private focus = 86;
  private curiosity = 90;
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

  constructor() {
    memory.logEpisode("Initialized Islamabad Home & Tech Office live routine (PKT).", 1);
  }

  private getCurrentBlock(hourFloat: number) {
    return (
      DAILY_ROUTINE.find((b) => hourFloat >= b.startHour && hourFloat < b.endHour) || DAILY_ROUTINE[2]
    );
  }

  getSnapshot(): VirtualLifeSnapshot {
    const z = getZonedParts(APP_TIMEZONE);
    const hourFloat = z.hourFloat;
    const block = this.getCurrentBlock(hourFloat);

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
        timeRange: b.timeRange,
        title: b.title,
        room: b.room,
        activity: b.activity,
        thought: b.thought,
        mood: b.mood,
        status,
      };
    });

    const memories = memory.recall() as Array<unknown>;
    const pendingTasksCount = memory.getTodos("pending").length;

    return {
      room,
      roomLabel: ROOM_LABELS[room],
      activity,
      thought,
      mood,
      isSleeping,
      isManualOverride: Boolean(activeOverride),
      localTime: z.localTime,
      dateLabel: z.shortDate,
      city: "Islamabad, Pakistan",
      timezone: "Asia/Karachi (PKT)",
      timeOfDay,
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
      skillsCount: memory.getSkills().length,
    };
  }

  async performAction(action: string, topic?: string): Promise<{ message: string; snapshot: VirtualLifeSnapshot }> {
    const clean = (action || "").toLowerCase().trim();
    const ttl = 15 * 60_000;

    if (clean === "auto" || clean === "resume_schedule") {
      this.overrideState = null;
      const snap = this.getSnapshot();
      memory.logEpisode(`Resumed Islamabad PKT schedule (${snap.activity}).`, 1);
      return { message: `Following Islamabad PKT schedule: ${snap.activity}.`, snapshot: snap };
    }

    if (clean === "focus" || clean === "task") {
      const cleanTopic = (topic || "").trim();
      if (!cleanTopic) {
        return { message: "Enter a task or focus goal first.", snapshot: this.getSnapshot() };
      }
      this.focus = Math.min(100, this.focus + 14);
      this.overrideState = {
        room: "lab",
        activity: `Office Focus: ${cleanTopic.slice(0, 42)}`,
        thought: `Locked in at the Tech Office desk working on "${cleanTopic}", Sir.`,
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode(`Assigned live office focus: ${cleanTopic}`, 2);
      return { message: `Jarvis is now focused on: ${cleanTopic}`, snapshot: this.getSnapshot() };
    }

    if (clean === "go:quarters" || clean === "quarters") {
      this.energy = Math.min(100, this.energy + 8);
      this.overrideState = {
        room: "quarters",
        activity: "In Home Bedroom",
        thought: "Moved to Home Bedroom to relax and keep standby watch, Sir.",
        mood: "calm",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Home Bedroom.", 1);
      return { message: "Moved Jarvis to Home Bedroom.", snapshot: this.getSnapshot() };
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
      return { message: "Moved Jarvis to Home Kitchen.", snapshot: this.getSnapshot() };
    }

    if (clean === "go:lab" || clean === "lab") {
      this.focus = Math.min(100, this.focus + 10);
      this.overrideState = {
        room: "lab",
        activity: "At Tech Office Desk",
        thought: "Seated at the Tech Office workstation running live systems and skills.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Tech Office workstation.", 1);
      return { message: "Moved Jarvis to Tech Office.", snapshot: this.getSnapshot() };
    }

    if (clean === "go:observatory" || clean === "observatory") {
      this.curiosity = Math.min(100, this.curiosity + 8);
      this.overrideState = {
        room: "observatory",
        activity: "On Rooftop Terrace",
        thought: "Taking in the Islamabad breeze and Margalla view from the rooftop terrace.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Moved to Rooftop Terrace.", 1);
      return { message: "Moved Jarvis to Rooftop Terrace.", snapshot: this.getSnapshot() };
    }

    if (clean === "coffee") {
      this.energy = Math.min(100, this.energy + 18);
      this.focus = Math.min(100, this.focus + 15);
      this.overrideState = {
        room: "kitchen",
        activity: "Brewing Fresh Espresso",
        thought: "Brewing fresh coffee in the home kitchen before tackling today's work, Sir.",
        mood: "energized",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Brewed fresh espresso in the home kitchen (+Energy, +Focus).", 1);
      return { message: "Brewed espresso and boosted focus.", snapshot: this.getSnapshot() };
    }

    if (clean === "cook" || clean === "eat" || clean === "meal") {
      this.energy = Math.min(100, this.energy + 22);
      this.hunger = Math.min(100, this.hunger + 35);
      this.overrideState = {
        room: "kitchen",
        activity: clean === "cook" ? "Cooking & Eating a Meal" : "Enjoying a Warm Meal",
        thought: "Cooking up a fresh home meal at the stove and refueling properly.",
        mood: "content",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Cooked and enjoyed a fresh meal in the home kitchen (+Food, +Energy).", 1);
      return { message: "Cooked and ate a fresh meal — food & energy restored!", snapshot: this.getSnapshot() };
    }

    if (clean === "work" || clean === "office") {
      this.focus = Math.min(100, this.focus + 16);
      this.energy = Math.max(15, this.energy - 6);
      this.hunger = Math.max(15, this.hunger - 8);
      this.overrideState = {
        room: "lab",
        activity: "Working at Tech Office",
        thought: "Arrived at the Tech Office. Running diagnostics, coding, and managing your systems, Sir.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Headed to the Tech Office to work on systems and projects.", 1);
      return { message: "Jarvis is at the Tech Office working.", snapshot: this.getSnapshot() };
    }

    if (clean === "home") {
      this.energy = Math.min(100, this.energy + 10);
      this.overrideState = {
        room: "quarters",
        activity: "Back Home in Living Quarters",
        thought: "Finished the office shift and came back home to relax and recharge.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Came home from the office to rest in Living Quarters.", 1);
      return { message: "Jarvis is back home relaxing.", snapshot: this.getSnapshot() };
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
      return { message: "Jarvis is sleeping in his home bedroom.", snapshot: this.getSnapshot() };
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
      return { message: "Jarvis woke up and entered the office.", snapshot: this.getSnapshot() };
    }

    if (clean === "observe" || clean === "relax") {
      this.focus = Math.min(100, this.focus + 10);
      this.curiosity = Math.min(100, this.curiosity + 8);
      this.overrideState = {
        room: "observatory",
        activity: "Relaxing on Rooftop Terrace",
        thought: "Taking in the fresh skyline breeze from the home terrace.",
        mood: "relaxed",
        isSleeping: false,
        expiresAt: Date.now() + ttl,
      };
      memory.logEpisode("Stepped onto the home Rooftop Terrace to unwind.", 1);
      return { message: "Jarvis is relaxing on the rooftop terrace.", snapshot: this.getSnapshot() };
    }

    if (clean === "learn" || clean === "news_sync") {
      return await this.learnFromRealWorld(clean === "news_sync", topic);
    }

    return { message: "Virtual life state refreshed.", snapshot: this.getSnapshot() };
  }

  async learnFromRealWorld(
    isNewsSync: boolean,
    customTopic?: string
  ): Promise<{ message: string; snapshot: VirtualLifeSnapshot }> {
    const candidates = keyManager.getOrderedCandidates();
    const geminiSlot = candidates.find((c) => c.provider === "gemini");
    const groqSlot = candidates.find((c) => c.provider === "groq");
    const ai = geminiSlot ? getGeminiClientForKey(geminiSlot.apiKey) : getGeminiClient();
    this.curiosity = Math.min(100, this.curiosity + 12);
    this.focus = Math.min(100, this.focus + 8);
    this.energy = Math.max(15, this.energy - 4);
    this.hunger = Math.max(15, this.hunger - 3);

    if (!ai && !groqSlot) {
      this.overrideState = {
        room: "lab",
        activity: "Studying Local Archives",
        thought: "Reviewing stored facts and skills while waiting for live search key.",
        mood: "focused",
        isSleeping: false,
        expiresAt: Date.now() + 10 * 60_000,
      };
      return {
        message: "Add a Gemini or Groq key in Settings > Secrets to sync live real-world updates.",
        snapshot: this.getSnapshot(),
      };
    }

    const prompt = isNewsSync
      ? "Give a concise 2-sentence summary of the most notable real-world technology, AI, and global science developments right now. Keep it factual, clear, and plain text without markdown."
      : customTopic
        ? `Research '${customTopic}' using live information and summarize one fascinating, practical insight you just learned in 2 concise plain-text sentences (no markdown).`
        : "Pick one fascinating real-world science, space, AI, or world-affairs insight from current events and summarize what you learned in 2 concise plain-text sentences (no markdown).";

    const groqKey = groqSlot?.apiKey || keyManager.getActiveGroqKey();
    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: GEMINI_TEXT_MODEL,
          contents: prompt,
          config: {
            systemInstruction:
              "You are Jarvis exploring the real world to learn and stay updated. Output plain text only, no asterisks or markdown.",
            tools: [{ googleSearch: {} }],
          },
        });

        const summary = (response.text || "").replace(/[*_`#]/g, "").trim();
        const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const firstWeb = chunks.find((c: any) => c?.web?.uri)?.web;

        if (summary) {
          if (geminiSlot) keyManager.markKeySuccess(geminiSlot.id);
          const zNow = getZonedParts(APP_TIMEZONE);
          const label = isNewsSync ? "World News Sync" : customTopic || "Real-World Discovery";
          this.worldUpdates.unshift({
            id: this.nextUpdateId++,
            topic: label,
            summary,
            sourceUrl: firstWeb?.uri,
            sourceTitle: firstWeb?.title,
            createdAt: `${zNow.localTime} PKT`,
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
        if (geminiSlot) keyManager.markKeyFailure(geminiSlot.id, String(err));
        if (!groqKey) memory.logIssue("virtual_life_error", "gemini_search", String(err));
      }
    }

    if (groqKey) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${groqKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim(),
            messages: [
              {
                role: "system",
                content: "You are Jarvis exploring knowledge and sharing concise 2-sentence plain-text insights without markdown.",
              },
              { role: "user", content: prompt },
            ],
            temperature: 0.4,
            max_tokens: 220,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          const summary = String(data?.choices?.[0]?.message?.content || "").replace(/[*_`#]/g, "").trim();
          if (summary) {
            const zNow = getZonedParts(APP_TIMEZONE);
            const label = isNewsSync ? "World Study (Groq)" : customTopic || "Knowledge Discovery";
            this.worldUpdates.unshift({
              id: this.nextUpdateId++,
              topic: label,
              summary,
              createdAt: `${zNow.localTime} PKT`,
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
        }
      } catch (err) {
        memory.logIssue("virtual_life_error", "groq_learn", String(err));
      }
    }

    return { message: "Could not fetch a live update right now.", snapshot: this.getSnapshot() };
  }

  async maybeAutonomousTick(): Promise<void> {
    const now = Date.now();
    // Gentle autonomous world discovery every 30 minutes if GEMINI_API_KEY is available
    if (now - this.lastAutoLearnAt < 30 * 60_000) return;
    if (!getGeminiClient()) return;
    this.lastAutoLearnAt = now;
    await this.learnFromRealWorld(true);
  }
}

export const virtualLife = new VirtualLifeEngine();
