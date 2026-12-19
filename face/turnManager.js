// Smart End-of-Speech Detection: TurnManager, Adaptive EnergyVAD, Endpoint Heuristics & Scripted Tests
// Single owner of "when is the user's turn finished" for both Web Speech and MediaRecorder+STT paths.

export const PATIENCE_PRESETS = {
  quick: {
    id: 'quick',
    label: 'Quick',
    baseMs: 900,
    incompleteMs: 2000,
    shortCmdMs: 700,
    holdMs: 6000,
  },
  normal: {
    id: 'normal',
    label: 'Normal',
    baseMs: 1400,
    incompleteMs: 3500,
    shortCmdMs: 900,
    holdMs: 8000,
  },
  patient: {
    id: 'patient',
    label: 'Patient',
    baseMs: 2200,
    incompleteMs: 5000,
    shortCmdMs: 1100,
    holdMs: 8000,
  },
};

const INCOMPLETE_END_WORDS = new Set([
  // English conjunctions / prepositions / articles / fillers
  'and', 'but', 'so', 'or', 'because', 'if', 'unless', 'while', 'when', 'where',
  'the', 'a', 'an', 'to', 'of', 'for', 'with', 'from', 'in', 'on', 'at', 'by',
  'about', 'into', 'like', 'that', 'which', 'who', 'whose', 'then', 'than',
  'hmm', 'hm', 'um', 'umm', 'uh', 'uhh', 'er', 'erm', 'well', 'actually',
  // Roman Urdu conjunctions / postpositions / possessives / fillers
  'aur', 'lekin', 'magar', 'ya', 'ka', 'ke', 'ki', 'ko', 'se', 'mein', 'me', 'mai',
  'to', 'toh', 'matlab', 'mera', 'meri', 'mere', 'jo', 'kyunki', 'kyunke', 'kyuke',
  'acha', 'achha', 'ruko', 'wese', 'waise', 'phir', 'fir', 'jese', 'jaise',
  'mujhe', 'mujhko', 'tumhe', 'apna', 'apni', 'apne', 'agar', 'warna', 'jab',
  'yani', 'yaani', 'matlub', 'haan', 'han', 'suno',
  // Urdu script
  'اور', 'لیکن', 'مگر', 'یا', 'کا', 'کے', 'کی', 'کو', 'سے', 'میں',
  'تو', 'کیونکہ', 'یعنی', 'مطلب', 'میرا', 'میری', 'میرے', 'جو',
  'اچھا', 'رکو', 'ویسے', 'پھر', 'جیسے', 'مجھے', 'اگر', 'ورنہ', 'جب',
  'ہمم', 'سنو', 'ذرا',
]);

const INCOMPLETE_END_PHRASES = [
  'ke baad', 'ke liye', 'ke sath', 'ke saath', 'ke bare mein', 'ki wajah se',
  'you know', 'i mean', 'kind of', 'sort of', 'want to', 'going to', 'need to',
  'have to', 'trying to', 'thinking about', 'mujhe chahiye', 'main chahta',
  'میں چاہتا', 'کے بعد', 'کے لیے', 'کے ساتھ',
];

const BARE_QUESTION_WORDS = new Set([
  'what', 'whats', "what's", 'where', 'when', 'why', 'who', 'how', 'which',
  'kya', 'kab', 'kahan', 'kese', 'kaise', 'kyun', 'kyu', 'kaun', 'konsa', 'kitna', 'kitne',
  'کیا', 'کب', 'کہاں', 'کیسے', 'کیوں', 'کون', 'کونسا', 'کتنا', 'کتنے',
]);

const HOLD_PHRASES = [
  'ek second', 'ek sec', 'ek min', 'ek minute', '1 second', '1 min',
  'soch raha hun', 'soch raha hoon', 'soch rahi hun', 'soch rahi hoon',
  'let me think', 'give me a second', 'give me a sec', 'give me a minute',
  'hold on', 'hang on', 'one second', 'one moment', 'just a second',
  'thoda ruko', 'zara ruko', 'thodi der', 'wait a second', 'wait a sec',
  'ruko', 'wait',
  'ایک سیکنڈ', 'ایک منٹ', 'رکو', 'ذرا رکو', 'تھوڑا رکو', 'سوچ رہا ہوں',
];

const RELEASE_HOLD_PHRASES = new Set([
  'bas', 'bas itna', 'done', 'go ahead', 'bolo', 'bol do', 'batao',
  'thats it', "that's it", 'over', 'send it', 'go', 'بس', 'بولو', 'بتاؤ',
]);

