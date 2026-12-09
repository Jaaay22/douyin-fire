// ==UserScript==
// @name         抖音网页版自动续火助手
// @namespace    https://github.com/Jaaay22/douyin-fire
// @version      1.0.1
// @description  自动扫描抖音网页版消息列表中的灰色未点燃火花，一键或定时发送🔥完成续火（支持防重复、黑名单、跳过群聊、Dry Run 预览与风控熔断）
// @match        https://www.douyin.com/chat*
// @icon         https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/normal/normal_normal.png
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function (globalScope) {
  'use strict';

  const PANEL_ID = 'dy-auto-fire-panel';
  const STORAGE_KEYS = {
    settings: 'dy_auto_fire_settings_v1',
    sent: 'dy_auto_fire_sent_v1',
    meta: 'dy_auto_fire_meta_v1',
  };

  const SELECTORS = {
    imRoot: '#imSaasContainerId, .componentsEntrywrapper.imContainer',
    leftPanel: '.componentsLeftPanelwrapper',
    leftListWrapper: '.conversationConversationListwrapper',
    leftBoxList: '.componentsLeftPanelboxList',
    conversationItem: '[data-e2e="conversation-item"]',
    activeConversationItem: '.conversationConversationItemcurConversation',
    pinnedConversationItem: '.conversationConversationItemisStickOnTop',
    itemTitle: '.conversationConversationItemtitle',
    dmAvatarContainer: '.commonIMAvataravatarContainer',
    groupAvatarImg: 'img.commonConversationIconnoDrag',
    streakIcon: 'img.commonStreakicon',
    streakText: '.commonStreakstreakContainer .commonStreaknormalText',
    rightHeaderInfo: '#ei-conversation-header-info, .RightPanelHeaderinfoContainer',
    rightHeaderTitle: '#ei-conversation-header-info .RightPanelHeadertitle, .RightPanelHeadertitle',
    messageItem: '.messageMessageListlist .messageMessageBoxmessageBox, [data-e2e="msg-item-content"]',
    msgInputRoot: '[data-e2e="msg-input"], .componentsRightPanelinputArea',
    editor:
      '[data-e2e="msg-input"] .messageEditorinputArea[contenteditable="true"], [data-slate-editor="true"][contenteditable="true"], .messageEditorimChatEditorContainer [contenteditable="true"]',
    sendButton:
      '[data-e2e="msg-input"] .e2e-send-msg-btn, [data-e2e="msg-input"] .messageMsgInputpublishRedBtn, [data-e2e="msg-input"] .messageMsgInputpublishBtn',
    associateEmojiContainer: '.emojiAssociateEmojiassociateEmojiListContainer',
    captchaSelectors:
      'iframe[src*="captcha"], iframe[src*="verify"], .captcha_verify_container, [id*="secsdk"]',
    toastAndModal: '.semi-toast, .semi-modal, .semi-notification, [role="alert"]',
  };

  const RISK_KEYWORDS = [
    '操作频繁',
    '发送过于频繁',
    '请稍后再试',
    '安全验证',
    '滑块验证',
    '请完成验证',
    '账号异常',
    '请先登录',
    '登录已过期',
    '扫码登录',
  ];

  const DEFAULT_SETTINGS = {
    messagesText: '🔥',
    blacklistText: '',
    skipGroups: false,
    dryRun: false,
    maxScanCount: 200,
    maxSendPerRun: 30,
    minDelaySec: 2,
    maxDelaySec: 5,
    maxConsecutiveFailures: 3,
    autoRunOnOpen: false,
    scheduleEnabled: false,
    scheduleTime: '00:05',
    scheduleJitterMin: 15,
    panelCollapsed: false,
  };

  const MAX_LOG_ENTRIES = 300;
  const SENT_RETENTION_DAYS = 7;

  function normalizeText(value) {
    return String(value || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getAttr(el, name) {
    if (!el) return '';
    if (typeof el.getAttribute === 'function') {
      const val = el.getAttribute(name);
      if (val !== null && val !== undefined) return String(val);
    }
    if (el.attrs && el.attrs[name] !== undefined) {
      return String(el.attrs[name]);
    }
    if (el[name] !== undefined && typeof el[name] !== 'object') {
      return String(el[name]);
    }
    return '';
  }

  function classifyStreakSrc(src) {
    const raw = String(src || '').trim();
    if (!raw) {
      return { status: 'none', src: '' };
    }
    const lower = raw.toLowerCase();
    if (
      /\/gray_[a-z]+\.png(?:$|[?#])/i.test(lower) ||
      /_gray\.png(?:$|[?#])/i.test(lower) ||
      lower.includes('gray_')
    ) {
      return { status: 'gray', src: raw };
    }
    return { status: 'lit', src: raw };
  }

  function classifyStreak(itemEl) {
    if (!itemEl || typeof itemEl.querySelector !== 'function') {
      return { status: 'none', src: '', text: '' };
    }
    const iconEl = itemEl.querySelector(SELECTORS.streakIcon);
    if (!iconEl) {
      return { status: 'none', src: '', text: '' };
    }
    const src = getAttr(iconEl, 'src');
    const classified = classifyStreakSrc(src);
    const textEl = itemEl.querySelector(SELECTORS.streakText);
    const text = normalizeText(textEl ? textEl.textContent : '');
    return {
      status: classified.status,
      src: classified.src,
      text,
    };
  }

  function isGroupConversation(itemEl) {
    if (!itemEl || typeof itemEl.querySelector !== 'function') return false;
    return (
      Boolean(itemEl.querySelector(SELECTORS.groupAvatarImg)) &&
      !itemEl.querySelector(SELECTORS.dmAvatarContainer)
    );
  }

  function normalizeAvatarKey(src) {
    const raw = String(src || '').trim();
    if (!raw) return '';
    let pathPart = raw;
    try {
      const parsed = new URL(raw, 'https://www.douyin.com');
      pathPart = parsed.pathname || '';
    } catch (_) {
      pathPart = raw.replace(/^https?:\/\/[^/]+/i, '');
    }
    pathPart = pathPart.split('?')[0].split('#')[0].split('~')[0].trim();
    if (!pathPart || pathPart === '/') return '';
    return pathPart;
  }

  function buildConversationKey(info) {
    const prefix = info && info.isGroup ? 'group' : 'dm';
    const title = normalizeText(info && info.title ? info.title : '') || '(未命名)';
    const avatarKey = (info && info.avatarKey) || 'no-avatar';
    return `${prefix}::${title}::${avatarKey}`;
  }

  function extractConversationInfo(itemEl) {
    const titleEl = itemEl ? itemEl.querySelector(SELECTORS.itemTitle) : null;
    const title = normalizeText(titleEl ? titleEl.textContent : '');
    const isGroup = isGroupConversation(itemEl);
    let avatarEl = null;
    if (itemEl && typeof itemEl.querySelector === 'function') {
      avatarEl =
        itemEl.querySelector(SELECTORS.groupAvatarImg) ||
        itemEl.querySelector(`${SELECTORS.dmAvatarContainer} img`) ||
        itemEl.querySelector('img:not(.commonStreakicon)');
    }
    const avatarSrc = getAttr(avatarEl, 'src');
    const avatarKey = normalizeAvatarKey(avatarSrc);
    const streak = classifyStreak(itemEl);
    const isActive = Boolean(
      itemEl &&
        itemEl.classList &&
        typeof itemEl.classList.contains === 'function' &&
        itemEl.classList.contains('conversationConversationItemcurConversation')
    );
    const convKey = buildConversationKey({ isGroup, title, avatarKey });
    return {
      itemEl,
      title,
      isGroup,
      avatarSrc,
      avatarKey,
      streak,
      isActive,
      convKey,
    };
  }

  function getLocalDateStr(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseLines(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function isBlacklisted(title, blacklistText) {
    const lines = parseLines(blacklistText);
    const target = normalizeText(title).toLowerCase();
    if (!target || lines.length === 0) return false;
    return lines.some((entry) => {
      const needle = entry.toLowerCase();
      return target === needle || target.includes(needle);
    });
  }

  function pickMessage(messagesText, rng = Math.random) {
    const lines = parseLines(messagesText);
    if (lines.length === 0) return '🔥';
    const rawRand = typeof rng === 'function' ? Number(rng()) : Math.random();
    const clamped = Number.isFinite(rawRand) ? Math.min(0.999999999, Math.max(0, rawRand)) : 0;
    const idx = Math.floor(clamped * lines.length);
    return lines[idx] || '🔥';
  }

  function getEditorText(editorEl) {
    if (!editorEl) return '';
    const inner = editorEl.innerText;
    const text = editorEl.textContent;
    const raw =
      typeof inner === 'string' && inner.length > 0
        ? inner
        : typeof text === 'string'
        ? text
        : inner || '';
    return String(raw || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim();
  }

  function parseScheduleTime(scheduleTime) {
    const match = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(String(scheduleTime || ''));
    if (!match) return { hour: 0, minute: 5 };
    const hour = Math.min(23, Math.max(0, parseInt(match[1], 10)));
    const minute = Math.min(59, Math.max(0, parseInt(match[2], 10)));
    return { hour, minute };
  }

  function computeNextScheduleTime(settings, meta, now = new Date(), rng = Math.random) {
    const curNow = now instanceof Date ? now : new Date(now);
    const { hour, minute } = parseScheduleTime(settings && settings.scheduleTime);
    const jitterMax = Math.max(0, Number(settings && settings.scheduleJitterMin) || 0);
    const rawRand = typeof rng === 'function' ? Number(rng()) : Math.random();
    const clamped = Number.isFinite(rawRand) ? Math.min(0.999999999, Math.max(0, rawRand)) : 0;
    const offsetMin = jitterMax > 0 ? Math.floor(clamped * (jitterMax + 1)) : 0;
    const offsetMs = offsetMin * 60 * 1000;

    const todayStr = getLocalDateStr(curNow);
    const alreadyRanToday = Boolean(meta && meta.lastScheduledDate === todayStr);
    const baseToday = new Date(
      curNow.getFullYear(),
      curNow.getMonth(),
      curNow.getDate(),
      hour,
      minute,
      0,
      0
    );

    if (alreadyRanToday || baseToday.getTime() <= curNow.getTime()) {
      const baseTomorrow = new Date(
        curNow.getFullYear(),
        curNow.getMonth(),
        curNow.getDate() + 1,
        hour,
        minute,
        0,
        0
      );
      return baseTomorrow.getTime() + offsetMs;
    }

    return baseToday.getTime() + offsetMs;
  }

  class StorageAdapter {
    constructor(options = {}) {
      this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
      this.gmGet =
        typeof options.gmGet === 'function'
          ? options.gmGet
          : typeof GM_getValue === 'function'
          ? GM_getValue
          : null;
      this.gmSet =
        typeof options.gmSet === 'function'
          ? options.gmSet
          : typeof GM_setValue === 'function'
          ? GM_setValue
          : null;
      this.gmDelete =
        typeof options.gmDelete === 'function'
          ? options.gmDelete
          : typeof GM_deleteValue === 'function'
          ? GM_deleteValue
          : null;
      this.localStorageObj =
        options.localStorageObj !== undefined
          ? options.localStorageObj
          : globalScope && globalScope.localStorage
          ? globalScope.localStorage
          : null;
      this.memoryFallback = new Map();
    }

    _readRaw(key) {
      try {
        if (this.gmGet) {
          const val = this.gmGet(key, null);
          if (val === null || val === undefined || val === '') return null;
          return typeof val === 'string' ? JSON.parse(val) : val;
        }
        if (this.localStorageObj && typeof this.localStorageObj.getItem === 'function') {
          const raw = this.localStorageObj.getItem(key);
          return raw ? JSON.parse(raw) : null;
        }
        const mem = this.memoryFallback.get(key);
        return mem ? JSON.parse(mem) : null;
      } catch (_) {
        return null;
      }
    }

    _writeRaw(key, value) {
      const serialized = JSON.stringify(value);
      if (this.gmSet) {
        this.gmSet(key, serialized);
        return;
      }
      if (this.localStorageObj && typeof this.localStorageObj.setItem === 'function') {
        this.localStorageObj.setItem(key, serialized);
        return;
      }
      this.memoryFallback.set(key, serialized);
    }

    _sanitizeSettings(raw) {
      const merged = Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});
      merged.messagesText = typeof merged.messagesText === 'string' ? merged.messagesText : '🔥';
      merged.blacklistText = typeof merged.blacklistText === 'string' ? merged.blacklistText : '';
      merged.skipGroups = Boolean(merged.skipGroups);
      merged.dryRun = Boolean(merged.dryRun);
      merged.autoRunOnOpen = Boolean(merged.autoRunOnOpen);
      merged.scheduleEnabled = Boolean(merged.scheduleEnabled);
      merged.panelCollapsed = Boolean(merged.panelCollapsed);
      merged.maxScanCount = Math.max(1, Number(merged.maxScanCount) || DEFAULT_SETTINGS.maxScanCount);
      merged.maxSendPerRun = Math.max(
        1,
        Number(merged.maxSendPerRun) || DEFAULT_SETTINGS.maxSendPerRun
      );
      merged.minDelaySec = Math.max(0, Number(merged.minDelaySec ?? DEFAULT_SETTINGS.minDelaySec));
      merged.maxDelaySec = Math.max(
        merged.minDelaySec,
        Number(merged.maxDelaySec ?? DEFAULT_SETTINGS.maxDelaySec)
      );
      merged.maxConsecutiveFailures = Math.max(
        1,
        Number(merged.maxConsecutiveFailures) || DEFAULT_SETTINGS.maxConsecutiveFailures
      );
      const { hour, minute } = parseScheduleTime(merged.scheduleTime);
      merged.scheduleTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      merged.scheduleJitterMin = Math.max(
        0,
        Math.min(180, Number(merged.scheduleJitterMin ?? DEFAULT_SETTINGS.scheduleJitterMin))
      );
      return merged;
    }

    getSettings() {
      const stored = this._readRaw(STORAGE_KEYS.settings);
      return this._sanitizeSettings(stored);
    }

    saveSettings(partial) {
      const current = this.getSettings();
      const next = this._sanitizeSettings(Object.assign({}, current, partial || {}));
      this._writeRaw(STORAGE_KEYS.settings, next);
      return next;
    }

    resetSettings() {
      const fresh = this._sanitizeSettings(DEFAULT_SETTINGS);
      this._writeRaw(STORAGE_KEYS.settings, fresh);
      return fresh;
    }

    _pruneSentMap(rawMap) {
      const nowDate = new Date(this.nowFn());
      const cutoffDate = new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() - SENT_RETENTION_DAYS
      );
      const cutoffStr = getLocalDateStr(cutoffDate);
      const out = {};
      if (!rawMap || typeof rawMap !== 'object') return out;
      for (const dateKey of Object.keys(rawMap)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey) && dateKey >= cutoffStr) {
          const bucket = rawMap[dateKey];
          if (bucket && typeof bucket === 'object') {
            out[dateKey] = bucket;
          }
        }
      }
      return out;
    }

    getSentMap() {
      const raw = this._readRaw(STORAGE_KEYS.sent);
      return this._pruneSentMap(raw);
    }

    isSentToday(convKey, dateStr) {
      const key = dateStr || getLocalDateStr(new Date(this.nowFn()));
      const map = this.getSentMap();
      return Boolean(map[key] && map[key][convKey]);
    }

    markSentToday(convKey, meta = {}, dateStr) {
      const nowMs = this.nowFn();
      const key = dateStr || getLocalDateStr(new Date(nowMs));
      const map = this.getSentMap();
      if (!map[key]) map[key] = {};
      map[key][convKey] = {
        title: normalizeText(meta.title || ''),
        isGroup: Boolean(meta.isGroup),
        sentAt: new Date(nowMs).toISOString(),
        message: String(meta.message || ''),
        streakText: String(meta.streakText || ''),
      };
      const pruned = this._pruneSentMap(map);
      this._writeRaw(STORAGE_KEYS.sent, pruned);
      return pruned[key][convKey];
    }

    getSentTodayRecords(dateStr) {
      const key = dateStr || getLocalDateStr(new Date(this.nowFn()));
      const map = this.getSentMap();
      return map[key] ? Object.assign({}, map[key]) : {};
    }

    getSentTodayCount(dateStr) {
      return Object.keys(this.getSentTodayRecords(dateStr)).length;
    }

    clearSentToday(dateStr) {
      const key = dateStr || getLocalDateStr(new Date(this.nowFn()));
      const map = this.getSentMap();
      delete map[key];
      this._writeRaw(STORAGE_KEYS.sent, map);
    }

    getMeta() {
      const raw = this._readRaw(STORAGE_KEYS.meta);
      return raw && typeof raw === 'object' ? raw : {};
    }

    saveMeta(partial) {
      const next = Object.assign({}, this.getMeta(), partial || {});
      this._writeRaw(STORAGE_KEYS.meta, next);
      return next;
    }
  }

  function isInsidePanel(el) {
    let cur = el;
    while (cur) {
      if (cur.id === PANEL_ID || (cur.attrs && cur.attrs.id === PANEL_ID)) {
        return true;
      }
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function isElementVisible(el, win) {
    if (!el) return false;
    if (el.hidden) return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
      return false;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const cs = win.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) {
          return false;
        }
      } catch (_) {}
    }
    if (typeof el.getClientRects === 'function') {
      try {
        const rects = el.getClientRects();
        if (rects && rects.length === 0) return false;
      } catch (_) {}
    }
    return true;
  }

  function isScrollableEl(el, win) {
    if (!el) return false;
    const sh = Number(el.scrollHeight || 0);
    const ch = Number(el.clientHeight || 0);
    if (sh <= ch) return false;
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const oy = String(win.getComputedStyle(el).overflowY || '').toLowerCase();
        if (oy) return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
      } catch (_) {}
    }
    const inlineOy = String((el.style && el.style.overflowY) || '').toLowerCase();
    return !inlineOy || inlineOy === 'auto' || inlineOy === 'scroll' || inlineOy === 'overlay';
  }

  function findScrollContainer(doc, win) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const listWrapper = doc.querySelector(SELECTORS.leftListWrapper);
    if (isScrollableEl(listWrapper, win)) return listWrapper;

    const boxList = doc.querySelector(SELECTORS.leftBoxList);
    if (isScrollableEl(boxList, win)) return boxList;

    const firstItem = doc.querySelector(SELECTORS.conversationItem);
    let cur = firstItem ? firstItem.parentElement || firstItem.parentNode : null;
    while (cur && cur !== doc && cur !== doc.documentElement) {
      if (isScrollableEl(cur, win)) return cur;
      cur = cur.parentElement || cur.parentNode || null;
    }

    return listWrapper || boxList || null;
  }

  function getConversationItems(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return [];
    const root =
      doc.querySelector(SELECTORS.leftPanel) ||
      doc.querySelector(SELECTORS.leftListWrapper) ||
      doc;
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    return Array.from(root.querySelectorAll(SELECTORS.conversationItem));
  }

  function findEditor(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector(SELECTORS.editor);
  }

  function findSendButton(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return (
      doc.querySelector('[data-e2e="msg-input"] .e2e-send-msg-btn.messageMsgInputpublishRedBtn') ||
      doc.querySelector('[data-e2e="msg-input"] .e2e-send-msg-btn') ||
      doc.querySelector(SELECTORS.sendButton)
    );
  }

  function detectRiskControl(doc, win) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { detected: false, reason: '', keyword: '' };
    }

    const captchas = Array.from(doc.querySelectorAll(SELECTORS.captchaSelectors));
    for (const el of captchas) {
      if (!isInsidePanel(el) && isElementVisible(el, win)) {
        return {
          detected: true,
          reason: '检测到安全/验证码弹窗',
          keyword: 'captcha',
        };
      }
    }

    const notices = Array.from(doc.querySelectorAll(SELECTORS.toastAndModal));
    for (const el of notices) {
      if (isInsidePanel(el) || !isElementVisible(el, win)) continue;
      const text = normalizeText(el.textContent || '');
      if (!text) continue;
      for (const kw of RISK_KEYWORDS) {
        if (text.includes(kw)) {
          return {
            detected: true,
            reason: `检测到风控/登录异常提示：${kw}`,
            keyword: kw,
          };
        }
      }
    }

    return { detected: false, reason: '', keyword: '' };
  }

  function isTitleMatch(headerTitle, itemTitle) {
    const h = normalizeText(headerTitle).replace(/\s+/g, '');
    const t = normalizeText(itemTitle).replace(/\s+/g, '');
    if (!h || !t) return false;
    if (h === t) return true;
    const hTrim = h.replace(/(?:\.\.\.|…)+$/g, '');
    const tTrim = t.replace(/(?:\.\.\.|…)+$/g, '');
    if (hTrim.length >= 2 && tTrim.length >= 2) {
      return hTrim.startsWith(tTrim) || tTrim.startsWith(hTrim);
    }
    return false;
  }

  function getPageWindow(el, fallbackWin) {
    if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
      return unsafeWindow;
    }
    if (el && el.ownerDocument && el.ownerDocument.defaultView) {
      return el.ownerDocument.defaultView;
    }
    if (fallbackWin) {
      return fallbackWin;
    }
    return typeof window !== 'undefined' ? window : null;
  }

  function getElementCenter(el) {
    if (el && typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && (rect.width > 0 || rect.height > 0)) {
          return {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
          };
        }
      } catch (_) {}
    }
    return { x: 1, y: 1 };
  }

  function isRealEventTarget(el, pageWin) {
    const ET =
      (pageWin && pageWin.EventTarget) ||
      (typeof EventTarget === 'function' ? EventTarget : null);
    return Boolean(ET && el instanceof ET);
  }

  function dispatchSafeEvent(el, evt, pageWin) {
    if (!el || typeof el.dispatchEvent !== 'function' || !evt) return false;
    const EvtCtor = (pageWin && pageWin.Event) || (typeof Event === 'function' ? Event : null);
    if (isRealEventTarget(el, pageWin) && EvtCtor && !(evt instanceof EvtCtor)) {
      return false;
    }
    try {
      el.dispatchEvent(evt);
      return true;
    } catch (_) {
      return false;
    }
  }

  function buildUIEvent(Ctor, type, init, pageWin, el) {
    const safeInit = Object.assign({ bubbles: true, cancelable: true, composed: true }, init || {});
    if ('view' in safeInit) {
      delete safeInit.view;
    }
    if (typeof Ctor === 'function') {
      try {
        return new Ctor(type, safeInit);
      } catch (_) {}
    }
    const EvtCtor = (pageWin && pageWin.Event) || (typeof Event === 'function' ? Event : null);
    if (typeof EvtCtor === 'function') {
      try {
        const evt = new EvtCtor(type, {
          bubbles: Boolean(safeInit.bubbles),
          cancelable: Boolean(safeInit.cancelable),
          composed: Boolean(safeInit.composed),
        });
        for (const k of Object.keys(safeInit)) {
          if (k === 'bubbles' || k === 'cancelable' || k === 'composed') continue;
          try {
            Object.defineProperty(evt, k, { value: safeInit[k], configurable: true });
          } catch (_) {}
        }
        return evt;
      } catch (_) {}
    }
    if (!isRealEventTarget(el, pageWin)) {
      return Object.assign({ type }, safeInit);
    }
    return null;
  }

  function dispatchClickSequence(el, win) {
    if (!el) return;
    const pageWin = getPageWindow(el, win);
    const { x, y } = getElementCenter(el);
    const MouseCtor =
      (pageWin && pageWin.MouseEvent) ||
      (typeof MouseEvent !== 'undefined' ? MouseEvent : null);
    const PointerCtor =
      (pageWin && pageWin.PointerEvent) ||
      (typeof PointerEvent !== 'undefined' ? PointerEvent : null);

    const baseCoords = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
    };
    const pointerBase = Object.assign(
      {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      },
      baseCoords
    );

    const sequence = [
      [PointerCtor, 'pointerover', pointerBase],
      [MouseCtor, 'mouseover', baseCoords],
      [PointerCtor, 'pointermove', pointerBase],
      [MouseCtor, 'mousemove', baseCoords],
      [PointerCtor, 'pointerdown', Object.assign({ button: 0, buttons: 1 }, pointerBase)],
      [MouseCtor, 'mousedown', Object.assign({ button: 0, buttons: 1, detail: 1 }, baseCoords)],
      [PointerCtor, 'pointerup', Object.assign({ button: 0, buttons: 0 }, pointerBase)],
      [MouseCtor, 'mouseup', Object.assign({ button: 0, buttons: 0, detail: 1 }, baseCoords)],
      [MouseCtor, 'click', Object.assign({ button: 0, buttons: 0, detail: 1 }, baseCoords)],
    ];

    for (const [Ctor, type, init] of sequence) {
      const evt = buildUIEvent(Ctor, type, init, pageWin, el);
      dispatchSafeEvent(el, evt, pageWin);
    }
  }

  function collectCandidatePropsFromNode(node) {
    const propsList = [];
    if (!node || typeof node !== 'object') return propsList;
    let keys = [];
    try {
      keys = Object.keys(node);
    } catch (_) {
      return propsList;
    }

    for (const k of keys) {
      if (k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')) {
        const val = node[k];
        if (val && typeof val === 'object') {
          propsList.push(val);
        }
      }
    }

    for (const k of keys) {
      if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
        let fiber = node[k];
        for (let step = 0; step < 4 && fiber && typeof fiber === 'object'; step++) {
          if (fiber.memoizedProps && typeof fiber.memoizedProps === 'object') {
            propsList.push(fiber.memoizedProps);
          }
          fiber = fiber.return || null;
        }
      }
    }

    return propsList;
  }

  function getReactPropsOnNode(node) {
    const list = collectCandidatePropsFromNode(node);
    if (list.length === 0) return null;
    const withHandler = list.find((p) =>
      Object.keys(p).some((k) => /^on[A-Z]/.test(k) && typeof p[k] === 'function')
    );
    return withHandler || list[0];
  }

  function invokeReactHandlers(startEl, handlerNames, options = {}) {
    if (!startEl || !Array.isArray(handlerNames) || handlerNames.length === 0) {
      return { invoked: false, handler: '', tag: '' };
    }
    const maxDepth = options.maxDepth !== undefined ? Number(options.maxDepth) : 4;
    const stopAt = options.stopAt || null;
    const pageWin = getPageWindow(startEl, options.win);
    const { x, y } = getElementCenter(startEl);

    let cur = startEl;
    for (let depth = 0; depth <= maxDepth && cur; depth++) {
      if (stopAt && cur === stopAt) break;
      const propsList = collectCandidatePropsFromNode(cur);
      for (const props of propsList) {
        for (const handlerName of handlerNames) {
          const fn = props[handlerName];
          if (typeof fn !== 'function') continue;

          const eventType = handlerName.slice(2).toLowerCase();
          const MouseCtor =
            (pageWin && pageWin.MouseEvent) ||
            (typeof MouseEvent !== 'undefined' ? MouseEvent : null);
          const KeyCtor =
            (pageWin && pageWin.KeyboardEvent) ||
            (typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : null);
          const nativeCtor = eventType.startsWith('key') ? KeyCtor : MouseCtor;
          const nativeEvent = buildUIEvent(
            nativeCtor,
            eventType,
            Object.assign(
              {
                clientX: x,
                clientY: y,
                button: 0,
                buttons: eventType === 'mouseup' || eventType === 'click' ? 0 : 1,
                detail: 1,
              },
              options.eventProps || {}
            ),
            pageWin,
            cur
          );

          const synthEvent = Object.assign(
            {
              type: eventType,
              button: 0,
              buttons: 1,
              detail: 1,
              clientX: x,
              clientY: y,
              target: startEl,
              currentTarget: cur,
              bubbles: true,
              cancelable: true,
              defaultPrevented: false,
              nativeEvent,
              preventDefault() {
                this.defaultPrevented = true;
                if (nativeEvent && typeof nativeEvent.preventDefault === 'function') {
                  try {
                    nativeEvent.preventDefault();
                  } catch (_) {}
                }
              },
              stopPropagation() {
                if (nativeEvent && typeof nativeEvent.stopPropagation === 'function') {
                  try {
                    nativeEvent.stopPropagation();
                  } catch (_) {}
                }
              },
              persist() {},
              isDefaultPrevented() {
                return Boolean(this.defaultPrevented);
              },
              isPropagationStopped() {
                return false;
              },
            },
            options.eventProps || {}
          );

          try {
            fn(synthEvent);
            return {
              invoked: true,
              handler: handlerName,
              tag: String(cur.tagName || '').toLowerCase(),
            };
          } catch (_) {}
        }
      }
      cur = cur.parentElement || cur.parentNode || null;
    }

    return { invoked: false, handler: '', tag: '' };
  }

  function collectReactHandlerNames(startEl, maxDepth = 3) {
    const names = new Set();
    let cur = startEl;
    for (let depth = 0; depth <= maxDepth && cur; depth++) {
      for (const props of collectCandidatePropsFromNode(cur)) {
        for (const k of Object.keys(props)) {
          if (/^on[A-Z]/.test(k) && typeof props[k] === 'function') {
            names.add(k);
          }
        }
      }
      cur = cur.parentElement || cur.parentNode || null;
    }
    return Array.from(names).sort();
  }

  function runDomDiagnostics(doc, win) {
    const imRoot = doc ? doc.querySelector(SELECTORS.imRoot) : null;
    const leftPanel = doc ? doc.querySelector(SELECTORS.leftPanel) : null;
    const scrollEl = findScrollContainer(doc, win);
    const items = getConversationItems(doc);
    let dmCount = 0;
    let groupCount = 0;
    let grayCount = 0;
    let litCount = 0;
    let noneCount = 0;

    for (const itemEl of items) {
      const info = extractConversationInfo(itemEl);
      if (info.isGroup) groupCount++;
      else dmCount++;
      if (info.streak.status === 'gray') grayCount++;
      else if (info.streak.status === 'lit') litCount++;
      else noneCount++;
    }

    const headerTitleEl = doc ? doc.querySelector(SELECTORS.rightHeaderTitle) : null;
    const editorEl = findEditor(doc);
    const sendBtn = findSendButton(doc);
    const risk = detectRiskControl(doc, win);

    const firstItem = items[0] || null;
    const firstItemChild =
      firstItem && typeof firstItem.querySelector === 'function'
        ? firstItem.querySelector(SELECTORS.itemTitle) || firstItem
        : firstItem;
    const itemReactHandlers = firstItemChild
      ? collectReactHandlerNames(firstItemChild, 3)
      : [];
    const sendBtnReactHandlers = sendBtn ? collectReactHandlerNames(sendBtn, 3) : [];

    return {
      imRootFound: Boolean(imRoot),
      leftPanelFound: Boolean(leftPanel),
      scrollContainerFound: Boolean(scrollEl),
      scrollContainerClass: scrollEl ? getAttr(scrollEl, 'class') : '',
      scrollHeight: scrollEl ? Number(scrollEl.scrollHeight || 0) : 0,
      clientHeight: scrollEl ? Number(scrollEl.clientHeight || 0) : 0,
      mountedItems: items.length,
      dmCount,
      groupCount,
      grayCount,
      litCount,
      noneCount,
      rightHeaderTitle: normalizeText(headerTitleEl ? headerTitleEl.textContent : ''),
      editorFound: Boolean(editorEl),
      editorText: getEditorText(editorEl),
      sendButtonFound: Boolean(sendBtn),
      itemReactHandlers,
      sendBtnReactHandlers,
      riskControl: risk,
    };
  }

  function createInputOrCustomEvent(win, type, props, el) {
    const pageWin = getPageWindow(el, win);
    const safeProps = Object.assign({}, props || {});
    if ('view' in safeProps) delete safeProps.view;
    const InputCtor =
      (pageWin && pageWin.InputEvent) ||
      (typeof InputEvent === 'function' ? InputEvent : null);
    return buildUIEvent(InputCtor, type, safeProps, pageWin, el);
  }

  function createPasteEvent(win, text, el) {
    const pageWin = getPageWindow(el, win);
    const DataTransferCtor =
      (pageWin && pageWin.DataTransfer) ||
      (typeof DataTransfer === 'function' ? DataTransfer : null);
    let dt = null;
    if (DataTransferCtor) {
      try {
        dt = new DataTransferCtor();
        dt.setData('text/plain', text);
      } catch (_) {
        dt = null;
      }
    }
    if (!dt) {
      dt = {
        getData: (fmt) => (fmt === 'text/plain' || fmt === 'text' ? text : ''),
        setData: () => {},
        types: ['text/plain'],
      };
    }

    const ClipboardCtor =
      (pageWin && pageWin.ClipboardEvent) ||
      (typeof ClipboardEvent === 'function' ? ClipboardEvent : null);
    if (ClipboardCtor) {
      try {
        const evt = new ClipboardCtor('paste', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: dt,
        });
        if (!evt.clipboardData) {
          Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
        }
        return evt;
      } catch (_) {
        try {
          const evt = new ClipboardCtor('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
          });
          Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
          return evt;
        } catch (_) {}
      }
    }

    const EvtCtor = (pageWin && pageWin.Event) || (typeof Event === 'function' ? Event : null);
    if (typeof EvtCtor === 'function') {
      try {
        const evt = new EvtCtor('paste', { bubbles: true, cancelable: true, composed: true });
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
        return evt;
      } catch (_) {}
    }
    if (!isRealEventTarget(el, pageWin)) {
      return { type: 'paste', bubbles: true, cancelable: true, clipboardData: dt };
    }
    return null;
  }

  function dispatchEnterKey(editorEl, win) {
    if (!editorEl || typeof editorEl.dispatchEvent !== 'function') return;
    const pageWin = getPageWindow(editorEl, win);
    const KeyboardCtor =
      (pageWin && pageWin.KeyboardEvent) ||
      (typeof KeyboardEvent === 'function' ? KeyboardEvent : null);
    const keyProps = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      charCode: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    for (const type of ['keydown', 'keypress', 'keyup']) {
      const evt = buildUIEvent(KeyboardCtor, type, keyProps, pageWin, editorEl);
      dispatchSafeEvent(editorEl, evt, pageWin);
    }
  }

  class AutoFireEngine {
    constructor(options = {}) {
      this.doc = options.doc || (typeof document !== 'undefined' ? document : null);
      this.win = options.win || (typeof window !== 'undefined' ? window : null);
      this.storage = options.storage || new StorageAdapter();
      this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
      this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
      this.onStateChange =
        typeof options.onStateChange === 'function' ? options.onStateChange : () => {};

      this.timings = Object.assign(
        {
          openTimeoutMs: 4000,
          pollIntervalMs: 100,
          stepWaitMs: 150,
          readyTimeoutMs: 1500,
          clickVerifyMs: 800,
          reactVerifyMs: 700,
          enterVerifyMs: 1800,
          reorderWaitMs: 350,
          scrollWaitMs: 500,
          dryRunStepDelayMs: 80,
          highlightMs: 600,
        },
        options.timings || {}
      );

      this.running = false;
      this.stopRequested = false;
      this.mode = 'idle';
      this.logs = [];
      this.stats = {
        scanned: 0,
        grayFound: 0,
        sent: 0,
        wouldSend: 0,
        skipped: 0,
        failed: 0,
        stoppedReason: '',
      };
      this._sleepResolvers = new Set();
    }

    log(level, message) {
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(
        now.getMinutes()
      ).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      const entry = { time: timeStr, level, message: String(message) };
      this.logs.push(entry);
      if (this.logs.length > MAX_LOG_ENTRIES) {
        this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
      }
      this.onLog(entry, this.logs);
      return entry;
    }

    clearLogs() {
      this.logs = [];
      this.onStateChange(this.getSnapshot());
    }

    getSnapshot() {
      return {
        running: this.running,
        stopRequested: this.stopRequested,
        mode: this.mode,
        stats: Object.assign({}, this.stats),
        logs: this.logs.slice(),
      };
    }

    _notify() {
      this.onStateChange(this.getSnapshot());
    }

    sleep(ms) {
      const duration = Math.max(0, Number(ms) || 0);
      if (duration === 0 || this.stopRequested) return Promise.resolve();
      return new Promise((resolve) => {
        let timer = null;
        const finish = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          this._sleepResolvers.delete(finish);
          resolve();
        };
        this._sleepResolvers.add(finish);
        timer = setTimeout(finish, duration);
      });
    }

    stop(reason = '用户手动停止') {
      if (!this.running) return;
      this.stopRequested = true;
      if (!this.stats.stoppedReason) {
        this.stats.stoppedReason = reason;
      }
      for (const wake of Array.from(this._sleepResolvers)) {
        wake();
      }
      this.log('warn', `收到停止指令：${reason}`);
      this._notify();
    }

    async openConversationAndVerify(itemEl, info) {
      const { doc, win, timings } = this;
      if (!itemEl) {
        return { ok: false, reason: '会话元素不存在' };
      }

      const checkOpened = () => {
        const headerEl = doc ? doc.querySelector(SELECTORS.rightHeaderTitle) : null;
        const headerTitle = normalizeText(headerEl ? headerEl.textContent : '');
        const editorEl = findEditor(doc);
        const titleMatched = isTitleMatch(headerTitle, info.title);
        const currentItems = getConversationItems(doc);
        const matchedItem =
          currentItems.find((el) => extractConversationInfo(el).convKey === info.convKey) ||
          itemEl;
        const itemActive = Boolean(
          matchedItem &&
            matchedItem.classList &&
            typeof matchedItem.classList.contains === 'function' &&
            matchedItem.classList.contains('conversationConversationItemcurConversation')
        );
        return {
          opened: Boolean((titleMatched || (!headerTitle && itemActive)) && editorEl),
          editorEl,
          headerTitle,
        };
      };

      const already = checkOpened();
      if (already.opened) {
        return { ok: true, editorEl: already.editorEl, headerTitle: already.headerTitle };
      }

      const liveItem =
        getConversationItems(doc).find(
          (el) => extractConversationInfo(el).convKey === info.convKey
        ) || itemEl;

      if (typeof liveItem.scrollIntoView === 'function') {
        try {
          liveItem.scrollIntoView({ block: 'nearest' });
        } catch (_) {}
      }

      const clickTarget =
        (typeof liveItem.querySelector === 'function' &&
          (liveItem.querySelector(SELECTORS.itemTitle) ||
            liveItem.querySelector('.conversationConversationItemrowArea2'))) ||
        liveItem;
      const leftListWrapper = doc ? doc.querySelector(SELECTORS.leftListWrapper) : null;

      let lastHeaderTitle = already.headerTitle;
      const waitUntilOpened = async (stageDeadline) => {
        while (!this.stopRequested) {
          const state = checkOpened();
          lastHeaderTitle = state.headerTitle;
          if (state.opened) {
            return { ok: true, editorEl: state.editorEl, headerTitle: state.headerTitle };
          }
          if (Date.now() >= stageDeadline) break;
          await this.sleep(timings.pollIntervalMs);
        }
        return null;
      };

      const totalTimeout = Math.max(50, Number(timings.openTimeoutMs) || 4000);
      const totalDeadline = Date.now() + totalTimeout;
      const stage1Ms =
        totalTimeout >= 2500 ? 1200 : Math.max(20, Math.floor(totalTimeout * 0.4));
      const stage2Ms =
        totalTimeout >= 2500 ? 1000 : Math.max(20, Math.floor(totalTimeout * 0.3));

      // Stage 1: Full pointer+mouse click sequence on inner title/content node
      dispatchClickSequence(clickTarget, win);
      const res1 = await waitUntilOpened(Math.min(totalDeadline, Date.now() + stage1Ms));
      if (res1) return res1;
      if (this.stopRequested) {
        return { ok: false, reason: '任务已停止' };
      }

      // Stage 2: Full pointer+mouse sequence + .click() on conversation-item root
      dispatchClickSequence(liveItem, win);
      if (typeof liveItem.click === 'function') {
        try {
          liveItem.click();
        } catch (_) {}
      }
      const res2 = await waitUntilOpened(Math.min(totalDeadline, Date.now() + stage2Ms));
      if (res2) return res2;
      if (this.stopRequested) {
        return { ok: false, reason: '任务已停止' };
      }

      // Stage 3: React __reactProps$ / Fiber handler fallback
      const reactRes = invokeReactHandlers(
        clickTarget,
        ['onMouseDown', 'onPointerDown', 'onClick'],
        {
          maxDepth: 4,
          stopAt: leftListWrapper,
          win,
        }
      );
      const res3 = await waitUntilOpened(totalDeadline);
      if (res3) return res3;

      return {
        ok: false,
        reason: `打开会话超时或聊天窗口未切换（当前标题：${lastHeaderTitle || '空'}，React兜底：${
          reactRes && reactRes.invoked ? reactRes.handler : '未命中'
        }）`,
      };
    }

    async insertTextIntoEditor(editorEl, text) {
      const { doc, win, timings } = this;
      if (!editorEl) {
        return { ok: false, reason: '未找到聊天输入框' };
      }

      const existing = getEditorText(editorEl);
      if (existing.length > 0) {
        return {
          ok: false,
          skippedDraft: true,
          reason: '输入框内已有未发送草稿，跳过以免覆盖',
        };
      }

      if (typeof editorEl.focus === 'function') {
        try {
          editorEl.focus();
        } catch (_) {}
      }

      try {
        const pageWin = getPageWindow(editorEl, win);
        const sel = pageWin && typeof pageWin.getSelection === 'function' ? pageWin.getSelection() : null;
        if (sel && doc && typeof doc.createRange === 'function') {
          const line =
            (typeof editorEl.querySelector === 'function' && editorEl.querySelector('.ace-line')) ||
            editorEl;
          const range = doc.createRange();
          range.selectNodeContents(line);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (_) {}

      const hasText = () => getEditorText(editorEl).includes(text);
      const pageWin = getPageWindow(editorEl, win);

      // Strategy 1: ClipboardEvent('paste')
      dispatchSafeEvent(editorEl, createPasteEvent(win, text, editorEl), pageWin);
      await this.sleep(timings.stepWaitMs);

      // Strategy 2: InputEvent('beforeinput')
      if (!hasText()) {
        dispatchSafeEvent(
          editorEl,
          createInputOrCustomEvent(
            win,
            'beforeinput',
            {
              inputType: 'insertText',
              data: text,
              bubbles: true,
              cancelable: true,
            },
            editorEl
          ),
          pageWin
        );
        await this.sleep(timings.stepWaitMs);
      }

      // Strategy 3: document.execCommand('insertText') + input event
      if (!hasText()) {
        if (doc && typeof doc.execCommand === 'function') {
          try {
            doc.execCommand('insertText', false, text);
          } catch (_) {}
        }
        dispatchSafeEvent(
          editorEl,
          createInputOrCustomEvent(
            win,
            'input',
            {
              inputType: 'insertText',
              data: text,
              bubbles: true,
              cancelable: false,
            },
            editorEl
          ),
          pageWin
        );
        await this.sleep(timings.stepWaitMs);
      }

      const deadline = Date.now() + timings.readyTimeoutMs;
      while (!this.stopRequested) {
        const sendBtn = findSendButton(doc);
        if (hasText() && sendBtn) {
          return { ok: true, sendBtn };
        }
        if (Date.now() >= deadline) break;
        await this.sleep(timings.pollIntervalMs);
      }

      if (!hasText()) {
        return { ok: false, reason: '写入消息内容失败（编辑器未响应输入）' };
      }
      return { ok: false, reason: '写入消息后未检测到发送按钮' };
    }

    async triggerSendAndVerify(editorEl) {
      const { doc, win, timings } = this;
      const beforeCount = doc ? doc.querySelectorAll(SELECTORS.messageItem).length : 0;
      const msgInputRoot = doc ? doc.querySelector(SELECTORS.msgInputRoot) : null;

      const isSentConfirmed = () => {
        const currentText = getEditorText(editorEl);
        const afterCount = doc ? doc.querySelectorAll(SELECTORS.messageItem).length : 0;
        return currentText === '' || afterCount > beforeCount;
      };

      const waitSentUntil = async (deadline) => {
        while (!this.stopRequested) {
          if (isSentConfirmed()) {
            const risk = detectRiskControl(doc, win);
            if (risk.detected) return { ok: false, riskControl: risk };
            return { ok: true };
          }
          if (Date.now() >= deadline) break;
          await this.sleep(timings.pollIntervalMs);
        }
        return null;
      };

      // Stage 1: Full pointer+mouse click sequence on SVG send button
      const sendBtn = findSendButton(doc);
      if (sendBtn) {
        dispatchClickSequence(sendBtn, win);
      }
      const res1 = await waitSentUntil(Date.now() + timings.clickVerifyMs);
      if (res1) return res1;
      if (this.stopRequested) return { ok: false, reason: '任务已停止' };

      // Stage 2: React __reactProps$ / Fiber handler fallback on send button
      let reactSendRes = { invoked: false, handler: '', tag: '' };
      if (sendBtn) {
        reactSendRes = invokeReactHandlers(
          sendBtn,
          ['onClick', 'onMouseDown', 'onPointerDown'],
          {
            maxDepth: 3,
            stopAt: msgInputRoot,
            win,
          }
        );
        const res2 = await waitSentUntil(Date.now() + timings.reactVerifyMs);
        if (res2) return res2;
        if (this.stopRequested) return { ok: false, reason: '任务已停止' };
      }

      // Stage 3: Enter key + React onKeyDown fallback on editor
      if (editorEl && typeof editorEl.focus === 'function') {
        try {
          editorEl.focus();
        } catch (_) {}
      }
      const halfEnter = Math.max(20, Math.floor(timings.enterVerifyMs / 2));
      dispatchEnterKey(editorEl, win);
      const res3 = await waitSentUntil(Date.now() + halfEnter);
      if (res3) return res3;
      if (this.stopRequested) return { ok: false, reason: '任务已停止' };

      const reactEnterRes = invokeReactHandlers(editorEl, ['onKeyDown'], {
        maxDepth: 3,
        stopAt: msgInputRoot,
        win,
        eventProps: {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          charCode: 13,
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
        },
      });
      const res4 = await waitSentUntil(Date.now() + Math.max(20, timings.enterVerifyMs - halfEnter));
      if (res4) return res4;

      const risk = detectRiskControl(doc, win);
      if (risk.detected) return { ok: false, riskControl: risk };
      const isRedBtn = Boolean(
        sendBtn &&
          sendBtn.classList &&
          typeof sendBtn.classList.contains === 'function' &&
          sendBtn.classList.contains('messageMsgInputpublishRedBtn')
      );
      return {
        ok: false,
        reason: `发送后输入框未清空且消息列表未新增（按钮=${Boolean(
          sendBtn
        )}，红按钮=${isRedBtn}，React发送=${
          reactSendRes.invoked ? reactSendRes.handler : '无'
        }，React回车=${reactEnterRes.invoked ? reactEnterRes.handler : '无'}）`,
      };
    }

    _dispatchScroll(scrollEl) {
      if (!scrollEl || typeof scrollEl.dispatchEvent !== 'function') return;
      const pageWin = getPageWindow(scrollEl, this.win);
      const Evt = (pageWin && pageWin.Event) || (typeof Event === 'function' ? Event : null);
      if (Evt) {
        try {
          dispatchSafeEvent(scrollEl, new Evt('scroll', { bubbles: false }), pageWin);
          return;
        } catch (_) {}
      }
      if (!isRealEventTarget(scrollEl, pageWin)) {
        dispatchSafeEvent(scrollEl, { type: 'scroll' }, pageWin);
      }
    }

    async run(options = {}) {
      if (this.running) {
        this.log('warn', '已有续火任务正在运行中');
        return this.getSnapshot();
      }

      const settings = this.storage.getSettings();
      const isDryRun =
        typeof options.dryRun === 'boolean' ? options.dryRun : Boolean(settings.dryRun);

      this.running = true;
      this.stopRequested = false;
      this.mode = isDryRun ? 'dry-run' : 'running';
      this.stats = {
        scanned: 0,
        grayFound: 0,
        sent: 0,
        wouldSend: 0,
        skipped: 0,
        failed: 0,
        stoppedReason: '',
      };

      this.log(
        'info',
        isDryRun
          ? '开始试跑预览（Dry Run，不会真实发送消息）...'
          : '开始自动续火任务...'
      );
      this._notify();

      const seenKeys = new Set();
      const processedKeys = new Set();
      let consecutiveFailures = 0;
      let bottomNoProgressCount = 0;

      try {
        const scrollEl = findScrollContainer(this.doc, this.win);
        const initialItems = getConversationItems(this.doc);
        if (!scrollEl && initialItems.length === 0) {
          this.stats.stoppedReason = '未检测到抖音聊天列表 DOM';
          this.log('error', this.stats.stoppedReason);
          this.mode = 'error';
          return this.getSnapshot();
        }

        if (scrollEl) {
          scrollEl.scrollTop = 0;
          this._dispatchScroll(scrollEl);
          await this.sleep(Math.min(250, this.timings.scrollWaitMs));
        }

        while (!this.stopRequested) {
          const risk = detectRiskControl(this.doc, this.win);
          if (risk.detected) {
            this.stats.stoppedReason = risk.reason;
            this.mode = 'halted';
            this.log('error', `[熔断] ${risk.reason}`);
            break;
          }

          const items = getConversationItems(this.doc);
          const infos = [];
          let limitReached = false;

          for (const itemEl of items) {
            const info = extractConversationInfo(itemEl);
            if (!seenKeys.has(info.convKey)) {
              if (seenKeys.size >= settings.maxScanCount) {
                limitReached = true;
                break;
              }
              seenKeys.add(info.convKey);
              this.stats.scanned = seenKeys.size;
              if (info.streak.status === 'gray') {
                this.stats.grayFound++;
              }
            }
            infos.push(info);
          }

          let target = null;
          for (const info of infos) {
            if (processedKeys.has(info.convKey)) continue;

            if (info.streak.status !== 'gray') {
              processedKeys.add(info.convKey);
              continue;
            }

            if (settings.skipGroups && info.isGroup) {
              processedKeys.add(info.convKey);
              this.stats.skipped++;
              this.log('info', `[跳过] 群聊：${info.title || '(未命名群聊)'}`);
              continue;
            }

            if (isBlacklisted(info.title, settings.blacklistText)) {
              processedKeys.add(info.convKey);
              this.stats.skipped++;
              this.log('info', `[跳过] 黑名单好友：${info.title}`);
              continue;
            }

            if (this.storage.isSentToday(info.convKey)) {
              processedKeys.add(info.convKey);
              this.stats.skipped++;
              this.log('info', `[跳过] 今日已续火：${info.title}`);
              continue;
            }

            target = info;
            break;
          }

          if (target) {
            processedKeys.add(target.convKey);
            const msg = pickMessage(settings.messagesText, this.rng);

            if (isDryRun) {
              this.stats.wouldSend++;
              this.log(
                'info',
                `[试跑] 命中灰火：${target.title}（${target.streak.text || '未点燃'}）-> 预计发送「${msg}」`
              );
              if (target.itemEl && target.itemEl.style && this.timings.highlightMs > 0) {
                const prevOutline = target.itemEl.style.outline || '';
                target.itemEl.style.outline = '2px solid #fe2c55';
                setTimeout(() => {
                  if (target.itemEl && target.itemEl.style) {
                    target.itemEl.style.outline = prevOutline;
                  }
                }, this.timings.highlightMs);
              }
              this._notify();
              await this.sleep(this.timings.dryRunStepDelayMs);
              continue;
            }

            const openRes = await this.openConversationAndVerify(target.itemEl, target);
            if (!openRes.ok) {
              this.stats.failed++;
              consecutiveFailures++;
              this.log('error', `[失败] ${target.title}：${openRes.reason}`);
              this._notify();
              if (consecutiveFailures >= settings.maxConsecutiveFailures) {
                this.stats.stoppedReason = `连续失败 ${consecutiveFailures} 次，已自动熔断`;
                this.mode = 'halted';
                this.log('error', `[熔断] ${this.stats.stoppedReason}`);
                break;
              }
              continue;
            }

            const insertRes = await this.insertTextIntoEditor(openRes.editorEl, msg);
            if (insertRes.skippedDraft) {
              this.stats.skipped++;
              this.log('warn', `[跳过] ${target.title}：${insertRes.reason}`);
              this._notify();
              continue;
            }
            if (!insertRes.ok) {
              this.stats.failed++;
              consecutiveFailures++;
              this.log('error', `[失败] ${target.title}：${insertRes.reason}`);
              this._notify();
              if (consecutiveFailures >= settings.maxConsecutiveFailures) {
                this.stats.stoppedReason = `连续失败 ${consecutiveFailures} 次，已自动熔断`;
                this.mode = 'halted';
                this.log('error', `[熔断] ${this.stats.stoppedReason}`);
                break;
              }
              continue;
            }

            const sendRes = await this.triggerSendAndVerify(openRes.editorEl);
            if (sendRes.riskControl) {
              this.stats.failed++;
              this.stats.stoppedReason = sendRes.riskControl.reason;
              this.mode = 'halted';
              this.log('error', `[熔断] ${sendRes.riskControl.reason}`);
              this._notify();
              break;
            }
            if (!sendRes.ok) {
              this.stats.failed++;
              consecutiveFailures++;
              this.log('error', `[失败] ${target.title}：${sendRes.reason}`);
              this._notify();
              if (consecutiveFailures >= settings.maxConsecutiveFailures) {
                this.stats.stoppedReason = `连续失败 ${consecutiveFailures} 次，已自动熔断`;
                this.mode = 'halted';
                this.log('error', `[熔断] ${this.stats.stoppedReason}`);
                break;
              }
              continue;
            }

            consecutiveFailures = 0;
            this.stats.sent++;
            this.storage.markSentToday(target.convKey, {
              title: target.title,
              isGroup: target.isGroup,
              message: msg,
              streakText: target.streak.text,
            });
            this.log(
              'success',
              `[成功] 已向 ${target.title} 发送「${msg}」（${target.streak.text || '灰火'}）`
            );
            this._notify();

            if (this.stats.sent >= settings.maxSendPerRun) {
              this.stats.stoppedReason = `已达到单次发送上限（${settings.maxSendPerRun}）`;
              this.log('info', this.stats.stoppedReason);
              break;
            }

            const low = Math.max(0, Math.min(settings.minDelaySec, settings.maxDelaySec));
            const high = Math.max(low, Math.max(settings.minDelaySec, settings.maxDelaySec));
            const randSec = low + this.rng() * (high - low);
            const delayMs = Math.round(randSec * 1000);
            if (delayMs > 0) {
              await this.sleep(delayMs);
            }
            if (!this.stopRequested && this.timings.reorderWaitMs > 0) {
              await this.sleep(this.timings.reorderWaitMs);
            }
            continue;
          }

          // No remaining candidate in current viewport
          if (limitReached) {
            this.stats.stoppedReason = `已达到最大扫描数上限（${settings.maxScanCount}）`;
            this.log('info', this.stats.stoppedReason);
            break;
          }

          if (!scrollEl) {
            this.stats.stoppedReason = '已完成当前列表扫描';
            break;
          }

          const prevTop = Number(scrollEl.scrollTop || 0);
          const clientH = Number(scrollEl.clientHeight || 0);
          const step = Math.max(200, Math.floor((clientH || 500) * 0.72));
          scrollEl.scrollTop = prevTop + step;
          this._dispatchScroll(scrollEl);
          await this.sleep(this.timings.scrollWaitMs);

          const newTop = Number(scrollEl.scrollTop || 0);
          const newClientH = Number(scrollEl.clientHeight || 0);
          const newScrollH = Number(scrollEl.scrollHeight || 0);

          if (
            newTop === prevTop &&
            (newTop + newClientH >= newScrollH - 6 || newScrollH <= newClientH)
          ) {
            bottomNoProgressCount++;
            if (bottomNoProgressCount >= 2) {
              this.stats.stoppedReason = '已扫描至消息列表底部';
              break;
            }
          } else if (newTop === prevTop) {
            bottomNoProgressCount++;
            if (bottomNoProgressCount >= 2) {
              this.stats.stoppedReason = '列表滚动位置未变化，扫描结束';
              break;
            }
          } else {
            bottomNoProgressCount = 0;
          }
        }

        if (this.stopRequested && this.mode !== 'halted') {
          this.mode = 'stopped';
        } else if (this.mode !== 'halted' && this.mode !== 'error') {
          this.mode = 'done';
        }

        const summary = isDryRun
          ? `试跑完成：共扫描 ${this.stats.scanned} 个会话，发现灰火 ${this.stats.grayFound} 个，预计发送 ${this.stats.wouldSend} 人，跳过 ${this.stats.skipped} 人`
          : `任务结束：共扫描 ${this.stats.scanned} 个会话，发现灰火 ${this.stats.grayFound} 个，成功发送 ${this.stats.sent} 人，跳过 ${this.stats.skipped} 人，失败 ${this.stats.failed} 人`;
        this.log('info', summary);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err || '未知错误');
        this.mode = 'error';
        this.stats.stoppedReason = `运行异常：${msg}`;
        this.log('error', `[异常] ${msg}`);
      } finally {
        this.running = false;
        this._notify();
      }

      return this.getSnapshot();
    }
  }

  function createEl(doc, tag, props = {}, children = []) {
    const el = doc.createElement(tag);
    if (props.id) el.id = props.id;
    if (props.className) el.className = props.className;
    if (props.text !== undefined) el.textContent = props.text;
    if (props.type) el.type = props.type;
    if (props.placeholder) el.placeholder = props.placeholder;
    if (props.value !== undefined) el.value = props.value;
    if (props.checked !== undefined) el.checked = Boolean(props.checked);
    if (props.min !== undefined) el.min = String(props.min);
    if (props.max !== undefined) el.max = String(props.max);
    if (props.step !== undefined) el.step = String(props.step);
    if (props.rows !== undefined) el.rows = Number(props.rows);
    if (props.style) el.setAttribute('style', props.style);
    if (props.title) el.title = props.title;
    for (const child of children) {
      if (child) el.appendChild(child);
    }
    return el;
  }

  function mountBrowserApp() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    if (window.__DY_AUTO_FIRE_MOUNTED__) return window.__DY_AUTO_FIRE_MOUNTED__;

    const doc = document;
    const win = window;
    const storage = new StorageAdapter();
    const engine = new AutoFireEngine({ doc, win, storage });

    let currentTab = 'main';
    let nextScheduledAt = null;
    let lastScheduleSig = '';

    const getScheduleSig = (s) => `${s.scheduleEnabled}|${s.scheduleTime}|${s.scheduleJitterMin}`;

    function refreshNextSchedule(force = false) {
      const s = storage.getSettings();
      const sig = getScheduleSig(s);
      if (!s.scheduleEnabled) {
        nextScheduledAt = null;
        lastScheduleSig = sig;
        return;
      }
      if (force || sig !== lastScheduleSig || !nextScheduledAt) {
        lastScheduleSig = sig;
        nextScheduledAt = computeNextScheduleTime(s, storage.getMeta());
      }
    }

    refreshNextSchedule(true);

    // Inject scoped styles
    const styleEl = doc.createElement('style');
    styleEl.textContent = `
      #${PANEL_ID} {
        position: fixed;
        top: 72px;
        right: 20px;
        width: 344px;
        z-index: 2147483000;
        background: rgba(22, 24, 35, 0.96);
        color: #f5f6fa;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 12px;
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.52);
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 12px;
        line-height: 1.45;
        backdrop-filter: blur(10px);
        overflow: hidden;
        user-select: none;
      }
      #${PANEL_ID}.is-collapsed {
        width: auto;
        border-radius: 999px;
      }
      #${PANEL_ID} * {
        box-sizing: border-box;
      }
      #${PANEL_ID} .dy-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        background: rgba(255, 255, 255, 0.04);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        cursor: move;
      }
      #${PANEL_ID}.is-collapsed .dy-header {
        border-bottom: none;
        padding: 8px 14px;
        gap: 10px;
      }
      #${PANEL_ID} .dy-title {
        display: flex;
        align-items: center;
        gap: 7px;
        font-weight: 600;
        font-size: 13px;
      }
      #${PANEL_ID} .dy-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #8c8f9e;
        flex-shrink: 0;
      }
      #${PANEL_ID} .dy-dot.running { background: #10b981; box-shadow: 0 0 8px #10b981; }
      #${PANEL_ID} .dy-dot.dry-run { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
      #${PANEL_ID} .dy-dot.halted, #${PANEL_ID} .dy-dot.error { background: #ef4444; box-shadow: 0 0 8px #ef4444; }
      #${PANEL_ID} .dy-icon-btn {
        background: rgba(255,255,255,0.08);
        color: #f5f6fa;
        border: none;
        border-radius: 6px;
        padding: 3px 8px;
        cursor: pointer;
        font-size: 12px;
      }
      #${PANEL_ID} .dy-icon-btn:hover { background: rgba(255,255,255,0.16); }
      #${PANEL_ID} .dy-tabs {
        display: flex;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.02);
      }
      #${PANEL_ID} .dy-tab {
        flex: 1;
        padding: 8px 0;
        text-align: center;
        cursor: pointer;
        color: #a6a8b2;
        border: none;
        background: transparent;
        font-size: 12px;
        border-bottom: 2px solid transparent;
      }
      #${PANEL_ID} .dy-tab.active {
        color: #fff;
        font-weight: 600;
        border-bottom-color: #fe2c55;
      }
      #${PANEL_ID} .dy-body {
        padding: 12px;
        max-height: 490px;
        overflow-y: auto;
      }
      #${PANEL_ID} .dy-btn-row {
        display: flex;
        gap: 8px;
        margin-bottom: 10px;
      }
      #${PANEL_ID} .dy-btn {
        flex: 1;
        padding: 7px 10px;
        border-radius: 8px;
        border: 1px solid rgba(255,255,255,0.12);
        background: rgba(255,255,255,0.08);
        color: #fff;
        cursor: pointer;
        font-size: 12px;
        font-weight: 500;
      }
      #${PANEL_ID} .dy-btn:hover { background: rgba(255,255,255,0.15); }
      #${PANEL_ID} .dy-btn.primary {
        background: #fe2c55;
        border-color: #fe2c55;
      }
      #${PANEL_ID} .dy-btn.primary:hover { background: #e6264c; }
      #${PANEL_ID} .dy-btn.danger {
        background: rgba(239, 68, 68, 0.2);
        border-color: rgba(239, 68, 68, 0.5);
        color: #fca5a5;
      }
      #${PANEL_ID} .dy-stats {
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: 6px;
        margin-bottom: 10px;
      }
      #${PANEL_ID} .dy-stat {
        background: rgba(255,255,255,0.05);
        border-radius: 8px;
        padding: 6px 4px;
        text-align: center;
      }
      #${PANEL_ID} .dy-stat-num {
        font-size: 14px;
        font-weight: 700;
        color: #fff;
      }
      #${PANEL_ID} .dy-stat-lbl {
        font-size: 10px;
        color: #a6a8b2;
      }
      #${PANEL_ID} .dy-meta-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 7px 9px;
        border-radius: 8px;
        background: rgba(255,255,255,0.04);
        margin-bottom: 10px;
        color: #d0d2dc;
      }
      #${PANEL_ID} .dy-field {
        margin-bottom: 10px;
      }
      #${PANEL_ID} .dy-field label {
        display: block;
        margin-bottom: 4px;
        color: #d0d2dc;
        font-size: 11px;
      }
      #${PANEL_ID} input[type="text"],
      #${PANEL_ID} input[type="number"],
      #${PANEL_ID} input[type="time"],
      #${PANEL_ID} textarea {
        width: 100%;
        background: rgba(0,0,0,0.32);
        color: #fff;
        border: 1px solid rgba(255,255,255,0.16);
        border-radius: 6px;
        padding: 6px 8px;
        font-size: 12px;
        font-family: inherit;
        user-select: text;
      }
      #${PANEL_ID} .dy-switch-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 8px;
        color: #e4e6ef;
      }
      #${PANEL_ID} .dy-grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      #${PANEL_ID} .dy-logs {
        background: rgba(0,0,0,0.34);
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 8px;
        padding: 8px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        user-select: text;
      }
      #${PANEL_ID} .dy-log-line {
        margin-bottom: 4px;
        word-break: break-all;
      }
      #${PANEL_ID} .dy-log-line.info { color: #d1d5db; }
      #${PANEL_ID} .dy-log-line.success { color: #34d399; }
      #${PANEL_ID} .dy-log-line.warn { color: #fbbf24; }
      #${PANEL_ID} .dy-log-line.error { color: #f87171; }
    `;
    (doc.head || doc.documentElement).appendChild(styleEl);

    const panel = createEl(doc, 'div', { id: PANEL_ID });

    // Header
    const dotEl = createEl(doc, 'span', { className: 'dy-dot' });
    const statusTextEl = createEl(doc, 'span', { text: '抖音续火助手' });
    const titleWrap = createEl(doc, 'div', { className: 'dy-title' }, [dotEl, statusTextEl]);
    const collapseBtn = createEl(doc, 'button', { className: 'dy-icon-btn', text: '—' });
    const headerEl = createEl(doc, 'div', { className: 'dy-header' }, [titleWrap, collapseBtn]);

    // Tabs
    const tabBtns = {
      main: createEl(doc, 'button', { className: 'dy-tab active', text: '主控' }),
      settings: createEl(doc, 'button', { className: 'dy-tab', text: '设置' }),
      logs: createEl(doc, 'button', { className: 'dy-tab', text: '日志' }),
    };
    const tabsEl = createEl(doc, 'div', { className: 'dy-tabs' }, [
      tabBtns.main,
      tabBtns.settings,
      tabBtns.logs,
    ]);

    const bodyEl = createEl(doc, 'div', { className: 'dy-body' });
    panel.appendChild(headerEl);
    panel.appendChild(tabsEl);
    panel.appendChild(bodyEl);
    (doc.body || doc.documentElement).appendChild(panel);

    // Drag support on header
    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    headerEl.addEventListener('mousedown', (e) => {
      if (e.target === collapseBtn) return;
      dragging = true;
      const rect = panel.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
    });
    win.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const maxX = Math.max(0, win.innerWidth - panel.offsetWidth);
      const maxY = Math.max(0, win.innerHeight - panel.offsetHeight);
      const left = Math.min(maxX, Math.max(0, e.clientX - dragOffsetX));
      const top = Math.min(maxY, Math.max(0, e.clientY - dragOffsetY));
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.right = 'auto';
    });
    win.addEventListener('mouseup', () => {
      dragging = false;
    });

    function applyCollapsed(collapsed) {
      if (collapsed) {
        panel.classList.add('is-collapsed');
        tabsEl.style.display = 'none';
        bodyEl.style.display = 'none';
        collapseBtn.textContent = '展开';
        statusTextEl.textContent = '🔥 续火';
      } else {
        panel.classList.remove('is-collapsed');
        tabsEl.style.display = 'flex';
        bodyEl.style.display = 'block';
        collapseBtn.textContent = '—';
        updateHeaderStatus();
      }
    }

    function updateHeaderStatus() {
      const snap = engine.getSnapshot();
      dotEl.className = `dy-dot ${snap.mode}`;
      if (panel.classList.contains('is-collapsed')) {
        statusTextEl.textContent = snap.running ? '🔥 运行中' : '🔥 续火';
        return;
      }
      const modeMap = {
        idle: '空闲',
        running: '运行中',
        'dry-run': '试跑中',
        done: '已完成',
        stopped: '已停止',
        halted: '已熔断',
        error: '异常',
      };
      statusTextEl.textContent = `抖音续火 · ${modeMap[snap.mode] || '空闲'}`;
    }

    function renderLogLines(container, list) {
      container.textContent = '';
      if (!list.length) {
        container.appendChild(
          createEl(doc, 'div', { className: 'dy-log-line info', text: '暂无日志' })
        );
        return;
      }
      for (const entry of list) {
        container.appendChild(
          createEl(doc, 'div', {
            className: `dy-log-line ${entry.level}`,
            text: `[${entry.time}] ${entry.message}`,
          })
        );
      }
    }

    function renderBody() {
      bodyEl.textContent = '';
      const snap = engine.getSnapshot();
      const settings = storage.getSettings();

      for (const key of Object.keys(tabBtns)) {
        tabBtns[key].className = `dy-tab${currentTab === key ? ' active' : ''}`;
      }
      updateHeaderStatus();

      if (currentTab === 'main') {
        const startStopBtn = createEl(doc, 'button', {
          className: `dy-btn ${snap.running ? 'danger' : 'primary'}`,
          text: snap.running ? '⏹ 停止' : '▶ 开始续火',
        });
        startStopBtn.addEventListener('click', () => {
          if (engine.running) {
            engine.stop();
          } else {
            engine.run({ dryRun: settings.dryRun });
          }
        });

        const dryRunBtn = createEl(doc, 'button', {
          className: 'dy-btn',
          text: '🧪 试跑预览',
        });
        dryRunBtn.addEventListener('click', () => {
          if (!engine.running) engine.run({ dryRun: true });
        });

        const diagBtn = createEl(doc, 'button', {
          className: 'dy-btn',
          text: '🔍 DOM 自检',
        });
        diagBtn.addEventListener('click', () => {
          const d = runDomDiagnostics(doc, win);
          const itemHandlers = d.itemReactHandlers.length ? d.itemReactHandlers.join(',') : '无';
          const sendHandlers = d.sendBtnReactHandlers.length ? d.sendBtnReactHandlers.join(',') : '无';
          engine.log(
            d.editorFound && d.mountedItems > 0 ? 'success' : 'warn',
            `[DOM自检] IM根=${d.imRootFound ? '✓' : '✗'} 滚动容器=${
              d.scrollContainerFound ? '✓' : '✗'
            }(${d.scrollHeight}/${d.clientHeight}) 会话=${d.mountedItems}(私${d.dmCount}/群${
              d.groupCount
            }, 灰${d.grayCount}/彩${d.litCount}/无${d.noneCount}) 标题=${
              d.rightHeaderTitle || '无'
            } 输入框=${d.editorFound ? '✓' : '✗'} 发送按钮=${
              d.sendButtonFound ? '✓' : '✗'
            } 会话React=[${itemHandlers}] 发送React=[${sendHandlers}]${
              d.riskControl.detected ? ' ⚠️' + d.riskControl.reason : ''
            }`
          );
          renderBody();
        });

        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-btn-row' }, [startStopBtn, dryRunBtn, diagBtn])
        );

        const makeStat = (num, lbl) =>
          createEl(doc, 'div', { className: 'dy-stat' }, [
            createEl(doc, 'div', { className: 'dy-stat-num', text: String(num) }),
            createEl(doc, 'div', { className: 'dy-stat-lbl', text: lbl }),
          ]);

        const sendNum = snap.mode === 'dry-run' || settings.dryRun ? snap.stats.wouldSend : snap.stats.sent;
        const sendLbl = snap.mode === 'dry-run' || settings.dryRun ? '预计发送' : '成功发送';

        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-stats' }, [
            makeStat(snap.stats.scanned, '已扫描'),
            makeStat(snap.stats.grayFound, '灰火'),
            makeStat(sendNum, sendLbl),
            makeStat(snap.stats.skipped, '跳过'),
            makeStat(snap.stats.failed, '失败'),
          ])
        );

        const todayCount = storage.getSentTodayCount();
        const clearBtn = createEl(doc, 'button', { className: 'dy-icon-btn', text: '清空今日记录' });
        clearBtn.addEventListener('click', () => {
          storage.clearSentToday();
          engine.log('info', '已清空今日发送记录');
          renderBody();
        });
        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-meta-row' }, [
            createEl(doc, 'span', { text: `今日已续火：${todayCount} 人` }),
            clearBtn,
          ])
        );

        if (settings.scheduleEnabled && nextScheduledAt) {
          const dt = new Date(nextScheduledAt);
          const schedStr = `${getLocalDateStr(dt)} ${String(dt.getHours()).padStart(
            2,
            '0'
          )}:${String(dt.getMinutes()).padStart(2, '0')}`;
          bodyEl.appendChild(
            createEl(doc, 'div', { className: 'dy-meta-row' }, [
              createEl(doc, 'span', { text: `下次定时：${schedStr}` }),
              createEl(doc, 'span', { text: `浮动 0~${settings.scheduleJitterMin} 分` }),
            ])
          );
        }

        const recentLogs = createEl(doc, 'div', { className: 'dy-logs' });
        renderLogLines(recentLogs, snap.logs.slice(-5));
        bodyEl.appendChild(recentLogs);
      } else if (currentTab === 'settings') {
        const msgArea = createEl(doc, 'textarea', {
          rows: 3,
          value: settings.messagesText,
          placeholder: '每行一条消息，多条时随机选择，默认 🔥',
        });
        const blackArea = createEl(doc, 'textarea', {
          rows: 3,
          value: settings.blacklistText,
          placeholder: '每行一个要排除的好友昵称或关键词',
        });

        const makeCheck = (label, checked) => {
          const cb = createEl(doc, 'input', { type: 'checkbox', checked });
          const row = createEl(doc, 'label', { className: 'dy-switch-row' }, [
            createEl(doc, 'span', { text: label }),
            cb,
          ]);
          return { row, cb };
        };

        const skipGroupsSw = makeCheck('跳过群聊（仅续私聊）', settings.skipGroups);
        const dryRunSw = makeCheck('默认试跑模式（Dry Run，不真发）', settings.dryRun);
        const autoOpenSw = makeCheck('打开页面自动执行（每日一次）', settings.autoRunOnOpen);
        const schedSw = makeCheck('挂机每日定时执行', settings.scheduleEnabled);

        const schedTimeInput = createEl(doc, 'input', {
          type: 'time',
          value: settings.scheduleTime,
        });
        const schedJitterInput = createEl(doc, 'input', {
          type: 'number',
          min: 0,
          max: 180,
          value: settings.scheduleJitterMin,
        });
        const maxScanInput = createEl(doc, 'input', {
          type: 'number',
          min: 1,
          max: 2000,
          value: settings.maxScanCount,
        });
        const maxSendInput = createEl(doc, 'input', {
          type: 'number',
          min: 1,
          max: 500,
          value: settings.maxSendPerRun,
        });
        const minDelayInput = createEl(doc, 'input', {
          type: 'number',
          min: 0,
          max: 60,
          step: 0.5,
          value: settings.minDelaySec,
        });
        const maxDelayInput = createEl(doc, 'input', {
          type: 'number',
          min: 0,
          max: 120,
          step: 0.5,
          value: settings.maxDelaySec,
        });
        const failLimitInput = createEl(doc, 'input', {
          type: 'number',
          min: 1,
          max: 20,
          value: settings.maxConsecutiveFailures,
        });

        const field = (lbl, inputEl) =>
          createEl(doc, 'div', { className: 'dy-field' }, [
            createEl(doc, 'label', { text: lbl }),
            inputEl,
          ]);

        bodyEl.appendChild(field('发送文案（每行一条，多条随机）', msgArea));
        bodyEl.appendChild(field('黑名单昵称（每行一个）', blackArea));
        bodyEl.appendChild(skipGroupsSw.row);
        bodyEl.appendChild(dryRunSw.row);
        bodyEl.appendChild(autoOpenSw.row);
        bodyEl.appendChild(schedSw.row);

        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-grid-2' }, [
            field('定时时间 (HH:mm)', schedTimeInput),
            field('随机浮动 (分钟)', schedJitterInput),
            field('最大扫描会话数', maxScanInput),
            field('单次发送上限', maxSendInput),
            field('最小间隔 (秒)', minDelayInput),
            field('最大间隔 (秒)', maxDelayInput),
          ])
        );
        bodyEl.appendChild(field('连续失败熔断阈值', failLimitInput));

        const saveBtn = createEl(doc, 'button', { className: 'dy-btn primary', text: '💾 保存设置' });
        saveBtn.addEventListener('click', () => {
          storage.saveSettings({
            messagesText: msgArea.value,
            blacklistText: blackArea.value,
            skipGroups: skipGroupsSw.cb.checked,
            dryRun: dryRunSw.cb.checked,
            autoRunOnOpen: autoOpenSw.cb.checked,
            scheduleEnabled: schedSw.cb.checked,
            scheduleTime: schedTimeInput.value,
            scheduleJitterMin: Number(schedJitterInput.value),
            maxScanCount: Number(maxScanInput.value),
            maxSendPerRun: Number(maxSendInput.value),
            minDelaySec: Number(minDelayInput.value),
            maxDelaySec: Number(maxDelayInput.value),
            maxConsecutiveFailures: Number(failLimitInput.value),
          });
          refreshNextSchedule(true);
          engine.log('success', '设置已保存');
          renderBody();
        });

        const resetBtn = createEl(doc, 'button', { className: 'dy-btn', text: '↺ 恢复默认' });
        resetBtn.addEventListener('click', () => {
          storage.resetSettings();
          refreshNextSchedule(true);
          engine.log('info', '设置已恢复默认值');
          renderBody();
        });

        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-btn-row' }, [saveBtn, resetBtn])
        );
      } else if (currentTab === 'logs') {
        const copyBtn = createEl(doc, 'button', { className: 'dy-btn', text: '📋 复制日志' });
        copyBtn.addEventListener('click', async () => {
          const text = engine.logs.map((l) => `[${l.time}] [${l.level}] ${l.message}`).join('\n');
          if (win.navigator && win.navigator.clipboard && win.navigator.clipboard.writeText) {
            try {
              await win.navigator.clipboard.writeText(text);
              engine.log('info', '日志已复制到剪贴板');
            } catch (_) {}
          }
        });
        const clearLogBtn = createEl(doc, 'button', { className: 'dy-btn', text: '🗑 清空日志' });
        clearLogBtn.addEventListener('click', () => {
          engine.clearLogs();
          renderBody();
        });
        bodyEl.appendChild(
          createEl(doc, 'div', { className: 'dy-btn-row' }, [copyBtn, clearLogBtn])
        );
        const logBox = createEl(doc, 'div', { className: 'dy-logs' });
        renderLogLines(logBox, snap.logs.slice().reverse());
        bodyEl.appendChild(logBox);
      }
    }

    collapseBtn.addEventListener('click', () => {
      const cur = storage.getSettings().panelCollapsed;
      const next = !cur;
      storage.saveSettings({ panelCollapsed: next });
      applyCollapsed(next);
    });

    for (const [key, btn] of Object.entries(tabBtns)) {
      btn.addEventListener('click', () => {
        currentTab = key;
        renderBody();
      });
    }

    engine.onLog = () => {
      if (currentTab === 'main' || currentTab === 'logs') {
        renderBody();
      } else {
        updateHeaderStatus();
      }
    };
    engine.onStateChange = () => {
      updateHeaderStatus();
      if (currentTab === 'main') renderBody();
    };

    applyCollapsed(storage.getSettings().panelCollapsed);
    renderBody();

    // Register Tampermonkey / ScriptCat menu commands
    if (typeof GM_registerMenuCommand === 'function') {
      try {
        GM_registerMenuCommand('展开/收起续火面板', () => {
          const next = !storage.getSettings().panelCollapsed;
          storage.saveSettings({ panelCollapsed: next });
          applyCollapsed(next);
        });
        GM_registerMenuCommand('立即开始续火', () => {
          if (!engine.running) engine.run({ dryRun: storage.getSettings().dryRun });
        });
        GM_registerMenuCommand('试跑预览 (Dry Run)', () => {
          if (!engine.running) engine.run({ dryRun: true });
        });
        GM_registerMenuCommand('清空今日发送记录', () => {
          storage.clearSentToday();
          engine.log('info', '已通过菜单清空今日发送记录');
          renderBody();
        });
      } catch (_) {}
    }

    // Scheduler: auto-run on open & daily scheduled heartbeat
    (function initScheduler() {
      let openCheckCount = 0;
      const openPoll = setInterval(() => {
        openCheckCount++;
        const items = getConversationItems(doc);
        if (items.length > 0 || openCheckCount >= 30) {
          clearInterval(openPoll);
          const s = storage.getSettings();
          const today = getLocalDateStr();
          const meta = storage.getMeta();
          if (items.length > 0 && s.autoRunOnOpen && meta.lastAutoOpenDate !== today) {
            const delayMs = 3000 + Math.floor(Math.random() * 3000);
            engine.log(
              'info',
              `已开启「打开页面自动执行」，将在 ${Math.round(delayMs / 1000)} 秒后开始...`
            );
            setTimeout(() => {
              const latest = storage.getSettings();
              const latestMeta = storage.getMeta();
              const curToday = getLocalDateStr();
              if (!engine.running && latest.autoRunOnOpen && latestMeta.lastAutoOpenDate !== curToday) {
                storage.saveMeta({ lastAutoOpenDate: curToday });
                engine.run({ dryRun: latest.dryRun });
              }
            }, delayMs);
          }
        }
      }, 1000);

      setInterval(() => {
        const s = storage.getSettings();
        refreshNextSchedule(false);
        if (!s.scheduleEnabled || !nextScheduledAt || engine.running) return;
        const nowMs = Date.now();
        const today = getLocalDateStr(new Date(nowMs));
        const meta = storage.getMeta();
        if (nowMs >= nextScheduledAt && meta.lastScheduledDate !== today) {
          storage.saveMeta({ lastScheduledDate: today });
          nextScheduledAt = null;
          engine.log('info', '定时续火时间已到，开始自动执行...');
          engine.run({ dryRun: s.dryRun }).finally(() => {
            refreshNextSchedule(true);
            renderBody();
          });
        }
      }, 15000);
    })();

    const api = { storage, engine };
    win.__DY_AUTO_FIRE_MOUNTED__ = api;
    return api;
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountBrowserApp);
    } else {
      mountBrowserApp();
    }
  }

  const exportsObj = {
    PANEL_ID,
    STORAGE_KEYS,
    SELECTORS,
    RISK_KEYWORDS,
    DEFAULT_SETTINGS,
    normalizeText,
    classifyStreakSrc,
    classifyStreak,
    isGroupConversation,
    normalizeAvatarKey,
    buildConversationKey,
    extractConversationInfo,
    getLocalDateStr,
    parseLines,
    isBlacklisted,
    pickMessage,
    getEditorText,
    parseScheduleTime,
    computeNextScheduleTime,
    StorageAdapter,
    findScrollContainer,
    getConversationItems,
    findEditor,
    findSendButton,
    detectRiskControl,
    isTitleMatch,
    getPageWindow,
    getElementCenter,
    dispatchSafeEvent,
    buildUIEvent,
    dispatchClickSequence,
    getReactPropsOnNode,
    invokeReactHandlers,
    createInputOrCustomEvent,
    createPasteEvent,
    dispatchEnterKey,
    runDomDiagnostics,
    AutoFireEngine,
    mountBrowserApp,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
