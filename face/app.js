  import * as THREE from 'three';
  import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
  import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
  import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
  import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js';
  import { getAuth, signInWithPopup, signOut, GoogleAuthProvider, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js';

  const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  let firebaseApp = null, firebaseAuth = null, workspaceConfig = null;
  let googleAccessToken = null; // Strictly in-memory ONLY — never stored in localStorage/sessionStorage
  let workspaceUserEmail = null;
  let pendingWorkspaceConfirm = null;
  let currentVrm = null, avatarPivot = null;
  let scene, camera, renderer, clock, controls;
  let currentState = 'idle', currentSentiment = 'neutral';
  let ws = null, recognition = null, isRecognizing = false, micPermissionDenied = false;
  let wakeEnabled = localStorage.getItem('jarvis_wake_always_on') !== 'false';
  let liveVoiceEnabled = localStorage.getItem('jarvis_live_voice') !== 'false';
  let liveWs = null, liveReady = false, liveAudioCtx = null, liveMicSource = null, liveProcessorNode = null;
  let liveVideoTimer = null, liveNextPlayTime = 0, liveUserBubble = null, liveAssistantBubble = null;
  let liveVadSpeechFrames = 0, liveVadActive = false;
  const liveScheduledSources = new Set();
  let activeConvUntil = 0;
  const ACTIVE_CONV_TTL_MS = 65000;
  let audioQueue = [], isPlayingAudio = false, isPreparingAudio = false, masterVolume = 1.0;
  let audioPlaybackGen = 0, currentVoiceRms = 0;
  let mediaRecorder = null, voiceNoteChunks = [], isRecordingVoiceNote = false;
  let audioCtx = null, analyser = null, audioGainNode = null, audioSourceNode = null, fallbackAudioEl = null, isAudioInit = false;
  let mouthLevel = 0, mouthTarget = 0;
  let requestSeq = 0, latestReqId = '';
  let activeJarvisBubble = null, activeSubtitleText = '', lastPreviewSentence = '', activeLiveCaption = '';
  let lastUserPromptText = '';
  let hasFirstTokenForTurn = false;
  let thinkingSlowTimer = null, thinkingTimeoutTimer = null, errorResetTimer = null;
  let pendingImageBase64 = null, historyLoaded = false;
  let authToken = '', authRole = 'guest', authTrustLevel = 'guest', isAuthed = false;
  let authSetupRequired = false, authTotpEnabled = false, authPanicLocked = false, authGuestMode = false;
  let authPasskeyEnabled = false, authPairMode = false, authDeviceId = '';
  let deferredInstallPrompt = null, companionPairTimer = null, companionStateCache = null, pendingPairCodeFromUrl = '';
  let refreshPromise = null, authRefreshTimer = null;
  let securityOverviewCache = null, totpPendingSetup = null, wipeConfirmExpanded = false;
  try { localStorage.removeItem('jarvis_token'); } catch {}

  function getOrCreateCompanionDeviceId() {
    if (authDeviceId) return authDeviceId;
    try {
      const saved = String(localStorage.getItem('jarvis_companion_device_id') || '').trim();
      if (saved && /^[a-zA-Z0-9._-]{8,64}$/.test(saved)) {
        authDeviceId = saved;
        return authDeviceId;
      }
      const rand = (window.crypto?.randomUUID ? window.crypto.randomUUID().replace(/-/g, '').slice(0, 14) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
      authDeviceId = `dev-${rand}`;
      localStorage.setItem('jarvis_companion_device_id', authDeviceId);
    } catch {
      authDeviceId = `dev-${Date.now().toString(36)}`;
    }
    return authDeviceId;
  }

  function detectCompanionPlatform() {
    const ua = String(navigator.userAgent || '');
    if (/Android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    return 'desktop';
  }

  function isPwaStandalone() {
    try {
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || Boolean(window.navigator.standalone);
    } catch {
      return false;
    }
  }

  try {
    const urlParams = new URLSearchParams(window.location.search);
    const rawPair = urlParams.get('pair');
    if (rawPair && rawPair.trim()) {
      pendingPairCodeFromUrl = rawPair.trim().toUpperCase();
      urlParams.delete('pair');
      const nextQs = urlParams.toString();
      window.history.replaceState({}, document.title, `${window.location.pathname}${nextQs ? '?' + nextQs : ''}${window.location.hash || ''}`);
    }
  } catch {}

  let latestDash = null, activeTaskSubtab = 'pending', activeMindSubtab = 'learned', editingContactKey = null;
  let selectedLifeRoom = null, isLifeActionPending = false;
  let activeCallType = null, callTimer = null, callStart = 0, callStream = null, callGen = 0;
  let screenStream = null;
  let vadAudioCtx = null, vadAnalyser = null, vadTimer = null;
  let vadRecorder = null, vadChunks = [], vadSpeaking = false, vadLastSpeech = 0, vadStartTime = 0, vadSending = false;
  let listeningHoldUntil = 0, speechFallbackGen = 0, speechFallbackTimer = null;

  let avatarLoaded = false, introSent = false;
  let entranceActive = false, entranceElapsed = 0, walkPhase = 0;
  const ENTRANCE_DURATION = 2.6;
  const poseState = {};

  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');
  const liveSubtitle = document.getElementById('live-subtitle');
  const thinkingHudPill = document.getElementById('thinking-hud-pill');
  const thinkingHudLabel = document.getElementById('thinking-hud-label');
  const thinkingStopBtn = document.getElementById('thinking-stop-btn');
  const chatMessages = document.getElementById('chat-messages');
  const typingIndicator = document.getElementById('typing-indicator');
  const userInput = document.getElementById('user-input');
  const sendBtn = document.getElementById('send-btn');
  const micBtn = document.getElementById('mic-btn');
  const mobInput = document.getElementById('mob-input');
  const mobSendBtn = document.getElementById('mob-send-btn');
  const mobMicBtn = document.getElementById('mob-mic-btn');
  const btnWake = document.getElementById('btn-wake');
  const mobWakeBtn = document.getElementById('mob-wake-btn');
  const btnLiveVoice = document.getElementById('btn-live-voice');
  const mobLiveVoice = document.getElementById('mob-live-voice');
  const btnAudioCall = document.getElementById('btn-audio-call');
  const btnVideoCall = document.getElementById('btn-video-call');
  const btnScreenShare = document.getElementById('btn-screen-share');
  const mobScreenShare = document.getElementById('mob-screen-share');
  const btnInterrupt = document.getElementById('btn-interrupt');
  const mobStopBtn = document.getElementById('mob-stop-btn');
  const btnKeySelect = document.getElementById('btn-key-select');
  const mobKeySelect = document.getElementById('mob-key-select');
  const keyModal = document.getElementById('key-modal');
  const langMode = document.getElementById('lang-mode');
  const mobLangMode = document.getElementById('mob-lang-mode');
  const outputModeEl = document.getElementById('output-mode');
  const chatOutputBanner = document.getElementById('chat-output-banner');
  const chatOutputBannerText = document.getElementById('chat-output-banner-text');
  const voiceSelectEl = document.getElementById('voice-select');
  const voicePreviewBtn = document.getElementById('voice-preview-btn');
  const perLangVoiceToggle = document.getElementById('per-lang-voice-toggle');
  const perLangVoiceBox = document.getElementById('per-lang-voice-box');
  const voiceEnSelectEl = document.getElementById('voice-en-select');
  const voiceEnPreviewBtn = document.getElementById('voice-en-preview-btn');
  const voiceUrSelectEl = document.getElementById('voice-ur-select');
  const voiceUrPreviewBtn = document.getElementById('voice-ur-preview-btn');
  const backupVoiceToggle = document.getElementById('backup-voice-toggle');
  const audioPrompt = document.getElementById('audio-prompt');
  const backupVoiceChip = document.getElementById('backup-voice-chip');
  const sidebar = document.getElementById('sidebar');
  const authOverlay = document.getElementById('auth-overlay');
  const connBanner = document.getElementById('conn-banner');
  const waModal = document.getElementById('wa-modal');
  const actionBanner = document.getElementById('action-banner');
  const spectrumBars = Array.from(document.querySelectorAll('#spectrum-bars span'));
  const hudNoticeChip = document.getElementById('hud-notice-chip');
  const hudNoticeIcon = document.getElementById('hud-notice-icon');
  const hudNoticeText = document.getElementById('hud-notice-text');
  const keyAnnounceToggle = document.getElementById('key-announce-toggle');
  const popAnnounceToggle = document.getElementById('pop-announce-toggle');
  let announceKeySwitches = localStorage.getItem('jarvis_announce_key_switches') === 'true';
  let outputMode = normalizeOutputModeClient(localStorage.getItem('jarvis_output_mode') || 'voice_text');
  let hudNoticeTimer = null;

  // Voice consistency, silent-buffer AudioContext lock, IndexedDB greeting cache (2s cap), & dev assertion
  const IS_DEV_MODE = ['localhost', '127.0.0.1'].includes(location.hostname) || location.protocol === 'http:';
  let audioUnlocked = false;
  let greetingPrewarmed = false;
  let greetingPrewarmPromise = null;
  let pendingUnlockGreeting = null;
  let backupVoiceEnabled = localStorage.getItem('jarvis_backup_voice_enabled') === 'true'; // Default OFF
  let backupVoiceChipTimer = null;
  let swControllerStatus = 'serviceWorker' in navigator ? 'registering' : 'unsupported';
  const clientBuildVersion = document.querySelector('meta[name="jarvis-build"]')?.getAttribute('content') || 'dev';
  const clientGreetingCache = new Map();
  const turnLockedVoiceMap = new Map();
  const voiceConfig = {
    provider: 'gemini',
    voiceName: localStorage.getItem('jarvis_voice_name') || 'Charon',
    model: 'gemini-3.8-flash-lite-tts',
    perLanguageVoiceEnabled: localStorage.getItem('jarvis_per_lang_voice') === 'true',
    englishVoiceName: localStorage.getItem('jarvis_voice_en') || localStorage.getItem('jarvis_voice_name') || 'Charon',
    urduVoiceName: localStorage.getItem('jarvis_voice_ur') || localStorage.getItem('jarvis_voice_name') || 'Charon',
  };
  const voiceDiagnostics = {
    configuredVoice: voiceConfig.voiceName,
    lastSource: 'none',
    lastVoiceUsed: voiceConfig.voiceName,
    lastLang: 'en',
    lastLatencyMs: 0,
    lastCached: false,
    backupActive: false,
    loadingActive: false,
    anomalyCount: 0,
    greetingStatus: 'pending',
    buildVersion: clientBuildVersion,
    events: [],
  };

  function resolveExpectedVoiceClient(langHint = '', textHint = '') {
    if (!voiceConfig.perLanguageVoiceEnabled) {
      return voiceConfig.voiceName || 'Charon';
    }
    const lh = String(langHint || '').trim().toLowerCase();
    const isUrdu =
      lh === 'ur' ||
      lh === 'roman' ||
      lh === 'mix' ||
      lh === 'mixed' ||
      /[\u0600-\u06FF]/.test(String(textHint || '')) ||
      looksLikeRomanUrduClient(textHint || '');
    return isUrdu ? (voiceConfig.urduVoiceName || voiceConfig.voiceName || 'Charon') : (voiceConfig.englishVoiceName || voiceConfig.voiceName || 'Charon');
  }

  function assertVoiceConsistency(entry) {
    const src = String(entry?.source || 'none');
    const usedVoice = String(entry?.voice || '');
    const expectedVoice = entry?.expectedVoice || resolveExpectedVoiceClient(entry?.lang, entry?.text);
    const badProvider = src !== 'gemini' && !(src === 'browser' && backupVoiceEnabled);
    const badVoice = src === 'gemini' && Boolean(expectedVoice) && usedVoice !== expectedVoice;
    const isAnomaly = Boolean(badProvider || badVoice);
    if (isAnomaly && IS_DEV_MODE) {
      console.error(
        `[Jarvis Voice Consistency Assertion] Unexpected audio source="${src}" voice="${usedVoice}" (expected provider="gemini", voice="${expectedVoice}", backupVoiceEnabled=${backupVoiceEnabled})`,
        new Error('Voice consistency assertion trace').stack
      );
    }
    return { isAnomaly, expectedVoice };
  }

  function applyVoiceConfigClient(cfg = {}) {
    if (typeof cfg.voiceName === 'string' && cfg.voiceName.trim()) {
      voiceConfig.voiceName = cfg.voiceName.trim();
      localStorage.setItem('jarvis_voice_name', voiceConfig.voiceName);
    }
    if (typeof cfg.model === 'string' && cfg.model.trim()) {
      voiceConfig.model = cfg.model.trim();
    }
    if (typeof cfg.perLanguageVoiceEnabled === 'boolean') {
      voiceConfig.perLanguageVoiceEnabled = cfg.perLanguageVoiceEnabled;
      localStorage.setItem('jarvis_per_lang_voice', cfg.perLanguageVoiceEnabled ? 'true' : 'false');
    }
    if (typeof cfg.englishVoiceName === 'string' && cfg.englishVoiceName.trim()) {
      voiceConfig.englishVoiceName = cfg.englishVoiceName.trim();
      localStorage.setItem('jarvis_voice_en', voiceConfig.englishVoiceName);
    }
    if (typeof cfg.urduVoiceName === 'string' && cfg.urduVoiceName.trim()) {
      voiceConfig.urduVoiceName = cfg.urduVoiceName.trim();
      localStorage.setItem('jarvis_voice_ur', voiceConfig.urduVoiceName);
    }
    voiceDiagnostics.configuredVoice = voiceConfig.voiceName;
    if (voiceSelectEl) voiceSelectEl.value = voiceConfig.voiceName;
    if (perLangVoiceToggle) perLangVoiceToggle.checked = Boolean(voiceConfig.perLanguageVoiceEnabled);
    if (perLangVoiceBox) perLangVoiceBox.style.display = voiceConfig.perLanguageVoiceEnabled ? 'flex' : 'none';
    if (voiceEnSelectEl) voiceEnSelectEl.value = voiceConfig.englishVoiceName || voiceConfig.voiceName;
    if (voiceUrSelectEl) voiceUrSelectEl.value = voiceConfig.urduVoiceName || voiceConfig.voiceName;
    if (backupVoiceToggle) backupVoiceToggle.checked = Boolean(backupVoiceEnabled);
  }

  function recordVoiceDiagEvent(entry) {
    const check = entry.skipAssert ? { isAnomaly: false, expectedVoice: entry.voice } : assertVoiceConsistency(entry);
    const item = {
      time: new Date().toISOString().slice(11, 19),
      source: entry.source || 'none',
      voice: entry.voice || voiceConfig.voiceName,
      expectedVoice: check.expectedVoice || voiceConfig.voiceName,
      lang: entry.lang || 'en',
      acState: audioCtx ? audioCtx.state : 'uninitialized',
      latencyMs: Number(entry.latencyMs || 0),
      cached: Boolean(entry.cached),
      anomaly: Boolean(check.isAnomaly || entry.anomaly),
      note: entry.note || '',
    };
    voiceDiagnostics.lastSource = item.source;
    voiceDiagnostics.lastVoiceUsed = item.voice;
    voiceDiagnostics.lastLang = item.lang;
    voiceDiagnostics.lastLatencyMs = item.latencyMs;
    voiceDiagnostics.lastCached = item.cached;
    if (item.anomaly) voiceDiagnostics.anomalyCount += 1;
    voiceDiagnostics.events.unshift(item);
    if (voiceDiagnostics.events.length > 20) voiceDiagnostics.events.length = 20;
    if (activeTabName === 'memory' && activeMindSubtab === 'issues') {
      renderMindPane();
    }
    return item;
  }

  function setVoiceStatusChip(mode, label = '') {
    clearTimeout(backupVoiceChipTimer);
    voiceDiagnostics.backupActive = mode === 'backup';
    voiceDiagnostics.loadingActive = mode === 'loading';
    if (!backupVoiceChip) return;
    backupVoiceChip.classList.remove('loading', 'open');
    if (mode === 'backup') {
      backupVoiceChip.textContent = label ? `🔊 Backup voice (${label.slice(0, 18)})` : '🔊 Backup voice';
      backupVoiceChip.title = 'Backup browser speech active (user-enabled fallback)';
      backupVoiceChip.classList.add('open');
    } else if (mode === 'loading') {
      backupVoiceChip.textContent = label || '⏳ Voice loading';
      backupVoiceChip.title = 'Gemini voice unavailable — staying silent with text';
      backupVoiceChip.classList.add('loading', 'open');
      backupVoiceChipTimer = setTimeout(() => {
        backupVoiceChip.classList.remove('open', 'loading');
        voiceDiagnostics.loadingActive = false;
      }, 4000);
    }
  }

  function setBackupVoiceChip(active, voiceLabel = '') {
    setVoiceStatusChip(active ? 'backup' : 'off', voiceLabel);
  }

  function updateVoiceStatusLabel() {
    const sysVoice = document.getElementById('sys-voice-lbl');
    if (sysVoice) {
      if (outputMode === 'text') sysVoice.textContent = 'TEXT-ONLY';
      else if (!audioUnlocked) sysVoice.textContent = 'TAP TO ACTIVATE';
      else if (!greetingPrewarmed) sysVoice.textContent = 'PREPARING';
      else if (outputMode === 'voice') sysVoice.textContent = 'VOICE-ONLY';
      else sysVoice.textContent = 'READY';
    }
    if (audioPrompt) {
      audioPrompt.style.display = shouldSpeakOutput() && !audioUnlocked ? 'flex' : 'none';
    }
  }

  function normalizeOutputModeClient(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'text' || v === 'text_only' || v === 'text-only') return 'text';
    if (v === 'voice' || v === 'voice_only' || v === 'voice-only') return 'voice';
    return 'voice_text';
  }
  function shouldSpeakOutput() {
    return outputMode !== 'text';
  }
  function shouldShowAssistantText() {
    return outputMode !== 'voice';
  }
  function syncOutputModeUI(sendWs = false) {
    if (outputModeEl) outputModeEl.value = outputMode;
    document.querySelectorAll('#pop-output-seg .output-seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.outputMode === outputMode);
    });
    updateVoiceStatusLabel();
    if (chatOutputBanner && chatOutputBannerText) {
      if (outputMode === 'text') {
        chatOutputBannerText.textContent = '💬 Text-only mode — voice muted';
        chatOutputBanner.style.display = 'flex';
      } else if (outputMode === 'voice') {
        chatOutputBannerText.textContent = '🔊 Voice-only mode — assistant text hidden';
        chatOutputBanner.style.display = 'flex';
      } else {
        chatOutputBanner.style.display = 'none';
      }
    }
    if (sendWs && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'set_output_mode', mode: outputMode }));
    }
  }
  function setOutputMode(nextMode, notify = true) {
    const norm = normalizeOutputModeClient(nextMode);
    outputMode = norm;
    localStorage.setItem('jarvis_output_mode', norm);
    if (norm === 'text') {
      stopActiveAudioSource();
      audioQueue = [];
      clearLivePlaybackQueue();
      if (currentState === 'speaking') setState(activeCallType ? 'listening' : 'idle');
    } else {
      void ensureAudioUnlocked();
    }
    if (norm === 'voice') {
      setSubtitleText('');
    }
    syncOutputModeUI(true);
    if (notify) {
      const lbl = norm === 'text' ? 'Text only' : norm === 'voice' ? 'Voice only' : 'Voice + Text';
      showToast(`Output mode: ${lbl}`);
    }
  }

  function syncAnnounceKeySwitchToggles(sendWs = false) {
    if (keyAnnounceToggle) keyAnnounceToggle.checked = announceKeySwitches;
    if (popAnnounceToggle) popAnnounceToggle.checked = announceKeySwitches;
    if (sendWs && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'set_announce_key_switches', enabled: announceKeySwitches }));
    }
  }
  syncAnnounceKeySwitchToggles(false);
  [keyAnnounceToggle, popAnnounceToggle].forEach((el) => {
    if (!el) return;
    el.onchange = () => {
      announceKeySwitches = Boolean(el.checked);
      localStorage.setItem('jarvis_announce_key_switches', announceKeySwitches ? 'true' : 'false');
      syncAnnounceKeySwitchToggles(true);
      showToast(`Announce key switches: ${announceKeySwitches ? 'ON' : 'OFF'}`);
    };
  });
  document.getElementById('hud-notice-close')?.addEventListener('click', () => {
    clearTimeout(hudNoticeTimer);
    hudNoticeChip?.classList.remove('open');
  });

  // Ground-truth audio & mic state helper so HUD pill ALWAYS matches reality
  function isActuallyAudioActive() {
    const htmlPlaying = Boolean(fallbackAudioEl && !fallbackAudioEl.paused && !fallbackAudioEl.ended);
    const webAudioPlaying = Boolean(audioSourceNode);
    const liveAudioPlaying = liveScheduledSources.size > 0;
    const synthSpeaking = Boolean(('speechSynthesis' in window) && window.speechSynthesis.speaking);
    return Boolean(htmlPlaying || webAudioPlaying || liveAudioPlaying || synthSpeaking);
  }

  // Bidirectional status watchdog every 450ms:
  // - Never shows SPEAKING when silent
  // - Never shows IDLE while voice is playing
  // - Never overrides thinking/error/alert/entering transitions prematurely
  setInterval(() => {
    const audioActive = isActuallyAudioActive();
    const micCapturing = Boolean(isRecordingVoiceNote || vadSpeaking || liveVadActive || Date.now() < listeningHoldUntil);

    if (audioActive && currentState !== 'speaking') {
      setState('speaking');
    } else if (currentState === 'speaking' && !audioActive && !isPreparingAudio) {
      setState(micCapturing && activeCallType ? 'listening' : 'idle');
    } else if (
      micCapturing &&
      !audioActive &&
      currentState !== 'thinking' &&
      currentState !== 'listening' &&
      currentState !== 'error' &&
      currentState !== 'alert' &&
      currentState !== 'entering'
    ) {
      setState('listening');
    } else if (currentState === 'listening' && !micCapturing && !activeCallType) {
      setState('idle');
    }
  }, 450);

  const STATE_COLORS = { idle: '#10b981', listening: '#22D3EE', thinking: '#F5C26B', speaking: '#8B5CF6', entering: '#22D3EE', alert: '#EF4444', error: '#EF4444' };
  const TAB_ORDER = ['chat', 'tasks', 'contacts', 'socials', 'memory'];

  // Phase 6: Cinematic HUD FX, Synthesized Web Audio SFX, Mood & Telemetry State
  let particleField = null;
  let hudFxPref = localStorage.getItem('jarvis_hud_fx') || 'auto';
  let hudFxEffective = 'full';
  let sfxEnabled = localStorage.getItem('jarvis_hud_sfx') !== 'false';
  let sfxAudioCtx = null;
  let currentMood = 'neutral';
  let activeHudCity = localStorage.getItem('jarvis_hud_city') || '';
  let resolvedLocationCtx = null;
  let lastTimeDebugInfo = null;
  let browserGeoCoords = null;
  let geoPermissionDenied = false;
  let geoPermissionState = 'unknown';
  let lastGeoError = '';
  let geoWatchId = null;
  let lastBrowserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const liveTranscriptLog = [];
  let memSearchQuery = '';
  let memRagResults = null;
  let memClearPending = false;
  let fpsFrames = 0;
  let fpsLastTs = performance.now();
  let currentFps = 60;
  let avgFrameMs = 16.7;
  let avgRenderMs = 2.0;
  let lowFpsStreakSec = 0;
  let adaptivePixelRatioOverride = null;
  let alertResetTimer = null;
  const fxDiagnostics = {
    reason: 'Desktop GPU (Auto)',
    gpuRenderer: 'Detecting...',
    isSoftwareWebGL: false,
    cores: Number(navigator.hardwareConcurrency || 0),
    memGb: Number(navigator.deviceMemory || 0),
    dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
    targetPixelRatio: 1,
  };

  let lastVoiceRmsCss = '';
  let lastBarsIdle = false;
  const lastSpectrumHeights = new Array(spectrumBars.length).fill('');
  const lastVrmExpr = { happy: -1, sad: -1, blink: -1, aa: -1, oh: -1 };
  let clientTurnTiming = null;
  const clientLatencyHistory = [];
  let dashRefreshDebounceTimer = null;

  function scheduleDashboardRefresh(delayMs = 700) {
    if (dashRefreshDebounceTimer) clearTimeout(dashRefreshDebounceTimer);
    dashRefreshDebounceTimer = setTimeout(() => {
      dashRefreshDebounceTimer = null;
      void refreshDashboard();
    }, delayMs);
  }

  function updateHudLatencyReadout() {
    const el = document.getElementById('hud-latency-readout');
    if (!el) return;
    const latest = clientLatencyHistory[0] || latestDash?.latency_telemetry?.summary?.lastTurn || null;
    if (!latest) {
      el.textContent = 'LATENCY: --';
      return;
    }
    const ttft = Math.round(latest.clientTtftMs ?? latest.llmTtftMs ?? 0);
    const e2e = Math.round(latest.clientE2eMs ?? latest.serverTotalMs ?? 0);
    el.textContent = `TTFT ${ttft}ms • E2E ${e2e}ms`;
  }

  function markClientFirstAudio() {
    if (!clientTurnTiming || clientTurnTiming.ttfaMs !== null) return;
    clientTurnTiming.ttfaMs = Math.round(performance.now() - clientTurnTiming.sentAt);
    updateHudLatencyReadout();
  }

  function detectHardwareFxMode() {
    try {
      const cores = Number(navigator.hardwareConcurrency || 0);
      const memGb = Number(navigator.deviceMemory || 0);
      fxDiagnostics.cores = cores;
      fxDiagnostics.memGb = memGb;
      fxDiagnostics.dpr = Number((window.devicePixelRatio || 1).toFixed(2));

      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        fxDiagnostics.reason = 'OS prefers-reduced-motion';
        return 'lite';
      }
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      if (!gl) {
        fxDiagnostics.gpuRenderer = 'Unavailable';
        fxDiagnostics.isSoftwareWebGL = true;
        fxDiagnostics.reason = 'WebGL context unavailable';
        return 'lite';
      }
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      let rendererStr = '';
      if (ext) {
        rendererStr = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
      } else {
        rendererStr = String(gl.getParameter(gl.RENDERER) || '');
      }
      fxDiagnostics.gpuRenderer = rendererStr || 'Hardware WebGL';
      if (/SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(rendererStr)) {
        fxDiagnostics.isSoftwareWebGL = true;
        fxDiagnostics.reason = `Software WebGL (${rendererStr.slice(0, 42)})`;
        return 'lite';
      }
      fxDiagnostics.isSoftwareWebGL = false;
      if (IS_MOBILE && ((memGb && memGb <= 2) || (cores && cores <= 2))) {
        fxDiagnostics.reason = `Mobile low-spec (${cores || '?'}c / ${memGb || '?'}GB)`;
        return 'lite';
      }
      if (cores && cores < 2) {
        fxDiagnostics.reason = `Single-core CPU (${cores}c)`;
        return 'lite';
      }
      fxDiagnostics.reason = `Hardware GPU (${cores || '?'}c, DPR ${fxDiagnostics.dpr})`;
    } catch {
      fxDiagnostics.reason = 'Hardware GPU (default)';
    }
    return 'full';
  }

  function applyHudFxMode(pref = hudFxPref) {
    hudFxPref = (pref === 'full' || pref === 'lite' || pref === 'auto') ? pref : 'auto';
    localStorage.setItem('jarvis_hud_fx', hudFxPref);
    adaptivePixelRatioOverride = null;
    lowFpsStreakSec = 0;
    if (hudFxPref === 'auto') {
      hudFxEffective = detectHardwareFxMode();
    } else {
      detectHardwareFxMode();
      hudFxEffective = hudFxPref;
      fxDiagnostics.reason = `Manual ${hudFxPref.toUpperCase()} override`;
    }
    const targetPr = hudFxEffective === 'lite' ? 1 : Math.min(window.devicePixelRatio || 1, 1.75);
    fxDiagnostics.targetPixelRatio = Number(targetPr.toFixed(2));
    document.body.dataset.hudFx = hudFxEffective;
    if (renderer) {
      renderer.setPixelRatio(targetPr);
      renderer.toneMapping = hudFxEffective === 'lite' ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    }
    if (particleField) {
      particleField.visible = true;
    }
    const fxBtn = document.getElementById('hud-fx-cycle-btn');
    if (fxBtn) fxBtn.textContent = `FX: ${hudFxPref.toUpperCase()} (${hudFxEffective.toUpperCase()})`;
    const perfEl = document.getElementById('hud-perf-readout');
    if (perfEl) perfEl.textContent = `${currentFps} FPS • ${hudFxEffective.toUpperCase()} FX`;
  }

  function playHudSfx(kind = 'click') {
    if (!sfxEnabled) return;
    try {
      if (!sfxAudioCtx) sfxAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (sfxAudioCtx.state === 'suspended') {
        void sfxAudioCtx.resume().catch(() => {});
        if (sfxAudioCtx.state !== 'running') return;
      }
      const now = sfxAudioCtx.currentTime;
      const playTone = (freq, endFreq, dur, gainPeak, type = 'sine', delay = 0) => {
        const osc = sfxAudioCtx.createOscillator();
        const g = sfxAudioCtx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now + delay);
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + delay + dur);
        g.gain.setValueAtTime(0.0001, now + delay);
        g.gain.linearRampToValueAtTime(gainPeak, now + delay + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
        osc.connect(g);
        g.connect(sfxAudioCtx.destination);
        osc.start(now + delay);
        osc.stop(now + delay + dur + 0.02);
      };
      if (kind === 'boot') {
        playTone(320, 640, 0.18, 0.035, 'triangle', 0);
        playTone(640, 960, 0.22, 0.035, 'sine', 0.14);
      } else if (kind === 'tab') {
        playTone(540, 760, 0.075, 0.02, 'sine', 0);
      } else if (kind === 'send') {
        playTone(480, 880, 0.09, 0.024, 'triangle', 0);
      } else if (kind === 'alert') {
        playTone(740, 520, 0.14, 0.04, 'sawtooth', 0);
        playTone(740, 520, 0.14, 0.04, 'sawtooth', 0.16);
      } else {
        playTone(660, 820, 0.055, 0.018, 'sine', 0);
      }
    } catch {}
  }

  function syncSfxButtons() {
    const b1 = document.getElementById('btn-sfx-toggle');
    const b2 = document.getElementById('mob-sfx-toggle');
    const b3 = document.getElementById('hud-sfx-btn');
    if (b1) { b1.textContent = sfxEnabled ? '🔊 SFX: ON' : '🔇 SFX: OFF'; b1.classList.toggle('active', sfxEnabled); }
    if (b2) { b2.textContent = sfxEnabled ? '🔊 SFX: ON' : '🔇 SFX: OFF'; b2.classList.toggle('active', sfxEnabled); }
    if (b3) { b3.textContent = sfxEnabled ? '🔊 SFX: ON' : '🔇 SFX: OFF'; b3.classList.toggle('active', sfxEnabled); }
  }

  function setMood(mood = 'neutral') {
    const allowed = ['neutral', 'tired', 'stressed', 'happy', 'angry', 'rushed'];
    currentMood = allowed.includes(mood) ? mood : 'neutral';
    document.body.dataset.mood = currentMood;
    const pill = document.getElementById('hud-mood-pill');
    const deckMood = document.getElementById('hud-deck-mood');
    if (pill) pill.textContent = currentMood.toUpperCase();
    if (deckMood) deckMood.textContent = `MOOD: ${currentMood.toUpperCase()}`;
  }

  function runBootSequence() {
    const overlay = document.getElementById('jarvis-boot-overlay');
    if (!overlay) return;
    const skipBtn = document.getElementById('boot-skip-btn');
    const dismiss = () => {
      if (overlay.classList.contains('done')) return;
      overlay.classList.add('done');
      setTimeout(() => { overlay.style.display = 'none'; }, 460);
    };
    if (skipBtn) skipBtn.onclick = dismiss;
    if (hudFxEffective === 'lite' || sessionStorage.getItem('jarvis_boot_shown') === '1') {
      overlay.style.display = 'none';
      return;
    }
    sessionStorage.setItem('jarvis_boot_shown', '1');
    const rows = Array.from(document.querySelectorAll('[data-boot-step]'));
    rows.forEach((row, idx) => {
      setTimeout(() => {
        row.classList.add('ok');
        const st = row.querySelectorAll('span')[1];
        if (st) st.textContent = 'ONLINE';
      }, 220 * (idx + 1));
    });
    setTimeout(dismiss, 1280);
  }

  function recordLiveTranscript(role, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    liveTranscriptLog.unshift({
      role: role === 'user' ? 'YOU' : role === 'system' ? 'SYS' : 'JARVIS',
      text: clean.slice(0, 220),
      time: formatTimeNow(),
    });
    if (liveTranscriptLog.length > 24) liveTranscriptLog.length = 24;
    renderHudTranscriptFeed();
  }

  function getActiveBrowserOrResolvedTz() {
    return resolvedLocationCtx?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }

  function isValidGeoCoords(lat, lon) {
    if (lat === null || lat === undefined || lon === null || lon === undefined) return false;
    if (typeof lat === 'boolean' || typeof lon === 'boolean') return false;
    if (typeof lat === 'string' && !lat.trim()) return false;
    if (typeof lon === 'string' && !lon.trim()) return false;
    const latNum = typeof lat === 'number' ? lat : Number(String(lat).trim());
    const lonNum = typeof lon === 'number' ? lon : Number(String(lon).trim());
    if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return false;
    if (Math.abs(latNum) > 90 || Math.abs(lonNum) > 180) return false;
    if (Math.abs(latNum) < 0.0001 && Math.abs(lonNum) < 0.0001) return false;
    return true;
  }

  function isKnownLocCity(city) {
    const clean = String(city || '').trim();
    if (!clean) return false;
    const lower = clean.toLowerCase();
    if (
      lower === 'unknown' ||
      lower === 'location unavailable' ||
      lower === 'unavailable' ||
      lower === 'n/a' ||
      lower === 'null' ||
      lower === 'undefined'
    ) {
      return false;
    }
    if (/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(clean)) return false;
    return true;
  }

  function getTzDisplayMeta(tz, dateInput = new Date()) {
    const safeTz = tz || 'UTC';
    const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
    let abbrev = '';
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: safeTz, timeZoneName: 'short' }).formatToParts(d);
      const found = parts.find(p => p.type === 'timeZoneName')?.value?.trim() || '';
      if (found && !/^GMT(?:[+-]|$)/i.test(found)) {
        abbrev = found;
      }
    } catch {}
    let offsetLabel = '';
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: safeTz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      }).formatToParts(d);
      const get = (t) => Number(parts.find(p => p.type === t)?.value || 0);
      const h = get('hour') === 24 ? 0 : get('hour');
      const zonedMs = Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'));
      const offsetMins = Math.round((zonedMs - Math.floor(d.getTime() / 1000) * 1000) / 60000);
      const sign = offsetMins >= 0 ? '+' : '-';
      const abs = Math.abs(offsetMins);
      offsetLabel = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    } catch {
      offsetLabel = 'UTC';
    }
    return { abbrev: abbrev || offsetLabel, offsetLabel };
  }

  function getSourceBadgeIcon(source) {
    switch (source) {
      case 'gps': return '🛰️';
      case 'ip': return '🌐';
      case 'manual': return '📌';
      case 'memory': return '💾';
      case 'default': return '⚙️';
      default: return '❓';
    }
  }

  const autoWeatherFetchedCities = new Set();

  function applyResolvedContext(loc, debug = null, virtualLifeSnap = null) {
    if (loc) {
      resolvedLocationCtx = loc;
    }
    if (debug) {
      lastTimeDebugInfo = debug;
    }
    if (virtualLifeSnap) {
      if (!latestDash) latestDash = {};
      latestDash.virtual_life = virtualLifeSnap;
    }
    if (loc) {
      renderLocationTelemetry(loc);
      updateHudClock();
      if (isAuthed && isKnownLocCity(loc.city) && typeof loc.temperatureC !== 'number' && !activeHudCity && !autoWeatherFetchedCities.has(loc.city)) {
        autoWeatherFetchedCities.add(loc.city);
        void fetchHudWeather('');
      }
    }
    if (activeTabName === 'memory' && activeMindSubtab === 'issues') {
      renderMindPane();
    }
  }

  function renderLocationTelemetry(loc) {
    if (!loc) return;
    const mini = document.getElementById('hud-mini-weather');
    const chip = document.getElementById('hud-manual-loc-chip');
    const chipTxt = document.getElementById('hud-manual-loc-text');
    const enableBtn = document.getElementById('hud-enable-loc-btn');
    const hintEl = document.getElementById('hud-loc-hint');
    const icon = getSourceBadgeIcon(loc.source);
    const knownCity = isKnownLocCity(loc.city);
    const validCoords = isValidGeoCoords(loc.lat, loc.lon);
    const cityLabel = knownCity
      ? loc.city
      : (validCoords ? `${Number(loc.lat).toFixed(2)}, ${Number(loc.lon).toFixed(2)}` : 'Location unavailable');

    if (mini) {
      if (!knownCity && !validCoords) {
        mini.textContent = `${icon} Location unavailable`;
      } else if (typeof loc.temperatureC === 'number') {
        mini.textContent = `${icon} ${cityLabel} • ${loc.temperatureC}°C`;
      } else {
        mini.textContent = `${icon} ${cityLabel}`;
      }
      mini.title = `Source: ${String(loc.source || 'unknown').toUpperCase()} (${loc.timezone})`;
    }
    if (chip && chipTxt) {
      if (loc.source === 'manual' && loc.manualCity) {
        chip.style.display = 'inline-flex';
        chipTxt.textContent = `Location: ${loc.manualCity} (manual)`;
      } else {
        chip.style.display = 'none';
      }
    }
    if (enableBtn) {
      const showEnable = (loc.source !== 'gps' && loc.source !== 'manual') || geoPermissionDenied || Boolean(loc.permissionDenied) || (!knownCity && !validCoords);
      enableBtn.style.display = showEnable ? 'inline-flex' : 'none';
    }
    if (hintEl) {
      const isDenied = (geoPermissionDenied || Boolean(loc.permissionDenied)) && loc.source !== 'gps';
      if (isDenied) {
        hintEl.textContent = 'Click the lock icon in the address bar -> Location -> Allow';
        hintEl.style.display = 'block';
      } else {
        hintEl.style.display = 'none';
        hintEl.textContent = '';
      }
    }
    const coordEl = document.getElementById('hud-map-coords');
    if (coordEl && !activeHudCity) {
      if (knownCity && validCoords) {
        coordEl.textContent = `${loc.city.toUpperCase()} ${Number(loc.lat).toFixed(2)}° ${Number(loc.lon).toFixed(2)}°`;
      } else if (knownCity) {
        coordEl.textContent = loc.city.toUpperCase();
      } else {
        coordEl.textContent = 'LOCATION UNAVAILABLE';
      }
    }
  }

  function buildClientContextPayload() {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const hasCoords = isValidGeoCoords(browserGeoCoords?.lat, browserGeoCoords?.lon);
    return {
      timezone: tz,
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
      locale: navigator.language || 'en-US',
      lat: hasCoords ? Number(browserGeoCoords.lat) : null,
      lon: hasCoords ? Number(browserGeoCoords.lon) : null,
      accuracy: hasCoords && Number.isFinite(Number(browserGeoCoords?.accuracy)) ? Number(browserGeoCoords.accuracy) : null,
      city: hasCoords && isKnownLocCity(browserGeoCoords?.city) ? browserGeoCoords.city : null,
      country: hasCoords && browserGeoCoords?.country ? browserGeoCoords.country : null,
      permissionDenied: geoPermissionDenied,
      permissionState: geoPermissionState,
      geoError: lastGeoError || null,
    };
  }

  async function sendClientContext(viaHttp = true) {
    const payload = buildClientContextPayload();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'client_context', ...payload }));
    }
    if (liveWs?.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify({ type: 'client_context', ...payload }));
    }
    if (viaHttp && isAuthed) {
      try {
        const r = await apiFetch('/api/context', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (r.ok) {
          const d = await r.json();
          applyResolvedContext(d.location, d.debug, d.virtual_life);
        }
      } catch {}
    }
  }

  function distanceKmBetween(lat1, lon1, lat2, lon2) {
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function acceptBrowserCoords(pos) {
    const lat = pos?.coords?.latitude;
    const lon = pos?.coords?.longitude;
    const accuracy = pos?.coords?.accuracy ?? null;
    if (!isValidGeoCoords(lat, lon)) {
      lastGeoError = 'Invalid (0,0) coordinates ignored';
      return;
    }
    const prev = browserGeoCoords;
    if (prev && isValidGeoCoords(prev.lat, prev.lon) && distanceKmBetween(prev.lat, prev.lon, lat, lon) < 1.5 && Date.now() - (prev.ts || 0) < 15 * 60_000) {
      geoPermissionDenied = false;
      geoPermissionState = 'granted';
      lastGeoError = '';
      if (resolvedLocationCtx) renderLocationTelemetry(resolvedLocationCtx);
      return;
    }
    browserGeoCoords = { lat: Number(lat), lon: Number(lon), accuracy, ts: Date.now() };
    geoPermissionDenied = false;
    geoPermissionState = 'granted';
    lastGeoError = '';
    try { localStorage.setItem('jarvis_geo_cache', JSON.stringify(browserGeoCoords)); } catch {}
    if (resolvedLocationCtx) renderLocationTelemetry(resolvedLocationCtx);
    void sendClientContext(true).then(() => {
      if (!activeHudCity) void fetchHudWeather('');
    });
  }

  function handleGeolocationFailure(err, interactive = false) {
    const code = Number(err?.code || 0);
    if (code === 1) {
      geoPermissionDenied = true;
      geoPermissionState = 'denied';
      lastGeoError = 'PERMISSION_DENIED: Location access blocked';
      browserGeoCoords = null;
      try { localStorage.removeItem('jarvis_geo_cache'); } catch {}
      const hintEl = document.getElementById('hud-loc-hint');
      if (hintEl) {
        hintEl.textContent = 'Click the lock icon in the address bar -> Location -> Allow';
        hintEl.style.display = 'block';
      }
      if (interactive) {
        showToast('Location denied. Click the lock icon in the address bar -> Location -> Allow');
      }
    } else if (code === 2) {
      geoPermissionDenied = false;
      lastGeoError = 'POSITION_UNAVAILABLE: Device location unavailable';
      if (interactive) showToast('Device GPS position unavailable — using fallback.');
    } else if (code === 3) {
      lastGeoError = 'TIMEOUT: GPS lookup timed out';
      if (interactive) showToast('GPS request timed out — please try again.');
    } else {
      lastGeoError = String(err?.message || 'Geolocation failed');
      if (interactive) showToast('Could not detect GPS location.');
    }
    if (resolvedLocationCtx) renderLocationTelemetry(resolvedLocationCtx);
    if (activeTabName === 'memory' && activeMindSubtab === 'issues') renderMindPane();
    void sendClientContext(true);
  }

  function startGeoWatchIfNeeded() {
    if (!geoWatchId && ('geolocation' in navigator)) {
      geoWatchId = navigator.geolocation.watchPosition(acceptBrowserCoords, () => {}, {
        enableHighAccuracy: false, maximumAge: 10 * 60_000, timeout: 15000,
      });
    }
  }

  function requestBrowserLocation(interactive = false) {
    try {
      const cachedRaw = localStorage.getItem('jarvis_geo_cache');
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (cached && isValidGeoCoords(cached.lat, cached.lon) && Date.now() - Number(cached.ts || 0) < 15 * 60_000) {
          if (!interactive) browserGeoCoords = cached;
        } else {
          localStorage.removeItem('jarvis_geo_cache');
        }
      }
    } catch {
      try { localStorage.removeItem('jarvis_geo_cache'); } catch {}
    }

    if (!('geolocation' in navigator)) {
      geoPermissionDenied = false;
      geoPermissionState = 'unknown';
      lastGeoError = 'Geolocation unsupported by browser';
      if (interactive) showToast('Geolocation is not supported in this browser.');
      void sendClientContext(true);
      return;
    }

    const askedBefore = localStorage.getItem('jarvis_geo_asked') === '1';
    if (!interactive && askedBefore && !browserGeoCoords) {
      if (navigator.permissions?.query) {
        navigator.permissions.query({ name: 'geolocation' }).then((status) => {
          geoPermissionState = status.state;
          geoPermissionDenied = status.state === 'denied';
          if (status.state === 'denied') {
            lastGeoError = 'PERMISSION_DENIED: Location access blocked';
          }
          if (status.state === 'granted') {
            navigator.geolocation.getCurrentPosition(
              acceptBrowserCoords,
              (err) => handleGeolocationFailure(err, false),
              { enableHighAccuracy: false, maximumAge: 10 * 60_000, timeout: 8000 }
            );
          } else {
            void sendClientContext(true);
          }
        }).catch(() => void sendClientContext(true));
        return;
      }
    }

    localStorage.setItem('jarvis_geo_asked', '1');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        acceptBrowserCoords(pos);
        startGeoWatchIfNeeded();
      },
      (err) => handleGeolocationFailure(err, interactive),
      { enableHighAccuracy: Boolean(interactive), maximumAge: interactive ? 0 : 10 * 60_000, timeout: 10000 }
    );
  }

  async function clearManualLocationOverride() {
    try {
      const r = await apiFetch('/api/location/manual', { method: 'DELETE' });
      if (r.ok) {
        const d = await r.json();
        activeHudCity = '';
        localStorage.removeItem('jarvis_hud_city');
        applyResolvedContext(d.location, d.debug, d.virtual_life);
        void fetchHudWeather('');
        showToast('Returned to automatic location detection.');
      }
    } catch {
      showToast('Could not clear manual location.');
    }
  }

  // Live HUD Clock driven dynamically by active client or manual override IANA timezone
  function updateHudClock() {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    if (browserTz !== lastBrowserTz) {
      lastBrowserTz = browserTz;
      void sendClientContext(true);
    }
    const tz = getActiveBrowserOrResolvedTz();
    const { abbrev, offsetLabel } = getTzDisplayMeta(tz);
    const tzBadge = abbrev === offsetLabel ? offsetLabel : `${abbrev} • ${offsetLabel}`;
    const now = new Date();
    const clk = document.getElementById('hud-clock');
    const dt = document.getElementById('hud-date');
    try {
      if (clk) clk.textContent = now.toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
      if (dt) dt.textContent = `${now.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' })} • ${tzBadge}`;
    } catch {
      if (clk) clk.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (dt) dt.textContent = `${now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} • ${tzBadge}`;
    }
  }
  updateHudClock();
  setInterval(updateHudClock, 15000);
  setInterval(() => {
    if (isAuthed && !geoPermissionDenied && ('geolocation' in navigator)) {
      navigator.geolocation.getCurrentPosition(acceptBrowserCoords, () => {}, {
        enableHighAccuracy: false, maximumAge: 10 * 60_000, timeout: 8000,
      });
    }
  }, 15 * 60_000);

  function showToast(msg, variant = 'info', actionBtn = null) {
    const box = document.getElementById('toast-container');
    const t = document.createElement('div');
    t.className = variant === 'warn' ? 'toast warn' : variant === 'error' ? 'toast error' : 'toast';
    t.appendChild(document.createTextNode(msg));
    const buttons = Array.isArray(actionBtn) ? actionBtn : (actionBtn ? [actionBtn] : []);
    buttons.forEach((act) => {
      if (act && act.label && typeof act.onClick === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sw-reload-btn';
        btn.textContent = act.label;
        btn.onclick = () => {
          try { act.onClick(); } finally { t.remove(); }
        };
        t.appendChild(btn);
      }
    });
    box.appendChild(t);
    setTimeout(() => t.remove(), buttons.length ? 14000 : 3400);
  }

  function showHudNoticeChip(text, severity = 'info', kind = 'info') {
    const clean = String(text || '').trim();
    if (!clean) return;
    const icon = kind === 'key_switch' ? '🔑' : kind === 'rate_limit' ? '⏳' : kind === 'fallback' ? '🔄' : severity === 'error' ? '⚠️' : 'ℹ️';
    if (hudNoticeChip && hudNoticeText && hudNoticeIcon) {
      hudNoticeIcon.textContent = icon;
      hudNoticeText.textContent = clean;
      hudNoticeChip.dataset.severity = severity;
      hudNoticeChip.classList.add('open');
      clearTimeout(hudNoticeTimer);
      hudNoticeTimer = setTimeout(() => { hudNoticeChip.classList.remove('open'); }, 6500);
    }
    showToast(`${icon} ${clean}`, severity);
  }

  function handleSystemNotice(msg) {
    if (!msg) return;
    if (msg.active_key) updateActiveKeyBadge(msg.active_key);
    const kind = msg.kind || 'info';
    const severity = msg.severity || (kind === 'error' ? 'error' : (kind === 'rate_limit' || kind === 'fallback') ? 'warn' : 'info');
    const noticeText = String(msg.text || 'System notice').trim();

    showHudNoticeChip(noticeText, severity, kind);
    if (kind === 'key_switch') refreshDashboard();

    // Only announce key switch by voice if enabled AND output mode allows voice (never silent browser fallback)
    if (kind === 'key_switch' && announceKeySwitches && shouldSpeakOutput()) {
      if (msg.audio_base64 && (msg.tts_source || 'gemini') === 'gemini') {
        playAudioBase64(msg.audio_base64, '', false, msg.audio_mime || 'audio/wav', false, {
          requestId: msg.request_id,
          source: 'gemini',
          voiceName: msg.voice_name,
          language: msg.detected_language || 'en',
          latencyMs: msg.tts_latency_ms || 0,
        });
      } else if (backupVoiceEnabled && (msg.announcement || noticeText)) {
        speakBrowserFallback(msg.announcement || noticeText, false, false, { requestId: msg.request_id });
      }
    }

    // If a terminal notice ends the active thinking request, exit thinking cleanly without adding to chat or TTS
    const matchesCurrent = !msg.request_id || msg.request_id === latestReqId;
    if (msg.done && matchesCurrent && currentState === 'thinking') {
      clearThinkingTimers();
      clearErrorTimer();
      latestReqId = `notice-${++requestSeq}`;
      if (severity === 'error') {
        setState('error', null, { message: noticeText, keepSubtitle: true });
        playHudSfx('alert');
      } else {
        setState(activeCallType ? 'listening' : 'idle', null, { keepSubtitle: true });
      }
    }
  }

  function labelForActionUrl(url) {
    const u = String(url || '').toLowerCase();
    if (u.startsWith('whatsapp://')) return '📱 Open WhatsApp App ↗';
    if (u.includes('web.whatsapp.com') || u.includes('wa.me')) return '💬 Open WhatsApp Web ↗';
    if (u.startsWith('vnd.youtube://') || u.includes('youtube')) return '▶️ Open YouTube ↗';
    if (u.startsWith('instagram://') || u.includes('instagram') || u.includes('ig.me')) return '📸 Open Instagram ↗';
    if (u.startsWith('fb://') || u.includes('facebook') || u.includes('m.me')) return '📘 Open Facebook ↗';
    if (u.startsWith('tiktok://') || u.includes('tiktok')) return '🎵 Open TikTok ↗';
    if (u.includes('/api/files/')) return '⬇️ Download File';
    if (u.startsWith('tel:')) return '📞 Dial Number ↗';
    if (u.startsWith('sms:')) return '💬 Open SMS ↗';
    if (u.startsWith('mailto:')) return '✉️ Open Email ↗';
    return '🔗 Open Link ↗';
  }

  let handledAutoFiles = new Set();

  const BLOCKED_FINANCIAL_SCHEMES_RE = /^(sadapay|nayapay|easypaisa|jazzcash|raast|paypal|venmo|cashapp|metamask|trust|phantom|binance|coinbase|1password|bitwarden|lastpass|dashlane|keepass):/i;
  const BLOCKED_FINANCIAL_KEYWORDS_RE = /\b(hbl|meezan|meezanbank|ubl|ubldigital|mcb|alfalah|bankalfalah|alliedbank|abl|askari|faysalbank|jsbl|soneribank|habibmetro|nayapay|sadapay|easypaisa|jazzcash|raast|zindigi|upaisa|paypal|stripe|wise|revolut|payoneer|binance|coinbase|kraken|okx|bybit|metamask|trustwallet|phantom|ledger|trezor|1password|bitwarden|lastpass|dashlane|keepass|chase|bankofamerica|wellsfargo|citibank|hsbc|barclays|lloyds|monzo|starlingbank|netbanking|seed\s*phrase|wallet\s*connect|bank\s*login)\b/i;

  function isBlockedFinancialClient(raw) {
    const s = String(raw || '').trim();
    if (!s) return false;
    if (BLOCKED_FINANCIAL_SCHEMES_RE.test(s)) return true;
    try {
      const parsed = new URL(s);
      const hostAndPath = `${parsed.hostname} ${parsed.pathname}`.toLowerCase();
      if (BLOCKED_FINANCIAL_KEYWORDS_RE.test(hostAndPath)) return true;
    } catch {}
    return BLOCKED_FINANCIAL_KEYWORDS_RE.test(s);
  }

  function isSafeClientUrl(rawUrl, allowNative = false) {
    const u = String(rawUrl || '').trim();
    if (!u) return false;
    if (/^(intent|file|content|javascript|data|vbscript):/i.test(u)) return false;
    if (isBlockedFinancialClient(u)) return false;
    if (u.startsWith('/api/files/') || u.startsWith('/face/')) return true;
    if (/^https?:\/\//i.test(u)) return true;
    if (allowNative && /^(tel:|mailto:|whatsapp:|vnd\.youtube:|instagram:|fb:|tiktok:|twitter:|linkedin:|geo:)/i.test(u)) {
      return true;
    }
    return false;
  }

  function openRawUrl(url) {
    if (isBlockedFinancialClient(url)) {
      showToast('🛡️ Blocked by Jarvis Financial App Shield', 'error');
      return;
    }
    if (!isSafeClientUrl(url, true)) {
      showToast('🛡️ Unsafe or unsupported link blocked', 'warn');
      return;
    }
    if (/^(tel:|mailto:|whatsapp:|vnd\.youtube:|instagram:|fb:|tiktok:|twitter:|linkedin:|geo:)/i.test(url)) {
      try { window.location.href = url; } catch {}
      return;
    }
    try {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {}
  }

  function showActionBanner(url, altLabel = null, altHandler = null) {
    if (isBlockedFinancialClient(url)) {
      showToast('🛡️ Blocked by Jarvis Financial App Shield', 'error');
      return;
    }
    if (!isSafeClientUrl(url, true)) return;
    const link = document.getElementById('action-banner-link');
    const sep = document.getElementById('action-banner-sep');
    const altBtn = document.getElementById('action-banner-alt');
    link.href = url;
    link.textContent = labelForActionUrl(url);
    link.onclick = null;
    if (altLabel && altHandler) {
      altBtn.textContent = altLabel;
      altBtn.style.display = 'inline-block';
      sep.style.display = 'inline-block';
      altBtn.onclick = altHandler;
    } else {
      altBtn.style.display = 'none';
      sep.style.display = 'none';
      altBtn.onclick = null;
    }
    actionBanner.style.display = 'flex';
  }

  async function fetchVaultBlobWithExpiringLink(fileObj) {
    let dlUrl = `/api/files/${encodeURIComponent(fileObj.id)}/download`;
    try {
      const tokRes = await apiFetch(`/api/files/${encodeURIComponent(fileObj.id)}/download-token`, { method: 'POST' });
      if (tokRes.ok) {
        const tokData = await tokRes.json();
        if (tokData?.url && isSafeClientUrl(tokData.url, false)) dlUrl = tokData.url;
      }
    } catch {}
    return apiFetch(dlUrl);
  }

  async function downloadWorkspaceFile(fileObj) {
    if (!fileObj?.id) return;
    try {
      const res = await fetchVaultBlobWithExpiringLink(fileObj);
      if (!res.ok) { showToast('Could not download file'); return; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileObj.filename || 'Jarvis_Report.xlsx';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`⬇️ Downloaded ${fileObj.filename}`);
    } catch {
      showToast('Download failed');
    }
  }

  async function saveFileToPcDocuments(fileObj) {
    if (!fileObj?.id) return;
    try {
      const res = await fetchVaultBlobWithExpiringLink(fileObj);
      if (!res.ok) { showToast('Could not fetch file'); return; }
      const blob = await res.blob();
      if ('showSaveFilePicker' in window) {
        try {
          const ext = fileObj.format ? `.${fileObj.format}` : '.xlsx';
          const handle = await window.showSaveFilePicker({
            suggestedName: fileObj.filename || 'Jarvis_Report.xlsx',
            startIn: 'documents',
            types: [{
              description: 'Document / Spreadsheet',
              accept: { [fileObj.mime_type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']: [ext] },
            }],
          });
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          showToast(`💾 Saved "${fileObj.filename}" to your chosen folder!`);
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileObj.filename || 'Jarvis_Report.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`⬇️ Downloaded "${fileObj.filename}"`);
    } catch {
      showToast('Could not save file');
    }
  }

  function handleCreatedFile(fileObj, autoDownload = true) {
    if (!fileObj) return;
    if (latestDash) {
      const existing = (latestDash.files || []).filter(f => f.id !== fileObj.id);
      latestDash.files = [fileObj, ...existing].slice(0, 30);
      renderMindPane();
    }
    const link = document.getElementById('action-banner-link');
    const sep = document.getElementById('action-banner-sep');
    const altBtn = document.getElementById('action-banner-alt');
    link.href = '#';
    link.textContent = `⬇️ ${fileObj.filename}`;
    link.onclick = (e) => { e.preventDefault(); downloadWorkspaceFile(fileObj); };
    altBtn.textContent = '💾 Save to Documents';
    altBtn.style.display = 'inline-block';
    sep.style.display = 'inline-block';
    altBtn.onclick = () => saveFileToPcDocuments(fileObj);
    actionBanner.style.display = 'flex';
    if (autoDownload && !handledAutoFiles.has(fileObj.id)) {
      handledAutoFiles.add(fileObj.id);
      downloadWorkspaceFile(fileObj);
    }
  }

  function openExternalOrNative(url, nativeUrl = null, fileObj = null) {
    if (fileObj) {
      handleCreatedFile(fileObj, true);
      return;
    }
    if (!url && !nativeUrl) return;

    let desktopUrl = url || '';
    if (!IS_MOBILE && desktopUrl.includes('wa.me/')) {
      desktopUrl = desktopUrl.replace(/https?:\/\/wa\.me\/(\d*)(\?[^#]*)?/i, (_, num, qs) => {
        const params = new URLSearchParams((qs || '').replace(/^\?/, ''));
        if (num) params.set('phone', num);
        const query = params.toString();
        return `https://web.whatsapp.com/${query ? 'send?' + query : ''}`;
      });
    }

    if (IS_MOBILE && nativeUrl) {
      showActionBanner(nativeUrl, '🌐 Web Fallback', () => openRawUrl(url));
      openRawUrl(nativeUrl);
      return;
    }

    showActionBanner(desktopUrl);
    openRawUrl(desktopUrl);
  }

  function openPlatformClient(platform) {
    const p = String(platform || '').toLowerCase();
    const map = {
      whatsapp:  { mob: 'https://wa.me/', native: 'whatsapp://send', web: 'https://web.whatsapp.com/' },
      instagram: { mob: 'https://www.instagram.com/', native: 'instagram://app', web: 'https://www.instagram.com/' },
      facebook:  { mob: 'https://m.facebook.com/', native: 'fb://feed', web: 'https://www.facebook.com/' },
      tiktok:    { mob: 'https://www.tiktok.com/', native: 'tiktok://', web: 'https://www.tiktok.com/' },
      twitter:   { mob: 'https://x.com/', native: 'twitter://', web: 'https://x.com/' },
      linkedin:  { mob: 'https://www.linkedin.com/', native: 'linkedin://', web: 'https://www.linkedin.com/' },
      youtube:   { mob: 'https://m.youtube.com/', native: 'vnd.youtube://', web: 'https://www.youtube.com/' },
      gmail:     { mob: 'mailto:', native: 'mailto:', web: 'https://mail.google.com/' },
    }[p];
    if (!map) return;
    openExternalOrNative(IS_MOBILE ? map.mob : map.web, IS_MOBILE ? map.native : null);
  }

  document.getElementById('action-banner-close').onclick = () => { actionBanner.style.display = 'none'; };

  function updateAuthRoleUi() {
    const guestPill = document.getElementById('guest-mode-pill');
    const panicBtn = document.getElementById('btn-panic-lock');
    const mobPanicBtn = document.getElementById('mob-panic-lock');
    const isGuest = isAuthed && authTrustLevel !== 'owner';
    if (guestPill) guestPill.style.display = isGuest ? 'inline-flex' : 'none';
    if (panicBtn) panicBtn.style.display = (isAuthed && !isGuest) ? 'inline-flex' : 'none';
    if (mobPanicBtn) mobPanicBtn.style.display = (isAuthed && !isGuest) ? 'inline-flex' : 'none';
  }

  function renderAuthOverlayState(errorText = '') {
    const titleEl = document.getElementById('auth-title');
    const subEl = document.getElementById('auth-subtitle');
    const pinEl = document.getElementById('pin-input');
    const confirmEl = document.getElementById('setup-pin-confirm');
    const totpWrap = document.getElementById('totp-wrap');
    const guestWrap = document.getElementById('guest-code-wrap');
    const pairWrap = document.getElementById('pair-code-wrap');
    const setupHint = document.getElementById('setup-hint');
    const panicBanner = document.getElementById('panic-lock-banner');
    const submitBtn = document.getElementById('pin-submit-btn');
    const passkeyBtn = document.getElementById('passkey-login-btn');
    const pairBtn = document.getElementById('pair-mode-btn');
    const guestBtn = document.getElementById('guest-mode-btn');
    const errEl = document.getElementById('auth-error');

    if (panicBanner) panicBanner.style.display = authPanicLocked ? 'block' : 'none';
    if (errEl && errorText !== undefined) errEl.textContent = errorText;

    const canShowPasskey = !authSetupRequired && !authPanicLocked && !authGuestMode && !authPairMode && authPasskeyEnabled && typeof window.PublicKeyCredential !== 'undefined';
    if (passkeyBtn) passkeyBtn.style.display = canShowPasskey ? 'block' : 'none';

    if (authSetupRequired) {
      if (titleEl) titleEl.textContent = '🛡️ Owner Passphrase Setup';
      if (subEl) subEl.textContent = 'Create a strong owner passphrase to lock your J.A.R.V.I.S workspace.';
      if (pinEl) { pinEl.style.display = 'block'; pinEl.placeholder = 'New passphrase (6+ chars)'; pinEl.classList.add('auth-text-in'); pinEl.autocomplete = 'new-password'; }
      if (confirmEl) confirmEl.style.display = 'block';
      if (totpWrap) totpWrap.style.display = 'none';
      if (guestWrap) guestWrap.style.display = 'none';
      if (pairWrap) pairWrap.style.display = 'none';
      if (setupHint) setupHint.style.display = 'block';
      if (submitBtn) submitBtn.textContent = 'Create Owner Passphrase';
      if (pairBtn) pairBtn.style.display = 'none';
      if (guestBtn) guestBtn.style.display = 'none';
      return;
    }

    if (authPairMode && !authPanicLocked) {
      if (titleEl) titleEl.textContent = '📱 Pair Mobile Companion';
      if (subEl) subEl.textContent = 'Enter the 3-minute single-use pairing code generated on your Owner HUD.';
      if (pinEl) pinEl.style.display = 'none';
      if (confirmEl) confirmEl.style.display = 'none';
      if (totpWrap) totpWrap.style.display = 'none';
      if (guestWrap) guestWrap.style.display = 'none';
      if (pairWrap) pairWrap.style.display = 'flex';
      if (setupHint) setupHint.style.display = 'none';
      if (submitBtn) submitBtn.textContent = 'Pair & Unlock Phone';
      if (pairBtn) { pairBtn.style.display = 'block'; pairBtn.textContent = 'Back to Owner Login'; }
      if (guestBtn) guestBtn.style.display = 'none';
      return;
    }

    if (authGuestMode && !authPanicLocked) {
      if (titleEl) titleEl.textContent = '🎫 Guest Passcode Access';
      if (subEl) subEl.textContent = 'Enter a temporary single-use guest passcode issued by Zain.';
      if (pinEl) pinEl.style.display = 'none';
      if (confirmEl) confirmEl.style.display = 'none';
      if (totpWrap) totpWrap.style.display = 'none';
      if (guestWrap) guestWrap.style.display = 'flex';
      if (pairWrap) pairWrap.style.display = 'none';
      if (setupHint) setupHint.style.display = 'none';
      if (submitBtn) submitBtn.textContent = 'Enter Guest Mode';
      if (pairBtn) pairBtn.style.display = 'none';
      if (guestBtn) { guestBtn.style.display = 'block'; guestBtn.textContent = 'Back to Owner Login'; }
      return;
    }

    if (titleEl) titleEl.textContent = '🔒 J.A.R.V.I.S';
    if (subEl) subEl.textContent = 'Enter your owner passphrase or PIN to unlock Stark-Tech HUD.';
    if (pinEl) { pinEl.style.display = 'block'; pinEl.placeholder = '••••••'; pinEl.classList.remove('auth-text-in'); pinEl.autocomplete = 'current-password'; }
    if (confirmEl) confirmEl.style.display = 'none';
    if (totpWrap) totpWrap.style.display = authTotpEnabled ? 'flex' : 'none';
    if (guestWrap) guestWrap.style.display = 'none';
    if (pairWrap) pairWrap.style.display = 'none';
    if (setupHint) setupHint.style.display = 'none';
    if (submitBtn) submitBtn.textContent = 'Unlock Access';
    if (pairBtn) { pairBtn.style.display = authPanicLocked ? 'none' : 'block'; pairBtn.textContent = '📱 Pair Phone with Code'; }
    if (guestBtn) { guestBtn.style.display = authPanicLocked ? 'none' : 'block'; guestBtn.textContent = 'Use Guest Passcode'; }
  }

  function showAuthScreen(opts = {}) {
    if (typeof opts.setupRequired === 'boolean') authSetupRequired = opts.setupRequired;
    if (typeof opts.totpEnabled === 'boolean') authTotpEnabled = opts.totpEnabled;
    if (typeof opts.panicLocked === 'boolean') authPanicLocked = opts.panicLocked;
    if (typeof opts.passkeyEnabled === 'boolean') authPasskeyEnabled = opts.passkeyEnabled;
    isAuthed = false;
    authToken = '';
    authRole = 'guest';
    authTrustLevel = 'guest';
    if (authRefreshTimer) { clearTimeout(authRefreshTimer); authRefreshTimer = null; }
    updateAuthRoleUi();
    renderAuthOverlayState(opts.error || '');
    authOverlay.style.display = 'flex';
  }

  function scheduleAuthRefresh(expiresInSec = 900) {
    if (authRefreshTimer) clearTimeout(authRefreshTimer);
    const delayMs = Math.max(60_000, (Number(expiresInSec || 900) - 180) * 1000);
    authRefreshTimer = setTimeout(() => { void refreshAccessToken(); }, delayMs);
  }

  async function refreshAccessToken() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const res = await fetch('/api/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.token) {
          if (res.status === 423) {
            showAuthScreen({ panicLocked: true, error: data.detail || 'Panic Lock active.' });
          } else if (data?.setup_required) {
            showAuthScreen({ setupRequired: true });
          } else {
            showAuthScreen({ error: '' });
          }
          return false;
        }
        authToken = data.token;
        authRole = data.role || 'owner';
        authTrustLevel = data.trust_level || 'owner';
        if (data.device_id) {
          authDeviceId = String(data.device_id);
          try { localStorage.setItem('jarvis_companion_device_id', authDeviceId); } catch {}
        }
        isAuthed = true;
        updateAuthRoleUi();
        scheduleAuthRefresh(data.expires_in || 900);
        try { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'auth_refresh', token: authToken })); } catch {}
        try { if (liveWs?.readyState === WebSocket.OPEN) liveWs.send(JSON.stringify({ type: 'auth_refresh', token: authToken })); } catch {}
        return true;
      } catch {
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  async function apiFetch(url, options = {}) {
    const doFetch = () => {
      const headers = new Headers(options.headers || {});
      if (authToken) headers.set('Authorization', `Bearer ${authToken}`);
      if (googleAccessToken) headers.set('X-Workspace-Token', googleAccessToken);
      if (!headers.has('X-Requested-With')) headers.set('X-Requested-With', 'JarvisHUD');
      return fetch(url, { ...options, headers, credentials: 'same-origin' });
    };
    let res = await doFetch();
    if (res.status === 401 && !String(url).includes('/api/auth/')) {
      const refreshed = await refreshAccessToken();
      if (refreshed) res = await doFetch();
    }
    if (res.status === 401) {
      showAuthScreen({ error: '' });
    } else if (res.status === 423) {
      showAuthScreen({ panicLocked: true, error: 'Panic Lock active. Owner authentication required.' });
    }
    return res;
  }

  function scrollDown(el) {
    requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; setTimeout(() => { el.scrollTop = el.scrollHeight; }, 40); });
  }

  function clearThinkingTimers() {
    clearTimeout(thinkingSlowTimer);
    clearTimeout(thinkingTimeoutTimer);
    thinkingSlowTimer = null;
    thinkingTimeoutTimer = null;
  }

  function clearErrorTimer() {
    clearTimeout(errorResetTimer);
    errorResetTimer = null;
  }

  function setSubtitleText(text) {
    const clean = String(text || '').trim();
    if (!clean || !shouldShowAssistantText()) {
      liveSubtitle.textContent = '';
      liveSubtitle.classList.add('hidden');
      return;
    }
    liveSubtitle.textContent = clean;
    liveSubtitle.classList.remove('hidden');
    scrollDown(liveSubtitle);
  }

  function syncStopButtons(state) {
    const showStop = state === 'thinking' || state === 'speaking';
    if (btnInterrupt) btnInterrupt.classList.toggle('is-hidden', !showStop);
    if (mobStopBtn) mobStopBtn.classList.toggle('is-hidden', !showStop);
  }

  const JarvisUI = {
    setState(state, sentiment = null, opts = {}) {
      const allowed = new Set(['idle', 'listening', 'thinking', 'speaking', 'entering', 'alert', 'error']);
      const next = allowed.has(state) ? state : 'idle';
      currentState = next;
      if (sentiment) currentSentiment = sentiment;
      document.body.dataset.state = next;
      document.body.dataset.sentiment = currentSentiment;

      const c = STATE_COLORS[next] || STATE_COLORS.idle;
      statusDot.style.backgroundColor = c;
      statusDot.style.boxShadow = `0 0 10px ${c}`;
      statusText.innerText = next.toUpperCase();
      statusText.style.color = c;
      syncStopButtons(next);

      if (next === 'thinking') {
        clearErrorTimer();
        setSubtitleText('');
        if (thinkingHudLabel) thinkingHudLabel.textContent = 'Thinking...';
        if (thinkingHudPill) {
          thinkingHudPill.classList.remove('slow');
          thinkingHudPill.style.display = 'flex';
        }
        typingIndicator.style.display = hasFirstTokenForTurn ? 'none' : 'flex';
        if (!hasFirstTokenForTurn) scrollDown(chatMessages);

        clearThinkingTimers();
        thinkingSlowTimer = setTimeout(() => {
          if (currentState === 'thinking' && thinkingHudLabel && thinkingHudPill) {
            thinkingHudLabel.textContent = 'Still working...';
            thinkingHudPill.classList.add('slow');
          }
        }, 12000);
        thinkingTimeoutTimer = setTimeout(() => {
          if (currentState === 'thinking') {
            transitionError('Response timed out, Sir.');
          }
        }, 45000);
        return;
      }

      clearThinkingTimers();
      if (thinkingHudPill) {
        thinkingHudPill.style.display = 'none';
        thinkingHudPill.classList.remove('slow');
      }
      typingIndicator.style.display = 'none';

      if (next === 'speaking') {
        clearErrorTimer();
        if (opts.caption !== undefined) setSubtitleText(opts.caption);
      } else if (next === 'error') {
        if (!opts.keepSubtitle) setSubtitleText('');
        clearErrorTimer();
        errorResetTimer = setTimeout(() => {
          if (currentState === 'error') JarvisUI.setState('idle');
        }, 3200);
      } else {
        clearErrorTimer();
        if (!opts.keepSubtitle) setSubtitleText('');
      }
    }
  };

  function setState(state, sentiment = null, opts = {}) {
    JarvisUI.setState(state, sentiment, opts);
  }

  function beginThinkingState() {
    hasFirstTokenForTurn = false;
    lastPreviewSentence = '';
    clearThinkingTimers();
    clearErrorTimer();
    setState('thinking');
  }

  function markFirstTokenArrived() {
    hasFirstTokenForTurn = true;
    typingIndicator.style.display = 'none';
    if (clientTurnTiming && clientTurnTiming.ttftMs === null) {
      clientTurnTiming.ttftMs = Math.round(performance.now() - clientTurnTiming.sentAt);
      updateHudLatencyReadout();
    }
  }

  function transitionError(errMsg) {
    const cleanErr = String(errMsg || 'Something went wrong, Sir.').trim();
    latestReqId = `err-${++requestSeq}`;
    stopActiveAudioSource();
    audioQueue = [];
    setState('error', null, { message: cleanErr, keepSubtitle: true });
    showHudNoticeChip(cleanErr, 'error', 'error');
    playHudSfx('alert');
  }

  function formatTimeNow(dateInput = null) {
    const tz = getActiveBrowserOrResolvedTz();
    let d = new Date();
    if (dateInput) {
      const parsed = dateInput instanceof Date ? dateInput : new Date(dateInput);
      if (!Number.isNaN(parsed.getTime())) d = parsed;
    }
    const { abbrev } = getTzDisplayMeta(tz, d);
    try {
      return `${d.toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit' })} ${abbrev}`;
    } catch {
      return `${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${abbrev}`;
    }
  }

  function appendFileCardToBubble(bubble, fileObj) {
    if (!bubble || !fileObj || bubble.querySelector(`[data-file-card="${fileObj.id}"]`)) return;
    const row = document.createElement('div');
    row.dataset.fileCard = fileObj.id;
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;';
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button'; dlBtn.className = 'small-btn green';
    dlBtn.textContent = `⬇️ ${fileObj.filename}`;
    dlBtn.onclick = () => downloadWorkspaceFile(fileObj);
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.className = 'small-btn';
    saveBtn.textContent = '💾 Save to Documents';
    saveBtn.onclick = () => saveFileToPcDocuments(fileObj);
    row.appendChild(dlBtn); row.appendChild(saveBtn);
    const footer = bubble.querySelector('.msg-footer');
    if (footer) bubble.insertBefore(row, footer);
    else bubble.appendChild(row);
  }

  function appendExtractedTextCard(bubble, extractedText, modeLabel = 'ocr') {
    if (!bubble || !extractedText || bubble.querySelector('.ocr-card')) return;
    const card = document.createElement('div');
    card.className = 'ocr-card';
    const hdr = document.createElement('div');
    hdr.className = 'ocr-card-hdr';
    const ttl = document.createElement('span');
    ttl.textContent = `EXTRACTED (${String(modeLabel || 'OCR').toUpperCase()})`;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button'; copyBtn.className = 'small-btn';
    copyBtn.style.cssText = 'padding:2px 7px;font-size:10px;';
    copyBtn.textContent = '📋 Copy';
    copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(extractedText); showToast('Copied extracted text!'); } catch { showToast('Copy failed'); }
    };
    hdr.append(ttl, copyBtn);
    const pre = document.createElement('pre');
    pre.textContent = extractedText;
    card.append(hdr, pre);
    const footer = bubble.querySelector('.msg-footer');
    if (footer) bubble.insertBefore(card, footer);
    else bubble.appendChild(card);
    scrollDown(chatMessages);
  }

  function addChatBubble(role, text, actionUrl = null, thumbUrl = null, fileObj = null, extractedText = null, visionMode = null, promptForRegen = null, msgTimestamp = null) {
    if (!text && !thumbUrl && !fileObj && !extractedText) return null;
    if (role === 'user' && text) lastUserPromptText = text;
    const div = document.createElement('div');
    div.className = `msg ${role}`;
    if (role === 'jarvis') {
      const regenPrompt = String(promptForRegen || lastUserPromptText || '').trim();
      if (regenPrompt) div.dataset.prompt = regenPrompt;
    }
    if (thumbUrl) {
      const img = document.createElement('img'); img.src = thumbUrl; img.className = 'chat-thumb'; div.appendChild(img);
    }
    if (text || role === 'jarvis') {
      const span = document.createElement('span');
      span.className = 'msg-body';
      span.textContent = text || '';
      div.appendChild(span);
    }
    if (extractedText) {
      appendExtractedTextCard(div, extractedText, visionMode || 'ocr');
    }
    if (fileObj) {
      appendFileCardToBubble(div, fileObj);
    } else if (actionUrl && !actionUrl.includes('/api/files/') && isSafeClientUrl(actionUrl, true)) {
      const br = document.createElement('br');
      const a = document.createElement('a');
      a.className = 'link-card'; a.href = actionUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = labelForActionUrl(actionUrl);
      div.appendChild(br); div.appendChild(a);
    }
    if (role !== 'system') {
      const footer = document.createElement('div');
      footer.className = 'msg-footer';
      const meta = document.createElement('span'); meta.className = 'msg-meta';
      meta.textContent = `${role === 'user' ? 'You' : 'JARVIS'} • ${formatTimeNow(msgTimestamp)}`;
      footer.appendChild(meta);

      if (role === 'jarvis') {
        const actions = document.createElement('div');
        actions.className = 'msg-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'msg-act-btn';
        copyBtn.title = 'Copy reply';
        copyBtn.textContent = '📋';
        copyBtn.onclick = async () => {
          const bodyTxt = div.querySelector('.msg-body')?.textContent?.trim() || '';
          if (!bodyTxt) return;
          try {
            await navigator.clipboard.writeText(bodyTxt);
            copyBtn.textContent = '✓';
            showToast('Reply copied');
            setTimeout(() => { copyBtn.textContent = '📋'; }, 1400);
          } catch {
            showToast('Copy failed');
          }
        };
        actions.appendChild(copyBtn);

        if (div.dataset.prompt) {
          const regenBtn = document.createElement('button');
          regenBtn.type = 'button';
          regenBtn.className = 'msg-act-btn';
          regenBtn.title = 'Regenerate reply';
          regenBtn.textContent = '🔄';
          regenBtn.onclick = () => {
            const promptToRetry = div.dataset.prompt || '';
            if (promptToRetry) void sendUserMessage(promptToRetry);
          };
          actions.appendChild(regenBtn);
        }
        footer.appendChild(actions);
      }
      div.appendChild(footer);
    }
    chatMessages.appendChild(div);
    scrollDown(chatMessages);
    if (text && role !== 'system') recordLiveTranscript(role, text);
    return div;
  }

  function appendJarvisLine(text, isFirst = false, actionUrl = null, fileObj = null, extractedText = null, visionMode = null) {
    if (!text && !fileObj && !extractedText) return;
    if (!shouldShowAssistantText()) {
      if (text) recordLiveTranscript('jarvis', text);
      return;
    }
    if (isFirst || !activeJarvisBubble) {
      activeJarvisBubble = addChatBubble('jarvis', text, actionUrl, null, fileObj, extractedText, visionMode, lastUserPromptText);
    } else {
      const bodySpan = activeJarvisBubble.querySelector('.msg-body') || activeJarvisBubble.querySelector('span');
      if (bodySpan && text) {
        bodySpan.textContent = bodySpan.textContent ? `${bodySpan.textContent} ${text}` : text;
      }
      if (extractedText) appendExtractedTextCard(activeJarvisBubble, extractedText, visionMode || 'ocr');
      if (fileObj) {
        appendFileCardToBubble(activeJarvisBubble, fileObj);
      } else if (actionUrl && !actionUrl.includes('/api/files/') && isSafeClientUrl(actionUrl, true)) {
        const a = document.createElement('a');
        a.className = 'link-card'; a.href = actionUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = labelForActionUrl(actionUrl);
        const footer = activeJarvisBubble.querySelector('.msg-footer');
        if (footer) activeJarvisBubble.insertBefore(a, footer);
        else activeJarvisBubble.appendChild(a);
      }
      scrollDown(chatMessages);
    }
    if (text) recordLiveTranscript('jarvis', text);
  }

  const SHEET_TITLES = {
    chat: 'J.A.R.V.I.S • Chat',
    tasks: 'Schedule & Reports',
    contacts: 'Contacts Directory',
    socials: 'Social Dispatch',
    memory: 'Mind • Home & Skills',
  };
  let activeTabName = 'chat';

  function syncSheetExpandBtn() {
    const exp = document.getElementById('sheet-expand-btn');
    if (!exp) return;
    const st = sidebar.getAttribute('data-sheet');
    exp.textContent = st === 'full' ? '⤓ Half' : '⤢ Full';
  }

  function setSheetState(nextState) {
    sidebar.setAttribute('data-sheet', nextState);
    syncSheetExpandBtn();
  }

  function switchTab(tabName, toggleIfSame = false) {
    const curSheet = sidebar.getAttribute('data-sheet');
    if (toggleIfSame && window.innerWidth < 1024 && activeTabName === tabName && curSheet !== 'closed') {
      setSheetState('closed');
      return;
    }
    activeTabName = tabName;
    const idx = Math.max(0, TAB_ORDER.indexOf(tabName));
    document.getElementById('tab-indicator').style.transform = `translateX(${idx * 100}%)`;
    const sheetTitleEl = document.getElementById('sheet-title');
    if (sheetTitleEl) sheetTitleEl.textContent = SHEET_TITLES[tabName] || 'J.A.R.V.I.S Command Hub';
    document.querySelectorAll('.tab-btn').forEach(b => {
      const act = b.dataset.tab === tabName;
      b.classList.toggle('active', act);
      b.setAttribute('aria-selected', act ? 'true' : 'false');
    });
    document.querySelectorAll('.mob-nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabName));
    if (window.innerWidth < 1024) {
      if (curSheet === 'closed') setSheetState(tabName === 'chat' ? 'half' : 'full');
      else syncSheetExpandBtn();
    }
    playHudSfx('tab');
    refreshDashboard();
  }

  function syncVisualBox() {
    const box = document.getElementById('webcam-box');
    const vid = document.getElementById('user-webcam');
    const lbl = document.getElementById('visual-feed-label');
    const sysCam = document.getElementById('sys-cam-lbl');
    if (screenStream && screenStream.getVideoTracks().some(t => t.readyState === 'live')) {
      box.dataset.mode = 'screen';
      vid.srcObject = screenStream;
      box.style.display = 'flex';
      if (lbl) lbl.textContent = 'SCREEN ● LIVE';
      if (sysCam) sysCam.textContent = 'SCREEN';
      if (btnScreenShare) btnScreenShare.classList.add('active');
      if (mobScreenShare) mobScreenShare.classList.add('active');
      void vid.play().catch(() => {});
      return;
    }
    if (btnScreenShare) btnScreenShare.classList.remove('active');
    if (mobScreenShare) mobScreenShare.classList.remove('active');
    if (callStream && activeCallType === 'video' && callStream.getVideoTracks().some(t => t.readyState === 'live')) {
      box.dataset.mode = 'camera';
      vid.srcObject = callStream;
      box.style.display = 'flex';
      if (lbl) lbl.textContent = 'CAM ● LIVE';
      if (sysCam) sysCam.textContent = 'LIVE';
      void vid.play().catch(() => {});
      return;
    }
    vid.srcObject = null;
    box.style.display = 'none';
    if (sysCam) sysCam.textContent = 'OFF';
  }

  function stopScreenShare(silent = false) {
    if (screenStream) {
      try { screenStream.getTracks().forEach(t => { t.onended = null; t.stop(); }); } catch {}
      screenStream = null;
    }
    syncVisualBox();
    if (!silent) showToast('Screen sharing stopped.');
  }

  function releaseAllMediaStreams() {
    if (callStream) {
      try { callStream.getTracks().forEach(t => t.stop()); } catch {}
      callStream = null;
    }
    syncVisualBox();
  }

  async function toggleScreenShare() {
    if (screenStream) {
      stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showToast('Browser screen share unavailable on this device — use Camera, Photo upload, or PC Screenshot.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 2, max: 5 } },
        audio: false,
      });
      screenStream = stream;
      const track = stream.getVideoTracks()[0];
      if (track) track.onended = () => stopScreenShare(true);
      syncVisualBox();
      ensureLiveVideoLoop();
      showToast('🖥️ Screen Share live! Ask "What\'s on my screen?" or "Debug this error".');
    } catch {
      showToast('Screen share cancelled or blocked.');
    }
  }

  function ensureLiveVideoLoop() {
    if (!liveReady || !activeCallType || liveWs?.readyState !== WebSocket.OPEN) return;
    if (activeCallType !== 'video' && !screenStream) return;
    if (liveVideoTimer) return;
    const myGen = callGen;
    liveVideoTimer = setInterval(() => {
      if (myGen !== callGen || !activeCallType || !liveReady || liveWs?.readyState !== WebSocket.OPEN) {
        clearInterval(liveVideoTimer); liveVideoTimer = null;
        return;
      }
      const frame = captureVisualFrame(1024);
      if (frame) liveWs.send(JSON.stringify({ type: 'video_frame', data: frame }));
    }, 1500);
  }

  function captureVisualFrame(maxW = 1280) {
    const vid = document.getElementById('user-webcam');
    const hasScreen = Boolean(screenStream && screenStream.getVideoTracks().some(t => t.readyState === 'live'));
    const hasCam = Boolean(activeCallType === 'video' && callStream);
    if ((!hasScreen && !hasCam) || !vid || vid.readyState < 2) return null;
    const targetMax = hasScreen ? maxW : 640;
    const c = document.createElement('canvas');
    const w = vid.videoWidth || targetMax;
    const h = vid.videoHeight || 720;
    const scale = Math.min(1, targetMax / w);
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', hasScreen ? 0.84 : 0.74);
  }

  function captureWebcamFrame() {
    return captureVisualFrame(1080);
  }

  function handleSelectedImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        const maxW = 860, scale = Math.min(1, maxW / (img.width || 860));
        c.width = Math.max(1, Math.round((img.width || 860) * scale));
        c.height = Math.max(1, Math.round((img.height || 640) * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        pendingImageBase64 = c.toDataURL('image/jpeg', 0.82);
        const deskBar = document.getElementById('image-preview-bar');
        const deskThumb = document.getElementById('desktop-preview-thumb');
        const mobBar = document.getElementById('mob-image-preview');
        const mobThumb = document.getElementById('mob-preview-thumb');
        if (deskThumb) deskThumb.src = pendingImageBase64;
        if (mobThumb) mobThumb.src = pendingImageBase64;
        if (deskBar) deskBar.style.display = 'flex';
        if (mobBar && window.innerWidth < 1024) mobBar.style.display = 'flex';
        showToast('Photo attached — ask Jarvis about it or tap Send!');
      };
      img.onerror = () => showToast('Could not read that image format');
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }
  function clearPendingImage() {
    pendingImageBase64 = null;
    const deskBar = document.getElementById('image-preview-bar');
    const mobBar = document.getElementById('mob-image-preview');
    if (deskBar) deskBar.style.display = 'none';
    if (mobBar) mobBar.style.display = 'none';
    const inp1 = document.getElementById('img-input');
    const inp2 = document.getElementById('mob-img-input');
    if (inp1) inp1.value = '';
    if (inp2) inp2.value = '';
  }

  // =========================================================================
  // 3D VRM EXPRESSIVE BODY LANGUAGE & FRAMING
  // =========================================================================
  function getBone(name) { return currentVrm?.humanoid?.getNormalizedBoneNode(name) || null; }
  function lerpBone(name, tx, ty, tz, factor) {
    const node = getBone(name); if (!node) return;
    const cur = poseState[name] || (poseState[name] = { x: tx, y: ty, z: tz });
    cur.x += (tx - cur.x) * factor; cur.y += (ty - cur.y) * factor; cur.z += (tz - cur.z) * factor;
    node.rotation.set(cur.x, cur.y, cur.z);
  }

  function applyExpressiveBodyLanguage(time, delta) {
    if (!currentVrm?.humanoid) return;
    const smooth = Math.min(1, delta * 6.5);
    const breathe = Math.sin(time * 1.55) * 0.014;
    const weightShift = Math.sin(time * 0.55) * 0.018;

    let spineX = breathe * 0.45, spineY = weightShift * 0.4, spineZ = weightShift * 0.35;
    let chestX = breathe, neckX = breathe * 0.4, neckY = Math.sin(time * 0.45) * 0.04, neckZ = 0;
    let lUpX = 0.06, lUpY = 0.04, lUpZ = 1.43 + breathe * 0.1;
    let rUpX = 0.06, rUpY = -0.04, rUpZ = -1.43 - breathe * 0.1;
    let lLowX = 0.0, lLowY = -0.22, lLowZ = 0.08;
    let rLowX = 0.0, rLowY = 0.22, rLowZ = -0.08;

    const idleFoldCycle = Math.sin(time * 0.22);
    if (!isPlayingAudio && currentState === 'idle' && idleFoldCycle > 0.4) {
      const foldAmt = Math.min(1, (idleFoldCycle - 0.4) * 2.2);
      lUpX += -0.20 * foldAmt; rUpX += -0.20 * foldAmt;
      lUpZ = 1.39 - 0.12 * foldAmt; rUpZ = -1.39 + 0.12 * foldAmt;
      lLowY = -0.14 - 0.90 * foldAmt; rLowY = 0.14 + 0.90 * foldAmt;
      lLowZ = 0.26 * foldAmt; rLowZ = -0.26 * foldAmt;
    }

    if (currentState === 'listening') { spineX += 0.045; neckZ = -0.06; neckX += Math.sin(time * 2.1) * 0.035; }
    if (currentState === 'thinking') {
      neckX = -0.06; neckY = 0.08; neckZ = 0.07;
      rUpX = -0.42; rUpZ = -1.18; rLowY = 1.25; rLowZ = -0.28; lUpX = -0.12; lLowY = -0.65;
    }
    if (isPlayingAudio) {
      const energy = Math.min(1, 0.35 + currentVoiceRms * 5.0);
      const waveA = Math.sin(time * 3.1), waveB = Math.cos(time * 2.3);
      spineX += 0.03;
      neckX += Math.sin(time * 3.4) * 0.045 * energy;
      neckY += Math.sin(time * 1.7) * 0.06 * energy;
      neckZ += Math.cos(time * 1.9) * 0.035 * energy;

      if (currentSentiment === 'joy' || currentSentiment === 'fun') {
        lUpX = -0.28 - Math.max(0, waveA) * 0.22 * energy; rUpX = -0.28 - Math.max(0, -waveA) * 0.22 * energy;
        lUpZ = 1.24 - 0.10 * energy; rUpZ = -1.24 + 0.10 * energy;
        lLowY = -0.68 - Math.abs(waveB) * 0.35 * energy; rLowY = 0.68 + Math.abs(waveB) * 0.35 * energy;
      } else if (currentSentiment === 'sorrow') {
        neckX += 0.05; lUpX = -0.14; rUpX = -0.14; lLowY = -0.45 - Math.max(0, waveA) * 0.2; rLowY = 0.45;
      } else {
        lUpX = -0.22 - Math.max(0, waveA) * 0.24 * energy; rUpX = -0.22 - Math.max(0, -waveA) * 0.24 * energy;
        lUpZ = 1.28 - Math.max(0, waveB) * 0.10; rUpZ = -1.28 + Math.max(0, -waveB) * 0.10;
        lLowY = -0.52 - Math.max(0, waveA) * 0.48 * energy; rLowY = 0.52 + Math.max(0, -waveA) * 0.48 * energy;
      }
    }

    lerpBone('spine', spineX, spineY, spineZ, smooth);
    lerpBone('chest', chestX, 0, 0, smooth);
    lerpBone('neck', neckX, neckY, neckZ, smooth);
    lerpBone('leftUpperArm', lUpX, lUpY, lUpZ, smooth);
    lerpBone('rightUpperArm', rUpX, rUpY, rUpZ, smooth);
    lerpBone('leftLowerArm', lLowX, lLowY, lLowZ, smooth);
    lerpBone('rightLowerArm', rLowX, rLowY, rLowZ, smooth);
    lerpBone('leftHand', 0, 0, 0.06, smooth);
    lerpBone('rightHand', 0, 0, -0.06, smooth);
    lerpBone('leftUpperLeg', 0.01, 0, -0.012, smooth);
    lerpBone('rightUpperLeg', 0.01, 0, 0.012, smooth);

    const em = currentVrm.expressionManager;
    if (em) {
      let happy = 0, sad = 0;
      if (isPlayingAudio || currentState === 'idle') {
        if (currentSentiment === 'joy' || currentSentiment === 'fun') happy = isPlayingAudio ? 0.42 : 0.18;
        else if (currentSentiment === 'sorrow') sad = isPlayingAudio ? 0.35 : 0.12;
      }
      if (Math.abs(happy - lastVrmExpr.happy) >= 0.004) {
        lastVrmExpr.happy = happy;
        try { em.setValue('happy', happy); em.setValue('joy', happy); } catch {}
      }
      if (Math.abs(sad - lastVrmExpr.sad) >= 0.004) {
        lastVrmExpr.sad = sad;
        try { em.setValue('sad', sad); em.setValue('sorrow', sad); } catch {}
      }
    }
  }

  function updateCameraFraming() {
    const container = document.getElementById('canvas-container');
    const isPortrait = container.clientWidth < container.clientHeight;
    camera.aspect = container.clientWidth / container.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(container.clientWidth, container.clientHeight);
    // Frame full upper body down to boots on holo-floor with generous clearance below #top-bar
    if (isPortrait) { camera.position.set(0.0, 1.18, 3.12); controls.target.set(0.0, 0.94, 0.0); }
    else { camera.position.set(0.0, 1.24, 2.86); controls.target.set(0.0, 1.00, 0.0); }
    controls.update();
  }

  function buildHoloParticles() {
    if (particleField) {
      scene.remove(particleField);
      particleField.geometry.dispose();
      particleField.material.dispose();
      particleField = null;
    }
    const count = hudFxEffective === 'lite' ? 110 : 380;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const cyanR = 0.13, cyanG = 0.83, cyanB = 0.93;
    const goldR = 0.96, goldG = 0.76, goldB = 0.42;
    for (let i = 0; i < count; i++) {
      const radius = 1.6 + Math.random() * 4.4;
      const theta = Math.random() * Math.PI * 2;
      const y = -0.3 + Math.random() * 3.1;
      positions[i * 3] = Math.cos(theta) * radius;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = Math.sin(theta) * radius - 0.6;
      const isGold = i % 5 === 0;
      colors[i * 3] = isGold ? goldR : cyanR;
      colors[i * 3 + 1] = isGold ? goldG : cyanG;
      colors[i * 3 + 2] = isGold ? goldB : cyanB;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.PointsMaterial({
      size: hudFxEffective === 'lite' ? 0.035 : 0.028,
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    particleField = new THREE.Points(geom, mat);
    scene.add(particleField);
  }

  function initScene() {
    const container = document.getElementById('canvas-container');
    clock = new THREE.Clock(); scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(34, container.clientWidth / container.clientHeight, 0.1, 25);
    renderer = new THREE.WebGLRenderer({ antialias: hudFxEffective !== 'lite', alpha: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(fxDiagnostics.targetPixelRatio || 1);
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = hudFxEffective === 'lite' ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    container.appendChild(renderer.domElement);

    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      showToast('WebGL telemetry paused — restoring holographic renderer...');
    }, false);
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      updateCameraFraming();
      buildHoloParticles();
      showToast('Holographic renderer restored');
    }, false);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.minDistance = 0.8; controls.maxDistance = 4.8; controls.enableDamping = true;
    updateCameraFraming();

    scene.add(new THREE.AmbientLight(0xffffff, 0.95));
    const dir = new THREE.DirectionalLight(0xfff5ea, 1.35); dir.position.set(1, 2, 1.2); scene.add(dir);
    const fill = new THREE.DirectionalLight(0x67e8f9, 0.65); fill.position.set(-1.2, 1.2, 1); scene.add(fill);
    buildHoloParticles();
    avatarPivot = new THREE.Group(); scene.add(avatarPivot);
    window.addEventListener('resize', updateCameraFraming);

    const buildHoloFallback = () => {
      if (avatarPivot.children.length > 0) return;
      const holoGroup = new THREE.Group();
      const matBody = new THREE.MeshStandardMaterial({
        color: 0x0ea5e9, emissive: 0x22d3ee, emissiveIntensity: 0.45,
        metalness: 0.65, roughness: 0.25, transparent: true, opacity: 0.88
      });
      const matWire = new THREE.MeshBasicMaterial({ color: 0x67e8f9, wireframe: true, transparent: true, opacity: 0.35 });
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 24, 24), matBody);
      head.position.set(0, 1.48, 0);
      const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.12, 0.44, 16), matBody);
      torso.position.set(0, 1.12, 0);
      const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.06, 0), new THREE.MeshBasicMaterial({ color: 0xf5c26b }));
      core.position.set(0, 1.18, 0.14);
      const shell = new THREE.Mesh(new THREE.IcosahedronGeometry(0.26, 1), matWire);
      shell.position.set(0, 1.48, 0);
      holoGroup.add(head, torso, core, shell);
      avatarPivot.add(holoGroup);
    };

    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    loader.load(`/face/model.vrm?v=${encodeURIComponent(clientBuildVersion)}`, (gltf) => {
      const vrm = gltf.userData.vrm;
      VRMUtils.removeUnnecessaryVertices(gltf.scene); VRMUtils.removeUnnecessaryJoints(gltf.scene); VRMUtils.rotateVRM0(vrm);
      currentVrm = vrm; avatarPivot.add(vrm.scene);
      avatarPivot.position.set(-2.2, 0, 0); avatarPivot.rotation.y = Math.PI * 0.46;
      applyExpressiveBodyLanguage(0, 0.1); vrm.update(0);
      avatarLoaded = true; entranceActive = true; entranceElapsed = 0; setState('entering');
    }, undefined, (err) => {
      console.warn('VRM load fallback:', err);
      buildHoloFallback();
      avatarLoaded = true; entranceActive = false; setState('idle');
    });
  }

  let lastBlink = 0, nextBlink = 3.0;
  let audioSampleBuf = null, audioFreqBuf = null;
  function animate() {
    requestAnimationFrame(animate);
    if (document.hidden) {
      clock?.getDelta();
      return;
    }
    const delta = Math.min(clock.getDelta(), 0.05), time = clock.getElapsedTime();
    if (controls) controls.update();

    if (currentVrm && avatarPivot) {
      if (entranceActive) {
        entranceElapsed += delta;
        const p = Math.min(entranceElapsed / ENTRANCE_DURATION, 1);
        const walkP = Math.min(p / 0.76, 1), easedWalk = walkP * walkP * (3 - 2 * walkP);
        avatarPivot.position.x = -2.2 + 2.2 * easedWalk;
        if (p < 0.76) {
          walkPhase += delta * 6.5; const stride = Math.sin(walkPhase);
          avatarPivot.position.y = Math.abs(stride) * 0.035; avatarPivot.rotation.y = Math.PI * 0.46;
          const lLeg = getBone('leftUpperLeg'), rLeg = getBone('rightUpperLeg');
          const lShin = getBone('leftLowerLeg'), rShin = getBone('rightLowerLeg');
          const lArm = getBone('leftUpperArm'), rArm = getBone('rightUpperArm'), spine = getBone('spine');
          if (spine) spine.rotation.set(0.05, 0, 0);
          if (lLeg) lLeg.rotation.set(stride * 0.35, 0, 0); if (rLeg) rLeg.rotation.set(-stride * 0.35, 0, 0);
          if (lShin) lShin.rotation.set(Math.max(0, -stride) * 0.4, 0, 0); if (rShin) rShin.rotation.set(Math.max(0, stride) * 0.4, 0, 0);
          if (lArm) lArm.rotation.set(-stride * 0.20, 0, 1.39); if (rArm) rArm.rotation.set(stride * 0.20, 0, -1.39);
        } else {
          const turnP = (p - 0.76) / 0.24, easedTurn = turnP * turnP * (3 - 2 * turnP);
          avatarPivot.position.y = 0; avatarPivot.rotation.y = Math.PI * 0.46 * (1 - easedTurn);
          applyExpressiveBodyLanguage(time, delta);
        }
        if (p >= 1) {
          entranceActive = false; avatarPivot.position.set(0, 0, 0); avatarPivot.rotation.y = 0; setState('idle');
          void triggerIntroGreetingOnce();
        }
      } else {
        if (isPlayingAudio && analyser && (audioSourceNode || liveScheduledSources.size > 0)) {
          if (!audioSampleBuf || audioSampleBuf.length !== analyser.fftSize) audioSampleBuf = new Uint8Array(analyser.fftSize);
          analyser.getByteTimeDomainData(audioSampleBuf);
          let sum = 0;
          for (let i = 0; i < audioSampleBuf.length; i++) { const n = (audioSampleBuf[i] - 128) / 128; sum += n * n; }
          currentVoiceRms = Math.sqrt(sum / audioSampleBuf.length);
          const rmsCss = Math.min(1, currentVoiceRms * 5).toFixed(2);
          if (rmsCss !== lastVoiceRmsCss) {
            lastVoiceRmsCss = rmsCss;
            document.body.style.setProperty('--voice-rms', rmsCss);
          }
          mouthTarget = currentVoiceRms > 0.015 ? Math.min(0.25, currentVoiceRms * 1.85) : 0;

          if (spectrumBars.length) {
            lastBarsIdle = false;
            if (!audioFreqBuf || audioFreqBuf.length !== analyser.frequencyBinCount) audioFreqBuf = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(audioFreqBuf);
            for (let i = 0; i < spectrumBars.length; i++) {
              const v = audioFreqBuf[Math.min(audioFreqBuf.length - 1, i * 3 + 2)] || 0;
              const h = `${Math.max(4, Math.round((v / 255) * 22))}px`;
              if (lastSpectrumHeights[i] !== h) {
                lastSpectrumHeights[i] = h;
                spectrumBars[i].style.height = h;
              }
            }
          }
        } else if (isPlayingAudio) {
          currentVoiceRms = 0.06;
          if (lastVoiceRmsCss !== '0.30') {
            lastVoiceRmsCss = '0.30';
            document.body.style.setProperty('--voice-rms', '0.30');
          }
          mouthTarget = 0.08 + Math.abs(Math.sin(time * 11)) * 0.1;
          lastBarsIdle = false;
          for (let i = 0; i < spectrumBars.length; i++) {
            const h = `${Math.round(6 + Math.abs(Math.sin(time * 10 + i)) * 14)}px`;
            if (lastSpectrumHeights[i] !== h) {
              lastSpectrumHeights[i] = h;
              spectrumBars[i].style.height = h;
            }
          }
        } else {
          currentVoiceRms = 0; mouthTarget = 0;
          if (lastVoiceRmsCss !== '0') {
            lastVoiceRmsCss = '0';
            document.body.style.setProperty('--voice-rms', '0');
          }
          if (currentState === 'listening') {
            lastBarsIdle = false;
            for (let i = 0; i < spectrumBars.length; i++) {
              const h = `${Math.round(4 + Math.abs(Math.sin(time * 4 + i * 0.5)) * 8)}px`;
              if (lastSpectrumHeights[i] !== h) {
                lastSpectrumHeights[i] = h;
                spectrumBars[i].style.height = h;
              }
            }
          } else if (!lastBarsIdle) {
            lastBarsIdle = true;
            for (let i = 0; i < spectrumBars.length; i++) {
              if (lastSpectrumHeights[i] !== '4px') {
                lastSpectrumHeights[i] = '4px';
                spectrumBars[i].style.height = '4px';
              }
            }
          }
        }

        applyExpressiveBodyLanguage(time, delta);
        const em = currentVrm.expressionManager;
        if (em) {
          if (time - lastBlink > nextBlink) {
            const bp = (time - lastBlink - nextBlink) / 0.14;
            if (bp <= 1) {
              const bVal = Math.sin(bp * Math.PI);
              if (Math.abs(bVal - lastVrmExpr.blink) >= 0.01) {
                lastVrmExpr.blink = bVal;
                try { em.setValue('blink', bVal); } catch {}
              }
            } else {
              if (lastVrmExpr.blink !== 0) {
                lastVrmExpr.blink = 0;
                try { em.setValue('blink', 0); } catch {}
              }
              lastBlink = time; nextBlink = 2.2 + Math.random() * 3.0;
            }
          }
          const speed = mouthTarget > mouthLevel ? 0.55 : 0.35;
          mouthLevel += (mouthTarget - mouthLevel) * speed;
          if (mouthLevel < 0.002 && mouthTarget === 0) mouthLevel = 0;
          if (Math.abs(mouthLevel - lastVrmExpr.aa) >= 0.004) {
            lastVrmExpr.aa = mouthLevel;
            lastVrmExpr.oh = mouthLevel * 0.16;
            try { em.setValue('aa', mouthLevel); em.setValue('oh', lastVrmExpr.oh); } catch {}
          }
        }
      }
      currentVrm.update(delta);
    }

    if (particleField) {
      const spinSpeed = currentState === 'thinking' ? 0.34 : currentState === 'alert' ? 0.45 : isPlayingAudio ? 0.18 + currentVoiceRms * 1.4 : 0.07;
      particleField.rotation.y += delta * spinSpeed;
      particleField.position.y = Math.sin(time * 0.45) * 0.06;
      const mat = particleField.material;
      if (mat) {
        const nextOpacity = currentState === 'alert' ? 0.55 + Math.abs(Math.sin(time * 7)) * 0.38 : isPlayingAudio ? Math.min(0.95, 0.62 + currentVoiceRms * 2.2) : 0.68;
        if (Math.abs(mat.opacity - nextOpacity) >= 0.01) mat.opacity = nextOpacity;
      }
    }

    const rStart = performance.now();
    renderer.render(scene, camera);
    const rCost = performance.now() - rStart;
    avgRenderMs = avgRenderMs * 0.9 + rCost * 0.1;

    fpsFrames++;
    const nowPerf = performance.now();
    if (nowPerf - fpsLastTs >= 1000) {
      const elapsedMs = nowPerf - fpsLastTs;
      currentFps = Math.max(1, Math.round((fpsFrames * 1000) / elapsedMs));
      avgFrameMs = Number((elapsedMs / Math.max(1, fpsFrames)).toFixed(1));
      fpsFrames = 0;
      fpsLastTs = nowPerf;

      // Adaptive performance guard in AUTO mode: if real FPS stays low for several seconds,
      // step down pixelRatio first, then LITE FX only if still bogged down.
      if (hudFxPref === 'auto') {
        if (currentFps < 26) {
          lowFpsStreakSec++;
          if (lowFpsStreakSec === 4 && renderer && renderer.getPixelRatio() > 1) {
            adaptivePixelRatioOverride = 1;
            fxDiagnostics.targetPixelRatio = 1;
            renderer.setPixelRatio(1);
            fxDiagnostics.reason = `Auto DPR->1 (FPS ${currentFps})`;
          } else if (lowFpsStreakSec >= 8 && hudFxEffective === 'full' && currentFps < 22) {
            hudFxEffective = 'lite';
            document.body.dataset.hudFx = 'lite';
            renderer.toneMapping = THREE.NoToneMapping;
            fxDiagnostics.reason = `Auto LITE (sustained ${currentFps} FPS)`;
          }
        } else {
          lowFpsStreakSec = Math.max(0, lowFpsStreakSec - 1);
        }
      }

      const fpsPill = document.getElementById('hud-fps-pill');
      const perfEl = document.getElementById('hud-perf-readout');
      if (fpsPill) {
        fpsPill.textContent = `${currentFps} FPS`;
        fpsPill.style.color = currentFps >= 45 ? 'var(--accent-green)' : currentFps >= 28 ? 'var(--accent-gold)' : '#f87171';
      }
      if (perfEl) {
        perfEl.textContent = `${currentFps} FPS • ${hudFxEffective.toUpperCase()} FX`;
        perfEl.style.color = currentFps >= 45 ? 'var(--accent-green)' : currentFps >= 28 ? 'var(--accent-gold)' : '#f87171';
      }
    }
  }

  // =========================================================================
  // FIXED AUDIO ENGINE (Single Gemini Voice Identity + IndexedDB Greeting Cache + Gesture Unlock)
  // =========================================================================
  const GREETING_IDB_NAME = 'jarvis-tts-cache';
  const GREETING_IDB_STORE = 'greetings';
  const GREETING_IDB_TTL_MS = 6 * 60 * 60_000;

  function openGreetingIdb() {
    return new Promise((resolve) => {
      if (!('indexedDB' in window)) { resolve(null); return; }
      try {
        const req = indexedDB.open(GREETING_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(GREETING_IDB_STORE)) {
            db.createObjectStore(GREETING_IDB_STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function readGreetingIdb(cacheKey) {
    const db = await openGreetingIdb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(GREETING_IDB_STORE, 'readonly');
        const store = tx.objectStore(GREETING_IDB_STORE);
        const req = store.get(cacheKey);
        req.onsuccess = () => {
          const row = req.result;
          if (!row || !row.audio_base64 || Date.now() > Number(row.expiresAt || 0) || row.buildVersion !== clientBuildVersion) {
            resolve(null);
            return;
          }
          resolve(row);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function writeGreetingIdb(cacheKey, record) {
    if (!record || !record.audio_base64) return;
    const db = await openGreetingIdb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(GREETING_IDB_STORE, 'readwrite');
        const store = tx.objectStore(GREETING_IDB_STORE);
        store.put({
          key: cacheKey,
          text: record.text,
          audio_base64: record.audio_base64,
          audio_mime: record.audio_mime || 'audio/wav',
          voice_name: record.voice_name,
          detected_language: record.detected_language || 'en',
          tts_source: 'gemini',
          buildVersion: clientBuildVersion,
          expiresAt: Date.now() + GREETING_IDB_TTL_MS,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function withClientTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }

  async function prewarmGreetingBeforeReady(force = false) {
    const curLang = langMode.value || 'auto';
    const curVoice = resolveExpectedVoiceClient(curLang === 'auto' ? 'en' : curLang, '');
    const cacheKey = `${curVoice}:${curLang}`;
    if (!force && clientGreetingCache.has(cacheKey)) {
      greetingPrewarmed = true;
      voiceDiagnostics.greetingStatus = 'cached';
      updateVoiceStatusLabel();
      return clientGreetingCache.get(cacheKey);
    }
    if (!force) {
      const idbHit = await readGreetingIdb(cacheKey);
      if (idbHit) {
        const normalized = {
          text: idbHit.text,
          audio_base64: idbHit.audio_base64,
          audio_mime: idbHit.audio_mime || 'audio/wav',
          voice_name: idbHit.voice_name,
          detected_language: idbHit.detected_language || curLang,
          tts_source: 'gemini',
          tts_latency_ms: 0,
          cached: true,
        };
        clientGreetingCache.set(cacheKey, normalized);
        greetingPrewarmed = true;
        voiceDiagnostics.greetingStatus = 'cached (idb)';
        updateVoiceStatusLabel();
        return normalized;
      }
    }
    if (greetingPrewarmPromise && !force) return greetingPrewarmPromise;

    voiceDiagnostics.greetingStatus = 'warming';
    updateVoiceStatusLabel();
    greetingPrewarmPromise = (async () => {
      try {
        const res = await apiFetch(`/api/voice/greeting?language=${encodeURIComponent(curLang)}&tts=${shouldSpeakOutput() ? '1' : '0'}`);
        if (res.ok) {
          const data = await res.json();
          if (data.voice_name && !voiceConfig.perLanguageVoiceEnabled) {
            voiceConfig.voiceName = data.voice_name;
            voiceDiagnostics.configuredVoice = data.voice_name;
            if (voiceSelectEl) voiceSelectEl.value = data.voice_name;
          }
          if (data.audio_base64 && data.tts_source === 'gemini') {
            clientGreetingCache.set(cacheKey, data);
            await writeGreetingIdb(cacheKey, data);
          }
          greetingPrewarmed = true;
          voiceDiagnostics.greetingStatus = data.audio_base64 ? (data.cached ? 'cached' : 'prewarmed') : 'text-only';
          if (data.audio_base64) {
            recordVoiceDiagEvent({
              source: 'gemini',
              voice: data.voice_name || curVoice,
              expectedVoice: data.voice_name || curVoice,
              lang: data.detected_language || curLang,
              latencyMs: data.tts_latency_ms || 0,
              cached: Boolean(data.cached),
              note: 'Greeting prewarm',
            });
          }
          updateVoiceStatusLabel();
          return data;
        }
      } catch {}
      greetingPrewarmed = true;
      voiceDiagnostics.greetingStatus = 'ready';
      updateVoiceStatusLabel();
      return null;
    })().finally(() => {
      greetingPrewarmPromise = null;
    });
    return greetingPrewarmPromise;
  }

  async function triggerIntroGreetingOnce() {
    if (!isAuthed || introSent) return;
    introSent = true;
    const pre = await withClientTimeout(prewarmGreetingBeforeReady(false), 2000);
    if (pre && pre.text) {
      const introReqId = `intro-${++requestSeq}`;
      const expectedVoice = pre.voice_name || resolveExpectedVoiceClient(pre.detected_language || langMode.value, pre.text);
      turnLockedVoiceMap.set(introReqId, expectedVoice);
      if (shouldShowAssistantText()) {
        appendJarvisLine(pre.text, true);
      }
      if (shouldSpeakOutput()) {
        if (pre.audio_base64 && pre.tts_source === 'gemini') {
          if (!audioUnlocked) {
            pendingUnlockGreeting = {
              requestId: introReqId,
              text: pre.text,
              audio_base64: pre.audio_base64,
              audio_mime: pre.audio_mime || 'audio/wav',
              voice_name: expectedVoice,
              detected_language: pre.detected_language || 'en',
              tts_source: 'gemini',
              tts_latency_ms: pre.tts_latency_ms || 0,
              cached: Boolean(pre.cached),
            };
          } else {
            playAudioBase64(pre.audio_base64, pre.text, true, pre.audio_mime || 'audio/wav', false, {
              requestId: introReqId,
              source: 'gemini',
              voiceName: expectedVoice,
              expectedVoice,
              language: pre.detected_language || 'en',
              latencyMs: pre.tts_latency_ms || 0,
              cached: Boolean(pre.cached),
              isAutoIntro: true,
            });
          }
        } else {
          // Audio not ready within 2s — skip speaking greeting and keep text only (never use browser speech)
          if (!audioUnlocked) {
            pendingUnlockGreeting = {
              requestId: introReqId,
              text: pre.text,
              audio_base64: null,
              tts_source: 'none',
              voice_name: expectedVoice,
              detected_language: pre.detected_language || 'en',
              alreadyShownText: true,
            };
          } else {
            setVoiceStatusChip('loading', '⏳ Voice loading');
            recordVoiceDiagEvent({
              source: 'none',
              voice: expectedVoice,
              expectedVoice,
              lang: pre.detected_language || 'en',
              latencyMs: pre.tts_latency_ms || 0,
              skipAssert: true,
              note: 'Greeting skipped speech (2s cap / unavailable)',
            });
          }
        }
      }
      return;
    }
    // Timed out >2s on greeting prewarm: fetch text-only greeting silently without auto-speaking
    try {
      const curLang = langMode.value || 'auto';
      const txtRes = await apiFetch(`/api/voice/greeting?language=${encodeURIComponent(curLang)}&tts=0`);
      if (txtRes.ok) {
        const d = await txtRes.json();
        if (d.text && shouldShowAssistantText()) appendJarvisLine(d.text, true);
      }
    } catch {}
    if (!audioUnlocked) {
      pendingUnlockGreeting = { text: '', audio_base64: null, alreadyShownText: true };
    }
  }

  async function runActivatedGreetingAfterUnlock() {
    if (!shouldSpeakOutput() || !audioUnlocked) return;
    if (pendingUnlockGreeting) {
      const g = pendingUnlockGreeting;
      pendingUnlockGreeting = null;
      if (g.audio_base64 && g.tts_source === 'gemini') {
        playAudioBase64(g.audio_base64, g.text || '', true, g.audio_mime || 'audio/wav', false, {
          requestId: g.requestId,
          source: 'gemini',
          voiceName: g.voice_name,
          expectedVoice: g.voice_name,
          language: g.detected_language || 'en',
          latencyMs: g.tts_latency_ms || 0,
          cached: Boolean(g.cached),
        });
        return;
      }
    }
    // Wait up to 2s for Gemini greeting audio if intro hasn't already spoken
    if (!introSent || isPlayingAudio || audioQueue.length > 0) return;
    const pre = await withClientTimeout(prewarmGreetingBeforeReady(false), 2000);
    if (!pre) {
      setVoiceStatusChip('loading', '⏳ Voice loading');
      return;
    }
    if (pre.audio_base64 && pre.tts_source === 'gemini') {
      const gid = `intro-act-${++requestSeq}`;
      turnLockedVoiceMap.set(gid, pre.voice_name);
      playAudioBase64(pre.audio_base64, pre.text || '', true, pre.audio_mime || 'audio/wav', false, {
        requestId: gid,
        source: 'gemini',
        voiceName: pre.voice_name,
        expectedVoice: pre.voice_name,
        language: pre.detected_language || 'en',
        latencyMs: pre.tts_latency_ms || 0,
        cached: Boolean(pre.cached),
      });
    }
  }

  async function ensureAudioUnlocked(fromGesture = false) {
    const wasUnlocked = audioUnlocked;
    // Never silently unlock audio on background/non-gesture calls while mobile gate is locked
    if (!fromGesture && !wasUnlocked) {
      updateVoiceStatusLabel();
      return false;
    }
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && !isAudioInit) {
      analyser = audioCtx.createAnalyser(); analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.12;
      audioGainNode = audioCtx.createGain(); audioGainNode.gain.value = masterVolume;
      analyser.connect(audioGainNode); audioGainNode.connect(audioCtx.destination);
      isAudioInit = true;
    }
    // Play silent 1-sample buffer & resume synchronously inside the user tap gesture
    let resumePromise = null;
    if (audioCtx) {
      try {
        const silentBuf = audioCtx.createBuffer(1, 1, 22050);
        const silentSrc = audioCtx.createBufferSource();
        silentSrc.buffer = silentBuf;
        silentSrc.connect(audioCtx.destination);
        silentSrc.start(0);
      } catch {}
      if (audioCtx.state === 'suspended') {
        try { resumePromise = audioCtx.resume(); } catch {}
      }
    }
    if (resumePromise) {
      try { await Promise.race([resumePromise, new Promise(r => setTimeout(r, 250))]); } catch {}
    }
    if (backupVoiceEnabled && 'speechSynthesis' in window) {
      try { window.speechSynthesis.getVoices(); } catch {}
    }

    const ok = Boolean(audioCtx && audioCtx.state === 'running');
    audioUnlocked = ok;
    updateVoiceStatusLabel();

    if (ok && !wasUnlocked) {
      if (pendingUnlockGreeting) {
        await runActivatedGreetingAfterUnlock();
      } else if (audioQueue.length && !isPlayingAudio && !isPreparingAudio) {
        processAudioQueue();
      }
    }
    return ok;
  }

  function clearLivePlaybackQueue() {
    liveNextPlayTime = 0;
    for (const src of Array.from(liveScheduledSources)) {
      try { src.onended = null; src.stop(0); src.disconnect(); } catch {}
    }
    liveScheduledSources.clear();
  }

  function stopActiveAudioSource() {
    audioPlaybackGen++;
    speechFallbackGen++;
    clearTimeout(speechFallbackTimer);
    clearLivePlaybackQueue();
    if (audioSourceNode) {
      try { audioSourceNode.onended = null; audioSourceNode.stop(0); audioSourceNode.disconnect(); } catch {}
      audioSourceNode = null;
    }
    if (fallbackAudioEl) {
      try { fallbackAudioEl.onplay = null; fallbackAudioEl.onended = null; fallbackAudioEl.onerror = null; fallbackAudioEl.pause(); fallbackAudioEl.src = ''; } catch {}
      fallbackAudioEl = null;
    }
    window.__jarvisActiveUtter = null;
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch {} }
    isPlayingAudio = false; isPreparingAudio = false; currentVoiceRms = 0;
  }

  function playViaHtmlAudio(bytes, mimeType = 'audio/wav', captionText = '', meta = {}) {
    return new Promise((resolve) => {
      const check = assertVoiceConsistency({
        source: meta.source || 'gemini',
        voice: meta.voiceName || voiceConfig.voiceName,
        expectedVoice: meta.expectedVoice,
        lang: meta.language || 'en',
        text: captionText,
      });
      if (check.isAnomaly && !backupVoiceEnabled) {
        resolve();
        return;
      }
      try {
        const blob = new Blob([bytes], { type: mimeType || 'audio/wav' });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.volume = masterVolume;
        fallbackAudioEl = audio;
        const finish = () => {
          URL.revokeObjectURL(url);
          if (fallbackAudioEl === audio) fallbackAudioEl = null;
          resolve();
        };
        audio.onplay = () => {
          markClientFirstAudio();
          isPlayingAudio = true;
          setState('speaking', null, captionText ? { caption: captionText } : {});
        };
        audio.onended = finish;
        audio.onerror = finish;
        audio.play().catch(() => { updateVoiceStatusLabel(); finish(); });
      } catch { resolve(); }
    });
  }

  function looksLikeRomanUrduClient(text) {
    const words = String(text || '').toLowerCase().match(/\b[a-z]+\b/g) || [];
    if (!words.length) return false;
    const markers = new Set([
      'aap','tum','mein','mujhe','mujy','mera','meri','mere','kaise','kese','kesy','kaisa','kaisi',
      'kya','kia','kyun','kyn','kab','kahan','kaun','haan','nahi','nahin','nhi','hai','hei','hain',
      'hoon','hun','hn','ho','raha','rahi','rha','rhi','bhai','yaar','theek','thk','bilkul','acha',
      'accha','bohat','bahut','bht','karo','kro','krna','karna','batao','btao','sunao','puch','pooch',
      'shukriya','salam','assalamualaikum','mausam','aaj','kal','din','abhi','sab','kuch','madad','kya'
    ]);
    let hits = 0;
    for (const w of words) {
      if (markers.has(w)) hits++;
    }
    return hits >= 2;
  }

  function pickMaleBrowserVoice(langGroup) {
    const voices = window.speechSynthesis?.getVoices?.() || [];
    if (!voices.length) return null;
    const femaleAvoid = /\b(female|woman|girl|samantha|victoria|zira|hazel|sonia|libby|susan|aria|jenny|karen|moira|tessa|fiona|uzma|heera|kalpana|veena|neerja|swara|lekha|amelie|alice|anna|elsa|sara|katja|catherine|cortana|flo|shelley|sandy)\b|x-(hia|hie|urm|gba|sfb|tpf)/i;
    const malePrefer = /\b(male|man|daniel|george|ryan|guy|david|mark|alex|fred|arthur|oliver|thomas|james|asad|salman|ravi|prabhat|madhur|hemant|charon|fenrir)\b|x-(hid|hic|gbd|rjs|iom|iob)/i;
    const isEnMale = v => (v.lang || '').toLowerCase().startsWith('en') && !femaleAvoid.test(v.name);
    const isUrMale = v => (v.lang || '').toLowerCase().startsWith('ur') && !femaleAvoid.test(v.name);
    const isHiMale = v => (v.lang || '').toLowerCase().startsWith('hi') && !femaleAvoid.test(v.name);

    let matching = [];
    if (langGroup === 'ur') {
      matching = voices.filter(isUrMale);
      if (!matching.length) matching = voices.filter(isHiMale);
    } else if (langGroup === 'roman') {
      matching = voices.filter(isHiMale);
      if (!matching.length) matching = voices.filter(isUrMale);
    } else {
      matching = voices.filter(isEnMale);
    }

    const nonFemaleAll = voices.filter(v => !femaleAvoid.test(v.name));
    const pool = matching.length ? matching : (voices.filter(isEnMale).length ? voices.filter(isEnMale) : (nonFemaleAll.length ? nonFemaleAll : voices));
    return (
      pool.find(v => malePrefer.test(v.name)) ||
      pool.find(v => (langGroup === 'roman' ? /hi-in|ur-pk/i : langGroup === 'ur' ? /ur-pk|hi-in/i : /en-gb|en-us/i).test(v.lang) && !femaleAvoid.test(v.name)) ||
      pool[0] ||
      null
    );
  }

  function speakBrowserFallback(text, isAutoIntro = false, forceAudio = false, meta = {}) {
    // STRICT RULE: Browser speechSynthesis is ONLY allowed if user explicitly turned on "Backup voice" in Settings.
    if (!backupVoiceEnabled) {
      if (meta.expectedVoice || meta.latencyMs || meta.wasTtsFailure) {
        setVoiceStatusChip('loading', '⏳ Voice loading');
        recordVoiceDiagEvent({
          source: 'none',
          voice: meta.expectedVoice || voiceConfig.voiceName,
          expectedVoice: meta.expectedVoice || voiceConfig.voiceName,
          lang: meta.language || 'en',
          latencyMs: meta.latencyMs || 0,
          anomaly: Boolean(meta.wasTtsFailure),
          skipAssert: true,
          note: 'Skipped speech (Gemini TTS unavailable; Backup voice OFF)',
        });
      }
      isPlayingAudio = false;
      setState(activeCallType ? 'listening' : 'idle');
      return;
    }
    if (!text || !('speechSynthesis' in window) || masterVolume <= 0.02 || (!forceAudio && !shouldSpeakOutput())) {
      isPlayingAudio = false;
      setState(activeCallType ? 'listening' : 'idle');
      return;
    }
    if (!audioUnlocked) {
      updateVoiceStatusLabel();
      setState('idle');
      return;
    }
    try {
      clearTimeout(speechFallbackTimer);
      window.speechSynthesis.cancel();
      const myGen = ++speechFallbackGen;
      const utter = new SpeechSynthesisUtterance(text);
      window.__jarvisActiveUtter = utter;
      const hasUrduScript = /[\u0600-\u06FF]/.test(text);
      const hasRoman = !hasUrduScript && looksLikeRomanUrduClient(text);
      const langPref = langMode.value || 'auto';
      let langGroup = 'en';
      if (hasUrduScript || langPref === 'ur') {
        langGroup = 'ur';
        utter.lang = 'ur-PK';
      } else if (hasRoman || langPref === 'roman') {
        langGroup = 'roman';
        utter.lang = 'hi-IN';
      } else {
        langGroup = 'en';
        utter.lang = 'en-GB';
      }
      utter.volume = masterVolume;
      utter.rate = langGroup === 'en' ? 0.98 : 0.94;
      utter.pitch = 0.84;
      const chosen = pickMaleBrowserVoice(langGroup);
      if (chosen) utter.voice = chosen;
      const chosenName = chosen ? `${chosen.name} (${chosen.lang})` : `Browser default (${utter.lang})`;

      setVoiceStatusChip('backup', chosen?.name || utter.lang);
      recordVoiceDiagEvent({
        source: 'browser',
        voice: chosenName,
        expectedVoice: meta.expectedVoice || voiceConfig.voiceName,
        lang: utter.lang,
        latencyMs: meta.latencyMs || 0,
        cached: false,
        anomaly: true,
        note: 'User-enabled backup browser TTS',
      });

      const finish = () => {
        if (myGen !== speechFallbackGen) return;
        clearTimeout(speechFallbackTimer);
        window.__jarvisActiveUtter = null;
        isPlayingAudio = false;
        setState('idle');
      };

      utter.onstart = () => {
        if (myGen !== speechFallbackGen) return;
        markClientFirstAudio();
        isPlayingAudio = true;
        setState('speaking', null, { caption: text });
      };
      utter.onend = finish;
      utter.onerror = finish;
      window.speechSynthesis.speak(utter);

      setTimeout(() => {
        if (myGen === speechFallbackGen && !window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
          finish();
        }
      }, 2200);
      speechFallbackTimer = setTimeout(finish, Math.max(5000, Math.min(28000, text.length * 105)));
    } catch {
      isPlayingAudio = false;
      setState('idle');
    }
  }

  function playAudioBase64(b64, text = '', isFirst = false, mimeType = 'audio/wav', forceAudio = false, meta = {}) {
    if (!b64 || (!forceAudio && !shouldSpeakOutput())) return;
    const reqId = meta.requestId || '';
    const srcType = meta.source || 'gemini';
    const langTag = meta.language || langMode.value || 'en';
    const lockedForTurn = reqId ? turnLockedVoiceMap.get(reqId) : null;
    const expectedVoice = meta.expectedVoice || lockedForTurn || resolveExpectedVoiceClient(langTag, text);
    const actualVoice = meta.voiceName || expectedVoice;
    if (reqId && !lockedForTurn && expectedVoice) {
      turnLockedVoiceMap.set(reqId, expectedVoice);
    }

    const check = assertVoiceConsistency({
      source: srcType,
      voice: actualVoice,
      expectedVoice,
      lang: langTag,
      text,
    });
    if (check.isAnomaly) {
      recordVoiceDiagEvent({
        source: srcType,
        voice: actualVoice,
        expectedVoice,
        lang: langTag,
        latencyMs: meta.latencyMs || 0,
        cached: Boolean(meta.cached),
        anomaly: true,
        note: 'Blocked non-consistent audio playback',
      });
      if (!backupVoiceEnabled) {
        setVoiceStatusChip('loading', '⏳ Voice blocked');
        return;
      }
    }

    if (!audioUnlocked && !forceAudio) {
      if (meta.isAutoIntro) {
        pendingUnlockGreeting = {
          requestId: reqId || `intro-${Date.now()}`,
          text,
          audio_base64: b64,
          audio_mime: mimeType || 'audio/wav',
          voice_name: actualVoice,
          detected_language: langTag,
          tts_source: srcType,
          tts_latency_ms: meta.latencyMs || 0,
          cached: Boolean(meta.cached),
        };
      }
      updateVoiceStatusLabel();
      return;
    }

    try {
      setVoiceStatusChip('off');
      recordVoiceDiagEvent({
        source: srcType,
        voice: actualVoice,
        expectedVoice,
        lang: langTag,
        latencyMs: meta.latencyMs || 0,
        cached: Boolean(meta.cached),
        note: meta.note || (isFirst ? 'First chunk' : 'Stream chunk'),
      });
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      audioQueue.push({
        bytes,
        mime: mimeType || 'audio/wav',
        text,
        isFirst,
        source: srcType,
        voiceName: actualVoice,
        expectedVoice,
        language: langTag,
      });
      if (!isPlayingAudio && !isPreparingAudio) processAudioQueue();
    } catch (err) { console.error('Invalid audio base64:', err); }
  }

  async function processAudioQueue() {
    if (isPlayingAudio || isPreparingAudio) return;
    if (!audioQueue.length) {
      currentVoiceRms = 0;
      isPlayingAudio = false;
      isPreparingAudio = false;
      setState(activeCallType ? 'listening' : 'idle');
      if (wakeEnabled && !micPermissionDenied && !activeCallType) setTimeout(startRecognition, 250);
      return;
    }

    isPreparingAudio = true;
    const myGen = ++audioPlaybackGen;
    const unlocked = await ensureAudioUnlocked(false);
    if (!unlocked) {
      // Wait for explicit tap gesture on "Tap to activate Jarvis" rather than falling back to female voice
      isPreparingAudio = false;
      isPlayingAudio = false;
      updateVoiceStatusLabel();
      setState('idle');
      return;
    }
    const item = audioQueue.shift();

    if (myGen !== audioPlaybackGen || !item) {
      isPreparingAudio = false;
      isPlayingAudio = false;
      setState('idle');
      return;
    }

    if (wakeEnabled && !activeCallType && !micPermissionDenied && !isRecognizing) {
      setTimeout(startRecognition, 120);
    }

    try {
      const buffer = await audioCtx.decodeAudioData(item.bytes.buffer.slice(0));
      if (myGen !== audioPlaybackGen) { isPreparingAudio = false; isPlayingAudio = false; return; }
      if (audioSourceNode) {
        try { audioSourceNode.onended = null; audioSourceNode.stop(0); audioSourceNode.disconnect(); } catch {}
      }
      audioSourceNode = audioCtx.createBufferSource();
      audioSourceNode.buffer = buffer;
      audioSourceNode.connect(analyser);
      audioSourceNode.onended = () => {
        if (myGen !== audioPlaybackGen) return;
        audioSourceNode = null;
        isPlayingAudio = false;
        isPreparingAudio = false;
        processAudioQueue();
      };
      isPreparingAudio = false;
      isPlayingAudio = true;
      markClientFirstAudio();
      setState('speaking', null, { caption: item.text || '' });
      audioSourceNode.start(0);
    } catch (err) {
      console.warn('WebAudio decode failed, using HTMLAudio fallback:', err);
      await playViaHtmlAudio(item.bytes, item.mime, item.text || '', item);
      if (myGen !== audioPlaybackGen) return;
      isPreparingAudio = false;
      isPlayingAudio = false;
      processAudioQueue();
    }
  }

  function stopAllExecution(reason = 'manual') {
    latestReqId = `cancelled-${++requestSeq}`;
    clearThinkingTimers();
    clearErrorTimer();
    stopActiveAudioSource();
    audioQueue = [];
    activeJarvisBubble = null;
    activeSubtitleText = '';
    lastPreviewSentence = '';
    activeLiveCaption = '';
    if (liveWs?.readyState === WebSocket.OPEN) {
      try { liveWs.send(JSON.stringify({ type: 'audio_stream_end' })); } catch {}
    }
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'interrupt' })); } catch {}
    }
    if (reason === 'voice_barge_in') {
      listeningHoldUntil = Date.now() + 3500;
      setState('listening');
    } else {
      listeningHoldUntil = 0;
      setState(activeCallType ? 'listening' : 'idle');
    }
    if (wakeEnabled && !activeCallType) setTimeout(startRecognition, 150);
  }

  function interruptSpeech() {
    stopAllExecution('voice_barge_in');
  }

  // =========================================================================
  // API KEY SWITCHER & AUTO-FINDER
  // =========================================================================
  function updateActiveKeyBadge(labelOrStatus) {
    if (!labelOrStatus) return;
    let shortLbl = 'Auto';
    if (typeof labelOrStatus === 'string') {
      shortLbl = labelOrStatus.replace('Gemini Key ', 'G').replace('Groq Backup ', 'Groq ').replace('Gemini Default', 'G-Def');
    } else if (labelOrStatus.activeLabel) {
      const prefix = labelOrStatus.selectedId === 'auto' ? 'Auto: ' : '';
      shortLbl = prefix + labelOrStatus.activeLabel.replace('Gemini Key ', 'G').replace('Groq Backup ', 'Groq ').replace('Gemini Default', 'G-Def');
    }
    if (btnKeySelect) btnKeySelect.textContent = `🔑 ${shortLbl}`;
    if (mobKeySelect) mobKeySelect.textContent = `🔑 API Key: ${shortLbl}`;
  }

  function renderKeyModal(statusObj) {
    const list = document.getElementById('key-list');
    if (!list) return;
    list.innerHTML = '';

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.className = `key-slot-btn ${statusObj.selectedId === 'auto' ? 'active' : ''}`;
    autoBtn.innerHTML = `<div><strong>🤖 Auto-Switch (Best Free Key)</strong><div style="font-size:11px;color:var(--text-muted);">Automatically switches Gemini 1..5 & Groq backups on rate limit</div></div><span class="key-badge ready">AUTO</span>`;
    autoBtn.onclick = () => selectKeySlot('auto');
    list.appendChild(autoBtn);

    const keys = statusObj.keys || [];
    if (!keys.length) {
      const empty = document.createElement('div');
      empty.className = 'card';
      empty.textContent = 'No API keys detected yet. Add GOOGLE_AI_API_KEY_1..5 or GROQ_API_KEY_1..3 in Settings > Secrets.';
      list.appendChild(empty);
      return;
    }

    keys.forEach(k => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = statusObj.selectedId === k.id || (statusObj.selectedId === 'auto' && statusObj.activeId === k.id);
      btn.className = `key-slot-btn ${isSelected ? 'active' : ''}`;
      const statusText = k.status === 'cooldown' ? `WAIT ${k.cooldownRemainingSec}s` : k.status.toUpperCase();
      const u = k.usage || {};
      const callsCount = Number(u.totalCalls || 0);
      const rlCount = Number(u.rateLimitHits || 0);
      const roleNote = k.backgroundOnly ? 'Background Key' : (k.provider === 'gemini' ? 'Google Gemini Free Tier' : 'Groq Free Backup');
      btn.innerHTML = `<div><strong>${escapeHtml(k.label)}</strong><div style="font-size:10.5px;color:var(--text-muted);">${roleNote}${statusObj.activeId === k.id ? ' • ACTIVE' : ''} • ${callsCount} calls${rlCount ? ` • ${rlCount} rate-limits` : ''}</div></div><span class="key-badge ${k.status}">${statusText}</span>`;
      btn.onclick = () => selectKeySlot(k.id);
      list.appendChild(btn);
    });
  }

  async function selectKeySlot(id) {
    try {
      const r = await apiFetch('/api/keys/select', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id })
      });
      const d = await r.json();
      if (d?.status) {
        if (!latestDash) latestDash = {};
        latestDash.key_status = d.status;
        updateActiveKeyBadge(d.status);
        renderKeyModal(d.status);
        showToast(id === 'auto' ? 'Auto-failover mode active' : `Switched to ${d.status.activeLabel}`);
      }
    } catch { showToast('Could not switch key'); }
  }

  async function openKeyModal() {
    keyModal.classList.add('open');
    try {
      const r = await apiFetch('/api/keys');
      if (r.ok) {
        const st = await r.json();
        updateActiveKeyBadge(st);
        renderKeyModal(st);
      }
    } catch {}
  }

  document.getElementById('key-close-btn').onclick = () => keyModal.classList.remove('open');
  keyModal.onclick = (e) => { if (e.target === keyModal) keyModal.classList.remove('open'); };
  document.getElementById('key-probe-btn').onclick = async () => {
    const btn = document.getElementById('key-probe-btn');
    btn.textContent = '⏳ Testing free keys...';
    btn.disabled = true;
    try {
      const r = await apiFetch('/api/keys/probe', { method: 'POST' });
      const d = await r.json();
      if (d?.status) {
        updateActiveKeyBadge(d.status);
        renderKeyModal(d.status);
      }
      showToast(d?.message || 'Key probe finished');
    } catch {
      showToast('Key check failed');
    } finally {
      btn.textContent = '🔍 Auto-Find Free Working Key';
      btn.disabled = false;
    }
  };

  // =========================================================================
  // QUICK WHATSAPP + WEBSOCKET
  // =========================================================================
  function openQuickWhatsAppModal(prefillTarget = '', prefillMsg = '') {
    const strip = document.getElementById('wa-contacts-strip');
    strip.innerHTML = '';
    const contacts = (latestDash?.contacts || []).filter(c => c.phone);
    if (contacts.length) {
      contacts.slice(0, 12).forEach(ct => {
        const pill = document.createElement('button');
        pill.type = 'button'; pill.className = 'wa-contact-pill';
        pill.textContent = ct.display_name;
        pill.onclick = () => {
          document.querySelectorAll('.wa-contact-pill').forEach(p => p.classList.remove('active'));
          pill.classList.add('active');
          document.getElementById('wa-target').value = ct.phone;
          document.getElementById('wa-message').focus();
        };
        strip.appendChild(pill);
      });
    } else {
      strip.innerHTML = '<span style="font-size:11px;color:var(--text-muted);">Save contacts in Contacts tab for 1-tap selection.</span>';
    }
    if (prefillTarget) document.getElementById('wa-target').value = prefillTarget;
    if (prefillMsg) document.getElementById('wa-message').value = prefillMsg;
    waModal.classList.add('open');
    setTimeout(() => document.getElementById(prefillTarget ? 'wa-message' : 'wa-target').focus(), 50);
  }

  function resolvePhoneFromInput(raw) {
    const val = (raw || '').trim();
    const digits = val.replace(/[^\d]/g, '');
    if (digits.length >= 7) return digits;
    const stripped = val.toLowerCase().replace(/\b(bhai|bhaiya|bro|brother|sir|sahab|sb|janab|ji|ustad|dost|mr|mrs|ms)\b/g, '').replace(/\s+/g, ' ').trim();
    const q = stripped || val.toLowerCase();
    const match = (latestDash?.contacts || []).find(c => {
      const dn = c.display_name.toLowerCase();
      return (dn.includes(q) || q.includes(dn)) && c.phone;
    });
    return match ? match.phone.replace(/[^\d]/g, '') : '';
  }

  document.querySelectorAll('.wa-tpl-pill').forEach(btn => {
    btn.onclick = () => { document.getElementById('wa-message').value = btn.dataset.tpl; };
  });
  document.getElementById('wa-close-btn').onclick = () => waModal.classList.remove('open');
  waModal.onclick = (e) => { if (e.target === waModal) waModal.classList.remove('open'); };
  document.getElementById('wa-open-direct-btn').onclick = () => {
    const rawTarget = document.getElementById('wa-target').value.trim();
    const msg = document.getElementById('wa-message').value.trim();
    const phone = resolvePhoneFromInput(rawTarget);
    if (!phone) { showToast('Enter valid number with country code or pick a saved contact'); return; }
    const enc = msg ? encodeURIComponent(msg) : '';
    const webUrl = IS_MOBILE
      ? `https://wa.me/${phone}${enc ? '?text=' + enc : ''}`
      : `https://web.whatsapp.com/send?phone=${phone}${enc ? '&text=' + enc : ''}`;
    const nativeUrl = IS_MOBILE ? `whatsapp://send?phone=${phone}${enc ? '&text=' + enc : ''}` : null;
    openExternalOrNative(webUrl, nativeUrl);
    waModal.classList.remove('open');
    document.getElementById('wa-message').value = '';
    showToast(IS_MOBILE ? 'Opening WhatsApp mobile app...' : 'Opening WhatsApp Web in Chrome...');
  };
  document.getElementById('wa-ask-ai-btn').onclick = () => {
    const target = document.getElementById('wa-target').value.trim();
    const msg = document.getElementById('wa-message').value.trim();
    if (!target || !msg) { showToast('Enter contact and rough message first'); return; }
    waModal.classList.remove('open');
    sendUserMessage(`Polish this message and send on WhatsApp to ${target}: ${msg}`);
    switchTab('chat');
  };

  function handleUiAction(action) {
    if (!action) return;
    if (action === 'start_video_call') { if (activeCallType !== 'video') startCall('video'); }
    else if (action === 'start_audio_call') { if (activeCallType !== 'audio') startCall('audio'); }
    else if (action === 'end_call') { if (activeCallType) endCall(); }
    else if (action === 'ui_tab:memory_journal') {
      activeMindSubtab = 'journal';
      document.querySelectorAll('.subtab-btn[data-mind]').forEach(b => b.classList.toggle('active', b.dataset.mind === 'journal'));
      switchTab('memory');
    }
    else if (action.startsWith('ui_tab:')) switchTab(action.split(':')[1]);
    else if (action.startsWith('ui_lang:')) {
      const rawV = action.split(':')[1];
      const v = rawV === 'mix' ? 'roman' : (['auto', 'en', 'roman', 'ur'].includes(rawV) ? rawV : 'auto');
      langMode.value = v; mobLangMode.value = v;
      localStorage.setItem('jarvis_lang_mode', v);
    }
    else if (action === 'ui_vol:up') { masterVolume = Math.min(1, masterVolume + 0.25); syncVolumeSliders(); }
    else if (action === 'ui_vol:down') { masterVolume = Math.max(0.1, masterVolume - 0.25); syncVolumeSliders(); }
    else if (action === 'ui_vol:mute') { stopActiveAudioSource(); audioQueue = []; }
    else if (action === 'ui_clear_chat') { document.getElementById('clear-chat-btn').click(); }
    else if (action === 'ui_wake:off') {
      wakeEnabled = false;
      localStorage.setItem('jarvis_wake_always_on', 'false');
      deactivateConvWindow();
      updateWakeBadge();
      stopRecognition();
    }
  }

  function syncVolumeSliders() {
    document.getElementById('volume-slider').value = masterVolume;
    document.getElementById('mob-volume-slider').value = masterVolume;
    if (audioGainNode) audioGainNode.gain.value = masterVolume;
  }

  function initWebSocket() {
    if (!isAuthed || !authToken || (ws && ws.readyState <= 1)) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onopen = () => {
      connBanner.style.display = 'none';
      document.getElementById('sys-online-dot').classList.remove('off');
      document.getElementById('sys-online-lbl').innerText = 'ONLINE';
      ws.send(JSON.stringify({ type: 'auth', token: authToken }));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'auth_ok') {
        authRole = msg.role || authRole;
        authTrustLevel = msg.trust_level || authTrustLevel;
        updateAuthRoleUi();
        ws.send(JSON.stringify({ type: 'set_language', language: langMode.value || 'auto' }));
        ws.send(JSON.stringify({ type: 'set_output_mode', mode: outputMode }));
        ws.send(JSON.stringify({ type: 'set_announce_key_switches', enabled: announceKeySwitches }));
        if (googleAccessToken && authTrustLevel === 'owner') ws.send(JSON.stringify({ type: 'set_workspace_token', token: googleAccessToken }));
        if (authTrustLevel === 'owner') void sendClientContext(false);
        void prewarmGreetingBeforeReady(false).then(() => {
          if (avatarLoaded && !entranceActive && !introSent) void triggerIntroGreetingOnce();
        });
        refreshDashboard();
        return;
      }
      if (msg.active_key) updateActiveKeyBadge(msg.active_key);
      if (msg.type === 'voice_config') {
        applyVoiceConfigClient(msg.config || { voiceName: msg.voiceName });
        return;
      }
      if (msg.type === 'system_notice') {
        handleSystemNotice(msg);
        return;
      }
      if (msg.type === 'context_update' && msg.location) {
        applyResolvedContext(msg.location, msg.debug || null, msg.virtual_life || null);
        return;
      }
      if (msg.type === 'mood_update' && msg.mood) {
        setMood(msg.mood);
        return;
      }
      if (msg.type === 'alert_state') {
        clearTimeout(alertResetTimer);
        if (msg.active) {
          setState('alert');
          playHudSfx('alert');
          if (msg.reason) showToast(`⚠️ ${msg.reason}`);
          alertResetTimer = setTimeout(() => { if (currentState === 'alert') setState('idle'); }, 7500);
        } else if (currentState === 'alert') {
          setState('idle');
        }
        return;
      }
      if (msg.type === 'life_update' && msg.snapshot) {
        if (!latestDash) latestDash = {};
        latestDash.virtual_life = msg.snapshot;
        if (activeTabName === 'memory' && activeMindSubtab === 'journal') renderMindPane();
        renderHudThoughtStream();
        return;
      }
      if (msg.type === 'desktop_status') {
        updatePcAgentBadge(Boolean(msg.connected), msg.agent || null);
        if (document.getElementById('pc-agent-modal')?.classList.contains('open')) void refreshPcAgentModal();
        return;
      }
      if (msg.type === 'proactive_alert') {
        const alertTitle = msg.title ? `${msg.title}: ` : '📌 Proactive Alert: ';
        const textMsg = `${alertTitle}${msg.text || ''}`.trim();
        if (shouldShowAssistantText()) addChatBubble('jarvis', textMsg);
        else recordLiveTranscript('jarvis', textMsg);
        showToast(msg.title ? `📌 ${msg.title}` : '📌 Proactive Alert');
        playHudSfx('alert');
        if (shouldSpeakOutput()) {
          if (msg.audio_base64 && (msg.tts_source || 'gemini') === 'gemini') {
            playAudioBase64(msg.audio_base64, msg.text || '', true, msg.audio_mime || 'audio/wav', false, {
              source: 'gemini',
              voiceName: msg.voice_name,
              language: msg.detected_language || 'en',
              latencyMs: msg.tts_latency_ms || 0,
            });
          } else if (msg.tts_failed) {
            speakBrowserFallback(msg.text || '', false, false, {
              expectedVoice: msg.voice_name,
              language: msg.detected_language || 'en',
              wasTtsFailure: true,
            });
          }
        }
        if (document.getElementById('proactive-modal')?.classList.contains('open')) void refreshProactiveInsights();
        renderHudThoughtStream();
        return;
      }
      if (msg.type === 'agent_plan_update' && msg.run) {
        renderAgentPlanRun(msg.run);
        return;
      }
      if (msg.type === 'reminder') {
        activeJarvisBubble = null;
        if (shouldShowAssistantText()) addChatBubble('jarvis', `⏰ ${msg.text}`);
        else recordLiveTranscript('jarvis', `⏰ ${msg.text}`);
        if (!msg.silent_quiet_hours && shouldSpeakOutput()) {
          if (msg.audio_base64 && (msg.tts_source || 'gemini') === 'gemini') {
            playAudioBase64(msg.audio_base64, msg.text, true, msg.audio_mime || 'audio/wav', false, {
              source: 'gemini',
              voiceName: msg.voice_name,
              language: msg.detected_language || 'en',
              latencyMs: msg.tts_latency_ms || 0,
            });
          } else {
            speakBrowserFallback(msg.text, false, false, {
              expectedVoice: msg.voice_name,
              language: msg.detected_language || 'en',
              latencyMs: msg.tts_latency_ms || 0,
              wasTtsFailure: true,
            });
          }
        }
        const remActions = (msg.todo_id && msg.can_snooze)
          ? [
              { label: '✓ Done', onClick: () => void completeTaskById(msg.todo_id) },
              { label: '⏰ +10m', onClick: () => void snoozeTask(msg.todo_id, 10) },
            ]
          : null;
        showToast(`⏰ ${msg.title || msg.text}`, msg.bucket === 'missed' ? 'warn' : 'info', remActions);
        playHudSfx('alert');
        refreshDashboard(); return;
      }
      if (msg.type === 'reminder_sync') {
        refreshDashboard(); return;
      }
      if (msg.request_id && msg.request_id !== latestReqId) return;

      if (msg.type === 'error' || msg.action === 'error') {
        handleSystemNotice({
          kind: 'error',
          severity: 'error',
          text: msg.text || 'Something went wrong, Sir.',
          done: true,
          request_id: msg.request_id,
          active_key: msg.active_key,
        });
        return;
      }

      const sentenceText = msg.text || msg.sentence || '';
      const isFirst = Boolean(msg.is_first_sentence || msg.action === 'intro' || msg.type === 'call_status');

      if (msg.type === 'text_preview' && (sentenceText || msg.file_created || msg.extracted_text)) {
        markFirstTokenArrived();
        if (msg.request_id && (msg.voice_name || msg.locked_voice)) {
          turnLockedVoiceMap.set(msg.request_id, msg.locked_voice || msg.voice_name);
        }
        if (msg.latency && clientTurnTiming) {
          clientTurnTiming.serverMeta = { ...(clientTurnTiming.serverMeta || {}), ...msg.latency };
        }
        if (sentenceText) lastPreviewSentence = sentenceText;
        appendJarvisLine(sentenceText, isFirst, msg.open_url || null, msg.file_created || null, msg.extracted_text || null, msg.vision_mode || null);
        if (msg.file_created) handleCreatedFile(msg.file_created, true);
        else if (msg.open_url || msg.native_url) openExternalOrNative(msg.open_url, msg.native_url);
        handleUiAction(msg.action);
        return;
      }

      if (sentenceText || msg.file_created || msg.extracted_text) {
        if (msg.type === 'audio_sentence' || msg.type === 'response' || msg.type === 'call_status') {
          markFirstTokenArrived();
          if (msg.latency && clientTurnTiming) {
            clientTurnTiming.serverMeta = { ...(clientTurnTiming.serverMeta || {}), ...msg.latency };
          }
          if (sentenceText) lastPreviewSentence = sentenceText;
          if (!msg.text_already_shown) {
            appendJarvisLine(sentenceText, isFirst, msg.open_url || null, msg.file_created || null, msg.extracted_text || null, msg.vision_mode || null);
          }
        }
      }
      if (msg.type === 'stream_done' && msg.latency && clientTurnTiming) {
        const e2eMs = Math.round(performance.now() - clientTurnTiming.sentAt);
        const mergedLat = {
          ...msg.latency,
          clientTtftMs: clientTurnTiming.ttftMs ?? msg.latency.llmTtftMs ?? e2eMs,
          clientTtfaMs: clientTurnTiming.ttfaMs ?? msg.latency.serverTtfaMs ?? e2eMs,
          clientE2eMs: e2eMs,
        };
        clientLatencyHistory.unshift(mergedLat);
        if (clientLatencyHistory.length > 25) clientLatencyHistory.length = 25;
        if (!latestDash) latestDash = {};
        if (!latestDash.latency_telemetry) latestDash.latency_telemetry = { summary: {}, recentTurns: [] };
        latestDash.latency_telemetry.summary.lastTurn = mergedLat;
        updateHudLatencyReadout();
        clientTurnTiming = null;
      }
      if (msg.done || msg.type === 'stream_done') {
        scheduleDashboardRefresh(850);
      }
      if ((msg.done || msg.type === 'stream_done') && !isActuallyAudioActive() && !isPreparingAudio && audioQueue.length === 0) {
        setState(activeCallType ? 'listening' : 'idle');
      }
      if (!msg.text_already_shown) {
        if (msg.file_created) handleCreatedFile(msg.file_created, true);
        else if (msg.open_url || msg.native_url) openExternalOrNative(msg.open_url, msg.native_url);
      }
      if (!msg.text_already_shown) handleUiAction(msg.action);

      const isTestAudio = Boolean(msg.is_test_audio);
      if (msg.type === 'state') {
        if (msg.state === 'speaking' && !isActuallyAudioActive()) return;
        if (msg.state === 'thinking') { beginThinkingState(); return; }
        if (msg.state === 'listening') listeningHoldUntil = Date.now() + 3000;
        setState(msg.state, msg.sentiment);
      } else if (msg.audio_base64 && (isTestAudio || shouldSpeakOutput())) {
        const captionForAudio = sentenceText || lastPreviewSentence || '';
        const lockedV = msg.locked_voice || (msg.request_id ? turnLockedVoiceMap.get(msg.request_id) : null) || msg.voice_name;
        playAudioBase64(msg.audio_base64, captionForAudio, isFirst, msg.audio_mime || 'audio/wav', isTestAudio, {
          requestId: msg.request_id || (msg.action === 'intro' ? 'intro' : null),
          source: msg.tts_source || 'gemini',
          voiceName: msg.voice_name || lockedV,
          expectedVoice: lockedV,
          latencyMs: msg.tts_latency_ms || 0,
          cached: Boolean(msg.tts_cached),
          language: msg.detected_language || msg.language || 'en',
          isAutoIntro: msg.action === 'intro',
        });
      } else if (msg.type === 'response' && sentenceText && (isTestAudio || shouldSpeakOutput())) {
        const expectedV = msg.locked_voice || msg.voice_name || resolveExpectedVoiceClient(msg.detected_language || msg.language, sentenceText);
        if (msg.tts_failed || !msg.suppress_audio) {
          speakBrowserFallback(sentenceText, msg.action === 'intro', isTestAudio, {
            requestId: msg.request_id || (msg.action === 'intro' ? 'intro' : null),
            expectedVoice: expectedV,
            language: msg.detected_language || msg.language || 'en',
            latencyMs: msg.tts_latency_ms || 0,
            wasTtsFailure: Boolean(msg.tts_failed),
          });
        }
      }
    };
    ws.onerror = () => {
      if (currentState === 'thinking') {
        transitionError('WebSocket connection error, Sir.');
      }
    };
    ws.onclose = async (e) => {
      ws = null;
      if (e.code === 4403) {
        clearThinkingTimers();
        clearErrorTimer();
        setState('idle');
        showAuthScreen({ error: e.reason || 'This companion device was revoked by owner.' });
        return;
      }
      if (e.code === 4401) {
        clearThinkingTimers();
        clearErrorTimer();
        setState('idle');
        const ok = await refreshAccessToken();
        if (ok) {
          initWebSocket();
        } else {
          showAuthScreen({ error: e.reason || 'Session expired. Please sign in.' });
        }
        return;
      }
      if (currentState === 'thinking') {
        transitionError('Connection lost while thinking, Sir.');
      }
      connBanner.style.display = 'block';
      document.getElementById('sys-online-dot').classList.add('off');
      document.getElementById('sys-online-lbl').innerText = 'RECONNECTING';
      setTimeout(initWebSocket, 2500);
    };
  }

  const VISION_INTENT_REGEX = /\b(what'?s on my screen|whats on my screen|on my screen|read this document|read this text|ocr|debug this|what error|summarize screenshot|summarize my screen|what do you see|look at this|what am i holding)\b/i;

  async function sendUserMessage(text) {
    if (!text?.trim() && !pendingImageBase64) return;
    void ensureAudioUnlocked(true);
    const clean = (text || 'What do you see in this image?').trim();
    const hasLiveScreen = Boolean(screenStream && screenStream.getVideoTracks().some(t => t.readyState === 'live'));
    const shouldAttachLiveVisual =
      !pendingImageBase64 && (hasLiveScreen || activeCallType === 'video' || VISION_INTENT_REGEX.test(clean));
    const liveVisualFrame = shouldAttachLiveVisual ? captureVisualFrame(1280) : null;
    const imgToSend = pendingImageBase64 || liveVisualFrame;
    const userThumb = pendingImageBase64 || liveVisualFrame;
    clearPendingImage();

    stopActiveAudioSource(); audioQueue = [];
    activeJarvisBubble = null; activeSubtitleText = ''; lastPreviewSentence = '';
    addChatBubble('user', clean, null, userThumb);
    playHudSfx('send');
    latestReqId = `req-${++requestSeq}`;
    clientTurnTiming = { reqId: latestReqId, sentAt: performance.now(), ttftMs: null, ttfaMs: null, serverMeta: null };
    beginThinkingState();

    if (liveReady && liveWs?.readyState === WebSocket.OPEN && !imgToSend) {
      liveUserBubble = null;
      liveAssistantBubble = null;
      liveWs.send(JSON.stringify({ type: 'text_turn', text: clean }));
      return;
    }

    const selectedLang = langMode.value || 'auto';
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'user_message',
        text: clean,
        language: selectedLang,
        output_mode: outputMode,
        image_base64: imgToSend,
        request_id: latestReqId,
        is_mobile: IS_MOBILE,
      }));
    } else if (imgToSend) {
      try {
        const res = await apiFetch('/api/vision/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: clean, image_base64: imgToSend, language: selectedLang, tts: shouldSpeakOutput() }),
        });
        const data = await res.json();
        if (res.ok && data.reply) {
          markFirstTokenArrived();
          appendJarvisLine(data.reply, true, null);
          if (data.audio_base64 && shouldSpeakOutput()) {
            playAudioBase64(data.audio_base64, data.reply, true, data.audio_mime || 'audio/wav', false, {
              source: data.tts_source || 'gemini',
              voiceName: data.voice_name,
              expectedVoice: data.voice_name,
              language: data.detected_language || selectedLang,
              latencyMs: data.tts_latency_ms || 0,
            });
          } else if (shouldSpeakOutput()) {
            speakBrowserFallback(data.reply, false, false, {
              expectedVoice: data.voice_name,
              language: data.detected_language || selectedLang,
              latencyMs: data.tts_latency_ms || 0,
              wasTtsFailure: Boolean(data.tts_failed),
            });
          } else setState('idle');
        } else {
          transitionError(data?.detail || 'Could not analyze photo right now.');
        }
      } catch {
        transitionError('Reconnecting to server...');
      }
    } else {
      transitionError('Not connected to server yet, Sir. Reconnecting...');
    }
  }

  function updateLiveVoiceBadge() {
    [btnLiveVoice, mobLiveVoice].forEach(el => {
      if (!el) return;
      el.classList.toggle('active', liveVoiceEnabled);
    });
    if (btnLiveVoice) btnLiveVoice.innerText = liveVoiceEnabled ? '⚡ Live: ON' : '⚡ Live: OFF';
    if (mobLiveVoice) mobLiveVoice.innerText = liveVoiceEnabled ? '⚡ Live Voice: ON' : '⚡ Live Voice: OFF';
  }

  function float32ToPcm16Base64(inputFloat32, inputSampleRate) {
    const targetRate = 16000;
    let samples;
    if (inputSampleRate === targetRate) {
      samples = inputFloat32;
    } else {
      const ratio = inputSampleRate / targetRate;
      const outLen = Math.max(1, Math.floor(inputFloat32.length / ratio));
      samples = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = inputFloat32[idx] || 0;
        const b = inputFloat32[Math.min(idx + 1, inputFloat32.length - 1)] || a;
        samples[i] = a + (b - a) * frac;
      }
    }
    const buf = new ArrayBuffer(samples.length * 2);
    const view = new DataView(buf);
    for (let i = 0; i < samples.length; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    }
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  async function playLivePcm24k(base64Str) {
    if (!base64Str || !shouldSpeakOutput()) return;
    const unlocked = await ensureAudioUnlocked();
    if (!unlocked || !audioCtx) return;

    try {
      const bin = atob(base64Str);
      const byteLen = bin.length;
      if (byteLen < 2) return;
      const bytes = new Uint8Array(byteLen);
      for (let i = 0; i < byteLen; i++) bytes[i] = bin.charCodeAt(i);

      const sampleCount = Math.floor(bytes.length / 2);
      const floatSamples = new Float32Array(sampleCount);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < sampleCount; i++) {
        floatSamples[i] = view.getInt16(i * 2, true) / 32768;
      }

      const audioBuf = audioCtx.createBuffer(1, sampleCount, 24000);
      audioBuf.copyToChannel(floatSamples, 0);

      const src = audioCtx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(analyser);

      const now = audioCtx.currentTime;
      if (liveNextPlayTime < now + 0.012) {
        liveNextPlayTime = now + 0.02;
      }
      src.start(liveNextPlayTime);
      liveNextPlayTime += audioBuf.duration;

      liveScheduledSources.add(src);
      isPlayingAudio = true;
      setState('speaking', null, activeLiveCaption ? { caption: activeLiveCaption } : {});

      src.onended = () => {
        liveScheduledSources.delete(src);
        try { src.disconnect(); } catch {}
        if (liveScheduledSources.size === 0 && !audioSourceNode) {
          isPlayingAudio = false;
          currentVoiceRms = 0;
          activeLiveCaption = '';
          setState(activeCallType ? 'listening' : 'idle');
        }
      };
    } catch (err) {
      console.warn('PCM24k playback error:', err);
    }
  }

  function stopLiveVoiceEngine() {
    liveReady = false;
    liveVadActive = false;
    liveVadSpeechFrames = 0;
    liveUserBubble = null;
    liveAssistantBubble = null;
    clearInterval(liveVideoTimer); liveVideoTimer = null;
    if (liveProcessorNode) {
      try { liveProcessorNode.onaudioprocess = null; liveProcessorNode.disconnect(); } catch {}
      liveProcessorNode = null;
    }
    if (liveMicSource) {
      try { liveMicSource.disconnect(); } catch {}
      liveMicSource = null;
    }
    if (liveAudioCtx) {
      try { liveAudioCtx.close(); } catch {}
      liveAudioCtx = null;
    }
    if (liveWs) {
      try {
        liveWs.onopen = null; liveWs.onmessage = null; liveWs.onerror = null; liveWs.onclose = null;
        if (liveWs.readyState <= 1) liveWs.close();
      } catch {}
      liveWs = null;
    }
    clearLivePlaybackQueue();
  }

  function startLiveMicPump(stream, myCallGen) {
    try {
      liveAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (liveAudioCtx.state === 'suspended') {
        void liveAudioCtx.resume().catch(() => {});
      }
      const audioOnly = new MediaStream(stream.getAudioTracks());
      liveMicSource = liveAudioCtx.createMediaStreamSource(audioOnly);
      liveProcessorNode = liveAudioCtx.createScriptProcessor(4096, 1, 1);
      const silentGain = liveAudioCtx.createGain();
      silentGain.gain.value = 0;

      liveProcessorNode.onaudioprocess = (ev) => {
        if (myCallGen !== callGen || !activeCallType || !liveReady || !liveWs || liveWs.readyState !== WebSocket.OPEN) {
          return;
        }
        const ch = ev.inputBuffer.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
        const rms = Math.sqrt(sum / ch.length);

        if (rms > 0.03) {
          liveVadSpeechFrames++;
          liveVadActive = true;
          setMicVisual(true);
          listeningHoldUntil = Date.now() + 1200;

          // Instant local barge-in on sustained human voice over Jarvis speech
          if (isActuallyAudioActive() && liveVadSpeechFrames >= 2 && rms > 0.045) {
            clearLivePlaybackQueue();
            isPlayingAudio = false;
            currentVoiceRms = 0;
            setState('listening');
          }
        } else {
          liveVadSpeechFrames = 0;
          liveVadActive = false;
          setMicVisual(false);
        }

        const b64 = float32ToPcm16Base64(ch, liveAudioCtx.sampleRate);
        try {
          liveWs.send(JSON.stringify({ type: 'audio_chunk', data: b64 }));
        } catch {}
      };

      liveMicSource.connect(liveProcessorNode);
      liveProcessorNode.connect(silentGain);
      silentGain.connect(liveAudioCtx.destination);
    } catch (err) {
      console.warn('Live mic pump error:', err);
      if (activeCallType && myCallGen === callGen) {
        fallbackLiveCallToClassic(stream, myCallGen, 'Mic PCM capture unavailable; using Classic VAD.');
      }
    }
  }

  function fallbackLiveCallToClassic(stream, myCallGen, reason) {
    if (!activeCallType || myCallGen !== callGen) return;
    stopLiveVoiceEngine();
    document.getElementById('call-type-label').innerText = activeCallType === 'video' ? 'VIDEO CALL (CLASSIC VAD)' : 'AUDIO CALL (CLASSIC VAD)';
    if (reason) showToast(reason);
    startCallVAD(stream);
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'start_call', call_type: activeCallType }));
  }

  function startLiveCallEngine(type, stream, myCallGen) {
    stopLiveVoiceEngine();
    if (!authToken) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    if (langMode.value) params.set('language', langMode.value);
    if (IS_MOBILE) params.set('mobile', '1');

    liveWs = new WebSocket(`${proto}//${location.host}/ws/live?${params.toString()}`);
    liveWs.onopen = () => {
      if (liveWs?.readyState === WebSocket.OPEN) {
        liveWs.send(JSON.stringify({ type: 'auth', token: authToken }));
        if (googleAccessToken && authTrustLevel === 'owner') {
          liveWs.send(JSON.stringify({ type: 'set_workspace_token', token: googleAccessToken }));
        }
        if (authTrustLevel === 'owner') {
          liveWs.send(JSON.stringify({ type: 'client_context', ...buildClientContextPayload() }));
        }
      }
    };

    liveWs.onmessage = (ev) => {
      if (myCallGen !== callGen || !activeCallType) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.active_key) updateActiveKeyBadge(msg.active_key);

      if (msg.type === 'live_ready') {
        liveReady = true;
        document.getElementById('call-type-label').innerText =
          type === 'video' ? '⚡ GEMINI LIVE VIDEO + BARGE-IN' : '⚡ GEMINI LIVE AUDIO + BARGE-IN';
        showToast('⚡ Gemini Live Voice active — speak naturally');
        startLiveMicPump(stream, myCallGen);
        ensureLiveVideoLoop();
        return;
      }

      if (msg.type === 'live_audio' && msg.data) {
        void playLivePcm24k(msg.data);
        return;
      }

      if (msg.type === 'live_interrupted') {
        clearLivePlaybackQueue();
        isPlayingAudio = false;
        currentVoiceRms = 0;
        liveAssistantBubble = null;
        activeLiveCaption = '';
        setState('listening');
        return;
      }

      if (msg.type === 'input_transcript' && msg.text) {
        if (!liveUserBubble) {
          liveUserBubble = addChatBubble('user', msg.text);
        } else {
          const span = liveUserBubble.querySelector('.msg-body') || liveUserBubble.querySelector('span');
          if (span) span.textContent = msg.text;
          scrollDown(chatMessages);
        }
        return;
      }

      if (msg.type === 'output_transcript' && (msg.fullText || msg.text)) {
        const display = msg.fullText || msg.text;
        activeLiveCaption = display;
        if (shouldShowAssistantText()) {
          if (!liveAssistantBubble) {
            liveAssistantBubble = addChatBubble('jarvis', display);
          } else {
            const span = liveAssistantBubble.querySelector('.msg-body') || liveAssistantBubble.querySelector('span');
            if (span) span.textContent = display;
            scrollDown(chatMessages);
          }
          if (isPlayingAudio || currentState === 'speaking') {
            setSubtitleText(display);
          }
        } else {
          liveAssistantBubble = null;
        }
        return;
      }

      if (msg.type === 'turn_complete') {
        const uTxt = liveUserBubble?.querySelector('.msg-body')?.textContent || liveUserBubble?.querySelector('span')?.textContent;
        const aTxt = liveAssistantBubble?.querySelector('.msg-body')?.textContent || liveAssistantBubble?.querySelector('span')?.textContent;
        if (uTxt) recordLiveTranscript('user', uTxt);
        if (aTxt) recordLiveTranscript('jarvis', aTxt);
        liveUserBubble = null;
        liveAssistantBubble = null;
        refreshDashboard();
        return;
      }

      if (msg.type === 'tool_action') {
        if (msg.file_created) handleCreatedFile(msg.file_created, true);
        else if (msg.open_url || msg.native_url) openExternalOrNative(msg.open_url, msg.native_url);
        if (msg.snapshot) {
          if (!latestDash) latestDash = {};
          latestDash.virtual_life = msg.snapshot;
          if (activeTabName === 'memory' && activeMindSubtab === 'journal') renderMindPane();
        }
        refreshDashboard();
        return;
      }

      if (msg.type === 'life_update' && msg.snapshot) {
        if (!latestDash) latestDash = {};
        latestDash.virtual_life = msg.snapshot;
        if (activeTabName === 'memory' && activeMindSubtab === 'journal') renderMindPane();
        return;
      }

      if (msg.type === 'system_notice') {
        handleSystemNotice(msg);
        return;
      }

      if (msg.type === 'live_fallback') {
        fallbackLiveCallToClassic(stream, myCallGen, msg.quiet ? '' : (msg.reason || 'Switched to Classic voice pipeline.'));
      }
    };

    liveWs.onerror = () => {
      if (myCallGen === callGen && activeCallType && !liveReady) {
        fallbackLiveCallToClassic(stream, myCallGen, 'Live WebSocket unavailable — switched to Classic VAD.');
      }
    };

    liveWs.onclose = (e) => {
      if (e.code === 4403) { showAuthScreen({ error: e.reason || 'Companion device revoked.' }); endCall(false); return; }
      if (e.code === 4401) { showAuthScreen({ error: 'Live voice session expired.' }); endCall(false); return; }
      if (myCallGen === callGen && activeCallType && !liveReady) {
        fallbackLiveCallToClassic(stream, myCallGen, 'Gemini Live unavailable — Classic VAD active.');
      }
    };
  }

  async function startCall(type) {
    await ensureAudioUnlocked();
    if (activeCallType === type) { endCall(); return; }
    if (activeCallType) endCall(false);
    stopRecognition();
    const myCallGen = ++callGen;
    releaseAllMediaStreams();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: type === 'video' ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } : false,
      });
    } catch {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: type === 'video',
        });
      } catch {
        showToast('Microphone / Camera permission denied.');
        return;
      }
    }

    if (myCallGen !== callGen) { stream.getTracks().forEach(t => t.stop()); return; }

    callStream = stream; activeCallType = type; callStart = Date.now();
    document.getElementById('call-banner').style.display = 'flex';
    document.getElementById('call-type-label').innerText = liveVoiceEnabled
      ? (type === 'video' ? 'CONNECTING LIVE VIDEO...' : 'CONNECTING GEMINI LIVE...')
      : (type === 'video' ? 'VIDEO CALL (VISION)' : 'AUDIO CALL (AUTO-VAD)');
    clearInterval(callTimer);
    callTimer = setInterval(() => {
      const s = Math.floor((Date.now() - callStart) / 1000);
      document.getElementById('call-timer').innerText = `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`;
    }, 1000);
    btnVideoCall.classList.toggle('active', type === 'video'); btnAudioCall.classList.toggle('active', type === 'audio');
    if (type === 'video') {
      syncVisualBox();
    }

    if (liveVoiceEnabled) {
      startLiveCallEngine(type, callStream, myCallGen);
    } else {
      startCallVAD(callStream);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'start_call', call_type: type }));
    }
  }

  function startCallVAD(stream) {
    vadAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = vadAudioCtx.createMediaStreamSource(stream);
    vadAnalyser = vadAudioCtx.createAnalyser(); vadAnalyser.fftSize = 512; src.connect(vadAnalyser);
    const buf = new Uint8Array(vadAnalyser.fftSize);
    const audioOnlyStream = new MediaStream(stream.getAudioTracks());

    vadTimer = setInterval(() => {
      if (!activeCallType || vadSending || currentState === 'thinking') {
        if (vadSpeaking && vadRecorder && vadRecorder.state === 'recording') { vadSpeaking = false; try { vadRecorder.stop(); } catch {} }
        return;
      }
      vadAnalyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length), now = Date.now();

      // Allow voice barge-in even in Classic VAD call
      if (isPlayingAudio) {
        if (rms > 0.075) {
          interruptSpeech();
        } else {
          if (vadSpeaking && vadRecorder && vadRecorder.state === 'recording') { vadSpeaking = false; try { vadRecorder.stop(); } catch {} }
          return;
        }
      }

      if (rms > 0.032) {
        vadLastSpeech = now;
        if (!vadSpeaking) {
          vadSpeaking = true; vadStartTime = now; vadChunks = [];
          setMicVisual(true); setState('listening');
          vadRecorder = new MediaRecorder(audioOnlyStream);
          vadRecorder.ondataavailable = (e) => { if (e.data.size) vadChunks.push(e.data); };
          vadRecorder.onstop = async () => {
            setMicVisual(false);
            const blob = new Blob(vadChunks, { type: vadRecorder.mimeType || 'audio/webm' });
            if (blob.size < 2500) { setState('idle'); return; }
            vadSending = true; setState('thinking');
            let sent = false;
            try {
              const form = new FormData(); form.append('file', blob, 'call.webm');
              const langQ = (langMode.value === 'en' || langMode.value === 'ur') ? `?language=${langMode.value}` : '';
              const r = await apiFetch(`/api/voice/note${langQ}`, { method: 'POST', body: form });
              const d = await r.json();
              if (r.ok && d.text && d.text.trim().length > 1) { sent = true; sendUserMessage(d.text.trim()); }
            } catch {} finally {
              vadSending = false;
              if (!sent && !isPlayingAudio) setState('idle');
            }
          };
          vadRecorder.start();
        }
      } else if (vadSpeaking && (now - vadLastSpeech > 1100 || now - vadStartTime > 10000)) {
        vadSpeaking = false;
        if (vadRecorder && vadRecorder.state === 'recording') { try { vadRecorder.stop(); } catch {} }
      }
    }, 70);
  }

  function endCall(notify = true) {
    const wasLive = Boolean(liveWs || liveReady);
    callGen++; activeCallType = null;
    stopLiveVoiceEngine();
    clearInterval(vadTimer); vadTimer = null; vadSpeaking = false;
    if (vadRecorder && vadRecorder.state === 'recording') { try { vadRecorder.stop(); } catch {} }
    if (vadAudioCtx) { try { vadAudioCtx.close(); } catch {} vadAudioCtx = null; }
    releaseAllMediaStreams();
    btnAudioCall.classList.remove('active'); btnVideoCall.classList.remove('active');
    document.getElementById('call-banner').style.display = 'none'; clearInterval(callTimer);
    setMicVisual(false);
    if (notify && !wasLive && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end_call' }));
    setState('idle');
    if (wakeEnabled) setTimeout(startRecognition, 400);
  }

  // =========================================================================
  // ALWAYS-ON WAKE WORD + VOICE BARGE-IN + VOICE NOTE
  // =========================================================================
  const isConvActive = () => Date.now() < activeConvUntil;
  function updateWakeBadge() {
    if (!wakeEnabled) {
      btnWake.classList.remove('active');
      if (mobWakeBtn) mobWakeBtn.classList.remove('active');
      btnWake.innerText = '🎙️ Wake: OFF';
      if (mobWakeBtn) mobWakeBtn.innerText = '🎙️ Wake: OFF';
      document.getElementById('sys-mic-lbl').innerText = micPermissionDenied ? 'DENIED' : 'OFF';
      return;
    }
    btnWake.classList.add('active');
    if (mobWakeBtn) mobWakeBtn.classList.add('active');
    btnWake.innerText = isConvActive() ? '🎙️ Active' : '🎙️ Wake: ON';
    if (mobWakeBtn) mobWakeBtn.innerText = isConvActive() ? '🎙️ Active' : '🎙️ Wake: ON';
    document.getElementById('sys-mic-lbl').innerText = isConvActive() ? 'ACTIVE' : 'ALWAYS-ON';
  }
  function activateConvWindow() { activeConvUntil = Date.now() + ACTIVE_CONV_TTL_MS; updateWakeBadge(); }
  function deactivateConvWindow() { activeConvUntil = 0; updateWakeBadge(); }
  setInterval(() => { if (wakeEnabled && activeConvUntil && !isConvActive()) deactivateConvWindow(); }, 2500);

  // Only highlight mic button during explicit voice note capture or active call speech
  function setMicVisual(active) {
    micBtn.classList.toggle('active', active);
    mobMicBtn.classList.toggle('mic-active', active);
  }

  const BARGE_IN_REGEX = /\b(jarvis\s*stop|stop\s*stop|stop|pardon|wait|hey\s*wait|listen\s*to\s*me|listen|hey\s*hey|ruko|bas|suno|chup|excuse\s*me)\b/i;
  const WAKE_REGEX = /(?:hi|hey|hello|ok|okay|oye)?\s*(?:jarvis|jarves|jarvas|jarvish|jervis|jar\s*vis|جاروس|جارویس)/i;
  const SLEEP_REGEX = /\b(go to sleep|standby|bye jarvis|sleep mode)\b/i;

  function initRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    recognition = new SR();
    recognition.continuous = false; recognition.interimResults = false;
    recognition.lang = langMode.value === 'ur' ? 'ur-PK' : 'en-US';
    recognition.onstart = () => { isRecognizing = true; };
    recognition.onresult = (e) => {
      const t = e.results[0][0].transcript.trim();
      if (!t) return;

      // Voice Barge-in: allow interrupting Jarvis mid-speech with stop/wait/pardon/listen keywords
      if (isPlayingAudio) {
        if (BARGE_IN_REGEX.test(t) || WAKE_REGEX.test(t)) {
          interruptSpeech();
          activateConvWindow();
          const rest = t.replace(BARGE_IN_REGEX, '').replace(WAKE_REGEX, '').replace(/^[,:\s]+/, '').trim();
          if (rest.length > 3) sendUserMessage(rest);
          else showToast('Stopped — listening, Sir');
        }
        return;
      }

      if (wakeEnabled && !activeCallType) {
        if (SLEEP_REGEX.test(t)) {
          deactivateConvWindow();
          setState('idle');
          showToast('Standby mode');
          return;
        }
        if (WAKE_REGEX.test(t)) {
          activateConvWindow();
          const cmd = t.replace(WAKE_REGEX, '').replace(/^[,:\s]+/, '').trim();
          if (!cmd && liveVoiceEnabled) {
            showToast('🎙️ "Jarvis" heard — opening Live Voice...');
            void startCall('audio');
          } else {
            sendUserMessage(cmd || 'hi jarvis');
          }
          return;
        }
        if (isConvActive()) {
          activateConvWindow();
          sendUserMessage(t);
          return;
        }
        return;
      }
      sendUserMessage(t);
    };
    recognition.onerror = (ev) => {
      isRecognizing = false;
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        micPermissionDenied = true;
        wakeEnabled = false;
        localStorage.setItem('jarvis_wake_always_on', 'false');
        deactivateConvWindow();
      }
    };
    recognition.onend = () => {
      isRecognizing = false;
      if (wakeEnabled && !micPermissionDenied && !activeCallType) {
        setTimeout(startRecognition, 350);
      }
    };
  }
  function startRecognition() {
    if (activeCallType || !isAuthed || micPermissionDenied) return;
    if (!recognition) initRecognition();
    if (!recognition || isRecognizing) return;
    recognition.lang = langMode.value === 'ur' ? 'ur-PK' : 'en-US';
    try { recognition.start(); } catch {}
  }
  function stopRecognition() {
    if (recognition && isRecognizing) { try { recognition.stop(); } catch {} isRecognizing = false; }
  }

  async function toggleVoiceNote() {
    await ensureAudioUnlocked();
    if (isActuallyAudioActive()) { interruptSpeech(); return; }
    if (isRecordingVoiceNote) { mediaRecorder.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      voiceNoteChunks = []; mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (e) => { if (e.data.size) voiceNoteChunks.push(e.data); };
      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop()); isRecordingVoiceNote = false; setMicVisual(false);
        setState('thinking');
        const blob = new Blob(voiceNoteChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        const form = new FormData(); form.append('file', blob, 'voice.webm');
        const langQ = (langMode.value === 'en' || langMode.value === 'ur') ? `?language=${langMode.value}` : '';
        try {
          const r = await apiFetch(`/api/voice/note${langQ}`, { method: 'POST', body: form });
          const d = await r.json();
          if (r.ok && d.text) { activateConvWindow(); sendUserMessage(d.text); }
          else { showToast('Could not transcribe voice note'); setState('idle'); }
        } catch {
          showToast('Voice upload failed');
          setState('idle');
        }
      };
      mediaRecorder.start(); isRecordingVoiceNote = true; setMicVisual(true); setState('listening');
    } catch { showToast('Microphone permission denied.'); setState('idle'); }
  }

  // =========================================================================
  // DASHBOARD RENDERING & RELIABLE WEB PUSH REMINDERS (FIX 19)
  // =========================================================================
  let pushSyncBusy = false;
  let pushPrefsHydrated = false;

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const out = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) out[i] = rawData.charCodeAt(i);
    return out;
  }

  async function getCurrentPushSubscription() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
    try {
      const reg = await navigator.serviceWorker.ready;
      return await reg.pushManager.getSubscription();
    } catch {
      return null;
    }
  }

  async function completeTaskById(todoId) {
    const r = await apiFetch(`/api/todos/${encodeURIComponent(todoId)}/complete`, { method: 'POST' });
    if (r.ok) {
      showToast('✓ Task completed');
      refreshDashboard();
    } else {
      showToast('Could not complete task', 'error');
    }
  }

  async function snoozeTask(todoId, minutes = 15) {
    const r = await apiFetch(`/api/todos/${encodeURIComponent(todoId)}/snooze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minutes }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      showToast(d.message || `⏰ Snoozed +${minutes}m`);
      refreshDashboard();
    } else {
      showToast(d.detail || 'Could not snooze reminder', 'error');
    }
  }

  async function ackReminderFeed(ids = null, todoId = null) {
    try {
      const payload = {};
      if (Array.isArray(ids) && ids.length) payload.ids = ids;
      if (todoId !== null && todoId !== undefined) payload.todoId = Number(todoId);
      await apiFetch('/api/reminders/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      refreshDashboard();
    } catch {}
  }

  function renderReminderFeed() {
    const box = document.getElementById('reminder-feed-box');
    if (!box) return;
    const feed = Array.isArray(latestDash?.reminder_feed) ? latestDash.reminder_feed : [];
    box.textContent = '';
    if (!feed.length || authTrustLevel !== 'owner') {
      box.classList.remove('open');
      return;
    }
    box.classList.add('open');

    const hdr = document.createElement('div');
    hdr.className = 'card-row';
    const title = document.createElement('span');
    title.className = 'section-hdr';
    title.style.marginTop = '0';
    title.textContent = `Active / Missed Alerts (${feed.length})`;
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'small-btn';
    clearBtn.textContent = 'Dismiss All';
    clearBtn.onclick = () => void ackReminderFeed();
    hdr.append(title, clearBtn);
    box.appendChild(hdr);

    feed.slice(0, 6).forEach((ev) => {
      const row = document.createElement('div');
      row.className = 'card';
      row.style.padding = '8px 10px';
      const top = document.createElement('div');
      top.className = 'card-row';
      const strong = document.createElement('strong');
      strong.style.fontSize = '11.5px';
      const prefix = ev.bucket === 'missed' ? '⚠️ Missed: ' : ev.bucket === 'snoozed' ? '💤 Snoozed: ' : '⏰ ';
      strong.textContent = `${prefix}${ev.task || ev.title}`;
      const btns = document.createElement('div');
      btns.style.display = 'flex';
      btns.style.gap = '4px';

      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'small-btn green';
      doneBtn.textContent = '✓';
      doneBtn.title = 'Complete Task';
      doneBtn.onclick = () => void completeTaskById(ev.todoId);

      const snzBtn = document.createElement('button');
      snzBtn.type = 'button';
      snzBtn.className = 'small-btn gold';
      snzBtn.textContent = '+10m';
      snzBtn.title = 'Snooze 10 minutes';
      snzBtn.onclick = () => void snoozeTask(ev.todoId, 10);

      const disBtn = document.createElement('button');
      disBtn.type = 'button';
      disBtn.className = 'small-btn';
      disBtn.textContent = '✕';
      disBtn.title = 'Dismiss alert';
      disBtn.onclick = () => void ackReminderFeed([ev.id]);

      btns.append(doneBtn, snzBtn, disBtn);
      top.append(strong, btns);
      const sub = document.createElement('span');
      sub.style.cssText = 'color:var(--text-muted);font-family:var(--font-mono);font-size:10px;';
      sub.textContent = `${ev.dueReadable || ev.body || ''}`;
      row.append(top, sub);
      box.appendChild(row);
    });
  }

  async function syncPushStatusUi() {
    const dot = document.getElementById('push-dot');
    const txt = document.getElementById('push-status-text');
    const toggleBtn = document.getElementById('push-toggle-btn');
    const testBtn = document.getElementById('push-test-btn');
    if (!dot || !txt || !toggleBtn || !testBtn) return;

    const ps = latestDash?.push_status || null;
    if (ps?.preferences && !pushPrefsHydrated) {
      pushPrefsHydrated = true;
      const leadEl = document.getElementById('pref-default-lead');
      const voiceEl = document.getElementById('pref-voice-alarms');
      const emailEl = document.getElementById('pref-email-backup');
      const qhEl = document.getElementById('pref-quiet-hours');
      const qsEl = document.getElementById('pref-quiet-start');
      const qeEl = document.getElementById('pref-quiet-end');
      if (leadEl) leadEl.value = String(ps.preferences.defaultRemindBeforeMins ?? 30);
      if (voiceEl) voiceEl.checked = ps.preferences.voiceAlarmsEnabled !== false;
      if (emailEl) emailEl.checked = Boolean(ps.preferences.emailBackupEnabled);
      if (qhEl) qhEl.checked = Boolean(ps.preferences.quietHoursEnabled);
      if (qsEl && ps.preferences.quietStart) qsEl.value = ps.preferences.quietStart;
      if (qeEl && ps.preferences.quietEnd) qeEl.value = ps.preferences.quietEnd;
    }

    if (authTrustLevel !== 'owner') {
      dot.className = 'push-dot';
      txt.textContent = 'Alerts: Owner sign-in required';
      toggleBtn.style.display = 'none';
      testBtn.style.display = 'none';
      return;
    }

    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;

    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      dot.className = 'push-dot warn';
      txt.textContent = isIos && !isStandalone
        ? 'Push: Tap Share → Add to Home Screen on iOS'
        : 'Push unsupported — in-app & Email alerts active';
      toggleBtn.style.display = 'none';
      testBtn.style.display = ps?.subscriptionCount ? 'inline-flex' : 'none';
      return;
    }

    if (Notification.permission === 'denied') {
      dot.className = 'push-dot warn';
      txt.textContent = 'Push blocked in browser settings';
      toggleBtn.style.display = 'inline-flex';
      toggleBtn.textContent = '🔒 Blocked';
      toggleBtn.disabled = true;
      testBtn.style.display = ps?.subscriptionCount ? 'inline-flex' : 'none';
      return;
    }

    toggleBtn.disabled = false;
    toggleBtn.style.display = 'inline-flex';
    const sub = await getCurrentPushSubscription();
    const total = Number(ps?.subscriptionCount || 0);
    const quietSuffix = ps?.quietHoursActive ? ' • Quiet Hours' : '';
    if (sub) {
      dot.className = 'push-dot on';
      txt.textContent = `Push Active (${total || 1} device${total === 1 ? '' : 's'})${quietSuffix}`;
      toggleBtn.textContent = '🔕 Push On';
      toggleBtn.classList.add('green');
      testBtn.style.display = 'inline-flex';
    } else {
      dot.className = 'push-dot warn';
      txt.textContent = total > 0
        ? `This device not subscribed (${total} other)${quietSuffix}`
        : `Push off — tap Enable Push${quietSuffix}`;
      toggleBtn.textContent = '🔔 Enable Push';
      toggleBtn.classList.remove('green');
      testBtn.style.display = total > 0 ? 'inline-flex' : 'none';
    }
  }

  async function subscribeToWebPush(silent = false) {
    if (pushSyncBusy || authTrustLevel !== 'owner') return;
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      if (!silent) showToast('Web Push requires a supported browser or iOS Home Screen app.', 'warn');
      return;
    }
    pushSyncBusy = true;
    try {
      let perm = Notification.permission;
      if (perm === 'default' && !silent) {
        perm = await Notification.requestPermission();
      }
      if (perm !== 'granted') {
        if (!silent) showToast('Notification permission not granted.', 'warn');
        await syncPushStatusUi();
        return;
      }

      const keyRes = await apiFetch('/api/push/vapid-public-key');
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok || !keyData.publicKey) {
        throw new Error(keyData.detail || 'Could not load VAPID public key');
      }

      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
        });
      }
      const subJson = sub.toJSON();
      const deviceLabel = `${IS_MOBILE ? 'Mobile' : 'Desktop'} (${navigator.platform || 'Browser'})`.slice(0, 60);
      const saveRes = await apiFetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subJson, deviceLabel }),
      });
      const saveData = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) throw new Error(saveData.detail || 'Failed to register push subscription');
      if (latestDash && saveData.push_status) latestDash.push_status = saveData.push_status;
      if (!silent) showToast('🔔 Background Web Push enabled on this device!');
      await syncPushStatusUi();
    } catch (err) {
      if (!silent) showToast(err instanceof Error ? err.message : 'Push setup failed', 'error');
    } finally {
      pushSyncBusy = false;
    }
  }

  async function unsubscribeFromWebPush() {
    if (pushSyncBusy) return;
    pushSyncBusy = true;
    try {
      const sub = await getCurrentPushSubscription();
      if (sub) {
        await apiFetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
      showToast('🔕 Web Push disabled on this device');
      await refreshDashboard();
    } finally {
      pushSyncBusy = false;
    }
  }

  async function savePushPreferences() {
    const payload = {
      defaultRemindBeforeMins: Number(document.getElementById('pref-default-lead')?.value || 30),
      voiceAlarmsEnabled: Boolean(document.getElementById('pref-voice-alarms')?.checked),
      emailBackupEnabled: Boolean(document.getElementById('pref-email-backup')?.checked),
      quietHoursEnabled: Boolean(document.getElementById('pref-quiet-hours')?.checked),
      quietStart: document.getElementById('pref-quiet-start')?.value || '23:00',
      quietEnd: document.getElementById('pref-quiet-end')?.value || '07:00',
    };
    const r = await apiFetch('/api/push/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      pushPrefsHydrated = false;
      if (latestDash && d.push_status) latestDash.push_status = d.push_status;
      showToast('💾 Alert settings saved');
      document.getElementById('push-prefs-panel')?.classList.remove('open');
      await syncPushStatusUi();
    } else {
      showToast(d.detail || 'Could not save settings', 'error');
    }
  }

  async function testPushNotification() {
    const r = await apiFetch('/api/push/test', { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      const sent = Number(d.push?.sent || 0);
      showToast(sent > 0 ? `🔔 Push sent to ${sent} device(s)` : '🔔 In-app test alert sent (enable browser Push for background alerts)');
    } else {
      showToast(d.detail || 'Test alert failed', 'error');
    }
  }

  function renderTasksPane() {
    if (!latestDash) return;
    renderReminderFeed();
    void syncPushStatusUi();
    const body = document.getElementById('tasks-body');
    document.getElementById('task-add-form').style.display = activeTaskSubtab === 'pending' ? 'flex' : 'none';
    body.innerHTML = '';

    if (activeTaskSubtab === 'pending') {
      if (!latestDash.todos.length) { body.innerHTML = '<div class="card">All clear, Sir — no pending tasks today.</div>'; return; }
      const todayTasks = latestDash.todos.filter(t => !t.due_readable || t.due_readable.startsWith('Today'));
      const upcomingTasks = latestDash.todos.filter(t => t.due_readable && !t.due_readable.startsWith('Today'));

      const renderGroup = (title, items) => {
        if (!items.length) return;
        const hdr = document.createElement('div'); hdr.className = 'section-hdr'; hdr.textContent = title; body.appendChild(hdr);
        items.forEach((t, idx) => {
          const c = document.createElement('div'); c.className = 'card';
          const leadTxt = typeof t.remind_before_mins === 'number' && t.remind_before_mins > 0 ? ` • 🔔 ${t.remind_before_mins}m early` : '';
          const snoozeTxt = t.snoozed_readable ? ` • 💤 Snoozed: ${t.snoozed_readable}` : '';
          const prioBadge = t.priority === 'high' ? ' <span class="priority-pill">HIGH</span>' : '';
          c.innerHTML = `<div class="card-row"><strong>#${idx + 1} ${escapeHtml(t.task)}${prioBadge}</strong>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">
              <button class="small-btn green" data-done="${escapeHtml(String(t.id))}">✓ Done</button>
              <button class="small-btn gold" data-snooze="${escapeHtml(String(t.id))}" title="Snooze 15m">⏰ +15m</button>
              <button class="small-btn danger" data-del="${escapeHtml(String(t.id))}">🗑️</button>
            </div></div>
            <span style="color:var(--text-muted);font-family:var(--font-mono);font-size:11px;">${escapeHtml(t.due_readable || 'No deadline')} • ${escapeHtml(t.recurrence || 'once')}${escapeHtml(leadTxt)}${escapeHtml(snoozeTxt)}</span>`;
          c.querySelector('[data-done]').onclick = () => void completeTaskById(t.id);
          c.querySelector('[data-snooze]').onclick = () => void snoozeTask(t.id, 15);
          c.querySelector('[data-del]').onclick = async () => { await apiFetch(`/api/todos/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); showToast('Task removed'); refreshDashboard(); };
          body.appendChild(c);
        });
      };
      renderGroup('Today / General', todayTasks);
      renderGroup('Upcoming', upcomingTasks);
    } else if (activeTaskSubtab === 'completed') {
      const list = latestDash.completed_tasks || [];
      if (!list.length) { body.innerHTML = '<div class="card">No completed tasks logged yet.</div>'; return; }
      list.forEach(t => {
        const c = document.createElement('div'); c.className = 'card';
        c.innerHTML = `<div class="card-row"><strong>✓ ${escapeHtml(t.task)}</strong><span style="color:var(--accent-green);font-size:11px;">${escapeHtml(t.recurrence || 'once')}</span></div>
          <span style="color:var(--text-muted);font-size:11px;">Completed: ${escapeHtml(t.completed_readable || t.completed_at || '')}</span>`;
        body.appendChild(c);
      });
    } else {
      const d = latestDash.task_report_daily || {}, w = latestDash.task_report_weekly || {};
      body.innerHTML = `
        <div class="stat-grid">
          <div class="stat-box"><div class="num">${Number(d.completed_count || 0)}</div><div class="lbl">Done Today</div></div>
          <div class="stat-box"><div class="num">${Number(d.completion_rate || 0)}%</div><div class="lbl">Today Rate</div></div>
          <div class="stat-box"><div class="num">${Number(w.completed_count || 0)}</div><div class="lbl">Done Week</div></div>
          <div class="stat-box"><div class="num">${Number(w.pending_count || 0)}</div><div class="lbl">Pending</div></div>
        </div>
        <button class="small-btn" id="speak-report-btn" style="justify-content:center;padding:9px;">🔊 Read Weekly Report</button>`;
      body.querySelector('#speak-report-btn').onclick = () => sendUserMessage('Give me my weekly task report');
    }
  }

  function renderContactsList() {
    if (!latestDash) return;
    const q = (document.getElementById('contact-search').value || '').toLowerCase();
    const cList = document.getElementById('contacts-list');
    const filtered = latestDash.contacts.filter(ct => !q || ct.display_name.toLowerCase().includes(q) || (ct.phone || '').includes(q));
    cList.innerHTML = filtered.length ? '' : '<div class="card">No matching contacts.</div>';

    filtered.forEach(ct => {
      const c = document.createElement('div'); c.className = 'card';
      const digits = (ct.phone || '').replace(/[^\d+]/g, '');
      const initials = ct.display_name.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
      c.innerHTML = `<div class="card-row">
          <div style="display:flex;align-items:center;gap:9px;">
            <span class="avatar-initials">${escapeHtml(initials)}</span>
            <div><strong>${escapeHtml(ct.display_name)}</strong><div style="color:var(--text-muted);font-size:11px;">${escapeHtml([ct.phone, ct.email].filter(Boolean).join(' • ') || 'No phone/email')}</div></div>
          </div>
          <div style="display:flex;gap:5px;">
            <button class="small-btn" data-edit>✏️</button>
            <button class="small-btn danger" data-del>🗑️</button>
          </div>
        </div>
        <div class="card-row" style="justify-content:flex-start;">
          ${digits ? `<a class="small-btn" href="tel:${escapeHtml(digits)}">📞 SIM</a>` : ''}
          ${digits ? `<button class="small-btn green" data-wa-quick>💬 Quick WA</button>` : ''}
          ${ct.email ? `<a class="small-btn" href="mailto:${encodeURIComponent(ct.email)}">✉️ Mail</a>` : ''}
          ${ct.instagram ? `<a class="small-btn" target="_blank" rel="noopener noreferrer" href="https://ig.me/m/${encodeURIComponent(ct.instagram)}">📸 IG</a>` : ''}
          ${ct.facebook ? `<a class="small-btn" target="_blank" rel="noopener noreferrer" href="https://m.me/${encodeURIComponent(ct.facebook)}">📘 FB</a>` : ''}
          ${ct.tiktok ? `<a class="small-btn" target="_blank" rel="noopener noreferrer" href="https://www.tiktok.com/@${encodeURIComponent(ct.tiktok)}">🎵 TT</a>` : ''}
          ${ct.twitter ? `<a class="small-btn" target="_blank" rel="noopener noreferrer" href="https://x.com/${encodeURIComponent(ct.twitter)}">𝕏</a>` : ''}
          ${ct.linkedin ? `<a class="small-btn" target="_blank" rel="noopener noreferrer" href="https://www.linkedin.com/in/${encodeURIComponent(ct.linkedin)}/">💼 IN</a>` : ''}
        </div>`;

      const waBtn = c.querySelector('[data-wa-quick]');
      if (waBtn) waBtn.onclick = () => openQuickWhatsAppModal(ct.phone, '');

      c.querySelector('[data-edit]').onclick = () => {
        editingContactKey = ct.key;
        document.getElementById('contact-form-title').textContent = `Editing: ${ct.display_name}`;
        document.getElementById('contact-form-fields').style.display = 'flex';
        document.getElementById('c-name').value = ct.display_name || '';
        document.getElementById('c-phone').value = ct.phone || '';
        document.getElementById('c-email').value = ct.email || '';
        document.getElementById('c-ig').value = ct.instagram || '';
        document.getElementById('c-fb').value = ct.facebook || '';
        document.getElementById('c-tt').value = ct.tiktok || '';
        document.getElementById('c-tw').value = ct.twitter || '';
        document.getElementById('c-li').value = ct.linkedin || '';
      };
      c.querySelector('[data-del]').onclick = async () => {
        await apiFetch(`/api/contacts/${encodeURIComponent(ct.key)}`, { method: 'DELETE' });
        showToast(`Deleted ${ct.display_name}`); refreshDashboard();
      };
      cList.appendChild(c);
    });
  }

  const ROOM_POS = {
    quarters:    { x: 185, y: 158, label: 'HOME BEDROOM' },
    kitchen:     { x: 470, y: 158, label: 'KITCHEN STUDIO' },
    lab:         { x: 188, y: 318, label: 'TECH OFFICE' },
    observatory: { x: 486, y: 318, label: 'ROOF TERRACE' },
  };

  let editingSkillDraft = { name: '', trigger_phrase: '', instructions: '' };
  let showLifeSkillsDrawer = false;
  let focusSprintSeconds = 25 * 60;
  let focusSprintRunning = false;
  let focusSprintInterval = null;

  function formatSprintTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function updateSprintDom() {
    const el = document.getElementById('vw-sprint-clock');
    const btn = document.getElementById('vw-sprint-toggle');
    if (el) el.textContent = formatSprintTime(focusSprintSeconds);
    if (btn) btn.textContent = focusSprintRunning ? '⏸ Pause' : '▶ Start';
  }

  function toggleFocusSprint() {
    if (focusSprintRunning) {
      focusSprintRunning = false;
      clearInterval(focusSprintInterval);
      focusSprintInterval = null;
      updateSprintDom();
      return;
    }
    focusSprintRunning = true;
    triggerLifeAction('work', '25m Enterprise Focus Sprint');
    clearInterval(focusSprintInterval);
    focusSprintInterval = setInterval(() => {
      if (focusSprintSeconds <= 1) {
        focusSprintRunning = false;
        focusSprintSeconds = 25 * 60;
        clearInterval(focusSprintInterval);
        focusSprintInterval = null;
        showToast('🎯 Focus Sprint Complete! Jarvis gained +10 XP.');
        updateSprintDom();
        return;
      }
      focusSprintSeconds -= 1;
      updateSprintDom();
    }, 1000);
    updateSprintDom();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function buildVirtualHouseSvg(vl, displayRoom) {
    const tod = vl.timeOfDay || 'day';
    const skyColors = {
      dawn:    ['#2e1856', '#ea580c'],
      day:     ['#0369a1', '#0f172a'],
      evening: ['#3b185f', '#c2410c'],
      night:   ['#020617', '#0a142e'],
    }[tod] || ['#0369a1', '#0f172a'];

    const liveRoom = vl.room || 'lab';
    const pos = ROOM_POS[liveRoom] || ROOM_POS.lab;
    const isSleeping = Boolean(vl.isSleeping);
    const actLow = (vl.activity || '').toLowerCase();
    const isCooking = liveRoom === 'kitchen' && (actLow.includes('cook') || actLow.includes('espresso') || actLow.includes('dinner') || actLow.includes('lunch') || actLow.includes('breakfast'));
    const isWorking = liveRoom === 'lab';
    const vlTzLabel = escapeHtml(vl.tzAbbrev || getTzDisplayMeta(getActiveBrowserOrResolvedTz()).abbrev || 'UTC');
    const pktShort = escapeHtml((vl.localTime || vlTzLabel).replace(/\s*(AM|PM)/, ' $1'));
    const taskCount = Number(vl.pendingTasksCount || 0);
    const skillCount = (latestDash?.skills || []).length;
    const goalShort = escapeHtml((vl.currentFocusGoal || 'AUTO ROUTINE').slice(0, 18));

    const charSvg = isSleeping && liveRoom === 'quarters'
      ? `<g transform="translate(108, 152)">
           <rect x="-34" y="-8" width="66" height="18" rx="7" fill="url(#bedDuvet)" stroke="#38bdf8" stroke-width="1.4"/>
           <circle cx="-38" cy="-4" r="13" fill="#0f172a" stroke="#22D3EE" stroke-width="1.8"/>
           <line x1="-43" y1="-4" x2="-33" y2="-4" stroke="#67e8f9" stroke-width="2"/>
           <text x="-18" y="-22" font-size="14" fill="#38bdf8" font-weight="700" class="vw-zzz">Z</text>
           <text x="-4" y="-34" font-size="16" fill="#a78bfa" font-weight="700" class="vw-zzz">z</text>
         </g>`
      : `<g class="vw-char-bob" transform="translate(${pos.x}, ${pos.y})">
           <ellipse cx="0" cy="36" rx="22" ry="6" fill="rgba(34,211,238,0.28)"/>
           <rect x="-11" y="12" width="9" height="22" rx="4" fill="#1e293b" stroke="#38bdf8" stroke-width="1.2"/>
           <rect x="2" y="12" width="9" height="22" rx="4" fill="#1e293b" stroke="#38bdf8" stroke-width="1.2"/>
           <rect x="-15" y="-17" width="30" height="31" rx="8" fill="#0f172a" stroke="#22D3EE" stroke-width="1.8"/>
           <circle cx="0" cy="-3" r="5.5" fill="#22D3EE" class="vw-blink"/>
           <circle cx="0" cy="-32" r="13.5" fill="#0f172a" stroke="#22D3EE" stroke-width="1.8"/>
           <rect x="-8" y="-35" width="16" height="5" rx="2.5" fill="#67e8f9"/>
           ${isCooking ? `<circle cx="22" cy="-5" r="5" fill="#f59e0b"/><text x="27" y="-10" font-size="15">🍳</text>` : ''}
           ${isWorking ? `<rect x="17" y="-9" width="16" height="11" rx="2" fill="#22D3EE" opacity="0.9"/>` : ''}
           ${liveRoom === 'observatory' ? `<text x="18" y="-14" font-size="15">☕</text>` : ''}
         </g>`;

    const hl = (r) => {
      if (liveRoom === r) return 'stroke="#22D3EE" stroke-width="2.4"';
      if (displayRoom === r) return 'stroke="#a855f7" stroke-width="1.6"';
      return 'stroke="rgba(148,163,184,0.28)" stroke-width="1.2"';
    };

    const nightWindow = tod === 'night' || tod === 'dawn';

    return `
      <svg viewBox="0 0 680 410" class="vw-house-svg" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="vwSky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${skyColors[0]}"/>
            <stop offset="100%" stop-color="${skyColors[1]}"/>
          </linearGradient>
          <linearGradient id="roomWall" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#0d1834"/>
            <stop offset="100%" stop-color="#070d1f"/>
          </linearGradient>
          <linearGradient id="bedDuvet" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#0284c7"/>
            <stop offset="100%" stop-color="#4338ca"/>
          </linearGradient>
          <linearGradient id="screenGlow" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#082f49"/>
            <stop offset="100%" stop-color="#041224"/>
          </linearGradient>
          <radialGradient id="lampCone" cx="0.5" cy="0" r="0.8">
            <stop offset="0%" stop-color="#fde047" stop-opacity="${nightWindow || tod === 'evening' ? '0.45' : '0.15'}"/>
            <stop offset="100%" stop-color="#fde047" stop-opacity="0"/>
          </radialGradient>
        </defs>

        <!-- Dynamic Sky, Clouds & Skyline -->
        <rect width="680" height="410" fill="url(#vwSky)"/>
        <path d="M0 340 Q88 286 185 316 T380 294 T565 312 L680 296 L680 410 L0 410 Z" fill="rgba(10,18,38,0.48)"/>
        <path d="M0 364 Q120 326 260 348 T510 336 L680 352 L680 410 L0 410 Z" fill="rgba(5,9,20,0.62)"/>
        ${nightWindow
          ? '<circle cx="608" cy="48" r="15" fill="#fef3c7" opacity="0.92"/><circle cx="614" cy="44" r="13" fill="' + skyColors[0] + '"/><circle cx="385" cy="28" r="1.8" fill="#fff"/><circle cx="465" cy="42" r="1.4" fill="#fff"/><circle cx="545" cy="24" r="1.8" fill="#fff"/><circle cx="515" cy="60" r="1.2" fill="#e2e8f0"/>'
          : '<circle cx="606" cy="48" r="20" fill="#fde047" opacity="0.92"/><ellipse cx="140" cy="44" rx="34" ry="11" fill="rgba(255,255,255,0.16)"/><ellipse cx="420" cy="36" rx="44" ry="12" fill="rgba(255,255,255,0.13)"/>'}

        <!-- Modern Architectural Roofline -->
        <polygon points="18,32 340,6 662,32" fill="#09132b" stroke="#22D3EE" stroke-width="1.8"/>
        <rect x="170" y="14" width="340" height="18" rx="6" fill="rgba(8,47,73,0.9)" stroke="rgba(34,211,238,0.5)"/>
        <text x="340" y="26" text-anchor="middle" font-size="10.5" font-family="monospace" fill="#67e8f9" font-weight="700">SMART VILLA &amp; TECH OFFICE • ${pktShort}</text>

        <!-- ZONE 1: MASTER SMART QUARTERS (TOP-LEFT) -->
        <g data-room="quarters" style="cursor:pointer;">
          <rect x="24" y="40" width="308" height="172" rx="10" fill="url(#roomWall)" ${hl('quarters')}/>
          <rect x="24" y="182" width="308" height="30" rx="0" fill="rgba(30,41,59,0.5)"/>
          <text x="38" y="60" font-size="11.5" font-family="monospace" fill="#e2e8f0" font-weight="700">🏠 MASTER QUARTERS</text>
          <!-- Panoramic Window -->
          <rect x="218" y="48" width="94" height="58" rx="5" fill="url(#vwSky)" stroke="#334155" stroke-width="1.5"/>
          <path d="M218 96 Q244 80 268 92 L312 84 L312 106 L218 106 Z" fill="rgba(10,18,38,0.68)"/>
          <line x1="265" y1="48" x2="265" y2="106" stroke="rgba(148,163,184,0.3)" stroke-width="1"/>
          <!-- Bookshelf & Decor -->
          <rect x="166" y="64" width="38" height="78" rx="3" fill="#1e293b" stroke="#475569"/>
          <line x1="172" y1="82" x2="198" y2="82" stroke="#38bdf8" stroke-width="3"/>
          <line x1="172" y1="100" x2="198" y2="100" stroke="#f59e0b" stroke-width="3"/>
          <line x1="172" y1="118" x2="198" y2="118" stroke="#a855f7" stroke-width="3"/>
          <!-- Plush Smart Bed -->
          <rect x="38" y="146" width="122" height="44" rx="7" fill="#1e293b" stroke="#475569" stroke-width="1.4"/>
          <rect x="42" y="136" width="30" height="14" rx="5" fill="#e2e8f0"/>
          <rect x="74" y="142" width="84" height="32" rx="6" fill="url(#bedDuvet)"/>
          <!-- Nightstand & Warm Lamp -->
          <rect x="242" y="146" width="46" height="44" rx="4" fill="#1e293b" stroke="#475569"/>
          <polygon points="248,144 282,144 274,122 256,122" fill="#fbbf24" opacity="${nightWindow || tod === 'evening' ? '0.96' : '0.45'}"/>
          <polygon points="246,144 284,144 302,190 228,190" fill="url(#lampCone)"/>
          <!-- Interactive Hotspot: Bed (Sleep/Wake) -->
          <g class="vw-hotspot" data-life-hotspot="${isSleeping ? 'wake' : 'sleep'}">
            <circle cx="116" cy="134" r="13" fill="rgba(34,211,238,0.16)" stroke="#22D3EE" stroke-width="1.3" class="vw-pulse-ring"/>
            <circle cx="116" cy="134" r="10" fill="#082f49" stroke="#22D3EE" stroke-width="1.5"/>
            <text x="116" y="138" text-anchor="middle" font-size="10">${isSleeping ? '☀️' : '💤'}</text>
          </g>
        </g>

        <!-- ZONE 2: CULINARY & ESPRESSO STUDIO (TOP-RIGHT) -->
        <g data-room="kitchen" style="cursor:pointer;">
          <rect x="348" y="40" width="308" height="172" rx="10" fill="url(#roomWall)" ${hl('kitchen')}/>
          <rect x="348" y="182" width="308" height="30" rx="0" fill="rgba(30,41,59,0.5)"/>
          <text x="362" y="60" font-size="11.5" font-family="monospace" fill="#e2e8f0" font-weight="700">🍳 CULINARY &amp; ESPRESSO</text>
          <!-- Cabinets -->
          <rect x="364" y="70" width="118" height="28" rx="4" fill="#1e293b" stroke="#334155"/>
          <line x1="404" y1="70" x2="404" y2="98" stroke="#0f172a" stroke-width="1.5"/>
          <line x1="444" y1="70" x2="444" y2="98" stroke="#0f172a" stroke-width="1.5"/>
          <!-- Smart Fridge -->
          <rect x="576" y="74" width="60" height="116" rx="6" fill="#334155" stroke="#64748b" stroke-width="1.4"/>
          <line x1="576" y1="126" x2="636" y2="126" stroke="#0f172a" stroke-width="2"/>
          <rect x="586" y="88" width="22" height="28" rx="3" fill="#082f49" stroke="#38bdf8"/>
          <!-- Induction Range & Sizzling Pan -->
          <rect x="364" y="136" width="104" height="54" rx="5" fill="#1e293b" stroke="#475569"/>
          <rect x="386" y="124" width="40" height="10" rx="3" fill="#f97316"/>
          <path d="M396 116 Q401 104 396 92 M412 116 Q417 104 412 92" stroke="#e2e8f0" stroke-width="2.4" fill="none" class="vw-steam"/>
          <!-- Marble Island & Espresso Bar -->
          <rect x="482" y="144" width="82" height="46" rx="5" fill="#273449" stroke="#64748b"/>
          <rect x="482" y="144" width="82" height="8" rx="3" fill="#94a3b8"/>
          <rect x="528" y="118" width="24" height="24" rx="4" fill="#0ea5e9" stroke="#67e8f9"/>
          <circle cx="504" cy="136" r="8" fill="#fbbf24"/>
          <!-- Interactive Hotspots: Cook & Espresso -->
          <g class="vw-hotspot" data-life-hotspot="cook">
            <circle cx="406" cy="112" r="10" fill="#082f49" stroke="#f97316" stroke-width="1.5"/>
            <text x="406" y="116" text-anchor="middle" font-size="10">🍳</text>
          </g>
          <g class="vw-hotspot" data-life-hotspot="coffee">
            <circle cx="540" cy="110" r="10" fill="#082f49" stroke="#22D3EE" stroke-width="1.5"/>
            <text x="540" y="114" text-anchor="middle" font-size="10">☕</text>
          </g>
        </g>

        <!-- ZONE 3: EXECUTIVE TECH OFFICE & AI LAB (BOTTOM-LEFT) -->
        <g data-room="lab" style="cursor:pointer;">
          <rect x="24" y="224" width="308" height="172" rx="10" fill="#071024" ${hl('lab')}/>
          <rect x="24" y="366" width="308" height="30" rx="0" fill="rgba(15,23,42,0.7)"/>
          <text x="38" y="244" font-size="11.5" font-family="monospace" fill="#22D3EE" font-weight="700">💼 EXECUTIVE TECH OFFICE</text>
          <!-- Server Rack -->
          <rect x="38" y="264" width="42" height="122" rx="4" fill="#0b132b" stroke="#334155" stroke-width="1.4"/>
          <circle cx="50" cy="278" r="3" fill="#10b981" class="vw-blink"/>
          <circle cx="64" cy="278" r="3" fill="#22D3EE"/>
          <circle cx="50" cy="296" r="3" fill="#22D3EE" class="vw-blink"/>
          <circle cx="64" cy="296" r="3" fill="#a855f7"/>
          <circle cx="50" cy="314" r="3" fill="#f59e0b"/>
          <rect x="44" y="332" width="30" height="4" rx="2" fill="#1e293b"/>
          <rect x="44" y="344" width="30" height="4" rx="2" fill="#1e293b"/>
          <!-- Focus Goal Whiteboard -->
          <rect x="218" y="246" width="102" height="32" rx="4" fill="#0f172a" stroke="#334155"/>
          <text x="269" y="259" text-anchor="middle" font-size="7.5" font-family="monospace" fill="#94a3b8">ACTIVE FOCUS</text>
          <text x="269" y="271" text-anchor="middle" font-size="8.2" font-family="monospace" fill="#67e8f9" font-weight="700">${goalShort}</text>
          <!-- Executive Desk & Dual Telemetry Monitors -->
          <rect x="102" y="334" width="202" height="52" rx="6" fill="#1e293b" stroke="#475569" stroke-width="1.4"/>
          <rect x="114" y="282" width="84" height="46" rx="5" fill="url(#screenGlow)" stroke="#22D3EE" stroke-width="1.6"/>
          <rect x="206" y="282" width="84" height="46" rx="5" fill="url(#screenGlow)" stroke="#a855f7" stroke-width="1.6"/>
          <text x="156" y="302" text-anchor="middle" font-size="10.5" font-family="monospace" fill="#38bdf8" font-weight="700">${pktShort}</text>
          <text x="156" y="317" text-anchor="middle" font-size="9" font-family="monospace" fill="#34d399">LVL ${vl.level || 1} • ${vlTzLabel}</text>
          <text x="248" y="302" text-anchor="middle" font-size="10.5" font-family="monospace" fill="#e9d5ff" font-weight="700">${taskCount} TASKS</text>
          <text x="248" y="317" text-anchor="middle" font-size="9" font-family="monospace" fill="#22D3EE">SKILLS: ${skillCount}</text>
          <!-- Interactive Hotspots: Desk Work & Auto-Skill -->
          <g class="vw-hotspot" data-life-hotspot="auto_skill">
            <circle cx="298" cy="284" r="11" fill="#082f49" stroke="#a855f7" stroke-width="1.5"/>
            <text x="298" y="288" text-anchor="middle" font-size="10.5">✨</text>
          </g>
        </g>

        <!-- ZONE 4: ROOFTOP TERRACE (BOTTOM-RIGHT) -->
        <g data-room="observatory" style="cursor:pointer;">
          <rect x="348" y="224" width="308" height="172" rx="10" fill="rgba(10,18,40,0.68)" ${hl('observatory')}/>
          <text x="362" y="244" font-size="11.5" font-family="monospace" fill="#e2e8f0" font-weight="700">🔭 ROOFTOP TERRACE</text>
          <!-- Glass Balustrade -->
          <rect x="358" y="352" width="288" height="36" rx="4" fill="rgba(34,211,238,0.12)" stroke="#38bdf8" stroke-width="1.3"/>
          <!-- Olive Planter -->
          <rect x="374" y="358" width="26" height="24" rx="3" fill="#b45309"/>
          <circle cx="387" cy="344" r="16" fill="#15803d"/>
          <circle cx="395" cy="336" r="11" fill="#16a34a"/>
          <!-- Lounge Sofa -->
          <rect x="434" y="354" width="66" height="24" rx="6" fill="#334155" stroke="#64748b"/>
          <rect x="440" y="344" width="54" height="12" rx="4" fill="#475569"/>
          <!-- Motorized Telescope -->
          <line x1="590" y1="322" x2="574" y2="380" stroke="#94a3b8" stroke-width="3.2"/>
          <line x1="590" y1="322" x2="608" y2="380" stroke="#94a3b8" stroke-width="3.2"/>
          <rect x="562" y="300" width="52" height="13" rx="5" transform="rotate(-24 588 306)" fill="#e2e8f0" stroke="#22D3EE" stroke-width="1.6"/>
          <!-- Interactive Hotspot: Stargaze -->
          <g class="vw-hotspot" data-life-hotspot="observe">
            <circle cx="622" cy="292" r="10.5" fill="#082f49" stroke="#22D3EE" stroke-width="1.5"/>
            <text x="622" y="296" text-anchor="middle" font-size="10">🔭</text>
          </g>
        </g>

        ${charSvg}
      </svg>`;
  }

  async function triggerLifeAction(action, topic = '') {
    if (isLifeActionPending) return;
    isLifeActionPending = true;
    try {
      const res = await apiFetch('/api/life/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, topic: topic || undefined }),
      });
      const data = await res.json();
      if (data?.snapshot) {
        if (!latestDash) latestDash = {};
        latestDash.virtual_life = data.snapshot;
        selectedLifeRoom = null;
        if (action === 'auto_skill') await refreshDashboard();
        else renderMindPane();
      }
      if (data?.message) showToast(data.message);
    } catch {
      showToast('Could not update virtual life state');
    } finally {
      isLifeActionPending = false;
    }
  }

  async function triggerAutoLearnSkill() {
    showToast('✨ Jarvis is learning a new enterprise skill...');
    try {
      const r = await apiFetch('/api/skills/auto-learn', { method: 'POST' });
      const d = await r.json();
      if (!latestDash) latestDash = {};
      if (d.skills) latestDash.skills = d.skills;
      if (d.snapshot) latestDash.virtual_life = d.snapshot;
      renderMindPane();
      showToast(d.message || 'New skill learned!');
    } catch {
      showToast('Could not auto-learn skill right now');
    }
  }

  function buildFilesVaultEl() {
    const box = document.createElement('div');
    box.className = 'vw-vault-panel';
    const files = latestDash?.files || [];
    const pcEnv = latestDash?.pc_env || {};
    box.innerHTML = `
      <div class="card-row">
        <strong style="font-size:12px;color:var(--accent-cyan);">📁 Documents &amp; Excel Vault (${files.length})</strong>
        <span style="font-size:10px;color:var(--text-muted);">${escapeHtml(pcEnv.platform || 'PC')} • Ready</span>
      </div>
      <div class="vw-preset-row">
        <button type="button" class="small-btn green" id="vault-new-xl">+ 📊 New Excel</button>
        <button type="button" class="small-btn" id="vault-export-tasks">📋 Tasks .xlsx</button>
        <button type="button" class="small-btn" id="vault-export-contacts">📇 Contacts .xlsx</button>
      </div>
      <div id="vault-files-list" style="display:flex;flex-direction:column;gap:6px;"></div>`;

    box.querySelector('#vault-new-xl').onclick = () => document.getElementById('excel-modal').classList.add('open');
    box.querySelector('#vault-export-tasks').onclick = () => generateQuickExcelPreset('tasks');
    box.querySelector('#vault-export-contacts').onclick = () => generateQuickExcelPreset('contacts');

    const listEl = box.querySelector('#vault-files-list');
    if (!files.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:11px;color:var(--text-muted);padding:4px 2px;';
      empty.textContent = 'No Excel sheets or documents yet. Tap "+ New Excel" or say "Open my PC and make a new Excel file".';
      listEl.appendChild(empty);
    } else {
      files.forEach(f => {
        const fc = document.createElement('div');
        fc.className = 'vw-file-card';
        const kb = Math.max(1, Math.round((f.size_bytes || 1024) / 1024));
        fc.innerHTML = `
          <div class="card-row">
            <strong>📊 ${escapeHtml(f.filename)}</strong>
            <div style="display:flex;gap:4px;">
              <button type="button" class="small-btn green" data-save-doc>💾 Docs</button>
              <button type="button" class="small-btn" data-dl>⬇️</button>
              <button type="button" class="small-btn danger" data-del>🗑️</button>
            </div>
          </div>
          <span style="color:var(--text-muted);font-size:10.5px;">${kb} KB • ${escapeHtml(f.summary || '')}</span>`;
        fc.querySelector('[data-save-doc]').onclick = () => saveFileToPcDocuments(f);
        fc.querySelector('[data-dl]').onclick = () => downloadWorkspaceFile(f);
        fc.querySelector('[data-del]').onclick = async () => {
          const r = await apiFetch(`/api/files/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
          const d = await r.json();
          if (r.ok && d.files) latestDash.files = d.files;
          renderMindPane();
        };
        listEl.appendChild(fc);
      });
    }
    return box;
  }

  function buildSkillManagerEl() {
    const box = document.createElement('div');
    box.className = 'vw-skills-panel';
    const skills = latestDash?.skills || [];
    box.innerHTML = `
      <div class="card-row">
        <strong style="font-size:12px;color:var(--accent-cyan);">⚡ Live Skills Manager (${skills.length})</strong>
        <button type="button" class="small-btn green" id="sk-auto-learn-btn">✨ Auto-Learn Skill</button>
      </div>
      <div class="vw-preset-row">
        <button type="button" class="small-btn" data-preset="brief">☀️ Briefing Skill</button>
        <button type="button" class="small-btn" data-preset="work">💼 Office Summary</button>
        <button type="button" class="small-btn" data-preset="urdu">🇵🇰 Polite Urdu Reply</button>
      </div>
      <form class="vw-skill-form" id="live-skill-form">
        <div class="card-row">
          <input type="text" id="sk-name" placeholder="Skill name (e.g. standup)" value="${escapeHtml(editingSkillDraft.name)}" required style="flex:1;">
          <input type="text" id="sk-trigger" placeholder="Trigger phrase (e.g. daily standup)" value="${escapeHtml(editingSkillDraft.trigger_phrase)}" required style="flex:1.4;">
        </div>
        <textarea id="sk-instructions" placeholder="Exact instructions for what Jarvis should do when triggered..." required>${escapeHtml(editingSkillDraft.instructions)}</textarea>
        <div class="card-row">
          <button type="submit" class="small-btn green" style="flex:1;justify-content:center;">💾 Save Skill Live</button>
          <button type="button" class="small-btn danger" id="sk-reset-btn">Clear</button>
        </div>
      </form>
      <div id="live-skills-list" style="display:flex;flex-direction:column;gap:6px;"></div>`;

    box.querySelector('#sk-auto-learn-btn').onclick = triggerAutoLearnSkill;
    const presets = {
      brief: { name: 'morning_plan', trigger_phrase: 'start my day', instructions: 'Give current local time & weather, list top 3 pending tasks, and move Jarvis to Tech Office.' },
      work: { name: 'office_status', trigger_phrase: 'office report', instructions: 'Summarize today pending tasks, system health, and API key status concisely in 2 sentences.' },
      urdu: { name: 'local_greet', trigger_phrase: 'salam jarvis', instructions: 'Greet warmly in crisp English or Urdu matching the user and announce pending tasks for today.' },
    };
    box.querySelectorAll('[data-preset]').forEach(b => {
      b.onclick = () => {
        const p = presets[b.dataset.preset];
        if (!p) return;
        box.querySelector('#sk-name').value = p.name;
        box.querySelector('#sk-trigger').value = p.trigger_phrase;
        box.querySelector('#sk-instructions').value = p.instructions;
      };
    });
    box.querySelector('#sk-reset-btn').onclick = () => {
      editingSkillDraft = { name: '', trigger_phrase: '', instructions: '' };
      box.querySelector('#sk-name').value = '';
      box.querySelector('#sk-trigger').value = '';
      box.querySelector('#sk-instructions').value = '';
    };
    box.querySelector('#live-skill-form').onsubmit = async (e) => {
      e.preventDefault();
      const name = box.querySelector('#sk-name').value.trim();
      const trigger_phrase = box.querySelector('#sk-trigger').value.trim();
      const instructions = box.querySelector('#sk-instructions').value.trim();
      if (!name || !trigger_phrase || !instructions) return;
      try {
        const r = await apiFetch('/api/skills', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, trigger_phrase, instructions }),
        });
        const d = await r.json();
        if (r.ok && d.skills) {
          latestDash.skills = d.skills;
          editingSkillDraft = { name: '', trigger_phrase: '', instructions: '' };
          showToast(`Skill '${name}' live now!`);
          renderMindPane();
        } else {
          showToast(d.detail || 'Could not save skill');
        }
      } catch {
        showToast('Failed to save skill');
      }
    };

    const sList = box.querySelector('#live-skills-list');
    if (!skills.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:11px;color:var(--text-muted);padding:4px 2px;';
      empty.textContent = 'No custom skills yet. Tap "Auto-Learn Skill" or create one above!';
      sList.appendChild(empty);
    } else {
      skills.forEach(s => {
        const sc = document.createElement('div');
        sc.className = 'vw-skill-card';
        sc.innerHTML = `
          <div class="card-row">
            <strong>⚡ ${escapeHtml(s.name)} <span style="font-size:9.5px;color:var(--accent-gold);font-weight:500;">• ${escapeHtml(s.category || 'general')} • ${s.usage_count || 0}×</span></strong>
            <div style="display:flex;gap:4px;">
              <button type="button" class="small-btn green" data-run>▶ Run</button>
              <button type="button" class="small-btn" data-edit>✏️</button>
              <button type="button" class="small-btn danger" data-del>🗑️</button>
            </div>
          </div>
          <span style="color:var(--accent-cyan);font-size:10.5px;">Trigger: "${escapeHtml(s.trigger_phrase)}"</span>
          <span style="color:var(--text-muted);">${escapeHtml(s.instructions)}</span>`;
        sc.querySelector('[data-run]').onclick = () => {
          switchTab('chat');
          sendUserMessage(s.trigger_phrase);
        };
        sc.querySelector('[data-edit]').onclick = () => {
          editingSkillDraft = { name: s.name, trigger_phrase: s.trigger_phrase, instructions: s.instructions };
          renderMindPane();
        };
        sc.querySelector('[data-del]').onclick = async () => {
          const r = await apiFetch(`/api/skills/${encodeURIComponent(s.name)}`, { method: 'DELETE' });
          const d = await r.json();
          if (r.ok && d.skills) latestDash.skills = d.skills;
          showToast(`Deleted skill '${s.name}'`);
          renderMindPane();
        };
        sList.appendChild(sc);
      });
    }
    return box;
  }

  function renderMindPane() {
    if (!latestDash) return;
    const mList = document.getElementById('memory-list');
    mList.innerHTML = '';

    if (activeMindSubtab === 'learned') {
      mList.appendChild(buildSkillManagerEl());
      mList.appendChild(buildFilesVaultEl());

      const vaultBox = document.createElement('div');
      vaultBox.className = 'vw-skills-panel';

      const allMemories = Array.isArray(latestDash.memories) ? latestDash.memories : [];
      const hdrRow = document.createElement('div');
      hdrRow.className = 'card-row';
      const hdrTitle = document.createElement('strong');
      hdrTitle.style.cssText = 'font-size:12px;color:var(--accent-cyan);';
      hdrTitle.textContent = `🧠 Memory Vault (${allMemories.length})`;
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'small-btn danger';
      clearBtn.textContent = memClearPending ? 'Confirm Clear All?' : '🧹 Clear All';
      clearBtn.onclick = async () => {
        if (!memClearPending) {
          memClearPending = true;
          clearBtn.textContent = 'Confirm Clear All?';
          setTimeout(() => { if (memClearPending) { memClearPending = false; renderMindPane(); } }, 3500);
          return;
        }
        memClearPending = false;
        await apiFetch('/api/memories/clear', { method: 'POST' });
        latestDash.memories = [];
        memRagResults = null;
        showToast('Memory vault cleared');
        renderMindPane();
      };
      hdrRow.append(hdrTitle, clearBtn);

      const searchRow = document.createElement('div');
      searchRow.className = 'card-row';
      const searchIn = document.createElement('input');
      searchIn.type = 'text';
      searchIn.placeholder = '🔍 Search memories or semantic RAG...';
      searchIn.value = memSearchQuery;
      searchIn.style.flex = '1';
      const ragBtn = document.createElement('button');
      ragBtn.type = 'button';
      ragBtn.className = 'small-btn';
      ragBtn.textContent = 'RAG Search';
      ragBtn.onclick = async () => {
        const q = searchIn.value.trim();
        memSearchQuery = q;
        if (!q) { memRagResults = null; renderMindPane(); return; }
        try {
          const r = await apiFetch(`/api/memory/search?q=${encodeURIComponent(q)}&limit=8`);
          const d = await r.json();
          memRagResults = Array.isArray(d.matches) ? d.matches : [];
          renderMindPane();
        } catch {
          showToast('Semantic search unavailable');
        }
      };
      searchIn.oninput = () => {
        memSearchQuery = searchIn.value;
        if (!memSearchQuery.trim()) memRagResults = null;
        renderFilteredFacts();
      };
      searchRow.append(searchIn, ragBtn);

      const addForm = document.createElement('form');
      addForm.className = 'vw-skill-form';
      const rowTop = document.createElement('div');
      rowTop.className = 'card-row';
      const kIn = document.createElement('input');
      kIn.type = 'text'; kIn.placeholder = 'Fact key (e.g. coffee_order)'; kIn.required = true; kIn.style.flex = '1';
      const catSel = document.createElement('select');
      ['personal', 'preference', 'work', 'health', 'contact'].forEach(cat => {
        const opt = document.createElement('option'); opt.value = cat; opt.textContent = cat; catSel.appendChild(opt);
      });
      rowTop.append(kIn, catSel);
      const rowBot = document.createElement('div');
      rowBot.className = 'card-row';
      const vIn = document.createElement('input');
      vIn.type = 'text'; vIn.placeholder = 'Value to remember...'; vIn.required = true; vIn.style.flex = '1';
      const saveMemBtn = document.createElement('button');
      saveMemBtn.type = 'submit'; saveMemBtn.className = 'small-btn green'; saveMemBtn.textContent = '+ Remember';
      rowBot.append(vIn, saveMemBtn);
      addForm.append(rowTop, rowBot);
      addForm.onsubmit = async (e) => {
        e.preventDefault();
        const key = kIn.value.trim(), value = vIn.value.trim(), category = catSel.value;
        if (!key || !value) return;
        const r = await apiFetch('/api/memories', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, value, category }),
        });
        const d = await r.json();
        if (r.ok && Array.isArray(d.memories)) latestDash.memories = d.memories;
        memRagResults = null;
        showToast(`Remembered '${key}'`);
        renderMindPane();
      };

      const factsWrap = document.createElement('div');
      factsWrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;';

      const renderFilteredFacts = () => {
        factsWrap.textContent = '';
        const q = memSearchQuery.trim().toLowerCase();
        const list = memRagResults
          ? memRagResults
          : allMemories.filter(m => !q || String(m.key || '').toLowerCase().includes(q) || String(m.value || '').toLowerCase().includes(q) || String(m.category || '').toLowerCase().includes(q));
        if (!list.length) {
          const empty = document.createElement('div');
          empty.className = 'card';
          empty.textContent = q ? 'No matching memories found.' : 'Jarvis learns your preferences & facts automatically as you chat!';
          factsWrap.appendChild(empty);
          return;
        }
        list.forEach(m => {
          const c = document.createElement('div');
          c.className = 'card';
          const top = document.createElement('div');
          top.className = 'card-row';
          const titleWrap = document.createElement('strong');
          const keyLabel = m.key || m.source_type || 'memory';
          titleWrap.textContent = `📌 ${keyLabel}`;
          const catTag = document.createElement('span');
          catTag.style.cssText = 'color:var(--text-muted);font-weight:400;margin-left:6px;font-size:10.5px;';
          catTag.textContent = m.score !== undefined ? `(${Math.round(m.score * 100)}% match)` : `(${m.category || 'general'})`;
          titleWrap.appendChild(catTag);
          top.appendChild(titleWrap);

          if (m.key) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'small-btn danger';
            delBtn.style.cssText = 'padding:2px 7px;min-height:24px;font-size:10px;';
            delBtn.textContent = '🗑️';
            delBtn.onclick = async () => {
              const r = await apiFetch(`/api/memories/${encodeURIComponent(m.key)}`, { method: 'DELETE' });
              const d = await r.json();
              if (r.ok && Array.isArray(d.memories)) latestDash.memories = d.memories;
              memRagResults = null;
              showToast(`Forgot '${m.key}'`);
              renderMindPane();
            };
            top.appendChild(delBtn);
          }
          const bodyVal = document.createElement('span');
          bodyVal.textContent = m.value || m.text || '';
          c.append(top, bodyVal);
          factsWrap.appendChild(c);
        });
      };

      renderFilteredFacts();
      vaultBox.append(hdrRow, searchRow, addForm, factsWrap);
      mList.appendChild(vaultBox);
    } else if (activeMindSubtab === 'journal') {
      const fallbackTzMeta = getTzDisplayMeta(getActiveBrowserOrResolvedTz());
      const vl = latestDash.virtual_life || {
        room: 'lab', roomLabel: 'Tech Office', activity: 'Working at Tech Office',
        thought: 'Ready to learn and assist you, Sir.', mood: 'focused', isSleeping: false,
        isManualOverride: false, autonomousMode: true, blockProgressPct: 50,
        nextBlockTitle: 'Evening Transition', nextBlockTime: '', xp: 100, level: 2,
        localTime: '', dateLabel: '', city: resolvedLocationCtx?.city || 'Local Sector',
        timezone: `${getActiveBrowserOrResolvedTz()} (${fallbackTzMeta.abbrev})`,
        tzAbbrev: fallbackTzMeta.abbrev,
        timeOfDay: 'day', pendingTasksCount: 0, vitals: { energy: 85, hunger: 84, focus: 85, curiosity: 90 },
        routine: [], worldUpdates: [], episodes: latestDash.episodes || []
      };
      const displayRoom = selectedLifeRoom || vl.room || 'lab';
      const vlCity = escapeHtml(vl.city || resolvedLocationCtx?.city || 'Local Sector');
      const vlTz = escapeHtml(vl.tzAbbrev || fallbackTzMeta.abbrev || 'UTC');

      const stage = document.createElement('div');
      stage.className = 'vw-stage';
      stage.dataset.tod = vl.timeOfDay || 'day';
      stage.innerHTML = `
        <div class="vw-top">
          <span class="vw-pill">📍 ${vlCity} • ${escapeHtml(vl.localTime || '')} ${vlTz}</span>
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
            <button type="button" class="vw-auto-toggle ${vl.autonomousMode === false ? 'off' : ''}" id="vw-auto-life-btn">
              ${vl.autonomousMode === false ? '⏸ Auto: PAUSED' : '● Auto Life: ON'}
            </button>
            ${vl.isManualOverride ? '<button type="button" class="small-btn" id="vw-auto-sched-btn" style="padding:2px 7px;min-height:24px;font-size:9.5px;">↺ Resume Auto</button>' : ''}
          </div>
        </div>
        <div class="vw-kpi-strip">
          <div class="vw-kpi"><span>LEVEL &amp; XP</span><strong>Lvl ${vl.level || 1} • ${vl.xp || 0} XP</strong></div>
          <div class="vw-kpi"><span>ACTIVE ROOM</span><strong>${escapeHtml(vl.roomLabel || 'Tech Office')}</strong></div>
          <div class="vw-kpi"><span>VAULT &amp; SKILLS</span><strong>${(latestDash.skills || []).length}⚡ / ${(latestDash.files || []).length}📊</strong></div>
        </div>
        <div class="vw-sched-bar">
          <div class="vw-sched-meta">
            <span>🕒 ${escapeHtml(vl.activity)}</span>
            <span>${vl.blockProgressPct || 0}% → ${escapeHtml(vl.nextBlockTitle || 'Next')}</span>
          </div>
          <div class="vw-bar"><span style="width:${vl.blockProgressPct || 0}%"></span></div>
        </div>
        <div class="vw-rooms">
          <button type="button" class="vw-room-chip ${displayRoom==='quarters'?'active':''}" data-room="quarters">🛏️ Bedroom</button>
          <button type="button" class="vw-room-chip ${displayRoom==='kitchen'?'active':''}" data-room="kitchen">🍳 Kitchen</button>
          <button type="button" class="vw-room-chip ${displayRoom==='lab'?'active':''}" data-room="lab">💼 Tech Office</button>
          <button type="button" class="vw-room-chip ${displayRoom==='observatory'?'active':''}" data-room="observatory">🔭 Terrace</button>
        </div>
        <div class="vw-house-wrap">
          ${buildVirtualHouseSvg(vl, displayRoom)}
        </div>
        <div class="vw-bubble">
          <div class="vw-activity-title">
            <span>${escapeHtml(vl.activity)}</span>
            <span style="font-size:10px;color:#94A3B8;font-family:var(--font-mono);">${escapeHtml(String(vl.mood || 'focused').toUpperCase())}</span>
          </div>
          <div>"${escapeHtml(vl.thought)}"</div>
        </div>
        <div class="vw-vitals">
          <div class="vw-vital"><div class="vw-vital-hdr"><span>⚡ Energy</span><b>${vl.vitals?.energy ?? 85}%</b></div><div class="vw-bar"><span style="width:${vl.vitals?.energy ?? 85}%"></span></div></div>
          <div class="vw-vital"><div class="vw-vital-hdr"><span>🍲 Nutrition</span><b>${vl.vitals?.hunger ?? 84}%</b></div><div class="vw-bar"><span style="width:${vl.vitals?.hunger ?? 84}%"></span></div></div>
          <div class="vw-vital"><div class="vw-vital-hdr"><span>🎯 Focus</span><b>${vl.vitals?.focus ?? 85}%</b></div><div class="vw-bar"><span style="width:${vl.vitals?.focus ?? 85}%"></span></div></div>
          <div class="vw-vital"><div class="vw-vital-hdr"><span>🧠 Curiosity</span><b>${vl.vitals?.curiosity ?? 90}%</b></div><div class="vw-bar"><span style="width:${vl.vitals?.curiosity ?? 90}%"></span></div></div>
        </div>
        <div class="vw-sprint-bar">
          <div>
            <div style="font-size:10px;font-family:var(--font-mono);color:#94A3B8;">OFFICE FOCUS SPRINT</div>
            <div class="vw-sprint-clock" id="vw-sprint-clock">${formatSprintTime(focusSprintSeconds)}</div>
          </div>
          <div style="display:flex;gap:5px;">
            <button type="button" class="small-btn green" id="vw-sprint-toggle">${focusSprintRunning ? '⏸ Pause' : '▶ Start'}</button>
            <button type="button" class="small-btn" id="vw-sprint-reset">↺</button>
          </div>
        </div>
        <div class="vw-actions">
          <button type="button" class="small-btn" data-life-act="work">💼 Office</button>
          <button type="button" class="small-btn" data-life-act="home">🏠 Home</button>
          <button type="button" class="small-btn" data-life-act="cook">🍳 Cook</button>
          <button type="button" class="small-btn" data-life-act="coffee">☕ Coffee</button>
          <button type="button" class="small-btn" data-life-act="${vl.isSleeping ? 'wake' : 'sleep'}">${vl.isSleeping ? '☀️ Wake' : '💤 Sleep'}</button>
          <button type="button" class="small-btn green" data-life-act="news_sync">🌍 News</button>
          <button type="button" class="small-btn green" id="vw-auto-skill-btn">✨ Auto-Skill</button>
          <button type="button" class="small-btn" id="vw-toggle-skills-btn">⚡ Skills (${(latestDash.skills || []).length})</button>
        </div>
        <div class="vw-learn-row">
          <input type="text" id="vw-focus-input" placeholder="Assign live task/focus in Office...">
          <button type="button" class="small-btn green" id="vw-focus-btn">🎯 Assign</button>
        </div>
        <div class="vw-learn-row">
          <input type="text" id="vw-learn-topic" placeholder="Research a real-world topic...">
          <button type="button" class="small-btn" id="vw-learn-btn">🧠 Learn</button>
        </div>`;

      stage.querySelector('#vw-auto-life-btn').onclick = () => triggerLifeAction('toggle_auto');
      const autoBtn = stage.querySelector('#vw-auto-sched-btn');
      if (autoBtn) autoBtn.onclick = () => triggerLifeAction('auto');
      stage.querySelector('#vw-sprint-toggle').onclick = toggleFocusSprint;
      stage.querySelector('#vw-sprint-reset').onclick = () => {
        focusSprintRunning = false;
        clearInterval(focusSprintInterval);
        focusSprintInterval = null;
        focusSprintSeconds = 25 * 60;
        updateSprintDom();
      };
      stage.querySelector('#vw-auto-skill-btn').onclick = triggerAutoLearnSkill;
      stage.querySelectorAll('[data-life-hotspot]').forEach(el => {
        el.onclick = (e) => {
          e.stopPropagation();
          const act = el.dataset.lifeHotspot;
          if (act === 'auto_skill') triggerAutoLearnSkill();
          else triggerLifeAction(act);
        };
      });
      stage.querySelectorAll('[data-room]').forEach(el => {
        el.onclick = () => triggerLifeAction(`go:${el.dataset.room}`);
      });
      stage.querySelectorAll('[data-life-act]').forEach(btn => {
        btn.onclick = () => triggerLifeAction(btn.dataset.lifeAct);
      });
      stage.querySelector('#vw-focus-btn').onclick = () => {
        const f = stage.querySelector('#vw-focus-input').value.trim();
        if (f) triggerLifeAction('focus', f);
      };
      stage.querySelector('#vw-learn-btn').onclick = () => {
        const topic = stage.querySelector('#vw-learn-topic').value.trim();
        triggerLifeAction('learn', topic);
      };
      stage.querySelector('#vw-toggle-skills-btn').onclick = () => {
        showLifeSkillsDrawer = !showLifeSkillsDrawer;
        renderMindPane();
      };
      mList.appendChild(stage);

      if (showLifeSkillsDrawer) {
        mList.appendChild(buildSkillManagerEl());
      }

      mList.appendChild(buildFilesVaultEl());

      const pendingTodos = (latestDash.todos || []).slice(0, 4);
      if (pendingTodos.length) {
        const tHdr = document.createElement('div'); tHdr.className = 'section-hdr';
        tHdr.textContent = `Active Scheduled Tasks (${latestDash.todos.length})`;
        mList.appendChild(tHdr);
        const strip = document.createElement('div'); strip.className = 'vw-task-strip';
        pendingTodos.forEach(t => {
          const row = document.createElement('div'); row.className = 'vw-task-mini';
          row.innerHTML = `<span>• ${escapeHtml(t.task)} <em style="color:var(--text-muted);font-style:normal;">(${escapeHtml(t.due_readable || vlTz)})</em></span>
            <button type="button" class="small-btn green" style="padding:2px 7px;min-height:22px;font-size:10px;">✓</button>`;
          row.querySelector('button').onclick = async () => {
            await apiFetch(`/api/todos/${t.id}/complete`, { method: 'POST' });
            showToast('Task completed!');
            refreshDashboard();
          };
          strip.appendChild(row);
        });
        mList.appendChild(strip);
      }

      if ((vl.worldUpdates || []).length) {
        const hdr = document.createElement('div'); hdr.className = 'section-hdr'; hdr.textContent = 'Real-World Knowledge Feed'; mList.appendChild(hdr);
        vl.worldUpdates.forEach(u => {
          const c = document.createElement('div'); c.className = 'card';
          c.innerHTML = `<div class="card-row"><strong>🌍 ${escapeHtml(u.topic)}</strong><span style="color:var(--text-muted);font-size:10px;">${escapeHtml(u.createdAt || '')}</span></div>
            <span>${escapeHtml(u.summary)}</span>
            ${u.sourceUrl && isSafeClientUrl(u.sourceUrl, false) ? `<a class="link-card" style="margin-top:2px;align-self:flex-start;" href="${escapeHtml(u.sourceUrl)}" target="_blank" rel="noopener noreferrer">🔗 ${escapeHtml(u.sourceTitle || 'Source')} ↗</a>` : ''}`;
          mList.appendChild(c);
        });
      }

      if ((vl.routine || []).length) {
        const hdr = document.createElement('div'); hdr.className = 'section-hdr'; hdr.textContent = `Daily Routine (${vlTz})`; mList.appendChild(hdr);
        vl.routine.forEach(r => {
          const row = document.createElement('div');
          row.className = `vw-routine-row ${r.status === 'active' ? 'active' : ''}`;
          const icon = r.status === 'done' ? '✓' : r.status === 'active' ? '●' : '○';
          row.innerHTML = `<span>${icon} <b>${escapeHtml(r.title)}</b></span><span style="color:var(--text-muted);font-family:var(--font-mono);font-size:10px;">${escapeHtml(r.timeRange)}</span>`;
          row.style.cursor = 'pointer';
          row.onclick = () => triggerLifeAction(`go:${r.room}`);
          mList.appendChild(row);
        });
      }

      const epHdr = document.createElement('div'); epHdr.className = 'section-hdr'; epHdr.textContent = 'Life Journal'; mList.appendChild(epHdr);
      const episodes = vl.episodes || latestDash.episodes || [];
      if (episodes.length) {
        episodes.forEach(e => {
          const c = document.createElement('div'); c.className = 'card';
          c.innerHTML = `<span>${escapeHtml(e.summary)}</span><span style="color:var(--text-muted);font-size:10px;">${escapeHtml(e.created_at || '')}</span>`;
          mList.appendChild(c);
        });
      } else {
        const empty = document.createElement('div'); empty.className = 'card';
        empty.textContent = 'Jarvis is active in his Smart Home & Tech Office. Tap any room or News Sync!';
        mList.appendChild(empty);
      }
    } else {
      const dbg = lastTimeDebugInfo || latestDash.time_debug || {};
      const loc = resolvedLocationCtx || latestDash.location_context || {};
      const dbgCard = document.createElement('div');
      dbgCard.className = 'card';
      const dbgTitle = document.createElement('strong');
      dbgTitle.textContent = '🧭 Time & Location Debug';
      const dbgLine = document.createElement('span');
      dbgLine.style.cssText = 'font-family:var(--font-mono);font-size:10.5px;color:var(--accent-cyan);line-height:1.55;word-break:break-word;white-space:pre-line;';
      const locSource = dbg.source || loc.source || 'unknown';
      const latVal = dbg.lat ?? loc.lat;
      const lonVal = dbg.lon ?? loc.lon;
      const coordsTxt = isValidGeoCoords(latVal, lonVal)
        ? `${Number(latVal).toFixed(4)}, ${Number(lonVal).toFixed(4)}`
        : 'unavailable';
      const errTxt = lastGeoError || dbg.lastError || loc.lastError || 'None';
      dbgLine.textContent =
        `Location Source: ${getSourceBadgeIcon(locSource)} ${String(locSource).toUpperCase()}\n` +
        `Lat / Lon: ${coordsTxt}\n` +
        `City: ${dbg.resolvedCity || loc.city || 'Location unavailable'}\n` +
        `Last Error: ${errTxt}\n` +
        `Client TZ: ${dbg.clientTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown'}\n` +
        `Server Time: ${dbg.serverTime || '--'} | UTC: ${dbg.utcTime || new Date().toISOString()}`;
      const dbgActions = document.createElement('div');
      dbgActions.className = 'card-row';
      const geoRefreshBtn = document.createElement('button');
      geoRefreshBtn.type = 'button';
      geoRefreshBtn.className = 'small-btn';
      geoRefreshBtn.textContent = '📍 Detect GPS / Sync';
      geoRefreshBtn.onclick = () => {
        if (!('geolocation' in navigator)) {
          handleGeolocationFailure({ message: 'Geolocation unsupported by browser' }, true);
          return;
        }
        try { localStorage.setItem('jarvis_geo_asked', '1'); } catch {}
        navigator.geolocation.getCurrentPosition(
          (pos) => { acceptBrowserCoords(pos); startGeoWatchIfNeeded(); },
          (err) => handleGeolocationFailure(err, true),
          { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
        );
      };
      dbgActions.appendChild(geoRefreshBtn);
      if (loc.source === 'manual' && loc.manualCity) {
        const clrManualBtn = document.createElement('button');
        clrManualBtn.type = 'button';
        clrManualBtn.className = 'small-btn danger';
        clrManualBtn.textContent = `Clear Manual (${loc.manualCity}) ✕`;
        clrManualBtn.onclick = () => void clearManualLocationOverride();
        dbgActions.appendChild(clrManualBtn);
      }
      dbgCard.append(dbgTitle, dbgLine, dbgActions);
      mList.appendChild(dbgCard);

      // FIX 13: Quota & Key Usage Telemetry Card in Diagnostics
      const qt = latestDash.quota_telemetry || null;
      const quotaCard = document.createElement('div');
      quotaCard.className = 'card';
      const qHdr = document.createElement('div');
      qHdr.className = 'card-row';
      const qTitle = document.createElement('strong');
      qTitle.textContent = '📊 Quota & Key Usage';
      const qBtns = document.createElement('div');
      qBtns.style.cssText = 'display:flex;gap:6px;';
      const qFlushBtn = document.createElement('button');
      qFlushBtn.type = 'button';
      qFlushBtn.className = 'small-btn';
      qFlushBtn.textContent = '🧠 Flush Learn';
      qFlushBtn.onclick = async () => {
        try {
          const r = await apiFetch('/api/quota/flush-learn', { method: 'POST' });
          const d = await r.json();
          if (d?.quota_telemetry) latestDash.quota_telemetry = d.quota_telemetry;
          showToast(`Flushed learn batch (${Number(d?.saved_facts || 0)} facts saved)`);
          renderMindPane();
        } catch {
          showToast('Could not flush learn queue');
        }
      };
      const qRefreshBtn = document.createElement('button');
      qRefreshBtn.type = 'button';
      qRefreshBtn.className = 'small-btn';
      qRefreshBtn.textContent = '↻ Refresh';
      qRefreshBtn.onclick = async () => {
        try {
          const r = await apiFetch('/api/quota');
          if (r.ok) {
            latestDash.quota_telemetry = await r.json();
            renderMindPane();
          }
        } catch {}
      };
      qBtns.append(qFlushBtn, qRefreshBtn);
      qHdr.append(qTitle, qBtns);
      quotaCard.appendChild(qHdr);

      if (qt && qt.summary) {
        const s = qt.summary;
        const qStatGrid = document.createElement('div');
        qStatGrid.className = 'stat-grid';
        qStatGrid.style.marginTop = '6px';
        qStatGrid.innerHTML = `
          <div class="stat-box"><div class="num">${Number(s.totalApiCalls || 0)}</div><div class="lbl">API Calls</div></div>
          <div class="stat-box"><div class="num" style="color:var(--accent-green);">${Number(s.totalSavedCalls || 0)}</div><div class="lbl">Quota Saved</div></div>
          <div class="stat-box"><div class="num" style="color:${Number(s.totalRateLimits || 0) > 0 ? '#f87171' : 'var(--accent-cyan)'};">${Number(s.totalRateLimits || 0)}</div><div class="lbl">429 Limits</div></div>
          <div class="stat-box"><div class="num">${Number(s.batchedLearnPending || 0)}</div><div class="lbl">Learn Queue</div></div>`;
        quotaCard.appendChild(qStatGrid);

        const qStrat = document.createElement('div');
        qStrat.style.cssText = 'font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);margin-top:6px;line-height:1.45;';
        qStrat.textContent = `Primary Chat Key: ${s.primaryKeyLabel || 'None'}\nBackground Route: ${s.backgroundStrategy || 'Auto'}`;
        quotaCard.appendChild(qStrat);

        const coreFeatures = new Set(['chat', 'learn', 'mood', 'tts', 'stt', 'briefing']);
        const featRows = (qt.featureTotals || []).filter(f => coreFeatures.has(f.feature) || f.apiCalls > 0 || f.savedCalls > 0);
        if (featRows.length) {
          const fTitle = document.createElement('div');
          fTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;letter-spacing:0.04em;';
          fTitle.textContent = 'CALLS BY FEATURE (API / SAVED)';
          const fWrap = document.createElement('div');
          fWrap.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px;margin-top:4px;';
          featRows.forEach(f => {
            const label = f.feature === 'learn' ? 'learn()' : f.feature;
            const cell = document.createElement('div');
            cell.style.cssText = 'padding:5px 7px;border-radius:7px;background:rgba(15,23,42,0.45);border:1px solid rgba(56,189,248,0.16);font-family:var(--font-mono);font-size:10.5px;display:flex;justify-content:space-between;';
            const nm = document.createElement('span');
            nm.textContent = label;
            const cnt = document.createElement('span');
            cnt.style.color = f.rateLimits > 0 ? '#fca5a5' : 'var(--accent-cyan)';
            cnt.textContent = `${f.apiCalls} api • ${f.savedCalls} free`;
            cell.append(nm, cnt);
            fWrap.appendChild(cell);
          });
          quotaCard.append(fTitle, fWrap);
        }

        const keyRows = qt.keys || [];
        if (keyRows.length) {
          const kTitle = document.createElement('div');
          kTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;letter-spacing:0.04em;';
          kTitle.textContent = 'PER-KEY COUNTERS';
          const kList = document.createElement('div');
          kList.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-top:4px;';
          keyRows.forEach(k => {
            const u = k.usage || {};
            const featTags = Object.entries(u.byFeature || {})
              .filter(([, v]) => Number(v) > 0)
              .map(([fn, v]) => `${fn === 'learn' ? 'learn()' : fn}:${v}`)
              .join(', ');
            const row = document.createElement('div');
            row.style.cssText = 'padding:5px 7px;border-radius:7px;background:rgba(15,23,42,0.45);border:1px solid rgba(148,163,184,0.18);font-family:var(--font-mono);font-size:10.5px;';
            const top = document.createElement('div');
            top.style.cssText = 'display:flex;justify-content:space-between;gap:6px;';
            const kName = document.createElement('strong');
            kName.textContent = `${k.label}${s.primaryKeyId === k.id ? ' ★' : ''}`;
            const kStats = document.createElement('span');
            kStats.style.color = k.status === 'invalid' ? '#f87171' : k.status === 'cooldown' ? '#fbbf24' : 'var(--accent-green)';
            kStats.textContent = `${k.status.toUpperCase()} • ${u.totalCalls || 0} calls • ${u.rateLimitHits || 0}×429`;
            top.append(kName, kStats);
            row.appendChild(top);
            if (featTags) {
              const sub = document.createElement('div');
              sub.style.cssText = 'color:var(--text-muted);font-size:10px;margin-top:2px;';
              sub.textContent = featTags;
              row.appendChild(sub);
            }
            kList.appendChild(row);
          });
          quotaCard.append(kTitle, kList);
        }

        const recentCalls = (qt.recentCalls || []).slice(0, 15);
        if (recentCalls.length) {
          const lTitle = document.createElement('div');
          lTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;letter-spacing:0.04em;';
          lTitle.textContent = 'RECENT API / LOCAL CALL LOG';
          const lBox = document.createElement('div');
          lBox.style.cssText = 'max-height:140px;overflow-y:auto;margin-top:4px;padding:6px;border-radius:7px;background:rgba(2,6,23,0.65);border:1px solid rgba(56,189,248,0.14);font-family:var(--font-mono);font-size:10px;line-height:1.5;';
          recentCalls.forEach(entry => {
            const line = document.createElement('div');
            const tStr = (entry.timestamp || '').slice(11, 19);
            const fStr = entry.feature === 'learn' ? 'learn()' : entry.feature;
            const okColor = entry.outcome === 'ok' ? 'var(--accent-green)' : (entry.outcome === 'local' || entry.outcome === 'cached' || entry.outcome === 'skipped') ? 'var(--accent-cyan)' : '#f87171';
            line.innerHTML = `<span style="color:var(--text-muted);">[${escapeHtml(tStr)}]</span> <b>${escapeHtml(fStr)}</b> • ${escapeHtml(entry.keyLabel)} • ${escapeHtml(entry.model)} • <span style="color:${okColor};">${escapeHtml(entry.outcome)}</span>${entry.durationMs ? ` (${entry.durationMs}ms)` : ''}`;
            lBox.appendChild(line);
          });
          quotaCard.append(lTitle, lBox);
        }
      } else {
        const emptyQ = document.createElement('span');
        emptyQ.style.color = 'var(--text-muted)';
        emptyQ.textContent = 'No API telemetry recorded yet.';
        quotaCard.appendChild(emptyQ);
      }
      mList.appendChild(quotaCard);

      // FIX 3: Latency & FPS / FX Telemetry Card in Diagnostics
      const lt = latestDash.latency_telemetry || null;
      const ls = lt?.summary || {};
      const lastLat = clientLatencyHistory[0] || ls.lastTurn || null;
      const latCard = document.createElement('div');
      latCard.className = 'card';
      const lHdr = document.createElement('div');
      lHdr.className = 'card-row';
      const lTitle = document.createElement('strong');
      lTitle.textContent = '⚡ Latency & FPS Telemetry';
      const lBtns = document.createElement('div');
      lBtns.style.cssText = 'display:flex;gap:6px;';
      const lFxBtn = document.createElement('button');
      lFxBtn.type = 'button';
      lFxBtn.className = 'small-btn';
      lFxBtn.textContent = `FX: ${hudFxPref.toUpperCase()} (${hudFxEffective.toUpperCase()})`;
      lFxBtn.onclick = () => {
        const order = ['auto', 'full', 'lite'];
        const next = order[(order.indexOf(hudFxPref) + 1) % order.length];
        applyHudFxMode(next);
        buildHoloParticles();
        renderMindPane();
      };
      const lRefreshBtn = document.createElement('button');
      lRefreshBtn.type = 'button';
      lRefreshBtn.className = 'small-btn';
      lRefreshBtn.textContent = '↻ Refresh';
      lRefreshBtn.onclick = async () => {
        try {
          const r = await apiFetch('/api/latency');
          if (r.ok) {
            latestDash.latency_telemetry = await r.json();
            renderMindPane();
          }
        } catch {}
      };
      lBtns.append(lFxBtn, lRefreshBtn);
      lHdr.append(lTitle, lBtns);
      latCard.appendChild(lHdr);

      const lStatGrid = document.createElement('div');
      lStatGrid.className = 'stat-grid';
      lStatGrid.style.marginTop = '6px';
      lStatGrid.innerHTML = `
        <div class="stat-box"><div class="num">${Math.round(ls.avgLlmTtftMs || 0)}ms</div><div class="lbl">Avg TTFT</div></div>
        <div class="stat-box"><div class="num">${Math.round(ls.avgTtsFirstMs || 0)}ms</div><div class="lbl">Avg TTS 1st</div></div>
        <div class="stat-box"><div class="num">${Math.round(ls.avgServerTotalMs || 0)}ms</div><div class="lbl">Avg E2E</div></div>
        <div class="stat-box"><div class="num" style="color:${currentFps >= 45 ? 'var(--accent-green)' : currentFps >= 28 ? 'var(--accent-gold)' : '#f87171'};">${currentFps} FPS</div><div class="lbl">${avgFrameMs}ms / frame</div></div>`;
      latCard.appendChild(lStatGrid);

      const fxInfo = document.createElement('div');
      fxInfo.style.cssText = 'font-family:var(--font-mono);font-size:10px;color:var(--text-muted);margin-top:6px;line-height:1.5;white-space:pre-line;';
      fxInfo.textContent =
        `FX Mode: ${hudFxEffective.toUpperCase()} (pref: ${hudFxPref.toUpperCase()}) • ${fxDiagnostics.reason}\n` +
        `GPU Renderer: ${fxDiagnostics.gpuRenderer}\n` +
        `Pixel Ratio: ${fxDiagnostics.targetPixelRatio} (DPR ${fxDiagnostics.dpr}) • WebGL Render: ${avgRenderMs.toFixed(1)}ms • ${fxDiagnostics.cores || '?'}c/${fxDiagnostics.memGb || '?'}GB`;
      latCard.appendChild(fxInfo);

      if (lastLat) {
        const lastInfo = document.createElement('div');
        lastInfo.style.cssText = 'margin-top:6px;padding:6px 8px;border-radius:7px;background:rgba(15,23,42,0.45);border:1px solid rgba(56,189,248,0.16);font-family:var(--font-mono);font-size:10px;line-height:1.5;color:var(--accent-cyan);';
        lastInfo.textContent =
          `Last Turn (${lastLat.route || 'chat'} • ${lastLat.model || '--'}): ` +
          `Prompt ${Math.round(lastLat.promptMs || 0)}ms | LLM TTFT ${Math.round(lastLat.llmTtftMs || 0)}ms | ` +
          `TTS 1st ${Math.round(lastLat.ttsFirstMs || 0)}ms${lastLat.cachedTts ? ' (cached)' : ''} | ` +
          `Server E2E ${Math.round(lastLat.serverTotalMs || 0)}ms` +
          (lastLat.clientE2eMs ? ` | Client E2E ${Math.round(lastLat.clientE2eMs)}ms` : '');
        latCard.appendChild(lastInfo);
      }

      const recentLatTurns = (lt?.recentTurns || []).slice(0, 10);
      if (recentLatTurns.length) {
        const ltTitle = document.createElement('div');
        ltTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;letter-spacing:0.04em;';
        ltTitle.textContent = 'RECENT TURN LATENCIES';
        const ltBox = document.createElement('div');
        ltBox.style.cssText = 'max-height:125px;overflow-y:auto;margin-top:4px;padding:6px;border-radius:7px;background:rgba(2,6,23,0.65);border:1px solid rgba(56,189,248,0.14);font-family:var(--font-mono);font-size:10px;line-height:1.5;';
        recentLatTurns.forEach(t => {
          const line = document.createElement('div');
          const tStr = (t.timestamp || '').slice(11, 19);
          line.innerHTML = `<span style="color:var(--text-muted);">[${escapeHtml(tStr)}]</span> <b>${escapeHtml(t.route)}</b> (${escapeHtml(t.model)}) • TTFT ${Math.round(t.llmTtftMs)}ms • TTS ${Math.round(t.ttsFirstMs)}ms • Total ${Math.round(t.serverTotalMs)}ms`;
          ltBox.appendChild(line);
        });
        latCard.append(ltTitle, ltBox);
      }
      mList.appendChild(latCard);

      // Voice Consistency & Audio Diagnostics Card (highlights any non-Gemini or mismatched-voice sentence in RED)
      const vdSrv = latestDash.voice_diagnostics || {};
      const voiceCard = document.createElement('div');
      voiceCard.className = 'card';
      const vHdr = document.createElement('div');
      vHdr.className = 'card-row';
      const vTitle = document.createElement('strong');
      vTitle.textContent = '🎙️ Voice & Audio Diagnostics';
      const vTestBtn = document.createElement('button');
      vTestBtn.type = 'button';
      vTestBtn.className = 'small-btn';
      vTestBtn.textContent = '🔊 Test Voice';
      vTestBtn.onclick = () => triggerTestAudio();
      vHdr.append(vTitle, vTestBtn);
      voiceCard.appendChild(vHdr);

      const curVoiceName = voiceConfig.perLanguageVoiceEnabled
        ? `${voiceConfig.englishVoiceName}/${voiceConfig.urduVoiceName}`
        : (vdSrv.configuredVoice || voiceConfig.voiceName || 'Charon');
      const activeSrc = voiceDiagnostics.lastSource !== 'none' ? voiceDiagnostics.lastSource : (vdSrv.lastSource || 'none');
      const acState = audioCtx ? audioCtx.state : 'uninitialized';
      const lastTtsMs = voiceDiagnostics.lastLatencyMs || vdSrv.lastLatencyMs || 0;
      const vStatGrid = document.createElement('div');
      vStatGrid.className = 'stat-grid';
      vStatGrid.style.marginTop = '6px';
      vStatGrid.innerHTML = `
        <div class="stat-box"><div class="num" style="font-size:13px;color:var(--accent-cyan);">${escapeHtml(curVoiceName)}</div><div class="lbl">${voiceConfig.perLanguageVoiceEnabled ? 'EN/UR Voices' : 'Single Voice'}</div></div>
        <div class="stat-box"><div class="num" style="font-size:13px;color:${activeSrc === 'browser' ? '#f87171' : activeSrc === 'gemini' ? 'var(--accent-green)' : 'var(--accent-gold)'};">${escapeHtml(String(activeSrc).toUpperCase())}</div><div class="lbl">Provider</div></div>
        <div class="stat-box"><div class="num" style="font-size:13px;color:${acState === 'running' ? 'var(--accent-green)' : '#f87171'};">${escapeHtml(acState)}</div><div class="lbl">AudioContext</div></div>
        <div class="stat-box"><div class="num" style="font-size:13px;color:${voiceDiagnostics.anomalyCount > 0 ? '#f87171' : 'var(--accent-cyan)'};">${Math.round(lastTtsMs)}ms</div><div class="lbl">${voiceDiagnostics.anomalyCount > 0 ? `${voiceDiagnostics.anomalyCount} Anomalies` : 'Last TTS'}${voiceDiagnostics.lastCached || vdSrv.lastCached ? ' (cached)' : ''}</div></div>`;
      voiceCard.appendChild(vStatGrid);

      const vMeta = document.createElement('div');
      vMeta.style.cssText = 'font-family:var(--font-mono);font-size:10px;color:var(--text-muted);margin-top:6px;line-height:1.5;white-space:pre-line;';
      vMeta.textContent =
        `Model: ${voiceConfig.model} • Last Spoken: ${voiceDiagnostics.lastVoiceUsed || vdSrv.lastVoiceUsed || curVoiceName} [${voiceDiagnostics.lastLang}]\n` +
        `Audio Unlocked: ${audioUnlocked ? 'YES' : 'NO (Tap overlay required)'} • Greeting: ${voiceDiagnostics.greetingStatus}\n` +
        `Per-Lang Voice: ${voiceConfig.perLanguageVoiceEnabled ? `ON (EN:${voiceConfig.englishVoiceName}, UR:${voiceConfig.urduVoiceName})` : 'OFF (1 voice everywhere)'}\n` +
        `Backup Browser Fallback: ${backupVoiceEnabled ? 'ON (User Enabled)' : 'OFF (Strict Gemini only)'} • Retries: ${vdSrv.lastRetries || 0}\n` +
        `Build: ${latestDash.build_version || voiceDiagnostics.buildVersion} • SW: ${swControllerStatus}`;
      voiceCard.appendChild(vMeta);

      if (voiceDiagnostics.events.length) {
        const veTitle = document.createElement('div');
        veTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;letter-spacing:0.04em;';
        veTitle.textContent = 'PER-SENTENCE VOICE LOG';
        const veBox = document.createElement('div');
        veBox.style.cssText = 'max-height:140px;overflow-y:auto;margin-top:4px;padding:6px;border-radius:7px;background:rgba(2,6,23,0.65);border:1px solid rgba(56,189,248,0.14);font-family:var(--font-mono);font-size:10px;line-height:1.5;display:flex;flex-direction:column;gap:3px;';
        voiceDiagnostics.events.forEach(ev => {
          const line = document.createElement('div');
          if (ev.anomaly) {
            line.style.cssText = 'color:#f87171;background:rgba(239,68,68,0.14);border-left:2px solid #ef4444;padding:2px 5px;border-radius:3px;';
          }
          line.innerHTML = `<span style="color:${ev.anomaly ? '#fca5a5' : 'var(--text-muted)'};">[${escapeHtml(ev.time)}]</span> <b>${escapeHtml(ev.source)}</b> • ${escapeHtml(ev.voice)} • lang:${escapeHtml(ev.lang)} • AC:${escapeHtml(ev.acState || acState)} • ${Math.round(ev.latencyMs)}ms${ev.cached ? ' (cached)' : ''}${ev.note ? ` — ${escapeHtml(ev.note)}` : ''}`;
          veBox.appendChild(line);
        });
        voiceCard.append(veTitle, veBox);
      }
      mList.appendChild(voiceCard);

      const w = latestDash.system_report_weekly || {}, m = latestDash.system_report_monthly || {};
      const hdr = document.createElement('div'); hdr.className = 'stat-grid';
      hdr.innerHTML = `
        <div class="stat-box"><div class="num">${w.total_issues || 0}</div><div class="lbl">Issues (7D)</div></div>
        <div class="stat-box"><div class="num">${m.total_issues || 0}</div><div class="lbl">Issues (30D)</div></div>`;
      mList.appendChild(hdr);

      const rowBtns = document.createElement('div'); rowBtns.className = 'card-row';
      const askBtn = document.createElement('button');
      askBtn.className = 'small-btn'; askBtn.style.flex = '1'; askBtn.style.justifyContent = 'center';
      askBtn.textContent = '🤖 Analyze Issues';
      askBtn.onclick = () => sendUserMessage('What issues did you face this week?');
      const clearBtn = document.createElement('button');
      clearBtn.className = 'small-btn danger'; clearBtn.textContent = '🧹 Clear Log';
      clearBtn.onclick = async () => {
        await apiFetch('/api/issues/clear', { method: 'POST' });
        showToast('Diagnostics log cleared');
        refreshDashboard();
      };
      rowBtns.appendChild(askBtn); rowBtns.appendChild(clearBtn);
      mList.appendChild(rowBtns);

      if (!(m.issues || []).length) {
        const ok = document.createElement('div'); ok.className = 'card';
        ok.innerHTML = '<strong style="color:var(--accent-green);">✓ All Systems Nominal</strong><span style="color:var(--text-muted);">No issues logged.</span>';
        mList.appendChild(ok);
      }
      (m.issues || []).forEach(iss => {
        const c = document.createElement('div'); c.className = 'card';
        c.innerHTML = `<div class="card-row"><strong>${iss.resolved ? '✓' : '⚠️'} ${escapeHtml(iss.component)} (${escapeHtml(iss.issue_type)})</strong>
          ${iss.resolved ? '<span style="color:var(--accent-green);">Resolved</span>' : `<button class="small-btn green" data-res="${escapeHtml(String(iss.id))}">Mark Fixed</button>`}</div>
          <span style="color:var(--text-muted);">${escapeHtml(iss.details)}</span>`;
        const btn = c.querySelector('[data-res]');
        if (btn) btn.onclick = async () => { await apiFetch(`/api/issues/${encodeURIComponent(iss.id)}/resolve`, { method: 'POST' }); showToast('Marked resolved'); refreshDashboard(); };
        mList.appendChild(c);
      });

      if (authTrustLevel === 'owner') {
        const secCard = document.createElement('div');
        secCard.className = 'card sec-card';
        const sHdr = document.createElement('div');
        sHdr.className = 'card-row';
        const sTitle = document.createElement('strong');
        sTitle.textContent = '🔐 Security & Privacy Control';
        const sBtns = document.createElement('div');
        sBtns.style.cssText = 'display:flex;gap:6px;';
        const sRefreshBtn = document.createElement('button');
        sRefreshBtn.type = 'button'; sRefreshBtn.className = 'small-btn'; sRefreshBtn.textContent = '↻ Refresh';
        sRefreshBtn.onclick = async () => { await loadSecurityOverview(); renderMindPane(); };
        const sPanicBtn = document.createElement('button');
        sPanicBtn.type = 'button'; sPanicBtn.className = 'small-btn danger'; sPanicBtn.textContent = '🛡️ Panic Lock';
        sPanicBtn.onclick = () => void triggerPanicLock();
        sBtns.append(sRefreshBtn, sPanicBtn);
        sHdr.append(sTitle, sBtns);
        secCard.appendChild(sHdr);

        if (!securityOverviewCache) {
          const loadMsg = document.createElement('div');
          loadMsg.style.cssText = 'font-size:11px;color:var(--text-muted);';
          loadMsg.textContent = 'Loading security posture...';
          secCard.appendChild(loadMsg);
          void loadSecurityOverview().then(() => {
            if (activeTabName === 'memory' && activeMindSubtab === 'issues') renderMindPane();
          });
        } else {
          const sec = securityOverviewCache;
          const sGrid = document.createElement('div');
          sGrid.className = 'stat-grid';
          sGrid.style.marginTop = '6px';
          sGrid.innerHTML = `
            <div class="stat-box"><div class="num" style="font-size:13px;color:${sec.totp_enabled ? 'var(--accent-green)' : 'var(--accent-gold)'};">${sec.totp_enabled ? 'ON' : 'OFF'}</div><div class="lbl">2FA TOTP</div></div>
            <div class="stat-box"><div class="num" style="font-size:13px;color:var(--accent-cyan);">${Number(sec.active_sessions || 0)}</div><div class="lbl">Sessions</div></div>
            <div class="stat-box"><div class="num" style="font-size:13px;">${Number(sec.retention_days || 90)}d</div><div class="lbl">Retention</div></div>
            <div class="stat-box"><div class="num" style="font-size:12px;color:var(--accent-green);">${escapeHtml(String(sec.pin_source || 'hash').toUpperCase())}</div><div class="lbl">Auth Store</div></div>`;
          secCard.appendChild(sGrid);

          // TOTP 2FA Setup / Disable
          const totpBox = document.createElement('div');
          totpBox.style.cssText = 'margin-top:8px;padding:8px;border-radius:9px;background:rgba(15,23,42,0.5);border:1px solid rgba(56,189,248,0.16);display:flex;flex-direction:column;gap:6px;';
          if (!sec.totp_enabled) {
            const tRow = document.createElement('div');
            tRow.className = 'sec-row';
            const tLbl = document.createElement('span');
            tLbl.style.fontSize = '11px';
            tLbl.textContent = 'Two-Factor Authentication (TOTP):';
            const tBtn = document.createElement('button');
            tBtn.type = 'button'; tBtn.className = 'small-btn green'; tBtn.textContent = 'Enable 2FA';
            tBtn.onclick = async () => {
              const r = await apiFetch('/api/security/totp/setup', { method: 'POST' });
              if (!r.ok) { showToast('Could not start 2FA setup'); return; }
              totpPendingSetup = await r.json();
              renderMindPane();
            };
            tRow.append(tLbl, tBtn);
            totpBox.appendChild(tRow);
            if (totpPendingSetup?.secret) {
              const secretInfo = document.createElement('div');
              secretInfo.style.cssText = 'font-family:var(--font-mono);font-size:10px;color:var(--accent-cyan);word-break:break-all;';
              secretInfo.textContent = `Authenticator Secret: ${totpPendingSetup.secret}`;
              const verifyRow = document.createElement('div');
              verifyRow.className = 'card-row';
              const codeIn = document.createElement('input');
              codeIn.type = 'text'; codeIn.maxLength = 6; codeIn.placeholder = '6-digit code'; codeIn.style.flex = '1';
              const verifyBtn = document.createElement('button');
              verifyBtn.type = 'button'; verifyBtn.className = 'small-btn green'; verifyBtn.textContent = 'Verify & Enable';
              verifyBtn.onclick = async () => {
                const r = await apiFetch('/api/security/totp/enable', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ secret: totpPendingSetup.secret, code: codeIn.value.trim() }),
                });
                const d = await r.json().catch(() => ({}));
                if (!r.ok) { showToast(d.detail || 'Invalid 2FA code'); return; }
                totpPendingSetup = { recoveryCodes: d.recovery_codes || [] };
                showToast('2FA enabled! Save your recovery codes.');
                await loadSecurityOverview();
                renderMindPane();
              };
              verifyRow.append(codeIn, verifyBtn);
              totpBox.append(secretInfo, verifyRow);
            }
          } else {
            const dRow = document.createElement('div');
            dRow.className = 'card-row';
            const disIn = document.createElement('input');
            disIn.type = 'password'; disIn.placeholder = 'Owner PIN to disable 2FA'; disIn.style.flex = '1';
            const disBtn = document.createElement('button');
            disBtn.type = 'button'; disBtn.className = 'small-btn danger'; disBtn.textContent = 'Disable 2FA';
            disBtn.onclick = async () => {
              const r = await apiFetch('/api/security/totp/disable', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin: disIn.value.trim() }),
              });
              const d = await r.json().catch(() => ({}));
              if (!r.ok) { showToast(d.detail || 'Invalid PIN'); return; }
              totpPendingSetup = null;
              showToast('2FA disabled');
              await loadSecurityOverview();
              renderMindPane();
            };
            dRow.append(disIn, disBtn);
            totpBox.appendChild(dRow);
          }
          if (totpPendingSetup?.recoveryCodes?.length) {
            const recDiv = document.createElement('div');
            recDiv.style.cssText = 'font-family:var(--font-mono);font-size:10px;color:#fcd34d;background:rgba(245,194,107,0.12);padding:6px 8px;border-radius:7px;';
            recDiv.textContent = `Recovery Codes (save safely): ${totpPendingSetup.recoveryCodes.join('  ')}`;
            totpBox.appendChild(recDiv);
          }
          secCard.appendChild(totpBox);

          // One-Time Guest Passcode Generator
          const gpRow = document.createElement('div');
          gpRow.className = 'card-row';
          gpRow.style.marginTop = '8px';
          const gpMin = document.createElement('select');
          [15, 30, 60, 120, 240].forEach(mVal => {
            const o = document.createElement('option'); o.value = String(mVal); o.textContent = `Guest ${mVal}m`;
            if (mVal === 30) o.selected = true;
            gpMin.appendChild(o);
          });
          const gpBtn = document.createElement('button');
          gpBtn.type = 'button'; gpBtn.className = 'small-btn'; gpBtn.style.flex = '1'; gpBtn.textContent = '🎫 Create Guest Passcode';
          const gpOut = document.createElement('div');
          gpOut.style.cssText = 'display:none;font-family:var(--font-mono);font-size:11px;color:var(--accent-cyan);padding:6px 8px;border-radius:7px;background:rgba(34,211,238,0.1);margin-top:4px;';
          gpBtn.onclick = async () => {
            const r = await apiFetch('/api/security/guest-pass', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ minutes: Number(gpMin.value) }),
            });
            const d = await r.json().catch(() => ({}));
            if (r.ok && d.guest_code) {
              gpOut.style.display = 'block';
              gpOut.textContent = `Passcode (single-use, ${d.minutes}m): ${d.guest_code}`;
              try { await navigator.clipboard.writeText(d.guest_code); showToast('Guest passcode copied!'); } catch {}
            }
          };
          gpRow.append(gpMin, gpBtn);
          secCard.append(gpRow, gpOut);

          // Retention + Export + Wipe All Data
          const dataRow = document.createElement('div');
          dataRow.className = 'card-row';
          dataRow.style.marginTop = '8px';
          const retSel = document.createElement('select');
          [7, 30, 90, 180, 365].forEach(dVal => {
            const o = document.createElement('option'); o.value = String(dVal); o.textContent = `Keep ${dVal}d`;
            if (Number(sec.retention_days || 90) === dVal) o.selected = true;
            retSel.appendChild(o);
          });
          retSel.onchange = async () => {
            const r = await apiFetch('/api/security/retention', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ days: Number(retSel.value) }),
            });
            if (r.ok) { showToast(`Retention updated to ${retSel.value} days`); await loadSecurityOverview(); renderMindPane(); }
          };
          const expBtn = document.createElement('button');
          expBtn.type = 'button'; expBtn.className = 'small-btn'; expBtn.textContent = '📦 Export Data';
          expBtn.onclick = async () => {
            const r = await apiFetch('/api/security/export');
            if (!r.ok) { showToast('Export failed'); return; }
            const blob = await r.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a'); a.href = url; a.download = `jarvis-export-${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            showToast('User data exported');
          };
          const wipeToggleBtn = document.createElement('button');
          wipeToggleBtn.type = 'button'; wipeToggleBtn.className = 'small-btn danger'; wipeToggleBtn.textContent = '💣 Wipe Data';
          wipeToggleBtn.onclick = () => { wipeConfirmExpanded = !wipeConfirmExpanded; renderMindPane(); };
          dataRow.append(retSel, expBtn, wipeToggleBtn);
          secCard.appendChild(dataRow);

          if (wipeConfirmExpanded) {
            const wipeBox = document.createElement('div');
            wipeBox.style.cssText = 'margin-top:6px;padding:8px;border-radius:9px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.45);display:flex;flex-direction:column;gap:6px;';
            const wTxt = document.createElement('div');
            wTxt.style.cssText = 'font-size:11px;color:#fecaca;';
            wTxt.textContent = 'Enter Owner Passphrase and type WIPE to permanently erase all personal records & vault files:';
            const wPin = document.createElement('input'); wPin.type = 'password'; wPin.placeholder = 'Owner Passphrase / PIN';
            const wWord = document.createElement('input'); wWord.type = 'text'; wWord.placeholder = 'Type WIPE';
            const wGo = document.createElement('button'); wGo.type = 'button'; wGo.className = 'small-btn danger'; wGo.textContent = 'Confirm Permanent Wipe';
            wGo.onclick = async () => {
              const r = await apiFetch('/api/security/wipe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin: wPin.value.trim(), confirm: wWord.value.trim() }),
              });
              const d = await r.json().catch(() => ({}));
              if (!r.ok) { showToast(d.detail || 'Wipe rejected'); return; }
              wipeConfirmExpanded = false;
              showToast('All personal data wiped');
              await refreshDashboard();
              await loadSecurityOverview();
              renderMindPane();
            };
            wipeBox.append(wTxt, wPin, wWord, wGo);
            secCard.appendChild(wipeBox);
          }

          // Security Alerts & Audit Log
          const unackAlerts = (sec.alerts || []).filter(a => !a.acknowledged);
          if ((sec.alerts || []).length) {
            const alHdr = document.createElement('div');
            alHdr.className = 'sec-row';
            alHdr.style.marginTop = '8px';
            const alTitle = document.createElement('span');
            alTitle.style.cssText = 'font-size:10.5px;color:#fca5a5;font-weight:700;';
            alTitle.textContent = `SECURITY ALERTS (${unackAlerts.length} unread)`;
            const alAck = document.createElement('button');
            alAck.type = 'button'; alAck.className = 'small-btn'; alAck.textContent = '✓ Ack All';
            alAck.onclick = async () => {
              await apiFetch('/api/security/alerts/ack', { method: 'POST' });
              await loadSecurityOverview();
              renderMindPane();
            };
            alHdr.append(alTitle, alAck);
            secCard.appendChild(alHdr);
            const alList = document.createElement('div');
            alList.className = 'sec-log-box';
            (sec.alerts || []).slice(0, 6).forEach(a => {
              const row = document.createElement('div');
              row.textContent = `[${(a.timestamp || '').slice(11, 19)}] ${a.acknowledged ? '✓' : '⚠️'} ${a.title || a.code}: ${a.detail || ''}`;
              alList.appendChild(row);
            });
            secCard.appendChild(alList);
          }

          const auTitle = document.createElement('div');
          auTitle.style.cssText = 'font-size:10.5px;color:var(--accent-cyan);margin-top:8px;font-weight:700;';
          auTitle.textContent = 'SECURITY AUDIT LOG';
          const auBox = document.createElement('div');
          auBox.className = 'sec-log-box';
          (sec.audit_log || []).slice(0, 12).forEach(ev => {
            const row = document.createElement('div');
            row.textContent = `[${(ev.timestamp || '').slice(11, 19)}] ${String(ev.severity || 'info').toUpperCase()} ${ev.event}: ${ev.detail || ''}`;
            auBox.appendChild(row);
          });
          secCard.append(auTitle, auBox);
        }
        mList.appendChild(secCard);
      }
    }
  }

  async function refreshDashboard() {
    if (!isAuthed) return;
    try {
      const res = await apiFetch('/api/dashboard');
      if (!res.ok) return;
      latestDash = await res.json();

      if (!historyLoaded && Array.isArray(latestDash.chat_history)) {
        historyLoaded = true;
        latestDash.chat_history.forEach(m => addChatBubble(m.role === 'user' ? 'user' : 'jarvis', m.content, m.action_url || null, null, null, null, null, null, m.created_at || null));
      }

      const pCount = (latestDash.todos || []).length;
      ['pending-badge', 'mob-pending-badge'].forEach(id => {
        const b = document.getElementById(id);
        b.textContent = pCount; b.style.display = pCount > 0 ? 'inline-block' : 'none';
      });
      if (latestDash.key_status) updateActiveKeyBadge(latestDash.key_status);
      if (latestDash.voice_config) applyVoiceConfigClient(latestDash.voice_config);
      if (latestDash.desktop_agent) updatePcAgentBadge(Boolean(latestDash.desktop_agent.connected), latestDash.desktop_agent.agent || null);
      if (latestDash.user_mood) setMood(latestDash.user_mood);
      if (latestDash.location_context) applyResolvedContext(latestDash.location_context, latestDash.time_debug || null);
      renderTasksPane(); renderContactsList(); renderMindPane(); renderHudDeckWidgets();
    } catch {}
  }

  // Phase 6: Collapsible Stark HUD Telemetry Deck Controllers
  function formatUptimeShort(sec) {
    const s = Math.max(0, Number(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m ${s % 60}s`;
  }

  function renderHudTranscriptFeed() {
    const listEl = document.getElementById('hud-transcript-list');
    if (!listEl) return;
    listEl.textContent = '';
    if (!liveTranscriptLog.length) {
      const empty = document.createElement('div');
      empty.className = 'hud-stream-item';
      empty.textContent = 'Awaiting live voice or text traffic...';
      listEl.appendChild(empty);
      return;
    }
    liveTranscriptLog.slice(0, 14).forEach(entry => {
      const row = document.createElement('div');
      row.className = 'hud-stream-item';
      const head = document.createElement('strong');
      head.style.color = entry.role === 'YOU' ? 'var(--accent-gold)' : 'var(--accent-cyan)';
      head.textContent = `${entry.role} • ${entry.time}: `;
      const body = document.createElement('span');
      body.textContent = entry.text;
      row.append(head, body);
      listEl.appendChild(row);
    });
  }

  function renderHudThoughtStream() {
    const box = document.getElementById('hud-thought-stream');
    const roomLbl = document.getElementById('hud-life-room-lbl');
    if (!box) return;
    box.textContent = '';
    const vl = latestDash?.virtual_life;
    if (roomLbl && vl?.roomLabel) roomLbl.textContent = String(vl.roomLabel).toUpperCase();
    if (vl?.thought) {
      const cur = document.createElement('div');
      cur.className = 'hud-stream-item';
      const tag = document.createElement('strong');
      tag.style.color = 'var(--accent-cyan)';
      tag.textContent = `${vl.activity || 'Active'} (${String(vl.mood || 'focused').toUpperCase()}): `;
      const txt = document.createElement('span');
      txt.textContent = vl.thought;
      cur.append(tag, txt);
      box.appendChild(cur);
    }
    const eps = (vl?.episodes || latestDash?.episodes || []).slice(0, 5);
    eps.forEach(ep => {
      const row = document.createElement('div');
      row.className = 'hud-stream-item';
      row.textContent = `${ep.summary || ''}${ep.created_at ? ' • ' + ep.created_at : ''}`;
      box.appendChild(row);
    });
    if (!box.childNodes.length) {
      const empty = document.createElement('div');
      empty.className = 'hud-stream-item';
      empty.textContent = 'Virtual life cognitive stream standby.';
      box.appendChild(empty);
    }
  }

  function renderHudDeckWidgets() {
    renderHudThoughtStream();
    renderHudTranscriptFeed();

    const tasksBox = document.getElementById('hud-tasks-mini');
    if (tasksBox) {
      tasksBox.textContent = '';
      const todos = (latestDash?.todos || []).slice(0, 4);
      if (!todos.length) {
        const ok = document.createElement('div');
        ok.className = 'hud-stream-item';
        ok.textContent = 'All clear — zero pending tasks.';
        tasksBox.appendChild(ok);
      } else {
        todos.forEach(t => {
          const row = document.createElement('div');
          row.className = 'hud-stream-item';
          row.textContent = `• ${t.task}${t.due_readable ? ' (' + t.due_readable + ')' : ''}`;
          tasksBox.appendChild(row);
        });
      }
    }

    const keysBox = document.getElementById('hud-keys-health');
    if (keysBox) {
      keysBox.textContent = '';
      const ks = latestDash?.key_status;
      const keys = ks?.keys || [];
      if (!keys.length) {
        const empty = document.createElement('div');
        empty.className = 'hud-stream-item';
        empty.textContent = 'No API keys detected in key pool.';
        keysBox.appendChild(empty);
      } else {
        keys.forEach(k => {
          const row = document.createElement('div');
          row.className = 'hud-stream-item';
          row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px;';
          const lbl = document.createElement('span');
          lbl.textContent = `${k.label}${ks.activeId === k.id ? ' ★' : ''}`;
          const st = document.createElement('strong');
          st.style.color = k.status === 'ready' ? 'var(--accent-green)' : k.status === 'cooldown' ? 'var(--accent-gold)' : 'var(--accent-red)';
          st.textContent = k.status === 'cooldown' ? `${k.cooldownRemainingSec}s` : String(k.status || 'unknown').toUpperCase();
          row.append(lbl, st);
          keysBox.appendChild(row);
        });
      }
    }
  }

  async function syncHudTelemetry() {
    if (!isAuthed) return;
    try {
      const r = await apiFetch('/api/hud/telemetry');
      if (!r.ok) return;
      const t = await r.json();
      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('hud-stat-rss', `${t.rss_mb ?? '--'} MB`);
      setTxt('hud-stat-cpu', `${t.load_avg ?? '--'} / ${t.cpu_count ?? 1}C`);
      setTxt('hud-stat-db', `${String(t.db_mode || 'local').toUpperCase()}${t.pgvector ? ' + RAG' : ''}`);
      setTxt('hud-stat-tools', `${t.tools_count ?? 0}T • ${t.desktop_agent_connected ? 'PC ON' : 'PC OFF'}`);
      setTxt('hud-stat-uptime', formatUptimeShort(t.uptime_sec));
      setTxt('hud-stat-issues', String(t.unresolved_issues ?? 0));
      if (t.user_mood) setMood(t.user_mood);
      if (t.location_context) applyResolvedContext(t.location_context, t.time_debug || null);
    } catch {}
  }

  async function fetchHudWeather(city = activeHudCity) {
    if (!isAuthed) return;
    const cleanCity = String(city || '').trim();
    activeHudCity = cleanCity;
    if (cleanCity) {
      localStorage.setItem('jarvis_hud_city', activeHudCity);
    } else {
      localStorage.removeItem('jarvis_hud_city');
    }
    document.querySelectorAll('[data-hud-city]').forEach(btn => {
      btn.classList.toggle('active', (btn.dataset.hudCity || '').toLowerCase() === cleanCity.toLowerCase());
    });
    const box = document.getElementById('hud-weather-box');
    const mini = document.getElementById('hud-mini-weather');
    if (!cleanCity && resolvedLocationCtx && !isKnownLocCity(resolvedLocationCtx.city) && !isValidGeoCoords(resolvedLocationCtx.lat, resolvedLocationCtx.lon)) {
      if (box) box.textContent = 'Location unavailable — enable location or pick a city to check weather.';
      if (mini) mini.textContent = `${getSourceBadgeIcon(resolvedLocationCtx.source)} Location unavailable`;
      return;
    }
    if (box) box.textContent = cleanCity ? `Fetching live telemetry for ${cleanCity}...` : 'Fetching local weather telemetry...';
    try {
      const qs = cleanCity ? `?city=${encodeURIComponent(cleanCity)}` : '';
      const r = await apiFetch(`/api/hud/weather${qs}`);
      const d = await r.json();
      if (d.location_context) {
        applyResolvedContext(d.location_context);
      }
      if (d.status === 'success' && (isKnownLocCity(d.city) || isKnownLocCity(cleanCity))) {
        if (box) box.textContent = d.message || `${d.city}: ${d.temperature_c}°C (${d.condition})`;
        if (mini && !cleanCity) {
          const icon = getSourceBadgeIcon(d.location_context?.source || 'unknown');
          const lbl = d.city || 'Location unavailable';
          mini.textContent = typeof d.temperature_c === 'number' ? `${icon} ${lbl} • ${d.temperature_c}°C` : `${icon} ${lbl}`;
        }
      } else if (d.status === 'unknown_location') {
        if (box) box.textContent = d.message || 'Location unavailable — enable location or pick a city to view weather.';
        if (mini && !cleanCity) mini.textContent = `${getSourceBadgeIcon(d.location_context?.source || 'unknown')} Location unavailable`;
      } else {
        if (box) box.textContent = d.message || `Weather unavailable${cleanCity ? ' for ' + cleanCity : ''}.`;
      }
    } catch {
      if (box) box.textContent = `Weather telemetry offline${cleanCity ? ' for ' + cleanCity : ''}.`;
    }
  }

  function toggleHudDeck(forceOpen = null) {
    const deck = document.getElementById('hud-deck');
    const btn = document.getElementById('btn-hud-deck');
    if (!deck) return;
    const nextOpen = forceOpen === null ? !deck.classList.contains('open') : Boolean(forceOpen);
    deck.classList.toggle('open', nextOpen);
    if (btn) btn.classList.toggle('active', nextOpen);
    playHudSfx('click');
    if (nextOpen) {
      renderHudDeckWidgets();
      void syncHudTelemetry();
      void fetchHudWeather(activeHudCity);
    }
  }

  // Real-time local Virtual Life clock/room refresh (0 API cost)
  setInterval(async () => {
    if (!isAuthed) return;
    if (document.getElementById('hud-deck')?.classList.contains('open')) {
      void syncHudTelemetry();
    }
    if (activeMindSubtab !== 'journal') return;
    try {
      const r = await apiFetch('/api/life');
      if (r.ok && latestDash) {
        latestDash.virtual_life = await r.json();
        renderMindPane();
        renderHudThoughtStream();
      }
    } catch {}
  }, 30000);

  async function loadSecurityOverview() {
    if (authTrustLevel !== 'owner') return null;
    try {
      const r = await apiFetch('/api/security/overview');
      if (!r.ok) return null;
      securityOverviewCache = await r.json();
      return securityOverviewCache;
    } catch {
      return null;
    }
  }

  async function triggerPanicLock() {
    try {
      await apiFetch('/api/security/panic', { method: 'POST' });
    } catch {}
    try { ws?.close(); } catch {}
    try { liveWs?.close(); } catch {}
    showAuthScreen({ panicLocked: true, error: 'Panic Lock activated. All sessions closed.' });
  }

  async function logoutSession() {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'JarvisHUD',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        credentials: 'same-origin',
      });
    } catch {}
    try { ws?.close(); } catch {}
    try { liveWs?.close(); } catch {}
    showAuthScreen({ error: '' });
  }

  function b64urlToBuf(b64url) {
    const pad = '='.repeat((4 - (String(b64url || '').length % 4)) % 4);
    const b64 = (String(b64url || '') + pad).replace(/-/g, '+').replace(/_/g, '/');
    const raw = window.atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }

  function bufToB64url(buf) {
    if (!buf) return '';
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
    return window.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function serializeRegistrationCredential(cred) {
    const resp = cred.response;
    return {
      id: cred.id,
      rawId: bufToB64url(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : {},
      response: {
        clientDataJSON: bufToB64url(resp.clientDataJSON),
        attestationObject: bufToB64url(resp.attestationObject),
        transports: typeof resp.getTransports === 'function' ? resp.getTransports() : ['internal'],
      },
    };
  }

  function serializeAuthenticationCredential(cred) {
    const resp = cred.response;
    return {
      id: cred.id,
      rawId: bufToB64url(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : {},
      response: {
        clientDataJSON: bufToB64url(resp.clientDataJSON),
        authenticatorData: bufToB64url(resp.authenticatorData),
        signature: bufToB64url(resp.signature),
        userHandle: resp.userHandle ? bufToB64url(resp.userHandle) : undefined,
      },
    };
  }

  async function onAuthSucceeded(data) {
    authToken = data.token || '';
    authRole = data.role || 'owner';
    authTrustLevel = data.trust_level || 'owner';
    if (data.device_id) {
      authDeviceId = String(data.device_id);
      try { localStorage.setItem('jarvis_companion_device_id', authDeviceId); } catch {}
    }
    authSetupRequired = false;
    authPanicLocked = false;
    authGuestMode = false;
    authPairMode = false;
    isAuthed = true;
    authOverlay.style.display = 'none';
    updateAuthRoleUi();
    scheduleAuthRefresh(data.expires_in || 900);
    updateVoiceStatusLabel();
    void prewarmGreetingBeforeReady(false);
    initWebSocket();
    refreshDashboard();
    if (authTrustLevel === 'owner') {
      requestBrowserLocation(false);
      void syncHudTelemetry();
      void fetchHudWeather(activeHudCity);
      void syncPushStatusUi();
      const deepTab = new URLSearchParams(window.location.search).get('tab');
      if (deepTab && TAB_ORDER.includes(deepTab)) switchTab(deepTab);
    }
    if (wakeEnabled) startRecognition();
  }

  async function loginWithPasskey() {
    const errEl = document.getElementById('auth-error');
    const btn = document.getElementById('passkey-login-btn');
    if (typeof window.PublicKeyCredential === 'undefined' || !navigator.credentials?.get) {
      if (errEl) errEl.textContent = 'WebAuthn biometric passkeys are unavailable in this browser.';
      return;
    }
    if (btn) btn.disabled = true;
    if (errEl) errEl.textContent = '';
    try {
      const beginRes = await fetch('/api/auth/passkey/begin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
        credentials: 'same-origin',
        body: JSON.stringify({}),
      });
      const beginData = await beginRes.json().catch(() => ({}));
      if (!beginRes.ok || !beginData?.options) {
        if (beginRes.status === 423) showAuthScreen({ panicLocked: true, error: beginData.detail || 'Panic lock active.' });
        else if (errEl) errEl.textContent = beginData.detail || 'No biometric passkey registered yet.';
        return;
      }
      const opts = beginData.options;
      const publicKey = {
        ...opts,
        challenge: b64urlToBuf(opts.challenge),
        allowCredentials: (opts.allowCredentials || []).map(c => ({ ...c, id: b64urlToBuf(c.id) })),
      };
      const cred = await navigator.credentials.get({ publicKey });
      if (!cred) {
        if (errEl) errEl.textContent = 'Biometric prompt cancelled.';
        return;
      }
      const verifyRes = await fetch('/api/auth/passkey/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
        credentials: 'same-origin',
        body: JSON.stringify({
          challengeId: beginData.challengeId,
          response: serializeAuthenticationCredential(cred),
        }),
      });
      const verifyData = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok) {
        if (verifyRes.status === 423) showAuthScreen({ panicLocked: true, error: verifyData.detail || 'Panic lock active.' });
        else if (errEl) errEl.textContent = verifyData.detail || 'Biometric unlock failed.';
        return;
      }
      await onAuthSucceeded(verifyData);
      showToast(`🔐 Unlocked with ${verifyData.label || 'Biometrics'}`);
    } catch (err) {
      if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') {
        if (errEl) errEl.textContent = 'Biometric unlock cancelled.';
      } else {
        if (errEl) errEl.textContent = 'Biometric passkey unlock unavailable on this origin.';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function submitPin() {
    const errEl = document.getElementById('auth-error');
    const pin = document.getElementById('pin-input').value.trim();
    const confirmPin = document.getElementById('setup-pin-confirm')?.value.trim() || '';
    const totpCode = document.getElementById('totp-input')?.value.trim() || '';
    const guestCode = document.getElementById('guest-code-input')?.value.trim() || '';
    const pairCode = document.getElementById('pair-code-input')?.value.trim() || '';
    const pairLabel = document.getElementById('pair-device-label')?.value.trim() || '';

    try {
      if (authSetupRequired) {
        if (pin.length < 6) { errEl.textContent = 'Passphrase must be at least 6 characters.'; return; }
        if (pin !== confirmPin) { errEl.textContent = 'Passphrases do not match.'; return; }
        const r = await fetch('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
          credentials: 'same-origin',
          body: JSON.stringify({ pin }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { errEl.textContent = d.detail || 'Could not configure passphrase.'; return; }
        errEl.textContent = '';
        await onAuthSucceeded(d);
        return;
      }

      if (authPairMode && !authPanicLocked) {
        if (!pairCode) { errEl.textContent = 'Enter your JRV-... pairing code.'; return; }
        const r = await fetch('/api/companion/pair/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
          credentials: 'same-origin',
          body: JSON.stringify({
            pair_code: pairCode,
            label: pairLabel || undefined,
            platform: detectCompanionPlatform(),
            device_id: getOrCreateCompanionDeviceId(),
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (r.status === 423) showAuthScreen({ panicLocked: true, error: d.detail || 'Panic lock active.' });
          else errEl.textContent = d.detail || 'Invalid or expired pairing code.';
          return;
        }
        errEl.textContent = '';
        pendingPairCodeFromUrl = '';
        await onAuthSucceeded(d);
        showToast('📱 Companion device paired & unlocked!');
        return;
      }

      if (authGuestMode && !authPanicLocked) {
        if (!guestCode) { errEl.textContent = 'Enter your guest passcode.'; return; }
        const r = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
          credentials: 'same-origin',
          body: JSON.stringify({ guest_code: guestCode }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { errEl.textContent = d.detail || 'Invalid or expired guest passcode.'; return; }
        errEl.textContent = '';
        await onAuthSucceeded(d);
        return;
      }

      if (!pin) { errEl.textContent = 'Enter your PIN or passphrase.'; return; }
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'JarvisHUD' },
        credentials: 'same-origin',
        body: JSON.stringify({ pin, totp_code: totpCode }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (d.totp_required) {
          authTotpEnabled = true;
          renderAuthOverlayState(d.detail || 'Enter your 6-digit 2FA code.');
          return;
        }
        errEl.textContent = d.detail || 'Invalid credentials.';
        return;
      }
      errEl.textContent = '';
      await onAuthSucceeded(d);
    } catch {
      errEl.textContent = 'Connection error.';
    }
  }

  async function bootAuth() {
    try {
      const r = await fetch('/api/auth/status', { credentials: 'same-origin' });
      const d = await r.json();
      authSetupRequired = Boolean(d.setup_required);
      authTotpEnabled = Boolean(d.totp_enabled);
      authPanicLocked = Boolean(d.panic_locked);
      authPasskeyEnabled = Boolean(d.passkey_enabled);

      if (authSetupRequired || authPanicLocked) {
        showAuthScreen({
          setupRequired: authSetupRequired,
          totpEnabled: authTotpEnabled,
          panicLocked: authPanicLocked,
          passkeyEnabled: authPasskeyEnabled,
        });
        return;
      }

      if (pendingPairCodeFromUrl) {
        authPairMode = true;
        authGuestMode = false;
        const pIn = document.getElementById('pair-code-input');
        if (pIn) pIn.value = pendingPairCodeFromUrl;
        showAuthScreen({
          setupRequired: false,
          totpEnabled: authTotpEnabled,
          panicLocked: false,
          passkeyEnabled: authPasskeyEnabled,
          error: '',
        });
        return;
      }

      const refreshed = await refreshAccessToken();
      if (refreshed) {
        authOverlay.style.display = 'none';
        await ensureAudioUnlocked(false);
        void prewarmGreetingBeforeReady(false);
        initWebSocket();
        refreshDashboard();
        if (authTrustLevel === 'owner') {
          requestBrowserLocation(false);
          void syncHudTelemetry();
          void fetchHudWeather(activeHudCity);
          void syncPushStatusUi();
          const deepTab = new URLSearchParams(window.location.search).get('tab');
          if (deepTab && TAB_ORDER.includes(deepTab)) switchTab(deepTab);
        }
        if (wakeEnabled) startRecognition();
      } else {
        showAuthScreen({
          setupRequired: false,
          totpEnabled: authTotpEnabled,
          panicLocked: authPanicLocked,
          passkeyEnabled: authPasskeyEnabled,
        });
      }
    } catch {
      showAuthScreen({ error: 'Unable to verify session status.' });
    }
  }

  function triggerTestAudio() {
    ensureAudioUnlocked(true).then(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'test_audio' }));
        showToast('Testing Gemini voice output...');
      } else if (backupVoiceEnabled) {
        speakBrowserFallback('Audio test from backup browser voice, Sir.', false, true);
      } else {
        setVoiceStatusChip('loading', '⏳ Voice loading');
        showToast('Connecting to Gemini voice server...', 'warn');
      }
    });
  }

  // Mobile Bottom Sheet
  const sheetHandle = document.getElementById('sheet-handle');
  let dragStartY = 0;
  sheetHandle.addEventListener('touchstart', (e) => { dragStartY = e.touches[0].clientY; }, { passive: true });
  sheetHandle.addEventListener('touchend', (e) => {
    const dy = e.changedTouches[0].clientY - dragStartY;
    const cur = sidebar.getAttribute('data-sheet');
    if (dy < -40) setSheetState('full');
    else if (dy > 50) setSheetState(cur === 'full' ? 'half' : 'closed');
  });
  document.getElementById('sheet-expand-btn').onclick = (e) => {
    e.stopPropagation();
    const cur = sidebar.getAttribute('data-sheet');
    setSheetState(cur === 'full' ? 'half' : 'full');
  };
  document.getElementById('sheet-close-btn').onclick = () => setSheetState('closed');

  // Theme
  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('jarvis_theme', next);
    const icon = next === 'dark' ? '☀️' : '🌙';
    document.getElementById('theme-toggle').textContent = icon;
    document.getElementById('mob-theme-toggle').textContent = icon;
  }
  const savedTheme = localStorage.getItem('jarvis_theme');
  if (savedTheme === 'light') { document.documentElement.dataset.theme = 'light'; document.getElementById('theme-toggle').textContent = '🌙'; document.getElementById('mob-theme-toggle').textContent = '🌙'; }
  document.getElementById('theme-toggle').onclick = toggleTheme;
  document.getElementById('mob-theme-toggle').onclick = toggleTheme;

  // Keep HUD widgets cleanly below #top-bar even if header wraps on narrow splits
  function syncTopBarClearance() {
    const tb = document.getElementById('top-bar');
    if (tb) {
      document.documentElement.style.setProperty('--topbar-h', `${tb.offsetTop + tb.offsetHeight}px`);
    }
  }
  syncTopBarClearance();
  if ('ResizeObserver' in window && document.getElementById('top-bar')) {
    new ResizeObserver(syncTopBarClearance).observe(document.getElementById('top-bar'));
  }
  window.addEventListener('resize', syncTopBarClearance);

  // Unified Tools & Settings Popover (Desktop + Mobile)
  const morePopover = document.getElementById('more-popover');
  document.getElementById('mobile-more-btn').onclick = (e) => { e.stopPropagation(); morePopover.classList.toggle('open'); };
  document.addEventListener('click', (e) => { if (!morePopover.contains(e.target)) morePopover.classList.remove('open'); });
  document.getElementById('mob-audio-call').onclick = () => { morePopover.classList.remove('open'); startCall('audio'); };
  document.getElementById('mob-video-call').onclick = () => { morePopover.classList.remove('open'); startCall('video'); };
  document.getElementById('mob-test-voice').onclick = () => { morePopover.classList.remove('open'); triggerTestAudio(); };
  if (mobStopBtn) mobStopBtn.onclick = () => { morePopover.classList.remove('open'); stopAllExecution('manual'); };
  if (btnKeySelect) btnKeySelect.onclick = () => openKeyModal();
  if (mobKeySelect) mobKeySelect.onclick = () => { morePopover.classList.remove('open'); openKeyModal(); };
  document.getElementById('btn-cmd-launcher')?.addEventListener('click', () => morePopover.classList.remove('open'));
  document.getElementById('btn-pc-agent')?.addEventListener('click', () => morePopover.classList.remove('open'));
  const rawSavedLang = localStorage.getItem('jarvis_lang_mode') || 'auto';
  const savedLang = rawSavedLang === 'mix' ? 'roman' : (['auto', 'en', 'roman', 'ur'].includes(rawSavedLang) ? rawSavedLang : 'auto');
  langMode.value = savedLang;
  mobLangMode.value = savedLang;
  localStorage.setItem('jarvis_lang_mode', savedLang);
  const applyLangPreference = (val) => {
    const norm = ['auto', 'en', 'roman', 'ur'].includes(val) ? val : 'auto';
    langMode.value = norm;
    mobLangMode.value = norm;
    localStorage.setItem('jarvis_lang_mode', norm);
    if (recognition) recognition.lang = norm === 'ur' ? 'ur-PK' : 'en-US';
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'set_language', language: norm }));
    }
    if (liveWs?.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify({ type: 'set_language', language: norm }));
    }
    const labelMap = { auto: 'Auto', en: 'English', roman: 'Roman Urdu', ur: 'Urdu' };
    showToast(`Language mode: ${labelMap[norm] || norm}`);
  };
  mobLangMode.onchange = () => applyLangPreference(mobLangMode.value);
  langMode.onchange = () => applyLangPreference(langMode.value);
  syncOutputModeUI(false);
  if (outputModeEl) outputModeEl.onchange = () => setOutputMode(outputModeEl.value, true);
  document.querySelectorAll('#pop-output-seg .output-seg-btn').forEach(btn => {
    btn.onclick = () => {
      morePopover.classList.remove('open');
      setOutputMode(btn.dataset.outputMode || 'voice_text', true);
    };
  });
  document.getElementById('chat-output-reset-btn')?.addEventListener('click', () => setOutputMode('voice_text', true));
  applyVoiceConfigClient(voiceConfig);

  async function saveVoiceConfigPatch(patch, toastMsg = '') {
    applyVoiceConfigClient(patch);
    clientGreetingCache.clear();
    try {
      await apiFetch('/api/voice/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
    } catch {}
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'set_voice_config', ...patch }));
    }
    void prewarmGreetingBeforeReady(true);
    if (toastMsg) showToast(toastMsg);
  }

  async function previewGeminiVoice(voiceName, language = 'en', btnEl = null) {
    await ensureAudioUnlocked(true);
    if (btnEl) { btnEl.disabled = true; }
    try {
      const r = await apiFetch('/api/voice/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voiceName, language }),
      });
      const d = await r.json();
      if (r.ok && d.audio_base64) {
        playAudioBase64(d.audio_base64, d.text || `Previewing ${voiceName}`, true, d.audio_mime || 'audio/wav', true, {
          source: 'gemini',
          voiceName: d.voice_name || voiceName,
          expectedVoice: voiceName,
          language: d.detected_language || language,
          latencyMs: d.tts_latency_ms || 0,
          note: 'Voice preview',
        });
      } else {
        setVoiceStatusChip('loading', '⏳ Voice loading');
        showToast(`Gemini preview unavailable for ${voiceName}`, 'warn');
      }
    } catch {
      setVoiceStatusChip('loading', '⏳ Voice loading');
      showToast('Voice preview failed', 'warn');
    } finally {
      if (btnEl) { btnEl.disabled = false; }
    }
  }

  if (voiceSelectEl) {
    voiceSelectEl.onchange = () => {
      const nextVoice = voiceSelectEl.value || 'Charon';
      void saveVoiceConfigPatch({ voiceName: nextVoice }, `Jarvis voice: ${nextVoice}`);
    };
  }
  if (voicePreviewBtn) {
    voicePreviewBtn.onclick = () => {
      const v = voiceSelectEl?.value || voiceConfig.voiceName || 'Charon';
      const lp = langMode.value === 'ur' || langMode.value === 'roman' ? 'ur' : 'en';
      void previewGeminiVoice(v, lp, voicePreviewBtn);
    };
  }
  if (perLangVoiceToggle) {
    perLangVoiceToggle.onchange = () => {
      const enabled = Boolean(perLangVoiceToggle.checked);
      void saveVoiceConfigPatch(
        {
          perLanguageVoiceEnabled: enabled,
          englishVoiceName: voiceEnSelectEl?.value || voiceConfig.voiceName,
          urduVoiceName: voiceUrSelectEl?.value || voiceConfig.voiceName,
        },
        enabled ? 'Per-language Gemini voice enabled' : 'Single Gemini voice enabled everywhere'
      );
    };
  }
  if (voiceEnSelectEl) {
    voiceEnSelectEl.onchange = () => {
      const nextEn = voiceEnSelectEl.value || 'Charon';
      void saveVoiceConfigPatch({ englishVoiceName: nextEn }, `English voice: ${nextEn}`);
    };
  }
  if (voiceUrSelectEl) {
    voiceUrSelectEl.onchange = () => {
      const nextUr = voiceUrSelectEl.value || 'Charon';
      void saveVoiceConfigPatch({ urduVoiceName: nextUr }, `Urdu/Roman voice: ${nextUr}`);
    };
  }
  if (voiceEnPreviewBtn) {
    voiceEnPreviewBtn.onclick = () => void previewGeminiVoice(voiceEnSelectEl?.value || voiceConfig.englishVoiceName || 'Charon', 'en', voiceEnPreviewBtn);
  }
  if (voiceUrPreviewBtn) {
    voiceUrPreviewBtn.onclick = () => void previewGeminiVoice(voiceUrSelectEl?.value || voiceConfig.urduVoiceName || 'Charon', 'ur', voiceUrPreviewBtn);
  }
  if (backupVoiceToggle) {
    backupVoiceToggle.checked = backupVoiceEnabled;
    backupVoiceToggle.onchange = () => {
      backupVoiceEnabled = Boolean(backupVoiceToggle.checked);
      localStorage.setItem('jarvis_backup_voice_enabled', backupVoiceEnabled ? 'true' : 'false');
      if (!backupVoiceEnabled) {
        if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch {} }
        setVoiceStatusChip('off');
      }
      showToast(backupVoiceEnabled ? 'Backup browser voice enabled' : 'Strict Gemini-only voice active');
    };
  }
  if (backupVoiceChip) {
    backupVoiceChip.onclick = () => {
      activeMindSubtab = 'issues';
      document.querySelectorAll('.subtab-btn[data-mind]').forEach(b => b.classList.toggle('active', b.dataset.mind === 'issues'));
      switchTab('memory', false);
    };
  }
  document.getElementById('mob-volume-slider').oninput = (e) => { masterVolume = parseFloat(e.target.value); syncVolumeSliders(); };

  // Core Events
  document.getElementById('pin-submit-btn').onclick = submitPin;
  document.getElementById('pin-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('setup-pin-confirm')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('totp-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('guest-code-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('pair-code-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('pair-device-label')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPin(); });
  document.getElementById('passkey-login-btn')?.addEventListener('click', () => void loginWithPasskey());
  document.getElementById('pair-mode-btn')?.addEventListener('click', () => {
    authPairMode = !authPairMode;
    authGuestMode = false;
    renderAuthOverlayState('');
  });
  document.getElementById('guest-mode-btn')?.addEventListener('click', () => {
    authGuestMode = !authGuestMode;
    authPairMode = false;
    renderAuthOverlayState('');
  });
  document.getElementById('btn-panic-lock')?.addEventListener('click', () => void triggerPanicLock());
  document.getElementById('mob-panic-lock')?.addEventListener('click', () => { morePopover.classList.remove('open'); void triggerPanicLock(); });
  document.getElementById('btn-logout-session')?.addEventListener('click', () => { morePopover.classList.remove('open'); void logoutSession(); });

  const handleAudioUnlockGesture = () => {
    playHudSfx('boot');
    void ensureAudioUnlocked(true);
  };
  audioPrompt.onclick = handleAudioUnlockGesture;
  audioPrompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleAudioUnlockGesture();
    }
  });

  document.getElementById('btn-test-voice').onclick = () => { morePopover.classList.remove('open'); triggerTestAudio(); };
  document.getElementById('btn-quick-wa').onclick = () => openQuickWhatsAppModal();
  document.getElementById('mob-wa-btn').onclick = () => openQuickWhatsAppModal();
  document.getElementById('chip-quick-wa').onclick = () => openQuickWhatsAppModal();

  document.querySelectorAll('.tab-btn').forEach(btn => btn.onclick = () => switchTab(btn.dataset.tab, false));
  document.querySelectorAll('.mob-nav-btn').forEach(btn => btn.onclick = () => switchTab(btn.dataset.tab, true));
  document.querySelectorAll('.subtab-btn[data-subtab]').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.subtab-btn[data-subtab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active'); activeTaskSubtab = btn.dataset.subtab; renderTasksPane();
    };
  });
  document.querySelectorAll('.subtab-btn[data-mind]').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.subtab-btn[data-mind]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active'); activeMindSubtab = btn.dataset.mind; renderMindPane();
    };
  });

  document.querySelectorAll('.chip[data-prompt]').forEach(ch => ch.onclick = () => sendUserMessage(ch.dataset.prompt));
  document.getElementById('clear-chat-btn').onclick = async () => {
    await apiFetch('/api/chat/clear', { method: 'POST' });
    chatMessages.innerHTML = '<div class="msg system">Chat cleared.</div>';
    activeJarvisBubble = null; activeSubtitleText = ''; lastPreviewSentence = '';
    setState('idle');
    showToast('Chat cleared');
  };

  sendBtn.onclick = () => { if (userInput.value.trim() || pendingImageBase64) { sendUserMessage(userInput.value); userInput.value = ''; } };
  userInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (userInput.value.trim() || pendingImageBase64)) { sendUserMessage(userInput.value); userInput.value = ''; } });
  mobSendBtn.onclick = () => { if (mobInput.value.trim() || pendingImageBase64) { sendUserMessage(mobInput.value); mobInput.value = ''; } };
  mobInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (mobInput.value.trim() || pendingImageBase64)) { sendUserMessage(mobInput.value); mobInput.value = ''; } });

  document.getElementById('img-input').onchange = (e) => {
    handleSelectedImageFile(e.target.files[0]);
    e.target.value = '';
  };
  document.getElementById('mob-img-input').onchange = (e) => {
    handleSelectedImageFile(e.target.files[0]);
    e.target.value = '';
  };
  document.getElementById('clear-image-btn').onclick = clearPendingImage;
  document.getElementById('mob-clear-img-btn').onclick = clearPendingImage;
  document.getElementById('webcam-stop-btn').onclick = () => {
    if (screenStream) stopScreenShare();
    else if (activeCallType === 'video') endCall();
  };
  document.getElementById('webcam-snap-btn').onclick = () => {
    const snap = captureVisualFrame(1280);
    if (!snap) { showToast('Visual feed warming up...'); return; }
    pendingImageBase64 = snap;
    sendUserMessage(screenStream ? "What's on my screen right now? Summarize clearly." : 'What do you see in my camera right now?');
  };
  document.getElementById('webcam-ocr-btn').onclick = () => {
    const snap = captureVisualFrame(1280);
    if (!snap) { showToast('Visual feed warming up...'); return; }
    pendingImageBase64 = snap;
    sendUserMessage('Read this document and extract all readable text cleanly.');
  };
  document.getElementById('webcam-debug-btn').onclick = () => {
    const snap = captureVisualFrame(1280);
    if (!snap) { showToast('Visual feed warming up...'); return; }
    pendingImageBase64 = snap;
    sendUserMessage('Debug this error or code on my screen and explain the exact fix.');
  };

  micBtn.onclick = toggleVoiceNote; mobMicBtn.onclick = toggleVoiceNote;
  const toggleWakeAlwaysOn = () => {
    wakeEnabled = !wakeEnabled;
    localStorage.setItem('jarvis_wake_always_on', wakeEnabled ? 'true' : 'false');
    if (wakeEnabled) micPermissionDenied = false;
    else deactivateConvWindow();
    updateWakeBadge();
    ensureAudioUnlocked();
    if (wakeEnabled) {
      startRecognition();
      showToast('Always-On "Jarvis" wake word active');
    } else {
      stopRecognition();
      showToast('Wake word listener paused');
    }
  };
  btnWake.onclick = toggleWakeAlwaysOn;
  if (mobWakeBtn) mobWakeBtn.onclick = () => { morePopover.classList.remove('open'); toggleWakeAlwaysOn(); };

  const toggleLiveVoiceMode = () => {
    liveVoiceEnabled = !liveVoiceEnabled;
    localStorage.setItem('jarvis_live_voice', liveVoiceEnabled ? 'true' : 'false');
    updateLiveVoiceBadge();
    showToast(liveVoiceEnabled ? '⚡ Gemini Live Voice enabled for calls' : 'Classic VAD Voice enabled (fallback mode)');
    if (activeCallType) {
      const currentType = activeCallType;
      endCall(false);
      setTimeout(() => void startCall(currentType), 180);
    }
  };
  if (btnLiveVoice) btnLiveVoice.onclick = toggleLiveVoiceMode;
  if (mobLiveVoice) mobLiveVoice.onclick = () => { morePopover.classList.remove('open'); toggleLiveVoiceMode(); };

  btnAudioCall.onclick = () => startCall('audio');
  btnVideoCall.onclick = () => startCall('video');
  if (btnScreenShare) btnScreenShare.onclick = () => void toggleScreenShare();
  if (mobScreenShare) mobScreenShare.onclick = () => { morePopover.classList.remove('open'); void toggleScreenShare(); };
  if (btnInterrupt) btnInterrupt.onclick = () => stopAllExecution('manual');
  if (thinkingStopBtn) thinkingStopBtn.onclick = () => stopAllExecution('manual');
  document.getElementById('volume-slider').oninput = (e) => { masterVolume = parseFloat(e.target.value); syncVolumeSliders(); };

  document.getElementById('push-toggle-btn')?.addEventListener('click', async () => {
    const sub = await getCurrentPushSubscription();
    if (sub) await unsubscribeFromWebPush();
    else await subscribeToWebPush(false);
  });
  document.getElementById('push-test-btn')?.addEventListener('click', () => void testPushNotification());
  document.getElementById('push-prefs-toggle-btn')?.addEventListener('click', () => {
    document.getElementById('push-prefs-panel')?.classList.toggle('open');
  });
  document.getElementById('save-push-prefs-btn')?.addEventListener('click', () => void savePushPreferences());

  document.getElementById('add-task-btn').onclick = async () => {
    const task = document.getElementById('new-task-text').value.trim(); if (!task) return;
    const whenText = document.getElementById('new-task-when')?.value.trim() || '';
    const dueTimeRaw = whenText || document.getElementById('new-task-time').value || null;
    const leadRaw = document.getElementById('new-task-lead')?.value || 'default';
    const priority = document.getElementById('new-task-priority')?.value || 'normal';
    const body = {
      task,
      due_time: dueTimeRaw,
      recurrence: document.getElementById('new-task-rec').value,
      priority,
    };
    if (leadRaw !== 'default') body.remind_before_mins = Number(leadRaw);
    const r = await apiFetch('/api/todos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      showToast(d.detail || 'Could not schedule task', 'error');
      return;
    }
    document.getElementById('new-task-text').value = '';
    document.getElementById('new-task-time').value = '';
    if (document.getElementById('new-task-when')) document.getElementById('new-task-when').value = '';
    showToast(d.message || 'Task scheduled'); refreshDashboard();
  };

  function resetContactForm() {
    editingContactKey = null;
    document.getElementById('contact-form-title').textContent = 'Directory & Socials';
    ['c-name','c-phone','c-email','c-ig','c-fb','c-tt','c-tw','c-li'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('contact-form-fields').style.display = 'none';
  }
  document.getElementById('toggle-contact-form-btn').onclick = () => {
    const f = document.getElementById('contact-form-fields');
    f.style.display = f.style.display === 'none' ? 'flex' : 'none';
  };
  document.getElementById('cancel-contact-edit-btn').onclick = resetContactForm;
  document.getElementById('contact-search').oninput = renderContactsList;

  document.getElementById('save-contact-btn').onclick = async () => {
    const name = document.getElementById('c-name').value.trim(); if (!name) return;
    const payload = {
      name, phone: document.getElementById('c-phone').value.trim(), email: document.getElementById('c-email').value.trim(),
      instagram: document.getElementById('c-ig').value.trim(), facebook: document.getElementById('c-fb').value.trim(),
      tiktok: document.getElementById('c-tt').value.trim(), twitter: document.getElementById('c-tw').value.trim(),
      linkedin: document.getElementById('c-li').value.trim(),
    };
    if (editingContactKey) {
      await apiFetch(`/api/contacts/${encodeURIComponent(editingContactKey)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      showToast('Contact updated');
    } else {
      await apiFetch('/api/contacts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      showToast('Contact saved');
    }
    resetContactForm(); refreshDashboard();
  };

  document.getElementById('vcf-upload').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    const form = new FormData(); form.append('file', file);
    const r = await apiFetch('/api/contacts/import', { method: 'POST', body: form });
    const d = await r.json(); showToast(d.message || 'Contacts imported'); refreshDashboard();
  };

  // Enterprise Command Launcher & Excel Workbook Studio
  const cmdModal = document.getElementById('cmd-modal');
  const excelModal = document.getElementById('excel-modal');

  async function generateQuickExcelPreset(presetName) {
    showToast(`📊 Generating ${presetName} Excel (.xlsx)...`);
    try {
      const r = await apiFetch('/api/files/excel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: presetName }),
      });
      const d = await r.json();
      if (r.ok && d.file) {
        handleCreatedFile(d.file, true);
        showToast(d.message || 'Excel file ready!');
      } else {
        showToast(d.detail || 'Could not generate Excel file');
      }
    } catch {
      showToast('Excel creation failed');
    }
  }

  const openCmdModal = () => cmdModal.classList.add('open');
  document.getElementById('btn-cmd-launcher').onclick = openCmdModal;
  document.getElementById('mob-cmd-launcher').onclick = () => { morePopover.classList.remove('open'); openCmdModal(); };
  document.getElementById('cmd-close-btn').onclick = () => cmdModal.classList.remove('open');
  cmdModal.onclick = (e) => { if (e.target === cmdModal) cmdModal.classList.remove('open'); };

  // Local PC Desktop Agent Modal & Controls
  const pcAgentModal = document.getElementById('pc-agent-modal');
  const btnPcAgent = document.getElementById('btn-pc-agent');
  const mobPcAgent = document.getElementById('mob-pc-agent');

  function updatePcAgentBadge(connected, agent = null) {
    if (btnPcAgent) {
      btnPcAgent.classList.toggle('active', connected);
      btnPcAgent.textContent = connected ? `🖥️ ${agent?.deviceName || 'PC: ON'}` : '🖥️ PC: OFF';
    }
    if (mobPcAgent) {
      mobPcAgent.classList.toggle('active', connected);
      mobPcAgent.textContent = connected ? '🖥️ PC: ON' : '🖥️ PC';
    }
  }

  async function refreshPcAgentModal() {
    try {
      const r = await apiFetch('/api/desktop/status');
      if (!r.ok) return;
      const d = await r.json();
      updatePcAgentBadge(Boolean(d.connected), d.agent);

      const box = document.getElementById('pc-status-box');
      box.textContent = '';
      const dot = document.createElement('strong');
      dot.style.color = d.connected ? '#34d399' : '#f87171';
      dot.textContent = d.connected
        ? `● ONLINE — ${d.agent?.deviceName || 'PC'} (${d.agent?.platform || 'desktop'}/${d.agent?.arch || ''})`
        : '○ OFFLINE — Run desktop-agent/jarvis-agent.mjs on your PC to enable real local control';
      box.appendChild(dot);

      const pendBox = document.getElementById('pc-pending-box');
      const pendText = document.getElementById('pc-pending-text');
      if (d.pending_desktop_action) {
        pendBox.style.display = 'flex';
        pendText.textContent = d.pending_desktop_action.description || 'Pending sensitive PC action';
        pendBox.dataset.actionId = String(d.pending_desktop_action.id);
      } else {
        pendBox.style.display = 'none';
      }

      const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const cmdStr = `node desktop-agent/jarvis-agent.mjs --url "${wsProto}//${location.host}/ws/agent" --token "REDACTED (click Reveal Token)"`;
      document.getElementById('pc-connect-cmd').textContent = cmdStr;

      const auditBox = document.getElementById('pc-audit-list');
      auditBox.textContent = '';
      if (!(d.audit || []).length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:11px;color:var(--text-muted);';
        empty.textContent = 'No PC commands recorded yet.';
        auditBox.appendChild(empty);
      } else {
        (d.audit || []).slice(0, 20).forEach(entry => {
          const row = document.createElement('div');
          row.style.cssText = 'padding:6px 8px;border-radius:8px;background:rgba(255,255,255,0.04);font-size:11px;display:flex;flex-direction:column;gap:2px;';
          const top = document.createElement('div');
          top.style.cssText = 'display:flex;justify-content:space-between;gap:6px;';
          const actEl = document.createElement('strong');
          actEl.textContent = `${entry.action} [${entry.permissionLevel}]`;
          const stEl = document.createElement('span');
          stEl.style.color = entry.status === 'executed' ? '#34d399' : entry.status === 'pending_confirmation' ? '#fcd34d' : '#f87171';
          stEl.textContent = entry.status.toUpperCase();
          top.append(actEl, stEl);
          const sub = document.createElement('div');
          sub.style.cssText = 'color:var(--text-muted);font-size:10px;';
          sub.textContent = `${entry.timestamp} • ${entry.resultSummary}`;
          row.append(top, sub);
          auditBox.appendChild(row);
        });
      }
    } catch {
      showToast('Could not fetch PC Agent status');
    }
  }

  function openPcAgentModal() {
    pcAgentModal.classList.add('open');
    void refreshPcAgentModal();
  }

  async function runPcQuickAction(action, payload = {}) {
    try {
      const r = await apiFetch('/api/desktop/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, payload }),
      });
      const d = await r.json();
      const outEl = document.getElementById('pc-cmd-output');
      const shotEl = document.getElementById('pc-shot-preview');
      if (d.screenshot_base64) {
        shotEl.src = `data:${d.mime_type || 'image/png'};base64,${d.screenshot_base64}`;
        shotEl.style.display = 'block';
      }
      outEl.style.display = 'block';
      outEl.textContent = d.message || d.output || JSON.stringify(d);
      showToast(d.message || d.status);
      void refreshPcAgentModal();
    } catch {
      showToast('PC command failed');
    }
  }

  if (btnPcAgent) btnPcAgent.onclick = openPcAgentModal;
  if (mobPcAgent) mobPcAgent.onclick = () => { morePopover.classList.remove('open'); openPcAgentModal(); };
  document.getElementById('pc-close-btn').onclick = () => pcAgentModal.classList.remove('open');
  pcAgentModal.onclick = (e) => { if (e.target === pcAgentModal) pcAgentModal.classList.remove('open'); };
  document.getElementById('pc-refresh-btn').onclick = () => void refreshPcAgentModal();
  document.getElementById('pc-reveal-token-btn').onclick = async () => {
    try {
      const r = await apiFetch('/api/desktop/reveal-token', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.connect_token) { showToast(d.detail || 'Could not reveal agent token'); return; }
      const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      document.getElementById('pc-connect-cmd').textContent =
        `node desktop-agent/jarvis-agent.mjs --url "${wsProto}//${location.host}/ws/agent" --token "${d.connect_token}"`;
      showToast('Agent pairing token revealed (audit logged)');
    } catch {
      showToast('Failed to reveal agent token');
    }
  };
  document.getElementById('pc-copy-cmd-btn').onclick = async () => {
    const cmd = document.getElementById('pc-connect-cmd').textContent || '';
    if (cmd.includes('REDACTED')) { showToast('Click "Reveal Token" first to copy pairing command.'); return; }
    try { await navigator.clipboard.writeText(cmd); showToast('Copied connect command!'); } catch { showToast('Select & copy the command text'); }
  };
  document.getElementById('pc-act-shot').onclick = () => void runPcQuickAction('screenshot');
  document.getElementById('pc-act-clip').onclick = () => void runPcQuickAction('clipboard_get');
  document.getElementById('pc-act-docs').onclick = () => void runPcQuickAction('list_dir', { folder: 'documents' });
  document.getElementById('pc-act-voldown').onclick = () => void runPcQuickAction('set_volume', { mode: 'down' });
  document.getElementById('pc-act-volup').onclick = () => void runPcQuickAction('set_volume', { mode: 'up' });
  document.getElementById('pc-act-mute').onclick = () => void runPcQuickAction('set_volume', { mode: 'mute' });
  document.getElementById('pc-act-openapp').onclick = () => {
    const app = document.getElementById('pc-app-input').value.trim();
    if (!app) return;
    void runPcQuickAction('open_app', { app });
  };
  document.getElementById('pc-confirm-yes').onclick = async () => {
    const id = Number(document.getElementById('pc-pending-box').dataset.actionId);
    if (!id) return;
    await apiFetch('/api/desktop/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action_id: id, confirm: true }) });
    void refreshPcAgentModal();
  };
  document.getElementById('pc-confirm-no').onclick = async () => {
    const id = Number(document.getElementById('pc-pending-box').dataset.actionId);
    if (!id) return;
    await apiFetch('/api/desktop/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action_id: id, confirm: false }) });
    void refreshPcAgentModal();
  };

  document.getElementById('chip-new-excel').onclick = () => excelModal.classList.add('open');
  document.getElementById('excel-close-btn').onclick = () => excelModal.classList.remove('open');
  excelModal.onclick = (e) => { if (e.target === excelModal) excelModal.classList.remove('open'); };

  // Vision & Screen Awareness Cortex Modal
  const visionModal = document.getElementById('vision-modal');
  function openVisionModal() {
    visionModal.classList.add('open');
  }
  const mobVisionBtn = document.getElementById('mob-vision-btn');
  if (mobVisionBtn) mobVisionBtn.onclick = () => { morePopover.classList.remove('open'); openVisionModal(); };
  document.getElementById('vis-close-btn').onclick = () => visionModal.classList.remove('open');
  visionModal.onclick = (e) => { if (e.target === visionModal) visionModal.classList.remove('open'); };
  document.getElementById('vis-src-screen').onclick = () => void toggleScreenShare();
  document.getElementById('vis-src-cam').onclick = () => void startCall('video');
  document.getElementById('vis-file-input').onchange = (e) => {
    const f = e.target.files[0];
    if (f) handleSelectedImageFile(f);
    e.target.value = '';
  };

  async function runVisionCortexAnalysis(mode, forcePcScreenshot = false) {
    await ensureAudioUnlocked();
    const promptInput = document.getElementById('vis-prompt').value.trim();
    const defaultPrompts = {
      screen_summary: "What's on my screen right now? Summarize the active apps and key details.",
      ocr: 'Read this document and extract all readable text accurately.',
      debug: 'Debug this error or code visible here and give the exact fix.',
      objects: 'Identify the objects, devices, or UI items visible here.',
    };
    const prompt = promptInput || defaultPrompts[mode] || 'Analyze what is visible.';
    const frame = forcePcScreenshot ? null : (pendingImageBase64 || captureVisualFrame(1280));
    const usePcSource = forcePcScreenshot || !frame;

    const resBox = document.getElementById('vis-result-box');
    const extWrap = document.getElementById('vis-extracted-wrap');
    const extPre = document.getElementById('vis-extracted-text');
    const thumbEl = document.getElementById('vis-thumb-preview');
    resBox.style.display = 'block';
    resBox.textContent = 'Analyzing with Gemini Vision...';
    extWrap.style.display = 'none';
    setState('thinking');

    try {
      const selectedLang = langMode.value || 'auto';
      const r = await apiFetch('/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_base64: frame || '',
          source: usePcSource ? 'pc_screenshot' : 'browser',
          mode,
          prompt,
          language: selectedLang,
          tts: shouldSpeakOutput(),
        }),
      });
      const d = await r.json();
      if (!r.ok) {
        resBox.textContent = d.detail || 'Could not analyze visual input. Share your screen, paste/upload an image, or connect your PC Agent.';
        setState('idle');
        return;
      }
      if (d.screenshot_base64) {
        thumbEl.src = `data:${d.mime_type || 'image/png'};base64,${d.screenshot_base64}`;
        thumbEl.style.display = 'block';
      } else if (frame) {
        thumbEl.src = frame;
        thumbEl.style.display = 'block';
      }
      resBox.textContent = d.reply || 'Done.';
      if (d.extracted_text) {
        extPre.textContent = d.extracted_text;
        extWrap.style.display = 'flex';
      }
      clearPendingImage();
      if (shouldShowAssistantText()) {
        addChatBubble('jarvis', d.reply, null, null, null, d.extracted_text || null, d.detected_mode || mode, prompt);
      } else {
        recordLiveTranscript('jarvis', d.reply);
      }
      if (d.audio_base64 && shouldSpeakOutput()) {
        playAudioBase64(d.audio_base64, d.reply, true, d.audio_mime || 'audio/wav', false, {
          source: d.tts_source || 'gemini',
          voiceName: d.voice_name,
          expectedVoice: d.voice_name,
          language: d.detected_language || selectedLang,
          latencyMs: d.tts_latency_ms || 0,
        });
      } else {
        setState('idle');
        if (shouldSpeakOutput()) {
          speakBrowserFallback(d.reply, false, false, {
            expectedVoice: d.voice_name,
            language: d.detected_language || selectedLang,
            latencyMs: d.tts_latency_ms || 0,
            wasTtsFailure: Boolean(d.tts_failed),
          });
        }
      }
    } catch {
      resBox.textContent = 'Vision analysis request failed.';
      transitionError('Vision analysis request failed.');
    }
  }

  document.getElementById('vis-src-pc').onclick = () => void runVisionCortexAnalysis('screen_summary', true);
  document.querySelectorAll('[data-vis-mode]').forEach(btn => {
    btn.onclick = () => void runVisionCortexAnalysis(btn.dataset.visMode || 'screen_summary', false);
  });
  document.getElementById('vis-copy-ocr-btn').onclick = async () => {
    const txt = document.getElementById('vis-extracted-text').textContent || '';
    if (!txt) return;
    try { await navigator.clipboard.writeText(txt); showToast('Copied OCR / code text!'); } catch { showToast('Copy failed'); }
  };

  // Ctrl+V Paste-to-Vision support anywhere in the HUD
  document.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          handleSelectedImageFile(file);
          showToast('📋 Screenshot pasted — ask Jarvis or click OCR / Debug!');
          break;
        }
      }
    }
  });

  // Phase 5: Proactive Intelligence, Google Workspace (Calendar, Gmail, Drive) & Multi-Step Agent
  const proactiveModal = document.getElementById('proactive-modal');

  function syncWorkspaceTokenToSockets() {
    const payload = JSON.stringify({ type: 'set_workspace_token', token: googleAccessToken || '' });
    try { if (ws?.readyState === WebSocket.OPEN) ws.send(payload); } catch {}
    try { if (liveWs?.readyState === WebSocket.OPEN) liveWs.send(payload); } catch {}
  }

  function updateWorkspaceAuthUI() {
    const badge = document.getElementById('ws-user-badge');
    const signInBtn = document.getElementById('btn-google-signin');
    const logoutBtn = document.getElementById('btn-google-logout');
    if (googleAccessToken) {
      badge.textContent = workspaceUserEmail ? `Connected: ${workspaceUserEmail}` : 'Google Workspace Connected';
      badge.style.color = '#10b981';
      signInBtn.style.display = 'none';
      logoutBtn.style.display = 'inline-block';
    } else {
      badge.textContent = workspaceUserEmail ? `Re-auth needed (${workspaceUserEmail})` : 'Not connected';
      badge.style.color = 'var(--text-muted)';
      signInBtn.style.display = 'inline-flex';
      logoutBtn.style.display = 'none';
    }
  }

  async function ensureFirebaseWorkspaceAuth() {
    if (firebaseAuth) return firebaseAuth;
    const res = await apiFetch('/api/workspace/config');
    if (!res.ok) throw new Error('Workspace config unavailable');
    workspaceConfig = await res.json();
    firebaseApp = initializeApp(workspaceConfig);
    firebaseAuth = getAuth(firebaseApp);
    onAuthStateChanged(firebaseAuth, (user) => {
      if (!user) {
        googleAccessToken = null;
        workspaceUserEmail = null;
        syncWorkspaceTokenToSockets();
      } else {
        workspaceUserEmail = user.email || user.displayName || 'Google Account';
      }
      updateWorkspaceAuthUI();
    });
    return firebaseAuth;
  }

  async function signInGoogleWorkspace() {
    try {
      const auth = await ensureFirebaseWorkspaceAuth();
      const provider = new GoogleAuthProvider();
      const scopes = Array.isArray(workspaceConfig?.scopes)
        ? workspaceConfig.scopes
        : [
            'https://www.googleapis.com/auth/calendar.events',
            'https://www.googleapis.com/auth/gmail.readonly',
            'https://www.googleapis.com/auth/drive.readonly',
          ];
      scopes.forEach(s => provider.addScope(s));
      provider.setCustomParameters({ prompt: 'consent' });
      const result = await signInWithPopup(auth, provider);
      const cred = GoogleAuthProvider.credentialFromResult(result);
      googleAccessToken = cred?.accessToken || null;
      workspaceUserEmail = result.user?.email || result.user?.displayName || 'Google Account';
      syncWorkspaceTokenToSockets();
      updateWorkspaceAuthUI();
      if (googleAccessToken) {
        showToast('✅ Google Workspace connected!');
        void loadWorkspaceCalendar();
      } else {
        showToast('Signed in, but no OAuth access token was returned.');
      }
    } catch (err) {
      showToast(`Google sign-in failed: ${err?.message || 'Cancelled'}`);
    }
  }

  async function logoutGoogleWorkspace() {
    googleAccessToken = null;
    workspaceUserEmail = null;
    pendingWorkspaceConfirm = null;
    document.getElementById('ws-confirm-box').style.display = 'none';
    syncWorkspaceTokenToSockets();
    updateWorkspaceAuthUI();
    if (firebaseAuth) {
      try { await signOut(firebaseAuth); } catch {}
    }
    showToast('Signed out from Google Workspace');
  }

  function showWorkspaceConfirm(description, onConfirmFn) {
    pendingWorkspaceConfirm = onConfirmFn;
    document.getElementById('ws-confirm-text').textContent = description;
    document.getElementById('ws-confirm-box').style.display = 'flex';
  }

  async function loadWorkspaceCalendar() {
    const listEl = document.getElementById('ws-cal-list');
    listEl.textContent = 'Loading upcoming events...';
    try {
      const r = await apiFetch('/api/workspace/calendar?days=14');
      const d = await r.json();
      listEl.textContent = '';
      if (d.status === 'auth_required') {
        const msg = document.createElement('div');
        msg.style.fontSize = '12px';
        msg.style.color = 'var(--text-muted)';
        msg.textContent = d.message || 'Sign in with Google above to view your Calendar.';
        listEl.appendChild(msg);
        return;
      }
      const events = Array.isArray(d.events) ? d.events : [];
      if (!events.length) {
        const empty = document.createElement('div');
        empty.style.fontSize = '12px';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = d.message || 'No upcoming events found.';
        listEl.appendChild(empty);
        return;
      }
      events.forEach(ev => {
        const row = document.createElement('div');
        row.className = 'ws-item-row';
        const meta = document.createElement('div');
        meta.className = 'ws-item-meta';
        const title = document.createElement('strong');
        title.textContent = ev.summary || '(Untitled Event)';
        const sub = document.createElement('span');
        sub.textContent = `${String(ev.start || '').slice(0, 16).replace('T', ' ')}${ev.location ? ' • ' + ev.location : ''}`;
        meta.append(title, sub);
        const actions = document.createElement('div');
        actions.style.display = 'flex';
        actions.style.gap = '4px';
        if (ev.htmlLink) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'small-btn';
          openBtn.textContent = '↗';
          openBtn.onclick = () => openRawUrl(ev.htmlLink);
          actions.appendChild(openBtn);
        }
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'small-btn danger';
        delBtn.textContent = '🗑';
        delBtn.onclick = () => {
          showWorkspaceConfirm(`Delete Google Calendar event "${ev.summary}" (${ev.start})?`, async () => {
            const dr = await apiFetch(`/api/workspace/calendar/${encodeURIComponent(ev.id)}?confirmed=true`, { method: 'DELETE' });
            const dd = await dr.json();
            showToast(dd.message || 'Event updated');
            void loadWorkspaceCalendar();
          });
        };
        actions.appendChild(delBtn);
        row.append(meta, actions);
        listEl.appendChild(row);
      });
    } catch {
      listEl.textContent = 'Failed to load calendar events.';
    }
  }

  async function loadWorkspaceGmail() {
    const q = document.getElementById('ws-gmail-q').value.trim();
    const sumEl = document.getElementById('ws-gmail-summary');
    const listEl = document.getElementById('ws-gmail-list');
    sumEl.style.display = 'none';
    listEl.textContent = 'Fetching & summarizing Gmail...';
    try {
      const qs = q ? `?q=${encodeURIComponent(q)}&max=6` : '?max=6';
      const r = await apiFetch(`/api/workspace/gmail${qs}`);
      const d = await r.json();
      listEl.textContent = '';
      if (d.summary || d.message) {
        sumEl.textContent = d.summary || d.message;
        sumEl.style.display = 'block';
      }
      (d.messages || []).forEach(m => {
        const row = document.createElement('div');
        row.className = 'ws-item-row';
        const meta = document.createElement('div');
        meta.className = 'ws-item-meta';
        const subj = document.createElement('strong');
        subj.textContent = `${m.unread ? '● ' : ''}${m.subject || '(No Subject)'}`;
        const from = document.createElement('span');
        from.textContent = `${m.from || ''} — ${m.snippet || ''}`;
        meta.append(subj, from);
        row.appendChild(meta);
        listEl.appendChild(row);
      });
    } catch {
      listEl.textContent = 'Could not read Gmail.';
    }
  }

  async function loadWorkspaceDrive(fileId = null) {
    const q = document.getElementById('ws-drive-q').value.trim();
    const listEl = document.getElementById('ws-drive-list');
    listEl.textContent = fileId ? 'Reading Drive file...' : 'Searching Google Drive...';
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (fileId) params.set('fileId', fileId);
      const r = await apiFetch(`/api/workspace/drive?${params.toString()}`);
      const d = await r.json();
      listEl.textContent = '';
      if (fileId && d.file) {
        const card = document.createElement('div');
        card.className = 'ws-item-row';
        const meta = document.createElement('div');
        meta.className = 'ws-item-meta';
        const name = document.createElement('strong');
        name.textContent = d.file.name || 'Drive File';
        const summary = document.createElement('span');
        summary.textContent = d.message || d.content_preview || '';
        meta.append(name, summary);
        card.appendChild(meta);
        if (d.open_url) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'small-btn';
          btn.textContent = 'Open ↗';
          btn.onclick = () => openRawUrl(d.open_url);
          card.appendChild(btn);
        }
        listEl.appendChild(card);
        return;
      }
      const files = Array.isArray(d.files) ? d.files : [];
      if (!files.length) {
        listEl.textContent = d.message || 'No matching files found.';
        return;
      }
      files.forEach(f => {
        const row = document.createElement('div');
        row.className = 'ws-item-row';
        const meta = document.createElement('div');
        meta.className = 'ws-item-meta';
        const name = document.createElement('strong');
        name.textContent = f.name || 'Untitled';
        const sub = document.createElement('span');
        sub.textContent = `${f.mimeType || ''} • ${String(f.modifiedTime || '').slice(0, 10)}`;
        meta.append(name, sub);
        const btns = document.createElement('div');
        btns.style.display = 'flex';
        btns.style.gap = '4px';
        const readBtn = document.createElement('button');
        readBtn.type = 'button';
        readBtn.className = 'small-btn';
        readBtn.textContent = 'Summarize';
        readBtn.onclick = () => void loadWorkspaceDrive(f.id);
        btns.appendChild(readBtn);
        if (f.webViewLink) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'small-btn';
          openBtn.textContent = '↗';
          openBtn.onclick = () => openRawUrl(f.webViewLink);
          btns.appendChild(openBtn);
        }
        row.append(meta, btns);
        listEl.appendChild(row);
      });
    } catch {
      listEl.textContent = 'Could not access Google Drive.';
    }
  }

  function renderAgentPlanRun(run) {
    if (!run) return;
    const liveBox = document.getElementById('agent-plan-live');
    if (!liveBox) return;
    liveBox.textContent = '';

    const hdr = document.createElement('div');
    hdr.style.fontWeight = '700';
    hdr.style.color = 'var(--text-primary)';
    hdr.textContent = `[${String(run.stage || run.status || 'plan').toUpperCase()}] ${run.goal || ''}`;
    liveBox.appendChild(hdr);

    const steps = Array.isArray(run.steps) ? run.steps : [];
    steps.forEach((st, idx) => {
      const row = document.createElement('div');
      row.className = `plan-step ${st.status || 'pending'}`;
      const meta = document.createElement('div');
      meta.className = 'ws-item-meta';
      const title = document.createElement('strong');
      title.textContent = `${idx + 1}. ${st.tool_name || st.description || 'Step'}`;
      const detail = document.createElement('span');
      detail.textContent = `${st.description || ''}${st.result_summary ? ' → ' + st.result_summary : ''}`;
      meta.append(title, detail);
      const pill = document.createElement('span');
      pill.className = 'vw-pill';
      pill.textContent = String(st.status || 'pending').toUpperCase();
      row.append(meta, pill);
      liveBox.appendChild(row);
    });

    if (run.final_report) {
      const rep = document.createElement('div');
      rep.style.padding = '8px 10px';
      rep.style.borderRadius = '9px';
      rep.style.background = 'rgba(16,185,129,0.12)';
      rep.style.color = 'var(--text-primary)';
      rep.textContent = `Report: ${run.final_report}`;
      liveBox.appendChild(rep);
    }
  }

  async function refreshProactiveInsights() {
    try {
      const r = await apiFetch('/api/proactive/insights');
      if (!r.ok) return;
      const d = await r.json();

      const insBox = document.getElementById('pro-insights-list');
      insBox.textContent = '';
      const suggestions = d.patterns?.suggestions || [];
      if (!suggestions.length) {
        const empty = document.createElement('div');
        empty.style.fontSize = '12px';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = 'No urgent nudges right now — Jarvis is monitoring schedules quietly.';
        insBox.appendChild(empty);
      } else {
        suggestions.forEach(s => {
          const card = document.createElement('div');
          card.className = 'insight-card';
          const meta = document.createElement('div');
          meta.className = 'ws-item-meta';
          const title = document.createElement('strong');
          title.textContent = s.title || 'Insight';
          const body = document.createElement('span');
          body.textContent = s.reason || '';
          meta.append(title, body);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'small-btn';
          btn.textContent = 'Act ▶';
          btn.onclick = () => {
            proactiveModal.classList.remove('open');
            switchTab('chat');
            if (s.suggested_prompt) void sendUserMessage(s.suggested_prompt);
          };
          card.append(meta, btn);
          insBox.appendChild(card);
        });
      }

      const monBox = document.getElementById('mon-list');
      monBox.textContent = '';
      const monitors = Array.isArray(d.monitors) ? d.monitors : [];
      if (!monitors.length) {
        const empty = document.createElement('div');
        empty.style.fontSize = '12px';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = 'No active watchers yet. Add one above to track news, URLs, or weather.';
        monBox.appendChild(empty);
      } else {
        monitors.forEach(m => {
          const row = document.createElement('div');
          row.className = 'mon-row';
          const meta = document.createElement('div');
          meta.className = 'ws-item-meta';
          const title = document.createElement('strong');
          title.textContent = `${m.label} (${String(m.kind || '').toUpperCase()})`;
          const sub = document.createElement('span');
          sub.textContent = `${m.target} • every ${m.interval_mins}m${m.last_summary ? ' • ' + m.last_summary : ''}`;
          meta.append(title, sub);
          const btns = document.createElement('div');
          btns.style.display = 'flex';
          btns.style.gap = '4px';
          const chk = document.createElement('button');
          chk.type = 'button';
          chk.className = 'small-btn';
          chk.textContent = 'Check';
          chk.onclick = async () => {
            const cr = await apiFetch(`/api/monitors/${m.id}/check`, { method: 'POST' });
            const cd = await cr.json();
            showToast(cd.message || 'Watcher checked');
            void refreshProactiveInsights();
          };
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'small-btn danger';
          del.textContent = '✕';
          del.onclick = async () => {
            await apiFetch(`/api/monitors/${m.id}`, { method: 'DELETE' });
            void refreshProactiveInsights();
          };
          btns.append(chk, del);
          row.append(meta, btns);
          monBox.appendChild(row);
        });
      }

      const histBox = document.getElementById('agent-plan-history');
      histBox.textContent = '';
      const plans = Array.isArray(d.agent_plans) ? d.agent_plans : [];
      if (plans.length && document.getElementById('agent-plan-live').textContent === 'No active run yet.') {
        renderAgentPlanRun(plans[0]);
      }
      plans.slice(0, 5).forEach(p => {
        const row = document.createElement('div');
        row.className = 'ws-item-row';
        const meta = document.createElement('div');
        meta.className = 'ws-item-meta';
        const t = document.createElement('strong');
        t.textContent = p.goal || 'Agent Run';
        const s = document.createElement('span');
        s.textContent = `${String(p.status || '').toUpperCase()} • ${p.final_report || ''}`;
        meta.append(t, s);
        row.appendChild(meta);
        histBox.appendChild(row);
      });
    } catch {}
  }

  function openProactiveModal(defaultTab = 'ws') {
    proactiveModal.classList.add('open');
    document.querySelectorAll('.pro-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.proTab === defaultTab));
    document.querySelectorAll('.pro-pane').forEach(p => p.classList.toggle('active', p.id === `pro-pane-${defaultTab}`));
    updateWorkspaceAuthUI();
    void refreshProactiveInsights();
  }

  document.getElementById('btn-proactive-hub')?.addEventListener('click', () => openProactiveModal('ws'));
  document.getElementById('mob-proactive-hub')?.addEventListener('click', () => { morePopover.classList.remove('open'); openProactiveModal('ws'); });
  document.getElementById('pro-close-btn').onclick = () => proactiveModal.classList.remove('open');
  proactiveModal.onclick = (e) => { if (e.target === proactiveModal) proactiveModal.classList.remove('open'); };
  document.querySelectorAll('.pro-tab-btn').forEach(btn => {
    btn.onclick = () => openProactiveModal(btn.dataset.proTab);
  });

  document.getElementById('btn-google-signin').onclick = () => void signInGoogleWorkspace();
  document.getElementById('btn-google-logout').onclick = () => void logoutGoogleWorkspace();
  document.getElementById('ws-cal-load-btn').onclick = () => void loadWorkspaceCalendar();
  document.getElementById('ws-gmail-btn').onclick = () => void loadWorkspaceGmail();
  document.getElementById('ws-drive-btn').onclick = () => void loadWorkspaceDrive();
  document.getElementById('ws-confirm-no').onclick = () => {
    pendingWorkspaceConfirm = null;
    document.getElementById('ws-confirm-box').style.display = 'none';
  };
  document.getElementById('ws-confirm-yes').onclick = async () => {
    const fn = pendingWorkspaceConfirm;
    pendingWorkspaceConfirm = null;
    document.getElementById('ws-confirm-box').style.display = 'none';
    if (typeof fn === 'function') await fn();
  };

  document.getElementById('ws-cal-add-btn').onclick = () => {
    const summary = document.getElementById('ws-cal-title').value.trim();
    const startVal = document.getElementById('ws-cal-start').value;
    if (!summary || !startVal) {
      showToast('Enter an event title and date/time first');
      return;
    }
    const startIso = new Date(startVal).toISOString();
    showWorkspaceConfirm(`Create Google Calendar event "${summary}" at ${startVal.replace('T', ' ')}?`, async () => {
      const r = await apiFetch('/api/workspace/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary, start_iso: startIso, confirmed: true }),
      });
      const d = await r.json();
      showToast(d.message || 'Calendar event processed');
      if (d.status === 'success') {
        document.getElementById('ws-cal-title').value = '';
        void loadWorkspaceCalendar();
      }
    });
  };

  document.getElementById('pro-insights-btn').onclick = () => void refreshProactiveInsights();
  document.getElementById('pro-briefing-btn').onclick = async () => {
    showToast('Compiling proactive briefing...');
    try {
      const r = await apiFetch('/api/proactive/briefing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tts: shouldSpeakOutput() }),
      });
      const d = await r.json();
      if (d.message) {
        if (shouldShowAssistantText()) addChatBubble('jarvis', `☀️ ${d.message}`, null, null, null, null, null, 'Give me my proactive briefing');
        else recordLiveTranscript('jarvis', `☀️ ${d.message}`);
        if (shouldSpeakOutput()) {
          if (d.audio_base64) {
            playAudioBase64(d.audio_base64, d.message, true, d.audio_mime || 'audio/wav', false, {
              source: d.tts_source || 'gemini',
              voiceName: d.voice_name,
              expectedVoice: d.voice_name,
              language: d.detected_language || 'en',
              latencyMs: d.tts_latency_ms || 0,
            });
          } else if (d.tts_failed) {
            speakBrowserFallback(d.message, false, false, {
              expectedVoice: d.voice_name,
              language: d.detected_language || 'en',
              wasTtsFailure: true,
            });
          }
        }
      }
    } catch {
      showToast('Failed to generate briefing');
    }
  };

  document.getElementById('mon-add-form').onsubmit = async (e) => {
    e.preventDefault();
    const label = document.getElementById('mon-label').value.trim();
    const kind = document.getElementById('mon-kind').value;
    const target = document.getElementById('mon-target').value.trim();
    const interval_mins = Number(document.getElementById('mon-interval').value) || 30;
    if (!label || !target) return;
    const r = await apiFetch('/api/monitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, kind, target, interval_mins }),
    });
    const d = await r.json();
    showToast(d.message || 'Watcher created');
    document.getElementById('mon-label').value = '';
    document.getElementById('mon-target').value = '';
    void refreshProactiveInsights();
  };

  document.getElementById('agent-preset-btn').onclick = () => {
    const cityTxt = isKnownLocCity(resolvedLocationCtx?.city)
      ? `${resolvedLocationCtx.city} weather`
      : 'local weather';
    document.getElementById('agent-goal-input').value =
      `Check my pending tasks, inspect ${cityTxt}, and summarize recent technology news.`;
  };

  document.getElementById('agent-plan-form').onsubmit = async (e) => {
    e.preventDefault();
    const goal = document.getElementById('agent-goal-input').value.trim();
    if (!goal) return;
    const runBtn = document.getElementById('agent-run-btn');
    runBtn.disabled = true;
    runBtn.textContent = 'Planning & Executing...';
    try {
      const r = await apiFetch('/api/agent/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal, tts: shouldSpeakOutput() }),
      });
      const d = await r.json();
      if (d.run) renderAgentPlanRun(d.run);
      if (d.message) {
        if (shouldShowAssistantText()) addChatBubble('jarvis', `🤖 ${d.message}`);
        else recordLiveTranscript('jarvis', `🤖 ${d.message}`);
        if (shouldSpeakOutput()) {
          if (d.audio_base64) {
            playAudioBase64(d.audio_base64, d.message, true, d.audio_mime || 'audio/wav', false, {
              source: d.tts_source || 'gemini',
              voiceName: d.voice_name,
              expectedVoice: d.voice_name,
              language: d.detected_language || 'en',
              latencyMs: d.tts_latency_ms || 0,
            });
          } else if (d.tts_failed) {
            speakBrowserFallback(d.message, false, false, {
              expectedVoice: d.voice_name,
              language: d.detected_language || 'en',
              wasTtsFailure: true,
            });
          }
        }
      }
      void refreshProactiveInsights();
    } catch {
      showToast('Agent plan execution failed');
    } finally {
      runBtn.disabled = false;
      runBtn.textContent = '🚀 Launch Autonomous Plan';
    }
  };

  document.querySelectorAll('[data-cmd]').forEach(btn => {
    btn.onclick = () => {
      cmdModal.classList.remove('open');
      const cmd = btn.dataset.cmd;
      if (cmd === 'excel') excelModal.classList.add('open');
      else if (cmd === 'vision') openVisionModal();
      else if (cmd === 'proactive') openProactiveModal('ws');
      else if (cmd === 'pc_agent') openPcAgentModal();
      else if (cmd === 'export_tasks') generateQuickExcelPreset('tasks');
      else if (cmd === 'whatsapp') openPlatformClient('whatsapp');
      else if (cmd === 'briefing') { switchTab('chat'); sendUserMessage('Give me my morning briefing'); }
      else if (cmd === 'auto_skill') triggerAutoLearnSkill();
      else if (cmd === 'companion') openCompanionModal();
      else if (cmd === 'office') {
        activeMindSubtab = 'journal';
        document.querySelectorAll('.subtab-btn[data-mind]').forEach(b => b.classList.toggle('active', b.dataset.mind === 'journal'));
        switchTab('memory');
      }
    };
  });

  document.getElementById('excel-builder-form').onsubmit = async (e) => {
    e.preventDefault();
    const filename = document.getElementById('xl-filename').value.trim() || 'Jarvis_Workbook';
    const sheet_name = document.getElementById('xl-sheet').value.trim() || 'Summary';
    const title = document.getElementById('xl-title').value.trim() || filename;
    const headers = document.getElementById('xl-headers').value.split(',').map(s => s.trim()).filter(Boolean);
    const rawLines = document.getElementById('xl-rows').value.split('\n').map(l => l.trim()).filter(Boolean);
    const rows = rawLines.map(line => line.split(',').map(cell => cell.trim()));
    try {
      const r = await apiFetch('/api/files/excel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, sheet_name, title, headers, rows }),
      });
      const d = await r.json();
      if (r.ok && d.file) {
        excelModal.classList.remove('open');
        handleCreatedFile(d.file, true);
        showToast(d.message || 'Excel file ready!');
      } else {
        showToast(d.detail || 'Could not generate workbook');
      }
    } catch {
      showToast('Failed to build Excel workbook');
    }
  };

  document.querySelectorAll('[data-platform-open]').forEach(btn => {
    btn.onclick = () => openPlatformClient(btn.dataset.platformOpen);
  });

  document.getElementById('soc-send-btn').onclick = () => {
    const contact = document.getElementById('soc-contact').value.trim();
    const platform = document.getElementById('soc-platform').value;
    const msg = document.getElementById('soc-msg').value.trim();
    if (!contact || !msg) return;
    if (platform === 'whatsapp') {
      const phone = resolvePhoneFromInput(contact);
      if (phone) {
        const enc = encodeURIComponent(msg);
        const webUrl = IS_MOBILE ? `https://wa.me/${phone}?text=${enc}` : `https://web.whatsapp.com/send?phone=${phone}&text=${enc}`;
        const nativeUrl = IS_MOBILE ? `whatsapp://send?phone=${phone}&text=${enc}` : null;
        openExternalOrNative(webUrl, nativeUrl);
        document.getElementById('soc-msg').value = '';
        showToast(IS_MOBILE ? 'Opening WhatsApp app...' : 'Opening WhatsApp Web in Chrome...');
        return;
      }
    }
    sendUserMessage(`Send message to ${contact} on ${platform}: ${msg}`);
    document.getElementById('soc-msg').value = '';
    switchTab('chat');
  };

  // Phase 6: HUD Deck, FX Mode, Synthesized SFX & Map Controls
  const toggleSfx = () => {
    sfxEnabled = !sfxEnabled;
    localStorage.setItem('jarvis_hud_sfx', sfxEnabled ? 'true' : 'false');
    syncSfxButtons();
    if (sfxEnabled) playHudSfx('click');
    showToast(sfxEnabled ? 'HUD sound effects enabled' : 'HUD sound effects muted');
  };
  document.getElementById('btn-sfx-toggle')?.addEventListener('click', toggleSfx);
  document.getElementById('mob-sfx-toggle')?.addEventListener('click', () => { morePopover.classList.remove('open'); toggleSfx(); });
  document.getElementById('hud-sfx-btn')?.addEventListener('click', toggleSfx);

  document.getElementById('btn-hud-deck')?.addEventListener('click', () => toggleHudDeck());
  document.getElementById('mob-hud-deck')?.addEventListener('click', () => { morePopover.classList.remove('open'); toggleHudDeck(true); });
  document.getElementById('hud-deck-close-btn')?.addEventListener('click', () => toggleHudDeck(false));
  document.getElementById('hud-refresh-btn')?.addEventListener('click', () => {
    playHudSfx('click');
    refreshDashboard();
    void syncHudTelemetry();
    void fetchHudWeather(activeHudCity);
  });
  document.getElementById('hud-wx-refresh-btn')?.addEventListener('click', () => {
    playHudSfx('click');
    void fetchHudWeather(activeHudCity);
  });
  document.getElementById('hud-open-tasks-btn')?.addEventListener('click', () => {
    toggleHudDeck(false);
    switchTab('tasks');
  });
  document.getElementById('hud-transcript-clear-btn')?.addEventListener('click', () => {
    liveTranscriptLog.length = 0;
    renderHudTranscriptFeed();
  });
  const cycleHudFxMode = () => {
    const order = ['auto', 'full', 'lite'];
    const next = order[(order.indexOf(hudFxPref) + 1) % order.length];
    applyHudFxMode(next);
    buildHoloParticles();
    playHudSfx('click');
    showToast(`HUD FX: ${next.toUpperCase()} (${hudFxEffective.toUpperCase()})`);
  };
  document.getElementById('hud-fx-cycle-btn')?.addEventListener('click', cycleHudFxMode);
  document.getElementById('hud-perf-readout')?.addEventListener('click', cycleHudFxMode);
  document.getElementById('hud-alert-toggle-btn')?.addEventListener('click', () => {
    clearTimeout(alertResetTimer);
    if (currentState === 'alert') {
      setState('idle');
    } else {
      setState('alert');
      playHudSfx('alert');
      showToast('⚠️ Alert Mode Active (Crimson HUD Test)');
      alertResetTimer = setTimeout(() => { if (currentState === 'alert') setState('idle'); }, 4500);
    }
  });
  document.getElementById('hud-key-probe-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('hud-key-probe-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Probing...'; }
    try {
      const r = await apiFetch('/api/keys/probe', { method: 'POST' });
      const d = await r.json();
      if (d?.status) {
        if (!latestDash) latestDash = {};
        latestDash.key_status = d.status;
        updateActiveKeyBadge(d.status);
        renderHudDeckWidgets();
      }
      showToast(d?.message || 'Key probe finished');
    } catch {
      showToast('Key probe failed');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Auto-Find'; }
    }
  });

  document.getElementById('hud-manual-loc-clear')?.addEventListener('click', () => {
    playHudSfx('click');
    void clearManualLocationOverride();
  });
  document.getElementById('hud-enable-loc-btn')?.addEventListener('click', () => {
    if (!('geolocation' in navigator)) {
      handleGeolocationFailure({ message: 'Geolocation unsupported by browser' }, true);
      return;
    }
    try { localStorage.setItem('jarvis_geo_asked', '1'); } catch {}
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        playHudSfx('click');
        acceptBrowserCoords(pos);
        startGeoWatchIfNeeded();
      },
      (err) => {
        playHudSfx('click');
        handleGeolocationFailure(err, true);
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
    );
  });

  document.querySelectorAll('#hud-map-nodes .map-city-node').forEach(node => {
    node.addEventListener('click', () => {
      const city = node.dataset.city || '';
      const coords = node.dataset.coords || city;
      const coordEl = document.getElementById('hud-map-coords');
      if (coordEl) coordEl.textContent = coords;
      playHudSfx('click');
      void fetchHudWeather(city);
    });
  });
  document.querySelectorAll('[data-hud-city]').forEach(btn => {
    btn.addEventListener('click', () => {
      const city = btn.dataset.hudCity || '';
      const matchNode = city ? document.querySelector(`#hud-map-nodes .map-city-node[data-city="${city}"]`) : null;
      const coordEl = document.getElementById('hud-map-coords');
      if (coordEl) coordEl.textContent = matchNode?.dataset?.coords || (city ? `${city.toUpperCase()} SECTOR` : 'AUTO SECTOR');
      playHudSfx('click');
      void fetchHudWeather(city);
    });
  });

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault();
      ensureAudioUnlocked();
      switchTab('chat');
      (window.innerWidth < 1024 ? mobInput : userInput).focus();
    } else if (e.altKey && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      openQuickWhatsAppModal();
    } else if (e.altKey && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      toggleHudDeck();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdModal();
    }
  });


  // PWA Install, Offline Indicator & Secure Mobile Companion Hub
  const offlineBanner = document.getElementById('offline-banner');
  const companionModal = document.getElementById('companion-modal');

  function updateOfflineBanner() {
    if (!offlineBanner) return;
    offlineBanner.style.display = navigator.onLine === false ? 'block' : 'none';
  }
  window.addEventListener('online', () => { updateOfflineBanner(); if (isAuthed) refreshDashboard(); });
  window.addEventListener('offline', updateOfflineBanner);
  updateOfflineBanner();

  function syncPwaInstallUi() {
    const standalone = isPwaStandalone();
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    const popInstallBtn = document.getElementById('btn-install-pwa');
    const compInstallBtn = document.getElementById('comp-install-btn');
    const iosHint = document.getElementById('comp-ios-hint');
    const canInstall = !standalone && Boolean(deferredInstallPrompt);
    if (popInstallBtn) popInstallBtn.style.display = canInstall ? 'inline-flex' : 'none';
    if (compInstallBtn) compInstallBtn.style.display = canInstall ? 'inline-flex' : 'none';
    if (iosHint) iosHint.style.display = (!standalone && isIos && !canInstall) ? 'block' : 'none';
  }

  async function triggerPwaInstall() {
    if (!deferredInstallPrompt) {
      if (/iPhone|iPad|iPod/i.test(navigator.userAgent || '') && !isPwaStandalone()) {
        showToast('On iPhone/iPad Safari, tap Share → Add to Home Screen');
      } else {
        showToast('Install prompt not ready or app already installed.');
      }
      return;
    }
    try {
      await deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        deferredInstallPrompt = null;
        showToast('📲 Installing J.A.R.V.I.S Mobile Companion...');
      }
    } catch {}
    syncPwaInstallUi();
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    syncPwaInstallUi();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    syncPwaInstallUi();
    showToast('📲 J.A.R.V.I.S Companion installed!');
  });
  syncPwaInstallUi();

  function renderCompanionModalState(data) {
    companionStateCache = data;
    const statusEl = document.getElementById('comp-current-status');
    const devList = document.getElementById('comp-devices-list');
    const pkList = document.getElementById('comp-passkeys-list');
    const lockPcBtn = document.getElementById('comp-lock-pc-btn');
    const curDevId = data.current_device_id || getOrCreateCompanionDeviceId();
    const standalone = isPwaStandalone();

    if (statusEl) {
      statusEl.textContent = `Current Device ID: ${curDevId} • Platform: ${detectCompanionPlatform().toUpperCase()} • Mode: ${standalone ? 'Installed PWA' : 'Mobile/Desktop Browser'} • PC Agent: ${data.pc_connected ? 'CONNECTED' : 'OFFLINE'}`;
    }
    if (lockPcBtn) {
      lockPcBtn.disabled = !data.pc_connected;
      lockPcBtn.textContent = data.pc_connected ? '🖥️ Disconnect PC Agent' : '🖥️ PC Agent Offline';
    }

    if (pkList) {
      pkList.textContent = '';
      const creds = data.passkeys?.credentials || [];
      if (!creds.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:11px;color:var(--text-muted);';
        empty.textContent = 'No biometric passkeys enrolled yet.';
        pkList.appendChild(empty);
      } else {
        creds.forEach((c) => {
          const row = document.createElement('div');
          row.className = 'companion-dev-row';
          const info = document.createElement('div');
          const title = document.createElement('strong');
          title.textContent = `🔐 ${c.label || 'Biometric Passkey'}`;
          const meta = document.createElement('div');
          meta.style.cssText = 'font-size:10px;color:var(--text-muted);font-family:var(--font-mono);';
          meta.textContent = `Device: ${c.deviceId || '--'} • Added ${String(c.createdAt || '').slice(0, 10)}${c.lastUsedAt ? ' • Last used ' + String(c.lastUsedAt).slice(0, 16).replace('T', ' ') : ''}`;
          info.append(title, meta);
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'small-btn danger';
          delBtn.textContent = 'Remove';
          delBtn.onclick = async () => {
            const res = await apiFetch(`/api/companion/passkeys/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
            if (res.ok) {
              showToast('Passkey removed');
              void refreshCompanionModal();
            } else {
              showToast('Could not remove passkey', 'error');
            }
          };
          row.append(info, delBtn);
          pkList.appendChild(row);
        });
      }
    }

    if (devList) {
      devList.textContent = '';
      const devs = data.devices || [];
      if (!devs.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:11px;color:var(--text-muted);';
        empty.textContent = 'No companion devices registered yet. Pair a phone or click Register This Device.';
        devList.appendChild(empty);
      } else {
        devs.forEach((dev) => {
          const row = document.createElement('div');
          row.className = 'companion-dev-row';
          const info = document.createElement('div');
          info.style.minWidth = '0';
          const top = document.createElement('div');
          top.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
          const nameEl = document.createElement('strong');
          nameEl.textContent = dev.label || dev.deviceId;
          top.appendChild(nameEl);
          if (dev.deviceId === curDevId) {
            const curB = document.createElement('span');
            curB.className = 'companion-badge';
            curB.textContent = 'THIS DEVICE';
            top.appendChild(curB);
          }
          if (dev.biometricEnabled) {
            const bioB = document.createElement('span');
            bioB.className = 'companion-badge bio';
            bioB.textContent = `PASSKEY (${dev.passkeyCount || 1})`;
            top.appendChild(bioB);
          }
          if (dev.revokedAt) {
            const revB = document.createElement('span');
            revB.className = 'companion-badge revoked';
            revB.textContent = 'REVOKED';
            top.appendChild(revB);
          }
          const meta = document.createElement('div');
          meta.style.cssText = 'font-size:10px;color:var(--text-muted);font-family:var(--font-mono);';
          meta.textContent = `${String(dev.platform || 'unknown').toUpperCase()} • ${dev.activeSessions || 0} active session(s) • Seen ${String(dev.lastSeenAt || '').slice(0, 16).replace('T', ' ')}`;
          info.append(top, meta);
          row.appendChild(info);
          if (!dev.revokedAt) {
            const revBtn = document.createElement('button');
            revBtn.type = 'button';
            revBtn.className = 'small-btn danger';
            revBtn.textContent = 'Revoke';
            revBtn.onclick = async () => {
              const r = await apiFetch(`/api/companion/devices/${encodeURIComponent(dev.deviceId)}/revoke`, { method: 'POST' });
              const d = await r.json().catch(() => ({}));
              if (r.ok) {
                showToast(`Revoked ${dev.label || dev.deviceId}`);
                void refreshCompanionModal();
              } else {
                showToast(d.detail || 'Could not revoke device', 'error');
              }
            };
            row.appendChild(revBtn);
          }
          devList.appendChild(row);
        });
      }
    }
  }

  async function refreshCompanionModal() {
    if (authTrustLevel !== 'owner') return;
    syncPwaInstallUi();
    try {
      const r = await apiFetch('/api/companion/devices');
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        showToast(d.detail || 'Owner permission required', 'warn');
        return;
      }
      const data = await r.json();
      authPasskeyEnabled = Boolean(data.passkeys?.enabled);
      renderCompanionModalState(data);
    } catch {
      showToast('Failed to load Mobile Companion status', 'error');
    }
  }

  function openCompanionModal() {
    if (authTrustLevel !== 'owner') {
      showToast('Owner verification required for Mobile Companion settings.', 'warn');
      return;
    }
    if (!companionModal) return;
    companionModal.classList.add('open');
    void refreshCompanionModal();
  }

  async function generateCompanionPairQr() {
    const labelHint = document.getElementById('comp-pair-label')?.value.trim() || '';
    const box = document.getElementById('comp-pair-result');
    const qrImg = document.getElementById('comp-pair-qr');
    const codeEl = document.getElementById('comp-pair-code-val');
    const expEl = document.getElementById('comp-pair-expiry');
    try {
      const r = await apiFetch('/api/companion/pair/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label_hint: labelHint || undefined }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.pair_code) {
        showToast(d.detail || 'Could not generate pairing QR', 'error');
        return;
      }
      if (qrImg && d.qr_data_url) qrImg.src = d.qr_data_url;
      if (codeEl) codeEl.textContent = d.pair_code;
      if (box) {
        box.style.display = 'flex';
        box.dataset.pairCode = d.pair_code;
        box.dataset.pairUrl = d.pair_url || '';
      }
      clearInterval(companionPairTimer);
      const tick = () => {
        const rem = Math.max(0, Math.floor((Number(d.expires_at || 0) - Date.now()) / 1000));
        if (expEl) {
          const mm = String(Math.floor(rem / 60)).padStart(2, '0');
          const ss = String(rem % 60).padStart(2, '0');
          expEl.textContent = rem > 0 ? `Single-use • Expires in ${mm}:${ss}` : 'Pairing code expired — generate a new one';
        }
        if (rem <= 0) clearInterval(companionPairTimer);
      };
      tick();
      companionPairTimer = setInterval(tick, 1000);
      showToast('📷 Pairing QR generated (valid 3 min)');
    } catch {
      showToast('Failed to generate pairing QR', 'error');
    }
  }

  async function enrollPasskeyOnDevice() {
    if (typeof window.PublicKeyCredential === 'undefined' || !navigator.credentials?.create) {
      showToast('Biometric passkeys are not supported in this browser.', 'warn');
      return;
    }
    const label = document.getElementById('comp-passkey-label')?.value.trim() || `${detectCompanionPlatform().toUpperCase()} Biometrics`;
    const btn = document.getElementById('comp-passkey-enroll-btn');
    if (btn) btn.disabled = true;
    try {
      const optRes = await apiFetch('/api/companion/passkey/register-options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label,
          device_id: getOrCreateCompanionDeviceId(),
          platform: detectCompanionPlatform(),
        }),
      });
      const optData = await optRes.json().catch(() => ({}));
      if (!optRes.ok || !optData?.options) {
        showToast(optData.detail || 'Could not start biometric enrollment', 'error');
        return;
      }
      const opts = optData.options;
      const publicKey = {
        ...opts,
        challenge: b64urlToBuf(opts.challenge),
        user: { ...opts.user, id: b64urlToBuf(opts.user.id) },
        excludeCredentials: (opts.excludeCredentials || []).map(c => ({ ...c, id: b64urlToBuf(c.id) })),
      };
      const cred = await navigator.credentials.create({ publicKey });
      if (!cred) {
        showToast('Biometric enrollment cancelled', 'warn');
        return;
      }
      const verRes = await apiFetch('/api/companion/passkey/register-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: optData.challengeId,
          response: serializeRegistrationCredential(cred),
          platform: detectCompanionPlatform(),
        }),
      });
      const verData = await verRes.json().catch(() => ({}));
      if (!verRes.ok) {
        showToast(verData.detail || 'Biometric verification failed', 'error');
        return;
      }
      authPasskeyEnabled = true;
      showToast(`🔐 Enrolled biometric passkey: ${verData.passkey?.label || label}`);
      void refreshCompanionModal();
    } catch (err) {
      if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') {
        showToast('Biometric enrollment cancelled', 'warn');
      } else {
        showToast('Biometric passkey requires HTTPS (or localhost)', 'warn');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function launchSafeCompanionApp(appKey) {
    const targets = {
      whatsapp: { url: IS_MOBILE ? 'https://wa.me/' : 'https://web.whatsapp.com/', native: IS_MOBILE ? 'whatsapp://send' : null },
      maps: { url: 'https://maps.google.com/', native: IS_MOBILE ? 'geo:0,0?q=' : null },
      youtube: { url: IS_MOBILE ? 'https://m.youtube.com/' : 'https://www.youtube.com/', native: IS_MOBILE ? 'vnd.youtube://' : null },
      gmail: { url: 'https://mail.google.com/', native: IS_MOBILE ? 'mailto:' : null },
    }[appKey];
    if (!targets) return;
    try {
      const r = await apiFetch('/api/companion/safe-launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targets.url, native_url: targets.native || undefined }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.safe) {
        showToast(d.detail || '🛡️ Blocked by Jarvis Financial App Shield', 'error');
        return;
      }
      openExternalOrNative(d.url, d.native_url || null);
    } catch {
      showToast('Safe launch check failed', 'error');
    }
  }

  document.getElementById('btn-companion-hub')?.addEventListener('click', () => { morePopover.classList.remove('open'); openCompanionModal(); });
  document.getElementById('btn-install-pwa')?.addEventListener('click', () => { morePopover.classList.remove('open'); void triggerPwaInstall(); });
  document.getElementById('comp-install-btn')?.addEventListener('click', () => void triggerPwaInstall());
  document.getElementById('comp-close-btn')?.addEventListener('click', () => companionModal?.classList.remove('open'));
  companionModal?.addEventListener('click', (e) => { if (e.target === companionModal) companionModal.classList.remove('open'); });
  document.getElementById('comp-refresh-btn')?.addEventListener('click', () => void refreshCompanionModal());
  document.getElementById('comp-register-current-btn')?.addEventListener('click', async () => {
    const label = document.getElementById('comp-current-label')?.value.trim() || undefined;
    const r = await apiFetch('/api/companion/devices/register-current', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label,
        platform: detectCompanionPlatform(),
        device_id: getOrCreateCompanionDeviceId(),
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.token) {
      authToken = d.token;
      if (d.device_id) authDeviceId = d.device_id;
      scheduleAuthRefresh(d.expires_in || 900);
      showToast('📱 Current device registered');
      void refreshCompanionModal();
    } else {
      showToast(d.detail || 'Could not register device', 'error');
    }
  });
  document.getElementById('comp-pair-create-btn')?.addEventListener('click', () => void generateCompanionPairQr());
  document.getElementById('comp-copy-code-btn')?.addEventListener('click', async () => {
    const code = document.getElementById('comp-pair-result')?.dataset.pairCode || '';
    if (!code) return;
    try { await navigator.clipboard.writeText(code); showToast('Copied pairing code!'); } catch { showToast('Copy the code shown above'); }
  });
  document.getElementById('comp-copy-link-btn')?.addEventListener('click', async () => {
    const url = document.getElementById('comp-pair-result')?.dataset.pairUrl || '';
    if (!url) return;
    try { await navigator.clipboard.writeText(url); showToast('Copied single-use pair link!'); } catch { showToast('Copy failed'); }
  });
  document.getElementById('comp-passkey-enroll-btn')?.addEventListener('click', () => void enrollPasskeyOnDevice());
  document.querySelectorAll('[data-safe-launch]').forEach((btn) => {
    btn.addEventListener('click', () => void launchSafeCompanionApp(btn.dataset.safeLaunch));
  });
  document.getElementById('comp-lock-pc-btn')?.addEventListener('click', async () => {
    const r = await apiFetch('/api/companion/remote-lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'pc' }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      updatePcAgentBadge(false, null);
      showToast(d.pc_disconnected ? '🖥️ PC Desktop Agent disconnected remotely' : '🖥️ PC Agent already offline');
      void refreshCompanionModal();
    }
  });
  document.getElementById('comp-lock-all-btn')?.addEventListener('click', async () => {
    await apiFetch('/api/companion/remote-lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'all' }),
    }).catch(() => {});
    companionModal?.classList.remove('open');
    try { ws?.close(); } catch {}
    try { liveWs?.close(); } catch {}
    showAuthScreen({ panicLocked: true, error: 'Global Panic Lock activated. All devices & PC locked.' });
  });

  // Service Worker registration with immediate update activation + "Updated, reload" toast
  let swUpdateNotified = false;
  function notifySwUpdateAvailable(verLabel = '') {
    if (swUpdateNotified) return;
    swUpdateNotified = true;
    showToast(
      verLabel ? `✨ Updated (${verLabel}) — reload to apply` : '✨ Updated — reload to apply latest HUD',
      'info',
      { label: 'Reload', onClick: () => window.location.reload() }
    );
  }
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker
      .register(`/face/sw.js?v=${encodeURIComponent(clientBuildVersion)}`, { scope: '/', updateViaCache: 'none' })
      .then((reg) => {
        swControllerStatus = reg.active ? 'active' : reg.installing ? 'installing' : 'registered';
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              swControllerStatus = 'updated';
              try { nw.postMessage({ type: 'SKIP_WAITING' }); } catch {}
              notifySwUpdateAvailable();
            }
          });
        });
        void reg.update().catch(() => {});
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) void reg.update().catch(() => {});
        });
      })
      .catch(() => { swControllerStatus = 'unavailable'; });

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      swControllerStatus = 'active';
      if (hadController) notifySwUpdateAvailable();
    });
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data?.type === 'SW_UPDATED') {
        swControllerStatus = 'active';
        if (hadController || (ev.data.version && ev.data.version !== clientBuildVersion)) {
          notifySwUpdateAvailable(ev.data.version);
        }
      } else if (ev.data?.type === 'REMINDER_SYNC') {
        if (ev.data.action === 'done') showToast('✓ Reminder completed from notification');
        else if (ev.data.action === 'snooze_10') showToast('⏰ Reminder snoozed +10m');
        else if (ev.data.action === 'snooze_60') showToast('💤 Reminder snoozed +1h');
        if (isAuthed) refreshDashboard();
      } else if (ev.data?.type === 'NAVIGATE_TAB') {
        if (isAuthed && ev.data.tab && TAB_ORDER.includes(ev.data.tab)) {
          switchTab(ev.data.tab);
        }
      } else if (ev.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') {
        if (isAuthed && authTrustLevel === 'owner') void subscribeToWebPush(true);
      }
    });
  }

  applyHudFxMode(hudFxPref);
  syncSfxButtons();
  runBootSequence();
  updateWakeBadge();
  updateLiveVoiceBadge();
  updateVoiceStatusLabel();
  initScene();
  initRecognition();
  bootAuth();
  animate();