const SHORT_CMD_REGEX = /^(?:jarvis\s+)?(?:time kya hua hai|kya time hai|what(?:'s| is) the time|time|open\s+\w+|launch\s+\w+|youtube kholo|whatsapp kholo|add task\b|remind me\b|play\s+\w+|pause|resume|stop|mute|unmute|weather|mausam\b|aaj ka mausam|briefing|morning briefing|show (?:my )?tasks|pending tasks|clear chat|volume up|volume down|go to sleep|standby)/i;

const SPOKEN_CORRECTION_REGEX = /^(?:nahi|nahin|nhi|no|nope|sorry|wait|actually|نہیں)[,.\s]+(?:(?:maine|mene|i)\s+(?:ye\s+)?(?:kaha\s+tha|bola\s+tha|said|meant)|mera\s+matlab(?:\s+ye)?\s+tha|what\s+i\s+meant\s+was|i\s+meant)[,:\s]+(.+)$/i;

const NEGATIVE_FEEDBACK_REGEX = /\b(?:nahi ye galat tha|nahin ye galat tha|ye galat tha|galat jawab|wrong answer|that was wrong|that is wrong|mera matlab ye tha|no that's wrong|nahi galat|غلط جواب|یہ غلط تھا)\b/i;

export function normalizeTextForMatch(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function stripWakePrefix(text) {
  return String(text || '')
    .replace(/^(?:(?:hi|hey|hello|ok|okay|oye)\s+)?(?:jarvis|jarves|jarvas|jarvish|jervis|jar\s*vis|جاروس|جارویس)[,:\s]*/i, '')
    .trim();
}

function getLastWords(text, count = 4) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[.!?،؛؟۔,:;…\-—"'()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const words = cleaned.split(' ').filter(Boolean);
  return words.slice(-count);
}

export function isHoldPhrase(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[.!?،؛؟۔,:;…\-—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  return HOLD_PHRASES.some((p) => {
    const idx = clean.lastIndexOf(p);
    if (idx === -1) return false;
    // Match near the end of utterance or standalone short phrase
    const trailing = clean.slice(idx + p.length).trim();
    return trailing.length <= 6;
  });
}

export function isReleaseHoldPhrase(text) {
  const words = getLastWords(text, 3);
  if (!words.length) return false;
  const tail1 = words[words.length - 1];
  const tail2 = words.slice(-2).join(' ');
  const tail3 = words.slice(-3).join(' ');
  return RELEASE_HOLD_PHRASES.has(tail1) || RELEASE_HOLD_PHRASES.has(tail2) || RELEASE_HOLD_PHRASES.has(tail3);
}

export function detectSpokenCorrection(text) {
  const clean = normalizeTextForMatch(text);
  if (!clean) return null;
  const m = clean.match(SPOKEN_CORRECTION_REGEX);
  if (!m || !m[1]) return null;
  const corrected = m[1].trim().replace(/^[,:\s]+/, '');
  return corrected.length >= 2 ? corrected : null;
}

export function detectNegativeFeedback(text) {
  return NEGATIVE_FEEDBACK_REGEX.test(String(text || '').trim());
}

export function detectLowConfidenceOrNoise(text, confidence = null) {
  const clean = normalizeTextForMatch(text);
  if (!clean) return { isUncertain: true, reason: 'empty', confirmPrompt: 'I did not catch that, Sir. Could you repeat?' };
  const words = clean.split(/\s+/).filter(Boolean);
  const alphaOnly = clean.replace(/[^\p{L}\p{N}]/gu, '');
  if (alphaOnly.length <= 1 && !/^(hi|ok|no)$/i.test(alphaOnly)) {
    return { isUncertain: true, reason: 'noise', confirmPrompt: 'I caught only a short sound, Sir. Did you want me to do something?' };
  }
  const hasExplicitLowConf = typeof confidence === 'number' && Number.isFinite(confidence) && confidence > 0 && confidence < 0.45;
  const pureFillers = /^(?:um+|uh+|hmm+|hm+|er+|ah+|eh+|oh+)[.?!\s]*$/i.test(clean);
  if (pureFillers) {
    return { isUncertain: true, reason: 'filler', confirmPrompt: 'Take your time, Sir — what would you like me to help with?' };
  }
  if (hasExplicitLowConf && words.length <= 8) {
    return {
      isUncertain: true,
      reason: 'low_confidence',
      confirmPrompt: `Did you mean "${clean}", Sir?`,
    };
  }
  return { isUncertain: false, reason: 'ok', confirmPrompt: '' };
}

/**
 * Classifies an accumulated utterance and returns the adaptive silence timeout.
 * Never mutates state — safe for scripted unit tests.
 */
export function classifyTranscript(rawText, options = {}) {
  const preset = PATIENCE_PRESETS[options.patience] || PATIENCE_PRESETS.normal;
  const interimChangedAgoMs = typeof options.interimChangedAgoMs === 'number' ? options.interimChangedAgoMs : 99999;
  const text = normalizeTextForMatch(rawText);
  const withoutWake = stripWakePrefix(text);
  const effective = withoutWake || text;
  const lower = effective.toLowerCase();

  if (!effective) {
    return {
      waitMs: preset.baseMs,
      reason: 'incomplete',
      label: 'Listening...',
      extended: true,
      holdActive: false,
      detail: 'empty',
    };
  }

  // Release phrase cancels any active hold immediately
  if (options.holdCurrentlyActive && isReleaseHoldPhrase(effective)) {
    return {
      waitMs: 180,
      reason: 'complete',
      label: 'Sending...',
      extended: false,
      holdActive: false,
      releaseHold: true,
      detail: 'release-hold-phrase',
    };
  }

  // Explicit hold phrase ("ruko", "ek second", "soch raha hun", "wait", "hold on", "let me think")
  if (isHoldPhrase(effective)) {
    return {
      waitMs: preset.holdMs,
      reason: 'hold-phrase',
      label: 'Waiting for you...',
      extended: true,
      holdActive: true,
      detail: 'hold-phrase',
    };
  }

  // Trailing punctuation signalling user is mid-thought
  if (/[,،…\-—:;]\s*$/.test(effective) || /\.\.\.\s*$/.test(effective)) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Waiting — mid-sentence...',
      extended: true,
      holdActive: false,
      detail: 'trailing-punct',
    };
  }

  const words = getLastWords(effective, 12);
  const lastWord = words[words.length - 1] || '';
  const tailJoined = words.slice(-4).join(' ');

  // Trailing dangling phrase
  if (INCOMPLETE_END_PHRASES.some((p) => tailJoined.endsWith(p))) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Waiting — sounds unfinished...',
      extended: true,
      holdActive: false,
      detail: 'trailing-phrase',
    };
  }

  // Trailing conjunction / preposition / filler / Urdu connector
  if (INCOMPLETE_END_WORDS.has(lastWord)) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Waiting — sounds unfinished...',
      extended: true,
      holdActive: false,
      detail: `dangling:${lastWord}`,
    };
  }

  // Bare question word with no content after it, OR < 3 words for a question
  const hasQuestionMark = /[?؟]$/.test(effective);
  const startsWithQWord = words.length > 0 && BARE_QUESTION_WORDS.has(words[0]);
  if (BARE_QUESTION_WORDS.has(lastWord) || ((hasQuestionMark || startsWithQWord) && words.length < 3)) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Waiting — question unfinished...',
      extended: true,
      holdActive: false,
      detail: 'short-question',
    };
  }

  // Recogniser interim changed within the last 500ms -> still actively decoding
  if (interimChangedAgoMs < 500) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Still hearing you...',
      extended: true,
      holdActive: false,
      detail: 'recent-interim',
    };
  }

  // Bare wake word alone — wait patiently for command
  if (text && !withoutWake) {
    return {
      waitMs: preset.incompleteMs,
      reason: 'incomplete',
      label: 'Listening for your command...',
      extended: true,
      holdActive: false,
      detail: 'bare-wake',
    };
  }

  // Complete short command (e.g. "time kya hua hai", "open YouTube", "add task ...")
  if (words.length <= 7 && (SHORT_CMD_REGEX.test(effective) || SHORT_CMD_REGEX.test(lower))) {
    return {
      waitMs: preset.shortCmdMs,
      reason: 'complete-cmd',
      label: 'Got it',
      extended: false,
      holdActive: false,
      detail: 'short-command',
    };
  }

  return {
    waitMs: preset.baseMs,
    reason: 'complete',
    label: 'Listening...',
    extended: false,
    holdActive: false,
    detail: 'base-complete',
  };
}

