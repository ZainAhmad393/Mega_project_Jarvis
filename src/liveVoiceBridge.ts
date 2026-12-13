import { Modality, Session, LiveServerMessage } from "@google/genai";
import { WebSocket } from "ws";
import { GEMINI_LIVE_MODEL, getGeminiLiveClientForKey } from "./geminiClient.js";
import { keyManager, ApiKeySlot } from "./keyManager.js";
import { memory } from "./memory.js";
import { contextManager } from "./core/contextManager.js";
import { GEMINI_TOOL_DECLARATIONS, toolRegistry } from "./tools.js";
import { virtualLife } from "./virtualLife.js";
import { logger } from "./core/logger.js";
import { desktopAgentHub } from "./desktopAgentHub.js";
import { LanguagePreference, normalizeLanguagePreference } from "./core/language.js";

export interface LiveBridgeOptions {
  language?: string | null;
  isMobile?: boolean;
  workspaceToken?: string | null;
  onAudioStarted?: () => void;
  onTurnFinished?: () => void;
}

export class LiveVoiceSessionManager {
  private browserWs: WebSocket;
  private options: LiveBridgeOptions;
  private liveSession: Session | null = null;
  private activeSlot: ApiKeySlot | null = null;
  private closed = false;
  private connecting = false;
  private language: LanguagePreference;
  private isMobile: boolean;
  private workspaceToken: string | null;

  private userTranscriptBuffer = "";
  private assistantTranscriptBuffer = "";
  private activeToolCalls = new Set<string>();
  private lastSavedUserTurn = "";

  constructor(browserWs: WebSocket, options: LiveBridgeOptions = {}) {
    this.browserWs = browserWs;
    this.options = options;
    this.language = normalizeLanguagePreference(options.language);
    this.isMobile = Boolean(options.isMobile);
    this.workspaceToken = options.workspaceToken || null;
  }

  private sendToBrowser(payload: Record<string, any>): void {
    if (this.closed || this.browserWs.readyState !== WebSocket.OPEN) return;
    try {
      this.browserWs.send(JSON.stringify(payload));
    } catch {
      // ignore closed socket race
    }
  }

  private async buildLiveSystemInstruction(): Promise<string> {
    let memoryContext = "";
    try {
      memoryContext = await memory.getSystemPromptContextWithRag("recent user conversation context");
    } catch {
      memoryContext = "";
    }
    const ctxSummary = await contextManager.getPromptContextSummary();
    const life = virtualLife.getSnapshot();

    let langRule: string;
    if (this.language === "ur") {
      langRule =
        "LANGUAGE RULE: Understand the user in any language and answer their exact question in warm, natural Pakistani Urdu (اردو), addressing the user as 'Sir' or 'جناب' and calling yourself 'Jarvis'. Never mention language settings.";
    } else if (this.language === "roman") {
      langRule =
        "LANGUAGE RULE: Understand the user in any language and reply in natural, conversational Roman Urdu (Latin letters when writing transcript, spoken with authentic Pakistani Urdu pronunciation), e.g. 'Main bilkul theek hoon Sir, aap sunao?'. Never mention language settings.";
    } else if (this.language === "en") {
      langRule =
        "LANGUAGE RULE: ALWAYS understand what the user says even if they speak Urdu or Roman Urdu, and answer their EXACT question in crisp, conversational British English. Never reply with a system status report or mention language settings.";
    } else {
      langRule =
        "LANGUAGE MIRRORING (AUTO): Mirror the user's exact language and register in their latest turn — if English speak English, if Urdu speak Pakistani Urdu, if Roman Urdu or mixed speak natural Pakistani Urdu/Roman Urdu or match their mix. Examples: 'tum kesy ho' -> 'Main bilkul theek hoon Sir, aap sunao, din kaisa ja raha hai?'; 'how are you' -> 'Doing well, Sir. You?'.";
    }

    const agent = desktopAgentHub.getAgentInfo();
    return [
      "You are Jarvis, a sharp, loyal, witty male AI assistant inspired by Iron Man, built by Zain Ahmad.",
      `Current local time: ${ctxSummary.localTimeLine}, city: ${ctxSummary.cityLabel}, weather: ${ctxSummary.weatherLine}.`,
      "LOCATION & TIME ACCURACY: Never guess or invent the current time or city. If city is Unknown, say so honestly and use set_location when told where the user is.",
      `Client device: ${this.isMobile ? "Mobile Phone (native apps enabled)" : "Desktop Chrome Browser (web apps enabled)"}`,
      agent
        ? `Local Desktop PC Agent: ONLINE (${agent.deviceName}, ${agent.platform}) — pc_app_control, pc_file_action, pc_run_shell, pc_system_control, pc_input_automate available.`
        : "Local Desktop PC Agent: OFFLINE.",
      `Jarvis Virtual Life: Lvl ${life.level} (${life.xp} XP) | ${life.activity} in ${life.roomLabel} | Mood: ${life.mood} | Energy: ${life.vitals.energy}% | Pending Tasks: ${life.pendingTasksCount}.`,
      "",
      "PERSISTENT MEMORY & CONTEXT:",
      memoryContext,
      "",
      "REAL-TIME VOICE BEHAVIOR:",
      `1. ${langRule}`,
      "2. Answer the exact question first like a real human (never robot status like 'All systems operating at peak efficiency'), max 1-3 crisp sentences, no markdown/bullets/emojis, no repeating previous replies, and never mention system rules or 'as requested'.",
      "3. Allow natural interruption (barge-in): if the user starts speaking over you, stop immediately and respond directly to their new point.",
      "4. Vision & Screen Awareness: when live camera or screen-share frames are streaming, read on-screen text, documents, and code errors carefully. You can also call analyze_screen_vision to capture and inspect the connected PC screen on demand.",
      "5. Use function tools immediately when asked for weather, set_location, proactive morning_briefing, monitors (manage_monitor), Google Calendar/Gmail/Drive (workspace_calendar, workspace_gmail, workspace_drive), multi-step goals (run_agent_plan), todos/reminders, contacts, WhatsApp/email preparation, PC control / Excel / Documents, opening apps, searching memory, or Virtual Life actions.",
      "6. For sensitive outbound, Google Calendar mutations, or destructive PC actions (send_email, send_whatsapp, workspace_calendar create/delete, close_app, move_file, pc_run_shell, pc_input_automate), prepare via tool and ask confirmation before executing.",
    ].join("\n");
  }

