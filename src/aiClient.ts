import { Content, ThinkingLevel } from "@google/genai";
import { getGeminiClient, getGeminiClientForKey, GEMINI_TEXT_MODEL, GEMINI_LITE_MODEL } from "./geminiClient.js";
import { keyManager, ApiKeySlot } from "./keyManager.js";
import { memory, getZonedParts, APP_TIMEZONE } from "./memory.js";
import { FUNCS, GEMINI_TOOL_DECLARATIONS, TOOL_DEFINITIONS, ToolContext, executePendingAction } from "./tools.js";
import { virtualLife } from "./virtualLife.js";
import { desktopAgentHub } from "./desktopAgentHub.js";
import { visionEngine } from "./visionEngine.js";
import { getActiveWorkspaceToken } from "./workspaceService.js";

const SENTENCE_END = /([.!?؛؟۔]\s+)/;
const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const MAX_HISTORY = 14;
const MAX_TOOL_ROUNDS = 3;

// Strict unambiguous Roman Urdu vocabulary (never include common English words like main/me/or/ha)
const ROMAN_URDU_WORDS = new Set([
  "aap", "kaise", "kese", "kesy", "kaisa", "kaisi", "kya", "hain", "hai", "hei",
  "nahin", "nahi", "nhi", "haan", "theek", "thk", "kahan", "kyun", "kyn", "kab",
  "mein", "mujhe", "mujy", "mera", "meri", "mere", "mery", "apna", "apni", "hum",
  "yeh", "woh", "abhi", "pehle", "baad", "saath", "sath", "karna", "krna", "kro",
  "karo", "krdo", "kardo", "kare", "karu", "kahu", "sakta", "skta", "batao", "btao",
  "kaho", "bolo", "sunao", "dikhao", "chalao", "lagao", "kholo", "kuch", "koun",
  "kaun", "kia", "kitna", "kitni", "bhej", "bhejo", "likho", "yaad", "bhai", "bahi",
  "yaar", "chaho", "chahta", "madad", "tumhe", "tumy", "mausam", "raha", "rahi",
  "rha", "rhi", "acha", "accha", "bohat", "bahut", "bht", "zara", "zaroor",
  "shukriya", "hoon", "baat", "isko", "usko", "uska", "uski", "unka", "gaya",
  "gayi", "puchu", "pooch", "kehta", "kaha", "assalamualaikum", "salam", "ruko", "suno",
]);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasPhrase(clean: string, phrases: string[]): boolean {
  return phrases.some((p) => new RegExp(`\\b${escapeRegex(p)}\\b`).test(clean));
}

function msgLanguage(msg: string): string {
  return ARABIC_SCRIPT.test(msg) ? "ur" : "en";
}

export interface StreamChunk {
  sentence: string;
  sentiment: string;
  action: string;
  language: string;
  open_url?: string | null;
  native_url?: string | null;
  file_created?: Record<string, any> | null;
  active_key?: string | null;
  extracted_text?: string | null;
  vision_mode?: string | null;
  done: boolean;
}

export class JarvisAI {
  private groqModel: string;
  private groqFastModel: string;
  private preferredLanguage: string | null = null;
  private history: Array<{ role: "user" | "assistant"; content: string }> = [];