/**
 * Adaptive Energy VAD:
 * - Tracks rolling ambient noise floor
 * - 300ms hangover after speech drops below threshold
 * - 250ms minimum speech duration (ignores coughs, clicks, desk bumps)
 */
export class EnergyVAD {
  constructor(opts = {}) {
    this.noiseFloor = opts.initialNoiseFloor ?? 0.012;
    this.minThreshold = opts.minThreshold ?? 0.024;
    this.snrMultiplier = opts.snrMultiplier ?? 2.6;
    this.hangoverMs = opts.hangoverMs ?? 300;
    this.minSpeechMs = opts.minSpeechMs ?? 250;

    this.rawActive = false;
    this.speaking = false;
    this.rawSpeechStartAt = 0;
    this.lastAboveAt = 0;
    this.lastThreshold = this.minThreshold;
    this.lastBurstIgnored = false;
    this.ignoredBurstCount = 0;
  }

  reset() {
    this.rawActive = false;
    this.speaking = false;
    this.rawSpeechStartAt = 0;
    this.lastAboveAt = 0;
    this.lastBurstIgnored = false;
  }

  getThreshold() {
    return Math.max(this.minThreshold, Math.min(0.18, this.noiseFloor * this.snrMultiplier));
  }

  processFrame(rms, now = Date.now()) {
    const val = Math.max(0, Number(rms) || 0);
    const threshold = this.getThreshold();
    this.lastThreshold = threshold;
    this.lastBurstIgnored = false;

    const isAbove = val >= threshold;

    // Adapt noise floor smoothly (faster when quiet, very slow during speech)
    if (!this.speaking && !isAbove) {
      const alpha = val < this.noiseFloor ? 0.14 : 0.04;
      this.noiseFloor = this.noiseFloor * (1 - alpha) + val * alpha;
      this.noiseFloor = Math.max(0.004, Math.min(0.075, this.noiseFloor));
    } else if (!this.speaking && val < threshold * 1.4) {
      this.noiseFloor = this.noiseFloor * 0.995 + val * 0.005;
    }

    if (isAbove) {
      this.lastAboveAt = now;
      if (!this.rawActive) {
        this.rawActive = true;
        this.rawSpeechStartAt = now;
      }
      if (!this.speaking && now - this.rawSpeechStartAt >= this.minSpeechMs) {
        this.speaking = true;
      }
    } else {
      const quietMs = this.lastAboveAt ? now - this.lastAboveAt : 99999;
      if (this.rawActive && quietMs > this.hangoverMs) {
        if (!this.speaking && this.rawSpeechStartAt > 0) {
          // Short spike below minSpeechMs (cough / click / tap) -> ignored!
          this.lastBurstIgnored = true;
          this.ignoredBurstCount += 1;
        }
        this.rawActive = false;
        this.rawSpeechStartAt = 0;
        this.speaking = false;
      }
    }

    return {
      speaking: this.speaking,
      rawActive: this.rawActive,
      rms: val,
      noiseFloor: this.noiseFloor,
      threshold,
      isBurstIgnored: this.lastBurstIgnored,
    };
  }
}

