// Responsive App Shell Controller (Block H — Step 2)
// Manages visualViewport keyboard offset, theme (dark/amoled/light), avatar display modes
// (avatar/orb/hidden + Focus Mode + auto-shrink bubble), swipe-down bottom sheets with
// focus trap / Escape / back-button dismiss, smart chat auto-scroll, haptics, and aria-live announcements.

const VALID_THEMES = ['dark', 'amoled', 'light'];
const VALID_AVATAR_MODES = ['avatar', 'orb', 'hidden'];
const MOBILE_MQ = () => window.matchMedia('(max-width: 1023px)').matches;

function safeGet(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v !== null ? v : fallback;
  } catch {
    return fallback;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function initResponsiveShell(opts = {}) {
  const onEnsureScene = typeof opts.onEnsureScene === 'function' ? opts.onEnsureScene : null;
  const onResizeStage = typeof opts.onResizeStage === 'function' ? opts.onResizeStage : null;
  const onAvatarModeChange = typeof opts.onAvatarModeChange === 'function' ? opts.onAvatarModeChange : null;

  const html = document.documentElement;
  const body = document.body;
  const backdrop = document.getElementById('sheet-backdrop');
  const moreSheet = document.getElementById('more-popover');
  if (moreSheet && moreSheet.parentElement !== document.body) {
    document.body.appendChild(moreSheet);
  }
  const chatMessages = document.getElementById('chat-messages');
  const jumpLatestBtn = document.getElementById('jump-latest-btn');
  const srLive = document.getElementById('sr-state-live');

  // ── 1. Theme (dark default | amoled | light + prefers-color-scheme on first run) ──
  let theme = safeGet('jarvis_theme', '');
  if (!VALID_THEMES.includes(theme)) {
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    theme = prefersLight ? 'light' : 'dark';
  }

  function applyTheme(nextTheme, persist = true) {
    const valid = VALID_THEMES.includes(nextTheme) ? nextTheme : 'dark';
    theme = valid;
    html.dataset.theme = valid;
    if (persist) safeSet('jarvis_theme', valid);

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', valid === 'amoled' ? '#000000' : valid === 'light' ? '#E8EEF7' : '#050914');
    }

    const icon = valid === 'light' ? '🌙' : valid === 'amoled' ? '🖤' : '☀️';
    const dBtn = document.getElementById('theme-toggle');
    const mBtn = document.getElementById('mob-theme-toggle');
    if (dBtn) {
      dBtn.textContent = icon;
      dBtn.title = `Theme: ${valid.toUpperCase()} (click to cycle)`;
    }
    if (mBtn) {
      mBtn.textContent = icon;
      mBtn.title = `Theme: ${valid.toUpperCase()} (click to cycle)`;
    }
    document.querySelectorAll('#pop-theme-seg .theme-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeVal === valid);
    });
  }

  function cycleTheme() {
    const idx = VALID_THEMES.indexOf(theme);
    const next = VALID_THEMES[(idx + 1) % VALID_THEMES.length];
    applyTheme(next, true);
    return next;
  }

  applyTheme(theme, false);

  // ── 2. Haptics (optional, disabled via More → Settings) ──
  let hapticsEnabled = safeGet('jarvis_haptics', 'true') !== 'false';
  const hapticsToggle = document.getElementById('pop-haptics-toggle');
  if (hapticsToggle) {
    hapticsToggle.checked = hapticsEnabled;
    hapticsToggle.addEventListener('change', () => {
      hapticsEnabled = Boolean(hapticsToggle.checked);
      safeSet('jarvis_haptics', hapticsEnabled ? 'true' : 'false');
      if (hapticsEnabled) triggerHaptic('tap');
    });
  }

  function triggerHaptic(kind = 'tap') {
    if (!hapticsEnabled || typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    try {
      if (kind === 'wake') navigator.vibrate([18, 30, 18]);
      else if (kind === 'error') navigator.vibrate([45, 40, 45]);
      else if (kind === 'commit') navigator.vibrate(14);
      else navigator.vibrate(8);
    } catch {}
  }

  // ── 3. Accessible State Announcer (aria-live) ──
  let lastAnnouncedState = '';
  function announceState(state) {
    const s = String(state || '').toLowerCase();
    if (!s || s === lastAnnouncedState) return;
    lastAnnouncedState = s;
    if (srLive) {
      const labels = {
        idle: 'JARVIS is idle',
        listening: 'Listening for your voice',
        thinking: 'Thinking',
        speaking: 'JARVIS is speaking',
        alert: 'Attention alert',
        error: 'An error occurred',
      };
      srLive.textContent = labels[s] || `State: ${s}`;
    }
    if (s === 'listening') triggerHaptic('wake');
    else if (s === 'error') triggerHaptic('error');
  }

  // ── 4. Visual Viewport & Virtual Keyboard Tracking ──
  let baseHeight = window.innerHeight || 0;
  function syncViewport() {
    const vv = window.visualViewport;
    const vh = vv ? vv.height : window.innerHeight;
    const fullH = window.innerHeight || vh;
    if (vh > baseHeight - 80 && fullH > baseHeight - 80) {
      baseHeight = Math.max(baseHeight, fullH);
    }
    const kbOpen = vv ? Math.max(0, fullH - vv.height) > 120 : false;
    const kbOffset = vv && kbOpen ? Math.max(0, Math.round(fullH - vv.height - vv.offsetTop)) : 0;

    html.style.setProperty('--app-vh', `${Math.round(vh)}px`);
    html.style.setProperty('--kb-offset', `${kbOffset}px`);
    body.dataset.kbOpen = kbOpen ? 'true' : 'false';

    if (kbOpen && onResizeStage) {
      setTimeout(() => onResizeStage(), 60);
    }
  }

  syncViewport();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }
  window.addEventListener('resize', () => {
    syncViewport();
    if (onResizeStage) requestAnimationFrame(onResizeStage);
  });
  window.addEventListener('orientationchange', () => {
    baseHeight = window.innerHeight || 0;
    setTimeout(() => {
      syncViewport();
      if (onResizeStage) onResizeStage();
    }, 180);
  });

  // ── 5. Avatar Mode (avatar | orb | hidden), Focus Mode & Shrink Bubble ──
  let avatarMode = safeGet('jarvis_avatar_mode', 'avatar');
  if (!VALID_AVATAR_MODES.includes(avatarMode)) avatarMode = 'avatar';
  let avatarFocus = false;
  let avatarShrunk = false;

  function applyAvatarState(isInit = false) {
    body.dataset.avatarMode = avatarMode;
    body.dataset.avatarFocus = avatarFocus ? 'true' : 'false';
    body.dataset.avatarShrunk = avatarShrunk && !avatarFocus ? 'true' : 'false';

    document.querySelectorAll('.av-mode-btn').forEach((btn) => {
      const active = btn.dataset.avMode === avatarMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const focusBtn = document.getElementById('avatar-focus-btn');
    if (focusBtn) {
      focusBtn.textContent = avatarFocus ? '⤓' : '⤢';
      focusBtn.title = avatarFocus ? 'Exit Focus Mode' : 'Expand Avatar Focus Mode';
      focusBtn.setAttribute('aria-label', avatarFocus ? 'Exit focus mode' : 'Expand avatar focus mode');
    }
    const shrinkBtn = document.getElementById('avatar-shrink-btn');
    if (shrinkBtn) {
      shrinkBtn.textContent = avatarShrunk ? '⤢' : '–';
      shrinkBtn.title = avatarShrunk ? 'Restore Avatar Card' : 'Shrink to Bubble';
      shrinkBtn.setAttribute('aria-label', avatarShrunk ? 'Restore avatar card' : 'Shrink avatar to bubble');
    }

    if (!isInit && avatarMode === 'avatar' && onEnsureScene) {
      onEnsureScene();
    }
    if (!isInit && onAvatarModeChange) onAvatarModeChange(avatarMode);
    if (onResizeStage) {
      requestAnimationFrame(() => {
        onResizeStage();
        setTimeout(onResizeStage, 260);
      });
    }
  }

  function setAvatarMode(mode, persist = true) {
    if (!VALID_AVATAR_MODES.includes(mode)) return avatarMode;
    avatarMode = mode;
    if (mode === 'hidden') avatarFocus = false;
    if (persist) safeSet('jarvis_avatar_mode', mode);
    applyAvatarState();
    return avatarMode;
  }

  function setAvatarFocus(next) {
    avatarFocus = Boolean(next) && avatarMode !== 'hidden';
    if (avatarFocus) avatarShrunk = false;
    applyAvatarState();
  }

  function setAvatarShrunk(next) {
    avatarShrunk = Boolean(next) && !avatarFocus;
    applyAvatarState();
  }

  document.querySelectorAll('.av-mode-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setAvatarMode(btn.dataset.avMode || 'avatar', true);
      triggerHaptic('tap');
    });
  });

  const focusBtn = document.getElementById('avatar-focus-btn');
  if (focusBtn) {
    focusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setAvatarFocus(!avatarFocus);
      triggerHaptic('tap');
    });
  }
  const shrinkBtn = document.getElementById('avatar-shrink-btn');
  if (shrinkBtn) {
    shrinkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setAvatarShrunk(!avatarShrunk);
      triggerHaptic('tap');
    });
  }
  const stageEl = document.querySelector('.stage');
  if (stageEl) {
    stageEl.addEventListener('click', (e) => {
      if (!MOBILE_MQ()) return;
      if (avatarShrunk && !e.target.closest('button, input, select, label, a')) {
        setAvatarShrunk(false);
      }
    });
  }

  // ── 6. Mobile Primary View Switcher (chat | tasks | contacts | life | socials) ──
  function setMobileView(tabName) {
    const view = tabName === 'memory' ? 'life' : (tabName || 'chat');
    body.dataset.mobileView = view;
    if (view !== 'chat' && avatarFocus) {
      avatarFocus = false;
      body.dataset.avatarFocus = 'false';
    }
    if (view === 'chat' && onResizeStage) {
      requestAnimationFrame(() => setTimeout(onResizeStage, 80));
    }
  }
  if (!body.dataset.mobileView) body.dataset.mobileView = 'chat';

  // ── 7. Unified Bottom Sheets / Modals (Swipe-down, Backdrop, Esc, Back-Button, Focus Trap) ──
  const MANAGED_OVERLAY_IDS = [
    'more-popover',
    'wa-modal',
    'key-modal',
    'cmd-modal',
    'vision-modal',
    'proactive-modal',
    'pc-agent-modal',
    'excel-modal',
    'companion-modal',
    'perm-help-modal',
    'guide-modal',
    'hud-deck',
  ];

  let lastFocusedEl = null;
  let pushedOverlayState = false;

  function getOpenOverlays() {
    return MANAGED_OVERLAY_IDS
      .map((id) => document.getElementById(id))
      .filter((el) => el && el.classList.contains('open'));
  }

  function closeTopOverlay(fromPopState = false) {
    const opens = getOpenOverlays();
    if (!opens.length) return false;
    const top = opens[opens.length - 1];
    top.classList.remove('open');
    top.style.transform = '';
    syncBackdropAndLock();
    if (!getOpenOverlays().length) {
      if (lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
        try { lastFocusedEl.focus({ preventScroll: true }); } catch {}
        lastFocusedEl = null;
      }
      if (!fromPopState && pushedOverlayState) {
        pushedOverlayState = false;
        try {
          if (window.history.state && window.history.state.jarvisSheet) {
            window.history.back();
          }
        } catch {}
      }
    }
    return true;
  }

  function closeAllOverlays() {
    getOpenOverlays().forEach((el) => {
      el.classList.remove('open');
      el.style.transform = '';
    });
    syncBackdropAndLock();
  }

  function syncBackdropAndLock() {
    const opens = getOpenOverlays();
    const hasOpen = opens.length > 0;
    const showBackdrop = opens.some((el) => el.id === 'more-popover' && MOBILE_MQ());
    if (backdrop) {
      backdrop.classList.toggle('open', showBackdrop);
    }
    body.classList.toggle('sheet-lock', hasOpen && MOBILE_MQ());

    if (hasOpen) {
      if (!lastFocusedEl) lastFocusedEl = document.activeElement;
      if (MOBILE_MQ() && !pushedOverlayState) {
        pushedOverlayState = true;
        try {
          window.history.pushState({ jarvisSheet: true }, '');
        } catch {}
      }
    } else {
      pushedOverlayState = false;
    }
  }

  // Observe class changes on managed modals/sheets automatically so existing open/close code works seamlessly
  const overlayObserver = new MutationObserver(() => syncBackdropAndLock());
  MANAGED_OVERLAY_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    overlayObserver.observe(el, { attributes: true, attributeFilter: ['class'] });

    // Swipe-down-to-close support on phone bottom sheets
    let startY = 0;
    let curDy = 0;
    let tracking = false;
    el.addEventListener('touchstart', (ev) => {
      if (!MOBILE_MQ() || !el.classList.contains('open')) return;
      const target = ev.target;
      const card = el.id === 'more-popover' || el.id === 'hud-deck' ? el : el.querySelector('.wa-card, .key-card, .ent-card, .perm-card, .guide-card');
      if (!card) return;
      if (card.scrollTop > 2) return;
      // Only start pull when near top header or drag handle
      const fromHandle = target.closest('.sheet-grab-bar, .pop-hdr, .wa-card-hdr, .key-card-hdr, .ent-card-hdr, .hud-deck-hdr');
      if (!fromHandle && card.scrollHeight > card.clientHeight + 8) return;
      startY = ev.touches[0].clientY;
      curDy = 0;
      tracking = true;
    }, { passive: true });

    el.addEventListener('touchmove', (ev) => {
      if (!tracking) return;
      curDy = ev.touches[0].clientY - startY;
      if (curDy > 0) {
        const card = el.id === 'more-popover' || el.id === 'hud-deck' ? el : el.querySelector('.wa-card, .key-card, .ent-card, .perm-card, .guide-card');
        if (card) card.style.transform = `translateY(${Math.min(curDy, 260)}px)`;
      }
    }, { passive: true });

    el.addEventListener('touchend', () => {
      if (!tracking) return;
      tracking = false;
      const card = el.id === 'more-popover' || el.id === 'hud-deck' ? el : el.querySelector('.wa-card, .key-card, .ent-card, .perm-card, .guide-card');
      if (card) card.style.transform = '';
      if (curDy > 76) {
        el.classList.remove('open');
        triggerHaptic('tap');
        syncBackdropAndLock();
      }
      curDy = 0;
    }, { passive: true });
  });

  if (backdrop) {
    backdrop.addEventListener('click', () => closeTopOverlay(false));
  }

  window.addEventListener('popstate', () => {
    if (getOpenOverlays().length) {
      closeTopOverlay(true);
    } else if (avatarFocus) {
      setAvatarFocus(false);
    }
  });

  // Global Escape & basic Focus Trap inside active modal/sheet
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (closeTopOverlay(false)) {
        ev.preventDefault();
        return;
      }
      if (avatarFocus) {
        setAvatarFocus(false);
        ev.preventDefault();
      }
      return;
    }
    if (ev.key === 'Tab') {
      const opens = getOpenOverlays();
      if (!opens.length) return;
      const top = opens[opens.length - 1];
      const focusable = Array.from(
        top.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
      ).filter((n) => n.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  // Theme segmented buttons inside More sheet
  document.querySelectorAll('#pop-theme-seg .theme-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.themeVal || 'dark', true);
      triggerHaptic('tap');
    });
  });

  // ── 8. Smart Chat Auto-Scroll + "↓ Latest" Pill + Mobile Auto-Shrink Avatar ──
  let userScrolledUp = false;
  let lastScrollTop = 0;

  function isNearBottom(el) {
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 92;
  }

  function updateJumpLatestBtn() {
    if (!jumpLatestBtn || !chatMessages) return;
    const show = userScrolledUp && chatMessages.scrollHeight > chatMessages.clientHeight + 60;
    jumpLatestBtn.classList.toggle('show', show);
  }

  if (chatMessages) {
    chatMessages.addEventListener('scroll', () => {
      const st = chatMessages.scrollTop;
      userScrolledUp = !isNearBottom(chatMessages);
      updateJumpLatestBtn();

      // Mobile-only gentle auto-shrink when scrolling down through long replies
      if (MOBILE_MQ() && body.dataset.mobileView === 'chat' && !avatarFocus && body.dataset.kbOpen !== 'true') {
        if (st > 140 && st > lastScrollTop + 8 && !avatarShrunk) {
          setAvatarShrunk(true);
        } else if (st < 28 && avatarShrunk) {
          setAvatarShrunk(false);
        }
      }
      lastScrollTop = st;
    }, { passive: true });
  }

  if (jumpLatestBtn && chatMessages) {
    jumpLatestBtn.addEventListener('click', () => {
      userScrolledUp = false;
      chatMessages.scrollTo({ top: chatMessages.scrollHeight, behavior: 'smooth' });
      updateJumpLatestBtn();
    });
  }

  function shouldAutoScroll(el) {
    if (!el || el !== chatMessages) return true;
    return !userScrolledUp || isNearBottom(el);
  }

  function onNewChatMessage() {
    if (!userScrolledUp) return;
    updateJumpLatestBtn();
  }

  // Pause decorative CSS animations automatically when tab is backgrounded
  const syncVisibilityAttr = () => {
    body.dataset.tabHidden = document.hidden ? 'true' : 'false';
  };
  syncVisibilityAttr();
  document.addEventListener('visibilitychange', syncVisibilityAttr);

  // Initialize avatar mode state without forcing eager WebGL startup on mobile
  applyAvatarState(true);

  return {
    getTheme: () => theme,
    applyTheme,
    cycleTheme,
    getAvatarMode: () => avatarMode,
    setAvatarMode,
    setAvatarFocus,
    setAvatarShrunk,
    setMobileView,
    openMoreSheet: () => {
      if (moreSheet) {
        moreSheet.classList.add('open');
        syncBackdropAndLock();
      }
    },
    closeAllOverlays,
    shouldAutoScroll,
    onNewChatMessage,
    triggerHaptic,
    announceState,
    isMobile: MOBILE_MQ,
    syncViewport,
  };
}