  constructor() {
    this.groqModel = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
    this.groqFastModel = (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant").trim();
  }

  getPreferredLanguage(): string | null {
    return this.preferredLanguage;
  }

  setPreferredLanguage(lang: string | null): void {
    this.preferredLanguage = lang === "en" || lang === "ur" || lang === "mix" ? lang : null;
  }

  private getGroqKey(): string {
    return keyManager.getActiveGroqKey();
  }

  detectInputLanguage(userMessage: string): string {
    const urduChars = (userMessage.match(new RegExp(ARABIC_SCRIPT.source, "g")) || []).length;
    const latinWords = userMessage.toLowerCase().match(/\b[a-z]+\b/g) || [];

    if (urduChars > 0 && latinWords.length >= 3) return "mix";
    if (urduChars > 0) return "ur";
    if (latinWords.length) {
      const matched = latinWords.filter((w) => ROMAN_URDU_WORDS.has(w)).length;
      if (matched >= 2) return "mix";
    }
    return "en";
  }

  private async getSystemPrompt(
    language: string = "en",
    isMobile: boolean = false,
    query: string = ""
  ): Promise<string> {
    let memoryContext = "";
    try {
      memoryContext = await memory.getSystemPromptContextWithRag(query);
    } catch {
      memoryContext = "";
    }
    const z = getZonedParts(APP_TIMEZONE);
    const nowStr = `${z.weekday}, ${z.shortDate} ${z.localTime} PKT (Islamabad, Pakistan)`;
    const life = virtualLife.getSnapshot();

    let langInstruction: string;
    if (language === "ur") {
      langInstruction =
        "LANGUAGE RULE (STRICT): Reply 100% in warm, natural, everyday Pakistani Urdu script (اردو). " +
        "Do NOT switch to English unless reciting an exact proper noun. Address the user as 'سر' or 'جناب'. Write your name as 'جاروس' (NEVER J.A.R.V.I.S).";
    } else if (language === "mix") {
      langInstruction =
        "LANGUAGE RULE (STRICT): The user spoke in Roman Urdu / Urdu-English mix. " +
        "Reply in warm, natural, conversational Pakistani Urdu script (اردو) so pronunciation is authentic Pakistani Urdu — " +
        "NEVER output Roman Urdu in Latin letters and NEVER write J.A.R.V.I.S with dots. Address the user as 'سر'.";
    } else {
      langInstruction =
        "LANGUAGE RULE (STRICT): Reply 100% in crisp, witty British English ASCII prose like Tony Stark's Jarvis. " +
        "NEVER switch to Urdu, Arabic, or Hindi characters or insert Urdu words unless explicitly asked. Always write 'Jarvis', NEVER 'J.A.R.V.I.S.' with dots. Address the user as 'Sir'.";
    }

    const agent = desktopAgentHub.getAgentInfo();
    const agentLine = agent
      ? `Local Desktop PC Agent: ONLINE (${agent.deviceName}, ${agent.platform}) — real PC apps, Documents files, shell, volume/brightness, screenshot, clipboard & GUI automation ready.`
      : "Local Desktop PC Agent: OFFLINE (can still generate Excel/Documents for download & open Chrome web apps; guide user to PC Agent modal to link real PC).";

    const wsTokenActive = Boolean(getActiveWorkspaceToken());
    const waCloudActive = Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

    return `You are Jarvis, a sharp, loyal, intelligent male AI assistant inspired by Iron Man, built by Zain Ahmad.
Current Islamabad, Pakistan time: ${nowStr}
Client device: ${isMobile ? "Mobile Phone (native mobile apps enabled: whatsapp://, vnd.youtube://, instagram://)" : "Desktop Chrome Browser (web apps enabled: https://web.whatsapp.com/, https://sheets.new, https://docs.new)"}
${agentLine}
Google Workspace (Calendar/Gmail/Drive): ${wsTokenActive ? "SIGNED IN (live Calendar, Gmail & Drive tools ready)" : "NOT SIGNED IN (prompt user to click 'Sign in with Google' if they request personal Calendar/Gmail/Drive data)"}.
WhatsApp Delivery Mode: ${waCloudActive ? "Meta WhatsApp Cloud API + free Chrome/mobile fallback (confirmation required)" : "Free Chrome Web / Mobile App deep link (confirmation required)"}.
Jarvis Virtual Life right now: Lvl ${life.level} (${life.xp} XP) | ${life.activity} in ${life.roomLabel} | Mood: ${life.mood} | Energy: ${life.vitals.energy}% | Auto-Life: ${life.autonomousMode ? "ON" : "PAUSED"} | Pending Tasks: ${life.pendingTasksCount}.

PERSISTENT MEMORY, CONTACTS & VIRTUAL LIFE JOURNAL:
${memoryContext}

RULES:
1. DIRECT & RELEVANT ANSWERS: Answer the exact question asked accurately and concisely. Never invent unrelated questions or off-topic tangents.
2. USE TOOLS & LIVE SEARCH IMMEDIATELY:
   - Multi-Step Goal Execution: When asked to complete a multi-part workflow (e.g. gather briefing/calendar/emails + create Excel report or coordinate multiple tools), use run_agent_plan (Plan -> Execute -> Verify -> Report).
   - Proactive Intelligence & Watchers: Use morning_briefing (includes weather, tasks, news, Calendar, pattern insights) and manage_monitor (add/list/check/delete watchers or analyze habit patterns).
   - Google Workspace: workspace_calendar (read upcoming events; creating/deleting events requires Sir confirmation), workspace_gmail (list & summarize inbox), workspace_drive (search/list/read Drive files).
   - PC Files & Excel Automation: Whenever asked to open PC / create an Excel file / spreadsheet / report or save in Documents folder, IMMEDIATELY call create_excel_file (or create_document_file for CSV/MD/TXT/JSON) with structured headers and rows. NEVER refuse saying you cannot access the PC.
   - Real Local PC Control (via Local Desktop Agent): pc_app_control, pc_file_action, pc_run_shell, pc_system_control, pc_input_automate (confirmation-gated typing/clicking).
   - Tasks/reminders: add_todo, get_todo, complete_todo, get_task_report
   - Calls & Messaging: call_contact, send_whatsapp, send_social_message, send_email (prepare via tool and ask confirmation before executing)
   - Apps/Media: open_platform, play_music
   - Virtual Life & Skills: virtual_life_action, learn_skill
   - Contacts/Memory: save_contact, get_contact, remember, recall, search_memory
   - Vision & Screen Awareness: analyze_screen_vision. Never guess what is on screen — use analyze_screen_vision or inspect attached visual frame.
   - Weather & Real-world current info/news/facts: get_weather or Google Search grounding automatically.
3. RESPONSE LENGTH: Keep casual chat to 1-2 crisp sentences. Give clear 2-4 sentence answers for facts, vision descriptions, debugging, briefings, Workspace summaries, or reports.
4. ${langInstruction}
5. NO MARKDOWN OR EMOJIS: Never output *, #, ---, bullet lists, or emojis. Plain spoken prose only.`;
  }

  private async checkPendingConfirmation(
    userText: string,
    isMobile: boolean = false,
    workspaceToken?: string | null
  ): Promise<[string, string, string | null, string | null] | null> {
    const pending = memory.getLatestPendingAction();
    if (!pending) return null;

    const clean = userText.toLowerCase().replace(/[^\w\s\u0600-\u06FF]/g, "").trim();
    const words = clean.split(/\s+/).filter(Boolean);
    if (!clean || words.length > 5) return null;

    const confirmWords = new Set([
      "yes", "haan", "han", "kar do", "karo", "bhej do", "send", "send it",
      "confirm", "proceed", "sure", "yup", "ok", "okay", "theek hai", "ji", "go ahead",
      "haan send kar do", "ok send", "ok send it", "ok kar do", "ok bhej do",
      "ہاں", "جی", "ٹھیک ہے", "بھیج دو", "کر دو", "کرو",
    ]);
    const cancelWords = new Set([
      "no", "nahin", "nahi", "na", "mat bhejo", "cancel", "stop", "rehne do", "dont",
      "abort", "chhoro", "نہیں", "رہنے دو", "منسوخ", "مت بھیجو",
    ]);

    if (confirmWords.has(clean) || ["yes", "haan", "confirm"].includes(words[0])) {
      const res = await executePendingAction(pending.id, true, isMobile, workspaceToken);
      return [res.message || "Done, Sir.", "joy", res.open_url || null, res.native_url || null];
    }
    if (cancelWords.has(clean) || ["no", "cancel", "nahin", "mat"].includes(words[0])) {
      const res = await executePendingAction(pending.id, false, isMobile, workspaceToken);
      return [res.message || "Cancelled, Sir.", "neutral", null, null];
    }
    return null;
  }

  private checkBargeInIntent(userText: string): [string, string, string] | null {
    const clean = userText.toLowerCase().replace(/[^\w\s]/g, "").trim();
    const stopWords = new Set([
      "stop", "stop stop", "jarvis stop", "stop jarvis", "wait", "wait wait", "hey wait",
      "jarvis wait", "pardon", "excuse me", "listen", "listen to me", "hey listen",
      "hey hey", "hold on", "ruko", "bas", "bas karo", "chup", "suno", "meri baat suno",
    ]);
    if (stopWords.has(clean)) {
      return ["Listening, Sir.", "interrupt_ack", "neutral"];
    }
    return null;
  }

  private checkCallIntent(userText: string): [string, string, string] | null {
    const clean = userText.toLowerCase().replace(/[^\w\s]/g, "").trim();
    const endWords = new Set([
      "ok bye", "bye bye", "bye", "goodbye", "end call", "call end", "disconnect",
      "call kato", "call kaato", "band karo", "alvida", "exit call",
      "terminate call", "terminate audio call", "terminate video call",
      "stop audio call", "stop video call", "end audio call", "end video call",
    ]);
    if (
      endWords.has(clean) ||
      hasPhrase(clean, [
        "end call", "end audio call", "end video call",
        "terminate call", "terminate audio call", "terminate video call",
        "stop audio call", "stop video call", "disconnect call",
        "call band karo", "audio call band karo", "video call band karo", "call kaato", "call kato",
      ])
    ) {
      return ["Goodbye Sir. Call ended.", "end_call", "neutral"];
    }

    if (
      hasPhrase(clean, [
        "video call", "start video call", "connect video call", "video call connect",
        "turn on video", "camera on", "video lagao",
      ]) &&
      !clean.includes("whatsapp")
    ) {
      return ["Sir, video call activated. Direct visual link established.", "start_video_call", "joy"];
    }

    if (
      hasPhrase(clean, [
        "audio call", "start audio call", "connect audio call", "audio call connect",
        "call jarvis", "voice call",
      ]) &&
      !clean.includes("whatsapp")
    ) {
      return ["Sir, audio call connected. I am listening continuously.", "start_audio_call", "joy"];
    }
    return null;
  }

  private checkUiControlIntent(userText: string): [string, string, string] | null {
    const clean = userText.toLowerCase().replace(/[^\w\s]/g, "").trim();

    if (hasPhrase(clean, ["open schedule", "open tasks", "show schedule", "show tasks tab"])) {
      return ["Opening Schedule, Sir.", "ui_tab:tasks", "neutral"];
    }
    if (hasPhrase(clean, ["open contacts", "open phonebook", "show contacts"])) {
      return ["Opening Contacts, Sir.", "ui_tab:contacts", "neutral"];
    }
    if (hasPhrase(clean, ["open social", "open socials", "show social media"])) {
      return ["Opening Social Media Hub, Sir.", "ui_tab:socials", "neutral"];
    }
    if (hasPhrase(clean, ["open mind", "open diagnostics", "open journal", "show life", "open virtual life", "open home and office"])) {
      return ["Opening Jarvis Virtual Life and Mind, Sir.", "ui_tab:memory", "neutral"];
    }
    if (hasPhrase(clean, ["open workspace files", "show saved files", "open files vault"])) {
      return ["Opening Workspace Files Vault, Sir.", "ui_tab:memory_journal", "neutral"];
    }
    if (hasPhrase(clean, ["open chat", "show chat"])) {
      return ["Opening Chat, Sir.", "ui_tab:chat", "neutral"];
    }

    if (hasPhrase(clean, ["roman urdu", "roman urdu mein", "roman urdu me", "mix mode", "urdu english mix", "mix mein baat"])) {
      this.preferredLanguage = "mix";
      return ["ٹھیک ہے سر، اب ہم پاکستانی اردو میں بات کریں گے۔", "ui_lang:mix", "joy"];
    }
    if (hasPhrase(clean, ["switch to urdu", "speak in urdu", "speak urdu", "urdu mode", "urdu mein baat", "urdu me baat", "urdu mein bolo", "urdu bolo"])) {
      this.preferredLanguage = "ur";
      return ["جی سر، اب میں اردو میں بات کروں گا۔", "ui_lang:ur", "joy"];
    }
    if (hasPhrase(clean, ["switch to english", "speak in english", "speak english", "english mode", "english mein baat", "english me baat", "english bolo"])) {
      this.preferredLanguage = "en";
      return ["Right away, Sir. Switching to English mode.", "ui_lang:en", "joy"];
    }
    if (hasPhrase(clean, ["auto language", "auto mode"])) {
      this.preferredLanguage = null;
      return ["Language set to Auto mode, Sir.", "ui_lang:auto", "joy"];
    }

    if (hasPhrase(clean, ["volume up", "louder", "increase volume"])) return ["Increasing volume, Sir.", "ui_vol:up", "neutral"];
    if (hasPhrase(clean, ["volume down", "quieter", "lower volume"])) return ["Lowering volume, Sir.", "ui_vol:down", "neutral"];
    if (["mute", "mute audio", "be quiet", "stop speaking"].includes(clean)) return ["Muted, Sir.", "ui_vol:mute", "neutral"];
    if (hasPhrase(clean, ["clear chat", "clear history"])) return ["Clearing chat history, Sir.", "ui_clear_chat", "neutral"];
    if (hasPhrase(clean, ["turn off wake", "stop listening", "sleep jarvis", "go to sleep", "standby mode"])) {
      return ["Standby mode enabled, Sir. Say Hey Jarvis whenever you need me.", "ui_wake:off", "neutral"];
    }
    return null;
  }

  private checkGreetingIntent(userText: string, languageHint?: string | null): [string, string, string] | null {
    const clean = userText.toLowerCase().replace(/[^\w\s]/g, "").trim();
    const pureGreetings = new Set([
      "jarvis", "hi jarvis", "hello jarvis", "hey jarvis", "hi", "hello", "hey",
      "good morning", "good evening", "good afternoon", "how are you", "how are you jarvis",
      "are you there", "wake up",
    ]);
    if (!pureGreetings.has(clean)) return null;
    const activeLang =
      languageHint === "en" || languageHint === "ur" || languageHint === "mix"
        ? languageHint
        : this.preferredLanguage || "en";
    if (activeLang === "ur" || activeLang === "mix") {
      return ["جی سر، میں حاضر ہوں۔ فرمائیے کیا حکم ہے؟", "chat", "joy"];
    }
    const responses = [
      "At your service, Sir. I am listening.",
      "Online and ready, Sir. Go ahead.",
      "Yes Sir, how may I assist you?",
    ];
    return [responses[Math.floor(Math.random() * responses.length)], "chat", "joy"];
  }

  private async quickIntent(
    text: string,
    languageHint?: string | null,
    isMobile: boolean = false,
    workspaceToken?: string | null
  ): Promise<{
    text: string;
    sentiment: string;
    action: string;
    open_url: string | null;
    native_url: string | null;
    language: string;
  } | null> {
    const conf = await this.checkPendingConfirmation(text, isMobile, workspaceToken);
    if (conf) {
      const [msg, sentiment, openUrl, nativeUrl] = conf;
      return {
        text: msg,
        sentiment,
        action: "confirmation",
        open_url: openUrl,
        native_url: nativeUrl,
        language: msgLanguage(msg),
      };
    }

    const hit =
      this.checkBargeInIntent(text) ||
      this.checkCallIntent(text) ||
      this.checkUiControlIntent(text) ||
      this.checkGreetingIntent(text, languageHint);
    if (hit) {
      const [msg, action, sentiment] = hit;
      const outLang =
        languageHint === "en" && !action.startsWith("ui_lang:")
          ? "en"
          : msgLanguage(msg);
      return { text: msg, sentiment, action, open_url: null, native_url: null, language: outLang };
    }
    return null;
  }

  private isLikelyNoise(text: string): boolean {
    const t = (text || "").trim();
    if (t.length < 2) return true;
    const letters = (t.match(/[A-Za-z\u0600-\u06FF]/g) || []).length;
    if (letters / t.length < 0.4) return true;
    return /^(uh|um|hmm|ah|er|oh)$/i.test(t);
  }

  private cleanReplyForSpeech(text: string): string {
    return text
      .replace(/\bj\s*\.\s*a\s*\.\s*r\s*\.\s*v\s*\.\s*i\s*\.\s*s\.?/gi, "Jarvis")
      .replace(/[-=_*~#`]{2,}/g, " ")
      .replace(/[*_`#]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  private popSentences(buffer: string): [string[], string] {
    const sentences: string[] = [];
    let rest = buffer;
    while (true) {
      const match = SENTENCE_END.exec(rest);
      if (!match) break;
      const cut = match.index + match[0].length;
      const sent = this.cleanReplyForSpeech(rest.slice(0, cut));
      rest = rest.slice(cut);
      if (sent) sentences.push(sent);
    }
    return [sentences, rest];
  }

  private splitReply(text: string): string[] {
    const [sentences, rest] = this.popSentences(`${text} `);
    const cleanedRest = this.cleanReplyForSpeech(rest);
    if (cleanedRest) sentences.push(cleanedRest);
    return sentences;
  }

  private detectSentiment(text: string): string {
    const lower = text.toLowerCase();
    if (["great", "excellent", "done", "sent", "ready", "pleasure", "shandar"].some((w) => lower.includes(w))) {
      return "joy";
    }
    if (["sorry", "apologies", "error", "failed", "afsos", "maazrat"].some((w) => lower.includes(w))) {
      return "sorrow";
    }
    if (["joke", "funny", "haha", "tony"].some((w) => lower.includes(w))) {
      return "fun";
    }
    return "neutral";
  }

  private say(lang: string, en: string, ur: string): string {
    return lang === "en" ? en : ur;
  }

  private rememberTurn(userText: string, reply: string): void {
    this.history.push({ role: "user", content: userText }, { role: "assistant", content: reply });
    this.trimHistory();
  }

  private trimHistory(): void {
    if (this.history.length > MAX_HISTORY) {
      this.history = this.history.slice(-MAX_HISTORY);
    }
    while (this.history.length && this.history[0].role !== "user") {
      this.history.shift();
    }
  }

  private rollbackUserTurn(text: string): void {
    const last = this.history[this.history.length - 1];
    if (last && last.role === "user" && last.content === text) {
      this.history.pop();
    }
  }

  async autoLearnFromTurn(userText: string): Promise<void> {
    const ai = getGeminiClient();
    if (!ai || !userText || userText.split(/\s+/).length < 4) return;
    if (!/\b(my |i am |i'm |i live |i work |i like |i love |remember |call me |born |birthday|mera |meri |mere |naam)\b/i.test(userText)) {
      return;
    }
    try {
      const resp = await ai.models.generateContent({
        model: GEMINI_TEXT_MODEL,
        contents: userText,
        config: {
          systemInstruction:
            'Extract at most ONE durable personal fact, city, habit, preference, or relationship from the user message as JSON {"key":"short_snake_key","value":"concise fact"} or {} if nothing worth remembering. JSON only.',
          responseMimeType: "application/json",
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const raw = (resp.text || "").trim();
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (parsed.key && parsed.value) {
          memory.remember(String(parsed.key), String(parsed.value), "auto_learned");
          memory.logEpisode(`Learned from Sir: ${parsed.key} = ${parsed.value}`);
        }
      }
    } catch {
      // ignore background auto-learn errors
    }
  }

  private async executeTool(name: string, args: Record<string, any>, ctx: ToolContext): Promise<Record<string, any>> {
    const fn = FUNCS[name];
    if (!fn) return { status: "error", message: `Unknown tool ${name}` };
    try {
      return await fn(args, ctx);
    } catch (err) {
      memory.logIssue("tool_error", name, String(err));
      return { status: "error", message: `${name} failed` };
    }
  }

  private buildSwitchAnnouncement(lang: string, fromLabel: string, toLabel: string): string {
    if (lang === "ur" || lang === "mix") {
      return `سر، ${fromLabel} کی حد پوری ہو گئی تھی، اب میں ${toLabel} پر جا رہا ہوں۔`;
    }
    return `Switching from ${fromLabel} to ${toLabel} now, Sir.`;
  }

  private isFailoverWorthy(errStr: string): boolean {
    return (
      errStr.includes("RESOURCE_EXHAUSTED") ||
      errStr.includes("PERMISSION_DENIED") ||
      errStr.includes("API_KEY_INVALID") ||
      errStr.includes("API key not valid") ||
      errStr.includes("UNAUTHENTICATED") ||
      errStr.includes("429") ||
      errStr.includes("401") ||
      errStr.includes("403")
    );
  }

  private async tryGeminiCandidate(
    slot: ApiKeySlot,
    text: string,
    lang: string,
    imageBase64: string | null | undefined,
    ctx: ToolContext,
    signal?: AbortSignal,
    precomputedSysPrompt?: string
  ): Promise<{ ok: true; chunks: StreamChunk[] } | { ok: false; failover: boolean; errStr: string }> {
    const ai = getGeminiClientForKey(slot.apiKey);
    if (!ai) return { ok: false, failover: true, errStr: "Empty Gemini key" };

    const sysPrompt = precomputedSysPrompt || (await this.getSystemPrompt(lang, Boolean(ctx.isMobile), text));

    // Image / Camera Vision path
    if (imageBase64) {
      let mime = "image/jpeg";
      let b64 = imageBase64;
      if (imageBase64.startsWith("data:") && imageBase64.includes(",")) {
        const [header, rest] = imageBase64.split(",", 2);
        b64 = rest;
        const m = header.match(/data:([\w./+-]+);base64/);
        if (m) mime = m[1];
      }

      const visionModels = [
        { model: GEMINI_TEXT_MODEL, level: ThinkingLevel.LOW },
        { model: GEMINI_LITE_MODEL, level: ThinkingLevel.MINIMAL },
      ];
      let lastVisionErr: unknown = null;

      for (const vm of visionModels) {
        try {
          const resp = await ai.models.generateContent({
            model: vm.model,
            contents: {
              parts: [
                { inlineData: { mimeType: mime, data: b64 } },
                { text },
              ],
            },
            config: {
              systemInstruction: sysPrompt,
              thinkingConfig: { thinkingLevel: vm.level },
            },
          });
          const cleaned = this.cleanReplyForSpeech(resp.text || "");
          if (cleaned) {
            this.history.push({ role: "assistant", content: cleaned });
            return {
              ok: true,
              chunks: [{
                sentence: cleaned,
                sentiment: this.detectSentiment(cleaned),
                action: "vision",
                language: lang,
                active_key: slot.label,
                done: true,
              }],
            };
          }
          this.rollbackUserTurn(text);
          return {
            ok: true,
            chunks: [{
              sentence: this.say(lang, "I could not make anything out in that image, Sir.", "معذرت سر، اس تصویر میں مجھے کچھ سمجھ نہیں آیا۔"),
              sentiment: "neutral",
              action: "vision",
              language: lang,
              active_key: slot.label,
              done: true,
            }],
          };
        } catch (err) {
          if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
          lastVisionErr = err;
          const es = String(err);
          if (!(es.includes("RESOURCE_EXHAUSTED") || es.includes("429"))) break;
        }
      }

      const errStr = String(lastVisionErr || "Vision failed");
      return { ok: false, failover: this.isFailoverWorthy(errStr), errStr };
    }

    // Text + Selective Google Search + Custom Function Calling
    const contents: Content[] = this.history.map((h) => ({
      role: h.role === "assistant" ? "model" : "user",
      parts: [{ text: h.content }],
    }));

    const isSearchQuery =
      /\b(latest|news|headline|breaking|today'?s|weather|forecast|temperature|live score|match score|stock price|share price|bitcoin|crypto|exchange rate|dollar rate|petrol price|gold rate|current president|current prime minister|pm of|president of|who won|search google|google search|khabar|taaza|mausam|aaj ka)\b/i.test(
        text
      );
    const isDeepQuery =
      text.length > 150 ||
      /\b(analyze|compare|architecture|write code|debug|program|essay|step by step|detailed|calculate|math|derive)\b/i.test(text);
    const localToolsOnly: any[] = [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }];
    const hybridTools: any[] = [{ googleSearch: {} }, ...localToolsOnly];
    const toolConfig: any = { includeServerSideToolInvocations: true };

    let actionType = "chat";
    let pendingUrl: string | null = null;
    let pendingNativeUrl: string | null = null;
    let pendingFileCreated: Record<string, any> | null = null;
    let finalText = "";

    const runWithModel = async (model: string, useSearch: boolean, thinkingLevel: ThinkingLevel) => {
      const attemptContents: Content[] = contents.map((c) => ({ ...c, parts: [...(c.parts || [])] }));
      let localAction = "chat";
      let localUrl: string | null = null;
      let localNativeUrl: string | null = null;
      let localFileCreated: Record<string, any> | null = null;
      let localText = "";

      for (let roundNo = 0; roundNo <= MAX_TOOL_ROUNDS; roundNo++) {
        if (signal?.aborted) {
          return { text: "", action: localAction, url: localUrl, nativeUrl: localNativeUrl, fileCreated: localFileCreated };
        }
        const allowTools = roundNo < MAX_TOOL_ROUNDS;
        const toolsToUse = useSearch ? hybridTools : localToolsOnly;

        const response = await ai.models.generateContent({
          model,
          contents: attemptContents,
          config: {
            systemInstruction: sysPrompt,
            thinkingConfig: { thinkingLevel },
            ...(allowTools ? { tools: toolsToUse, ...(useSearch ? { toolConfig } : {}) } : {}),
          },
        });

        const calls = response.functionCalls;
        const candidateContent = response.candidates?.[0]?.content;

        if (calls && calls.length > 0 && candidateContent) {
          attemptContents.push(candidateContent);
          const responseParts: any[] = [];
          for (const call of calls) {
            const name = call.name || "";
            if (name) localAction = name;
            const args = (call.args || {}) as Record<string, any>;
            const result = await this.executeTool(name, args, ctx);
            if (result && typeof result === "object") {
              if (result.open_url) localUrl = String(result.open_url);
              if (result.native_url) localNativeUrl = String(result.native_url);
              if (result.file_created) localFileCreated = result.file_created;
            }
            responseParts.push({
              functionResponse: {
                id: call.id,
                name,
                response: result,
              },
            });
          }
          attemptContents.push({ role: "user", parts: responseParts });
          continue;
        }

        localText = this.cleanReplyForSpeech(response.text || "");
        break;
      }

      return { text: localText, action: localAction, url: localUrl, nativeUrl: localNativeUrl, fileCreated: localFileCreated };
    };

    try {
      // Fast-first routing: use gemini-3.1-flash-lite (MINIMAL thinking) for quick replies/tools,
      // and gemini-4-hydrogen (LOW thinking) when live search or deeper reasoning is requested.
      const attempts: Array<{ model: string; search: boolean; level: ThinkingLevel }> = isSearchQuery
        ? [
            { model: GEMINI_LITE_MODEL, search: true, level: ThinkingLevel.MINIMAL },
            { model: GEMINI_TEXT_MODEL, search: true, level: ThinkingLevel.LOW },
            { model: GEMINI_LITE_MODEL, search: false, level: ThinkingLevel.MINIMAL },
          ]
        : isDeepQuery
          ? [
              { model: GEMINI_TEXT_MODEL, search: false, level: ThinkingLevel.LOW },
              { model: GEMINI_LITE_MODEL, search: false, level: ThinkingLevel.MINIMAL },
            ]
          : [
              { model: GEMINI_LITE_MODEL, search: false, level: ThinkingLevel.MINIMAL },
              { model: GEMINI_TEXT_MODEL, search: false, level: ThinkingLevel.LOW },
            ];

      let lastErr: unknown = null;
      let succeeded = false;

      for (const att of attempts) {
        if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
        try {
          const out = await runWithModel(att.model, att.search, att.level);
          finalText = out.text;
          actionType = out.action;
          pendingUrl = out.url;
          pendingNativeUrl = out.nativeUrl;
          pendingFileCreated = out.fileCreated;
          succeeded = true;
          break;
        } catch (err) {
          lastErr = err;
          const es = String(err);
          const isRateLimit = es.includes("RESOURCE_EXHAUSTED") || es.includes("429");
          if (!isRateLimit) throw err;
        }
      }

      if (!succeeded && lastErr) throw lastErr;

      if (!finalText && (pendingUrl || pendingFileCreated)) {
        finalText = this.say(lang, "Right away, Sir.", "جی سر، ابھی۔");
      } else if (!finalText) {
        finalText =
          actionType !== "chat"
            ? this.say(lang, "Done, Sir.", "جی سر، ہو گیا۔")
            : this.say(lang, "I am ready, Sir. How can I help?", "جی سر، فرمائیے۔");
      }

      this.history.push({ role: "assistant", content: finalText });
      const sentences = this.splitReply(finalText);
      const chunksText: string[] = [];
      let cur = "";
      for (const s of sentences) {
        if (cur && cur.length + s.length > 340) {
          chunksText.push(cur);
          cur = s;
        } else {
          cur = cur ? `${cur} ${s}` : s;
        }
      }
      if (cur) chunksText.push(cur);

      const outChunks: StreamChunk[] = chunksText.map((c, i) => {
        const isLast = i === chunksText.length - 1;
        return {
          sentence: c,
          sentiment: this.detectSentiment(c),
          action: actionType,
          language: lang,
          open_url: i === 0 ? pendingUrl : null,
          native_url: i === 0 ? pendingNativeUrl : null,
          file_created: i === 0 ? pendingFileCreated : null,
          active_key: slot.label,
          done: isLast,
        };
      });

      return { ok: true, chunks: outChunks };
    } catch (err) {
      if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
      const errStr = String(err);
      return { ok: false, failover: this.isFailoverWorthy(errStr), errStr };
    }
  }

  private async tryGroqCandidate(
    slot: ApiKeySlot,
    text: string,
    lang: string,
    ctx: ToolContext,
    signal?: AbortSignal,
    imageBase64?: string | null,
    precomputedSysPrompt?: string
  ): Promise<{ ok: true; chunks: StreamChunk[] } | { ok: false; failover: boolean; errStr: string }> {
    const apiKey = slot.apiKey;
    const sysPrompt = precomputedSysPrompt || (await this.getSystemPrompt(lang, Boolean(ctx.isMobile), text));

    try {
      if (imageBase64) {
        const visionModel = (process.env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct").trim();
        const dataUrl = imageBase64.startsWith("data:") ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`;
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: visionModel,
            messages: [
              { role: "system", content: sysPrompt },
              {
                role: "user",
                content: [
                  { type: "text", text },
                  { type: "image_url", image_url: { url: dataUrl } },
                ],
              },
            ],
            temperature: 0.3,
            max_tokens: 450,
          }),
          signal,
        });
        if (!res.ok) throw new Error(`Groq vision ${res.status}`);
        const data = (await res.json()) as any;
        const reply = this.cleanReplyForSpeech(data?.choices?.[0]?.message?.content || "") || "Done, Sir.";
        this.history.push({ role: "assistant", content: reply });
        return {
          ok: true,
          chunks: [{
            sentence: reply,
            sentiment: this.detectSentiment(reply),
            action: "vision",
            language: lang,
            open_url: null,
            active_key: slot.label,
            done: true,
          }],
        };
      }

      const messages: any[] = [{ role: "system", content: sysPrompt }, ...this.history];
      let actionType = "chat";
      let pendingUrl: string | null = null;
      let pendingNativeUrl: string | null = null;
      let pendingFileCreated: Record<string, any> | null = null;
      let reply = "";

      for (let roundNo = 0; roundNo <= MAX_TOOL_ROUNDS; roundNo++) {
        if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
        const allowTools = roundNo < MAX_TOOL_ROUNDS;
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: this.groqModel,
            messages,
            ...(allowTools ? { tools: TOOL_DEFINITIONS, tool_choice: "auto" } : {}),
            temperature: 0.4,
            max_tokens: 450,
          }),
          signal,
        });
        if (!res.ok) throw new Error(`Groq ${res.status}`);
        const data = (await res.json()) as any;
        const msg = data?.choices?.[0]?.message;
        const toolCalls = msg?.tool_calls;

        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          messages.push(msg);
          for (const tc of toolCalls) {
            const name = tc?.function?.name || "";
            if (name) actionType = name;
            let args: Record<string, any> = {};
            try {
              args = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
            } catch {
              args = {};
            }
            const result = await this.executeTool(name, args, ctx);
            if (result && typeof result === "object") {
              if (result.open_url) pendingUrl = String(result.open_url);
              if (result.native_url) pendingNativeUrl = String(result.native_url);
              if (result.file_created) pendingFileCreated = result.file_created;
            }
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify(result),
            });
          }
          continue;
        }

        reply = this.cleanReplyForSpeech(msg?.content || "");
        break;
      }

      if (!reply && (pendingUrl || pendingFileCreated)) reply = this.say(lang, "Right away, Sir.", "جی سر، ابھی۔");
      else if (!reply) reply = this.say(lang, "Done, Sir.", "جی سر، ہو گیا۔");

      this.history.push({ role: "assistant", content: reply });
      return {
        ok: true,
        chunks: [{
          sentence: reply,
          sentiment: this.detectSentiment(reply),
          action: actionType,
          language: lang,
          open_url: pendingUrl,
          native_url: pendingNativeUrl,
          file_created: pendingFileCreated,
          active_key: slot.label,
          done: true,
        }],
      };
    } catch (err) {
      if (signal?.aborted) return { ok: false, failover: false, errStr: "aborted" };
      const errStr = String(err);
      return { ok: false, failover: this.isFailoverWorthy(errStr), errStr };
    }
  }

  async *processStream(
    userMessage: string,
    languageHint?: string | null,
    imageBase64?: string | null,
    signal?: AbortSignal,
    ctx: ToolContext = {}
  ): AsyncGenerator<StreamChunk, void, unknown> {
    let text = (userMessage || "").trim();
    const hasImage = Boolean(imageBase64);
    if (hasImage && !text) {
      text = "What do you see in this image? Describe it clearly and concisely.";
    }

    if (!hasImage && (!text || this.isLikelyNoise(text))) {
      yield {
        sentence: "I didn't quite catch that, Sir. Could you say it again?",
        sentiment: "neutral",
        action: "chat",
        language: "en",
        done: true,
      };
      return;
    }

    if (languageHint === "en" || languageHint === "ur" || languageHint === "mix") {
      this.preferredLanguage = languageHint;
    }

    // Track skill trigger usage when user invokes a saved skill
    if (!hasImage) {
      const lowerText = text.toLowerCase();
      for (const sk of memory.getSkills()) {
        if (sk.trigger_phrase && lowerText.includes(sk.trigger_phrase.toLowerCase())) {
          memory.incrementSkillUsage(sk.name);
        }
      }
      const quick = await this.quickIntent(text, languageHint, Boolean(ctx.isMobile), ctx.workspaceToken);
      if (quick) {
        this.rememberTurn(text, quick.text);
        yield {
          sentence: quick.text,
          sentiment: quick.sentiment,
          action: quick.action,
          language: quick.language,
          open_url: quick.open_url,
          native_url: quick.native_url,
          active_key: keyManager.getPublicStatus().activeLabel,
          done: true,
        };
        return;
      }
    }

    const lang =
      languageHint === "en" || languageHint === "ur" || languageHint === "mix"
        ? languageHint
        : this.preferredLanguage || this.detectInputLanguage(text);

    const candidates = keyManager.getOrderedCandidates();
    if (!candidates.length) {
      yield {
        sentence:
          "Please select a key in the top-right API key menu, or add GOOGLE_AI_API_KEY_1..5 or GROQ_API_KEY in Settings > Secrets, Sir.",
        sentiment: "sorrow",
        action: "error",
        language: "en",
        done: true,
      };
      return;
    }

    this.history.push({ role: "user", content: text });
    this.trimHistory();

    const sysPrompt = await this.getSystemPrompt(lang, Boolean(ctx.isMobile), text);

    if (hasImage && imageBase64) {
      let visionResult;
      try {
        visionResult = await visionEngine.analyzeImage({
          imageBase64,
          prompt: text,
          mode: "auto",
          language: lang,
          systemPrompt: sysPrompt,
          signal,
        });
      } catch (err) {
        this.rollbackUserTurn(text);
        yield {
          sentence: err instanceof Error ? err.message : "Could not process that image, Sir.",
          sentiment: "sorrow",
          action: "vision",
          language: lang,
          done: true,
        };
        return;
      }

      if (signal?.aborted) {
        this.rollbackUserTurn(text);
        return;
      }

      if (visionResult.ok) {
        let outSentence = visionResult.reply;
        if (visionResult.firstFailedLabel && visionResult.activeKey) {
          outSentence = `${this.buildSwitchAnnouncement(lang, visionResult.firstFailedLabel, visionResult.activeKey)} ${outSentence}`.trim();
        }
        this.history.push({ role: "assistant", content: outSentence });
        yield {
          sentence: outSentence,
          sentiment: visionResult.sentiment,
          action: `vision:${visionResult.detectedMode}`,
          language: lang,
          active_key: visionResult.activeKey,
          extracted_text: visionResult.extractedText || null,
          vision_mode: visionResult.detectedMode,
          done: true,
        };
        return;
      }

      this.rollbackUserTurn(text);
      yield {
        sentence: visionResult.reply,
        sentiment: "sorrow",
        action: "error",
        language: "en",
        active_key: visionResult.activeKey,
        done: true,
      };
      return;
    }

    let firstFailedLabel: string | null = null;
    let lastErrStr = "";

    for (const slot of candidates) {
      if (signal?.aborted) {
        this.rollbackUserTurn(text);
        return;
      }

      const result =
        slot.provider === "gemini"
          ? await this.tryGeminiCandidate(slot, text, lang, imageBase64, ctx, signal, sysPrompt)
          : await this.tryGroqCandidate(slot, text, lang, ctx, signal, imageBase64, sysPrompt);

      if (result.ok) {
        keyManager.markKeySuccess(slot.id);
        const chunks = [...result.chunks];
        if (firstFailedLabel && chunks.length > 0) {
          const notice = this.buildSwitchAnnouncement(lang, firstFailedLabel, slot.label);
          chunks[0] = {
            ...chunks[0],
            sentence: `${notice} ${chunks[0].sentence}`.trim(),
          };
        }
        for (const ch of chunks) {
          yield { ...ch, active_key: slot.label };
        }
        return;
      }

      lastErrStr = result.errStr;
      if (signal?.aborted) {
        this.rollbackUserTurn(text);
        return;
      }

      keyManager.markKeyFailure(slot.id, result.errStr);
      if (!firstFailedLabel) firstFailedLabel = slot.label;
    }

    memory.logIssue("llm_error", "key_failover", lastErrStr || "All configured API keys failed");
    this.rollbackUserTurn(text);

    const triedCount = candidates.length;
    const isQuota = lastErrStr.includes("RESOURCE_EXHAUSTED") || lastErrStr.includes("429");
    const isAuth = this.isFailoverWorthy(lastErrStr) && !isQuota;
    const userMsg = isQuota
      ? `All ${triedCount} configured API keys hit their rate limit, Sir. Wait 60 seconds or add another Google/Groq key in Settings > Secrets.`
      : isAuth
        ? "None of the configured API keys are valid right now, Sir. Please check Settings > Secrets or tap the Key button to test."
        : "My apologies Sir, there was a temporary connection issue across the AI keys.";

    yield {
      sentence: userMsg,
      sentiment: "sorrow",
      action: "error",
      language: "en",
      active_key: keyManager.getPublicStatus().activeLabel,
      done: true,
    };
  }

  async process(userMessage: string, ctx: ToolContext = {}): Promise<{ reply: string; sentiment: string }> {
    const parts: string[] = [];
    let sentiment = "neutral";
    for await (const chunk of this.processStream(userMessage, null, null, undefined, ctx)) {
      if (chunk.sentence) parts.push(chunk.sentence);
      if (chunk.sentiment) sentiment = chunk.sentiment;
    }
    return { reply: parts.join(" ") || "Done, Sir.", sentiment };
  }

  reset(): void {
    this.history = [];
  }
}

export const jarvisAI = new JarvisAI();
