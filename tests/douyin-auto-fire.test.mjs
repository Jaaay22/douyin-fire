import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const api = require('../douyin-auto-fire.user.js');

const {
  PANEL_ID,
  SELECTORS,
  DEFAULT_SETTINGS,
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
  computeNextScheduleTime,
  StorageAdapter,
  findScrollContainer,
  getConversationItems,
  detectRiskControl,
  isTitleMatch,
  dispatchClickSequence,
  getReactPropsOnNode,
  invokeReactHandlers,
  runDomDiagnostics,
  AutoFireEngine,
} = api;

// Lightweight DOM mock supporting CSS selectors used by the UserScript
class MockClassList {
  constructor(el) {
    this.el = el;
  }
  _set() {
    return new Set(
      String(this.el.attrs.class || '')
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  _save(set) {
    this.el.attrs.class = Array.from(set).join(' ');
  }
  contains(cls) {
    return this._set().has(cls);
  }
  add(...clss) {
    const s = this._set();
    for (const c of clss) s.add(c);
    this._save(s);
  }
  remove(...clss) {
    const s = this._set();
    for (const c of clss) s.delete(c);
    this._save(s);
  }
}

class MockElement {
  constructor(tag, attrs = {}, text = '') {
    this.tagName = String(tag).toUpperCase();
    this.attrs = Object.assign({}, attrs);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = {};
    this._text = text;
    this.listeners = new Map();
    this.classList = new MockClassList(this);
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this._scrollTop = 0;
    this.hidden = false;
  }

  get id() {
    return this.attrs.id || '';
  }
  set id(v) {
    this.attrs.id = String(v);
  }
  get className() {
    return this.attrs.class || '';
  }
  set className(v) {
    this.attrs.class = String(v);
  }
  get src() {
    return this.attrs.src || '';
  }
  set src(v) {
    this.attrs.src = String(v);
  }
  get scrollTop() {
    return this._scrollTop;
  }
  set scrollTop(v) {
    const maxTop = Math.max(0, Number(this.scrollHeight || 0) - Number(this.clientHeight || 0));
    this._scrollTop = Math.max(0, Math.min(maxTop, Number(v) || 0));
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v ?? '');
    this.children = [];
  }
  getAttribute(name) {
    return this.attrs[name] !== undefined ? this.attrs[name] : null;
  }
  setAttribute(name, val) {
    this.attrs[name] = String(val);
  }
  appendChild(child) {
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  clearChildren() {
    this.children = [];
    this._text = '';
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(evt) {
    const list = this.listeners.get(evt.type) || [];
    for (const fn of list) fn(evt);
    if (evt.bubbles && this.parentElement) {
      this.parentElement.dispatchEvent(evt);
    }
    return true;
  }
  click() {
    this.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, target: this });
  }
  focus() {}
  scrollIntoView() {}

  matchesSingle(sel) {
    const s = sel.trim();
    if (!s) return false;
    // Handle :not(.cls)
    let base = s;
    const notMatches = [];
    base = base.replace(/:not\(([^)]+)\)/g, (_, inner) => {
      notMatches.push(inner.trim());
      return '';
    });
    for (const nm of notMatches) {
      if (this.matchesSingle(nm)) return false;
    }

    // Parse tag, #id, .class, [attr], [attr="val"], [attr*="val"]
    let rem = base;
    const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rem);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rem);
        if (!m || this.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rem);
        if (!m || !this.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const m = /^\[([^\]]+)\]/.exec(rem);
        if (!m) return false;
        const expr = m[1];
        const eqIdx = expr.indexOf('=');
        if (eqIdx === -1) {
          if (this.getAttribute(expr) === null) return false;
        } else if (expr[eqIdx - 1] === '*') {
          const k = expr.slice(0, eqIdx - 1).trim();
          const v = expr.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
          const actual = this.getAttribute(k) || '';
          if (!actual.includes(v)) return false;
        } else {
          const k = expr.slice(0, eqIdx).trim();
          const v = expr.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
          if (this.getAttribute(k) !== v) return false;
        }
        rem = rem.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  matchesChain(chainParts) {
    const last = chainParts[chainParts.length - 1];
    if (!this.matchesSingle(last)) return false;
    if (chainParts.length === 1) return true;
    let idx = chainParts.length - 2;
    let cur = this.parentElement;
    while (cur && idx >= 0) {
      if (cur.matchesSingle(chainParts[idx])) {
        idx--;
      }
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  querySelectorAll(selector) {
    const groups = selector
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean)
      .map((g) => g.split(/\s+/).filter(Boolean));
    const found = [];
    const seen = new Set();
    const walk = (node) => {
      for (const child of node.children) {
        for (const parts of groups) {
          if (child.matchesChain(parts)) {
            if (!seen.has(child)) {
              seen.add(child);
              found.push(child);
            }
            break;
          }
        }
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function buildConversationItem({
  title,
  isGroup = false,
  avatarSrc = 'https://p26.douyinpic.com/img/aweme-avatar/tos-cn-avt-0015_mock1~tplv-obj.image',
  streakSrc = '',
  streakText = '',
  isActive = false,
}) {
  const item = new MockElement('div', {
    'data-e2e': 'conversation-item',
    class: `conversationConversationItemwrapper${
      isActive ? ' conversationConversationItemcurConversation' : ''
    }`,
  });

  const row1 = new MockElement('div', { class: 'conversationConversationItemrowArea1' });
  if (isGroup) {
    row1.appendChild(new MockElement('img', { class: 'commonConversationIconnoDrag', src: avatarSrc }));
  } else {
    const avatarWrap = new MockElement('div', { class: 'commonIMAvataravatarContainer' });
    avatarWrap.appendChild(new MockElement('img', { src: avatarSrc }));
    row1.appendChild(avatarWrap);
  }
  item.appendChild(row1);

  const row2 = new MockElement('div', { class: 'conversationConversationItemrowArea2' });
  const titleWrap = new MockElement('div', { class: 'conversationConversationItemtitleWrapper' });
  titleWrap.appendChild(new MockElement('div', { class: 'conversationConversationItemtitle' }, title));

  if (streakSrc) {
    const tagWrap = new MockElement('div', { class: 'ConversationItemTagNextToTitlewrapper' });
    const left = new MockElement('div', { class: 'ConversationItemTagNextToTitleleft' });
    const sc = new MockElement('div', { class: 'commonStreakstreakContainer' });
    sc.appendChild(new MockElement('img', { class: 'commonStreakicon', src: streakSrc }));
    if (streakText) {
      sc.appendChild(
        new MockElement('div', { class: 'commonStreaknormalText commonStreaklabelText' }, streakText)
      );
    }
    left.appendChild(sc);
    tagWrap.appendChild(left);
    titleWrap.appendChild(tagWrap);
  }
  row2.appendChild(titleWrap);
  item.appendChild(row2);
  return item;
}

function createMockDouyinEnvironment(pages, opts = {}) {
  const doc = new MockElement('document');
  const root = new MockElement('div', { id: 'imSaasContainerId', class: 'componentsEntrywrapper imContainer' });
  doc.appendChild(root);

  const leftPanel = new MockElement('div', { class: 'componentsLeftPanelwrapper' });
  const boxList = new MockElement('div', { class: 'componentsLeftPanelboxList' });
  const listWrapper = new MockElement('div', { class: 'conversationConversationListwrapper' });
  listWrapper.scrollHeight = pages.length > 1 ? 1200 : 400;
  listWrapper.clientHeight = 500;
  listWrapper.style.overflowY = 'auto';
  boxList.appendChild(listWrapper);
  leftPanel.appendChild(boxList);
  root.appendChild(leftPanel);

  // Right panel with header (including a gray commonStreakicon to verify isolation!), messages, editor & send SVG
  const rightHeader = new MockElement('div', {
    id: 'ei-conversation-header-info',
    class: 'RightPanelHeaderinfoContainer',
  });
  const headerTitle = new MockElement('div', { class: 'RightPanelHeadertitle' }, '');
  const headerStreak = new MockElement('img', {
    class: 'commonStreakicon',
    src: 'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/mate/gray_mate.png',
  });
  rightHeader.appendChild(headerTitle);
  rightHeader.appendChild(headerStreak);
  root.appendChild(rightHeader);

  const msgList = new MockElement('div', { class: 'messageMessageListlist' });
  root.appendChild(msgList);

  const msgInput = new MockElement('div', { 'data-e2e': 'msg-input', class: 'messageMsgInputcontainer' });
  const editor = new MockElement('div', {
    class: 'zone-container editor-kit-container messageEditorinputArea',
    'data-slate-editor': 'true',
    contenteditable: 'true',
  });
  const aceLine = new MockElement('div', { class: 'ace-line' });
  const emptySpan = new MockElement('span', { 'data-enter': 'true' }, '\u200b');
  aceLine.appendChild(emptySpan);
  editor.appendChild(aceLine);

  const sendBtn = new MockElement('svg', {
    class: 'messageMsgInputpublishBtn messageMsgInputpublishRedBtn e2e-send-msg-btn',
  });
  msgInput.appendChild(editor);
  msgInput.appendChild(sendBtn);
  root.appendChild(msgInput);

  // Editor simulation
  const editorMode = opts.editorMode || 'paste';
  const sendMode = opts.sendMode || 'click';
  const sentMessages = [];
  let activeConv = null;

  const setEditorContent = (txt) => {
    editor.clearChildren();
    const line = new MockElement('div', { class: 'ace-line' });
    line.appendChild(new MockElement('span', {}, txt));
    editor.appendChild(line);
  };

  if (editorMode === 'paste') {
    editor.addEventListener('paste', (e) => {
      const txt = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (txt) setEditorContent(txt);
    });
  } else if (editorMode === 'beforeinput') {
    editor.addEventListener('beforeinput', (e) => {
      if (e.data) setEditorContent(e.data);
    });
  } else if (editorMode === 'execCommand') {
    doc.execCommand = (cmd, _, val) => {
      if (cmd === 'insertText' && val) setEditorContent(val);
    };
  }

  const performSend = () => {
    const txt = getEditorText(editor);
    if (!txt || !activeConv) return;
    sentMessages.push({ convKey: activeConv.convKey, title: activeConv.title, text: txt });
    setEditorContent('\u200b');
    msgList.appendChild(new MockElement('div', { class: 'messageMessageBoxmessageBox' }, txt));
    if (typeof opts.onSend === 'function') {
      opts.onSend(activeConv, txt, { doc, root, renderPage, pages });
    }
  };

  if (sendMode === 'click') {
    sendBtn.addEventListener('click', performSend);
  } else if (sendMode === 'enter') {
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') performSend();
    });
  } else if (sendMode === 'react-onClick') {
    sendBtn.__reactProps$mock = {
      onClick: () => performSend(),
    };
  } else if (sendMode === 'react-onKeyDown') {
    editor.__reactProps$mock = {
      onKeyDown: (e) => {
        if (e && e.key === 'Enter') performSend();
      },
    };
  }

  let openClickCount = 0;
  function wireItem(spec) {
    const el = buildConversationItem(spec);
    const info = extractConversationInfo(el);
    if (opts.initialActiveTitle && opts.initialActiveTitle === spec.title) {
      el.classList.add('conversationConversationItemcurConversation');
      activeConv = info;
      headerTitle.textContent = spec.headerTitleOverride || spec.title;
    }

    const doOpen = () => {
      openClickCount++;
      if (opts.failOpen) return;
      for (const node of getConversationItems(doc)) {
        node.classList.remove('conversationConversationItemcurConversation');
      }
      el.classList.add('conversationConversationItemcurConversation');
      activeConv = info;
      headerTitle.textContent = spec.headerTitleOverride || spec.title;
      if (opts.prefillDraftFor && opts.prefillDraftFor === spec.title) {
        setEditorContent('用户未发送的草稿');
      } else {
        setEditorContent('\u200b');
      }
    };

    const openEvent = opts.openEvent || 'click';
    if (openEvent === 'click') {
      el.addEventListener('click', doOpen);
    } else if (openEvent === 'mousedown') {
      el.addEventListener('mousedown', (e) => {
        if (e.button === 0) doOpen();
      });
    } else if (openEvent === 'react-onMouseDown') {
      el.__reactProps$mock = {
        onMouseDown: (e) => {
          if (e && e.button === 0) doOpen();
        },
      };
    } else if (openEvent === 'react-fiber') {
      el.__reactFiber$mock = {
        memoizedProps: {},
        return: {
          memoizedProps: {
            onClick: () => doOpen(),
          },
        },
      };
    }
    return el;
  }

  let currentPageIdx = 0;
  function renderPage(idx) {
    currentPageIdx = Math.max(0, Math.min(pages.length - 1, idx));
    listWrapper.clearChildren();
    for (const spec of pages[currentPageIdx]) {
      listWrapper.appendChild(wireItem(spec));
    }
  }

  listWrapper.addEventListener('scroll', () => {
    const nextIdx = listWrapper.scrollTop > 200 && pages.length > 1 ? 1 : 0;
    if (nextIdx !== currentPageIdx) {
      renderPage(nextIdx);
    }
  });

  renderPage(0);

  const win = Object.assign(
    {
      getComputedStyle: (el) => ({
        overflowY: el.style.overflowY || '',
        display: el.style.display || 'block',
        visibility: el.style.visibility || 'visible',
        opacity: el.style.opacity || '1',
      }),
    },
    opts.winProps || {}
  );

  return {
    doc,
    win,
    root,
    listWrapper,
    editor,
    sendBtn,
    headerTitle,
    sentMessages,
    getOpenClickCount: () => openClickCount,
    renderPage,
  };
}

test('classifyStreakSrc covers all 6 relationship gray icons, to_recover, _gray, lit, and none', () => {
  const base = 'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon';
  for (const rel of ['normal', 'mate', 'couple', 'bosom', 'family', 'soulmate']) {
    const res = classifyStreakSrc(`${base}/${rel}/gray_${rel}.png`);
    assert.equal(res.status, 'gray', `expected gray for ${rel}`);
  }
  assert.equal(
    classifyStreakSrc('https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/notice_flame_icon/mate_gray.png').status,
    'gray'
  );
  assert.equal(classifyStreakSrc(`${base}/normal/normal_normal.png`).status, 'lit');
  assert.equal(classifyStreakSrc(`${base}/mate/normal_mate.png`).status, 'lit');
  assert.equal(classifyStreakSrc(`${base}/couple/blue_couple.png`).status, 'lit');
  assert.equal(classifyStreakSrc('https://p3.douyinpic.com/aweme-client-static-resource/chat_days_normal_3140%403x.png~tplv-obj.image').status, 'lit');
  assert.equal(classifyStreakSrc('').status, 'none');
});

test('classifyStreak extracts streak text including 天后消失', () => {
  const item = buildConversationItem({
    title: '测试好友A',
    streakSrc: 'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/mate/gray_mate.png',
    streakText: '6 天后消失',
  });
  const streak = classifyStreak(item);
  assert.equal(streak.status, 'gray');
  assert.equal(streak.text, '6 天后消失');

  const noStreakItem = buildConversationItem({ title: '普通好友' });
  assert.deepEqual(classifyStreak(noStreakItem), { status: 'none', src: '', text: '' });
});

test('isGroupConversation & normalizeAvatarKey & buildConversationKey handle DM vs group and CDN host variations', () => {
  const dm = buildConversationItem({
    title: '好友甲',
    isGroup: false,
    avatarSrc: 'https://p26.douyinpic.com/img/aweme-avatar/tos-cn-avt-0015_abc123~tplv-100x100.image?from=1',
  });
  const dmDiffCdn = buildConversationItem({
    title: '好友甲',
    isGroup: false,
    avatarSrc: 'https://p3.douyinpic.com/img/aweme-avatar/tos-cn-avt-0015_abc123~tplv-200x200.png?from=2',
  });
  const grp = buildConversationItem({
    title: '好友甲',
    isGroup: true,
    avatarSrc: 'http://p3-aweme-im-img.byteimg.com/tos-cn-i-7lppr0tkux/grp999',
  });

  assert.equal(isGroupConversation(dm), false);
  assert.equal(isGroupConversation(grp), true);

  const info1 = extractConversationInfo(dm);
  const info2 = extractConversationInfo(dmDiffCdn);
  const infoGrp = extractConversationInfo(grp);
  assert.equal(info1.avatarKey, '/img/aweme-avatar/tos-cn-avt-0015_abc123');
  assert.equal(info1.convKey, info2.convKey);
  assert.notEqual(info1.convKey, infoGrp.convKey);
  assert.equal(buildConversationKey(infoGrp).startsWith('group::'), true);
  assert.equal(normalizeAvatarKey(''), '');
});

test('getLocalDateStr & StorageAdapter manage daily buckets, 7-day pruning, and settings sanitization', () => {
  const localMorning = new Date(2026, 11, 9, 1, 15, 0); // Dec 9, 2026 01:15 local
  assert.equal(getLocalDateStr(localMorning), '2026-12-09');

  const mem = new Map();
  let fakeNow = new Date(2026, 11, 9, 10, 0, 0).getTime();
  const storage = new StorageAdapter({
    nowFn: () => fakeNow,
    gmGet: (k, def) => (mem.has(k) ? mem.get(k) : def),
    gmSet: (k, v) => mem.set(k, v),
  });

  // Pre-seed an 8-day-old bucket and a 3-day-old bucket
  mem.set(
    api.STORAGE_KEYS.sent,
    JSON.stringify({
      '2026-12-01': { oldKey: { title: '过期' } },
      '2026-12-06': { recentKey: { title: '保留' } },
    })
  );

  storage.markSentToday('dm::好友A::/a', { title: '好友A', message: '🔥' });
  const map = storage.getSentMap();
  assert.equal(Boolean(map['2026-12-01']), false);
  assert.equal(Boolean(map['2026-12-06']), true);
  assert.equal(storage.isSentToday('dm::好友A::/a'), true);
  assert.equal(storage.getSentTodayCount(), 1);

  storage.clearSentToday();
  assert.equal(storage.getSentTodayCount(), 0);
  assert.equal(storage.isSentToday('dm::好友A::/a'), false);

  const saved = storage.saveSettings({
    minDelaySec: 8,
    maxDelaySec: 3,
    scheduleTime: '25:99',
  });
  assert.equal(saved.minDelaySec, 8);
  assert.equal(saved.maxDelaySec, 8);
  assert.equal(saved.scheduleTime, '23:59');
});

test('parseLines, isBlacklisted, pickMessage, getEditorText, isTitleMatch', () => {
  assert.deepEqual(parseLines('  a \n\n b \r\n '), ['a', 'b']);
  assert.equal(isBlacklisted('测试好友Alpha', 'alpha\nbeta'), true);
  assert.equal(isBlacklisted('测试好友Gamma', 'alpha\nbeta'), false);
  assert.equal(pickMessage('', () => 0.5), '🔥');
  assert.equal(pickMessage('早安\n晚安\n🔥', () => 0), '早安');
  assert.equal(pickMessage('早安\n晚安\n🔥', () => 0.9), '🔥');

  const ed = new MockElement('div', {}, '\u200b\u200c\uFEFF  ');
  assert.equal(getEditorText(ed), '');
  ed.textContent = '🔥\u200b';
  assert.equal(getEditorText(ed), '🔥');

  assert.equal(isTitleMatch('群聊测试名称...', '群聊测试名称超长完整版'), true);
  assert.equal(isTitleMatch('好友A', '好友B'), false);
});

test('detectRiskControl ignores script panel logs and hidden alerts, catches visible risk toasts and captchas', () => {
  const doc = new MockElement('document');
  const panel = new MockElement('div', { id: PANEL_ID });
  const fakeToastInPanel = new MockElement('div', { class: 'semi-toast' }, '操作频繁');
  panel.appendChild(fakeToastInPanel);
  doc.appendChild(panel);

  const hiddenToast = new MockElement('div', { class: 'semi-toast' }, '安全验证');
  hiddenToast.style.display = 'none';
  doc.appendChild(hiddenToast);

  assert.equal(detectRiskControl(doc).detected, false);

  const visibleToast = new MockElement('div', { class: 'semi-toast' }, '发送过于频繁，请稍后再试');
  doc.appendChild(visibleToast);
  const res = detectRiskControl(doc);
  assert.equal(res.detected, true);
  assert.equal(res.keyword, '发送过于频繁');

  doc.clearChildren();
  doc.appendChild(new MockElement('iframe', { src: 'https://verify.snssdk.com/captcha/index.html' }));
  assert.equal(detectRiskControl(doc).detected, true);
});

test('computeNextScheduleTime handles upcoming, past, already-ran-today, and jitter bounds', () => {
  const morning = new Date(2026, 11, 9, 9, 0, 0); // 09:00
  const t1 = computeNextScheduleTime(
    { scheduleTime: '10:30', scheduleJitterMin: 15 },
    {},
    morning,
    () => 0.5
  );
  const d1 = new Date(t1);
  assert.equal(getLocalDateStr(d1), '2026-12-09');
  assert.equal(d1.getHours(), 10);
  assert.equal(d1.getMinutes(), 38); // floor(0.5 * 16) = 8

  // Already passed today -> schedules tomorrow
  const t2 = computeNextScheduleTime(
    { scheduleTime: '08:00', scheduleJitterMin: 0 },
    {},
    morning,
    () => 0
  );
  const d2 = new Date(t2);
  assert.equal(getLocalDateStr(d2), '2026-12-10');
  assert.equal(d2.getHours(), 8);
  assert.equal(d2.getMinutes(), 0);

  // Future today, but already ran scheduled task today -> schedules tomorrow
  const t3 = computeNextScheduleTime(
    { scheduleTime: '22:00', scheduleJitterMin: 10 },
    { lastScheduledDate: '2026-12-09' },
    morning,
    () => 0.99
  );
  const d3 = new Date(t3);
  assert.equal(getLocalDateStr(d3), '2026-12-10');
  assert.equal(d3.getHours(), 22);
  assert.equal(d3.getMinutes(), 10);
});

const GRAY_MATE =
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/mate/gray_mate.png';
const GRAY_COUPLE =
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/couple/gray_couple.png';
const LIT_NORMAL =
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/tp_upfbvk/ljhwZthlaukjlkulzlp/flame_icon/normal/normal_normal.png';

const FAST_TIMINGS = {
  openTimeoutMs: 200,
  pollIntervalMs: 5,
  stepWaitMs: 5,
  readyTimeoutMs: 200,
  clickVerifyMs: 50,
  reactVerifyMs: 40,
  enterVerifyMs: 50,
  reorderWaitMs: 5,
  scrollWaitMs: 5,
  dryRunStepDelayMs: 5,
  highlightMs: 0,
};

test('E2E AutoFireEngine.run: virtual scroll + list reordering on send + right-header isolation', async () => {
  const pages = [
    [
      { title: '好友一', streakSrc: GRAY_MATE, streakText: '6 天后消失', avatarSrc: '/avt/1' },
      { title: '好友二', streakSrc: LIT_NORMAL, streakText: '99', avatarSrc: '/avt/2' },
    ],
    [
      { title: '好友三', streakSrc: GRAY_COUPLE, streakText: '2 天后消失', avatarSrc: '/avt/3' },
      { title: '好友四', streakSrc: GRAY_MATE, streakText: '1 天后消失', avatarSrc: '/avt/4' },
    ],
  ];

  // Simulate Douyin reordering: sending to 好友三 moves it to page 0 top, shifting 好友四 up!
  const env = createMockDouyinEnvironment(pages, {
    onSend: (conv, _txt, ctx) => {
      if (conv.title === '好友三') {
        const moved = ctx.pages[1].shift();
        ctx.pages[0].unshift(moved);
        ctx.renderPage(1);
      }
    },
  });

  const mem = new Map();
  const storage = new StorageAdapter({
    gmGet: (k, d) => (mem.has(k) ? mem.get(k) : d),
    gmSet: (k, v) => mem.set(k, v),
  });
  storage.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });

  const engine = new AutoFireEngine({
    doc: env.doc,
    win: env.win,
    storage,
    timings: FAST_TIMINGS,
  });

  const snap = await engine.run();
  assert.equal(snap.mode, 'done');
  assert.equal(snap.stats.sent, 3);
  assert.equal(snap.stats.failed, 0);
  assert.deepEqual(
    env.sentMessages.map((m) => m.title),
    ['好友一', '好友三', '好友四']
  );

  // Re-run while gray icons are STILL gray (friend hasn't replied yet): all 3 must be skipped today!
  const snap2 = await engine.run();
  assert.equal(snap2.stats.sent, 0);
  assert.equal(snap2.stats.skipped, 3);
});