/**
 * Single TurnManager owning endpointing, segment accumulation, adaptive waits,
 * hold phrases, reversible merge window, speculation prefetch, and diagnostics.
 */
export class TurnManager {
  constructor(opts = {}) {
    this.patience = PATIENCE_PRESETS[opts.patience] ? opts.patience : 'normal';
    this.holdToTalk = Boolean(opts.holdToTalk);
    this.mergeWindowThinkingMs = opts.mergeWindowThinkingMs ?? 2500;
    this.mergeWindowSpeakingMs = opts.mergeWindowSpeakingMs ?? 1500;
    this.nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.manualClock = Boolean(opts.manualClock);

    // Callbacks
    this.onStateChange = opts.onStateChange || null;
    this.onCommit = opts.onCommit || null;
    this.onMergeCancel = opts.onMergeCancel || null;
    this.onPrefetch = opts.onPrefetch || null;
    this.onDiagUpdate = opts.onDiagUpdate || null;

    // Active turn state
    this.active = false;
    this.mode = 'speech'; // 'speech' | 'mediarecorder' | 'hold'
    this.speechStartAt = 0;
    this.lastSpeechEndAt = 0;
    this.lastInterimChangeAt = 0;
    this.lastInterimValue = '';
    this.finalSegments = [];
    this.interimText = '';
    this.lastConfidence = null;
    this.isVadSpeaking = false;
    this.holdActive = false;
    this.mergedIntoCurrent = false;
    this.prefetchedForCurrent = false;
    this.currentWaitMs = this.getPreset().baseMs;
    this.currentReason = 'idle';
    this.currentLabel = '';
    this.currentExtended = false;
    this.silenceTimerStartedAt = 0;

    // Merge window state (after commit)
    this.lastCommitted = null; // { text, commitTime, merged, requestId }
    this.assistantState = 'idle'; // 'idle' | 'thinking' | 'speaking'
    this.assistantSpeakingStartedAt = 0;

    // Diagnostics ring buffer (last 10 turns)
    this.turnLog = [];
    this.maxLog = 10;

    // Internal timer handle
    this._tickTimer = null;
    if (!this.manualClock) {
      this._tickTimer = setInterval(() => this.tick(), 65);
    }
  }

  destroy() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  getPreset() {
    return PATIENCE_PRESETS[this.patience] || PATIENCE_PRESETS.normal;
  }

  setPatience(level) {
    if (!PATIENCE_PRESETS[level]) return this.patience;
    this.patience = level;
    if (this.active) this._recomputeWait();
    this._emitState();
    return this.patience;
  }

