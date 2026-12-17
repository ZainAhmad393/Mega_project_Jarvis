// Shared Voice Consistency Guard, Dev Assertion & On-Screen Debug Badge (last 50 entries)
export const ALLOWED_VOICE_SOURCES = new Set(['gemini-tts', 'gemini-live']);
export const DEFAULT_GEMINI_VOICE = 'Charon';

export function normalizeClientVoiceSource(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'gemini-live' || s === 'live') return 'gemini-live';
  if (s === 'gemini-tts' || s === 'gemini') return 'gemini-tts';
  return s || 'unknown';
}

export class VoiceGuard {
  constructor(opts = {}) {
    this.isDevMode = Boolean(opts.isDevMode);
    this.buildVersion = String(opts.buildVersion || 'dev');
    this.voiceConfig = {
      provider: 'gemini',
      voiceName: String(opts.voiceName || DEFAULT_GEMINI_VOICE),
      model: String(opts.ttsModel || 'gemini-3.8-flash-lite-tts'),
      liveModel: String(opts.liveModel || 'gemini-4-live'),
    };
    this.maxEntries = 50;
    this.entries = [];
    this.anomalyCount = 0;
    this.expanded = false;
    this.audioUnlocked = false;
    this.swStatus = 'unknown';
    this.lastLiveMeta = {
      model: this.voiceConfig.liveModel,
      voiceName: this.voiceConfig.voiceName,
      key: 'auto',
      language: 'auto',
    };
    this.onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
  }

  getVoiceConfig() {
    return { ...this.voiceConfig };
  }

  setVoiceConfig(patch = {}) {
    if (typeof patch.voiceName === 'string' && patch.voiceName.trim()) {
      this.voiceConfig.voiceName = patch.voiceName.trim();
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      this.voiceConfig.model = patch.model.trim();
    }
    if (typeof patch.liveModel === 'string' && patch.liveModel.trim()) {
      this.voiceConfig.liveModel = patch.liveModel.trim();
    }
    this.renderBadge();
    return this.getVoiceConfig();
  }

  setBuildVersion(ver) {
    if (ver) this.buildVersion = String(ver);
    this.renderBadge();
  }

  setRuntimeStatus({ audioUnlocked, swStatus } = {}) {
    if (typeof audioUnlocked === 'boolean') this.audioUnlocked = audioUnlocked;
    if (typeof swStatus === 'string') this.swStatus = swStatus;
    this.renderBadge();
  }

  setLiveMeta(meta = {}) {
    this.lastLiveMeta = {
      model: String(meta.model || this.voiceConfig.liveModel),
      voiceName: String(meta.voiceName || this.voiceConfig.voiceName),
      key: String(meta.key || meta.activeKey || this.lastLiveMeta.key || 'auto'),
      language: String(meta.language || this.lastLiveMeta.language || 'auto'),
    };
    this.renderBadge();
  }

  /**
   * Validates any attempted audio playback.
   * Throws an Error in dev mode if audio comes from outside gemini-tts / gemini-live
   * or does not match the configured voiceName.
   */
  assertAudioPipeline(entry = {}) {
    const source = normalizeClientVoiceSource(entry.source);
    const voiceName = String(entry.voiceName || '');
    const expectedVoice = String(entry.expectedVoice || this.voiceConfig.voiceName || DEFAULT_GEMINI_VOICE);
    const badSource = !ALLOWED_VOICE_SOURCES.has(source);
    const badVoice = Boolean(expectedVoice) && voiceName !== expectedVoice;
    const isAnomaly = badSource || badVoice;

    if (isAnomaly) {
      const errMsg = `[Jarvis Voice Guard] Blocked non-compliant audio playback: source="${source}", voice="${voiceName}", expected="${expectedVoice}", model="${entry.model || 'unknown'}", build="${this.buildVersion}"`;
      if (this.isDevMode) {
        console.error(errMsg);
        throw new Error(errMsg);
      }
      console.warn(errMsg);
    }

    return { ok: !isAnomaly, isAnomaly, source, voiceName, expectedVoice };
  }

  recordAttempt(entry = {}, { throwOnAnomaly = true } = {}) {
    const source = normalizeClientVoiceSource(entry.source);
    const expectedVoice = String(entry.expectedVoice || this.voiceConfig.voiceName || DEFAULT_GEMINI_VOICE);
    const voiceName = String(entry.voiceName || '');
    const model = String(
      entry.model ||
        (source === 'gemini-live' ? this.voiceConfig.liveModel : this.voiceConfig.model) ||
        'unknown'
    );
    const key = String(entry.key || entry.activeKey || 'auto');
    const language = String(entry.language || 'en');
    const badSource = !ALLOWED_VOICE_SOURCES.has(source);
    const badVoice = Boolean(expectedVoice) && Boolean(voiceName) && voiceName !== expectedVoice;
    const missingVoice = ALLOWED_VOICE_SOURCES.has(source) && !voiceName;
    const anomaly = Boolean(entry.forceAnomaly || badSource || badVoice || missingVoice);

    const record = {
      seq: (this.entries[0]?.seq || 0) + 1,
      timestamp: new Date().toISOString(),
      time: new Date().toISOString().slice(11, 19),
      source,
      voiceName: voiceName || '(missing)',
      expectedVoice,
      model,
      key,
      language,
      buildVersion: this.buildVersion,
      latencyMs: Math.round(Number(entry.latencyMs || 0)),
      cached: Boolean(entry.cached),
      anomaly,
      note: String(entry.note || ''),
    };

    if (anomaly) this.anomalyCount += 1;
    this.entries.unshift(record);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    this.renderBadge();
    if (this.onChange) {
      try { this.onChange(record); } catch {}
    }

    if (anomaly && throwOnAnomaly) {
      // Delegate throwing in dev mode while keeping the anomaly logged in history + badge
      this.assertAudioPipeline({
        source,
        voiceName: record.voiceName,
        expectedVoice,
        model,
      });
    }
    return record;
  }