test('E2E AutoFireEngine.run: Dry Run sends nothing and persists no daily record', async () => {
  const pages = [
    [
      { title: '测试好友1', streakSrc: GRAY_MATE, streakText: '3 天后消失', avatarSrc: '/avt/11' },
      { title: '测试群1', isGroup: true, streakSrc: GRAY_MATE, streakText: '1 天后消失', avatarSrc: '/avt/g1' },
    ],
  ];
  const env = createMockDouyinEnvironment(pages);
  const storage = new StorageAdapter({ localStorageObj: null });
  const engine = new AutoFireEngine({ doc: env.doc, win: env.win, storage, timings: FAST_TIMINGS });

  const snap = await engine.run({ dryRun: true });
  assert.equal(snap.mode, 'done');
  assert.equal(snap.stats.wouldSend, 2);
  assert.equal(snap.stats.sent, 0);
  assert.equal(env.sentMessages.length, 0);
  assert.equal(storage.getSentTodayCount(), 0);
});

test('E2E AutoFireEngine.run: skipGroups, blacklist, maxSendPerRun, and draft protection', async () => {
  const pages = [
    [
      { title: '忽略群', isGroup: true, streakSrc: GRAY_MATE, avatarSrc: '/avt/g2' },
      { title: '黑名单甲', streakSrc: GRAY_MATE, avatarSrc: '/avt/b1' },
      { title: '草稿乙', streakSrc: GRAY_MATE, avatarSrc: '/avt/d1' },
      { title: '目标丙', streakSrc: GRAY_MATE, avatarSrc: '/avt/t1' },
      { title: '目标丁', streakSrc: GRAY_MATE, avatarSrc: '/avt/t2' },
    ],
  ];
  const env = createMockDouyinEnvironment(pages, { prefillDraftFor: '草稿乙' });
  const storage = new StorageAdapter({ localStorageObj: null });
  storage.saveSettings({
    skipGroups: true,
    blacklistText: '黑名单',
    maxSendPerRun: 1,
    minDelaySec: 0,
    maxDelaySec: 0,
  });

  const engine = new AutoFireEngine({ doc: env.doc, win: env.win, storage, timings: FAST_TIMINGS });
  const snap = await engine.run();

  assert.equal(snap.stats.sent, 1);
  assert.equal(snap.stats.skipped, 3); // group + blacklist + draft
  assert.equal(snap.stats.failed, 0);
  assert.deepEqual(env.sentMessages.map((m) => m.title), ['目标丙']);
  assert.equal(storage.isSentToday('dm::草稿乙::/avt/d1'), false);
});