  setHoldToTalk(enabled) {
    this.holdToTalk = Boolean(enabled);
    if (this.active) this._emitState();
    return this.holdToTalk;
  }

  getAccumulatedTranscript() {
    const fin = this.finalSegments.join(' ').replace(/\s+/g, ' ').trim();
    const itr = String(this.interimText || '').replace(/\s+/g, ' ').trim();
    if (!fin) return itr;
    if (!itr) return fin;
    // Avoid duplicating when interim repeats tail of final
    if (fin.toLowerCase().endsWith(itr.toLowerCase())) return fin;
    return `${fin} ${itr}`.replace(/\s+/g, ' ').trim();
  }

  notifyAssistantState(state, requestId = null) {
    const now = this.nowFn();
    this.assistantState = state;
    if (state === 'speaking' && !this.assistantSpeakingStartedAt) {
      this.assistantSpeakingStartedAt = now;
    } else if (state !== 'speaking') {
      this.assistantSpeakingStartedAt = 0;
    }
    if (state === 'thinking' && requestId && this.lastCommitted) {
      this.lastCommitted.requestId = requestId;
    }
    if (state === 'idle' && this.lastCommitted && now - this.lastCommitted.commitTime > this.mergeWindowThinkingMs + 1000) {
      this.lastCommitted = null;
    }
  }

  canMergeNow(now = this.nowFn()) {
    if (!this.lastCommitted || !this.lastCommitted.text) return false;
    const sinceCommit = now - this.lastCommitted.commitTime;
    if (this.assistantState === 'speaking' && this.assistantSpeakingStartedAt) {
      return now - this.assistantSpeakingStartedAt <= this.mergeWindowSpeakingMs;
    }
    return sinceCommit <= this.mergeWindowThinkingMs;
  }

  _beginOrResumeTurn(mode = 'speech', now = this.nowFn()) {
    if (this.active) return;

    // Check reversible Merge Window before starting fresh turn!
    let mergedFrom = '';
    if (this.canMergeNow(now)) {
      mergedFrom = this.lastCommitted.text;
      const prevReqId = this.lastCommitted.requestId || null;
      this.lastCommitted = null;
      this.mergedIntoCurrent = true;
      if (this.onMergeCancel) {
        try { this.onMergeCancel({ previousText: mergedFrom, requestId: prevReqId }); } catch {}
      }
    } else {
      this.mergedIntoCurrent = false;
    }

    this.active = true;
    this.mode = mode;
    this.speechStartAt = now;
    this.lastSpeechEndAt = now;
    this.silenceTimerStartedAt = now;
    this.finalSegments = mergedFrom ? [mergedFrom] : [];
    this.interimText = '';
    this.lastInterimValue = '';
    this.lastInterimChangeAt = 0;
    this.lastConfidence = null;
    this.holdActive = false;
    this.prefetchedForCurrent = false;
    this.currentReason = this.mergedIntoCurrent ? 'continuing' : 'listening';
    this.currentLabel = this.mergedIntoCurrent ? 'Continuing...' : 'Listening...';
    this.currentExtended = false;
    this.currentWaitMs = this.getPreset().baseMs;
    this._emitState();
  }

  onSpeechStart(mode = 'speech', now = this.nowFn()) {
    this._beginOrResumeTurn(mode, now);
    this.lastSpeechEndAt = now;
    this.silenceTimerStartedAt = now;
    this._emitState();
  }

  onVadSpeakingChange(isSpeaking, mode = 'speech', now = this.nowFn()) {
    const prev = this.isVadSpeaking;
    this.isVadSpeaking = Boolean(isSpeaking);
    if (this.isVadSpeaking) {
      if (!this.active) {
        this._beginOrResumeTurn(mode, now);
      } else if (this.holdActive && !prev) {
        // User spoke again during hold phrase -> keep turn open & clear old hold extension
        this.holdActive = false;
      }
      this.lastSpeechEndAt = now;
      this.silenceTimerStartedAt = now;
      this._emitState();
    } else if (prev && this.active) {
      // Transitioned from speaking -> silence: start silence clock now
      this.lastSpeechEndAt = now;
      this.silenceTimerStartedAt = now;
      this._recomputeWait(now);
      this._emitState();
    }
  }