  getRecentEntries(limit = 50) {
    return this.entries.slice(0, Math.min(limit, this.maxEntries));
  }

  formatDebugLog() {
    const header = [
      `J.A.R.V.I.S Voice Debug Log`,
      `Build: ${this.buildVersion}`,
      `Configured Voice: ${this.voiceConfig.voiceName} (TTS=${this.voiceConfig.model}, Live=${this.voiceConfig.liveModel})`,
      `AudioContext Unlocked: ${this.audioUnlocked} | SW: ${this.swStatus} | Anomalies: ${this.anomalyCount}`,
      `Entries (${this.entries.length}/${this.maxEntries}):`,
    ].join('\n');

    if (!this.entries.length) {
      return `${header}\n(No spoken sentences recorded yet)`;
    }

    const lines = this.entries.map((e) => {
      const flag = e.anomaly ? 'ALERT' : 'OK';
      const lat = e.latencyMs ? ` ${e.latencyMs}ms` : '';
      const cacheTag = e.cached ? ' cached' : '';
      const note = e.note ? ` | ${e.note}` : '';
      return `#${e.seq} [${e.timestamp}] ${flag} | src=${e.source} | voice=${e.voiceName} (exp=${e.expectedVoice}) | model=${e.model} | key=${e.key} | lang=${e.language} | build=${e.buildVersion}${lat}${cacheTag}${note}`;
    });
    return `${header}\n${lines.join('\n')}`;
  }

  bindDom(els = {}) {
    this.els = els;
    if (els.pillBtn) {
      els.pillBtn.onclick = () => {
        this.expanded = !this.expanded;
        this.renderBadge();
      };
    }
    if (els.closeBtn) {
      els.closeBtn.onclick = () => {
        this.expanded = false;
        this.renderBadge();
      };
    }
    if (els.copyBtn) {
      els.copyBtn.onclick = async () => {
        const txt = this.formatDebugLog();
        try {
          await navigator.clipboard.writeText(txt);
          if (typeof els.onCopied === 'function') els.onCopied(true, this.entries.length);
        } catch {
          if (typeof els.onCopied === 'function') els.onCopied(false, this.entries.length);
        }
      };
    }
    this.renderBadge();
  }

  renderBadge() {
    if (!this.els?.root) return;
    const { root, dot, summary, panel, list } = this.els;
    const latest = this.entries[0] || null;
    const activeSrc = latest ? latest.source : 'ready';
    const activeVoice = latest ? latest.voiceName : this.voiceConfig.voiceName;
    const activeModel = latest ? latest.model : this.voiceConfig.model;
    const activeKey = latest ? latest.key : (this.lastLiveMeta.key || 'auto');
    const activeLang = latest ? latest.language : 'en';
    const hasAlert = Boolean(latest?.anomaly || this.anomalyCount > 0);

    root.dataset.anomaly = hasAlert ? 'true' : 'false';
    root.classList.toggle('expanded', Boolean(this.expanded));
    root.classList.toggle('has-alert', hasAlert);
    if (dot) {
      dot.style.background = hasAlert ? '#ef4444' : activeSrc === 'gemini-live' ? '#22d3ee' : '#10b981';
    }
    if (summary) {
      const shortBuild = String(this.buildVersion || 'dev').slice(-10);
      summary.textContent = `${activeSrc} • ${activeVoice} • ${activeKey} • ${activeLang} • ${shortBuild}`;
    }
    if (panel) {
      panel.style.display = this.expanded ? 'flex' : 'none';
    }
    if (this.expanded && list) {
      list.textContent = '';
      if (!this.entries.length) {
        const empty = document.createElement('div');
        empty.className = 'vdb-row';
        empty.textContent = `Configured: ${this.voiceConfig.voiceName} | TTS=${this.voiceConfig.model} | Live=${this.voiceConfig.liveModel} | Build=${this.buildVersion}`;
        list.appendChild(empty);
      } else {
        for (const e of this.entries) {
          const row = document.createElement('div');
          row.className = `vdb-row${e.anomaly ? ' anomaly' : ''}`;
          row.textContent = `[${e.time}] ${e.source} | ${e.voiceName} | ${e.model} | ${e.key} | ${e.language} | ${e.buildVersion}`;
          list.appendChild(row);
        }
      }
      if (this.els.detailMeta) {
        this.els.detailMeta.textContent = `src:${activeSrc} • voice:${activeVoice} • model:${activeModel} • key:${activeKey} • lang:${activeLang} • build:${this.buildVersion}`;
      }
    }
  }
}