test('E2E AutoFireEngine.run: editor/send fallbacks and circuit breakers', async () => {
  // 1. Test beforeinput editor + Enter key send fallback
  const pages1 = [[{ title: '回退测试', streakSrc: GRAY_MATE, avatarSrc: '/avt/fb1' }]];
  const env1 = createMockDouyinEnvironment(pages1, {
    editorMode: 'beforeinput',
    sendMode: 'enter',
  });
  const storage1 = new StorageAdapter({ localStorageObj: null });
  storage1.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine1 = new AutoFireEngine({ doc: env1.doc, win: env1.win, storage: storage1, timings: FAST_TIMINGS });
  const snap1 = await engine1.run();
  assert.equal(snap1.stats.sent, 1);
  assert.equal(env1.sentMessages[0].text, '🔥');

  // 2. Test consecutive failures circuit breaker
  const pages2 = [
    [
      { title: '坏1', streakSrc: GRAY_MATE, avatarSrc: '/avt/f1' },
      { title: '坏2', streakSrc: GRAY_MATE, avatarSrc: '/avt/f2' },
      { title: '坏3', streakSrc: GRAY_MATE, avatarSrc: '/avt/f3' },
      { title: '好4', streakSrc: GRAY_MATE, avatarSrc: '/avt/f4' },
    ],
  ];
  const env2 = createMockDouyinEnvironment(pages2, { failOpen: true });
  const storage2 = new StorageAdapter({ localStorageObj: null });
  storage2.saveSettings({ maxConsecutiveFailures: 2, minDelaySec: 0, maxDelaySec: 0 });
  const engine2 = new AutoFireEngine({ doc: env2.doc, win: env2.win, storage: storage2, timings: FAST_TIMINGS });
  const snap2 = await engine2.run();
  assert.equal(snap2.mode, 'halted');
  assert.equal(snap2.stats.failed, 2);

  // 3. Test risk control toast circuit breaker
  const pages3 = [
    [
      { title: '风控1', streakSrc: GRAY_MATE, avatarSrc: '/avt/r1' },
      { title: '风控2', streakSrc: GRAY_MATE, avatarSrc: '/avt/r2' },
    ],
  ];
  const env3 = createMockDouyinEnvironment(pages3, {
    onSend: (_c, _t, ctx) => {
      ctx.root.appendChild(new MockElement('div', { class: 'semi-toast' }, '操作频繁，请稍后再试'));
    },
  });
  const storage3 = new StorageAdapter({ localStorageObj: null });
  storage3.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine3 = new AutoFireEngine({ doc: env3.doc, win: env3.win, storage: storage3, timings: FAST_TIMINGS });
  const snap3 = await engine3.run();
  assert.equal(snap3.mode, 'halted');
  assert.equal(snap3.stats.sent, 0);
  assert.match(snap3.stats.stoppedReason, /操作频繁/);
});