  /**
   * Accumulates a Web Speech recognition segment (interim OR final).
   * NEVER commits the turn solely because isFinal is true!
   */
  onRecognitionSegment({ finalText = '', interimText = '', confidence = null, mode = 'speech', now = this.nowFn() } = {}) {
    const fin = String(finalText || '').trim();
    const itr = String(interimText || '').trim();
    if (!fin && !itr) return;

    if (!this.active) {
      this._beginOrResumeTurn(mode, now);
    }

    if (fin) {
      const prevFin = this.finalSegments[this.finalSegments.length - 1] || '';
      if (fin.toLowerCase() !== prevFin.toLowerCase()) {
        this.finalSegments.push(fin);
      }
      this.interimText = '';
      // If user spoke new real words during hold, cancel hold unless the new phrase itself is a hold phrase
      if (this.holdActive && !isHoldPhrase(fin)) {
        this.holdActive = false;
      }
    }

    if (itr) {
      if (itr !== this.lastInterimValue) {
        this.lastInterimValue = itr;
        this.lastInterimChangeAt = now;
      }
      this.interimText = itr;
    }

    if (typeof confidence === 'number' && Number.isFinite(confidence) && confidence > 0) {
      this.lastConfidence = this.lastConfidence === null ? confidence : (this.lastConfidence * 0.4 + confidence * 0.6);
    }

    this.lastSpeechEndAt = now;
    this.silenceTimerStartedAt = now;
    this._recomputeWait(now);
    this._emitState();
  }

  /**
   * Updates live transcript hint (e.g., partial STT or MediaRecorder mode)
   */
  touchAudioActivity(now = this.nowFn()) {
    if (!this.active) this._beginOrResumeTurn(this.mode, now);
    this.lastSpeechEndAt = now;
    this.silenceTimerStartedAt = now;
  }

  _recomputeWait(now = this.nowFn()) {
    const transcript = this.getAccumulatedTranscript();
    const interimChangedAgoMs = this.lastInterimChangeAt ? Math.max(0, now - this.lastInterimChangeAt) : 99999;
    const cls = classifyTranscript(transcript, {
      patience: this.patience,
      interimChangedAgoMs,
      holdCurrentlyActive: this.holdActive,
    });

    if (cls.releaseHold) {
      this.holdActive = false;
    } else if (cls.holdActive) {
      this.holdActive = true;
    }

    this.currentWaitMs = cls.waitMs;
    this.currentReason = cls.reason;
    this.currentExtended = cls.extended;
    this.currentLabel = this.mergedIntoCurrent && !cls.holdActive ? 'Continuing...' : cls.label;
    return cls;
  }

  releaseHoldToTalk(now = this.nowFn()) {
    if (!this.active) return null;
    return this.commitNow('hold-release', now);
  }

  cancelTurn() {
    if (!this.active) return;
    this.active = false;
    this.finalSegments = [];
    this.interimText = '';
    this.isVadSpeaking = false;
    this.holdActive = false;
    this.mergedIntoCurrent = false;
    this.prefetchedForCurrent = false;
    this.currentReason = 'idle';
    this.currentLabel = '';
    this.currentExtended = false;
    this.silenceTimerStartedAt = 0;
    this._emitState();
  }

  tick(now = this.nowFn()) {
    if (!this.active) return null;
    if (this.holdToTalk || this.mode === 'hold') return null;

    // NEVER end the turn while VAD detects ongoing speech, even if recogniser returned final
    if (this.isVadSpeaking) {
      this.lastSpeechEndAt = now;
      this.silenceTimerStartedAt = now;
      this._emitState();
      return null;
    }

    const transcript = this.getAccumulatedTranscript();
    if (!transcript && this.mode !== 'mediarecorder') {
      // Nothing transcribed yet — avoid committing empty speech; time out cleanly after 4.5s
      if (now - this.speechStartAt > 4500) {
        this.cancelTurn();
      }
      return null;
    }

    const cls = this._recomputeWait(now);
    const baseTimerStart = this.silenceTimerStartedAt || this.lastSpeechEndAt || this.speechStartAt;
    const elapsedSilenceMs = Math.max(0, now - baseTimerStart);

    // Speculation without waste: prefetch ONLY cheap context/memory recall during extended waits (no LLM/TTS!)
    if (!this.prefetchedForCurrent && transcript.length >= 6 && cls.extended && elapsedSilenceMs >= 600) {
      this.prefetchedForCurrent = true;
      if (this.onPrefetch) {
        try { this.onPrefetch(transcript); } catch {}
      }
    }

    this._emitState(elapsedSilenceMs);

    if (elapsedSilenceMs >= this.currentWaitMs) {
      return this.commitNow(this.holdActive ? 'hold-phrase' : cls.reason, now);
    }
    return null;
  }