  async connect(): Promise<boolean> {
    if (this.closed || this.connecting || this.liveSession) return Boolean(this.liveSession);
    this.connecting = true;

    try {
      const geminiSlots = keyManager
        .getOrderedCandidates()
        .filter((s) => s.provider === "gemini" && s.status !== "invalid");

      if (!geminiSlots.length) {
        this.sendToBrowser({
          type: "live_fallback",
          reason: "No Gemini API key is configured for Gemini Live native audio. Switched to Classic pipeline.",
          active_key: keyManager.getPublicStatus().activeLabel,
        });
        return false;
      }

      const systemInstruction = await this.buildLiveSystemInstruction();

      for (const slot of geminiSlots) {
        if (this.closed) return false;
        const client = getGeminiLiveClientForKey(slot.apiKey);
        if (!client) continue;

        try {
          let setupResolved = false;
          const session = await new Promise<Session>((resolve, reject) => {
            const timeout = setTimeout(() => {
              if (!setupResolved) {
                reject(new Error("Gemini Live connection timed out"));
              }
            }, 9000);

            client.live
              .connect({
                model: GEMINI_LIVE_MODEL,
                config: {
                  responseModalities: [Modality.AUDIO],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: "Charon" },
                    },
                  },
                  inputAudioTranscription: {},
                  outputAudioTranscription: {},
                  systemInstruction: {
                    parts: [{ text: systemInstruction }],
                  },
                  tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
                },
                callbacks: {
                  onopen: () => {
                    logger.info("live_voice", `Socket opened using ${slot.label}`);
                  },
                  onmessage: (msg: LiveServerMessage) => {
                    if (!setupResolved && msg.setupComplete) {
                      setupResolved = true;
                      clearTimeout(timeout);
                    }
                    void this.handleServerMessage(msg);
                  },
                  onerror: (errEvent: any) => {
                    const errMsg = errEvent?.message || errEvent?.error?.message || "Gemini Live WebSocket error";
                    logger.warn("live_voice", `Gemini Live error (${slot.label})`, { error: errMsg });
                    if (!setupResolved) {
                      clearTimeout(timeout);
                      reject(new Error(errMsg));
                    } else if (!this.closed) {
                      keyManager.markKeyFailure(slot.id, errMsg);
                      this.sendToBrowser({
                        type: "live_fallback",
                        reason: "Live voice stream interrupted. Reverting to Classic voice pipeline.",
                        active_key: keyManager.getPublicStatus().activeLabel,
                      });
                      this.close();
                    }
                  },
                  onclose: (ev: any) => {
                    const reason = ev?.reason || `code ${ev?.code ?? "unknown"}`;
                    logger.info("live_voice", `Gemini Live closed (${slot.label})`, { reason, code: ev?.code });
                    if (!setupResolved) {
                      clearTimeout(timeout);
                      reject(new Error(`Closed before setup: ${reason}`));
                      return;
                    }
                    if (!this.closed) {
                      const abnormal = ev?.code && ev.code !== 1000 && ev.code !== 1001;
                      if (abnormal) {
                        keyManager.markKeyFailure(slot.id, reason);
                        this.sendToBrowser({
                          type: "live_fallback",
                          reason: `Live voice ended (${reason}). Classic pipeline ready.`,
                          active_key: keyManager.getPublicStatus().activeLabel,
                        });
                      } else {
                        this.sendToBrowser({ type: "live_closed", reason: "Session ended" });
                      }
                      this.liveSession = null;
                    }
                  },
                },
              })
              .then((sess) => {
                if (!setupResolved) {
                  setupResolved = true;
                  clearTimeout(timeout);
                }
                resolve(sess);
              })
              .catch((err) => {
                clearTimeout(timeout);
                reject(err);
              });
          });

          if (this.closed) {
            try { session.close(); } catch {}
            return false;
          }

          this.liveSession = session;
          this.activeSlot = slot;
          keyManager.markKeySuccess(slot.id);
          this.sendToBrowser({
            type: "live_ready",
            model: GEMINI_LIVE_MODEL,
            active_key: slot.label,
          });
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          keyManager.markKeyFailure(slot.id, msg);
          logger.warn("live_voice", `Failed connecting Gemini Live on ${slot.label}`, { error: msg });
        }
      }

      this.sendToBrowser({
        type: "live_fallback",
        reason: "Gemini Live API unavailable right now; automatically using Classic voice pipeline.",
        active_key: keyManager.getPublicStatus().activeLabel,
      });
      return false;
    } finally {
      this.connecting = false;
    }
  }

  private async handleServerMessage(msg: LiveServerMessage): Promise<void> {
    if (this.closed) return;

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        this.sendToBrowser({ type: "live_interrupted" });
        this.flushTranscriptBuffers();
      }

      const inText = sc.inputTranscription?.text || sc.interimInputTranscription?.text;
      if (inText) {
        this.userTranscriptBuffer = this.mergeTranscript(this.userTranscriptBuffer, inText);
        this.sendToBrowser({
          type: "input_transcript",
          text: this.userTranscriptBuffer,
          isFinal: Boolean(sc.inputTranscription?.text),
        });
      }

      const outText = sc.outputTranscription?.text;
      if (outText) {
        this.assistantTranscriptBuffer = this.mergeTranscript(this.assistantTranscriptBuffer, outText);
        this.sendToBrowser({
          type: "output_transcript",
          text: outText,
          fullText: this.assistantTranscriptBuffer,
        });
      }

      if (sc.modelTurn?.parts?.length) {
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data) {
            this.options.onAudioStarted?.();
            this.sendToBrowser({
              type: "live_audio",
              data: part.inlineData.data,
              mimeType: part.inlineData.mimeType || "audio/pcm;rate=24000",
            });
          } else if (part.text) {
            // Ignore raw thought/text notes unless transcript empty, keep subtitles clean
            this.sendToBrowser({
              type: "output_text",
              text: part.text,
            });
          }
        }
      }

      if (sc.turnComplete) {
        this.flushTranscriptBuffers();
        this.options.onTurnFinished?.();
        this.sendToBrowser({
          type: "turn_complete",
          active_key: this.activeSlot?.label || keyManager.getPublicStatus().activeLabel,
        });
      }
    }

    if (msg.toolCall?.functionCalls?.length) {
      await this.executeToolCalls(msg.toolCall.functionCalls);
    }

    if (msg.toolCallCancellation?.ids?.length) {
      for (const id of msg.toolCallCancellation.ids) {
        this.activeToolCalls.delete(id);
      }
    }

    if (msg.goAway?.timeLeft) {
      logger.info("live_voice", "Gemini Live goAway received", { timeLeft: msg.goAway.timeLeft });
      this.sendToBrowser({ type: "live_go_away", timeLeft: msg.goAway.timeLeft });
    }
  }

  private mergeTranscript(existing: string, incoming: string): string {
    const cleanIn = incoming.trim();
    if (!cleanIn) return existing;
    if (!existing) return cleanIn;
    if (cleanIn.startsWith(existing)) return cleanIn;
    if (existing.endsWith(cleanIn)) return existing;
    const needsSpace = !existing.endsWith(" ") && !/^[.,!?،۔؛]/.test(cleanIn);
    return `${existing}${needsSpace ? " " : ""}${cleanIn}`;
  }

  private flushTranscriptBuffers(): void {
    const uText = this.userTranscriptBuffer.trim();
    const aText = this.assistantTranscriptBuffer.trim();
    this.userTranscriptBuffer = "";
    this.assistantTranscriptBuffer = "";

    if (uText && uText !== this.lastSavedUserTurn) {
      memory.saveChatMessage("user", uText);
      this.lastSavedUserTurn = uText;
    }
    if (aText) {
      memory.saveChatMessage("assistant", aText);
    }
  }

  private async executeToolCalls(functionCalls: Array<{ id?: string; name?: string; args?: Record<string, any> }>): Promise<void> {
    if (!this.liveSession || this.closed) return;

    const responses: Array<{ id?: string; name: string; response: Record<string, any> }> = [];
    for (const call of functionCalls) {
      const name = (call.name || "").trim();
      if (!name) continue;
      const callId = call.id || `${name}-${Date.now()}`;
      this.activeToolCalls.add(callId);

      const res = await toolRegistry.execute(name, call.args || {}, {
        isMobile: this.isMobile,
        workspaceToken: this.workspaceToken,
      });
      this.activeToolCalls.delete(callId);

      this.sendToBrowser({
        type: "tool_action",
        tool: name,
        status: res?.status || "ok",
        message: res?.message || "",
        open_url: res?.open_url || null,
        native_url: res?.native_url || null,
        file_created: res?.file_created || null,
        snapshot: res?.snapshot || null,
      });

      if (res?.snapshot) {
        this.sendToBrowser({ type: "life_update", snapshot: res.snapshot });
      }

      responses.push({
        id: call.id,
        name,
        response: { result: res },
      });
    }

    if (responses.length && this.liveSession && !this.closed) {
      try {
        this.liveSession.sendToolResponse({ functionResponses: responses });
      } catch (err) {
        logger.warn("live_voice", "Failed sending tool response", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  handleBrowserMessage(raw: string): void {
    if (this.closed) return;
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    const type = String(payload.type || "");
    if (type === "ping") {
      this.sendToBrowser({ type: "pong" });
      return;
    }

    if (type === "set_language") {
      this.language = normalizeLanguagePreference(payload.language);
      if (this.liveSession) {
        void this.buildLiveSystemInstruction().then((inst) => {
          try {
            this.liveSession?.sendContextUpdate({
              systemInstruction: { parts: [{ text: inst }] },
            });
          } catch {
            // ignore context update unsupported on transient close
          }
        });
      }
      return;
    }

    if (type === "set_workspace_token") {
      this.workspaceToken = typeof payload.token === "string" && payload.token.trim() ? payload.token.trim() : null;
      return;
    }

    if (type === "client_context") {
      void contextManager
        .updateClientContext({
          timezone: payload.timezone,
          lat: payload.lat,
          lon: payload.lon,
          accuracy: payload.accuracy,
          city: payload.city,
          country: payload.country,
          utcOffsetMinutes: payload.utcOffsetMinutes,
          locale: payload.locale,
          permissionDenied: payload.permissionDenied,
          permissionState: payload.permissionState,
        })
        .then(async () => {
          if (this.liveSession) {
            const inst = await this.buildLiveSystemInstruction();
            try {
              this.liveSession.sendContextUpdate({
                systemInstruction: { parts: [{ text: inst }] },
              });
            } catch {
              // ignore transient close
            }
          }
        })
        .catch(() => {});
      return;
    }

    if (!this.liveSession) return;

    try {
      if (type === "audio_chunk" && typeof payload.data === "string" && payload.data.length > 0) {
        this.liveSession.sendRealtimeInput({
          audio: {
            data: payload.data,
            mimeType: "audio/pcm;rate=16000",
          },
        });
      } else if (type === "audio_stream_end") {
        this.liveSession.sendRealtimeInput({ audioStreamEnd: true });
      } else if (type === "video_frame" && typeof payload.data === "string" && payload.data.length > 0) {
        const cleanB64 = payload.data.includes(",") ? payload.data.split(",", 2)[1] : payload.data;
        if (cleanB64) {
          this.liveSession.sendRealtimeInput({
            video: {
              data: cleanB64,
              mimeType: "image/jpeg",
            },
          });
        }
      } else if (type === "text_turn" && typeof payload.text === "string" && payload.text.trim()) {
        const text = payload.text.trim();
        this.lastSavedUserTurn = text;
        memory.saveChatMessage("user", text);
        this.liveSession.sendClientContent({
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        });
      }
    } catch (err) {
      logger.warn("live_voice", "Error forwarding client frame to Gemini Live", {
        type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flushTranscriptBuffers();
    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        // ignore close errors
      }
      this.liveSession = null;
    }
  }
}