test('Regression: sandbox Proxy window view rejection does not break dispatchClickSequence or run()', async () => {
  class StrictMouseEvent {
    constructor(type, init = {}) {
      if ('view' in init && init.view !== undefined) {
        throw new TypeError("Failed to convert value to 'Window'");
      }
      this.type = type;
      Object.assign(this, init);
    }
  }
  class StrictPointerEvent extends StrictMouseEvent {}
  class StrictKeyboardEvent extends StrictMouseEvent {}

  const dispatchedTypes = [];
  const sampleBtn = new MockElement('svg', { class: 'e2e-send-msg-btn' });
  sampleBtn.getBoundingClientRect = () => ({ left: 100, top: 200, width: 36, height: 36 });
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    sampleBtn.addEventListener(t, (e) => {
      dispatchedTypes.push({ type: e.type, x: e.clientX, y: e.clientY, hasView: 'view' in e });
    });
  }
  dispatchClickSequence(sampleBtn, {
    MouseEvent: StrictMouseEvent,
    PointerEvent: StrictPointerEvent,
  });
  assert.deepEqual(
    dispatchedTypes.map((d) => d.type),
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  );
  assert.equal(dispatchedTypes[0].x, 118);
  assert.equal(dispatchedTypes[0].y, 218);
  assert.equal(dispatchedTypes.every((d) => d.hasView === false), true);

  const pages = [[{ title: '沙箱好友', streakSrc: GRAY_MATE, avatarSrc: '/avt/px1' }]];
  const env = createMockDouyinEnvironment(pages, {
    winProps: {
      MouseEvent: StrictMouseEvent,
      PointerEvent: StrictPointerEvent,
      KeyboardEvent: StrictKeyboardEvent,
    },
  });
  const storage = new StorageAdapter({ localStorageObj: null });
  storage.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine = new AutoFireEngine({ doc: env.doc, win: env.win, storage, timings: FAST_TIMINGS });
  const snap = await engine.run();

  assert.equal(snap.mode, 'done');
  assert.equal(snap.stats.sent, 1);
  assert.equal(snap.stats.failed, 0);
  assert.equal(env.sentMessages[0].title, '沙箱好友');
});