  commitNow(reasonOverride = null, now = this.nowFn()) {
    if (!this.active) return null;
    const text = this.getAccumulatedTranscript();
    const speechStart = this.speechStartAt || now;
    const lastSpeechEnd = this.lastSpeechEndAt || now;
    const waitUsed = this.currentWaitMs;
    const reason = reasonOverride || this.currentReason || 'complete';
    const merged = this.mergedIntoCurrent;
    const confidence = this.lastConfidence;
    const mode = this.mode;

    // Strip release-hold word ("bas" / "done") only if hold was active and there is earlier content
    let finalClean = text;
    if (reason === 'complete' && this.currentLabel === 'Sending...' && text.split(/\s+/).length > 1) {
      finalClean = text.replace(/\b(?:bas|done|go ahead|bolo)\s*$/i, '').trim() || text;
    }

    // Reset active turn state
    this.active = false;
    this.finalSegments = [];
    this.interimText = '';
    this.isVadSpeaking = false;
    this.holdActive = false;
    this.mergedIntoCurrent = false;
    this.prefetchedForCurrent = false;
    this.silenceTimerStartedAt = 0;

    if (!finalClean && mode !== 'mediarecorder') {
      this.currentReason = 'idle';
      this.currentLabel = '';
      this.currentExtended = false;
      this._emitState(0);
      return null;
    }

    const record = {
      speech_start: speechStart,
      last_speech_end: lastSpeechEnd,
      silence_wait_used: Math.round(waitUsed),
      actual_silence_ms: Math.max(0, Math.round(now - lastSpeechEnd)),
      reason,
      merged,
      turn_commit_time: now,
      transcript: finalClean,
      confidence: typeof confidence === 'number' ? Math.round(confidence * 100) / 100 : null,
      patience: this.patience,
      wordCount: finalClean ? finalClean.split(/\s+/).filter(Boolean).length : 0,
      mode,
    };

    if (finalClean) {
      this.lastCommitted = {
        text: finalClean,
        commitTime: now,
        merged,
        requestId: null,
      };
    }

    this.turnLog.unshift(record);
    if (this.turnLog.length > this.maxLog) this.turnLog.length = this.maxLog;

    this.currentReason = 'committed';
    this.currentLabel = '';
    this.currentExtended = false;
    this._emitState(0);
    if (this.onDiagUpdate) {
      try { this.onDiagUpdate(this.getDiagnostics()); } catch {}
    }
    if (this.onCommit) {
      try { this.onCommit(record); } catch {}
    }
    return record;
  }

  getDiagnostics() {
    return this.turnLog.slice(0, this.maxLog);
  }

  getSnapshot(elapsedSilenceMs = null) {
    const now = this.nowFn();
    const silenceMs =
      elapsedSilenceMs !== null
        ? elapsedSilenceMs
        : this.active && !this.isVadSpeaking && !this.holdToTalk
          ? Math.max(0, now - (this.silenceTimerStartedAt || this.lastSpeechEndAt || now))
          : 0;
    const progress =
      this.active && !this.isVadSpeaking && !this.holdToTalk && this.currentWaitMs > 0
        ? Math.max(0, Math.min(1, silenceMs / this.currentWaitMs))
        : 0;
    return {
      active: this.active,
      transcript: this.getAccumulatedTranscript(),
      speaking: this.isVadSpeaking,
      waitMs: this.currentWaitMs,
      silenceMs: Math.round(silenceMs),
      progress,
      extended: this.currentExtended || this.holdActive,
      holdActive: this.holdActive,
      merged: this.mergedIntoCurrent,
      reason: this.currentReason,
      label: this.currentLabel,
      patience: this.patience,
      holdToTalk: this.holdToTalk,
    };
  }

  _emitState(elapsedSilenceMs = null) {
    if (!this.onStateChange) return;
    try {
      this.onStateChange(this.getSnapshot(elapsedSilenceMs));
    } catch {}
  }
}

/**
 * Scripted Test Suite for Block G (runs deterministically in Node or Browser)
 */
export function runBlockGScriptedTests() {
  const results = [];
  const check = (name, expected, actual, pass, detail = '') => {
    results.push({ name, expected, actual, pass: Boolean(pass), detail });
  };

  // 1. Complete short command -> 0.9s
  {
    const c = classifyTranscript('time kya hua hai', { patience: 'normal' });
    check(
      '1. Complete short command',
      '900ms (complete-cmd)',
      `${c.waitMs}ms (${c.reason})`,
      c.waitMs === 900 && c.reason === 'complete-cmd',
      'Short command commits promptly without hanging'
    );
  }

  // 2. Sentence ending in "aur" -> 3.5s incomplete
  {
    const c = classifyTranscript('mujhe kal meeting karni hai aur', { patience: 'normal' });
    check(
      '2. Sentence ending in "aur"',
      '3500ms (incomplete)',
      `${c.waitMs}ms (${c.reason})`,
      c.waitMs === 3500 && c.reason === 'incomplete' && c.extended,
      'Dangling Roman Urdu conjunction extends wait to 3.5s'
    );
  }

  // 3. Sentence with 2s pause in the middle ("Jarvis mujhe" [2s pause] "kal ka plan batao") -> ONE turn!
  {
    let t = 1000;
    const commits = [];
    const tm = new TurnManager({
      patience: 'normal',
      manualClock: true,
      now: () => t,
      onCommit: (rec) => commits.push(rec),
    });
    tm.onRecognitionSegment({ finalText: 'Jarvis mujhe', now: t });
    t += 2000; // 2s mid-sentence thinking pause!
    tm.tick(t);
    const midCommits = commits.length;
    tm.onRecognitionSegment({ finalText: 'kal ka plan batao', now: t });
    t += 1450;
    tm.tick(t);
    tm.destroy();
    const ok = midCommits === 0 && commits.length === 1 && /Jarvis mujhe kal ka plan batao/i.test(commits[0]?.transcript || '');
    check(
      '3. 2s pause mid-sentence',
      '1 merged turn ("Jarvis mujhe kal ka plan batao")',
      `${commits.length} turn(s): "${commits[0]?.transcript || ''}"`,
      ok,
      `Commit during 2s pause: ${midCommits}`
    );
  }

  // 4. Hold phrase ("ruko ek second soch raha hun") -> 8.0s wait, cancelled by "bas"
  {
    const cHold = classifyTranscript('ruko ek second soch raha hun', { patience: 'normal' });
    const cRel = classifyTranscript('bas', { patience: 'normal', holdCurrentlyActive: true });
    check(
      '4. Hold phrase + cancel',
      '8000ms (hold-phrase) -> release on "bas"',
      `${cHold.waitMs}ms (${cHold.reason}) -> ${cRel.waitMs}ms (${cRel.detail})`,
      cHold.waitMs === 8000 && cHold.reason === 'hold-phrase' && cRel.releaseHold && cRel.waitMs <= 200,
      'Shows "Waiting for you..." until user resumes or says bas/done'
    );
  }

  // 5. Cough / click burst (120ms spike) -> ignored by EnergyVAD (minSpeechMs = 250ms)
  {
    const vad = new EnergyVAD({ initialNoiseFloor: 0.01, minSpeechMs: 250, hangoverMs: 300 });
    const f1 = vad.processFrame(0.08, 100);
    const f2 = vad.processFrame(0.08, 220); // 120ms burst total
    const f3 = vad.processFrame(0.009, 250);
    const f4 = vad.processFrame(0.009, 600); // hangover expired
    const ok = !f1.speaking && !f2.speaking && !f3.speaking && f4.isBurstIgnored && vad.ignoredBurstCount === 1;
    check(
      '5. Cough/click burst ignored',
      'speaking=false, burstIgnored=true',
      `speaking=${f2.speaking}, ignored=${vad.ignoredBurstCount}`,
      ok,
      '120ms spike rejected (<250ms min speech)'
    );
  }

  // 6. Resume after Jarvis started answering within 2.5s (merge window)
  {
    let t = 5000;
    const commits = [];
    let mergeCancelled = false;
    const tm = new TurnManager({
      patience: 'normal',
      manualClock: true,
      now: () => t,
      onMergeCancel: () => { mergeCancelled = true; },
      onCommit: (rec) => commits.push(rec),
    });
    tm.onRecognitionSegment({ finalText: 'kal ka schedule batao', now: t });
    t += 1500;
    tm.tick(t); // commits turn 1
    tm.notifyAssistantState('thinking', 'req-1');
    t += 1100; // user resumes 1.1s after commit while thinking
    tm.onRecognitionSegment({ finalText: 'aur weather bhi', now: t });
    t += 1500;
    tm.tick(t);
    tm.destroy();
    const ok =
      mergeCancelled &&
      commits.length === 2 &&
      commits[1].merged === true &&
      /kal ka schedule batao aur weather bhi/i.test(commits[1].transcript);
    check(
      '6. Resume during Merge Window',
      'cancel prev, merged=true, 1 combined prompt',
      `cancel=${mergeCancelled}, merged=${commits[1]?.merged}, "${commits[1]?.transcript || ''}"`,
      ok,
      'Reversible endpointing keeps earlier transcript intact'
    );
  }

  // Bonus: Urdu script incomplete connector
  {
    const cUr = classifyTranscript('مجھے کل کے لیے ایک کام ہے اور', { patience: 'normal' });
    check(
      '7. Urdu script incomplete ("اور")',
      '3500ms (incomplete)',
      `${cUr.waitMs}ms (${cUr.reason})`,
      cUr.waitMs === 3500 && cUr.reason === 'incomplete',
      'Recognizes trailing Urdu conjunction اور'
    );
  }

  return {
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    results,
  };
}