test('Regression: conversation switching that listens only to mousedown succeeds', async () => {
  const pages = [[{ title: 'MouseDown好友', streakSrc: GRAY_MATE, avatarSrc: '/avt/md1' }]];
  const env = createMockDouyinEnvironment(pages, { openEvent: 'mousedown' });
  const storage = new StorageAdapter({ localStorageObj: null });
  storage.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine = new AutoFireEngine({ doc: env.doc, win: env.win, storage, timings: FAST_TIMINGS });

  const snap = await engine.run();
  assert.equal(snap.mode, 'done');
  assert.equal(snap.stats.sent, 1);
  assert.equal(snap.stats.failed, 0);
  assert.equal(env.sentMessages[0].title, 'MouseDown好友');
});

test('Regression: React __reactProps$ and __reactFiber$ fallbacks open conversation and send message', async () => {
  // 1. __reactProps$ onMouseDown for item + __reactProps$ onClick for sendBtn
  const pages1 = [[{ title: 'ReactProps好友', streakSrc: GRAY_MATE, avatarSrc: '/avt/rp1' }]];
  const env1 = createMockDouyinEnvironment(pages1, {
    openEvent: 'react-onMouseDown',
    sendMode: 'react-onClick',
  });
  const diag1 = runDomDiagnostics(env1.doc, env1.win);
  assert.deepEqual(diag1.itemReactHandlers, ['onMouseDown']);
  assert.deepEqual(diag1.sendBtnReactHandlers, ['onClick']);

  const storage1 = new StorageAdapter({ localStorageObj: null });
  storage1.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine1 = new AutoFireEngine({ doc: env1.doc, win: env1.win, storage: storage1, timings: FAST_TIMINGS });
  const snap1 = await engine1.run();
  assert.equal(snap1.mode, 'done');
  assert.equal(snap1.stats.sent, 1);
  assert.equal(env1.sentMessages[0].title, 'ReactProps好友');

  // 2. __reactFiber$ onClick for item + __reactProps$ onKeyDown Enter fallback for editor
  const pages2 = [[{ title: 'ReactFiber好友', streakSrc: GRAY_MATE, avatarSrc: '/avt/rf1' }]];
  const env2 = createMockDouyinEnvironment(pages2, {
    openEvent: 'react-fiber',
    sendMode: 'react-onKeyDown',
  });
  const firstItem = getConversationItems(env2.doc)[0];
  assert.equal(typeof getReactPropsOnNode(firstItem).onClick, 'function');
  assert.equal(
    invokeReactHandlers(new MockElement('div'), ['onClick']).invoked,
    false
  );

  const storage2 = new StorageAdapter({ localStorageObj: null });
  storage2.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine2 = new AutoFireEngine({ doc: env2.doc, win: env2.win, storage: storage2, timings: FAST_TIMINGS });
  const snap2 = await engine2.run();
  assert.equal(snap2.mode, 'done');
  assert.equal(snap2.stats.sent, 1);
  assert.equal(env2.sentMessages[0].title, 'ReactFiber好友');
});

test('Regression: already-opened target conversation short-circuits without extra click', async () => {
  const pages = [[{ title: '已打开好友', streakSrc: GRAY_MATE, avatarSrc: '/avt/ao1' }]];
  const env = createMockDouyinEnvironment(pages, { initialActiveTitle: '已打开好友' });
  const storage = new StorageAdapter({ localStorageObj: null });
  storage.saveSettings({ minDelaySec: 0, maxDelaySec: 0 });
  const engine = new AutoFireEngine({ doc: env.doc, win: env.win, storage, timings: FAST_TIMINGS });

  const snap = await engine.run();
  assert.equal(snap.mode, 'done');
  assert.equal(snap.stats.sent, 1);
  assert.equal(env.getOpenClickCount(), 0);
  assert.equal(env.sentMessages[0].title, '已打开好友');
});

test('Regression: unexpected runtime errors inside run() are caught, logged, and transition to error state', async () => {
  const brokenDoc = {
    querySelector: () => {
      throw new Error('模拟DOM意外崩溃');
    },
    querySelectorAll: () => [],
  };
  const storage = new StorageAdapter({ localStorageObj: null });
  const engine = new AutoFireEngine({ doc: brokenDoc, storage, timings: FAST_TIMINGS });

  const snap = await engine.run();
  assert.equal(snap.running, false);
  assert.equal(snap.mode, 'error');
  assert.match(snap.stats.stoppedReason, /模拟DOM意外崩溃/);
  assert.equal(
    snap.logs.some((l) => l.level === 'error' && l.message.includes('模拟DOM意外崩溃')),
    true
  );
});

