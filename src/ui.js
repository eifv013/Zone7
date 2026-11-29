/*
 * 화면 계층 — GameCore 의 상태를 그리고, 입력을 GameCore 함수 호출로 바꾼다.
 * 규칙 계산은 여기서 하지 않는다. 구성:
 *   Store   : localStorage 래퍼 (실패해도 게임은 계속된다)
 *   Cloud   : 계정별 서버 저장. 게시된 페이지에서만 켜지고, 없으면 조용히 Store 만 쓴다
 *   build   : 구역 탭, 시설·좌판·강화·방벽·특성 목록을 한 번만 만든다
 *   render  : 0.1초마다 바뀐 글자만 갱신한다
 *   Story   : 새 일지가 열릴 때의 연출(어두운 화면에 타자기처럼 찍힌다)
 *   sfx     : 효과음(Sound 모듈). 없으면 조용히 건너뛴다
 *   scene   : 도트 화면(Scene 모듈). 상태를 읽어 가기만 하고, 없어도 게임은 돌아간다
 *   frame   : 시간 진행 → 이벤트 로그 → 자동 저장 → render
 */
(function () {
  'use strict';
  var C = window.GameCore;
  var $ = function (id) { return document.getElementById(id); };

  // 핵심 모듈이 없으면 빈 화면 대신 이유를 보여 준다.
  if (!C) {
    document.body.insertAdjacentHTML('afterbegin',
      '<p class="fatal">게임 규칙 모듈을 불러오지 못했습니다. 페이지를 새로 고쳐 주세요.</p>');
    return;
  }

  var SAVE_KEY = 'zone7-save-v2';   // 알파 0.6 부터 구조가 달라져 예전 저장(beyond-barricade-save-v1)은 읽지 않는다
  var AUTOSAVE_MS = 10000;
  var AWAY_THRESHOLD = 60;   // 프레임 간격이 이보다 길면 '자리 비움'으로 처리(초)
  var LOG_MAX = 40;
  var fmt = C.formatNumber;

  var state = null;
  /*
   * 원정(1.8.0): 스테이지를 하는 동안 state 는 "스테이지 판"이고, 본 게임은 home 에 그대로 보관한다.
   *   저장·내보내기·서버 저장은 언제나 본 게임(home || state)만 쓴다. 스테이지 판은 어디에도 저장하지 않는다.
   *   그래서 스테이지 도중에 창을 닫으면 스테이지만 사라지고, 본 게임은 들어간 때부터 자리를 비운 것으로 정산된다.
   */
  var home = null, stageEnter = 0;
  function mainState() { return home || state; }
  var qtyMode = 1;           // 1 | 10 | 'max'
  var railFlash = {};        // 노선별로 마지막 열차가 도착한 시각(ms): 노선도에서 도착 불빛을 잠깐 켠다
  var pane = 'play';         // 구역 화면 안에서 보고 있는 것: 'play'(운영) | 'up'(강화) | 'goal'(목표)
  var tab = 'z0';            // 구역 화면에서 보고 있는 탭: 'z0'(1구역), 'z1'(2구역), 'z2'(3구역 문 앞), 'wall'(방벽)
  var lastFrame = 0, lastSave = 0, nextFlavor = 0;
  var guideNow = null; // 지금 '다음 할 일' 칸에 보이는 안내(바로 가기 단추가 읽는다)
  var frameErrorShown = false;
  var paused = false;        // 다른 기기가 진행 중이라 이 기기가 멈춰 있는지(Cloud 가 관리한다)
  var fxShow = null;         // 화면 효과를 띄우는 함수(wire 가 채운다). 큰 일이 있을 때마다 쓴다: 구역 이동, 철수, 도전 시작·성공·실패
  var MOVE_FX = ['tape', 'shutter', 'stamp', 'blinds'], lastFx = '';      // 구역 이동·철수 효과의 종류와 바로 앞에 쓴 것
  /** 효과 하나를 고른다. 바로 앞의 것(prev)은 빼고 고른다. */
  function pickMoveFx(prev, rng) {
    var pool = MOVE_FX.filter(function (k) { return k !== prev; });
    return pool[Math.floor((typeof rng === 'function' ? rng() : Math.random()) * pool.length) % pool.length];
  }
  var scene = null;          // 도트 화면 핸들(캔버스를 못 쓰는 환경이면 null)
  var heldLogged = false;    // 이번 농성에서 '버텼다' 로그를 이미 남겼는지(1분마다 같은 줄이 쌓이지 않게)
  /** 효과음. 모듈이 없거나 소리를 못 내는 환경이면 아무 일도 하지 않는다. */
  function sfx(name) { try { if (window.Sound) window.Sound.play(name); } catch (e) { /* 소리는 없어도 된다 */ } }

  /* ---------- 일지 연출 ---------- */
  var Story = {
    queue: [], timer: null, full: '', shown: 0,
    /** 새 일지를 대기열에 넣는다. 이미 하나가 떠 있으면 닫힌 뒤에 이어서 나온다. */
    push: function (zoneLabel, text, title) {
      Story.queue.push({ zone: zoneLabel, text: text, title: title || '' });
      if ($('story').hidden) Story.next();
    },
    next: function () {
      var item = Story.queue.shift();
      if (!item) { $('story').hidden = true; return; }
      Story.full = item.text; Story.shown = 0;
      setText($('story-zone'), item.zone); setText($('story-title'), item.title);
      $('story-text').textContent = '';
      $('story').hidden = false;
      sfx('story');
      try { $('story-close').focus(); } catch (e) { /* 초점을 못 옮겨도 진행한다 */ }
      var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (still) { Story.finish(); return; }
      Story.timer = setInterval(function () {
        Story.shown++;
        var box = $('story-text');
        box.textContent = Story.full.slice(0, Story.shown);
        box.scrollTop = box.scrollHeight;                    // 긴 글은 쓰이는 줄을 따라 내려간다
        if (Story.shown % 4 === 0) sfx('type');
        if (Story.shown >= Story.full.length) Story.finish();
      }, 22);
    },
    finish: function () {
      clearInterval(Story.timer); Story.timer = null;
      Story.shown = Story.full.length;
      $('story-text').textContent = Story.full; $('story-text').scrollTop = 0;      // 다 나오면 처음부터 읽게 맨 위로
    },
    /** 한 번 누르면 남은 글을 전부 보여 주고, 다 나온 뒤에 누르면 닫는다. */
    advance: function () {
      if (Story.timer) Story.finish();
      else Story.next();
    }
  };
  var journalKey = '';       // 일지 패널을 마지막으로 그렸을 때의 상태(바뀔 때만 다시 그린다)
  var rows = { buildings: {}, defenses: {}, upgrades: {}, research: {}, gear: {}, shop: {}, expeditions: {}, relics: {}, achievements: {}, perks: {}, serums: {}, jobs: {} };
  var perkShown = '';        // 지금 특전 선택 화면에 띄워 둔 후보(바뀔 때만 다시 그린다)

  // 패치노트는 src/notes.js 에 있다(업데이트 알림과 빌드 스크립트도 같은 목록을 쓴다).
  var PATCH_NOTES = window.PatchNotes || [];

  /* ---------- 저장소 ---------- */
  /*
   * 5.1.1 저장 지키기.
   *   왜: 저장이 깨지면 새 거점으로 시작했고, 그 새 거점이 곧바로 자동 저장되어 깨진 저장(= 몇 주의 기록)을 덮어썼다.
   *       저장 코드를 잘못 붙여 넣거나 '처음부터 다시'를 잘못 눌러도 되돌릴 길이 없었다.
   *   - BAK_KEY: 10분마다 그때의 저장을 한 벌 더 둔다. 저장 코드 불러오기 · 처음부터 다시 직전에도 둔다(되돌리기).
   *   - 저장을 못 읽으면: 깨진 글은 BROKEN_KEY 에 따로 두고(덮어쓰지 않게) 백업에서 되살린다.
   *   - 설정의 '백업에서 되살리기'로 언제든 백업으로 돌아갈 수 있다(두 번 눌러야 한다).
   */
  var BAK_KEY = 'zone7-save-v2-bak', UNDO_KEY = 'zone7-save-v2-undo', BROKEN_KEY = 'zone7-save-v2-broken', BAK_EVERY = 600000;      // UNDO: 불러오기 · 처음부터 다시 직전(10분 백업이 덮어쓰지 않는 따로 칸)
  function readBak() { try { var b = JSON.parse(localStorage.getItem(BAK_KEY) || 'null'); return b && typeof b.text === 'string' && typeof b.at === 'number' ? b : null; } catch (e) { return null; } }
  function readUndo() { try { var b = JSON.parse(localStorage.getItem(UNDO_KEY) || 'null'); return b && typeof b.text === 'string' && typeof b.at === 'number' ? b : null; } catch (e) { return null; } }
  function writeUndo(text) { try { if (text) localStorage.setItem(UNDO_KEY, JSON.stringify({ at: Date.now(), text: text })); return true; } catch (e) { return false; } }
  function writeBak(text) { try { if (text) localStorage.setItem(BAK_KEY, JSON.stringify({ at: Date.now(), text: text })); return true; } catch (e) { return false; } }
  var STAGE_KEY = 'zone7-stage-v1';      // 하던 원정 판(3.0.1). 본 게임 저장과 따로 둔다
  /** 적어 둔 원정 판이 있으면 그 판으로 돌아간다. 본 게임(state)을 다 읽고 자리 비움 정산까지 끝난 뒤에 부른다. */
  function resumeStage(now) {
    var raw = null;
    try { raw = localStorage.getItem(STAGE_KEY); } catch (e) { return false; }
    if (!raw || home) return false;
    try {
      var saved = JSON.parse(raw), sg = saved && saved.stage, def = sg && C.STAGES.filter(function (d) { return d.id === sg.id; })[0];
      if (!def || sg.won || sg.lost) { localStorage.removeItem(STAGE_KEY); return false; }
      var st = C.deserialize(saved.text, now);
      st.stage = { id: def.id, hard: !!sg.hard, won: false, lost: false, seconds: Math.max(0, Number(sg.seconds) || 0), goal: Math.max(0, Math.floor(Number(sg.goal) || 0)) };
      st.lastSeen = now;      // 닫혀 있던 동안 원정의 시간은 흐르지 않는다
      home = state; stageEnter = now; state = st;      // 본 게임은 방금 정산했으므로, 원정을 끝낼 때는 지금부터의 시간만 더 정산한다
      tab = 'z0'; pane = 'play'; perkShown = '';
      return true;
    } catch (e) { try { localStorage.removeItem(STAGE_KEY); } catch (e2) { /* 그대로 둬도 다음에 다시 지운다 */ } return false; }
  }
  var Store = {
    /** { state, error } 를 돌려준다. 저장이 없으면 둘 다 null. */
    load: function () {
      var raw;
      try { raw = localStorage.getItem(SAVE_KEY); }
      catch (e) { return { state: null, error: '이 브라우저에서는 자동 저장을 쓸 수 없습니다. 저장 코드를 복사해 두세요.' }; }
      if (!raw) {
        var b0 = readBak();      // 5.1.1 저장이 통째로 사라졌는데 백업이 있으면 되살린다
        if (b0) { try { return { state: C.deserialize(b0.text, Date.now()), error: '저장이 비어 있어 ' + agoText(b0.at) + ' 백업으로 되살렸어요.' }; } catch (e0) { /* 백업도 못 읽으면 새로 */ } }
        return { state: null, error: null };
      }
      try { return { state: C.deserialize(raw, Date.now()), error: null }; }
      catch (e) {
        try { localStorage.setItem(BROKEN_KEY, raw); } catch (e1) { /* 못 두어도 아래로 */ }      // 깨진 저장은 따로 남긴다(새 거점이 덮어쓰지 않게)
        var b = readBak();
        if (b) { try { return { state: C.deserialize(b.text, Date.now()), error: '저장이 손상되어 ' + agoText(b.at) + ' 백업으로 되살렸어요.' }; } catch (e2) { /* 백업도 깨졌다 */ } }
        return { state: null, error: '저장 데이터가 손상되어 새 거점에서 시작합니다. 손상된 저장은 따로 남겨 두었어요.' };
      }
    },
    save: function () {
      try {
        if (!home) state.lastSeen = Date.now();      // 스테이지 중에는 본 게임의 '마지막으로 본 때'를 건드리지 않는다(들어간 때로 남는다)
        var text = C.serialize(mainState());
        localStorage.setItem(SAVE_KEY, text);
        var bk = readBak(); if (!bk || Date.now() - bk.at >= BAK_EVERY || Date.now() < bk.at) writeBak(text);      // 5.1.1 10분마다 백업(기기 시계가 거꾸로 가도 새로 둔다)
        // 3.0.1: 원정 중이면 원정 판도 따로 적어 둔다. 전에는 원정 판을 어디에도 적지 않아서, 도중에 업데이트되거나 창이 닫히면 원정이 처음(0)으로 돌아갔다
        try { if (home && state.stage && !state.stage.hard) localStorage.setItem(STAGE_KEY, JSON.stringify({ stage: state.stage, text: C.serialize(state) })); else localStorage.removeItem(STAGE_KEY); } catch (e2) { /* 원정만 못 이어 갈 뿐이다 */ }
        return true;
      } catch (e) { return false; }
    },
    clear: function () { try { localStorage.removeItem(SAVE_KEY); localStorage.removeItem(STAGE_KEY); } catch (e) { /* 지울 것이 없다 */ } }
  };

  /* ---------- 계정 저장 ---------- */
  var CLOUD_TEXT = {
    none: '자동으로 저장돼요',
    connecting: '계정 저장 연결 중…',
    on: '계정에 자동 저장 중 · 다른 기기에서 열면 이어진다',
    retry: '계정 저장이 잠시 안 된다. 곧 다시 시도한다',
    off: '계정 저장을 쓸 수 없어 이 브라우저에만 저장한다',
    standby: '다른 기기에서 진행 중 · 이 기기는 멈춰 있다'
  };
  var CLOUD_EVERY_MS = 60000;
  /** 정해진 시간 안에 끝나지 않는 요청은 실패로 본다(연결이 막힌 환경에서 무한 대기 방지). */
  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject({ code: 'unavailable', message: 'timeout' }); }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); },
                   function (e) { clearTimeout(timer); reject(e); });
    });
  }
  /**
   * 계정 저장 — "한 번에 한 기기" 방식
   * ------------------------------------------------------------
   * 뷰어 본인만 읽고 쓸 수 있는 서버 문서 한 개를 쓴다.
   *   { json: 저장 내용, savedAt: 쓴 시각, device: 지금 진행 중인 기기, wants: 넘겨받기를 요청한 기기 }
   *
   * 기기는 네 가지 역할 중 하나다.
   *   owner   : 진행 중인 기기. 1분마다 서버에 올린다.
   *   standby : 다른 기기가 진행 중이라 멈춰 있다. "여기서 이어하기"만 누를 수 있다.
   *   taking  : 넘겨받기를 요청하고 기다리는 중.
   *   none    : 아직 서버와 맞춰 보지 않았다(시작 직후).
   *
   * 넘겨받는 흐름: 이 기기가 wants 에 자기 이름을 적는다 → 진행 중이던 기기가 그것을 보고
   * 자기 최신 진행을 올리면서 device 를 이쪽으로 바꾸고 멈춘다 → 이 기기가 그 진행을 받아 이어 간다.
   * 상대가 꺼져 있어 4초 안에 답이 없으면 서버에 남은 마지막 저장을 가져와 이어 간다.
   *
   * 서버 문서의 변화는 onSnapshot 으로 곧바로 듣고, 그것이 안 되는 환경에 대비해 1분마다 직접 읽는다.
   * 모든 처리는 한 줄로 세워 차례대로 실행한다(읽는 도중에 쓰는 일이 없도록).
   */
  var DEVICE_KEY = 'zone7-device', STAMP_KEY = 'zone7-sync';
  var LIVE_MS = 150000;        // 마지막 저장이 이보다 최근이면 그 기기가 아직 켜져 있다고 본다
  var HANDOFF_WAIT_MS = 4000;  // 넘겨받기 요청 뒤 상대의 응답을 기다리는 시간
  /*
   * 설정: 기기에 따로 기억한다(저장 코드에는 들어가지 않는다). 모르는 값은 기본값으로 읽는다.
   *   vibrate 진동, notation 숫자 표기, storyPop 새 일지를 바로 띄울지, shake 화면 흔들림
   */
  var PREF_DEFAULTS = { vibrate: 'on', notation: 'kr', storyPop: 'on', shake: 'on', names: 'on' };
  var PREF_VALUES = { vibrate: ['on', 'off'], notation: ['kr', 'sci'], storyPop: ['on', 'off'], shake: ['on', 'off'], names: ['on', 'off'] };
  var prefs = { vibrate: 'on', notation: 'kr', storyPop: 'on', shake: 'on', names: 'on' };
  function setPref(name, value, keep) {
    if (!PREF_VALUES[name]) return;
    prefs[name] = PREF_VALUES[name].indexOf(value) >= 0 ? value : PREF_DEFAULTS[name];
    if (name === 'notation') C.setNotation(prefs.notation);
    if (name === 'shake') document.body.setAttribute('data-shake', prefs.shake);
    if (keep) remember('zone7-pref-' + name, prefs[name]);
    document.querySelectorAll('[data-pref="' + name + '"]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-value') === prefs[name] ? 'true' : 'false'); });
  }
  function wirePrefs() {
    Object.keys(PREF_DEFAULTS).forEach(function (name) { setPref(name, recall('zone7-pref-' + name), false); });
    document.querySelectorAll('[data-pref]').forEach(function (b) {
      b.addEventListener('click', function () { setPref(b.getAttribute('data-pref'), b.getAttribute('data-value'), true); buzz(12); });
    });
  }
  /*
   * 이름표: 도트 화면은 너무 작아서(80칸) 글자를 그릴 수 없으므로, 화면 위에 글자를 겹쳐 놓고 주인공을 따라다니게 한다.
   *   따라다니면 그림을 가리므로 도트 화면의 왼쪽 아래 구석에 고정해 둔다: '주인공 · 동물 친구'. 밤 싸움 중이거나 설정에서 끄면 숨긴다.
   *   자리는 도트 화면 모델의 주인공 위치(hero.x)를 화면 너비에 대한 비율로 옮긴 것이다.
   */
  /** 4.9.6 별 글: ★★★☆☆ */
  function starText(n) { var o = ''; for (var i = 1; i <= C.PET_STAR_MAX; i++) o += i <= n ? '★' : '☆'; return o; }
  function renderNames() {
    var tag = $('tag-hero');
    if (!tag) return;
    var show = prefs.names === 'on';
    tag.hidden = !show;
    if (!show) return;
    var pet = C.petInfo(state);
    setText($('tag-hero-name'), state.heroName || C.HERO_DEFAULT);
    var other = pet && C.partyOf(state)[pet.kind === 'dog' ? 'cat' : 'dog'], otherName = other && state.kennel ? state.kennel[other] : '';      // 4.9.5 같이 다니는 다른 아이 이름도
    setText($('tag-pet-name'), (pet ? ' · ' + pet.name : '') + (otherName ? ' · ' + otherName : ''));
  }
  /*
   * 앱 알림(안드로이드 앱에서만): 앱이 Zone7Native 라는 통로를 내어 준다. 브라우저에는 없으므로 그때는 설정 줄을 숨긴다.
   *   - 켬/끔은 앱이 기억한다(getNotify / setNotify).
   *   - 알림 문구에 들어갈 주인공과 동물 친구의 이름을 바뀔 때마다 알려 준다(setNames).
   * 통로가 없거나 부르다 실패해도 게임은 그대로 간다.
   */
  var nativeNames = '';
  function nativeApp() { try { return window.Zone7Native && typeof window.Zone7Native.setNames === 'function' ? window.Zone7Native : null; } catch (e) { return null; } }
  function syncNative() {
    var app = nativeApp();
    if (!app) return;
    var pet = C.petInfo(state), key = (state.heroName || '') + '|' + (pet ? pet.name : '');
    if (key === nativeNames) return;
    nativeNames = key;
    try { app.setNames(state.heroName || C.HERO_DEFAULT, pet ? pet.name : ''); } catch (e) { /* 알림 문구만 예전 이름으로 남는다 */ }
  }
  /* 4.7.3 출석 알림(안드로이드 앱): 마지막으로 받은 날과 다음 알림 문구를 앱에 알려 둔다. 시각은 앱이 닫힐 때 앱이 정한다(Notices.attendAt).
     옛 앱(setAttend 가 없는 판)에서는 부르지 않는다 */
  var nativeAttend = '';
  function syncNativeAttend() {
    var app = nativeApp();
    if (!app || typeof app.setAttend !== 'function') return;
    var a = state.attend || {}, text = C.attendNoticeText(state), key = (a.last || '') + '|' + text;
    if (key === nativeAttend) return;
    nativeAttend = key;
    try { app.setAttend(a.last || '', text); } catch (e) { /* 출석 알림만 예전 것으로 남는다 */ }
  }
  /*
   * 웹 앱 알림(아이폰 등, 홈 화면에 추가한 경우): 폰 안에서 예약할 수 없어서 알림 서버(push/worker.js)에 맡긴다.
   *   켤 때   : 알림 허락을 받고, 서버의 공개 키로 구독한다.
   *   닫을 때 : 알림 목록(C.noticePlan)을 폰의 서비스 워커가 읽을 곳에 적어 두고, 서버에는 "언제 깨워 달라"는 시각만 보낸다.
   *   열 때   : 서버에 맡긴 것을 취소한다.
   * 서버에는 글이 가지 않는다(시각과 알림 주소뿐). 무슨 글을 띄울지는 서비스 워커가 적어 둔 목록에서 고른다.
   * PUSH_SERVER 가 비어 있거나 기기가 지원하지 않으면 이 기능은 없는 것처럼 동작한다.
   */
  var PUSH_SERVER = 'https://zone7-push.eifv013.workers.dev';      // 알림 서버(push/worker.js)를 올린 주소
  var PUSH_KEY = 'zone7-push', PUSH_INDEX = 'zone7-push-index', PUSH_BACK_AT = 'zone7-push-back';
  var NOTICE_CACHE = 'zone7-notice', NOTICE_PLAN = './notice-plan';      // 서비스 워커(sw.js)와 맞춘 이름
  function webPushReady() {
    try { return !!(PUSH_SERVER && window.ZONE7_PWA && !nativeApp() && navigator.serviceWorker && window.PushManager && window.Notification && window.caches); }
    catch (e) { return false; }
  }
  function b64ToBytes(text) {
    var raw = atob(String(text).replace(/-/g, '+').replace(/_/g, '/')), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function pushPost(path, body) {
    return fetch(PUSH_SERVER + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true });
  }
  /** 알림을 켠다: 허락 → 구독. 성공하면 true. 사용자가 누른 순간에 불러야 한다(아이폰은 그렇지 않으면 허락 창을 띄우지 않는다). */
  async function webPushOn() {
    var perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
    var reg = await navigator.serviceWorker.ready;
    var sub = await reg.pushManager.getSubscription();
    if (!sub) {
      var res = await fetch(PUSH_SERVER + '/key'), data = await res.json();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(data.key) });
    }
    return !!sub;
  }
  async function webPushOff() {
    try {
      var reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
      if (sub) { try { await pushPost('/cancel', { endpoint: sub.endpoint }); } catch (e) { /* 서버가 못 받아도 구독은 끊는다 */ } await sub.unsubscribe(); }
    } catch (e) { /* 끊지 못해도 설정은 꺼 둔다 */ }
  }
  /** 화면이 가려질 때: 알림을 맡긴다. 다시 보일 때: 취소한다. */
  async function webPushSync(hidden) {
    if (!webPushReady() || recall(PUSH_KEY) !== 'on') return;
    try {
      var reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      if (!hidden) {
        // 24시간 알림이 이미 나갔다면 다음에는 다음 문구를 쓴다
        var backAt = Number(recall(PUSH_BACK_AT)) || 0;
        if (backAt && Date.now() >= backAt) remember(PUSH_INDEX, (Number(recall(PUSH_INDEX)) || 0) + 1);
        remember(PUSH_BACK_AT, 0);
        await pushPost('/cancel', { endpoint: sub.endpoint });
        return;
      }
      var plan = C.noticePlan(state, Date.now(), Number(recall(PUSH_INDEX)) || 0);
      remember(PUSH_BACK_AT, plan[1].at);
      var box = await caches.open(NOTICE_CACHE);
      await box.put(NOTICE_PLAN, new Response(JSON.stringify({ items: plan }), { headers: { 'Content-Type': 'application/json' } }));
      await pushPost('/schedule', { endpoint: sub.endpoint, times: plan.map(function (p) { return p.at; }) });
    } catch (e) { /* 알림은 없어도 게임에는 지장이 없다 */ }
  }
  /**
   * 두 손가락으로 번갈아 누르기: 폰 브라우저는 손가락 하나가 닿아 있는 동안 다른 손가락의 누르기(click)를 만들어 주지 않는다.
   * 그래서 손가락이 둘 이상 닿은 동안에는, 뗀 손가락이 "누르기"였으면(C.isTap) 그 단추를 직접 눌러 준다.
   * 빠르게 두 번 누를 때도 같은 방법을 쓴다: 아이폰은 두 번 누르면 화면을 키우는데, 두 번째 누르기를 직접 처리해서 막는다.
   * 그 밖에 손가락 하나로 누를 때는 브라우저가 하던 대로 둔다(겹쳐서 두 번 눌리지 않게).
   */
  function wireMultiTouch() {
    var starts = {}, multi = false, lastEnd = 0, synth = { btn: null, at: 0 };
    try {
      // 3.8.2 화면 키우기 막기: 아이폰은 viewport 의 user-scalable=no 를 듣지 않는 판이 있어서, 벌리기 몸짓(gesture*)과 두 손가락 밀기를 직접 막는다
      ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (type) { document.addEventListener(type, function (e) { if (e.cancelable) e.preventDefault(); }, { passive: false }); });
      document.addEventListener('touchmove', function (e) { if (e.touches && e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
      document.addEventListener('wheel', function (e) { if (e.ctrlKey && e.cancelable) e.preventDefault(); }, { passive: false });      // 노트북 터치패드로 벌리기
      // 직접 눌러 준 단추에 브라우저의 누르기가 뒤따라오면 버린다(한 번 눌렀는데 두 번 사지 않게)
      document.addEventListener('click', function (e) {
        if (e.isTrusted && synth.btn && Date.now() - synth.at < 100 &&      /* 같은 손가락에서 곧바로 뒤따라온 것만 버린다. 창이 길면(전에는 0.45초) 조금 느리게 이어 누른 것까지 버려졌다 */ synth.btn.contains(e.target)) { e.stopImmediatePropagation(); e.preventDefault(); }
      }, true);
      /*
       * 누름 표시(노란 채움, 1.5.1): 실제로 눌린 순간(click)에만 켠다.
       *   전에는 손이 닿는 순간(touchstart)에 켰다. 그래서 화면을 밀어 올리려고 줄에 손을 대기만 해도 노랗게 번쩍였고, 정작 눌린 것과 번쩍임이 따로 놀았다.
       *   click 은 손으로 누른 것과 대신 눌러 준 것(여러 손가락, 빠른 두 번) 모두에서 한 번씩 난다.
       */
      document.addEventListener('click', function (e) {
        var pr = e.target && e.target.closest ? e.target.closest('button.row') : null;
        if (!pr || pr.disabled) return;
        pr.classList.remove('pressed'); void pr.offsetWidth; pr.classList.add('pressed');
        clearTimeout(pr.__pressT); pr.__pressT = setTimeout(function () { pr.classList.remove('pressed'); }, 180);
      }, true);
      document.addEventListener('touchstart', function (e) {
        if (e.touches.length > 1) multi = true;
        for (var i = 0; i < e.changedTouches.length; i++) {
          var t = e.changedTouches[i]; starts[t.identifier] = { x: t.clientX, y: t.clientY, at: Date.now(), target: t.target };
        }
      }, { passive: true });
      document.addEventListener('touchend', function (e) {
        var made = false, now = Date.now(), quick = now - lastEnd < 350;      // quick: 빠르게 두 번 누름(아이폰은 이때 화면을 키운다)
        lastEnd = now;
        for (var i = 0; i < e.changedTouches.length; i++) {
          var t = e.changedTouches[i], s = starts[t.identifier];
          delete starts[t.identifier];
          // 살 수 없는 줄(물자 부족)을 눌렀으면 값이 붉게 흔들린다: 눌리긴 했는데 물자가 모자라다는 것을 알려 준다
          var off = s && s.target && s.target.closest ? s.target.closest('button.row:disabled') : null;
          if (off && C.isTap(t.clientX - s.x, t.clientY - s.y, Date.now() - s.at)) { off.classList.remove('nope'); void off.offsetWidth; off.classList.add('nope'); (function (b) { setTimeout(function () { b.classList.remove('nope'); }, 350); })(off); }
          if (!(multi || quick) || !s || !C.isTap(t.clientX - s.x, t.clientY - s.y, Date.now() - s.at)) continue;
          // 3.8.1: 단추가 아닌데 누르는 것(4구역 승강장 그림)도 [data-tap] 으로 표시해 두면 같이 눌러 준다.
          //   전에는 단추만 찾아서, 그림을 빠르게 두드리면 두 번째부터는 '빈 곳을 두 번 누른 것'으로 보고 누름을 버렸다(첫 번째만 먹었다)
          var btn = s.target && s.target.closest ? s.target.closest('button, [data-tap]') : null, under = document.elementFromPoint(t.clientX, t.clientY);
          /*
           * 1.3.0: 예전에는 손을 뗀 자리에 그 단추가 그대로 있어야만(elementFromPoint) 눌러 주었다.
           *   수색 지도의 칸은 눌리면 잠깐 작아졌다 커지고(tile-hit), 칸 사이에 틈도 있어서, 빠르게 두드리면 손끝이 칸 가장자리를 벗어난 것으로 읽혀 누름이 버려졌다.
           *   손가락이 거의 움직이지 않았다는 것은 isTap 이 이미 확인했으므로, 누르기 시작한 단추를 그대로 눌러 준다.
           *   다만 그 사이에 창(일지, 특전 고르기 등)이 위에 떴으면 아래 단추는 누르지 않는다.
           */
          var veil = under && under.closest ? under.closest('.story-veil, [role="dialog"], [role="alert"]') : null;
          if (btn && !btn.disabled && !(veil && !veil.contains(btn))) {
            synth = { btn: btn, at: Date.now() };
            /* 4.0.3: 그림([data-tap])은 누른 자리를 함께 넘긴다. btn.click() 은 자리(clientX/Y)가 0 이라서, 누른 자리로 대상을 가리는 그림(5구역 병실)에서는
               빠르게 이어 누른 것이 엉뚱한 대상으로 갔다(자리 없음 = 자판으로 누른 것으로 보고 '가장 급한 사람'을 골랐다) */
            if (btn.hasAttribute && btn.hasAttribute('data-tap') && typeof MouseEvent === 'function') btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: t.clientX, clientY: t.clientY }));
            else btn.click();
            made = true;
          }
          else if (quick && !(s.target && s.target.closest && s.target.closest('input, textarea, select, a'))) made = true;      // 빈 곳을 두 번 눌러도 화면이 커지지 않게
        }
        if (made && e.cancelable) e.preventDefault();      // 브라우저가 뒤늦게 한 번 더 누르지 않게
        if (e.touches.length === 0) { multi = false; starts = {}; }
      }, { passive: false });
      document.addEventListener('touchcancel', function (e) {
        for (var i = 0; i < e.changedTouches.length; i++) delete starts[e.changedTouches[i].identifier];
        if (e.touches.length === 0) { multi = false; starts = {}; }
      }, { passive: true });
    } catch (err) { /* 터치가 없는 기기: 할 일이 없다 */ }
  }
  function wireNotify() {
    var app = nativeApp(), row = $('notify-row');
    if (!row || (!app && !webPushReady())) return;
    row.hidden = false;
    function show(on) { document.querySelectorAll('[data-notify]').forEach(function (b) { b.setAttribute('aria-pressed', (b.getAttribute('data-notify') === 'on') === on ? 'true' : 'false'); }); }
    var now = false;
    if (app) { try { now = !!app.getNotify(); } catch (e) { now = true; } }
    else now = recall(PUSH_KEY) === 'on' && Notification.permission === 'granted';
    show(now);
    document.querySelectorAll('[data-notify]').forEach(function (b) {
      b.addEventListener('click', function () {
        var on = b.getAttribute('data-notify') === 'on';
        if (app) { try { app.setNotify(on); } catch (e) { return; } show(on); return; }
        if (!on) { remember(PUSH_KEY, 'off'); show(false); webPushOff(); return; }
        webPushOn().then(function (ok) {
          remember(PUSH_KEY, ok ? 'on' : 'off'); show(ok);
          toast(ok ? '알림을 켰어요' : '알림을 켜지 못했어요. 폰 설정에서 알림을 허용해 주세요.');
        }, function () { show(false); toast('알림을 켜지 못했어요'); });
      });
    });
  }
  /** 짧은 진동. 설정에서 껐거나 기기가 지원하지 않으면 아무 일도 하지 않는다. */
  // 3.1.1: 아직 화면을 한 번도 누르지 않았으면 진동을 부르지 않는다. 브라우저가 막으면서 오류를 찍는다(공사가 저절로 끝날 때처럼 누르지 않고도 진동이 불리는 일이 생겼다)
  function buzz(ms) { try { var ua = navigator.userActivation; if (prefs.vibrate === 'on' && navigator.vibrate && (!ua || ua.hasBeenActive)) navigator.vibrate(ms); } catch (e) { /* 진동은 없어도 된다 */ } }
  function recall(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function remember(key, value) { try { localStorage.setItem(key, String(value)); } catch (e) { /* 기억만 못 한다 */ } }
  function hasProgress(st) { return !!st && (st.lifetimeEarned > 0 || st.clicks > 0); }
  function summary(st) {
    return C.zoneLabel(st) + ' · D+' + st.day + ' · 누적 물자 ' + fmt(st.lifetimeEarned) + ' · 항체 샘플 ' + fmt(st.antibodies);
  }
  var Cloud = {
    ref: null, role: 'none', lastCycle: 0, device: '', stamp: 0, chain: Promise.resolve(), takeTimer: null,
    show: function (key) { setText($('cloud-status'), CLOUD_TEXT[key] || CLOUD_TEXT.none); },
    /** 작업을 한 줄로 세운다. 앞 작업이 실패해도 뒤 작업은 실행된다. */
    run: function (job) {
      Cloud.chain = Cloud.chain.then(job).catch(function (e) { console.warn('cloud', e); Cloud.show('retry'); });
      return Cloud.chain;
    },
    /** 뷰어가 기능을 조금 늦게 붙이는 경우가 있어 최대 10초까지 기다려 본다. */
    waitForHost: function () {
      return new Promise(function (resolve) {
        var tries = 0;
        (function check() {
          if (window.claude && typeof window.claude.use === 'function') return resolve(true);
          if (++tries > 20) return resolve(false);
          setTimeout(check, 500);
        })();
      });
    },
    init: async function () {
      try {
        Cloud.device = recall(DEVICE_KEY) || '';
        if (!Cloud.device) { Cloud.device = 'd' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); remember(DEVICE_KEY, Cloud.device); }
        Cloud.stamp = Number(recall(STAMP_KEY)) || 0;
        if (!(await Cloud.waitForHost())) return; // 파일·exe 로 실행 중: 브라우저 저장만 쓴다
        Cloud.show('connecting');
        var got = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
        var id = got[0] && got[1] ? await got[1].id() : null;
        if (!id) { Cloud.show('none'); return; }
        Cloud.ref = got[0].doc('data/users/' + id + '/save');
        await Cloud.check();
        // 서버 문서가 바뀌면 곧바로 듣는다(넘겨받기 요청, 다른 기기의 가져감). 실패해도 1분 주기 확인이 남는다.
        try {
          Cloud.ref.onSnapshot(function (snap) {
            if (!snap || (snap.metadata && (snap.metadata.fromCache || snap.metadata.hasPendingWrites))) return; // 확정된 내용만 본다
            var body = snap.exists ? snap.data() : null;
            Cloud.run(function () { return Cloud.onDoc(body); });
          }, function () { /* 실시간 수신이 끊겨도 주기 확인으로 계속한다 */ });
        } catch (e) { /* 위와 같다 */ }
      } catch (e) {
        console.warn('cloud init', e);
        Cloud.ref = null;
        Cloud.setRole('none');
        Cloud.show('off');
      }
    },
    setStamp: function (t) { Cloud.stamp = t; remember(STAMP_KEY, t); },
    /** 역할을 바꾸고, 멈춤 화면과 게임의 일시 정지를 거기에 맞춘다. */
    setRole: function (role) {
      Cloud.role = role;
      paused = role === 'standby' || role === 'taking';
      $('standby').hidden = !paused;
      $('standby-take').disabled = role === 'taking';
      setText($('standby-take'), role === 'taking' ? '넘겨받는 중…' : '여기서 이어하기');
      if (!paused) lastFrame = Date.now(); // 멈춰 있던 시간이 한꺼번에 진행되지 않게 한다
      if (role === 'owner') Cloud.show('on');
      if (paused) Cloud.show('standby');
    },
    /** 서버 문서를 해석한다. 내용이 없거나 깨졌으면 remote 가 null. */
    parse: function (body) {
      var d = { remote: null, savedAt: 0, device: null, wants: null };
      if (!body || typeof body.json !== 'string') return d;
      try { d.remote = C.deserialize(body.json, Date.now()); } catch (e) { return d; }
      d.savedAt = typeof body.savedAt === 'number' && isFinite(body.savedAt) ? body.savedAt : d.remote.lastSeen;
      d.device = typeof body.device === 'string' ? body.device : null;
      d.wants = typeof body.wants === 'string' ? body.wants : null;
      return d;
    },
    read: async function () {
      var snap = await withTimeout(Cloud.ref.get(), 10000);
      return snap && snap.exists ? snap.data() : null;
    },
    adopt: function (remote, savedAt) {
      home = null;      // 다른 기기의 진행을 받으면 하던 스테이지는 버린다
      state = remote;
      Cloud.setStamp(savedAt);
      log('다른 기기에서 하던 진행을 이어받았다. ' + summary(state), 'good');
      reportAway(C.applyOffline(state, (Date.now() - savedAt) / 1000));
      noteMineRefund();
      Store.save();
      render();
    },
    /** 서버에 올린다. toDevice 를 주면 그 기기에게 진행을 넘긴다는 뜻이다. */
    write: async function (toDevice) {
      if (!Cloud.ref) return;
      var now = Date.now();
      if (!home) state.lastSeen = now;
      try {
        await withTimeout(Cloud.ref.set({ json: C.serialize(mainState()), savedAt: now, device: toDevice || Cloud.device, wants: null, zone: C.zoneLabel(mainState()) }), 15000);
        Cloud.setStamp(now);
        if (Cloud.role === 'owner') Cloud.show('on');
      } catch (e) {
        // invalid_argument: 이 뷰어는 쓸 권한이 없다 → 계정 저장을 끄고 이 기기에서만 진행한다. 그 외는 다음 주기에 재시도.
        if (e && e.code === 'invalid_argument') { Cloud.ref = null; Cloud.setRole('none'); Cloud.show('off'); }
        else Cloud.show('retry');
      }
    },
    /**
     * 서버 문서의 현재 내용을 보고 이 기기의 역할을 정한다. 실시간 수신과 주기 확인 양쪽에서 불린다.
     */
    onDoc: async function (body) {
      if (!Cloud.ref) return;
      var me = Cloud.device, d = Cloud.parse(body);
      if (!d.remote) { // 서버에 저장이 없다: 이 기기가 진행한다
        if (Cloud.role !== 'owner') { Cloud.setRole('owner'); await Cloud.write(); }
        return;
      }
      if (d.device === me) {
        if (Cloud.role === 'taking') { // 상대가 진행을 넘겨줬다
          clearTimeout(Cloud.takeTimer);
          await Cloud.takeFrom(d);
        } else if (Cloud.role !== 'owner') {
          Cloud.setRole('owner'); // 지난번에도 이 기기였다. 이 기기의 저장이 더 최근이므로 그대로 쓴다
        } else if (d.wants && d.wants !== me) { // 다른 기기가 넘겨 달라고 한다: 최신 진행을 넘기고 멈춘다
          await Cloud.write(d.wants);
          Cloud.setRole('standby');
        }
        return;
      }
      // 서버의 진행은 다른 기기 것이다
      setText($('standby-info'), summary(d.remote));
      if (Cloud.role === 'owner') { Cloud.setRole('standby'); return; } // 다른 기기가 가져갔다
      if (Cloud.role !== 'none') return;                                 // 이미 멈춰 있거나 넘겨받는 중
      if (Date.now() - d.savedAt < LIVE_MS) Cloud.setRole('standby');    // 그 기기가 아직 켜져 있다
      else await Cloud.takeFrom(d);                                      // 꺼진 지 오래다: 바로 이어받는다
    },
    /** 서버의 진행 d 를 이 기기로 가져온다. 어느 쪽을 살릴지 애매하면 묻는다. */
    takeFrom: async function (d) {
      var differs = d.remote.lifetimeEarned !== state.lifetimeEarned || d.remote.retreats !== state.retreats || d.remote.runEarned !== state.runEarned;
      var useRemote;
      if (!hasProgress(d.remote)) useRemote = false;
      else if (!hasProgress(state)) useRemote = true;
      else if (Cloud.stamp === 0 && differs) useRemote = await Cloud.ask(d.remote); // 서버와 맞춰 본 적 없는 기기: 조용히 지우지 않는다
      else useRemote = true;
      if (useRemote) Cloud.adopt(d.remote, d.savedAt);
      Cloud.setRole('owner');
      await Cloud.write();
    },
    /** "여기서 이어하기": 진행 중인 기기에 넘겨 달라고 요청하고, 답이 없으면 마지막 저장을 가져온다. */
    take: function () {
      if (!Cloud.ref || Cloud.role !== 'standby') return;
      Cloud.setRole('taking');
      Cloud.run(async function () {
        try { await withTimeout(Cloud.ref.update({ wants: Cloud.device }), 8000); } catch (e) { /* 요청을 못 남겨도 아래에서 직접 가져온다 */ }
      });
      Cloud.takeTimer = setTimeout(function () {
        Cloud.run(async function () {
          if (Cloud.role !== 'taking') return; // 그사이 넘겨받았다
          var d = Cloud.parse(await Cloud.read());
          if (d.remote) await Cloud.takeFrom(d);
          else { Cloud.setRole('owner'); await Cloud.write(); }
        });
      }, HANDOFF_WAIT_MS);
    },
    /** 주기 확인: 서버를 읽어 역할을 다시 정하고, 진행 중인 기기라면 최신 진행을 올린다. */
    check: function () {
      if (!Cloud.ref) return Promise.resolve();
      Cloud.lastCycle = Date.now();
      return Cloud.run(async function () {
        await Cloud.onDoc(await Cloud.read());
        if (Cloud.role === 'owner' && Date.now() - Cloud.stamp > 5000) await Cloud.write();
        Cloud.lastCycle = Date.now();
      });
    },
    /** 진행 중인 기기일 때만 즉시 올린다(이주, 불러오기, 초기화, 탭을 가릴 때). */
    flush: function () {
      if (Cloud.ref && Cloud.role === 'owner') Cloud.run(function () { return Cloud.write(); });
    },
    /** 어느 진행을 쓸지 묻는다. 계정 저장을 고르면 true. 고를 때까지 서버에는 아무것도 쓰지 않는다. */
    ask: function (remote) {
      return new Promise(function (resolve) {
        setText($('sync-local'), summary(state));
        setText($('sync-remote'), summary(remote));
        $('sync').hidden = false;
        function done(useRemote) {
          $('sync').hidden = true;
          $('sync-use-local').onclick = null; $('sync-use-remote').onclick = null;
          resolve(useRemote);
        }
        $('sync-use-local').onclick = function () { done(false); };
        $('sync-use-remote').onclick = function () { done(true); };
        try { $('sync-use-remote').focus(); } catch (e) { /* 초점을 못 옮겨도 진행한다 */ }
      });
    }
  };

  /* ---------- 업데이트 ---------- */
  var VERSION_KEY = 'zone7-version';
  var UPDATE_EVERY_MS = 30 * 60 * 1000;
  /**
   * 새 버전 확인과 적용.
   *   - 설치형(PWA)에서만 서버의 version.json 을 확인한다: 열 때, 30분마다, 화면으로 돌아올 때.
   *     새 버전이면 알림 띠를 띄우고, "지금 업데이트"를 누르면 저장 → 예전 파일 지우기 → 새로 열기 순으로 진행한다.
   *   - Claude 에 게시된 페이지는 뷰어가 알아서 새 버전으로 바꿔 주므로 확인하지 않는다.
   *   - 어느 쪽이든, 버전이 바뀐 뒤 처음 열면 한 번 알려 준다(afterUpdate).
   * 확인에 실패해도(오프라인 등) 게임에는 영향이 없다.
   */
  var Update = {
    current: window.ZONE7_VERSION || '', lastCheck: 0, offered: '',
    enabled: function () { return !!(window.ZONE7_PWA && window.Updater && Update.current); },
    check: function () {
      if (!Update.enabled()) return;
      Update.lastCheck = Date.now();
      // version.json 의 주소를 매번 다르게 해서(?t=) 기기에 저장된 예전 답을 받지 않는다
      window.Updater.checkRemote(window.fetch.bind(window), 'version.json?t=' + Date.now(), Update.current).then(function (r) {
        if (!r.available || r.info.version === Update.offered) return; // "나중에"를 누른 버전은 다시 묻지 않는다
        setText($('update-text'), '새 버전 ' + (r.info.name || r.info.version) + (C.hasBatchim(r.info.name || r.info.version) ? '이' : '가') + ' 나왔다.' + (r.info.title ? ' ' + r.info.title + '.' : ''));
        $('update-bar').dataset.version = r.info.version;
        $('update-bar').hidden = false;
      });
    },
    /** 진행을 저장하고, 저장해 둔 예전 파일을 지운 뒤 새로 연다. 어느 단계가 실패해도 새로 열기까지는 간다. */
    apply: async function () {
      $('update-now').disabled = true;
      setText($('update-now'), '업데이트 중…');
      if (!paused) Store.save();
      try { if (window.caches) { var keys = await caches.keys(); await Promise.all(keys.map(function (k) { return caches.delete(k); })); } } catch (e) { /* 지우지 못해도 서비스 워커가 새 파일을 받아 온다 */ }
      try { var reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration(); if (reg) await reg.update(); } catch (e) { /* 위와 같다 */ }
      // 그냥 새로 고치면 기기에 저장된 예전 페이지가 다시 뜰 수 있다(그러면 알림 띠가 또 나온다).
      // 주소 뒤에 새 버전 번호를 붙여서 열어 저장된 것을 건너뛴다.
      var target = $('update-bar').dataset.version || String(Date.now());
      try { location.replace(location.origin + location.pathname + '?v=' + encodeURIComponent(target)); }
      catch (e) { location.reload(); }
    },
    /** 지난번에 열었을 때와 버전이 다르면 한 번 알린다. */
    afterUpdate: function () {
      if (!Update.current) return;
      var seen = recall(VERSION_KEY);
      remember(VERSION_KEY, Update.current);
      if (seen && seen !== Update.current) {
        var name = PATCH_NOTES.length ? PATCH_NOTES[0].ver : Update.current;
        notice(name + (C.hasBatchim(name) && !/[178]$/.test(name) ? '으로' : '로') + ' 업데이트됐다. 기록 > 패치에서 바뀐 점을 볼 수 있다.', 8000);
      }
    }
  };

  /* ---------- 작은 DOM 도우미 ---------- */
  /** 값이 바뀐 경우에만 DOM 을 건드려 0.1초 주기 갱신 비용을 줄인다. */
  /** 진행 바 채우기: el 의 --p 를 0~1 로 둔다. 잘못된 값(NaN, 범위 밖)은 0~1 로 맞춘다. 값이 같으면 건드리지 않는다. */
  /**
   * 값 아래에 "지금 가진 물자가 그 값의 얼마쯤인지"를 가는 띠로 칠한다(1.5.9). 살 수 있으면 띠를 지운다.
   * 얼마나 더 모아야 하는지를 숫자를 견주지 않고도 알 수 있다.
   */
  function afford(el, cost) {
    if (!el) return;
    var p = !(cost > 0) || !isFinite(cost) || cost <= state.supplies ? -1 : Math.max(0, Math.min(1, state.supplies / cost)), key = p < 0 ? '' : (p * 100).toFixed(0);
    if (el._afford === key) return;
    el._afford = key;
    el.style.background = p < 0 ? '' : 'linear-gradient(90deg, var(--hazard) ' + key + '%, var(--rule) ' + key + '%) left bottom / 100% 3px no-repeat';
    el.style.paddingBottom = p < 0 ? '' : '4px';
  }
  function fill(el, ratio) {
    if (!el) return;
    var p = typeof ratio === 'number' && ratio > 0 ? Math.min(1, ratio) : 0, v = p.toFixed(3);
    if (el._p === v) return;
    var back = parseFloat(v) < parseFloat(el._p || '0');
    el._p = v;
    if (back) { el.style.transition = 'none'; el.style.setProperty('--p', v); void el.offsetWidth; el.style.transition = ''; }   // 처음으로 돌아갈 때는 되감기지 않게 바로 바꾼다
    else el.style.setProperty('--p', v);
  }
  /**
   * 글에서 문장이 끝나는 자리를 찾아 표시(SEP)를 넣는다. 화면에 넣을 때 fillText 가 문장마다 한 덩어리로 묶는다.
   */
  var SEP = '\u0001';
  function lines(text) {
    if (typeof text !== 'string') return text;
    // 따옴표(“ ”) 안에서는 줄을 바꾸지 않는다: 대사는 한 줄로 읽혀야 한다. 따옴표가 닫힌 뒤에 문장이 끝나면 거기서 바꾼다
    var out = '', depth = 0;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === '“') depth++;
      else if (ch === '”') depth = Math.max(0, depth - 1);
      if (ch === ' ' && depth === 0 && i > 0 && i < text.length - 1 && /\S/.test(text[i + 1]) && /[.!?…]$|[.!?…][”’"')]$/.test(text.slice(Math.max(0, i - 2), i))) out += SEP;
      else out += ch;
    }
    return out;
  }
  /** 목표 글: 진행 숫자(괄호)도 한 덩어리로 묶어서, 자리가 모자라면 통째로 아랫줄로 내려가게 한다. */
  function goalLines(text) { return String(text).replace(/ \(/g, SEP + '('); }
  /**
   * 줄 정렬(1.0.6): 문장 하나를 한 덩어리(inline-block)로 묶는다.
   *   한 줄에 다 들어가면 한 줄로 나오고, 넘치면 문장 사이에서만 줄이 바뀐다. 문장 중간에서 꺾이는 것은 문장 하나가 한 줄보다 길 때뿐이다.
   *   전에는 문장마다 무조건 줄을 바꿔서, 짧은 두 문장도 두 줄이 됐다.
   *   글 안의 줄바꿈(\n)은 그대로 줄을 바꾼다.
   */
  /*
   * 4.7.4 재화 아이콘: 물자 · 항체 샘플 · 간식 · 뽑기권 · 조각 · 혈청 · 생존자를 글 대신 작은 도트 그림으로 보인다.
   *   글 안에 IC.ticket 같은 표(\u0002이름\u0002)를 넣으면 fillText 가 그 자리에 그림(<i class="ic ic-이름">)을 넣는다.
   *   그림은 처음 한 번 캔버스로 그려 CSS 배경(data URL)으로 만든다(icInit). 어두운 테두리를 둘러서 노란 단추 위에서도 묻히지 않는다.
   *   화면 읽기 프로그램은 aria-label(이름)을 읽고, PC 에서는 마우스를 올리면 이름이 뜬다(title).
   *   일지(log)처럼 문장으로 읽는 글에는 넣지 않는다. 숫자와 함께 짧게 보이는 곳에만 쓴다.
   */
  var IC_MARK = '\u0002';      // SEP(\u0001)과 겹치지 않게
  var IC_ART = {
    supply:   { name: '물자', pal: { t: '#c8945a', T: '#a87440', b: '#8a5a32', B: '#6b4426', s: '#5a5048' }, g: ['..............', '..tttttttttt..', '.tTTTTTTTTTTt.', '.bbbsbbbbsbbb.', '.bbbsbbbbsbbb.', '.BBBsBBBBsBBB.', '.bbbsbbbbsbbb.', '.bbbsbbbbsbbb.', '.BBBsBBBBsBBB.', '.bbbsbbbbsbbb.', '.BBBBBBBBBBBB.', '..............'] },
    antibody: { name: '항체 샘플', pal: { c: '#d8453a', C: '#a83028', g: '#cfe6f0', G: '#8fb0bc', l: '#7fd8a0', L: '#4aa870', w: '#ffffff' }, g: ['.....cccc.....', '.....CCCC.....', '......gG......', '......gG......', '.....gggG.....', '....gwlllG....', '...gwllllLG...', '...gllllllLG..', '...glllllLLG..', '....gLLLLLG...', '.....GGGGG....', '..............'] },
    treat:    { name: '간식', pal: { t: '#ecd09a', T: '#c89a5a', w: '#fff4dc' }, g: ['..............', '..............', '.ww........ww.', 'wttw......wttw', 'wtttttttttttTw', '.ttttttttttTT.', '.tttttttttTTT.', 'wttTTTTTTTTTTw', 'tTTt......tTTT', '.TT........TT.', '..............', '..............'] },
    ticket:   { name: '뽑기권', pal: { w: '#fff2a0', y: '#f0b400', Y: '#c88a00', d: '#a85a00', s: '#c86a00' }, g: ['..............', 'wwwwwwwwwwwwww', 'yyyyyyyyydyyyY', 'yyyysyyyyyyyyY', '.yysssyyydyyy.', '..yysyyyyyyy..', '.yyyyyyyydyyy.', 'yyyyyyyyyyyyyY', 'yyyyyyyyydyyyY', 'YYYYYYYYYYYYYY', '..............', '..............'] },
    ptix:     { name: '데려오기권', pal: { w: '#ffe4c0', y: '#f0a050', Y: '#b86a28', d: '#7a3e18', s: '#7a3e18' }, g: ['..............', 'wwwwwwwwwwwwww', 'yyyyyyyyydyyyY', 'yyyysyyyyyyyyY', '.yysssyyydyyy.', '..yysyyyyyyy..', '.yyyyyyyydyyy.', 'yyyyyyyyyyyyyY', 'yyyyyyyyydyyyY', 'YYYYYYYYYYYYYY', '..............', '..............'] },      // 5.0.1 데려오기권: 뽑기권 모양에 친구 조각 빛깔
    shard:    { name: '조각', pal: { p: '#b48aff', P: '#7a52c8', w: '#e8d8ff' }, g: ['..............', '......pp......', '.....wppP.....', '....wpppPP....', '...wppppPP....', '...ppppppPP...', '..pppppppPP...', '..ppppppPPP...', '...pppppPP....', '....ppPPP.....', '.....PPP......', '..............'] },
    pshard:   { name: '친구 조각', pal: { c: '#c07a30', w: '#ffd8a8', O: '#7a3e18' }, g: ['....cccccc....', '..cwwwwwwwwc..', '.cwwwOwwOwwwc.', '.cwOwOwwOwOwc.', 'cwwOwwwwwwOwwc', 'cwwwwwOOwwwwwc', 'cwwwwOOOOwwwwc', 'cwwwOOOOOOwwwc', '.cwwOOOOOOwwc.', '.cwwwOOwOOwwc.', '..cwwwwwwwwc..', '....cccccc....'] },      // 4.9.9 친구 조각: 발바닥 무늬 동전(작게 보여도 알아보게 바탕 위에 발바닥)
    serum:    { name: '혈청', pal: { H: '#b4b8c0', g: '#e8f6ff', G: '#a8c0cc', y: '#f0b400', Y: '#c88a00', n: '#d0d4dc' }, g: ['..............', '..............', '.H............', '.HgggggggG....', 'HHgyyyyyyGHnnn', '.HgYYYYYYG....', '.HGGGGGGGG....', '.H............', '..............', '..............', '..............', '..............'] },
    people:   { name: '생존자', pal: { s: '#e6c9a0', h: '#4a3428', c: '#3f7f8a', C: '#2c5a62', r: '#d8644e', R: '#a84030', q: '#6b4a3a' }, g: ['..............', '..hh.....qq...', '.hhhh...qqqq..', '.hssh...qssq..', '.hssh...ssss..', '..ss.....ss...', '.cccc...rrrr..', 'ccccCC.rrrrRR.', 'sccCCs.srrRRs.', '.ccCC...rrRR..', '.cc.C...rr.R..', '..............'] }
  };
  var IC = {}; Object.keys(IC_ART).forEach(function (k) { IC[k] = IC_MARK + k + IC_MARK; });
  /** 아이콘 그림을 CSS 로 만든다(한 번만). 그림 둘레 1칸에 어두운 테두리. 실패해도 글자는 그대로 보인다(그림 자리만 빈다). */
  function icInit() {
    try {
      if (document.getElementById('ic-style')) return;
      var css = '';
      Object.keys(IC_ART).forEach(function (k) {
        var a = IC_ART[k], W = a.g[0].length + 2, H = a.g.length + 2, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
        var g = cv.getContext('2d'), on = function (x, y) { var r = a.g[y]; return !!(r && a.pal[r.charAt(x)]); };
        g.fillStyle = 'rgba(14,11,8,.85)';      // 테두리: 그림 칸의 위아래 · 옆 칸 가운데 비어 있는 곳
        for (var y = -1; y <= a.g.length; y++) for (var x = -1; x <= a.g[0].length; x++) if (!on(x, y) && (on(x - 1, y) || on(x + 1, y) || on(x, y - 1) || on(x, y + 1))) g.fillRect(x + 1, y + 1, 1, 1);
        a.g.forEach(function (row, yy) { for (var xx = 0; xx < row.length; xx++) { var c = a.pal[row.charAt(xx)]; if (c) { g.fillStyle = c; g.fillRect(xx + 1, yy + 1, 1, 1); } } });
        css += '.ic-' + k + '{background-image:url(' + cv.toDataURL() + ')}';
      });
      var st = document.createElement('style'); st.id = 'ic-style'; st.textContent = css; document.head.appendChild(st);
    } catch (e) { /* 그림이 없어도 놀이에는 지장이 없다 */ }
  }
  /** 글을 node 에 붙인다. 아이콘 표가 있으면 그 자리에 그림을 넣는다. */
  function appendRich(node, str) {
    if (str.indexOf(IC_MARK) < 0) { node.appendChild(document.createTextNode(str)); return; }
    str.split(IC_MARK).forEach(function (part, i) {
      if (i % 2 === 1 && IC_ART[part]) { var ic = document.createElement('i'); ic.className = 'ic ic-' + part; ic.setAttribute('role', 'img'); ic.setAttribute('aria-label', IC_ART[part].name); ic.title = IC_ART[part].name; node.appendChild(ic); }
      else if (part) node.appendChild(document.createTextNode(part));
    });
  }
  function fillText(node, text) {
    var marked = lines(text);
    if (typeof marked !== 'string' || (marked.indexOf(SEP) < 0 && marked.indexOf('\n') < 0 && marked.indexOf(' · ') < 0)) {
      if (typeof text === 'string' && text.indexOf(IC_MARK) >= 0) { node.textContent = ''; appendRich(node, text); } else node.textContent = text;      // 4.7.4 아이콘이 든 글
      return;
    }
    node.textContent = '';
    marked.split('\n').forEach(function (row, ri) {
      if (ri > 0) node.appendChild(document.createElement('br'));
      row.split(SEP).forEach(function (part, pi) {
        if (pi > 0) node.appendChild(document.createTextNode(' '));
        // 가운뎃점( · )으로 이은 글은 토막마다 묶는다(1.3.0): "연속 호가 5 · 판매 +50% · 직접 팔면 끊겨요"가 토막 중간에서 끊기지 않게.
        // 구분점은 앞 토막에 붙여 두어서, 줄이 바뀌어도 새 줄이 점으로 시작하지 않는다
        var bits = part.split(' · ');
        bits.forEach(function (bit, bi) {
          if (bi > 0) node.appendChild(document.createTextNode(' '));
          var span = document.createElement('span');
          span.className = 'sn'; appendRich(span, bit + (bi < bits.length - 1 ? ' ·' : ''));
          node.appendChild(span);
        });
      });
    });
  }
  /** 글을 넣는다. 같은 글이면 건드리지 않는다(매 프레임 다시 그리지 않게, 넣은 글을 기억해 둔다). */
  function setText(el, text) { if (!el || el.__raw === text) return; el.__raw = text; fillText(el, text); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) { n.__raw = text; fillText(n, text); }
    return n;
  }
  function pad3(n) { return n < 1000 ? ('00' + n).slice(-3) : String(n); }
  function clock(sec) {
    sec = Math.max(0, Math.ceil(sec));
    return Math.floor(sec / 60) + ':' + ('0' + (sec % 60)).slice(-2);
  }
  function duration(sec) {
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h > 0 ? h + '시간 ' + m + '분' : m > 0 ? m + '분' : Math.floor(sec) + '초';
  }

  /* ---------- 무전 로그 ---------- */
  var FLAVOR = [
    '북쪽 고가도로에서 연기가 보인다. 누군가 아직 살아 있다.',
    '수색조가 통조림 상자를 들고 돌아왔다. 유통기한은 묻지 않기로 했다.',
    '무전기에서 잡음 사이로 노랫소리가 들렸다.',
    '아이들이 방벽 안쪽에 분필로 그림을 그렸다.',
    '오늘은 비가 온다. 정수기 담당이 웃는다.',
    '옥상 감시조 보고: 서쪽 아파트 단지, 움직임 다수.',
    '누군가 달력에 오늘도 줄을 그었다.',
    '발전기 소리가 멎자 모두가 숨을 죽였다. 다시 돌아간다.',
    '떠돌이 상인이 건전지를 두고 갔다. 소문도 하나 흘리고 갔다.',
    '방벽 너머에서 긁는 소리가 밤새 이어졌다.'
  ];
  /** 잡담 한 줄: 주머니에서 하나씩 꺼내 쓰고, 다 쓰면 다시 채운다(같은 줄이 연달아 나오지 않게). */
  var chatterBag = [];
  function nextChatter() {
    if (!chatterBag.length) chatterBag = FLAVOR.slice();
    return chatterBag.splice(Math.floor(Math.random() * chatterBag.length), 1)[0];
  }
  /** 5.4.0: 옛 공단 저장을 광산으로 옮기며 남은 물자를 돌려줬으면 일지에 한 번 적는다(저장을 읽은 바로 뒤에만 값이 있다). */
  function noteMineRefund() {
    if (!state || !(state.mineRefund > 0)) return;
    log('3구역 공단이 광산으로 바뀌었다. 공단 줄에 들인 물자로 광산 줄을 들였고, 남은 물자 ' + fmt(state.mineRefund) + '은 돌려받았다.', 'good');
    state.mineRefund = 0;
  }
  function log(text, kind) {
    var list = $('log');
    var li = el('li', kind ? 'log-' + kind : '');
    li.appendChild(el('span', 'log-day', 'D+' + pad3(state ? state.day : 1)));
    li.appendChild(el('span', 'log-text', text));
    list.insertBefore(li, list.firstChild);
    setText($('m-story'), li.lastChild.textContent);      // 폰 화면의 상황 칸에도 같은 줄을 적는다
    setText($('story-latest'), li.lastChild.textContent);      // 상황 화면의 '최근 무전' 한 줄(글 대신 요소가 넘어오는 로그도 있어서, 화면에 찍힌 글을 읽는다)
    while (list.children.length > LOG_MAX) list.removeChild(list.lastChild);
  }
  /** 화면 구석에 잠깐 떴다 사라지는 쪽지. 무전 로그를 안 보고 있어도 알아챌 일(업적, 유물 등)에 쓴다. */
  /** "3구역 …"처럼 구역 번호로 시작하는 알림이 지나온 구역 것인가. */
  function pastZoneText(text) { var m = /^([1-7])구역/.exec(String(text)); return !!m && state && Number(m[1]) - 1 < state.zone; }
  function toast(text) {
    // 2.9.3: 지나온 구역의 알림은 띄우지 않는다(일지에는 남는다). 뒤 구역에 가 있으면 앞 구역들의 주문 · 고장 · 트럭 알림이 쉬지 않고 올라왔다
    if (pastZoneText(text)) return;
    var box = $('toasts');
    var t = el('div', 'toast' + (String(text).length > 26 ? ' long' : ''), text);
    t.addEventListener('animationend', function () { t.remove(); });
    t.addEventListener('click', function () { t.remove(); });      // 5.6.3 가리는 알림은 누르면 바로 닫힌다
    box.appendChild(t);
    var keep = window.innerWidth > 640 ? 2 : 3;      // 4.8.9 PC 는 두 장까지(한꺼번에 쏟아져도 덜 가린다)
    while (box.children.length > keep) box.removeChild(box.firstChild); // 한꺼번에 쏟아져도 3장까지만
  }
  /**
   * 화면 위 알림 띠. ms 를 주면 그 시간 뒤에 스스로 닫힌다(2.8.8: "업데이트됐다"는 읽고 나면 닫을 일만 남는 알림이었다).
   * ms 가 없으면 닫기를 누를 때까지 남는다: 오류처럼 꼭 봐야 하는 알림은 사라지면 안 된다.
   */
  var noticeTimer = null;
  function notice(text, ms) {
    setText($('notice-text'), text);
    $('notice').hidden = false;
    if (noticeTimer) { clearInterval(noticeTimer); noticeTimer = null; }      // 뒤에 온 알림을 앞 알림의 시계가 닫지 않게
    setText($('notice-close'), '닫기');
    if (!(ms > 0)) return;
    // 2.9.0: 닫기 단추에 남은 초를 적는다("닫기 8"). 언제 사라지는지 보이고, 기다리지 않고 눌러 닫을 수도 있다.
    // 시작 화면이 가리고 있는 동안에는 세지 않는다: 보이기도 전에 시간이 다 가지 않게.
    var left = ms;
    function shown() { var boot = $('boot'); return !(boot && !boot.hidden && boot.getClientRects().length > 0) && !document.hidden; }
    function paint() { setText($('notice-close'), '닫기 ' + Math.max(1, Math.ceil(left / 1000))); }
    paint();
    noticeTimer = setInterval(function () {
      if ($('notice').hidden || $('notice-text').textContent !== text) { clearInterval(noticeTimer); noticeTimer = null; return; }      // 이미 닫았거나 다른 알림으로 바뀌었다
      if (!shown()) return;
      left -= 250;
      if (left <= 0) { clearInterval(noticeTimer); noticeTimer = null; $('notice').hidden = true; setText($('notice-close'), '닫기'); } else paint();
    }, 250);
  }

  /* ---------- 5.2.8 추천 꼬리표: 보이는 구매 줄 가운데 무엇을 사면 좋은지(모든 구역 · 방벽 · 개조) ----------
   * 고르는 일은 core 의 recommend 가 한다(저장을 복사해 하나씩 사 보고 잰다). 여기서는 보이는 줄만 넘기고 꼬리표를 붙인다.
   * 1.5초에 한 번, 또는 구역 · 칸을 옮겼을 때만 다시 잰다. */
  var recTimer = null, recAt = 0, recKey = '';
  function recPaint() {
    try {
      var all = document.querySelectorAll('button.row'), shown = [], by = {};
      Array.prototype.forEach.call(all, function (b) { if (b.id && b.id.indexOf('row-') === 0 && b.offsetParent !== null) shown.push(b.id.slice(4)); });
      if (shown.length) C.recommend(state, tab === 'wall' ? 'wall' : Number(tab.slice(1)), shown).forEach(function (p) { by[p.id] = p; });
      Array.prototype.forEach.call(all, function (b) {
        var p = b.id ? by[b.id.slice(4)] : null, text = !p ? '' : p.kind === 'goal' ? '목표' : '추천';      /* 5.2.9 꼬리표는 '추천' 한마디만(이유는 빛깔로: 초록 수입 · 빨강 오늘 밤) */
        if ((b._recText || '') === text) return; b._recText = text;
        if (!b._rec) { if (!text) return; b._rec = el('span', 'row-rec'); b.appendChild(b._rec); }
        b._rec.hidden = !text; b._rec.textContent = text;      // textContent: ' · '에서 줄이 나뉘지 않게
        b._rec.className = 'row-rec' + (p && p.kind === 'goal' ? ' goal' : p && p.kind === 'night' ? ' night' : '');
        b.classList.toggle('rec', !!p && p.kind !== 'goal'); b.classList.toggle('rec-night', !!p && p.kind === 'night');
      });
    } catch (e) { /* 추천은 덤이다 */ }
  }
  function recSoon() {
    var key = tab + '|' + pane;
    if (recTimer || (key === recKey && Date.now() - recAt < 1500)) return;
    recTimer = setTimeout(function () { recTimer = null; recAt = Date.now(); recKey = tab + '|' + pane; recPaint(); }, 0);
  }

  /* ---------- 목록 만들기 (최초 1회) ---------- */
  function buildRow(def, onBuy) {
    var btn = el('button', 'row');
    btn.type = 'button';
    btn.id = 'row-' + def.id;
    var head = el('span', 'row-head');
    var name = el('span', 'row-name', def.name);
    var count = el('span', 'row-count', '0');
    // 2배 표시: 다음에 생산이 2배가 되는 수를 이름 옆에 적는다. 쓰지 않는 줄에서는 숨겨 둔다
    var mile = el('span', 'row-mile'); mile.hidden = true;
    head.appendChild(name); head.appendChild(mile); head.appendChild(count);
    var desc = el('span', 'row-desc', def.desc);
    var foot = el('span', 'row-foot');
    var info = el('span', 'row-info');
    var cost = el('span', 'row-cost');
    foot.appendChild(info); foot.appendChild(cost);
    btn.appendChild(head); btn.appendChild(desc); btn.appendChild(foot);
    btn.addEventListener('click', onBuy);
    return { btn: btn, count: count, info: info, cost: cost, mile: mile, desc: desc };
  }
  /**
   * 2배 표시를 고친다.
   *   n 지금 수,  q 이번에 살 수,  can 살 수 있는지,  list 문턱 목록(없으면 시설의 것)
   * 이번 구매로 문턱에 닿으면 "지금 2배"로 바꿔 눈에 띄게 한다.
   */
  function setMile(r, n, q, can, list) {
    if (!r || !r.mile) return;
    var next = C.nextMilestone(n, list), tier = C.milestoneTier(n, list);
    // 등급(넘은 문턱 수)에 따라 줄의 띠 색과 별의 수가 달라진다
    r.btn.setAttribute('data-tier', String(tier));
    if (typeof r.tier === 'number' && tier > r.tier) {      // 방금 2배가 됐다: 줄을 한 번 번쩍인다
      r.btn.classList.remove('tier-up'); void r.btn.offsetWidth; r.btn.classList.add('tier-up');
      buzz(25);
    }
    r.tier = tier;
    // 별: 문턱의 수만큼 빈 별이 있고, 넘을 때마다 하나씩 채워진다. 다 채우면 금색으로 빛난다
    var total = (Array.isArray(list) ? list : C.MILESTONES).length;
    var hit = next !== null && !!can && q > 0 && n + q >= next;
    // 별은 글자(★)가 아니라 도형으로 그린다: 글자는 폰마다 크기와 높이가 달라서(아이폰에서는 작고 아래로 처졌다) 줄이 맞지 않았다
    var key = hit ? 'hit' : tier + '/' + total;
    if (r.mileKey !== key) {
      r.mileKey = key;
      while (r.mile.firstChild) r.mile.removeChild(r.mile.firstChild);
      if (hit) { r.mile.appendChild(el('i', 'st on')); r.mile.appendChild(el('span', '', '현재 2배')); }
      else for (var si = 0; si < total; si++) r.mile.appendChild(el('i', si < tier ? 'st on' : 'st'));
      r.mile.setAttribute('aria-label', hit ? '이번에 사면 2배' : '2배 등급 ' + tier + ' / ' + total);
    }
    r.mile.hidden = false;
    r.mile.classList.toggle('full', next === null);
    r.next = next;
    r.mile.classList.toggle('hit', hit);
    r.mile.title = next === null ? '2배 문턱을 모두 넘었어요' : next + '에 닿으면 2배가 돼요';
  }


  /* ---------- 확인 창 ---------- */
  /**
   * 되돌릴 수 없는 행동 전에 띄우는 확인 창. 안전한 쪽(noText) 버튼에 초점을 두어
   * 실수로 Enter 를 눌러도 실행되지 않게 한다. 확인을 누르면 onYes 를 실행한다.
   */
  /* ---------- 의견 보내기 ---------- */
  var FEEDBACK_REPO = 'https://github.com/eifv013/Zone7';   // "GitHub에 올리기"가 여는 곳
  /** 지금 판의 정보를 붙인 의견 글. 쓴 글이 비어 있으면 ''. 글 자체는 Feedback 모듈이 만든다. */
  function feedbackReport(text) {
    if (!window.Feedback) return '';
    return window.Feedback.compose({
      text: text, version: window.ZONE7_VERSION || '', zone: C.zoneLabel(state), stats: C.stats(state, Date.now()),
      screen: { w: window.innerWidth, h: window.innerHeight }, ua: navigator.userAgent, duration: C.formatDuration,
      zoneName: function (i) { var z = C.ZONES[Math.min(i, C.ZONES.length - 1)]; return z.no + '구역 ' + z.name; }
    });
  }
  /**
   * 의견 창의 단추들을 잇는다. 보내는 길은 셋이고, 어느 것도 실패해도 게임에는 영향이 없다.
   *   공유하기       : 폰의 공유 창(메신저 등). 지원하는 브라우저에서만 단추가 보인다.
   *   복사하기       : 클립보드에 복사. 막혀 있으면 글 칸에 전체 글을 넣어 직접 복사하게 한다.
   *   GitHub에 올리기: 글이 채워진 새 글 쓰기 화면을 연다(GitHub 계정이 필요하다).
   */
  function wireFeedback() {
    var box = $('feedback'), area = $('feedback-text');
    if (!box || !area || !window.Feedback) { if ($('feedback-open')) $('feedback-open').hidden = true; return; }
    var say = function (t) { setText($('feedback-msg'), t); };
    var refresh = function () {
      var ok = window.Feedback.valid(area.value);
      ['feedback-share', 'feedback-copy', 'feedback-issue'].forEach(function (id) { $(id).disabled = !ok; });
      // 붙는 정보 미리 보기: 아무 글이나 넣어 만든 뒤, 정보 부분만 떼어 보여 준다
      var sample = feedbackReport('-'), cut = sample.indexOf('--- 자동으로 붙는 정보 ---');
      setText($('feedback-info'), cut >= 0 ? sample.slice(cut).split('\n').slice(1).join('\n') : '');
    };
    var close = function () { box.hidden = true; };
    $('feedback-open').addEventListener('click', function () {
      say(''); refresh(); box.hidden = false;
      try { area.focus(); } catch (e) { /* 초점을 못 옮겨도 쓸 수 있다 */ }
    });
    $('feedback-close').addEventListener('click', close);
    area.addEventListener('input', refresh);
    $('feedback-share').hidden = typeof navigator.share !== 'function';
    $('feedback-share').addEventListener('click', function () {
      var report = feedbackReport(area.value);
      if (!report) return;
      try { navigator.share({ title: '7구역 의견', text: report }).then(function () { say('공유 창을 열었어요. 고마워요!'); }, function () { say('공유를 취소했어요.'); }); }
      catch (e) { say('공유할 수 없어요. "복사하기"를 써 주세요.'); }
    });
    $('feedback-copy').addEventListener('click', function () {
      var report = feedbackReport(area.value);
      if (!report) return;
      var done = function () { say('복사했어요. 테스트를 부탁한 사람에게 붙여 넣어 보내 주세요.'); };
      var manual = function () { area.value = report; area.select(); say('자동 복사가 막혀 있어요. 위 글을 직접 복사해 주세요.'); refresh(); };
      try { navigator.clipboard.writeText(report).then(done, manual); }
      catch (e) { manual(); }
    });
    $('feedback-issue').addEventListener('click', function () {
      var url = window.Feedback.issueUrl(FEEDBACK_REPO, feedbackReport(area.value), area.value);
      if (!url) return;
      // 앱(웹뷰)에서는 창을 새로 띄울 수 없으므로 주소로 이동한다: 껍데기가 게임 밖 주소를 바깥 브라우저로 넘긴다.
      var opened = null;
      try { opened = window.open(url, '_blank'); if (opened) opened.opener = null; } catch (e) { opened = null; }   // 새 창이 게임 창을 건드리지 못하게 한다
      if (!opened) { try { location.href = url; } catch (e) { say('GitHub를 열 수 없어요. "복사하기"를 써 주세요.'); return; } }
      say('GitHub 글쓰기 화면을 열었어요. GitHub 계정으로 로그인해야 올릴 수 있어요.');
    });
  }

  /**
   * 직접 수색 한 번. index 를 주면 수색 지도의 그 칸을, 주지 않으면("잔해 수색" 단추) 다음 칸을 뒤진다.
   * 뒤진 칸이 잠깐 튀고, 은닉처나 동네 완료 때는 소리와 쪽지로 알린다.
   */
  /** 동네를 다 뒤졌을 때: 수색 지도 머리줄의 글을 2초 동안 보너스로 바꿔 보여 준다(알림 띠 대신). */
  var sweepFlashUntil = 0, sweepFlashText = '';
  function flashSweep(bonus) { sweepFlashText = '동네 완료 · 물자 +' + fmt(bonus); sweepFlashUntil = Date.now() + 2000; }
  function search(index) {
    var r = C.scavenge(state, index);
    popNumber('+' + fmt(r.gain + r.bonus));
    if (zs1) { zs1.searched(r.tile, false, zsKind(r.kind), (r.kind === 'cache' ? '은닉처! +' : '+') + fmt(r.gain)); if (r.swept) zs1.done(state.sweeps, false, '+' + fmt(r.bonus)); }
    var tile = rows.tiles[r.tile];
    if (tile) { tile.classList.remove('hit'); void tile.offsetWidth; tile.classList.add('hit'); }
    if (scene) scene.poke();
    buzz(r.swept ? 30 : 8);
    if (r.swept) {
      // 동네를 다 뒤질 때마다 알림 띠를 띄우면 너무 잦다(순찰조가 돌면 30초마다). 수색 지도의 칸 수 옆에 잠깐 표시만 한다
      flashSweep(r.bonus);
      var box = $('search'); box.classList.remove('swept'); void box.offsetWidth; box.classList.add('swept');
      sfx('defended');
    } else sfx(r.kind === 'cache' ? 'cache' : 'click');
    render();
  }
  /** 구역 지도를 채운다: 구역마다 이름, 하는 일, 지금 버는 양(전체에서 차지하는 몫을 막대로). */
  /*
   * 구역 지도: 1구역(왼쪽 아래)에서 7구역(오른쪽 위)까지 길이 이어진 지도. 강을 건너야 6·7구역이다.
   *   구역 표지를 누르면 아래 카드에 그 구역의 설명과 버는 양이 나오고, '이 구역 보기'로 그 구역 화면에 간다.
   *   그림은 SVG 도형으로 그린다(좌표는 320×330 도트 기준). ZMAP_AT 이 구역마다의 자리다.
   */
  var ZMAP_AT = [[56, 292], [176, 268], [258, 206], [150, 170], [62, 122], [182, 66], [270, 30]];
  var zmapPick = 0;
  /*
   * 지도 위의 라라(1.8.2): 지도 그림 위에 얹는 작은 도트 그림. 서 있을 때는 제자리걸음을 하고, 자리를 옮길 때는 길(표지에서 표지로)을 따라 걷는다.
   *   mapLara(상자, 지도 폭, 지도 높이) → { at(x, y) 바로 그 자리에 세운다, walk([[x, y], …]) 차례로 걸어간다 }
   *   좌표는 지도 그림(SVG viewBox)의 좌표다. 화면 크기가 바뀌어도 백분율로 놓으므로 그대로 맞는다.
   */
  function mapLara(box, vw, vh) {
    var i = el('i', 'map-lara'), queue = [], cur = null, timer = 0;
    box.appendChild(i);
    function put(p) { i.style.left = (p[0] / vw * 100).toFixed(2) + '%'; i.style.top = (p[1] / vh * 100).toFixed(2) + '%'; }
    function next() {
      var p = queue.shift();
      if (!p) { i.classList.remove('walking'); return; }
      var d = cur ? Math.sqrt(Math.pow(p[0] - cur[0], 2) + Math.pow(p[1] - cur[1], 2)) : 0, ms = Math.max(120, Math.min(900, d * 9));
      if (cur && p[0] !== cur[0]) i.classList.toggle('left', p[0] < cur[0]);
      i.style.transitionDuration = ms + 'ms'; i.classList.add('walking');
      cur = p; put(p);
      clearTimeout(timer); timer = setTimeout(next, ms);
    }
    return {
      at: function (x, y) { queue = []; clearTimeout(timer); i.style.transitionDuration = '0ms'; cur = [x, y]; put(cur); i.classList.remove('walking'); },
      walk: function (pts) { if (!cur) { this.at(pts[pts.length - 1][0], pts[pts.length - 1][1]); return; } queue = pts.slice(); clearTimeout(timer); next(); },
      where: function () { return cur; }
    };
  }
  function svgEl(name, attrs, text) {
    var n = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, attrs[k]);
    if (text !== undefined) { n.__raw = text; fillText(n, text); }
    return n;
  }
  /** 구역 표지 위의 작은 건물 그림(도트). kind 는 구역 번호(0~6). */
  function zmapIcon(g, zi, x, y) {
    function r(dx, dy, w, h, c) { g.appendChild(svgEl('rect', { x: x + dx, y: y + dy, width: w, height: h, fill: c, 'class': 'zm-art' })); }
    if (zi === 0) { r(-9, -12, 18, 12, '#8a6a4a'); r(-11, -16, 22, 4, '#a8402e'); r(-3, -7, 5, 7, '#17180f'); r(4, -9, 3, 3, '#ffe9a0'); }                                   // 주택가: 집
    if (zi === 1) { r(-12, -8, 24, 8, '#8a5a34'); for (var i = 0; i < 4; i++) r(-12 + i * 6, -14, 6, 6, i % 2 ? '#e6e5db' : '#b8402e'); r(-11, -15, 1, 15, '#17180f'); r(10, -15, 1, 15, '#17180f'); } // 시장: 천막 좌판
    if (zi === 2) { r(-9, -24, 2, 24, '#8a6a44'); r(5, -24, 2, 24, '#8a6a44'); r(-11, -26, 20, 3, '#5a4634'); r(-3, -30, 6, 6, '#70757f'); r(-1, -24, 1, 14, '#9a9a94'); r(-12, -6, 9, 6, '#6d6458'); r(-11, -8, 7, 2, '#5c606c'); }      // 광산(5.4.0): 권양탑과 광차
    if (zi === 3) { r(-14, -4, 28, 2, '#17180f'); r(-11, -14, 22, 9, '#3f6f8f'); r(-9, -12, 5, 4, '#cfe0ea'); r(-2, -12, 5, 4, '#cfe0ea'); r(5, -12, 4, 4, '#cfe0ea'); r(-9, -5, 4, 3, '#17180f'); r(5, -5, 4, 3, '#17180f'); } // 환승역: 열차
    if (zi === 4) { r(-10, -18, 20, 18, '#d9d8cf'); r(-2, -15, 4, 10, '#a8261b'); r(-5, -12, 10, 4, '#a8261b'); r(-3, -4, 6, 4, '#17180f'); }                                 // 병원: 붉은 십자
    if (zi === 5) { r(-13, -6, 26, 6, '#8d8a80'); r(-13, -9, 26, 2, '#a8261b'); r(-13, -11, 26, 2, '#e6e5db'); r(8, -20, 3, 9, '#30343c'); r(5, -22, 9, 3, '#30343c'); }      // 검문소: 차단벽과 초소
    if (zi === 6) { r(-1, -26, 2, 26, '#17180f'); r(-6, -8, 12, 1, '#17180f'); r(-4, -16, 8, 1, '#17180f'); r(-7, -1, 14, 1, '#17180f'); r(-1, -29, 2, 3, '#e0392b'); }       // 송신탑
  }
  function buildZoneMap() {
    var svg = svgEl('svg', { viewBox: '0 0 320 330', 'class': 'zmap-svg', role: 'group', 'aria-label': '구역 지도' });
    function add(name, attrs) { var n = svgEl(name, attrs); svg.appendChild(n); return n; }
    function px(x, y, w, h, cls) { add('rect', { x: x, y: y, width: w, height: h, 'class': cls }); }
    var RIVER = 'M-10 74 L60 86 L120 98 L170 92 L210 84 L270 92 L330 106';
    // 강의 y 좌표(x 에 따라): 나무와 폐허를 강 위에 놓지 않으려고 쓴다
    function riverY(x) { var pts = [[-10, 74], [60, 86], [120, 98], [170, 92], [210, 84], [270, 92], [330, 106]]; for (var k = 1; k < pts.length; k++) if (x <= pts[k][0]) { var a = pts[k - 1], b = pts[k]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); } return 106; }
    /* 땅: 풀밭 바탕에 얼룩(밝은 풀, 마른 흙)을 흩뿌린다. 자리는 늘 같다(씨앗이 고정된 난수). */
    px(0, 0, 320, 330, 'zm-land');
    var seed = 7; function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    for (var gp = 0; gp < 90; gp++) px(Math.floor(rnd() * 316), Math.floor(rnd() * 326), 3 + Math.floor(rnd() * 6), 2, gp % 3 ? 'zm-grass' : 'zm-dirt');
    /* 강: 어두운 둑, 물, 물결. 강 건너(위쪽)는 안개가 낀 듯 조금 어둡다 */
    add('path', { d: RIVER, 'class': 'zm-bank' });
    add('path', { d: RIVER, 'class': 'zm-river' });
    add('path', { d: RIVER, 'class': 'zm-river-glint' });
    add('path', { d: RIVER, 'class': 'zm-river-glint zm-glint2' });
    /* 길: 구역을 차례로 잇는다. 흙길 바탕 위에 가운데 줄을 얹는다. 연 구역까지는 밝은 길(zm-road-open), 그 뒤는 흐린 점선 */
    rows.zmapRoad = []; rows.zmap = [];
    for (var k = 0; k < ZMAP_AT.length - 1; k++) {
      var seg = svgEl('line', { x1: ZMAP_AT[k][0], y1: ZMAP_AT[k][1], x2: ZMAP_AT[k + 1][0], y2: ZMAP_AT[k + 1][1], 'class': 'zm-road' });
      rows.zmapRoad.push(seg); svg.appendChild(seg);
    }
    // 다리: 5구역과 6구역 사이, 길이 강을 건너는 자리에 널판을 깐다
    for (var bp = 0; bp < 7; bp++) px(108 + bp * 5, 100 - bp * 2.3, 4, 9, bp % 2 ? 'zm-plank' : 'zm-plank2');
    /* 숲과 폐허: 길·강·구역 표지를 피해 흩뿌린다. 아래쪽(가까운 곳)일수록 나중에 그려서 겹칠 때 앞에 온다 */
    function clear(x, y) {
      if (Math.abs(y - riverY(x)) < 22) return false;
      for (var n = 0; n < ZMAP_AT.length; n++) if (Math.abs(x - ZMAP_AT[n][0]) < 34 && y > ZMAP_AT[n][1] - 36 && y < ZMAP_AT[n][1] + 34) return false;
      for (var s = 0; s < ZMAP_AT.length - 1; s++) {          // 길과의 거리(선분까지)
        var a = ZMAP_AT[s], b = ZMAP_AT[s + 1], dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)));
        var qx = a[0] + t * dx - x, qy = a[1] + t * dy - y;
        if (qx * qx + qy * qy < 144) return false;
      }
      return true;
    }
    var decor = [];
    for (var dn = 0; dn < 420 && decor.length < 95; dn++) {
      var dx0 = 6 + Math.floor(rnd() * 306), dy0 = 14 + Math.floor(rnd() * 306);
      if (clear(dx0, dy0)) decor.push([dx0, dy0, rnd()]);
    }
    decor.sort(function (a, b) { return a[1] - b[1]; });
    decor.forEach(function (d) {
      var x = d[0], y = d[1], r = d[2];
      if (r < 0.62) {                    // 소나무: 세 단으로 쌓은 잎과 밑동
        var dark = r < 0.3 ? 'zm-tree2' : 'zm-tree';
        px(x - 1, y - 9, 2, 3, dark); px(x - 2, y - 7, 4, 3, dark); px(x - 3, y - 4, 6, 3, dark); px(x - 1, y - 1, 2, 2, 'zm-trunk');
        px(x - 2, y - 7, 1, 1, 'zm-leaf');
      } else if (r < 0.8) {              // 덤불
        px(x - 3, y - 3, 6, 3, 'zm-tree'); px(x - 2, y - 4, 3, 1, 'zm-leaf');
      } else if (r < 0.93) {             // 무너진 집: 벽과 어두운 창, 비스듬히 잘린 지붕
        px(x - 4, y - 6, 8, 6, 'zm-ruin'); px(x - 4, y - 8, 4, 2, 'zm-ruin'); px(x - 2, y - 4, 2, 2, 'zm-win'); px(x + 1, y - 4, 2, 2, 'zm-win');
      } else {                           // 버려진 차
        px(x - 4, y - 3, 8, 3, 'zm-car'); px(x - 2, y - 5, 4, 2, 'zm-car'); px(x - 3, y, 2, 1, 'zm-win'); px(x + 1, y, 2, 1, 'zm-win');
      }
    });
    // 나침반(왼쪽 위 구석)
    px(14, 12, 1, 9, 'zm-ink'); px(10, 16, 9, 1, 'zm-ink'); px(13, 10, 3, 2, 'zm-here-c');
    svg.appendChild(svgEl('text', { x: 14.5, y: 8, 'class': 'zm-compass', 'text-anchor': 'middle' }, 'N'));
    C.ZONES.forEach(function (z, zi) {
      var at = ZMAP_AT[zi], g = svgEl('g', { id: 'zmap-z' + zi, 'class': 'zm-node', tabindex: '0', role: 'button' });
      g.appendChild(svgEl('circle', { cx: at[0], cy: at[1], r: 22, 'class': 'zm-hit' }));           // 누르는 넓은 자리
      g.appendChild(svgEl('ellipse', { cx: at[0], cy: at[1] + 1, rx: 17, ry: 5, 'class': 'zm-plot' }));
      zmapIcon(g, zi, at[0], at[1]);
      g.appendChild(svgEl('rect', { x: at[0] - 21, y: at[1] - 30, width: 12, height: 12, 'class': 'zm-badge' }));
      g.appendChild(svgEl('text', { x: at[0] - 15, y: at[1] - 20.5, 'class': 'zm-no', 'text-anchor': 'middle' }, String(z.no)));
      var name = svgEl('text', { x: at[0], y: at[1] + 16, 'class': 'zm-name', 'text-anchor': 'middle' }, z.no + '구역 ' + z.name);
      var rate = svgEl('text', { x: at[0], y: at[1] + 28, 'class': 'zm-rate', 'text-anchor': 'middle' }, '');
      g.appendChild(name); g.appendChild(rate);
      var pick = function () { zmapPick = zi; renderZoneMap(); };
      g.addEventListener('click', pick);
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      rows.zmap.push({ g: g, rate: rate, name: name });
      svg.appendChild(g);
    });
    // 지금 있는 곳: 우비 소년의 노란 표시
    rows.zmapLara = null; rows.zmapAt = -1;      // 라라는 지도 그림을 붙인 뒤에 얹는다
    $('zmap-map').appendChild(svg);
    $('zmap-go').addEventListener('click', function () { $('zmap').hidden = true; tab = 'z' + zmapPick; pane = 'play'; goTo('tab'); });
  }
  /** 구역 zi 가 버는 양을 글로. 잠긴 구역은 '잠김'. */
  function zmapRate(zi, rates) {
    if (zi > state.zone) return '잠김';
    if (zi === 4) return '+' + fmt(C.labRate(state)) + '/초';
    if (zi === 5) return '+' + fmt(C.guardRate(state)) + '/초';
    if (zi === 6) return '생산 ×' + C.towerMult(state).toFixed(2);
    return zi < rates.length ? '+' + fmt(rates[zi]) + '/초' : '';
  }
  function renderZoneMap() {
    var rates = [C.searchRate(state), C.tradeRate(state), C.lineRate(state), C.railRate(state), C.labRate(state), C.guardRate(state)], total = C.productionPerSec(state);
    if (zmapPick > C.ZONES.length - 1 || zmapPick < 0) zmapPick = state.zone;
    setText($('zmap-total'), '+' + fmt(total));
    rows.zmap.forEach(function (r, zi) {
      r.g.setAttribute('class', 'zm-node' + (zi <= state.zone ? ' open' : ' locked') + (zi === state.zone ? ' here' : '') + (zi === zmapPick ? ' pick' : ''));
      setText(r.rate, zmapRate(zi, rates));
      setText(r.name, C.ZONES[zi].no + '구역 ' + (zoneSeen(zi) ? C.ZONES[zi].name : HID));
    });
    rows.zmapRoad.forEach(function (seg, k) { seg.setAttribute('class', 'zm-road' + (k < state.zone ? ' zm-road-open' : '')); });
    // 라라: 지금 있는 구역에 서 있다. 지도를 닫아 둔 사이에 구역을 넘어갔으면, 열었을 때 길을 따라 걸어간다
    var hz = Math.min(state.zone, ZMAP_AT.length - 1);
    if (!rows.zmapLara) rows.zmapLara = mapLara($('zmap-map'), 320, 330);
    if (rows.zmapAt !== hz) {
      var way = [], from = rows.zmapAt < 0 ? hz : rows.zmapAt, stp = hz > from ? 1 : -1;
      for (var wz = from; wz !== hz; wz += stp) way.push([ZMAP_AT[wz + stp][0] + 16, ZMAP_AT[wz + stp][1] + 2]);
      if (rows.zmapAt < 0 || !way.length) rows.zmapLara.at(ZMAP_AT[hz][0] + 16, ZMAP_AT[hz][1] + 2); else rows.zmapLara.walk(way);
      rows.zmapAt = hz;
    }
    // 아래 카드: 고른 구역의 설명
    var z = C.ZONES[zmapPick], open = zmapPick <= state.zone, soon = z.kind === 'soon';
    setText($('zmap-name'), z.no + '구역 ' + (zoneSeen(zmapPick) ? z.name : HID) + (zmapPick === state.zone ? ' · 현재' : ''));
    setText($('zmap-lead'), soon ? '다음 버전에서 열려요.' : open ? z.lead + '.' : zoneSeen(zmapPick) ? '아직 열지 않았어요. ' + z.lead + '.' : '아직 가 보지 못한 곳이에요.');
    setText($('zmap-rate'), zmapRate(zmapPick, rates));
    fill($('zmap-share'), open && zmapPick < rates.length && total > 0 ? rates[zmapPick] / total : 0);
    setText($('zmap-share-note'), open && zmapPick < rates.length && total > 0 ? '전체 생산의 ' + (rates[zmapPick] > 0 && rates[zmapPick] / total < 0.01 ? '1% 미만' : Math.round(rates[zmapPick] / total * 100) + '%') : '');      // 1.6.3: 0%로 보이던 앞 구역은 "1% 미만"으로
    $('zmap-go').disabled = !open || soon;
    setText($('zmap-go'), open && !soon ? '이 구역 보기' : '아직 갈 수 없어요');
  }


  /**
   * 4구역 노선도를 그린다(320×92 도트). 왼쪽이 환승역이고, 노선 넷이 위에서 아래로 놓인다(먼 노선일수록 길다).
   *   - 노선마다 색이 있다(RAIL_COLORS). 복구한 노선은 그 색의 두 줄 레일과 중간역, 끊긴 노선은 회색 점선이다.
   *   - 열차는 기관차 한 대에 화물칸이 붙는다. 화물칸의 수는 그 노선의 열차 수를 따른다(4대마다 한 칸, 세 칸까지).
   *     종점까지 갔다가 돌아온다(운행 시계의 절반이 가는 길). 돌아오는 열차의 화물칸에는 상자가 실려 있다.
   *   - 방금 도착한 노선은 역 쪽에 불빛이 잠깐 켜진다.
   * 2.4.0: 전에는 노란 네모에 바퀴 둘이라 열차로 보이지 않았다. 기관차(창, 전조등, 지붕)와 화물칸을 따로 그린다.
   * 그리다 실패해도 게임은 계속된다: 같은 정보가 아래 목록에 글로 있다.
   */
  var RAIL_COLORS = { loop: '#4f9a3a', river: '#2f7fd0', outer: '#d8702a', express: '#9a5fd0' };
  /** 기관차(11×8). x,y 는 왼쪽 위, dir 은 가는 쪽(1 오른쪽, -1 왼쪽). 왼쪽을 볼 때는 좌우를 뒤집어 그린다. */
  function railLoco(g, x, y, dir, col, ink) {
    function r(c, a, b, w, h) { g.fillStyle = c; g.fillRect(x + (dir > 0 ? a : 11 - a - w), y + b, w, h); }
    r(col, 0, 1, 10, 5); r(col, 10, 3, 1, 3);                                  // 몸통과 앞코
    r('#1b1c14', 1, 2, 5, 2); r('#bfe3f2', 6, 2, 3, 2);                        // 창 띠와 운전실 창
    r('#fff6c9', 10, 4, 1, 1);                                                 // 전조등
    r('#2a2b22', 0, 6, 11, 1); r('#0c0d08', 1, 7, 2, 1); r('#0c0d08', 7, 7, 2, 1);      // 하부와 바퀴
    r(ink, 2, 0, 6, 1);                                                        // 지붕
  }
  /** 화물칸(8×8 자리에 그린다). full 이면 상자가 실려 있다. */
  function railCar(g, x, y, full) {
    function r(c, a, b, w, h) { g.fillStyle = c; g.fillRect(x + a, y + b, w, h); }
    r('#7b7c70', 0, 3, 8, 3); r('#55564c', 0, 3, 8, 1); r('#2a2b22', 0, 6, 8, 1); r('#0c0d08', 1, 7, 2, 1); r('#0c0d08', 5, 7, 2, 1);
    if (full) { r('#a8763f', 1, 0, 3, 3); r('#8a5a34', 4, 1, 3, 2); r('#f0b400', 1, 1, 3, 1); }
  }
  /** 화물칸의 수: 열차 4대마다 한 칸, 한 칸에서 세 칸까지. */
  function railCars(n) { return Math.max(1, Math.min(3, Math.ceil((n || 0) / 4))); }
  /* 3.4.0 ~ 5.5 의 승강장 그림(184×84, 굴러와 붙는 화물칸)은 5.6.0 에 MS.station 장면으로 바뀌었다. */
  function drawRail(plan) {
    try {
      var cv = $('railmap'), g = cv.getContext('2d'), css = getComputedStyle(document.body);
      var ink = css.getPropertyValue('--ink').trim() || '#17180f', hazard = css.getPropertyValue('--hazard').trim() || '#f0b400', soft = css.getPropertyValue('--ink-soft').trim() || '#666';
      var bg = css.getPropertyValue('--concrete').trim() || '#cfcfc4';
      var W = cv.width, H = cv.height, x0 = 34, ends = [112, 172, 242, 306], now = Date.now(), still = prefs.shake === 'off';
      g.clearRect(0, 0, W, H);
      C.ROUTES.forEach(function (d, i) {
        var y = 13 + i * 22, x1 = ends[i], lv = state.routes[d.id], n = plan.riders[d.id], col = RAIL_COLORS[d.id] || hazard, tx, sx;
        if (!lv) {      // 끊긴 노선: 회색 점선과 불 꺼진 종점
          g.fillStyle = soft; for (tx = x0; tx < x1; tx += 8) g.fillRect(tx, y + 2, 4, 1);
          g.fillRect(x1 - 1, y - 6, 10, 11);
          return;
        }
        g.fillStyle = soft; for (tx = x0 + 3; tx < x1; tx += 6) g.fillRect(tx, y, 2, 5);            // 침목
        g.fillStyle = col; g.fillRect(x0, y + 1, x1 - x0, 1); g.fillRect(x0, y + 3, x1 - x0, 1);     // 두 줄 레일
        for (sx = x0 + 34; sx < x1 - 10; sx += 38) {                                                // 중간역
          g.fillStyle = ink; g.fillRect(sx, y - 1, 5, 7); g.fillStyle = bg; g.fillRect(sx + 1, y, 3, 5); g.fillStyle = col; g.fillRect(sx + 2, y + 1, 1, 3);
        }
        // 종점 역사: 노선 색 지붕, 불 켜진 창
        g.fillStyle = ink; g.fillRect(x1 - 1, y - 6, 10, 11); g.fillStyle = col; g.fillRect(x1 - 2, y - 8, 12, 3);
        g.fillStyle = bg; g.fillRect(x1 + 2, y - 2, 4, 7); g.fillStyle = '#ffe9a0'; g.fillRect(x1 + 3, y - 1, 2, 2);
        // 열차: 운행 시계의 앞 절반은 가는 길, 뒤 절반은 오는 길
        var ghost = !n && state.routeLoad[d.id] > 0;      // 열차가 다른 노선으로 옮겨 갔어도, 싣고 돌아오는 마지막 한 대는 보인다
        if (n || ghost) {
          var trip = C.tripSeconds(state, d.id), p = Math.max(0, Math.min(1, state.routeClock[d.id] / trip));
          var pos = p < 0.5 ? p * 2 : 2 - p * 2, back = p >= 0.5, cars = ghost ? 1 : railCars(n), len = 11 + cars * 9;
          var head = Math.round(x0 + len + pos * (x1 - x0 - len - 14));      // 기관차의 앞쪽 끝이 닿는 자리(가는 길 기준)
          var lx = back ? head - len : head - 11, ty = y - 6, k;
          railLoco(g, lx, ty, back ? -1 : 1, col, ink);
          for (k = 0; k < cars; k++) {
            var cx = back ? lx + 12 + k * 9 : lx - 9 * (k + 1);
            g.fillStyle = '#2a2b22'; g.fillRect(back ? cx - 1 : cx + 8, ty + 5, 1, 1);      // 연결기
            railCar(g, cx, ty, back);
          }
          if (!still) {      // 연기: 꼬리 쪽으로 두 점이 번갈아 뜬다
            var puff = Math.floor(now / 260) % 2, tail = back ? lx + len + 2 : lx - cars * 9 - 4;
            g.fillStyle = soft; g.fillRect(tail + (back ? puff : -puff), ty - 2 - puff, 2, 2); g.fillRect(tail + (back ? 3 : -4), ty - 4 + puff, 3, 2);
          }
        }
        // 도착 불빛(0.7초)
        if (railFlash[d.id] && now - railFlash[d.id] < 700) { g.fillStyle = hazard; g.fillRect(x0 - 2, y - 5, 4, 12); g.fillRect(x0 + 4, y - 7, 3, 3); g.fillRect(x0 + 6, y + 6, 3, 3); }
      });
      // 환승역: 지붕 아래 전광판, 승강장마다 노선 색 문
      g.fillStyle = ink; g.fillRect(4, 3, 26, H - 6);
      g.fillStyle = hazard; g.fillRect(4, 3, 26, 3);
      g.fillStyle = '#11120c'; g.fillRect(7, 9, 20, 7);
      g.fillStyle = hazard; for (var li = 0; li < 4; li++) if (still || Math.floor(now / 500 + li) % 4) g.fillRect(9 + li * 5, 11, 3, 3);
      g.fillStyle = bg; for (var wy = 28; wy < H - 14; wy += 22) { g.fillRect(8, wy, 5, 5); g.fillRect(16, wy, 5, 5); }
      C.ROUTES.forEach(function (d, i) {
        var y = 13 + i * 22;
        g.fillStyle = bg; g.fillRect(24, y - 3, 8, 9);
        g.fillStyle = state.routes[d.id] ? (RAIL_COLORS[d.id] || hazard) : soft; g.fillRect(26, y - 1, 6, 5);
      });
    } catch (e) { /* 그림이 없어도 아래 목록으로 다 보인다 */ }
  }

  /** 확인 창. guardMs 를 주면 창이 뜬 뒤 그 시간 동안은 '예'가 눌리지 않는다(화면을 연달아 누르다 그대로 확인까지 눌러 버리는 일을 막는다). */
  function confirmBox(title, text, noText, yesText, onYes, guardMs) {
    var openedAt = Date.now();
    setText($('confirm-title'), title);
    setText($('confirm-text'), text);
    setText($('confirm-no'), noText); $('confirm-no').hidden = !noText; $('confirm-yes').classList.toggle('calm', !noText);      // 4.7.5 알려 주기만 하는 창은 단추 하나
    setText($('confirm-yes'), yesText);
    function close() { $('confirm').hidden = true; $('confirm-no').onclick = null; $('confirm-yes').onclick = null; }
    $('confirm-no').onclick = close;
    $('confirm-yes').onclick = function () { if (guardMs > 0 && Date.now() - openedAt < guardMs) return; close(); onYes(); };
    $('confirm').hidden = false;
    try { $('confirm-no').focus(); } catch (e) { /* 초점을 못 옮겨도 진행한다 */ }
  }

  /* ====================================================================
   * 여기부터 알파 0.6 의 화면: 구역이 쌓이는 구조에 맞춰 새로 썼다.
   * 위쪽(저장, 계정 저장, 업데이트, 일지 연출, 로그)은 예전 것을 그대로 쓴다.
   * ==================================================================== */
  var HINTS = {
    z0: '주택가 · 시설을 지으면 물자가 들어와요.',
    z1: '재래시장 · 시세가 좋을 때 팔수록 많이 벌어요.',
    z2: '광산 · 화면 어디든 누르면 캐요.',
    z3: '환승역 · 화물칸을 모았다가 한 번에 보내요.',
    z4: '대학 병원 · 과제를 끝내면 다른 구역이 강해져요.',
    z5: '강변 검문소 · 다리를 건너오는 무리를 막아요.',
    z6: '송신탑 · 사람이 모일수록 모든 구역이 더 벌어요.',
    wall: '방어력이 무리 규모보다 커야 밤을 넘겨요.'
  };
  var perkShown = '', journalShown = '', statsShown = '';
  var pendingEnding = null;      // 끝 화면에 띄울 사건(이야기를 끝낸 순간의 날짜·철수 수·시간)
  var ZONE_TABS = C.ZONES.length;   // 구역마다 탭 하나. 화면에는 연 구역과 그다음 구역까지만 보인다

  /* ---------- 목록 만들기(처음 한 번) ---------- */
  function build() {
    rows = { buildings: {}, defenses: {}, upgrades: {}, traits: {}, machines: {}, cells: {}, tiles: [], zmap: [], bars: [], pips: [], routes: {}, railRows: {}, train: null, staff: null, offers: [], stall: null, goals: [], stats: {}, tabs: {} };
    // 구역 탭
    for (var i = 0; i < ZONE_TABS; i++) { addTab('z' + i, String(i + 1)); rows.tabs['z' + i].setAttribute('aria-label', (i + 1) + '구역 ' + C.ZONES[i].name); rows.tabs['z' + i].title = (i + 1) + '구역 ' + C.ZONES[i].name; }
    addTab('wall', '방벽');
    // 1구역: 시설과 강화
    C.BUILDINGS.forEach(function (b) {
      var r = buildRow(b, function () { buy(C.buyBuilding(state, b.id, qtyFor(C.maxBuildings(state, b.id), C.COUNT_MAX - state.buildings[b.id]))); });
      rows.buildings[b.id] = r; $('rows-z0').appendChild(r.btn);
    });
    // 1구역 수색 지도: 칸마다 단추 하나. 누르면 그 칸을 뒤진다.
    for (var ti = 0; ti < C.SWEEP_TILES; ti++) (function (index) {
      var b = el('button', 'tile');
      b.type = 'button'; b.id = 'tile-' + index;
      b.addEventListener('click', function () { search(index); });
      rows.tiles.push(b); $('search-grid').appendChild(b);
    })(ti);
    buildZoneMap();
    // 2구역 시세판: 지난 시세 막대들 + 지금 시세 막대 하나, 그리고 연속 호가 칸
    for (var bi = 0; bi <= C.PRICE_HISTORY; bi++) { var bar = el('i'); rows.bars.push(bar); $('board-bars').appendChild(bar); }
    for (var pi = 0; pi < C.STREAK_MAX; pi++) { var pip = el('i'); rows.pips.push(pip); $('streak-pips').appendChild(pip); }
    // 2구역: 좌판
    rows.stall = buildRow({ id: 'stall', name: '좌판', desc: '상품을 만든다' }, function () { buy(C.buyStall(state, qtyFor(C.maxStalls(state), C.COUNT_MAX - state.stalls)), 'stall'); });
    $('rows-z1').appendChild(rows.stall.btn);
    // 2구역: 시장의 일손(짐꾼, 호객꾼)
    rows.hands = {};
    C.HANDS.forEach(function (d) {
      var r = buildRow(d, function () { buy(C.buyHand(state, d.id, qtyFor(C.maxHands(state, d.id), d.max - state.hands[d.id])), 'hand'); });
      rows.hands[d.id] = r; $('rows-z1').appendChild(r.btn);
    });
    // 3구역(5.4.0 광산): 곡괭이 · 광부 · 광차 · 화약 · 바리케이드 · 경비원. 줄 왼쪽에 그림이 붙는다(zsIcon)
    C.MACHINES.forEach(function (d) {
      var r = buildRow(d, function () { buy(C.buyMachine(state, d.id, qtyFor(C.maxMachines(state, d.id), d.max - (state.machines[d.id] || 0))), 'machine'); });
      rows.machines[d.id] = r; $('rows-z2').appendChild(r.btn);
    });
    // 4구역: 노선 현황(위쪽)과 열차·노선 구매 줄(아래쪽)
    rows.train = buildRow({ id: 'train', name: '기관차', desc: '화물을 더 싣는다. ' + C.FLEET_MILESTONES.slice(0, 3).join('·') + '레벨마다 2배' }, function () { buy(C.buyTrain(state, qtyFor(C.maxTrains(state), C.TRAIN_MAX - state.trains)), 'train'); });
    $('rows-z3').appendChild(rows.train.btn);
    C.ROUTES.forEach(function (d) {
      var row = el('div', 'rail-row'), name = el('div', 'rail-name', d.name), small = el('small'), side = el('div', 'rail-side'), track = el('div', 'track'), bar = el('i');
      name.appendChild(small); track.appendChild(bar); row.appendChild(name); row.appendChild(side); row.appendChild(track);
      rows.railRows[d.id] = { row: row, small: small, side: side, bar: bar }; $('rail-list').appendChild(row);
      var r = buildRow({ id: 'route-' + d.id, name: d.name, desc: d.desc }, function () { buy(C.buyRoute(state, d.id), 'route'); });
      rows.routes[d.id] = r; $('rows-z3').appendChild(r.btn);
    });
    // 5구역 줄(4.0.5: 연구 성과 단추는 없앴다)
    rows.staff = buildRow({ id: 'staff', name: '연구원', desc: '혈청 한 대의 값을 올린다. 10·25·50명마다 2배' }, function () { buy(C.buyStaff(state, qtyFor(C.maxStaff(state), C.COUNT_MAX - state.staff)), 'staff'); });
    $('rows-z4').appendChild(rows.staff.btn);
    // 3.9.2 5구역 줄: 연구원(값) · 시험관(개수) · 시약 등급(거두는 약품 2배)
    rows.rack = buildRow({ id: 'rack', name: '의자', desc: '한 사람을 더 받는다 · 값도 그만큼 오른다' }, function () { buy(C.buyRack(state), 'staff'); });
    rows.reagent = buildRow({ id: 'reagent', name: '시약 등급', desc: '혈청 한 대의 값이 2배가 된다' }, function () { buy(C.buyReagent(state), 'staff'); });
    $('rows-z4').appendChild(rows.rack.btn); $('rows-z4').appendChild(rows.reagent.btn);
    /* 4.0.3 병실 그림: 왼쪽의 냉장 상자를 누르면 혈청이 만들어지고, 사람을 누르면 한 대를 놓는다. 누른 자리(가로)로 가린다 */
    /* 4.0.8 그림 위에 뜨는 숫자: 놓은 자리에서 무엇을 얻었는지 바로 보인다(xd, yd 는 도트 자리) */
    function wardPop(xd, yd, text, cls) {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var wrap = $('ward-wrap'); if (!wrap || wrap.querySelectorAll('.ward-pop').length > 12) return;
      var s = el('span', 'ward-pop' + (cls ? ' ' + cls : ''), text); s.style.left = (xd / 184 * 100) + '%'; s.style.top = (yd / W_H * 100) + '%';
      s.addEventListener('animationend', function () { s.remove(); }); wrap.appendChild(s);
    }
    /* 놓은 뒤의 일을 한곳에서: 그림 효과 · 뜨는 숫자 · 소리 · 차트가 끝났는지 */
    function wardLanded(r, slot) {
      var now = Date.now(), n = C.seatCount(state), xd = r.er ? W_GX + 24 : W_LEFT + (184 - W_LEFT) / n * (slot + 0.5), yd = r.er ? 74 : 38;
      if (r.er) wardErFx = { at: now, kind: r.cure ? 'cure' : 'dose', boost: !!r.boosted, dose: r.dose }; else wardFx[slot] = { at: now, kind: r.cure ? 'cure' : r.stop ? 'stop' : 'dose', boost: !!r.boosted };
      if (r.gain > 0) wardPop(xd, yd, (r.cure ? '되돌렸다 +' : '+') + fmt(r.gain), r.cure ? 'cure' : r.boosted ? 'boost' : '');
      else wardPop(xd, yd, r.dose + ' / ' + C.WARD_DOSES, r.boosted ? 'boost' : '');
      if (r.boost) { wardBoostFx = now; sfx('goal'); }      // 연구원이 강화 혈청을 들고 온다
      if (r.boosted) wardArmed = false;
      if (r.pick) log('급한 환자를 살렸다.', 'good');
      if (r.chart) { log('회진 차트를 끝냈다. 혈청 값이 올랐다.', 'good'); sfx('goal'); }
      sfx(r.cure ? 'signal' : r.stop ? 'buy' : 'click'); buzz(r.cure ? 30 : 10); Store.save(); render();
    }
    function serumNope() { var sb = $('serum-btn'); sb.classList.remove('nope'); void sb.offsetWidth; sb.classList.add('nope'); setTimeout(function () { sb.classList.remove('nope'); }, 350); }      // 혈청이 없다: 단추가 붉게 흔들린다
    /* 4.0.3 병실 그림: 사람을 누르면 한 대를 놓는다. 누른 자리(가로)로 가린다.
       4.0.8: 아래 복도(세로 88도트부터)는 이동 침대의 급한 환자. 강화 혈청을 들고 있으면(wardArmed) 누른 사람에게 그것을 놓는다 */
    $('labscene').addEventListener('click', function (e) {
      var cv = $('labscene'), rc = cv.getBoundingClientRect(), n = C.seatCount(state), w = C.wardOf(state);
      var x = (e.clientX - rc.left) / rc.width * 184, y = (e.clientY - rc.top) / rc.height * W_H, key = !(e.clientX > 0) && !(e.clientY > 0);
      if (!key && x < W_LEFT) { if (w.boost && y < 34) $('boost-btn').click(); else $('serum-btn').click(); return; }      // 그림 속 냉장 상자: 위 선반은 강화 혈청, 나머지는 혈청 만들기
      var onEr = !key && w.er && y >= 86, slot = key ? wardPick() : Math.max(0, Math.min(n - 1, Math.floor((x - W_LEFT) / ((184 - W_LEFT) / n))));
      var r = wardArmed && w.boost ? C.boostSeat(state, onEr ? 'er' : slot) : onEr ? C.injectEr(state) : C.injectSeat(state, slot);
      if (!r.ok) { if (r.reason === 'nostock') serumNope(); return; }
      wardLanded(r, slot);
    });
    $('boost-btn').addEventListener('click', function () { if (!C.wardOf(state).boost) return; wardArmed = !wardArmed; sfx('click'); render(); });
    $('er-pick-a').addEventListener('click', function () { pickEr(0); }); $('er-pick-b').addEventListener('click', function () { pickEr(1); });
    function pickEr(k) { var w = C.wardOf(state), id = w.pick && w.pick[k]; if (!id) return; var r = C.pickBoon(state, id); if (!r.ok) return; log(r.name + (C.hasBatchim(r.name) ? '을' : '를') + ' 골랐다.', 'good'); sfx('perk'); Store.save(); render(); }
    $('chart-easy').addEventListener('click', function () { if (C.nextChart(state, false).ok) { sfx('buy'); Store.save(); render(); } });
    $('chart-hard').addEventListener('click', function () { if (C.nextChart(state, true).ok) { sfx('buy'); Store.save(); render(); } });
    /* 4.0.4: 혈청은 그림 속 작은 상자가 아니라 그림 아래의 큰 단추로 만든다. 그림은 통째로 사람들 차지가 되어 한 사람의 누르는 자리가 넓어졌다 */
    $('serum-btn').addEventListener('click', function () {
      var tr = C.tapSerum(state);
      if (!tr.ok) return;
      sfx(tr.made ? 'buy' : 'click'); buzz(tr.made ? 15 : 6); if (tr.made) Store.save(); render();
    });
    // 6구역: 초소
    rows.post = buildRow({ id: 'post', name: '초소', desc: '다리에서 잡을 때 받는 통행 물자가 는다. 10·25·50곳마다 2배' }, function () { buy(C.buyPost(state, qtyFor(C.maxPosts(state), C.COUNT_MAX - state.posts)), 'defense'); });
    $('rows-z5').appendChild(rows.post.btn);
    // 4.1.0 6구역 줄: 초소(값) · 화력(한 발의 세기) · 사기(연속의 상한)
    rows.fire = buildRow({ id: 'fire', name: '화력', desc: '한 발이 더 세진다' }, function () { buy(C.buyFire(state), 'defense'); });
    rows.morale = buildRow({ id: 'morale', name: '사기', desc: '연속 배수가 더 높이 오른다' }, function () { buy(C.buyMorale(state), 'defense'); });
    $('rows-z5').appendChild(rows.fire.btn); $('rows-z5').appendChild(rows.morale.btn);
    /* 다리 그림: 누른 자리(가로)에서 가장 가까운 것을 쏜다. 깎은 만큼, 잡으면 얻은 만큼이 그 자리에 뜬다 */
    function bridgePop(xd, yd, text, cls) {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var wrap = $('bridge-wrap'); if (!wrap || wrap.querySelectorAll('.ward-pop').length > 14) return;
      var s = el('span', 'ward-pop' + (cls ? ' ' + cls : ''), text); s.style.left = (xd / 184 * 100) + '%'; s.style.top = (yd / 108 * 100) + '%';
      s.addEventListener('animationend', function () { s.remove(); }); wrap.appendChild(s);
    }
    bridgePopFn = bridgePop;
    $('nade-btn').addEventListener('click', function () {
      var r = C.throwNade(state); if (!r.ok) return;
      var now = Date.now(); bridgeFlash = { at: now, kind: 'nade' };
      r.hits.forEach(function (h, i) { var hx = BR_X0 + Math.min(1, h.x) * BR_W; if (i % 2 === 0 || r.hits.length < 6) bridgeFx.push({ at: now + i * 15, x: hx, kind: 'boom' }); if (h.kill) bridgeFx.push({ at: now, x: hx, kind: 'kill', big: h.big, hand: true, quiet: true }); });
      if (bridgeFx.length > 60) bridgeFx = bridgeFx.slice(-60);
      if (r.gain > 0) bridgePop(110, 30, r.kills + '마리 +' + fmt(r.gain), 'held');
      sfx('rush'); buzz([30, 20, 60]); Store.save(); render();
    });
    $('bridgescene').addEventListener('click', function (e) {
      var cv = $('bridgescene'), rc = cv.getBoundingClientRect(), key = !(e.clientX > 0) && !(e.clientY > 0);
      var xd = (e.clientX - rc.left) / rc.width * 184, zx = Math.max(0, Math.min(1, (xd - BR_X0) / BR_W));
      var r = key ? C.shootBridge(state) : C.shootBridge(state, zx);
      if (!r.ok) { if (r.reason === 'jam') { var hr = $('heat-row'); hr.classList.remove('nope'); void hr.offsetWidth; hr.classList.add('nope'); } return; }
      if (r.jam) { bridgePop(40, 34, '과열', 'wave'); sfx('rush'); buzz(40); }
      var hx = BR_X0 + Math.min(1, r.x) * BR_W, now = Date.now();
      bridgeFx.push({ at: now, x: hx, kind: r.kill ? 'kill' : 'hit', big: r.big, hand: true }); if (bridgeFx.length > 60) bridgeFx.shift();
      (r.booms || []).forEach(function (bx6) { bridgeFx.push({ at: now, x: BR_X0 + Math.min(1, bx6) * BR_W, kind: 'boom' }); }); (r.also || []).forEach(function (a6) { bridgeFx.push({ at: now + 60, x: BR_X0 + Math.min(1, a6.x) * BR_W, kind: 'kill', big: a6.big, hand: true, quiet: true }); }); if (r.booms) { bridgeFlash = { at: now, kind: 'nade' }; sfx('rush'); buzz([20, 20, 40]); }
      if (r.kill) bridgePop(hx, r.big ? 30 : 38, '+' + fmt(r.gain), r.big ? 'big' : ''); else bridgePop(hx + 4, r.big ? 34 : 42, '-' + r.dmg, 'hit');
      sfx(r.kill ? (r.big ? 'signal' : 'buy') : 'click'); buzz(r.kill ? (r.big ? 30 : 12) : 5); if (r.kill) Store.save(); render();
    });
    // 7구역: 안테나와 혈청
    rows.antenna = buildRow({ id: 'antenna', name: '안테나', desc: '방송을 멀리 보내 생존자를 부른다. 10·25·50기마다 2배' }, function () { buy(C.buyAntenna(state, qtyFor(C.maxAntennas(state), C.COUNT_MAX - state.antennas)), 'route'); });
    $('rows-z6').appendChild(rows.antenna.btn);
    // 4.3.2 7구역 줄: 안테나 · 수레 · 방벽 · 무기고
    /* 4.3.5 정착지 건물도 운영 줄에 둔다(구매 줄과 같은 꼴). 그림의 자리를 눌러도, 이 줄을 눌러도 같다: 문 앞의 생존자가 한 무리 간다. 줄에서 단계가 보인다.
       열린 건물(앞 건물이 선 줄)만 보인다. 순서는 살림 · 혈청 · 방어 줄, 위에서 아래로 */
    /* 4.3.7 건물 줄을 세 단으로 묶었다: 정착지 1(1 · 2 · 3) · 정착지 2(4 · 5 · 6) · 정착지 3(7 · 8 · 9). 그림의 세 단과 같다.
       줄을 누르면 그 단의 세 칸이 밑에 펼쳐진다(하나만 펼친다). 세 건물이 다 10단계면 '건설 완료' */
    rows.tier7 = [0, 1, 2].map(function (r) {
      var row = buildRow({ id: 'tier7-' + r, name: '정착지 ' + (r + 1), desc: '' }, function () { campGridOpen = campGridOpen === r ? -1 : r; sfx('tab'); render(); });
      var grid = el('div', 'camp-grid'); grid.hidden = true; var tiles = {};
      C.SETTLE.filter(function (d) { return d.row === r; }).sort(function (a, b) { return a.col - b.col; }).forEach(function (d) { var b = el('button', ''), nm = el('b', '', ''), lv = el('span', 'lv', ''), nd = el('small', '', ''); b.type = 'button'; b.id = 'st-' + d.id; b.appendChild(el('i', '', String(r * 3 + d.col + 1))); b.appendChild(nm); b.appendChild(lv); b.appendChild(nd); b.addEventListener('click', function () { if (campPlaceFn) campPlaceFn(d.id); }); grid.appendChild(b); tiles[d.id] = { btn: b, name: nm, lv: lv, need: nd }; });
      return { row: row, grid: grid, tiles: tiles };
    });
    rows.camp = {}; C.CAMP_ROWS.forEach(function (d) { rows.camp[d.id] = buildRow({ id: d.id, name: d.name, desc: d.desc }, function () { buy(C.buyCampRow(state, d.id), 'route'); }); $('rows-z6').appendChild(rows.camp[d.id].btn); });
    rows.tier7.forEach(function (t) { $('rows-z6').appendChild(t.row.btn); $('rows-z6').appendChild(t.grid); });
    $('rescue-send').addEventListener('click', function () { var r = C.sendRescue(state); if (!r.ok) return; sfx('buy'); toast('구조대가 ' + fmt(r.gain) + '명을 데려왔어요'); log('구조대를 보냈다. 생존자 ' + fmt(r.gain) + '명이 왔다.', 'good'); Store.save(); render(); });
    $('serum').addEventListener('click', function () {
      /* 4.7.5 최후의 밤: 문턱을 다 채운 마지막 단계에서는 단추가 습격을 부른다. 바로 운영 화면(정착지 지도)으로 옮겨 막게 한다 */
      if (C.canFinal(state)) {
        var fev = []; if (!C.startFinal(state, Math.random, fev).ok) return;
        tab = 'z6'; pane = 'play'; log('최후의 밤을 맞았다. 무리가 세 쪽에서 몰려온다.', 'bad'); handleEvents(fev); Store.save(); render(); return;
      }
      var r = C.buySerum(state);
      if (!r.ok) return;
      /* 4.7.8 성취감: 1 · 2단계를 끝내면 보상과 함께 크게 알린다(마지막 단계는 엔딩이 이어진다) */
      if (r.reward) notice('혈청 ' + r.stage + '단계 완성! · ' + IC.ticket + '+' + r.reward.tickets + ' · ' + IC.treat + '+' + r.reward.treats + '\n혈청 완성까지 ' + (C.SERUM_COSTS.length - r.stage) + '단계 남았어요.');
      log('혈청 ' + state.serumStage + '단계를 끝냈다.', 'good'); sfx('perk'); buzz(30); Store.save(); render();
    });
    $('ending-ok').addEventListener('click', function () { $('ending').hidden = true; pendingEnding = null; sfx('story'); });
    /* 5.6.2 4구역은 운영 줄이 셋뿐이었다(기관차 · 화물 등급 · 지게차). 승강장에 보이는 개조(긴 승강장 · 철조망 · 경적 · 연결기 · 역무원)는
     * 운영 줄 아래에 같이 둔다: 그림에서 보이는 것을 그 자리에서 산다 */
    var PLAY_UPS = { longplat: 1, fence: 1, horn: 1, coupler: 1, autosig: 1 };
    C.UPGRADES.forEach(function (u) {
      var r = buildRow(u, function () { buy(C.buyUpgrade(state, u.id), 'upgrade'); });
      r.btn.classList.add('row-zone');
      rows.upgrades[u.id] = r; $(u.zone < 0 ? 'ups-wall' : PLAY_UPS[u.id] ? 'rows-z3' : 'ups-z' + u.zone).appendChild(r.btn);      // zone -1 은 방벽 개조
    });
    C.DEFENSES.forEach(function (d) {
      var r = buildRow(d, function () { buy(C.buyDefense(state, d.id, qtyFor(C.maxDefenses(state, d.id), 1e6)), 'defense'); });
      rows.defenses[d.id] = r; $('rows-wall').appendChild(r.btn);
      // 수리공의 자동 구입 목표: 누를 때마다 끔 → 10 → 25 → … 로 넘어간다
      var ab = el('button', 'auto-def'); ab.type = 'button'; ab.id = 'auto-def-' + d.id;
      ab.addEventListener('click', function () { var res = C.cycleAutoDef(state, d.id); if (res.ok) { sfx('click'); Store.save(); render(); } });
      rows.autoDef = rows.autoDef || {}; rows.autoDef[d.id] = ab; $('auto-defs').appendChild(ab);
    });
    /* 4.4.0 특성은 세 묶음으로 나눈다(모든 구역 · 구역마다 · 철수와 다음 회차). 최대까지 찍은 것은 줄을 접고 묶음 아래 칩으로 남긴다 */
    rows.traitGrp = TRAIT_GROUPS.map(function (gp) {
      var head = el('div', 'trait-grp'), nm = el('span', '', gp.name), num = el('span', 'num', ''), box = el('div'), chips = el('div', 'trait-maxed');
      head.appendChild(nm); head.appendChild(num); $('traits').appendChild(head); $('traits').appendChild(box); $('traits').appendChild(chips);
      return { def: gp, num: num, box: box, chips: chips };
    });
    C.TRAITS.forEach(function (t) {
      var r = buildRow(t, function () { var res = C.buyTrait(state, t.id); if (res.ok) { sfx('trait'); Store.save(); render(); } });
      r.bar = el('span', 'trait-bar'); r.barI = el('i'); r.bar.appendChild(r.barI); r.btn.appendChild(r.bar);
      var gi = 0; TRAIT_GROUPS.forEach(function (gp, k) { if (gp.ids.indexOf(t.id) >= 0) gi = k; });
      r.grp = gi; rows.traits[t.id] = r; rows.traitGrp[gi].box.appendChild(r.btn);
    });
    // 5.5.0 구역 미션 여섯 칸(동그라미 · 글 · 수 · 바닥 막대)과 진행 막대의 특전 자리(2 · 4 · 6개째)
    for (var g = 0; g < C.GOAL_N; g++) {
      var li = el('li'), box = el('span', 'gm-box'), text = el('span', 'gm-t'), num = el('span', 'num'), track = el('div', 'track'), bar = el('i');
      track.appendChild(bar); li.appendChild(box); li.appendChild(text); li.appendChild(num); li.appendChild(track);
      rows.goals.push({ li: li, text: text, num: num, bar: bar, was: null });
      $('goals').appendChild(li);
    }
    rows.gcMarks = [];
    for (var gk = 2; gk <= C.GOAL_N; gk += 2) { var mk = el('b', 'gc-mark'); mk.appendChild(el('span', '', '특전')); mk.style.left = (gk / C.GOAL_N * 100) + '%'; $('gc-bar').appendChild(mk); rows.gcMarks.push({ el: mk, at: gk }); }
    C.ZONES.forEach(function (z) { var li = el('li', '', String(z.no)); li.title = z.no + '구역 ' + z.name; $('route').appendChild(li); });
    setText($('signal-gain'), '물자, 간식, 생산 ' + C.BUFF_MULT + '배 가운데 하나');
    buildNotes(); buildHelp(); buildStats();
    alignStatic();
  }
  /**
   * 화면 틀(template.html)에 처음부터 적혀 있는 글도 문장 단위로 묶는다(1.3.0).
   * 줄 정렬은 setText 로 넣는 글에만 걸려 있어서, 틀에 박아 둔 설명 글(특전 안내 등)은 문장 중간에서 줄이 바뀌었다.
   * 글만 든 요소(자식 요소가 없는 것) 가운데 문장이 둘 이상인 것만 건드린다.
   */
  function alignStatic() {
    try {
      Array.prototype.forEach.call(document.querySelectorAll('p, .hint, .label, .sync-q, .note, li, small'), function (n) {
        if (n.children.length || n.__raw !== undefined) return;
        var t = n.textContent;
        if (!t || (lines(t).indexOf(SEP) < 0 && t.indexOf(' · ') < 0)) return;
        n.__raw = t; fillText(n, t);
      });
    } catch (e) { /* 정렬은 꾸밈이다: 실패해도 글은 그대로 보인다 */ }
  }
  function addTab(id, label) {
    var b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('data-tab', id);
    b.addEventListener('click', function () { if (tab !== id) pane = 'play'; tab = id; render(); });   // 다른 구역으로 가면 운영 화면부터
    rows.tabs[id] = b; $('zone-tabs').appendChild(b);
  }
  /** 수량 모드(×1, ×10, 최대)에서 실제로 살 개수. max 는 지금 살 수 있는 최대 수, room 은 상한까지 남은 자리. */
  /** 초를 글로: 정수면 '3초', 아니면 소수 한 자리 '2.6초'. */
  function secs(v) { return (Math.round(v * 10) / 10).toFixed(1).replace('.0', '') + '초'; }
  function qtyFor(max, room) { return Math.max(1, Math.min(Math.max(1, room), qtyMode === 'max' ? Math.max(1, max) : qtyMode)); }
  /** 구매 결과를 받아 소리를 내고 화면을 고친다. sound 는 무엇을 샀는지에 따라 다른 소리(없으면 시설을 살 때의 buy). */
  /*
   * 도전 칸(1.7.0): 목표 구역에 닿아 본 도전이 하나라도 있으면 보인다.
   *   줄을 누르면 켜고(확인 창), 진행 중인 줄을 누르면 포기한다(확인 창). 켤 수 없는 까닭은 줄 아래에 적는다.
   */
  var CHAL_WHY = { locked: '', used: '이번 회차에는 더 켤 수 없어요', late: '2구역 문을 열기 전에만 켤 수 있어요', broken: '이미 조건을 어겼어요. 다음 회차에 켜요' };
  function renderChallenges() {
    var panel = $('hub-panel'); if (!panel) return;
    var any = C.CHALLENGES.some(function (d) { return C.challengeOpen(state, d.id); }) || !!state.challenge;
    renderStageBar(); applyLaraArt();
    panel.hidden = !!home; $('mnav-hub').disabled = !!home;      // 4.5.4 모험은 아래 탭. 원정 중에는 열 수 없다      // 스테이지 중에는 모험 창을 열 수 없다
    if (hubShown() && hubTab === 'exped') renderStages();
    if (home) return;
          // 1.7.3: 모험 탭은 처음부터 보인다. 아직 못 고르는 도전은 잠긴 채로 보여서 앞으로 무엇이 있는지 알 수 있다
    var actNow = C.activeChallenge(state), mn = C.medalCount(state);
    setText($('hub-count'), '훈장 ' + mn + ' / ' + C.CHALLENGES.length);
    setText($('hub-hint'), actNow ? '도전 중 · ' + actNow.name + ' · ' + actNow.rule : any ? '도전을 고르면 조건을 걸고 목표 구역까지 가요.' : '첫 도전은 3구역에 닿으면 열려요.');
    if (!rows.chal) {
      rows.chal = {};
      C.CHALLENGES.forEach(function (d) {
        var b = el('button', 'chal'), side = el('span', 'chal-side'), name = el('b', '', d.name), sub = el('span', 'chal-sub');
        b.type = 'button'; b.appendChild(side); b.appendChild(name); b.appendChild(sub);
        b.addEventListener('click', function () { clickChallenge(d); });
        rows.chal[d.id] = { btn: b, side: side, sub: sub, name: name };
        $('chal-list').appendChild(b);
      });
    }
    var act = C.activeChallenge(state), n = C.medalCount(state);
    setText($('chal-count'), '훈장 ' + n + ' / ' + C.CHALLENGES.length + ' · 생산 +' + Math.round(n * C.MEDAL_BONUS * 100) + '%');
    setText($('chal-hint'), act ? '진행 중 · ' + act.name + ' · ' + act.rule + (act.id === 'oneshot' ? ' · 남은 시간 ' + clock(Math.max(0, C.ONESHOT_SECONDS - state.runSeconds)) : act.id === 'horde' ? ' · 방어 실패 ' + state.breaches + ' / ' + C.HORDE_BREACHES : act.id === 'sprint' ? ' · 남은 시간 ' + clock(Math.max(0, C.SPRINT_SECONDS - state.runSeconds)) : '')
      : '조건을 하나 걸고 목표 구역까지 가요. 처음 성공하면 훈장과 영구 보상을 받아요.' + (state.challengeStreak > 0 ? '\n연속 성공 ' + state.challengeStreak + '번 · 간식 +' + C.streakTreats(state) + ' (최대 +' + C.STREAK_TREATS_MAX + ')' : ''));
    C.CHALLENGES.forEach(function (d) {
      var r = rows.chal[d.id], open = C.challengeOpen(state, d.id), on = !!act && act.id === d.id, why = on ? '' : C.challengeBlock(state, d.id), won = state.medals[d.id] > 0;
      var mine = state.challenge && state.challenge.id === d.id ? (state.challenge.done ? '이번 회차 성공' : state.challenge.failed ? '이번 회차 실패' : '') : '';
      r.btn.classList.toggle('on', on); r.btn.classList.toggle('won', won);
      r.btn.disabled = !on && !!why;
      setText(r.side, on ? '진행 중' : won ? '훈장 ×' + state.medals[d.id] : open ? '' : '잠김');
      setText(r.name, open ? d.name : HID);
      setText(r.sub, !open ? C.challengeGoalText(d).replace(' 도착', '에 닿으면 열려요').replace('이야기의 끝', '이야기를 끝내면 열려요')
        : d.rule + ' · 목표 ' + C.challengeGoalText(d) + '\n' + (won ? '받은 보상 · ' : '보상 · ') + d.perk.text + (on ? ' · 누르면 포기' : mine ? ' · ' + mine : why && CHAL_WHY[why] ? '\n' + CHAL_WHY[why] : ''));
    });
  }
  /** 모험 창을 연다. 아래 탭과 상황 화면의 단추가 같이 쓴다. 스테이지 중에는 열지 않는다. */
  /** 4.5.5 모험은 다시 창(팝업)이다. 아래 탭의 모험 단추가 연다. */
  function hubShown() { return !$('hub').hidden; }
  function openHub() { if (home) { toast('원정 중에는 열 수 없어요'); return; } $('hub').hidden = false; renderChallenges(); renderStages(); }
  var hubTab = 'chal', MARK_NAME = { clear: '클리어', speed: '스피드', hard: '하드', hardSpeed: '하드 스피드', safe: '무결', hardSafe: '하드 무결' };
  function setHubTab(t) {
    hubTab = t;
    Array.prototype.forEach.call(document.querySelectorAll('[data-hub]'), function (b) { b.setAttribute('aria-pressed', String(b.dataset.hub === t)); });
    $('chal-panel').hidden = t !== 'chal'; $('stage-panel').hidden = t !== 'exped';      // 4.4.8 상점은 일행 탭으로 옮겼다
  }
  /*
   * 원정 목록: 스테이지마다 한 칸. 규칙·목표·제한 시간과 얻은 표시(클리어·스피드·하드)를 적고, "출발"과 "하드" 단추를 둔다.
   */
  function renderStages() {
    var open = C.stagesOpen(state), tabBtn = document.querySelector('[data-hub="exped"]');
    tabBtn.disabled = false; setText(tabBtn, '원정');
    var all = C.stageMarkCount(state);
    setText($('stage-count'), open ? '별 ' + all.have + ' / ' + all.all + ' · 지역 휘장 ' + C.badgeCount(state) + ' / ' + C.REGIONS.length : '');
    setText($('stage-hint'), open ? '맨손으로 시작해요. 목표는 다녀올 때마다 바뀌어요.' : (C.STAGE_OPEN_ZONE + 1) + '구역에 닿으면 열려요.');
    if (!rows.stages) buildStageMap();
    // 고른 스테이지가 없으면: 아직 클리어하지 않은 것 가운데 맨 앞
    if (!stagePick || !rows.stages[stagePick]) { stagePick = C.STAGES[0].id; C.STAGES.some(function (d) { if (!C.stageMarks(state, d.id).clear) { stagePick = d.id; return true; } return false; }); }
    C.STAGES.forEach(function (d, i) {
      var r = rows.stages[d.id], m = C.stageMarks(state, d.id), why = C.stageBlock(state, d.id, false);
      setText(r.name, why ? HID : d.name);
      r.g.setAttribute('class', 'zm-node st-node' + (why ? ' locked' : '') + (m.clear ? ' won' : '') + (d.id === stagePick ? ' pick' : '') + (!why && !m.clear ? ' next' : ''));
      C.STAGE_STARS[stageHard ? 'hard' : 'normal'].forEach(function (k, n) { r.dots[n].setAttribute('class', 'st-dot' + (stageHard ? ' hd' : '') + (m[k] ? ' on' : '')); });      // 일반을 고르면 노란 별, 하드를 고르면 붉은 별
      if (i > 0) rows.stages[d.id].road.setAttribute('class', 'zm-road' + (C.stageMarks(state, C.STAGES[i - 1].id).clear ? ' zm-road-open' : ''));
    });
    var d = C.STAGES.filter(function (x) { return x.id === stagePick; })[0], m = C.stageMarks(state, d.id), why = C.stageBlock(state, d.id, false), idx = C.STAGES.indexOf(d);
    // 라라: 고른 표지에 서 있다. 다른 표지를 고르면 사이의 표지들을 차례로 거쳐 걸어간다
    if (rows.stageAt !== idx) {
      var sw = [], sf = rows.stageAt >= 0 ? rows.stageAt : idx, sd = idx > sf ? 1 : -1;
      for (var si = sf; si !== idx; si += sd) sw.push([STAGE_AT[si + sd][0] + 17, STAGE_AT[si + sd][1] + 4]);
      if (rows.stageAt < 0 || !sw.length) rows.stageLara.at(STAGE_AT[idx][0] + 17, STAGE_AT[idx][1] + 4); else rows.stageLara.walk(sw);
      rows.stageAt = idx;
    }
    setText($('stage-d-no'), d.boss ? '지역 보스' : '스테이지 ' + C.REGIONS[0].no + '-' + (idx + 1));
    setText($('stage-d-name'), why ? HID : d.name);
    $('stage-normal').hidden = !!why; $('stage-hard').hidden = !!why;      // 아직 못 여는 원정은 규칙도 목표도 보이지 않는다
    // 3.0.3: 일반 · 하드 칸. 고른 쪽의 규칙과 별 셋, 기록만 보인다. 하드를 아직 못 여는 원정에서는 일반으로 되돌린다
    var whyHard = C.stageBlock(state, d.id, true);
    if (stageHard && whyHard && !why) stageHard = false;
    var hardOn = stageHard, keys = C.STAGE_STARS[hardOn ? 'hard' : 'normal'], block = hardOn ? whyHard : why, gi = C.stageGoalIndex(state, d.id);
    $('stage-normal').setAttribute('aria-pressed', String(!hardOn)); $('stage-hard').setAttribute('aria-pressed', String(hardOn));
    $('stage-hard').disabled = !!whyHard && !hardOn;
    $('stage-go').parentElement.classList.toggle('hard', hardOn);
    var bonus = C.stageRetryBonus(state, d.id, false), starOf = function (ks) { return ks.map(function (k) { return m[k] ? '★' : '☆'; }).join(''); };
    setText($('stage-go'), hardOn ? '하드 출발' : bonus > 0 ? '출발 · 시작 물자 +' + fmt(bonus) : '출발');
    // 위: 이 원정이 무엇인지(일반 규칙이 없으면 그 줄은 적지 않는다). 아래 두 줄: 일반과 하드. 누르면 그쪽으로 고른다
    var baseRules = C.stageRuleTexts(d, false).join(', ');
    setText($('stage-d-sub'), why ? (why === 'prev' ? '앞 스테이지를 클리어하면 열려요' : (C.STAGE_OPEN_ZONE + 1) + '구역에 닿으면 열려요') : (baseRules ? baseRules + '\n' : '') + C.stageGoalText(d, hardOn, gi) + ' · 제한 ' + clock(d.limit)
      + (d.boss ? '\n보상 · 지역 휘장 · 전리품 +10%' : '') + (why === 'prev' ? '\n앞 스테이지를 클리어하면 열려요' : why === 'locked' ? '\n' + (C.STAGE_OPEN_ZONE + 1) + '구역에 닿으면 열려요' : ''));
    // 4.7.2 보상: 새로 딴 별 하나마다 간식과 뽑기권 1장(하드는 간식이 두 배). 다 땄으면 그렇다고 적는다
    var leftStars = keys.filter(function (k) { return !m[k]; }).length, perTreat = C.STAGE_TREATS[keys[0]];
    /* 4.7.5 보상 칸은 단추다: 누르면 별 여섯 개(일반 · 하드)의 조건과 별마다의 보상을 한 장에 보여 준다. 칸에는 아이콘으로 짧게 */
    setText($('stage-d-reward'), why ? '보상 · ???' : leftStars ? '보상 ›\n별마다 ' + IC.treat + perTreat + ' · ' + IC.ticket + '1' : '보상 › 다 받았어요');
    setText($('stage-n-info'), m.best ? '최고 ' + clock(m.best) : m.pct > 0 ? '가장 멀리 ' + Math.floor(m.pct * 100) + '%' : '');
    setText($('stage-h-info'), whyHard && !why ? HID + ' · 일반을 클리어하면 열려요' : C.STAGE_RULES[d.hard] + ' · 닫으면 처음부터');
    setText($('stage-n-stars'), starOf(C.STAGE_STARS.normal)); setText($('stage-h-stars'), starOf(C.STAGE_STARS.hard));
    // 별마다 조건을 붙여 적는다(고른 줄에서만 펼쳐진다)
    var safeText = function (n) { return n > 0 ? '방어 실패 ' + n + '번까지' : '방어 실패 없이'; };
    var STAR_HOW = { clear: '클리어', speed: clock(C.stageSpeed(d, false, gi)) + ' 안에', safe: safeText(C.stageSafe(d, false)), hard: '클리어', hardSpeed: clock(C.stageSpeed(d, true, gi)) + ' 안에', hardSafe: safeText(C.stageSafe(d, true)) };
    [['stage-n-how', C.STAGE_STARS.normal], ['stage-h-how', C.STAGE_STARS.hard]].forEach(function (pair) {
      var box = $(pair[0]), key = pair[1].map(function (k) { return k + (m[k] ? 1 : 0) + STAR_HOW[k]; }).join('|');
      if (box.getAttribute('data-key') === key) return;      // 바뀔 때만 다시 그린다
      box.setAttribute('data-key', key); box.textContent = '';
      pair[1].forEach(function (k) { var sp = el('span', m[k] ? 'got' : ''); sp.appendChild(el('b', '', m[k] ? '★' : '☆')); sp.appendChild(document.createTextNode(STAR_HOW[k])); box.appendChild(sp); });
    });
    $('stage-go').disabled = !!block;
    $('stage-d-reward').onclick = function () {
      if (why) { notice('아직 열리지 않은 원정이에요.'); return; }
      var line = function (k, hard) { return (m[k] ? '★ ' : '☆ ') + STAR_HOW[k] + ' · ' + IC.treat + C.STAGE_TREATS[k] + ' · ' + IC.ticket + '1' + (m[k] ? ' · 받음' : ''); };
      var txt = '별 하나를 처음 딸 때마다 보상을 받아요. 한 번에 여러 개를 따도 하나하나 받아요.\n\n일반\n' + C.STAGE_STARS.normal.map(function (k) { return line(k, false); }).join('\n')
        + '\n\n하드' + (whyHard ? ' · 일반을 클리어하면 열려요' : '') + '\n' + C.STAGE_STARS.hard.map(function (k) { return line(k, true); }).join('\n')
        + (d.boss ? '\n\n지역 보스를 이기면 지역 휘장(전리품 +10%)도 받아요.' : '');
      confirmBox('별과 보상', txt, '', '알겠어요', function () {});
    };
  }
  /*
   * 원정 지도(1.8.1): 지역 I 하류 마을. 구역 지도와 같은 도트 그림으로, 길을 따라 스테이지 표지가 놓이고 끝에 선착장(보스)이 있다.
   *   표지를 누르면 아래 칸에 그 스테이지의 규칙·목표·표시가 뜬다. 표지 아래 점 셋은 얻은 표시(클리어·스피드·하드).
   */
  var stageHard = false;      // 원정 카드에서 고른 난이도(3.0.3)
  var stagePick = '', STAGE_AT = [[58, 266], [130, 236], [78, 184], [162, 158], [104, 102], [210, 76]], STAGE_VB = [320, 320];
  function buildStageMap() {
    var svg = svgEl('svg', { viewBox: '0 0 ' + STAGE_VB[0] + ' ' + STAGE_VB[1], 'class': 'zmap-svg st-svg', role: 'group', 'aria-label': '원정 지도' });
    function add(name, attrs, text) { var n = svgEl(name, attrs, text); svg.appendChild(n); return n; }
    function px(x, y, w, h, cls) { return add('rect', { x: x, y: y, width: w, height: h, 'class': cls }); }
    var seed = 23; function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    // 가장자리를 어둡게 누르는 그늘(지도가 화면에 떠 보이지 않게)
    var defs = add('defs', {}), vg = svgEl('radialGradient', { id: 'st-vg', cx: '45%', cy: '55%', r: '75%' });
    vg.appendChild(svgEl('stop', { offset: '55%', 'stop-color': '#000', 'stop-opacity': '0' })); vg.appendChild(svgEl('stop', { offset: '100%', 'stop-color': '#000', 'stop-opacity': '.55' })); defs.appendChild(vg);
    /* 1. 물: 깊은 강. 잔물결이 천천히 흐른다 */
    px(0, 0, 320, 320, 'st-water');
    for (var wv = 0; wv < 46; wv++) { var wx = 200 + Math.floor(rnd() * 120), wy = Math.floor(rnd() * 320); add('rect', { x: wx, y: wy, width: 5 + Math.floor(rnd() * 7), height: 1, 'class': 'st-wave' + (wv % 3 ? '' : ' st-wave2') }); }
    /* 2. 땅: 얕은 물 → 모래톱 → 풀밭 순서로 겹쳐서 물가가 살아 보이게 한다 */
    var LAND = 'M-10 330 L-10 52 C24 26 78 16 128 30 C168 41 198 26 236 46 C262 60 248 96 260 130 C274 172 300 204 292 252 C287 290 298 316 300 330 Z';
    add('path', { d: LAND, 'class': 'st-shallow' }); add('path', { d: LAND, 'class': 'st-sand' }); add('path', { d: LAND, 'class': 'st-land' });
    // 풀밭의 얼룩: 밝은 풀, 짙은 풀, 마른 흙
    function onLand(x, y) { return x > 4 && x < 226 + (y > 120 ? 30 : 0) + (y > 200 ? 26 : 0) - (y < 60 ? 110 - y * 1.6 : 0) && y > 40 && y < 316; }
    for (var gp = 0; gp < 130; gp++) { var gx = Math.floor(rnd() * 290), gy = 30 + Math.floor(rnd() * 290); if (onLand(gx, gy)) px(gx, gy, 3 + Math.floor(rnd() * 7), 2, gp % 4 === 0 ? 'zm-dirt' : gp % 2 ? 'zm-grass' : 'st-grass2'); }
    function near(x, y, d) { return STAGE_AT.some(function (p) { return Math.abs(p[0] - x) < d && Math.abs(p[1] - y) < d + 6; }); }
    /* 3. 숲: 나무를 흩뿌리지 않고 무리 지어 심는다 */
    function tree(x, y, big) { px(x - 1, y - 2, 2, 4, 'zm-trunk'); px(x - 4, y - 8, 8, 6, 'zm-tree2'); px(x - 3, y - 11, 6, 4, 'zm-tree'); px(x - 2, y - 12, 3, 2, 'zm-leaf'); if (big) px(x - 5, y - 5, 2, 3, 'zm-tree'); }
    [[22, 80, 9], [196, 206, 8], [34, 214, 6], [232, 268, 7], [150, 300, 6], [176, 104, 5], [30, 140, 5]].forEach(function (f) {
      for (var k = 0; k < f[2]; k++) { var fx = f[0] + Math.floor(rnd() * 44) - 22, fy = f[1] + Math.floor(rnd() * 34) - 17; if (onLand(fx, fy) && !near(fx, fy, 20)) tree(fx, fy, k % 3 === 0); }
    });
    /* 4. 표지 곁의 그림: 스테이지가 무엇을 하는 곳인지 그림으로 먼저 보인다 */
    function house(x, y, roof) { px(x, y - 8, 12, 8, 'st-wall'); px(x - 1, y - 12, 14, 4, roof); px(x + 2, y - 5, 3, 5, 'zm-win'); px(x + 7, y - 6, 3, 3, 'st-lit'); }
    // 1 첫 수색: 작은 집 몇 채와 잔해
    house(20, 262, 'st-roof'); house(34, 274, 'st-roof2'); px(22, 280, 7, 3, 'zm-ruin'); px(26, 277, 4, 3, 'zm-ruin');
    // 2 빈 골목: 다닥다닥 붙은 집과 가로등
    house(146, 222, 'st-roof2'); house(159, 222, 'st-roof'); house(172, 222, 'st-roof2'); px(187, 208, 1, 14, 'zm-ink'); px(185, 207, 4, 2, 'st-lit');
    // 3 급한 공사: 비계와 자재 더미
    px(40, 160, 1, 22, 'zm-ink'); px(54, 160, 1, 22, 'zm-ink'); px(40, 166, 15, 1, 'zm-ink'); px(40, 174, 15, 1, 'zm-ink'); px(38, 158, 24, 2, 'st-crane'); px(60, 158, 1, 8, 'zm-ink'); px(58, 166, 5, 4, 'st-crate');
    px(28, 190, 8, 4, 'st-crate'); px(31, 186, 6, 4, 'st-crate2');
    // 4 긴 밤: 망루와 철조망, 모닥불
    px(184, 130, 1, 24, 'zm-trunk'); px(192, 130, 1, 24, 'zm-trunk'); px(181, 124, 15, 7, 'st-wall'); px(180, 121, 17, 3, 'st-roof2'); px(186, 126, 4, 3, 'zm-win');
    for (var fw = 0; fw < 7; fw++) { px(176 + fw * 6, 170, 1, 5, 'zm-ink'); } px(176, 171, 37, 1, 'zm-ink'); px(140, 176, 4, 2, 'zm-trunk'); px(141, 173, 2, 3, 'st-fire');
    // 5 빠듯한 살림: 창고와 밭고랑
    px(60, 78, 22, 12, 'st-wall'); px(58, 74, 26, 4, 'st-roof'); px(68, 82, 6, 8, 'zm-win'); px(84, 84, 5, 5, 'st-crate'); px(86, 80, 4, 4, 'st-crate2');
    for (var fr = 0; fr < 5; fr++) px(124, 84 + fr * 5, 28, 2, fr % 2 ? 'st-field' : 'st-field2');
    // 보스 선착장: 물 위로 뻗은 부두, 묶인 배, 깜박이는 등대
    for (var pl = 0; pl < 9; pl++) px(226 + pl * 5, 74, 4, 6, pl % 2 ? 'zm-plank' : 'zm-plank2');
    px(232, 80, 1, 6, 'zm-trunk'); px(252, 80, 1, 6, 'zm-trunk'); px(266, 80, 1, 6, 'zm-trunk');
    px(272, 86, 18, 5, 'zm-plank2'); px(275, 82, 10, 4, 'zm-car'); px(280, 70, 1, 12, 'zm-ink'); px(281, 71, 6, 5, 'st-sail');
    px(238, 30, 8, 22, 'st-tower'); px(238, 36, 8, 4, 'st-roof'); px(238, 44, 8, 4, 'st-roof'); px(236, 26, 12, 4, 'zm-ink'); px(239, 21, 6, 5, 'st-lamp');
    add('path', { d: 'M245 23 L300 6 L300 40 Z', 'class': 'st-beam' });
    /* 5. 지역 이름표와, 강 건너의 아직 열리지 않은 땅 */
    add('rect', { x: 8, y: 8, width: 96, height: 30, rx: 4, 'class': 'st-plate' });
    add('text', { x: 16, y: 20, 'class': 'st-plate-s' }, '지역 I');
    add('text', { x: 16, y: 32, 'class': 'st-plate-b' }, '하류 마을');
    add('text', { x: 306, y: 312, 'text-anchor': 'end', 'class': 'st-soon' }, '강 건너는 준비 중');
    add('rect', { x: 0, y: 0, width: 320, height: 320, fill: 'url(#st-vg)', 'pointer-events': 'none' });
    rows.stages = {};
    // 길 먼저(표지 아래에 깔리게), 그다음 표지
    C.STAGES.forEach(function (d, i) { if (i) add('line', { x1: STAGE_AT[i - 1][0], y1: STAGE_AT[i - 1][1], x2: STAGE_AT[i][0], y2: STAGE_AT[i][1], 'class': 'st-road-bed' }); });      // 길의 테두리
    var roads = C.STAGES.map(function (d, i) { return i ? add('line', { x1: STAGE_AT[i - 1][0], y1: STAGE_AT[i - 1][1], x2: STAGE_AT[i][0], y2: STAGE_AT[i][1], 'class': 'zm-road' }) : null; });
    C.STAGES.forEach(function (d, i) {
      var x = STAGE_AT[i][0], y = STAGE_AT[i][1], g = svgEl('g', { 'class': 'zm-node st-node', tabindex: '0', role: 'button', 'aria-label': d.name });
      function r(dx, dy, w, h, cls) { var n = svgEl('rect', { x: x + dx, y: y + dy, width: w, height: h, 'class': cls }); g.appendChild(n); return n; }
      r(-26, -26, 52, 60, 'zm-hit');
      var rad = d.boss ? 14 : 11;
      g.appendChild(svgEl('ellipse', { cx: x, cy: y + rad - 1, rx: rad + 2, ry: 4, 'class': 'st-shadow' }));
      g.appendChild(svgEl('circle', { cx: x, cy: y, r: rad + 4, 'class': 'st-halo' }));
      g.appendChild(svgEl('circle', { cx: x, cy: y, r: rad, 'class': 'st-pad' + (d.boss ? ' boss' : '') }));
      if (d.boss) { r(-6, -8, 12, 9, 'st-skull'); r(-4, -5, 3, 3, 'st-eye'); r(1, -5, 3, 3, 'st-eye'); r(-4, 1, 8, 4, 'st-skull'); r(-2, 2, 1, 3, 'st-eye'); r(1, 2, 1, 3, 'st-eye'); }
      else g.appendChild(svgEl('text', { x: x, y: y + 4.5, 'text-anchor': 'middle', 'class': 'st-num' }, String(i + 1)));
      var dots = [0, 1, 2].map(function (n) { var c = svgEl('circle', { cx: x - 7 + n * 7, cy: y - rad - 6, r: 2.6, 'class': 'st-dot' }); g.appendChild(c); return c; });      // 3.1.0: 별 셋은 숫자 위에. 카드에서 고른 쪽(일반 · 하드)의 별을 보여 준다
      var nameEl = svgEl('text', { x: x, y: y + rad + 14, 'text-anchor': 'middle', 'class': 'zm-name st-name' }, d.name); g.appendChild(nameEl);
      function pick() { stagePick = d.id; sfx('tab'); renderStages(); }
      g.addEventListener('click', pick);
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      svg.appendChild(g);
      rows.stages[d.id] = { g: g, dots: dots, road: roads[i], name: nameEl };
    });
    $('stage-map').appendChild(svg);
    rows.stageLara = mapLara($('stage-map'), STAGE_VB[0], STAGE_VB[1]); rows.stageAt = -1;
    $('stage-go').addEventListener('click', function () { var d = C.STAGES.filter(function (x) { return x.id === stagePick; })[0]; if (d) askStage(d, stageHard); });
    $('stage-normal').addEventListener('click', function () { stageHard = false; sfx('tab'); renderStages(); });
    $('stage-hard').addEventListener('click', function () { stageHard = true; sfx('tab'); renderStages(); });
  }
  /*
   * 상점(1.9.0): 뽑기와 옷장.
   *   뽑기   : 뽑기권 한 장에 외형 하나. 확률은 "확률 보기"에 등급별·품목별로 모두 적는다(코어의 gachaTable 그대로). 전설 보장까지 남은 횟수도 적는다.
   *   옷장   : 가진 것은 눌러서 입는다. 없는 것은 조각이 모이면 눌러서 얻는다.
   */
  var cosTab = 'coat', SLOT_TAB = { coat: '우비', hood: '후드', pat: '무늬', bag: '가방', fx: '효과', pet: '친구', flag: '깃발' };
  var oddsOpen = false, SLOT_NAME = { coat: '우비 색', hood: '후드', pat: '무늬', bag: '가방', fx: '효과', pet: '친구 옷', flag: '깃발 · 도전 · 원정 · 출석 · 수첩의 보상' };
  /** 4.6.0 아래 탭의 붉은 점: can 이 거짓→참으로 바뀌면 켜고, 그 탭을 누르면(dotSeen) 끈다. */
  var dotSeen = {};
  function navDot(id, can) {
    var b = $(id); if (!b) return;
    if (!can) dotSeen[id] = false;
    var on = can && !dotSeen[id] && b.getAttribute('aria-pressed') !== 'true';
    if (can && b.getAttribute('aria-pressed') === 'true') dotSeen[id] = true;      // 보고 있는 탭은 본 것으로 친다
    if (b.classList.contains('dot') !== on) b.classList.toggle('dot', on);
  }
  /** 4.7.0 기기의 오늘 날짜(YYYY-MM-DD, 현지 시각). */
  function todayStr() { var d = new Date(); function z(n) { return (n < 10 ? '0' : '') + n; } return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()); }
  /** 4.7.1 오늘 자정(기기 시각)까지 남은 시간 '3시간 12분'. */
  function untilMidnight() { var n = new Date(), m = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1), s = Math.max(0, Math.floor((m - n) / 1000)), h = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60); return (h ? h + '시간 ' : '') + mm + '분'; }
  function attendText(w) { var a = []; if (w.tickets) a.push(IC.ticket + w.tickets); if (w.treats) a.push(IC.treat + w.treats); return a.join(' · '); }
  var missionSeen = {};      // 5.0.8 임무별로 '아직 안 함'을 본 적이 있는지(켜자마자 이미 한 임무로 알림이 쏟아지지 않게)
  /** 5.0.6 기간이 끝날 때까지 남은 시간(하루: 시간 · 분, 한 주 · 한 달: 날) */
  function periodLeft(per) {
    if (per === 'day') return untilMidnight() + ' 남음';
    var n = new Date(), end = per === 'week' ? new Date(n.getFullYear(), n.getMonth(), n.getDate() + (7 - (n.getDay() + 6) % 7)) : new Date(n.getFullYear(), n.getMonth() + 1, 1);
    var d = Math.ceil((end - n) / 864e5); return d <= 1 ? untilMidnight() + ' 남음' : d + '일 남음';
  }
  /** 4.9.6 임무 창(5.0.6 일일 · 주간 · 월간). 창이 닫혀 있으면 단추 · 상황 칸 줄만 갱신된다. */
  function renderDaily(di) {
    var today = todayStr(), ms = mainState(), infos = C.MISSION_PERS.map(function (p) { return p === 'day' ? di : C.missionInfo(ms, p, today); });
    var anyCan = infos.some(function (x) { return x.can; });
    /* 5.0.8 상황 칸 임무 막대: 기간마다 칸 셋(한 것 노랑 · 받은 것 초록). 바뀔 때만 다시 그린다 */
    var barKey = JSON.stringify(infos.map(function (x) { return x.list.map(function (m) { return (m.got ? 2 : m.done ? 1 : 0); }); })) + anyCan;
    Array.prototype.forEach.call(document.querySelectorAll('.mission-bar'), function (bar) {
      if (bar.getAttribute('data-key') === barKey) return;
      bar.setAttribute('data-key', barKey); bar.classList.toggle('can', anyCan);
      var sum = bar.querySelector('.mission-sum'); while (sum.firstChild) sum.removeChild(sum.firstChild);
      infos.forEach(function (x) {
        var mp = el('span', 'mp'); mp.appendChild(el('b', '', x.name));
        x.list.forEach(function (m) { mp.appendChild(el('i', 'pip' + (m.got ? ' got' : m.done ? ' on' : ''))); });
        sum.appendChild(mp);
      });
      setText(bar.querySelector('.mission-cta'), anyCan ? '보상 받기' : '보기');
    });
    /* 5.0.8 임무를 다 하면 바로 알려 준다(기간 · 임무마다 한 번) */
    infos.forEach(function (x) { x.list.forEach(function (m) {
      var k = x.per + x.start + m.key;
      if (m.done && !m.got && missionSeen[k] === false) toast(x.name + ' 임무 완료 · ' + m.text);
      missionSeen[k] = m.done;
    }); });
    if ($('daily-veil').hidden) return;
    var ids = { day: 'daily-list', week: 'week-list', month: 'month-list' };
    infos.forEach(function (info) {
      var box = $(ids[info.per]); if (!box) return;
      var key = JSON.stringify(info.list) + info.allGot;
      if (box.getAttribute('data-key') === key) return;
      box.setAttribute('data-key', key);
      while (box.firstChild) box.removeChild(box.firstChild);
      info.list.forEach(function (x) {
        var li = el('li', x.got ? 'got' : x.done ? 'done' : '');
        li.appendChild(el('span', '', x.text)); li.appendChild(el('b', '', x.got ? '받음' : x.key === 'play' ? minText(x.have) + ' / ' + minText(x.need) : x.have + ' / ' + x.need));      // 지키기는 분 · 시간으로
        var bar = el('span', 'bar'), fill = el('i', ''); fill.style.width = Math.round(x.have / x.need * 100) + '%'; bar.appendChild(fill); li.appendChild(bar);
        box.appendChild(li);
      });
    });
    function minText(n) { return n >= 60 ? Math.floor(n / 60) + '시간' + (n % 60 ? ' ' + n % 60 + '분' : '') : n + '분'; }
    function gift(x) { return '하나마다 ' + IC.treat + x.treats + ' · 셋 다 하면 ' + IC.ticket + x.tickets + (x.petTix ? ' ' + IC.ptix + x.petTix : ''); }
    setText($('daily-drip'), gift(di) + ' · 켜 두면 10분마다 ' + IC.treat + '1 (오늘 ' + di.drip + ' / ' + di.dripMax + ')');
    setText($('week-gift'), gift(infos[1])); setText($('month-gift'), gift(infos[2]));
    setText($('day-left'), periodLeft('day')); setText($('week-left'), periodLeft('week')); setText($('month-left'), periodLeft('month'));
    $('daily-claim').disabled = !anyCan;
    setText($('daily-claim'), anyCan ? '임무 보상 받기' : '임무를 하면 받을 수 있어요');
  }
  /** 4.7.0 출석 칸: 일곱 날, 받은 날은 흐리게 ✓, 오늘 받을 날은 노란 테두리. */
  function renderAttend() {
    var box = $('attend-days'); if (!box) return;
    var info = C.attendInfo(state, todayStr()), key = info.count + '|' + info.can;
    if (box.getAttribute('data-key') !== key) {
      box.setAttribute('data-key', key);
      while (box.firstChild) box.removeChild(box.firstChild);
      C.ATTEND_REWARDS.forEach(function (w, i) {
        var li = el('li', (i < info.day ? 'done' : i === info.day && info.can ? 'now' : '') + ((i + 1) % 7 === 0 || i === 29 ? ' big' : ''));      // 7 · 14 · 21 · 28 · 30일은 큰 보상
        li.appendChild(document.createTextNode((i + 1) + '일'));
        li.appendChild(el('b', '', (w.tickets ? IC.ticket + w.tickets : '') + (w.tickets && w.treats ? '\n' : '') + (w.treats ? IC.treat + w.treats : '')));      // 4.7.4 글 대신 아이콘
        box.appendChild(li);
      });
    }
    $('attend-claim').disabled = !info.can;
    setText($('attend-claim'), info.can ? (info.day + 1) + '일째 받기 · ' + attendText(info.reward) : '다음 출석까지 ' + untilMidnight());
    var aad = $('attend-ad'); if (aad) { var prem = C.passInfo(state, todayStr()).premium; aad.hidden = false; aad.disabled = true; setText(aad, prem ? '프리미엄 수첩 · 출석 보상 두 배' : '프리미엄 수첩이 있으면 출석 보상 두 배'); aad.classList.toggle('prem-on', prem); }      // 5.2.2 광고로 한 번 더 받기 대신 프리미엄 수첩 두 배
    var di = C.dailyInfo(mainState(), todayStr());
    var ao = $('attend-open'); if (ao) { ao.textContent = info.can ? '출석 체크' : '출석 ' + untilMidnight(); ao.classList.toggle('can', info.can); }      // 4.8.8 받을 수 있으면 빨간 점(5.0.2 단추가 넷이라 짧게. 남은 시간은 창 안에)

    renderDaily(di);      // 4.8.8 단추 셋이 한 줄이라 짧게. 받을 수 있으면 노란 점
    setText($('attend-sub'), (info.day + 1) + '일째');
  }
  /*
   * 4.8.0 보급소 창: 영구(한 번만) · 보급품(여러 번) · 결제(준비 중) 세 묶음. 단추에는 값 · 보유 · 오늘 다 씀 · 준비됨 · 준비 중.
   * 간식이 모자라면 눌렀을 때 알려 주고 그 줄을 흔든다(뽑기권 사기와 같은 모양).
   */
  var STORE_GROUP = [['ad', '광고 보고 받기'], ['starter', '처음 한 번'], ['pack', '패키지'], ['pass', '생존자 수첩'], ['perm', '영구 · 한 번만'], ['cons', '보급품 · 여러 번'], ['paid', '간식 충전']];      // 5.2.3 패키지 · 수첩 묶음
  var LIMIT_TEXT = { once: '1번만', season: '시즌 1번' };
  function won(n) { return '₩' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function renderStore() {
    var box = $('store-list'); if (!box || $('store-veil').hidden) return;
    setText($('store-treats'), IC.treat + fmt(state.treats || 0));
    if (!box.firstChild) STORE_GROUP.forEach(function (g) {
      box.appendChild(el('h4', '', g[1]));
      if (g[0] === 'ad') {      // 4.8.5 광고 보상 두 줄(출석 한 번 더는 출석 창에)
        [['treat', 'treat', '간식 한 봉지', '간식 ' + C.AD_TREATS + '개, 하루 ' + C.AD_TREAT_DAILY + '번'], ['skip', 'supply', '시간 건너뛰기', '물자 ' + C.SKIP_HOURS + '시간치, 하루 1번'], ['retreat', 'antibody', '철수 응원', '다음 철수 항체 샘플 ×1.1']]      /* 5.0.1 광고 간식을 맨 위에 */.forEach(function (a) {
          var arow = el('div', 'store-row'); arow.setAttribute('data-ad', a[0]); arow.appendChild(el('i', 'ic ic-' + a[1]));
          var at = el('div', 't'); at.appendChild(el('b', '', a[2])); at.appendChild(el('small', '', a[3])); arow.appendChild(at);
          var ab = el('button', 'ad'); ab.type = 'button'; arow.appendChild(ab); ab.addEventListener('click', function () { watchAd(a[0]); });
          box.appendChild(arow);
        });
        storeRows('noads');      // 5.2.4 광고 제거는 광고 묶음 맨 아래
        return;
      }
      if (g[0] === 'starter') {      // 4.8.2 첫 보급 상자(한 번만): 뽑기권 · 조각 · 한정 외형
        var srow = el('div', 'store-row'); srow.setAttribute('data-id', 'starter');
        srow.appendChild(el('i', 'ic ic-ticket'));
        var st0 = el('div', 't'); st0.appendChild(el('b', '', '첫 보급 상자')); st0.appendChild(el('small', '', IC.ticket + C.STARTER.give.tickets + '  ' + IC.shard + C.STARTER.give.shards + '  한정 보급 우비')); srow.appendChild(st0);
        var sb0 = el('button', ''); sb0.type = 'button'; srow.appendChild(sb0);
        sb0.addEventListener('click', function () {
          var r = C.buyStarter(state);
          if (r.ok) { sfx('buy'); toast('첫 보급 상자 · 받았어요'); Store.save(); renderShop(); renderStore(); return; }
          if (r.reason === 'treats') { toast('간식이 부족해요 · ' + IC.treat + fmt(Math.max(1, C.STARTER.treats - Math.floor(state.treats || 0))) + ' 더 필요해요'); srow.classList.remove('nope'); void srow.offsetWidth; srow.classList.add('nope'); }
        });
        box.appendChild(srow); storeRows('first'); return;      // 5.2.4 간식 상자 + 결제 상자
      }
      if (g[0] === 'pass') {      // 5.2.5 수첩 두 줄 대신 띠 하나 → 팝업
        var pb = el('button', 'pass-banner'); pb.type = 'button'; pb.id = 'store-pass';
        var pcv = document.createElement('canvas'); pcv.width = 28; pcv.height = 40; pb.appendChild(pcv);
        var pt = el('div', 'pb-t'); pt.appendChild(el('small', 'pb-s', '')); pt.appendChild(el('b', '', '프리미엄 수첩')); pt.appendChild(el('span', 'pb-d', '')); pb.appendChild(pt);
        pb.appendChild(el('div', 'pb-go', '보기')); pb.addEventListener('click', function () { sfx('click'); openPassBuy(); });
        box.appendChild(pb); return;
      }
      storeRows(g[0]);
    });
    renderPassBanner();
    function storeRows(kind) {
      C.SHOP_ITEMS.filter(function (it) { return it.kind === kind; }).forEach(function (it) {
        var row = el('div', 'store-row'); row.setAttribute('data-id', it.id);
        row.appendChild(el('i', 'ic ic-' + it.icon));
        var t = el('div', 't'), tb = el('b', '', it.name); if (it.limit) tb.appendChild(el('em', 'lim', LIMIT_TEXT[it.limit])); t.appendChild(tb); t.appendChild(el('small', '', it.desc)); row.appendChild(t);      /* 5.2.3 한도는 이름 옆 작은 꼬리표로(설명이 세 줄로 늘어나서) */
        var b = el('button', ''); b.type = 'button'; row.appendChild(b);
        b.addEventListener('click', function () { storeBuy(it, row); });
        box.appendChild(row);
      });
    }
    Array.prototype.forEach.call(box.querySelectorAll('.store-row'), function (row) {
      var adk = row.getAttribute('data-ad');
      if (adk) { var ast = C.adState(state, adk, todayStr()), abt = row.lastChild; abt.disabled = !ast.can; setText(abt, ast.can ? (state.noAds ? '바로 받기' : '광고 보기') + (ast.left != null ? ' · ' + ast.left + '번' : '') : ast.reason === 'daily' ? '오늘 다 봤어요' : ast.reason === 'ready' ? '준비됨' : ast.reason === 'none' ? '수입이 없어요' : '아직'); return; }
      if (row.getAttribute('data-id') === 'starter') { var sb1 = row.lastChild; sb1.className = state.starter ? 'own' : ''; setText(sb1, state.starter ? '보유' : IC.treat + C.STARTER.treats); sb1.classList.toggle('short', !state.starter && !(state.treats >= C.STARTER.treats)); return; }
      var it = C.shopItem(row.getAttribute('data-id')), b = row.lastChild;
      if (C.isPaid(it)) {      // 5.2.3 결제 상품: 값 · 산 것 · 매일 간식 받기
        var ps = C.paidState(state, it.id, todayStr()), dc = it.id === 'pack-day' ? C.dayCard(state, todayStr()) : null;
        if (dc && dc.ready) { b.className = ''; setText(b, '오늘 받기 · ' + IC.treat + C.DAYCARD_TREATS); return; }
        b.className = ps.can ? 'paid' : 'own';
        setText(b, ps.can ? won(it.won) : ps.reason === 'active' ? dc.left + '일 남음' : ps.reason === 'season' ? '이번 시즌 삼' : ps.reason === 'once' ? '샀어요' : '보유');
        return;
      }
      var st = C.shopState(state, it.id, todayStr());
      b.className = st.owned ? 'own' : '';
      setText(b, st.owned ? '보유' : st.reason === 'daily' ? '오늘 다 씀' : st.reason === 'ready' ? '준비됨' : IC.treat + it.treats + (st.left != null ? ' (' + st.left + '번)' : ''));
      b.classList.toggle('short', st.reason === 'treats');
    });
  }
  function storeBuy(it, row) {
    if (it.id === 'pack-day') { var dr = C.claimDayCard(state, todayStr()); if (dr.ok) { sfx('buy'); toast('매일 간식 · ' + IC.treat + dr.treats + ' · 남은 ' + dr.left + '일'); Store.save(); renderStore(); render(); return; } }
    if (C.isPaid(it)) { var ps = C.paidState(state, it.id, todayStr()); toast(ps.can ? '결제는 준비 중이에요' : ps.reason === 'season' ? '이번 시즌에는 이미 샀어요' : ps.reason === 'once' ? '한 번만 살 수 있어요' : ps.reason === 'active' ? '매일 간식이 끝나면 다시 살 수 있어요 · 오늘 몫은 받았어요' : '이미 있어요'); return; }
    var r = C.buyShop(state, it.id, todayStr());
    if (r.ok) {
      sfx('buy'); buzz(20);
      toast(it.id === 'skip' ? '시간 건너뛰기 · ' + IC.supply + '+' + fmt(r.gain) : it.name + ' · 받았어요');
      Store.save(); renderShop(); renderStore(); render(); return;
    }
    if (r.reason === 'treats') { toast('간식이 부족해요 · ' + IC.treat + fmt(Math.max(1, it.treats - Math.floor(state.treats || 0))) + ' 더 필요해요'); sfx('tab'); buzz([30, 30, 30]); row.classList.remove('nope'); void row.offsetWidth; row.classList.add('nope'); }
    else if (r.reason === 'daily') toast('오늘은 다 썼어요 · 내일 다시 살 수 있어요');
    else if (r.reason === 'none') toast('아직 들어오는 물자가 없어요');
  }
  /*
   * 4.8.2 생존자 수첩 창: 도장 막대, 스무 칸(무료 · 유료 두 줄, 다섯 칸씩 네 줄), 받기 · 유료 줄 열기.
   */
  function passCell(r) { return r.cos ? '외형' : r.tickets ? IC.ticket + r.tickets : r.petTix ? IC.ptix + r.petTix : IC.treat + r.treats; }
  /* 5.2.5 수첩 프리미엄: 한정 외형 그림 · 두 상품(프리미엄 · 플러스)의 내용. 숫자는 core 표에서 센다(값을 바꿔도 맞게) */
  function passPremTotals(season) {
    var t = 0, k = 0, p = 0, cos = [];
    for (var i = 1; i <= C.PASS_TIERS; i++) { var r = C.passReward('prem', i, season); t += r.treats || 0; k += r.tickets || 0; p += r.petTix || 0; if (r.cos) cos.push(r.cos); }
    return { treats: t, tickets: k, petTix: p, cos: cos };
  }
  function drawPassPics(box, season) {
    var key = season + ':' + JSON.stringify(C.cosmeticLook(state));
    if (box.getAttribute('data-key') === key) return;
    box.setAttribute('data-key', key); while (box.firstChild) box.removeChild(box.firstChild);
    var worn = C.cosmeticLook(state);
    passPremTotals(season).cos.forEach(function (id) {
      var c = C.COSMETICS.filter(function (x) { return x.id === id; })[0]; if (!c) return;
      var it = el('div', ''), cv = document.createElement('canvas'); cv.width = 28; cv.height = 40;
      it.appendChild(cv); it.appendChild(el('small', '', c.name)); it.appendChild(el('em', '', ({ coat: '우비', flag: '깃발', hood: '후드', fx: '효과' })[c.slot] || '외형'));
      box.appendChild(it); try { drawThumb(cv, c, worn); } catch (e) { /* 그림이 없어도 이름은 보인다 */ }
    });
  }
  function passDaysLeft(info) { return Math.max(0, Math.ceil((info.endsAt - Date.now()) / 86400000)); }
  function renderPassBanner() {
    var pb = $('store-pass'); if (!pb) return;
    var info = C.passInfo(state, todayStr()), set = C.passSet(info.season);
    pb.className = 'pass-banner' + (info.premium ? ' own' : '');
    pb.querySelector('.pb-s').textContent = set.name + ' · 남은 ' + passDaysLeft(info) + '일';      // textContent: ' · '로 줄이 나뉘지 않게
    pb.querySelector('.pb-d').textContent = ( info.premium ? '프리미엄 사용 중, 출석 보상 두 배' : '한정 외형 3벌, 출석 보상 두 배');
    setText(pb.querySelector('.pb-go'), info.premium ? '사용 중' : '보기');
    var c = C.COSMETICS.filter(function (x) { return x.id === set.coat; })[0], cv = pb.querySelector('canvas');
    if (c && cv.getAttribute('data-k') !== set.coat) { cv.setAttribute('data-k', set.coat); try { drawThumb(cv, c, C.cosmeticLook(state)); } catch (e) { /* 그림 없음 */ } }
  }
  function renderPassOffer(info) { drawPassPics($('po-pics'), info.season); }
  function openPassBuy() {
    var info = C.passInfo(state, todayStr());
    if (info.premium) { $('pass-veil').hidden = false; renderPass(); return; }      // 이미 있으면 수첩 창으로
    $('pbuy-veil').hidden = false; renderPassBuy();
  }
  function renderPassBuy() {
    if (!$('pbuy-veil') || $('pbuy-veil').hidden) return;
    var info = C.passInfo(state, todayStr()), set = C.passSet(info.season), tot = passPremTotals(info.season), plus = C.shopItem('passplus');
    $('pbuy-sub').textContent = set.name + ' · 남은 ' + passDaysLeft(info) + '일';
    drawPassPics($('pbuy-pics'), info.season);
    function fill(ul, lines) { while (ul.firstChild) ul.removeChild(ul.firstChild); lines.forEach(function (l) { var li = el('li', l[0]); setText(li, l[1]); ul.appendChild(li); }); }
    fill($('pbuy-a').querySelector('ul'), [
      ['', '한정 외형 ' + tot.cos.length + '벌'],
      ['', '프리미엄 줄 20칸'],
      ['', '간식 ' + fmt(tot.treats) + ', 뽑기권 ' + tot.tickets + '장, 데려오기권 ' + tot.petTix + '장'],
      ['', '출석 보상 두 배'],
      ['', '지난 칸도 바로 받기']
    ]);
    fill($('pbuy-b').querySelector('ul'), [
      ['all', '프리미엄 전부'],
      ['more', '바로 ' + C.PASS_PLUS_TIERS + '칸 앞으로'],
      ['more', '간식 ' + fmt(plus.give.treats)], ['more', '뽑기권 ' + plus.give.tickets + '장'], ['more', '데려오기권 ' + plus.give.petTix + '장']
    ]);
    $('pbuy-a-btn').textContent = won(C.shopItem('pass').won); $('pbuy-b-btn').textContent = won(plus.won);
    setText($('pass-buy-treat'), '간식 ' + fmt(C.PASS_PRICE) + '개로 프리미엄 열기');
  }
  function renderPass() {
    if (!$('pass-veil') || $('pass-veil').hidden) return;
    var info = C.passInfo(state, todayStr()), days = Math.max(0, Math.ceil((info.endsAt - Date.now()) / 86400000));
    setText($('pass-sub'), C.passSet(info.season).name + ' · 남은 ' + days + '일');
    $('pass-fill').style.width = Math.min(100, info.stamps / (C.PASS_TIERS * C.PASS_STEP) * 100).toFixed(1) + '%';
    $('pass-tier').textContent = info.tier;
    $('pass-stamps').textContent = info.toNext ? '다음 칸까지 도장 ' + info.toNext + '개' : '20칸을 모두 채웠어요';      // 5.2.5 칸 수는 동그라미에, 여기는 다음 칸까지만
    setText($('pass-ph'), info.premium ? '프리미엄' : '프리미엄 🔒');
    /* 5.2.5 한 줄에 한 칸. 외형은 이름으로(예전엔 '외형' 두 글자라 무엇인지 몰랐다) */
    var g = $('pass-grid'), cur = null; while (g.firstChild) g.removeChild(g.firstChild);
    for (var i = 1; i <= C.PASS_TIERS; i++) {
      var row = el('div', 'pass-row' + (i <= info.tier ? ' on' : '') + (i === Math.min(C.PASS_TIERS, info.tier + 1) ? ' cur' : ''));
      row.appendChild(el('div', 'no', String(i)));
      ['free', 'prem'].forEach(function (tr) {
        var r = C.passReward(tr, i, info.season), got = tr === 'free' ? i <= info.free : i <= info.prem, open = tr === 'free' || info.premium;
        var cell = el('div', 'rw' + (tr === 'prem' ? ' prem' : '') + (r.cos ? ' big' : '') + (got ? ' got' : i <= info.tier && open ? ' can' : !open ? ' lock' : ''));
        if (r.cos) { var cd = null; C.COSMETICS.forEach(function (c) { if (c.id === r.cos) cd = c; }); cell.textContent = cd ? cd.name : '한정 외형'; }
        else setText(cell, passCell(r));
        row.appendChild(cell);
      });
      if (i === Math.min(C.PASS_TIERS, info.tier + 1)) cur = row;
      g.appendChild(row);
    }
    if (cur) g.scrollTop = Math.max(0, cur.offsetTop - g.offsetTop - g.clientHeight / 2 + 20);
    $('pass-claim').disabled = !(info.canFree || info.canPrem);
    setText($('pass-claim'), info.canFree || info.canPrem ? '보상 받기' : '받을 보상 없음');
    $('pass-buyrow').hidden = info.premium;
    if (!info.premium) renderPassOffer(info);      // 5.2.5 프리미엄 판매 칸
    var st = C.PASS_STAMPS;
    $('pass-how').textContent = '도장: 출석 ' + st.attend + ', 원정 새 별 ' + st.star + ', 밤 이정표 ' + st.night + ', 혈청 단계 ' + st.serum + ', 철수 ' + st.retreat + '\n수첩은 30일마다 바뀌어요.';      // 5.2.5 짧게(외형은 칸에 이름이 보인다)      // 5.1.3 어순 · 낱말을 고쳤다
  }
  /*
   * 4.8.5 광고: 광고 제거면 바로 보상. 앱이 광고를 붙여 window.ZONE7_AD(kind, done) 을 주면 그것을 부르고,
   * 아직 없으면 '광고 자리' 창을 3초 띄운 뒤 보상 받기 단추가 켜진다(광고를 붙일 자리를 미리 만들어 둔 것).
   */
  var adBusy = false;
  function giveAd(kind) {
    var r = C.adReward(state, kind, todayStr()); if (!r.ok) return;
    sfx('goal');
    if (kind === 'treat') { toast('간식 한 봉지 · ' + IC.treat + '+' + r.treats); Store.save(); renderShop(); renderStore(); render(); return; }      // 5.0.1
    toast(kind === 'skip' ? '시간 건너뛰기 · ' + IC.supply + '+' + fmt(r.gain) : kind === 'attend' ? '출석 보상을 한 번 더 받았어요 · ' + attendText(r.reward) : '다음 철수 때 항체 샘플 1.1배');
    Store.save(); renderShop(); render();
  }
  function watchAd(kind) {
    if (adBusy || !C.adState(state, kind, todayStr()).can) return;
    if (state.noAds) { giveAd(kind); return; }
    if (typeof window.ZONE7_AD === 'function') { adBusy = true; try { window.ZONE7_AD(kind, function (ok) { adBusy = false; if (ok) giveAd(kind); }); } catch (e) { adBusy = false; } return; }
    adBusy = true; var left = 3, done = $('ad-done'); $('ad-veil').hidden = false; done.disabled = true; setText(done, '보상 받기 · ' + left);
    var iv = setInterval(function () { left--; if (left > 0) { setText(done, '보상 받기 · ' + left); return; } clearInterval(iv); done.disabled = false; setText(done, '보상 받기'); }, 1000);
    done.onclick = function () { clearInterval(iv); $('ad-veil').hidden = true; adBusy = false; giveAd(kind); };
  }
  function renderShop() {
    renderAttend(); renderStore(); renderPass();
    if (home) return;
    setText($('shop-count'), IC.ticket + state.tickets + ' · ' + IC.shard + state.shards + ' · ' + IC.treat + fmt(state.treats));
    /* 4.8.6 외형 수집 보상: 닿은 단계를 주고 알린다. 다음 단계까지를 뽑기 안내 아래에 적는다 */
    C.collectCheck(state).forEach(function (t) { var gv = t.give; notice('외형 ' + t.n + '개를 모았어요!' + (gv.treats ? ' · ' + IC.treat + '+' + gv.treats : '') + (gv.tickets ? ' · ' + IC.ticket + '+' + gv.tickets : '') + (gv.cos ? '\n한정 외형 수집가 우비를 받았어요.' : '')); Store.save(); });
    var ci = C.collectInfo(state), cn = ci.next;
    setText($('shop-pity'), '전설 보장까지 ' + C.gachaPityLeft(state) + '번\n모은 외형 ' + ci.have + (cn ? ' · ' + cn.n + '개에 ' + (cn.give.cos ? '한정 우비' : (cn.give.treats ? IC.treat + cn.give.treats : '') + (cn.give.treats && cn.give.tickets ? ' ' : '') + (cn.give.tickets ? IC.ticket + cn.give.tickets : '')) : ' · 수집 보상을 다 받았어요'));      // 4.5.2 겹치면 조각이 된다는 말은 확률 보기 안으로 옮겼다
    $('gacha-pull').classList.toggle('can', C.freePullReady(state, todayStr()));      // 4.9.3 무료 뽑기가 남았으면 빨간 점
    $('gacha-pull').disabled = false;      // 4.4.1: 뽑기권이 없어도 기계는 열어 볼 수 있다(단추가 꺼진다)
    setText($('gacha-pull'), C.freePullReady(state, todayStr()) ? '뽑기 기계 · 무료 1회' : '뽑기 기계');
    $('ticket-buy').classList.toggle('short', !(state.treats >= C.TICKET_TREATS));      // 4.7.6 모자라도 눌린다(누르면 모자라다고 알려 준다). 모자란 동안은 흐리게만
    setText($('ticket-buy'), '뽑기권 사기 · ' + IC.treat + C.TICKET_TREATS);
    setText($('odds-toggle'), oddsOpen ? '확률 접기' : '확률 보기');
    $('odds').hidden = !oddsOpen;
    if (oddsOpen && !$('odds').firstChild) {
      var table = C.gachaTable();
      C.RARITIES.forEach(function (rn, ri) {
        var items = table.filter(function (t) { return t.rarity === ri; });
        $('odds').appendChild(el('div', 'odds-head', rn + ' · 합계 ' + String(Math.round(C.GACHA_ODDS[ri] * 10000) / 100) + '% · 하나에 ' + items[0].pct.toFixed(items[0].pct < 0.1 ? 3 : 2) + '%'));
        $('odds').appendChild(el('div', 'odds-items', items.map(function (t) { return t.name; }).join(', ')));
      });
      $('odds').appendChild(el('div', 'odds-items', C.GACHA_PITY + '번 안에 전설이 한 번은 나와요. 전설이 나오면 다시 세요.'));
      $('odds').appendChild(el('div', 'odds-items', '이미 가진 것이 나오면 조각으로 바뀌어요.'));
    }
    if (!rows.shop) {
      rows.shop = {};
      rows.shopTabs = {};
      C.COS_SLOTS.forEach(function (slot) {
        // 4.7.1 칸마다 탭 하나. 고른 칸의 옷만 보인다
        var tb = el('button', '', SLOT_TAB[slot] || SLOT_NAME[slot]); tb.type = 'button'; tb.setAttribute('role', 'tab');
        tb.addEventListener('click', function () { if (cosTab !== slot) { seeCosTab(cosTab); lookPick = ''; } cosTab = slot; sfx('tab'); renderShop(); });      // 4.7.6 칸을 떠날 때 그 칸의 NEW 를 지운다
        $('cos-tabs').appendChild(tb); rows.shopTabs[slot] = tb;
        var head = el('div', 'label', SLOT_NAME[slot]); head.setAttribute('data-slot', slot); $('wardrobe').appendChild(head);
        if (slot === 'pet') {      // 4.9.5 누구에게 입힐지: 강아지 · 고양이가 옷을 따로 입는다
          var pk = el('div', 'pet-kind'); pk.setAttribute('data-slot', slot); pk.setAttribute('role', 'tablist');
          ['dog', 'cat'].forEach(function (k) { var kb = el('button', '', ''); kb.type = 'button'; kb.setAttribute('role', 'tab'); kb.setAttribute('data-kind', k); kb.addEventListener('click', function () { if (petTab === k) return; petTab = k; lookPick = ''; sfx('tab'); renderShop(); }); pk.appendChild(kb); });
          $('wardrobe').appendChild(pk);
        }
        var grid = el('div', 'cos-grid'); grid.setAttribute('data-slot', slot); $('wardrobe').appendChild(grid);
        C.COSMETICS.filter(function (c) { return c.slot === slot; }).map(function (c, i) { return { c: c, i: i }; }).sort(function (a, b) { return C.cosRank(a.c) - C.cosRank(b.c) || a.i - b.i; })      /* 4.9.7 core 와 같은 순서(한정도 제 등급 자리) */.map(function (x) { return x.c; }).forEach(function (c) {      // 4.7.1 등급 순서(기본 → 일반 → 희귀 → 전설 → 기념)
          var b = el('button', 'cos'), cv = document.createElement('canvas'), name = el('b', '', c.name), sub = el('span', 'cos-sub'), nw = el('i', 'cos-new', 'NEW');
          b.type = 'button'; cv.className = 'cos-pic'; cv.width = 28; cv.height = 40;
          b.appendChild(cv); b.appendChild(name); b.appendChild(sub); b.appendChild(nw);
          b.addEventListener('click', function () { clickCosmetic(c); });
          rows.shop[c.id] = { btn: b, sub: sub, cv: cv, def: c, nw: nw };
          grid.appendChild(b);
        });
      });
      $('look-act').addEventListener('click', function () {
        var c = C.COSMETICS.filter(function (x) { return x.id === lookPick; })[0];
        if (!c) return;
        if (C.ownsCosmetic(state, c.id)) { wearPick(c); return; }      // 4.7.6 가진 외형은 이 단추가 '장착하기'
        confirmBox(c.name, '조각 ' + C.SHARDS_COST[c.rarity] + '개로 ' + c.name + (C.hasBatchim(c.name) ? '을' : '를') + ' 얻어요.', '그만둔다', '얻는다', function () {
          var r = C.craftCosmetic(state, c.id);
          if (r.ok) { C.wearCosmetic(state, c.id, c.slot === 'pet' ? petTab : undefined); lookPick = ''; log(r.name + (C.hasBatchim(r.name) ? '을' : '를') + ' 얻었다.', 'good'); sfx('goal'); Store.save(); renderShop(); }
        });
      });
    }
    // 4.7.1 고른 칸만 보이고, 새로 얻은 것이 있는 칸 탭에는 붉은 점
    Array.prototype.forEach.call($('wardrobe').children, function (n) { n.hidden = n.getAttribute('data-slot') !== cosTab; });
    C.COS_SLOTS.forEach(function (slot) {
      var tb = rows.shopTabs[slot]; tb.setAttribute('aria-selected', String(slot === cosTab));
      tb.classList.toggle('has-new', C.COSMETICS.some(function (c) { return c.slot === slot && state.cosNew && state.cosNew[c.id]; }));
    });
    if (petTab !== 'dog' && petTab !== 'cat') petTab = C.mainPetKind(state);
    Array.prototype.forEach.call(document.querySelectorAll('.pet-kind button'), function (kb) {      // 4.9.5 강아지 · 고양이 고르기(이름이 있으면 이름도)
      var k = kb.getAttribute('data-kind'), bid = C.partyOf(state)[k], nm = bid && state.kennel ? state.kennel[bid] : '';
      setText(kb, (k === 'dog' ? '강아지' : '고양이') + (nm ? ' · ' + nm : '')); kb.setAttribute('aria-selected', String(k === petTab));
    });
    var worn = C.cosmeticLook(state), petOn = C.petWearing(state, petTab);
    worn.pet = (C.COSMETICS.filter(function (x) { return x.id === petOn; })[0] || { look: 'none' }).look;      // 미리 보기의 친구는 고른 종류의 아이
    C.COSMETICS.forEach(function (c) {
      var r = rows.shop[c.id], own = C.ownsCosmetic(state, c.id), on = cosOn(c), cost = C.SHARDS_COST[c.rarity];
      r.btn.className = 'cos r' + c.rarity + (own ? ' own' : ' not') + (on ? ' on' : '') + (lookPick === c.id ? ' pick' : '');
      var how = c.reward ? (C.FLAG_REWARDS.filter(function (f) { return f.id === c.id; })[0] || { text: '' }).text : C.RARITIES[c.rarity] + ' · 조각 ' + cost;
      setText(r.sub, on ? '입는 중' : own && lookPick === c.id ? '한 번 더 누르면 장착' : own ? (c.base ? '기본' : C.RARITIES[c.rarity] + ' · 가짐') : '없음 · ' + how);      // 4.7.1 가진 것과 없는 것을 글로도 나눈다
      r.nw.hidden = !(state.cosNew && state.cosNew[c.id]);
      // 작은 그림: 지금 입은 모습에 이 외형 하나만 바꿔 입힌 라라(깃발은 깃대)
      var key = JSON.stringify(worn) + c.id + (c.slot === 'pet' ? petTab + JSON.stringify(petLook(petTab)) : '');
      if (r.key !== key) { r.key = key; drawThumb(r.cv, c, worn); }
    });
    // 미리 보기: 지금 입은 모습. 아직 없는 외형을 눌렀으면 그것을 입혀서 보여 준다
    var pc = lookPick ? C.COSMETICS.filter(function (x) { return x.id === lookPick; })[0] : null;
    if (pc && cosOn(pc)) { pc = null; lookPick = ''; }      // 이미 입은 것은 미리 볼 것이 없다
    lookNow = lookWith(worn, pc);
    drawLookScene($('look-pic'), lookNow, lookFrame);
    if (!lookTimer) lookTimer = setInterval(function () {      // 미리 보기의 라라는 제자리걸음을 하고 깃발은 펄럭인다(상점을 보고 있을 때만 그린다)
      if (document.body.getAttribute('data-mview') !== 'shop' || !lookNow) return;      // 상점 탭을 보고 있을 때만 그린다
      lookFrame = (lookFrame + 1) % 240; drawLookScene($('look-pic'), lookNow, lookFrame);
    }, 130);
    setText($('look-name'), pc ? '미리 보기 · ' + pc.name : '현재 입은 모습');
    $('look-act').hidden = !pc;
    if (pc && C.ownsCosmetic(state, pc.id)) { $('look-act').disabled = false; setText($('look-act'), '장착하기'); }
    else if (pc && pc.exclusive) { $('look-act').disabled = true; setText($('look-act'), (C.FLAG_REWARDS.filter(function (f) { return f.id === pc.id; })[0] || { text: '한정' }).text + '에서 받아요'); }      // 4.8.2 한정 외형
    else if (pc) { var pcost = C.SHARDS_COST[pc.rarity]; $('look-act').disabled = !(state.shards >= pcost); setText($('look-act'), state.shards >= pcost ? '조각 ' + pcost + '개로 얻기' : pc.reward ? '조각 ' + pcost + '개 필요' : '조각 ' + pcost + '개 필요 · 뽑기로도 나와요'); }
  }
  /*
   * 외형 그림(2.0.0): 게임 화면과 같은 라라(Scene.drawHero)를 그대로 쓴다. 옷장에서 본 모습과 게임 속 모습이 같다.
   *   lookWith  : 입은 모습에 외형 하나를 바꿔 입힌 모습
   *   drawThumb : 목록의 작은 그림(2배). 깃발은 깃대와 깃발만.
   *   drawLookScene : 위쪽의 큰 미리 보기. 거점 앞에 선 라라(3배)가 제자리걸음을 하고, 옥상의 깃발이 펄럭인다.
   */
  var lookPick = '', lookNow = null, lookFrame = 0, lookTimer = 0;
  /*
   * 라라가 나오는 모든 곳에 입은 외형을 입힌다(2.0.2): 제목 옆, 지도 위, 이야기 창, 자리 비움 창, 시작 화면.
   *   이 그림들은 CSS 변수 --art-boy 하나를 같이 쓴다. 입은 모습을 작은 캔버스에 그려 그 변수에 넣으면 한꺼번에 바뀐다.
   *   같은 모습이면 다시 만들지 않는다. 캔버스를 못 쓰는 환경이면 원래 그림(노란 우비)이 그대로 남는다.
   */
  var laraArtKey = '';
  function applyLaraArt() {
    try {
      var S = window.Scene, look = C.cosmeticLook(mainState()), key = JSON.stringify(look);
      if (!S || !S.drawHero || key === laraArtKey) return;
      var cv = document.createElement('canvas'), k = 4; cv.width = S.LARA_W * k; cv.height = S.LARA_H * k;
      var ctx = cv.getContext('2d'); if (!ctx) return;
      S.drawHero(ctx, 0, 0, k, { coat: look.coat, hood: look.hood, pat: look.pat, bag: look.bag, fx: 'none' });      // 움직이는 효과는 정지 그림에 넣지 않는다
      document.documentElement.style.setProperty('--art-boy', 'url("' + cv.toDataURL('image/png') + '")');
      laraArtKey = key;
    } catch (e) { console.warn('laraArt', e); }
  }
  function lookWith(worn, c) { var o = {}; for (var k in worn) if (Object.prototype.hasOwnProperty.call(worn, k)) o[k] = worn[k]; if (c) o[c.slot] = c.look; return o; }
  function shade(hex, k) { var n = parseInt(hex.slice(1), 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255; function c(v) { return Math.max(0, Math.min(255, Math.round(v * k))); } return 'rgb(' + c(r) + ',' + c(g) + ',' + c(b) + ')'; }
  /** 옷장에 그릴 친구: 지금 데리고 있는 친구. 없으면 기본 누렁이(옷이 어떻게 보이는지는 알 수 있게). */
  function petLook(kind) {
    var ms = mainState();
    if (kind === 'dog' || kind === 'cat') { var bid = C.partyOf(ms)[kind]; return bid ? { kind: kind, id: bid } : { kind: kind };      // 4.9.5 그 종류에 데리고 있는 아이(없으면 그 종류의 기본 그림)
    }
    var p = C.petInfo(ms); return p ? { kind: p.kind, id: p.breed.id, body: p.breed.body, patch: p.breed.patch } : { kind: 'dog', id: 'nureong', body: '#b8864a', patch: '#e6d2a8' };
  }
  function drawThumb(cv, c, worn) {
    var ctx = cv && cv.getContext ? cv.getContext('2d') : null; if (!ctx) return;
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (c.slot === 'flag') { ctx.fillStyle = '#cfcebf'; ctx.fillRect(6, 6, 2, 30); if (window.Scene && window.Scene.drawFlag) window.Scene.drawFlag(ctx, c.look, 8, 6, 3, 0, 0); return; }
    if (c.slot === 'pet') { if (window.Scene && window.Scene.paintPet) window.Scene.paintPet(ctx, Math.floor((cv.width - 30) / 2), cv.height - 26, 2, false, petLook(petTab || undefined), c.look, 0); return; }      // 친구 옷: 데리고 있는 친구(없으면 누렁이)에게 입혀 보인다
    var look = lookWith(c.slot === 'fx' ? worn : { coat: worn.coat, hood: 'none', pat: 'none', bag: 'cooler', fx: 'none' }, c);
    if (c.slot !== 'coat' && c.slot !== 'fx') look.coat = worn.coat;
    if (window.Scene && window.Scene.drawHero) window.Scene.drawHero(ctx, look.fx === 'parrot' ? -2 : 0, 2, 2, look, undefined, 0.65, look.fx === 'glow' ? 1 : 0);      // 5.2.7 어깨 앵무새는 오른쪽으로 삐져나와서 두 칸 당겨 그린다
  }
  function drawLookScene(cv, look, frame) {
    var ctx = cv && cv.getContext ? cv.getContext('2d') : null; if (!ctx) return;
    var W = cv.width, H = cv.height, G = H - 6, flag = look.flag || '#f0b400', t = frame * 0.13, S0 = window.Scene;
    function r(col, x, y, w, h) { ctx.fillStyle = col; ctx.fillRect(x, y, w, h); }
    // 밤에 빛나는 것(야광 효과, 야광 깃발)을 보고 있으면 밤 장면으로 그린다: 낮에는 빛이 잘 안 보인다
    var night = look.fx === 'glow' || flag === 'glow';
    // 하늘과 먼 건물
    if (night) { r('#141a30', 0, 0, W, 24); r('#1c2440', 0, 24, W, G - 24); [[20, 6], [58, 12], [88, 4], [120, 9], [150, 5], [40, 20], [104, 18]].forEach(function (s) { r('#e6e5db', s[0], s[1], 1, 1); }); r('#e6e5db', 140, 10, 5, 5); r('#141a30', 142, 10, 3, 3); }
    else { r('#a9c4c2', 0, 0, W, 20); r('#c4cfb8', 0, 20, W, 16); r('#d8d0a8', 0, 36, W, G - 36); }
    [[92, 14, 14], [110, 6, 11], [126, 20, 16], [146, 12, 12]].forEach(function (b) { r(night ? '#232b45' : '#8fa5a2', b[0], G - 46 + b[1], b[2], 46 - b[1]); r(night ? '#2d3757' : '#7d9491', b[0] + 2, G - 42 + b[1], 3, 3); });
    // 땅과 길
    r(night ? '#2a2a24' : '#6f6a55', 0, G, W, H - G); r(night ? '#1f1f1a' : '#5d5947', 0, G, W, 1); for (var d = 6; d < W; d += 18) r(night ? '#45443a' : '#8f8a70', d, G + 3, 8, 1);
    // 거점: 콘크리트 본관, 창, 옥상 난간, 깃대와 깃발
    r(night ? '#3f3d38' : '#8f8a78', 6, G - 34, 48, 34); r(night ? '#35332f' : '#7a7566', 6, G - 34, 48, 3); r(night ? '#2c2a27' : '#6b6759', 51, G - 34, 3, 34);
    for (var wx = 0; wx < 3; wx++) { r(wx === 1 ? '#ffe9a0' : '#3f4a50', 12 + wx * 13, G - 27, 8, 7); r('#3f4a50', 12 + wx * 13, G - 15, 8, 6); }
    r('#4a4035', 26, G - 11, 9, 11); for (var rl = 0; rl < 9; rl++) r('#3c3a34', 6 + rl * 6, G - 38, 1, 4); r('#3c3a34', 6, G - 38, 48, 1);
    r('#cfcebf', 14, G - 58, 2, 24);
    if (S0 && S0.drawFlag) S0.drawFlag(ctx, flag, 16, G - 58, 3, night ? 0.9 : 0, t);
    // 모래주머니
    r(night ? '#4a4638' : '#a39a78', 130, G - 6, 11, 6); r(night ? '#403d31' : '#8f8767', 141, G - 6, 11, 6); r(night ? '#4a4638' : '#a39a78', 136, G - 12, 11, 6);
    // 라라: 3배 크기로, 제자리걸음
    var step = Math.floor(t * 4) % 2, S = window.Scene;
    r('rgba(0,0,0,.25)', 78, G, 30, 2);
    if (S && S.drawHero) S.drawHero(ctx, 70, G - S.LARA_H * 3 - (step ? 1 : 0), 3, look, step, t, night ? 1 : 0);
    if (S && S.paintPet) S.paintPet(ctx, 114, G - S.PET_H * 3, 3, false, petLook(petTab || undefined), look.pet || 'none', t);      // 친구는 라라 곁에
  }
  /*
   * 4.7.6 외형 누르기를 두 번으로 나눴다.
   *   왜: 한 번 누르면 바로 갈아입어서, 구경만 하려다 입은 옷이 바뀌었다.
   *   가진 외형: 처음 누르면 미리 보기(카드에 '한 번 더 누르면 장착', 위에 '장착하기' 단추) → 한 번 더 누르거나 단추를 누르면 입는다.
   *   없는 외형: 전처럼 미리 보기만(다시 누르면 원래대로).
   *   NEW 는 누를 때 지우지 않고, 그 칸(탭)을 떠나거나 상점을 나갈 때 지운다(화면으로 다 본 다음에).
   */
  var petTab = '';      // 4.9.5 친구 옷 칸에서 옷을 입힐 아이의 종류('dog' | 'cat')
  /** 이 외형을 지금 입고 있나(친구 옷은 고른 종류의 아이가). */
  function cosOn(c) { return c.slot === 'pet' ? C.petWearing(state, petTab || C.mainPetKind(state)) === c.id : state.wear[c.slot] === c.id; }
  function wearPick(c) { lookPick = ''; if (C.wearCosmetic(state, c.id, c.slot === 'pet' ? petTab : undefined).ok) { sfx('goal'); Store.save(); applyLaraArt(); renderShop(); } }
  function clickCosmetic(c) {
    if (C.ownsCosmetic(state, c.id)) {
      if (cosOn(c)) { lookPick = ''; renderShop(); return; }
      if (lookPick === c.id) { wearPick(c); return; }
      lookPick = c.id; sfx('tab'); renderShop(); return;
    }
    lookPick = lookPick === c.id ? '' : c.id; sfx('tab'); renderShop();      // 아직 없는 외형: 입혀서 미리 보여 준다(다시 누르면 원래대로)
  }
  /** 그 칸(slot)의 NEW 를 모두 지운다. */
  function seeCosTab(slot) {
    var any = false; C.COSMETICS.forEach(function (c) { if (c.slot === slot && C.seeCosmetic(state, c.id)) any = true; });
    if (any) Store.save();
  }
  /* 4.4.1 뽑기 기계 그림(2판): 구는 빛의 방향으로 네 단계 색 + 성긴 점(디더링)으로 둥글게, 기계는 빛 띠 · 리벳 · 크롬 테두리 */
  var GW = 180, GH = 200, GK = '#16110f';
  var G_RAMP = [['#6c7280', '#9aa1ae', '#c9ced8', '#eef1f6'], ['#1f4a86', '#2f6cc0', '#4f8fd8', '#9cc4f0'], ['#8a5a00', '#c08a00', '#f0b400', '#ffe08a']];
  var G_IVORY = ['#8f897c', '#bdb8aa', '#e2ddcf', '#fbf9f2'], G_RAY = ['#e8e6dc', '#8cc0f0', '#ffd95a'];
  var G_PILE = [[60, 78, 0], [73, 81, 1], [87, 83, 0], [101, 82, 0], [115, 78, 2], [124, 70, 0], [66, 68, 0], [80, 71, 0], [94, 72, 1], [108, 69, 0], [56, 58, 1], [72, 59, 0], [87, 61, 0], [101, 59, 0], [117, 58, 0], [80, 49, 1], [95, 49, 0], [108, 47, 0]];
  var G_BAYER = [[0, 2], [3, 1]];
  function gRand(i) { var x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
  /** 구 하나: 위 반은 등급 색, 아래 반은 상아색. o.rot(반쪽을 돌린다) o.half(-1 위만 · 1 아래만) o.dx o.dy(반쪽을 민다) o.ao(어둡게 0~1) o.crack o.glow */
  function gSphere(R, x, y, r, rar, o) {
    o = o || {}; var ri = Math.ceil(r), ramp = G_RAMP[rar], ao = o.ao || 0, ca = Math.cos(o.rot || 0), sa = Math.sin(o.rot || 0), sz = r > 10 ? 2 : 1;
    if (o.glow) for (var gy = -ri - 4; gy <= ri + 4; gy++) for (var gx = -ri - 4; gx <= ri + 4; gx++) { var dd = Math.sqrt(gx * gx + gy * gy); if (dd > r && dd < r + 4 && ((gx + gy) & 1)) R(x + gx, y + gy, 1, 1, 'rgba(255,217,90,' + (0.5 * o.glow * (1 - (dd - r) / 4)).toFixed(2) + ')'); }
    for (var py = -ri; py <= ri; py++) for (var px2 = -ri; px2 <= ri; px2++) {
      var d2 = px2 * px2 + py * py; if (d2 > r * r) continue;
      if (o.half && (o.half < 0 ? py >= 0 : py < 0)) continue;
      var nz = Math.sqrt(Math.max(0, 1 - d2 / (r * r))), nx = px2 / r, ny = py / r, li = Math.max(0, -0.45 * nx - 0.55 * ny + 0.7 * nz) * (1 - ao * 0.6), edge = d2 > (r - 1) * (r - 1);
      var lv = li + (G_BAYER[(py + 64) & 1][(px2 + 64) & 1] - 1.5) * 0.06, k = lv > 0.92 ? 3 : lv > 0.62 ? 2 : lv > 0.32 ? 1 : 0;
      var col = edge ? GK : py < 0 ? ramp[k] : G_IVORY[k];
      if (!edge && Math.abs(py) <= (r > 10 ? 1 : 0)) col = py < 0 || r <= 10 ? '#3e3e46' : '#8a8a92';
      if (!edge && li > 0.97) col = '#ffffff';
      if (!edge && !o.half && nx > 0.55 && ny > 0.1 && o.rim) col = o.rim;
      var qx = px2, qy = py; if (o.rot) { qx = Math.round(ca * px2 - sa * py); qy = Math.round(sa * px2 + ca * py); }
      R(x + qx + (o.dx || 0), y + qy + (o.dy || 0), o.rot ? sz : 1, o.rot ? sz : 1, col);
    }
    if (o.crack) { var cc = rar ? G_RAY[rar] : '#6a6f78'; for (var c = 0; c < o.crack * 3; c++) { var sx = Math.round((gRand(c + rar * 11) * 2 - 1) * r * 0.85), len = Math.round(r * (0.18 + gRand(c + 5) * 0.25)), dir = c % 2 ? -1 : 1; for (var j = 0; j < len; j++) { R(x + sx + ((j >> 1) % 2 ? 1 : 0), y + dir * (j + 1), 1, 1, cc); if (j === len - 1) R(x + sx, y + dir * (j + 1), 2, 1, '#ffffff'); } } R(x - r + 2, y, r * 2 - 4, 1, cc); }
  }
  function gRoom(R) {
    R(0, 0, GW, GH, '#16171b');
    for (var by = 0; by < 172; by += 10) for (var bx = (by / 10 % 2) * 14 - 14; bx < GW; bx += 28) { R(bx + 1, by + 1, 26, 8, '#1c1d22'); R(bx + 1, by + 1, 26, 1, '#23242a'); if (gRand(bx * 3 + by) > 0.8) R(bx + 6 + Math.round(gRand(bx + by) * 14), by + 4, 3, 1, '#141519'); }
    R(88, 0, 4, 6, '#2a2b30'); R(80, 6, 20, 4, GK); R(81, 6, 18, 3, '#3a3d45'); R(86, 10, 8, 2, '#fff2c0');
    for (var ly = 12; ly < 172; ly++) { var lw = Math.round(6 + (ly - 12) * 0.36); for (var lx = -lw; lx <= lw; lx += 1) if (((lx + ly) & 1) === 0 || Math.abs(lx) < lw * 0.6) R(90 + lx, ly, 1, 1, 'rgba(255,236,190,' + (0.05 * (1 - (ly - 12) / 200) * (1 - Math.abs(lx) / lw * 0.5)).toFixed(3) + ')'); }
    R(0, 172, GW, 28, '#26231f'); R(0, 172, GW, 1, '#4a443c'); for (var fx = 0; fx < GW; fx += 15) R(fx, 172, 1, 28, '#211e1b');
    for (var ry = 0; ry < 10; ry++) R(52, 174 + ry, 76, 1, 'rgba(184,64,46,' + (0.18 - ry * 0.018).toFixed(3) + ')');      // 바닥에 비친 기계
  }
  function gRivet(R, x, y) { R(x, y, 2, 2, '#e4e7ec'); R(x + 1, y + 1, 1, 1, '#7c818b'); }
  function gMachine(R, now, handleA, jig, dropFrac, dim) {
    [[52, 168], [124, 168]].forEach(function (f) { R(f[0], f[1], 4, 5, GK); R(f[0] + 1, f[1], 2, 4, '#9aa0aa'); });
    R(46, 160, 88, 9, GK); R(47, 161, 86, 7, '#2e2f36'); R(47, 161, 86, 1, '#565864'); R(47, 167, 86, 1, '#1c1d22');
    R(50, 98, 80, 63, GK);
    for (var x = 51; x < 129; x++) { var t = (x - 51) / 78, c = t < 0.06 ? '#e8705e' : t < 0.2 ? '#d25a48' : t < 0.82 ? '#b8402e' : t < 0.94 ? '#9a3224' : '#7e2619'; R(x, 99, 1, 61, c); }
    for (var gx = 0; gx < 6; gx++) R(58 + gx, 100 + gx * 9, 1, 8, 'rgba(255,255,255,.12)');      // 빛 띠(비스듬히)
    R(51, 99, 78, 1, '#f08878'); R(51, 158, 78, 2, '#6a1c12');
    R(51, 104, 78, 3, '#d4d6dc'); R(51, 104, 78, 1, '#f6f7f9'); R(51, 106, 78, 1, '#8f939b');
    [[53, 109], [125, 109], [53, 155], [125, 155]].forEach(function (q) { gRivet(R, q[0], q[1]); });
    R(60, 112, 24, 20, GK); R(61, 113, 22, 18, '#b4b9c2'); for (var cy = 0; cy < 18; cy++) R(61, 113 + cy, 2, 1, '#e8ebf0'); R(61, 113, 22, 1, '#eef0f4'); R(61, 130, 22, 1, '#7c818b'); R(71, 116, 4, 11, GK); R(72, 117, 2, 9, '#2a2c32'); R(72, 117, 1, 9, '#5a5e66'); R(65, 128, 14, 1, '#f0b400');
    var hx = 105, hy = 122, hr = 11;
    for (var dy = -hr; dy <= hr; dy++) for (var dx = -hr; dx <= hr; dx++) { var d2 = dx * dx + dy * dy; if (d2 > hr * hr) continue; var e = d2 > (hr - 1) * (hr - 1), li = (-dx - dy) / (hr * 2) + 0.5; R(hx + dx, hy + dy, 1, 1, e ? GK : d2 > (hr - 3) * (hr - 3) ? (li > 0.5 ? '#f2f4f7' : '#8f949d') : (li > 0.7 ? '#e4e7ec' : li > 0.4 ? '#c3c7cf' : '#9aa0aa')); }
    for (var s = -9; s <= 9; s++) { var px3 = hx + Math.round(Math.cos(handleA) * s), py3 = hy + Math.round(Math.sin(handleA) * s); R(px3 - 1, py3 - 1, 3, 3, GK); }
    for (var s2 = -8; s2 <= 8; s2++) { var px4 = hx + Math.round(Math.cos(handleA) * s2), py4 = hy + Math.round(Math.sin(handleA) * s2); R(px4, py4, 1, 1, s2 < -2 ? '#f0705e' : '#c0392b'); }
    R(hx - 2, hy - 2, 5, 5, GK); R(hx - 1, hy - 1, 3, 3, '#6a6f78'); R(hx - 1, hy - 1, 1, 1, '#c3c7cf');
    R(58, 136, 32, 22, GK); R(60, 138, 28, 16, '#0b0b0e'); for (var sh = 0; sh < 5; sh++) R(60, 149 + sh, 28, 1, 'rgba(255,236,190,' + (0.02 * sh).toFixed(2) + ')');
    var fl = dropFrac > 0 && dropFrac < 0.7 ? 3 : 7; R(60, 138, 28, fl, '#7a7f88'); R(60, 138, 28, 1, '#c3c7cf'); R(60, 138 + fl - 1, 28, 1, '#4a4e56');
    R(55, 153, 38, 6, GK); R(56, 154, 36, 4, '#b4b9c2'); R(56, 154, 36, 1, '#eef0f4'); R(56, 157, 36, 1, '#7c818b');
    R(98, 138, 28, 18, GK); R(99, 139, 26, 16, '#f2e8c8'); R(99, 139, 26, 1, '#fffaf0'); R(99, 154, 26, 1, '#c9bc96'); gSphere(R, 106, 146, 4, 1); gSphere(R, 117, 146, 4, 2); R(102, 151, 20, 1, '#d8c89a');
    R(40, 87, 100, 13, GK); for (var cx2 = 41; cx2 < 139; cx2++) { var tt = (cx2 - 41) / 98; R(cx2, 88, 1, 11, tt < 0.15 ? '#f2f4f7' : tt < 0.6 ? '#d4d6dc' : tt < 0.85 ? '#b0b3ba' : '#8f939b'); } R(41, 88, 98, 1, '#ffffff'); R(41, 98, 98, 1, '#6a6d74'); R(41, 93, 98, 1, '#f0b400'); R(41, 94, 98, 1, '#a87c00');
    var gcx = 90, gcy = 52, rx = 44, ry = 39;
    for (var y = -ry - 1; y <= ry; y++) { if (gcy + y > 87) continue; var w = Math.round(rx * Math.sqrt(Math.max(0, 1 - (y * y) / (ry * ry)))); R(gcx - w - 2, gcy + y, w * 2 + 4, 1, GK); for (var ix = -w; ix < w; ix++) { var tt2 = (y + ry) / (ry * 2); R(gcx + ix, gcy + y, 1, 1, tt2 < 0.4 ? '#1e2932' : tt2 < 0.75 ? '#22303a' : '#273642'); } }
    R(89, 56, 3, 31, '#3a4048'); R(89, 56, 1, 31, '#6a7078');
    /* 캡슐은 유리 안에서만 보인다(유리 밖으로 삐져나온 점은 그리지 않는다). 손잡이를 돌리면 가운데를 축으로 맴돈다(jig = 맴도는 세기 0 ~ 1) */
    var Rc = function (x0, y0, w0, h0, c0) { for (var yy = 0; yy < h0; yy++) for (var xx = 0; xx < w0; xx++) { var qx = x0 + xx - gcx, qy = y0 + yy - gcy; if ((qx * qx) / ((rx - 3) * (rx - 3)) + (qy * qy) / ((ry - 3) * (ry - 3)) < 1 && y0 + yy < 86) R(x0 + xx, y0 + yy, 1, 1, c0); } };
    G_PILE.forEach(function (p, i) {
      var x0 = p[0], y0 = p[1];
      if (jig) { var ang = now / 260 * (0.7 + gRand(i) * 0.6) * jig, ox = x0 - 90, oy = (y0 - 62) * 1.2, ca = Math.cos(ang), sa = Math.sin(ang); x0 = 90 + ox * ca - oy * sa; y0 = 62 + (ox * sa + oy * ca) / 1.2; var ex = (x0 - gcx) / (rx - 9), ey = (y0 - gcy) / (ry - 9), e = Math.sqrt(ex * ex + ey * ey); if (e > 1) { x0 = gcx + (x0 - gcx) / e; y0 = gcy + (y0 - gcy) / e; } }
      gSphere(Rc, Math.round(x0), Math.round(y0), 6.5, p[2], { ao: !jig && p[1] > 75 ? 0.5 : !jig && p[1] > 64 ? 0.25 : 0, glow: p[2] === 2 ? 0.5 + 0.5 * Math.sin(now / 300) : 0 });
    });
    for (var y2 = -ry; y2 <= ry; y2++) { if (gcy + y2 > 87) continue; var w2 = Math.round(rx * Math.sqrt(1 - (y2 * y2) / (ry * ry))); R(gcx - w2, gcy + y2, 2, 1, '#a8d0de'); R(gcx + w2 - 2, gcy + y2, 2, 1, '#4a7484'); if (y2 < -ry + 3) R(gcx - w2, gcy + y2, w2 * 2, 1, '#86b4c4'); }
    for (var a = 0; a < 26; a++) { var ang = 2.35 + a * 0.042; R(gcx + Math.round(Math.cos(ang) * (rx - 7)), gcy + Math.round(Math.sin(ang) * (ry - 7)), a < 18 ? 2 : 1, 2, 'rgba(255,255,255,' + (0.75 - a * 0.025).toFixed(2) + ')'); }
    for (var a2 = 0; a2 < 9; a2++) { var ang2 = 2.6 + a2 * 0.05; R(gcx + Math.round(Math.cos(ang2) * (rx - 13)), gcy + Math.round(Math.sin(ang2) * (ry - 13)), 1, 1, 'rgba(255,255,255,.35)'); }
    R(gcx + 20, gcy - 26, 4, 2, 'rgba(255,255,255,.6)'); R(gcx + 25, gcy - 23, 2, 1, 'rgba(255,255,255,.4)');
    for (var cy3 = 0; cy3 < 9; cy3++) { var cw = Math.round(29 * Math.sqrt(1 - Math.pow((8 - cy3) / 9, 2))); R(90 - cw - 1, 6 + cy3, cw * 2 + 2, 1, GK); R(90 - cw, 6 + cy3, cw * 2, 1, cy3 < 2 ? '#f08878' : cy3 < 5 ? '#d25a48' : '#b8402e'); R(90 - cw, 6 + cy3, Math.max(1, Math.round(cw * 0.4)), 1, cy3 < 5 ? '#f08878' : '#d25a48'); }
    R(62, 14, 56, 3, GK); R(63, 14, 54, 2, '#8a2a20'); R(86, 1, 8, 6, GK); R(87, 2, 6, 4, '#f0b400'); R(87, 2, 3, 1, '#ffe08a');
    if (dim) R(0, 0, GW, GH, 'rgba(8,8,12,' + dim.toFixed(2) + ')');
  }
  function gRays(R, x, y, rar, len, spin, alpha) { var n = rar === 2 ? 22 : rar === 1 ? 16 : 12, col = G_RAY[rar]; for (var i = 0; i < n; i++) { var aa = spin + i / n * Math.PI * 2, wid = i % 2 ? 1 : 2; for (var d = 12; d < len; d++) { if ((d + i * 3) % 7 > 4) continue; var f = alpha * (1 - d / len); R(x + Math.round(Math.cos(aa) * d), y + Math.round(Math.sin(aa) * d * 0.92), d < len * 0.5 ? wid : 1, 1, 'rgba(' + parseInt(col.substr(1, 2), 16) + ',' + parseInt(col.substr(3, 2), 16) + ',' + parseInt(col.substr(5, 2), 16) + ',' + f.toFixed(2) + ')'); } } }
  var gHaloCtx = null, gHaloCache = {};      // 빛 무리는 점이 많아서(반지름 90이면 2만 개) 한 번 그린 것을 캔버스로 남겨 두고 붙인다
  function gHalo(R, x, y, r, rar, a) {
    if (gHaloCtx) { r = Math.round(r / 2) * 2; a = Math.round(a * 20) / 20; var hk = r + '_' + rar + '_' + a, hc = gHaloCache[hk];
      if (!hc) { hc = document.createElement('canvas'); hc.width = hc.height = r * 2 + 1; var hg = hc.getContext('2d'), save = gHaloCtx; gHaloCtx = null; gHalo(function (x1, y1, w1, h1, c1) { hg.fillStyle = c1; hg.fillRect(x1, y1, w1, h1); }, r, r, r, rar, a); gHaloCtx = save; gHaloCache[hk] = hc; if (Object.keys(gHaloCache).length > 120) gHaloCache = {}; }
      gHaloCtx.drawImage(hc, Math.round(x - r), Math.round(y - r)); return; } var col = G_RAY[rar], rr = parseInt(col.substr(1, 2), 16), gg = parseInt(col.substr(3, 2), 16), bb = parseInt(col.substr(5, 2), 16); for (var py = -r; py <= r; py++) for (var px = -r; px <= r; px++) { var d = Math.sqrt(px * px + py * py) / r; if (d > 1) continue; var v = (1 - d) * (1 - d) * a, th = G_BAYER[(py + 64) & 1][(px + 64) & 1] / 4; if (v > th * 0.5) R(x + px, y + py, 1, 1, 'rgba(' + rr + ',' + gg + ',' + bb + ',' + Math.min(0.6, v).toFixed(2) + ')'); } }
  function gSpark(R, x, y, col, s) { s = s || 2; R(x, y - s, 1, s * 2 + 1, col); R(x - s, y, s * 2 + 1, 1, col); R(x - 1, y - 1, 3, 3, col); R(x, y, 1, 1, '#ffffff'); }
  function gPedestal(R, x, y, rar) { for (var k = 0; k < 6; k++) { var w = 30 - k; R(x - w, y + k, w * 2, 1, k === 0 ? '#9aa0aa' : k < 3 ? '#5a5e66' : '#3a3d45'); } R(x - 28, y, 56, 1, G_RAY[rar]); }
  /*
   * 4.4.1 뽑기 기계의 흐름. 모드: idle(기계) → turn(손잡이 · 캡슐이 맴돈다) → zoom(1회: 캡슐이 가까이) → open(세 번 눌러 연다) → burst(터짐) → reveal(등장)
   *                                         ↘ fly(10회: 캡슐이 판으로) → grid(하나씩 · 모두 열기) → 다 열면 summary
   *   뽑기 자체(뽑기권 · 보장 · 조각)는 손잡이를 돌리는 순간 core 에서 끝난다. 연출은 그 결과를 보여 줄 뿐이라, 건너뛰거나 창을 닫아도 얻은 것은 같다.
   */
  var gst = { mode: 'idle', at: 0, items: [], taps: 0, tapAt: 0, raf: 0 }, gThumbs = {};
  function gNow() { return Date.now(); }
  function gCos(id) { return C.COSMETICS.filter(function (c) { return c.id === id; })[0]; }
  /** 외형 하나를 그린 작은 캔버스(32×48). 라라에게 입혀 보이고, 깃발과 친구 옷은 그것대로. */
  function gThumb(id) {
    if (gThumbs[id]) return gThumbs[id];
    var c = gCos(id), cv = document.createElement('canvas'); cv.width = 32; cv.height = 48; if (c) { try { drawThumb(cv, c, C.cosmeticLook(state)); } catch (e) { /* 그림이 없어도 된다 */ } }
    return (gThumbs[id] = cv);
  }
  function gMsg(t) { setText($('gacha-msg'), t); }
  function gActs(list) {
    var box = $('gacha-acts'), key = list.map(function (a) { return a[0] + a[2]; }).join('|'); if (box.getAttribute('data-k') === key) return; box.setAttribute('data-k', key); box.textContent = '';
    list.forEach(function (a) { var b = el('button', a[3] || '', a[0]); b.type = 'button'; b.disabled = !!a[2]; b.addEventListener('click', a[1]); box.appendChild(b); });
  }
  function gIdleActs() {
    var t = state.tickets || 0;
    var m = gMany();
    /* 4.7.5 1회 단추는 뽑기권이 없어도 눌린다: 누르면 모자라다고 알려 준다(전에는 그냥 꺼져 있어 왜 안 되는지 몰랐다).
       오른쪽(가진 만큼 뽑기)은 2장 이상일 때만 켜진다. 모자라면 꺼진 채 '최대 뽑기'로만 적는다 */
    var free = C.freePullReady(state, todayStr());      // 4.9.3 하루 무료 1회: 있으면 1회 단추가 '무료 1회'로 바뀐다
    gActs([[free ? '오늘 무료 1회' : '1회 · ' + IC.ticket + '1', function () { if (C.freePullReady(state, todayStr())) { gStart('free'); return; } if ((state.tickets || 0) < 1) { gShort(); return; } gStart(1); }, false, 'y' + (free ? ' can' : '')], [m >= 2 ? m + '회 · ' + IC.ticket + m : '최대 뽑기', function () { gStart(gMany()); }, m < 2, '']]);
    gMsg(IC.ticket + fmt(t) + ' · 전설 보장까지 ' + C.gachaPityLeft(state) + '번');
  }
  /** 4.7.1 오른쪽 단추: 가진 뽑기권만큼 한 번에(10장까지). */
  /** 4.7.5 뽑기권이 모자랄 때: 안내 글과 함께 기계를 한 번 흔든다. */
  function gShort() { gMsg('뽑기권이 부족해요 · 상점에서 간식으로 살 수 있어요'); sfx('tab'); buzz([30, 30, 30]); var box = $('gacha-acts'); if (box) { box.classList.remove('nope'); void box.offsetWidth; box.classList.add('nope'); } }
  function gMany() { return Math.max(0, Math.min(10, Math.floor(state.tickets || 0))); }
  function gOpenMachine() { gst = { mode: 'idle', at: gNow(), items: [], taps: 0, tapAt: 0, raf: 0 }; $('gacha-veil').hidden = false; gIdleActs(); gLoop(); }
  /** 4.4.2 기계 창의 확률표: 등급별 합계, 품목마다 확률(코어의 gachaTable 그대로), 가진 것은 흐리게, 보장까지 남은 횟수. */
  function gOdds() {
    var box = $('gacha-odds'), table = C.gachaTable(), key = table.map(function (t) { return C.ownsCosmetic(state, t.id) ? 1 : 0; }).join('') + C.gachaPityLeft(state);
    if (box.getAttribute('data-k') === key) return; box.setAttribute('data-k', key); box.textContent = '';
    box.appendChild(el('div', 'odds-head', '전설 보장까지 ' + C.gachaPityLeft(state) + '번 · ' + C.GACHA_PITY + '번 안에 전설이 한 번은 나와요'));
    C.RARITIES.forEach(function (rn, ri) {
      var items = table.filter(function (t) { return t.rarity === ri; }); if (!items.length) return;
      box.appendChild(el('div', 'odds-head', rn + ' · 합계 ' + String(Math.round(C.GACHA_ODDS[ri] * 10000) / 100) + '% · ' + items.length + '종'));
      items.forEach(function (t) { var own = C.ownsCosmetic(state, t.id), row = el('div', 'gi' + (own ? ' own' : '')); row.appendChild(el('b', '', t.name + (own ? ' · 있음' : ''))); row.appendChild(el('span', 'num', t.pct.toFixed(2) + '%')); box.appendChild(row); });
    });
    box.appendChild(el('div', 'odds-items', '이미 있는 것이 나오면 조각으로 바뀌어요(일반 ' + C.SHARDS_DUP[0] + ' · 희귀 ' + C.SHARDS_DUP[1] + ' · 전설 ' + C.SHARDS_DUP[2] + '개).'));
  }
  function gClose() { $('gacha-veil').hidden = true; if (gst.raf) cancelAnimationFrame(gst.raf); gst.raf = 0; Store.save(); renderShop(); }
  function gStart(n) {
    var free = n === 'free'; if (free) n = 1;
    var r = free ? C.pullGachaFree(state, todayStr()) : n === 1 ? C.pullGacha(state) : C.pullGachaMany(state, n); if (!r.ok) return;
    var list = n === 1 ? [r] : r.list;
    list.forEach(function (x) { log('뽑기: ' + C.RARITIES[x.rarity] + ' · ' + x.name + (x.dup ? ' (이미 있어서 조각 ' + x.shards + '개)' : '') + '.', x.rarity ? 'good' : ''); });
    gst = { mode: 'turn', at: gNow(), n: n, items: list.map(function (x) { return { r: x, open: 0, openAt: 0 }; }), taps: 0, tapAt: 0, raf: gst.raf };
    Store.save(); sfx('gturn'); gActs([['건너뛰기', gSkip, false, '']]); gMsg(n === 1 ? '손잡이를 돌려요' : n + '번 돌려요');
  }
  /** 건너뛰기: 1회는 바로 등장으로, 10회는 모두 연 판으로. */
  function gSkip() {
    if (gst.mode === 'turn' || gst.mode === 'zoom' || gst.mode === 'open' || gst.mode === 'burst') { if (gst.n === 1) { gst.items[0].open = 1; gReveal(); } else { gst.items.forEach(function (it) { it.open = 1; }); gGridDone(); } }
    else if (gst.mode === 'fly' || gst.mode === 'grid') { gst.items.forEach(function (it) { it.open = 1; }); gGridDone(); }
  }
  function gReveal() {
    var r = gst.items[0].r; gst.mode = 'reveal'; gst.at = gNow(); gGet(r.rarity); if (r.rarity === 2) buzz([30, 40, 30]);
    gMsg(C.RARITIES[r.rarity] + ' · ' + r.name + (r.dup ? ' · 이미 있어요 · 조각 +' + r.shards : ' · NEW') + (r.pity ? ' · 보장' : ''));
    var can = C.ownsCosmetic(state, r.id);
    gActs([['입어 보기', function () { if (C.wearCosmetic(state, r.id).ok) { sfx('tab'); applyLaraArt(); Store.save(); gMsg(r.name + ' 입었어요'); } }, !can, ''], ['다시 뽑기', function () { if ((state.tickets || 0) < 1) { gShort(); return; } gStart(1); }, false, 'y']]);
  }
  /** 4.6.0 뽑은 것이 나올 때: 녹음한 '얻음' 소리(없으면 예전 소리). 전설은 화음을 함께 낸다. */
  function gGet(rar) { var ok = false; try { ok = !!(window.Sound && window.Sound.sample && window.Sound.sample('item')); } catch (e) { ok = false; } if (!ok || rar === 2) sfx('gopen' + rar); }
  function gGridDone() {
    if (gst.sndFor !== gst.items) { gst.sndFor = gst.items; gGet(gst.items.reduce(function (m, it) { return Math.max(m, it.r.rarity); }, 0)); }      // 10개를 다 열면 한 번(더 눌러도 다시 울리지 않는다)
    gst.mode = 'grid'; var best = 0, news = 0, sh = 0; gst.items.forEach(function (it) { best = Math.max(best, it.r.rarity); if (!it.r.dup) news++; sh += it.r.shards || 0; });
    gMsg('새 외형 ' + news + '개' + (sh ? ' · 조각 +' + sh : '') + (best === 2 ? ' · 전설!' : ''));
    var m2 = gMany(); gActs([[m2 >= 2 ? m2 + '회 더' : '최대 뽑기', function () { gStart(gMany()); }, m2 < 2, 'y']]);
  }
  function gCell(i) { return [22 + (i % 5) * 34, 64 + Math.floor(i / 5) * 70]; }
  function gTap(x, y) {
    var now = gNow();
    if (gst.mode === 'idle') return;
    if (gst.mode === 'turn' || gst.mode === 'zoom' || gst.mode === 'fly') { gst.at -= 5000; return; }      // 기다리는 장면은 눌러서 넘긴다
    if (gst.mode === 'open') { gst.taps++; gst.tapAt = now; sfx(gst.taps >= 3 ? 'gcrack' : 'gtap'); buzz(8); if (gst.taps >= 3) { gst.mode = 'burst'; gst.at = now; gGet(gst.items[0].r.rarity); } return; }
    if (gst.mode === 'burst') { gst.items[0].open = 1; gReveal(); return; }
    if (gst.mode === 'grid') { gst.items.forEach(function (it, i) { var c = gCell(i); if (!it.open && Math.abs(x - c[0]) < 16 && Math.abs(y - c[1]) < 28) { it.open = 1; it.openAt = now; sfx('gopen' + it.r.rarity); } }); if (gst.items.every(function (it) { return it.open; })) gGridDone(); }
  }
  function gOpenAll() { var now = gNow(), k = 0; gst.items.forEach(function (it) { if (!it.open) { it.open = 1; it.openAt = now + (k++) * 120; } }); sfx('gopen0'); setTimeout(gGridDone, k * 120 + 200); }
  function gDraw() {
    var cv = $('gacha-cv'); if (!cv) return; var g = cv.getContext('2d'); g.imageSmoothingEnabled = false;
    var R = function (x, y, w, h, c) { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), w, h); };
    var now = gNow(), e = (now - gst.at) / 1000, m = gst.mode, it0 = gst.items[0];
    gHaloCtx = g;
    gRoom(R);
    if (m === 'idle') { gMachine(R, now, -0.5, 0, 0, 0); return; }
    if (m === 'turn') {
      var T = gst.n === 1 ? 1.1 : 1.6, p = Math.min(1, e / T);
      gMachine(R, now, -0.5 + p * Math.PI * 2 * (gst.n === 1 ? 1 : 2), Math.sin(p * Math.PI), p > 0.6 ? (p - 0.6) / 0.4 : 0, 0);
      if (gst.n === 1 && p > 0.65) { var q = (p - 0.65) / 0.35; gSphere(R, 74, 140 + Math.round(q * 8) - Math.round(Math.abs(Math.sin(q * 6)) * 3 * (1 - q)), 6.5, it0.r.rarity); }
      if (p >= 1) { if (gst.n === 1) { gst.mode = 'zoom'; gst.at = now; sfx('gdrop'); } else { gst.mode = 'fly'; gst.at = now; sfx('gdrop'); } }
      return;
    }
    if (m === 'zoom') { var z = Math.min(1, e / 0.4), ez = 1 - Math.pow(1 - z, 3); gMachine(R, now, -0.5, 0, 1, 0.75 * ez); gSphere(R, 74 + (90 - 74) * ez, 148 + (96 - 148) * ez, 6.5 + (30 - 6.5) * ez, it0.r.rarity, { glow: it0.r.rarity === 2 ? ez : 0 }); if (z >= 1) { gst.mode = 'open'; gst.at = now; gMsg('캡슐을 눌러서 열어요'); gActs([['건너뛰기', gSkip, false, '']]); } return; }
    if (m === 'open') {
      gMachine(R, now, -0.5, 0, 1, 0.75); var w = Math.max(0, 1 - (now - gst.tapAt) / 300), sh = Math.round(Math.sin((now - gst.tapAt) / 30) * 4 * w), rar = it0.r.rarity;
      if (gst.taps) gHalo(R, 90, 96, 40 + gst.taps * 8, rar, 0.18 * gst.taps);
      gSphere(R, 90 + sh, 96 - Math.round(w * 3), 30, rar, { crack: gst.taps, glow: rar === 2 ? 1 : 0 });
      for (var k2 = 0; k2 < 3; k2++) { R(76 + k2 * 10, 140, 6, 6, GK); R(77 + k2 * 10, 141, 4, 4, k2 < gst.taps ? G_RAY[rar] : '#3a3a40'); }      // 몇 번 남았는지
      return;
    }
    if (m === 'burst') {
      var rb = it0.r.rarity, b = Math.min(1, e / (rb === 2 ? 1.3 : 0.75)), eb = 1 - Math.pow(1 - b, 2);
      /* 4.9.4 전설은 터지는 순간을 길게: 화면이 흔들리고 금빛이 두 번 번쩍인다(뽑은 맛) */
      var shk = rb === 2 && b < 0.5 ? Math.round(Math.sin(e * 70) * 3 * (1 - b * 2)) : 0; if (shk) g.setTransform(1, 0, 0, 1, shk, 0);
      gMachine(R, now, -0.5, 0, 1, 0.85); gHalo(R, 90, 96, 40 + Math.round(eb * 50), rb, 0.9 * (1 - b * 0.4)); gRays(R, 90, 96, rb, 40 + eb * 60, b * 1.2, 1 - b * 0.3);
      for (var a = 0; a < 72; a++) { var an = a / 72 * Math.PI * 2, rr = 14 + eb * 60; if (a % 2) R(90 + Math.cos(an) * rr, 96 + Math.sin(an) * rr * 0.9, 1, 1, 'rgba(255,240,200,' + (0.9 * (1 - b)).toFixed(2) + ')'); }      // 퍼지는 빛의 고리
      gSphere(R, 90, 96, 30, rb, { half: -1, rot: -0.9 * eb, dx: -Math.round(30 * eb), dy: -Math.round(34 * eb) }); gSphere(R, 90, 96, 30, rb, { half: 1, rot: 0.6 * eb, dx: Math.round(22 * eb), dy: Math.round(30 * eb) });
      for (var i = 0; i < 46; i++) { var aa = gRand(i) * 6.28, d = (20 + gRand(i + 9) * 62) * eb, s = i % 5 ? 1 : 2; R(90 + Math.cos(aa) * d, 96 + Math.sin(aa) * d - b * 10, s, s, i % 4 ? G_RAY[rb] : '#ffffff'); }
      if (b < 0.35) R(0, 0, GW, GH, 'rgba(255,248,225,' + (0.6 * (1 - b / 0.35)).toFixed(2) + ')');
      if (rb === 2 && b > 0.55 && b < 0.75) R(0, 0, GW, GH, 'rgba(255,217,90,' + (0.55 * (1 - Math.abs(b - 0.65) / 0.1)).toFixed(2) + ')');      // 두 번째 금빛
      if (shk) g.setTransform(1, 0, 0, 1, 0, 0);
      if (b >= 1) { it0.open = 1; gReveal(); }
      return;
    }
    if (m === 'reveal') {
      var rv = it0.r.rarity, ev = Math.min(1, e / 0.5); R(0, 0, GW, GH, 'rgba(8,8,12,.7)'); gHalo(R, 90, 110, 60 + rv * 6, rv, 0.35 + rv * 0.1); if (rv) gRays(R, 90, 110, rv, 92, now / 2500, 0.45);
      if (rv === 2) for (var cf = 0; cf < 26; cf++) { var cy = ((now / 1000 * (18 + gRand(cf) * 22) + gRand(cf + 3) * GH) % (GH + 10)) - 5, cx = 8 + gRand(cf + 7) * 164 + Math.sin(now / 500 + cf) * 4; R(cx, cy, cf % 3 ? 2 : 1, cf % 3 ? 1 : 2, cf % 4 ? '#ffd95a' : '#fff8c8'); }      // 4.9.4 전설: 금빛 종이 가루가 내린다
      gPedestal(R, 90, 168, rv);
      /* 4.9.4 튀어나오듯 커졌다가 자리 잡는다(조금 넘쳤다 돌아오는 곡선). 전설은 더 크게 */
      var pop = ev < 1 ? 1 + 0.18 * Math.sin(ev * Math.PI) - 0.18 * (1 - ev) : 1, tc = gThumb(it0.r.id), k = (rv === 2 ? 2.5 : 2) * pop, ww = Math.round(32 * k), hh = Math.round(48 * k);
      g.drawImage(tc, Math.round(90 - ww / 2), 168 - hh, ww, hh);
      gBanner(g, rv, !it0.r.dup, now, ev);
      for (var sp = 0; sp < (rv === 2 ? 7 : rv ? 4 : 2); sp++) { var tw = (now / 400 + sp * 0.37) % 1; if (tw < 0.6) gSpark(R, 20 + Math.round(gRand(sp) * 140), 18 + Math.round(gRand(sp + 4) * 120), G_RAY[rv], tw < 0.3 ? 2 : 1); }
      return;
    }
    if (m === 'fly' || m === 'grid') {
      var dimv = m === 'fly' ? Math.min(0.75, e) : 0.75; gMachine(R, now, -0.5, 0, 1, dimv);
      gst.items.forEach(function (it, i) {
        var c = gCell(i), r = it.r.rarity;
        if (m === 'fly') { var f = Math.max(0, Math.min(1, (e - i * 0.08) / 0.45)), ef = 1 - Math.pow(1 - f, 3); if (f <= 0) return; gSphere(R, 74 + (c[0] - 74) * ef, 148 + (c[1] - 148) * ef - Math.sin(f * Math.PI) * 30, 6.5 + 5.5 * ef, r); return; }
        if (!it.open || now < it.openAt) { gSphere(R, c[0], c[1] + Math.round(Math.sin(now / 400 + i) * 1), 12, r, { glow: r === 2 ? 0.6 + 0.4 * Math.sin(now / 250) : 0 }); return; }
        var o = Math.min(1, (now - it.openAt) / 350);
        R(c[0] - 15, c[1] - 28, 30, 56, GK); R(c[0] - 14, c[1] - 27, 28, 54, '#202127'); R(c[0] - 14, c[1] - 27, 28, 2, G_RAY[r]); if (r) gHalo(R, c[0], c[1], 14, r, 0.3);
        g.drawImage(gThumb(it.r.id), c[0] - 16, c[1] - 22, 32, 48); if (it.r.dup) R(c[0] - 14, c[1] + 22, 28, 5, '#4a4a50'); else { R(c[0] + 8, c[1] - 24, 5, 5, GK); R(c[0] + 9, c[1] - 23, 3, 3, '#7fe07a'); }
        if (o < 1) { R(c[0] - 15, c[1] - 28, 30, 56, 'rgba(255,248,225,' + (0.8 * (1 - o)).toFixed(2) + ')'); }
      });
      if (m === 'fly' && e > 0.08 * 9 + 0.5) { gst.mode = 'grid'; gst.at = now; gMsg('캡슐을 눌러서 열어요'); gActs([['모두 열기', gOpenAll, false, 'y'], ['건너뛰기', gSkip, false, '']]); }
    }
  }
  /** 4.9.4 등급 띠: 위쪽에 등급 이름을 크게(희귀 파랑 · 전설 금빛, 전설은 글자가 반짝인다). 새 외형이면 NEW 도장. */
  function gBanner(g, rv, isNew, now, ev) {
    try {
      var name = C.RARITIES[rv], col = rv === 2 ? (Math.floor(now / 180) % 2 ? '#fff8c8' : '#ffd95a') : rv ? '#8fc3ff' : '#d8d6cc', y = 30 - Math.round((1 - ev) * 12);
      g.save(); g.globalAlpha = Math.min(1, ev * 1.5); g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = '700 ' + (rv === 2 ? 20 : 16) + "px 'IBM Plex Sans KR', 'Apple SD Gothic Neo', sans-serif";
      if (rv) { g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(30, y - 13, 120, 26); g.fillStyle = col; g.fillRect(30, y - 13, 120, 2); g.fillRect(30, y + 11, 120, 2); }
      g.lineWidth = 3; g.strokeStyle = '#16110f'; g.strokeText((rv === 2 ? '★ ' : '') + name + (rv === 2 ? ' ★' : ''), 90, y); g.fillStyle = col; g.fillText((rv === 2 ? '★ ' : '') + name + (rv === 2 ? ' ★' : ''), 90, y);
      if (isNew) { g.font = "700 11px 'IBM Plex Sans KR', sans-serif"; g.translate(150, 62); g.rotate(-0.25); g.fillStyle = '#e0392b'; g.fillRect(-17, -8, 34, 16); g.fillStyle = '#ffffff'; g.fillText('NEW', 0, 1); }
      g.restore();
    } catch (e) { /* 글자를 못 그려도 뽑기는 된다 */ }
  }
  function gLoop() { if ($('gacha-veil').hidden) { gst.raf = 0; return; } gDraw(); gst.raf = requestAnimationFrame(gLoop); }
  function doPull() {
    var r = C.pullGacha(state);
    if (!r.ok) return;
    var rn = C.RARITIES[r.rarity];
    log('뽑기: ' + rn + ' · ' + r.name + (r.dup ? ' (이미 있어서 조각 ' + r.shards + '개)' : '') + '.', r.rarity ? 'good' : '');
    sfx(r.rarity === 2 ? 'goal' : 'buy'); if (r.rarity === 2) { buzz([30, 40, 30]); if (fxShow) fxShow('전설', r.name + (r.dup ? ' · 조각 +' + r.shards : ''), 1, -1, -1); }      // 전설은 화면 효과와 함께
    setText($('gacha-result'), rn + ' · ' + r.name + (r.dup ? ' · 이미 있어요 · 조각 +' + r.shards : ' · 새 외형!') + (r.pity ? ' · 보장' : ''));
    $('gacha-result').className = 'gacha-result r' + r.rarity; void $('gacha-result').offsetWidth; $('gacha-result').classList.add('gacha-in');      // 'pop'·'show' 는 다른 곳(떠오르는 숫자, 알림)에서 쓰는 이름이라 피한다
    Store.save(); renderShop();
  }
  function askStage(d, hard) {
    if (home || C.stageBlock(state, d.id, hard)) return;
    confirmBox((d.boss ? '보스 · ' : '원정 · ') + d.name + (hard ? ' · 하드' : ''), '규칙 · ' + (C.stageRuleTexts(d, hard).join(', ') || '없음') + '\n목표 · ' + C.stageGoalText(d, hard, C.stageGoalIndex(state, d.id)) + '\n제한 시간 · ' + clock(d.limit) + '\n\n도중에 창을 닫으면 원정은 사라져요.', '그만둔다', '출발한다', function () { enterStage(d, hard); });
  }
  function enterStage(d, hard) {
    if (home) return;
    var st = C.createStage(state, d.id, hard, Date.now());
    if (!st) return;
    Store.save();      // 본 게임을 지금 시각으로 저장해 둔다: 도중에 창이 닫혀도 여기서부터 정산된다
    home = state; stageEnter = Date.now(); state = st;
    $('hub').hidden = true; tab = 'z0'; pane = 'play'; perkShown = '';
    log('원정 〈' + d.name + '〉에 나섰다. ' + C.stageGoalText(d, hard, C.stageGoalIndex(home, d.id)) + '.', 'good');
    sfx('relocate'); if (fxShow) fxShow('원정', d.name + (hard ? ' · 하드' : ''), 1, 0, -1);
    goTo('manage'); render();
  }
  /** 스테이지를 끝내고 본 게임으로 돌아간다. giveUp 이면 결과를 적지 않는다. */
  function endStage(giveUp) {
    if (!home) return;
    var st = state, def = C.stageDef(st), res = C.finishStage(home, st);      // 3.0.2: 포기해도 간 만큼의 기록과 구간 간식은 남는다
    var away = Math.max(0, (Date.now() - stageEnter) / 1000);
    state = home; home = null;
    var rep = C.applyOffline(state, away);      // 스테이지를 하는 동안 본 게임은 자리 비움처럼 돌았다
    tab = 'z' + state.zone; perkShown = '';
    if (res.won) {
      var gotText = res.got.map(function (k) { return MARK_NAME[k]; }).join(', ');
      log('원정 〈' + def.name + '〉 클리어. ' + clock(res.seconds) + '.' + (gotText ? ' 새 별: ' + gotText + '. 간식 ' + res.treats + '개.' : '') + (res.badge ? ' 지역 휘장을 받았다.' : ''), 'good');
      toast('원정 클리어 · ' + def.name + (gotText ? ' · ' + gotText : '') + (res.treats ? ' · 간식 +' + res.treats : '')); sfx('goal');
      if (res.tickets) log('뽑기권 ' + res.tickets + '장을 받았다.', 'good');
      if (res.flags && res.flags.length) { log(res.flags.join(', ') + (C.hasBatchim(res.flags[res.flags.length - 1]) ? '을' : '를') + ' 받았다. 옷장에서 달 수 있다.', 'good'); toast('새 깃발 · ' + res.flags.join(', ')); }
      if (fxShow) fxShow('클리어', def.name + (res.badge ? ' · 지역 휘장' : gotText ? ' · ' + gotText : ''), 1, -1, -1);
    } else {
      // 3.0.2: 실패해도 흔적이 남는다. 어디까지 갔는지, 왜 못 끝냈는지, 무엇을 받았는지, 다음에는 무엇이 달라지는지
      var pctText = Math.floor((res.pct || 0) * 100) + '%', whyText = res.why === 'breach' ? '방어 실패 ' + res.breaches + '번' : '시간이 모자랐어요';
      var extra = (res.record && res.pct > 0 ? ' 최고 기록.' : '') + (res.stepTreats ? ' 간식 ' + res.stepTreats + '개.' : '');
      log('원정 〈' + def.name + '〉' + (res.why === 'quit' ? '에서 돌아왔다. 목표의 ' + pctText + '까지 갔다.' : ' 실패. ' + (res.why === 'breach' ? '방어 실패가 ' + res.breaches + '번 있었다.' : '시간이 다 됐다.') + ' 목표의 ' + pctText + '까지 갔다.') + extra, res.why === 'quit' ? '' : 'bad');
      if (res.why !== 'quit') {
        toast('원정 실패 · ' + whyText + ' · 목표의 ' + pctText + (res.record ? ' · 최고 기록' : '') + (res.stepTreats ? ' · 간식 +' + res.stepTreats : ''));
        if (res.retry > 0 && !st.stage.hard) toast('다시 도전하면 시작 물자 +' + fmt(res.retry));
        sfx('breached'); if (fxShow) fxShow('원정 실패', def.name + ' · ' + pctText + (res.record ? ' · 최고 기록' : ''), -1, -1, -1);
      } else if (res.stepTreats) toast('원정 · 목표의 ' + pctText + ' · 간식 +' + res.stepTreats);
    }
    if (rep && rep.gain > 0) log('그동안 거점은 물자 ' + fmt(rep.gain) + '을 벌었다.', '');
    Store.save(); Cloud.flush();
    var nb = document.querySelector('[data-mview-set="base"]'); if (nb) nb.click();      // 상황 화면으로
    render();
  }
  /** 스테이지 중에 화면 맨 위를 덮는 띠: 목표, 남은 시간, 그만두기. */
  function renderStageBar() {
    var bar = $('stage-bar'), stt = home ? C.stageStatus(state) : null;
    bar.hidden = !stt; document.body.classList.toggle('in-stage', !!stt);
    if (!stt) return;
    setText($('stage-bar-name'), stt.def.name + (stt.hard ? ' · 하드' : ''));
    var goalWord = { earn: '물자', build: '시설', nights: '막은 밤', sweep: '수색' }[stt.goal] || '';      // 한 줄에 들어가게 목표는 낱말 하나로
    setText($('stage-bar-goal'), goalWord + ' ' + (stt.goal === 'earn' ? fmt(stt.value) : Math.floor(stt.value)) + ' / ' + (stt.goal === 'earn' ? fmt(stt.need) : stt.need));
    setText($('stage-bar-time'), clock(stt.left));
    $('stage-bar-time').classList.toggle('low', stt.left <= 60);
    $('stage-bar-fill').style.width = Math.min(100, stt.value / stt.need * 100).toFixed(1) + '%';
  }
  function clickChallenge(d) {
    if (C.activeChallenge(state) && state.challenge.id === d.id) {
      confirmBox('도전 포기', '〈' + d.name + '〉 도전을 포기해요. 조건이 풀리고 회차는 그대로 이어져요. 이번 회차에는 다시 켤 수 없고, 연속 성공이 끊겨요.', '계속한다', '포기한다', function () {
        var q = C.quitChallenge(state);
        if (q.ok) { log('도전 〈' + q.name + '〉을 포기했다.', ''); Store.save(); render(); }
      });
      return;
    }
    if (C.challengeBlock(state, d.id)) return;
    confirmBox('도전 〈' + d.name + '〉', d.rule + '. 목표는 ' + C.challengeGoalText(d) + '이에요. 보상은 ' + d.perk.text + '예요. 한 회차에 도전은 한 번만 켤 수 있어요.', '그만둔다', '도전한다', function () {
      var s = C.startChallenge(state, d.id);
      if (s.ok) { log('도전 〈' + d.name + '〉을 시작했다. ' + d.rule.replace('없어요', '없다').replace('해요', '한다').replace('돼요', '된다').replace('와요', '온다').replace('이에요', '이다').replace('가요', '간다') + '.', 'good'); sfx('relocate'); $('hub').hidden = true; if (fxShow) fxShow('도전', d.name + ' · ' + C.challengeGoalText(d), 1, -1, -1); Store.save(); render(); }
    });
  }
  function buy(result, sound) { if (result && result.ok) { sfx(sound || 'buy'); render(); } }
  /*
   * 패치노트: 버전마다 한 줄(버전, 날짜, 제목)만 보이고, 누르면 내용이 펼쳐진다.
   * 맨 위(최신 버전)는 처음부터 펼쳐져 있고 버전 옆에 노란 NEW 딱지가 붙는다.
   */
  function buildNotes() {
    if (!PATCH_NOTES.length) $('notes').appendChild(el('p', 'hint', '패치노트를 불러오지 못했다.'));
    PATCH_NOTES.forEach(function (n, i) {
      var box = el('div', 'note' + (i === 0 ? ' note-now open' : '')), head = el('button', 'note-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', i === 0 ? 'true' : 'false');
      var ver = el('span', 'note-ver', n.ver);
      if (i === 0) ver.appendChild(el('b', 'note-new', 'NEW'));
      head.appendChild(ver);
      head.appendChild(el('span', 'note-title', n.title));
      head.appendChild(el('span', 'note-date', (n.at || n.date).slice(0, 10)));
      box.appendChild(head);
      var ul = el('ul');
      n.items.forEach(function (text) { ul.appendChild(el('li', '', text)); });
      box.appendChild(ul);
      head.addEventListener('click', function () {
        var open = !box.classList.contains('open');
        box.classList.toggle('open', open);
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      $('notes').appendChild(box);
    });
    setText($('notes-current'), PATCH_NOTES.length ? '현재 ' + PATCH_NOTES[0].ver : '');
  }

  /* ---------- 업적 ---------- */
  /*
   * 업적 화면: 공통과 구역마다 탭이 있고, 고른 묶음의 업적을 쉬운 것부터 보여 준다.
   *   달성한 것은 노란 표시, 아직인 것은 진행 막대와 '지금 / 목표'. 머리줄에는 달성 수와 지금의 생산 보너스.
   */
  var achTab = 'all', achShown = '';
  var ACH_GROUPS = [['all', '공통'], ['z1', '1구역'], ['z2', '2구역'], ['z3', '3구역'], ['z4', '4구역'], ['z5', '5구역'], ['z6', '6구역'], ['z7', '7구역']];
  var TIER_NAMES = ['', '쉬움', '반복', '어려움', '아주 어려움'];
  function renderAch() {
    var list = C.ACHIEVEMENTS.filter(function (a) { return a.group === achTab; });
    var prog = list.map(function (a) { return C.achProgress(state, a); });
    var key = achTab + '|' + Math.max(state.zone, state.bestZone || 0) + '|' + prog.map(function (p) { return (p.done ? 'd' : '') + Math.floor(p.value / p.need * 50); }).join(',');
    if (key === achShown) return;
    achShown = key;
    var total = C.achCount(state);
    setText($('ach-count'), total + ' / ' + C.ACHIEVEMENTS.length + ' · 생산 +' + (total * C.ACH_BONUS * 100).toFixed(1).replace('.0', '') + '%');
    var tabs = $('ach-tabs'), box = $('ach');
    tabs.textContent = ''; box.textContent = '';
    ACH_GROUPS.forEach(function (g) {
      var all = C.ACHIEVEMENTS.filter(function (a) { return a.group === g[0]; }), got = all.filter(function (a) { return state.ach[a.id]; }).length;
      var b = el('button', '', g[1] + ' ' + got + '/' + all.length);
      b.type = 'button'; b.setAttribute('aria-pressed', g[0] === achTab ? 'true' : 'false');
      b.addEventListener('click', function () { achTab = g[0]; renderAch(); });
      tabs.appendChild(b);
    });
    // 아직인 것을 위로, 그 안에서는 쉬운 것부터. 달성한 것은 아래에 모은다
    var order = list.map(function (a, i) { return i; }).sort(function (x, y) { return (prog[x].done - prog[y].done) || (list[x].tier - list[y].tier) || (x - y); });
    order.forEach(function (i) {
      var a = list[i], p = prog[i], card = el('div', 'ach-card tier' + a.tier + (p.done ? ' done' : '')), head = el('div', 'ach-head');
      // 아직 가 보지 못한 구역의 업적은 이름과 조건을 가린다(1.2.4): 뒤 구역에서 무엇을 하는지 미리 알려 주지 않는다. 한 번이라도 가 본 구역은 철수해도 보인다
      var zoneNo = /^z\d$/.test(a.group) ? Number(a.group.slice(1)) : 0;
      if (zoneNo && !p.done && Math.max(state.zone, state.bestZone || 0) < zoneNo - 1) {
        card.className = 'ach-card hidden-ach';
        head.appendChild(el('b', '', '???')); head.appendChild(el('span', 'ach-tier', TIER_NAMES[a.tier]));
        card.appendChild(head); card.appendChild(el('p', '', zoneNo + '구역을 열면 보여요.'));
        box.appendChild(card);
        return;
      }
      head.appendChild(el('b', '', a.name)); head.appendChild(el('span', 'ach-tier', p.done ? '달성' + (p.at ? ' · ' + dayText(p.at) : '') : TIER_NAMES[a.tier] + (p.retreats ? ' · 철수 ' + p.retreats + '번 뒤' : '')));      // 달성한 날짜(적어 둔 것만)
      card.appendChild(head); card.appendChild(el('p', '', a.text));
      if (p.locked) card.appendChild(el('p', 'ach-lock', '철수를 ' + p.retreats + '번 한 뒤에 달성할 수 있어요(현재 ' + state.retreats + '번).'));
      if (!p.done) {
        var bar = el('div', 'autobar');
        fill(bar, p.value / p.need);
        card.appendChild(bar);
        card.appendChild(el('span', 'label num', (a.need >= 1e4 ? fmt(p.value) + ' / ' + fmt(p.need) : Math.floor(p.value) + ' / ' + a.need)));
      }
      box.appendChild(card);
    });
  }

  /** 시각(ms)을 '2026.11.17' 꼴의 날짜로. 잘못된 값이면 빈 글. */
  function dayText(ms) {
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + ('0' + d.getDate()).slice(-2);
  }

  /* ---------- 도감 ---------- */
  /*
   * 도감: 동물 친구(만난 아이만 모습이 보인다), 좀비, 방어 수단. 기록 화면의 '도감' 탭에서 본다.
   *   그림은 도트를 SVG 로 옮긴다(pixSvg). 좀비는 도트 화면의 그림(Scene.zombieFrames)을 그대로 쓴다.
   */
  var ZOMBIE_PAL = { g: '#7da35a', x: '#17180f', c: '#5a5f6a', d: '#3a3f4a', h: '#3a2a22' };
  var ZOMBIE_DEX = [
    { id: 'walker', name: '배회자', text: '가장 흔해요. 느리지만 끝없이 와요.' },
    { id: 'hair', name: '긴 머리', text: '머리카락에 얼굴이 가려져 있어요. 조금 느려요.' },
    { id: 'runner', name: '달리는 것', text: '몸을 숙이고 뛰어와요. 가장 빨라요.' },
    { id: 'brute', name: '덩치', text: '어깨가 넓고 한 발을 더 버텨요.' },
    { id: 'boss', name: '변이체', text: '몇 밤에 한 번 무리를 이끌고 와요. 여러 발을 맞아야 쓰러져요.', frames: 'walker', big: true }
  ];
  var LEAD_TEXT = { wire: '무리를 느리게 해요. 주역으로 나오지는 않아요.', tower: '주역일 때: 저격 한 발.', turret: '주역일 때: 세 발 연사.',
    flame: '주역일 때: 불길을 깔아 가까운 좀비를 모두 태워요.', emp: '주역일 때: 번개가 셋까지 옮겨 붙어요.', rail: '주역일 때: 화면 끝까지 꿰뚫어요.' };
  /** 도트 그림(글자 줄)을 SVG 로. pal 에 없는 글자는 비운다. */
  function pixSvg(rowsPix, pal, cls) {
    var h = rowsPix.length, w = 0;
    rowsPix.forEach(function (r) { w = Math.max(w, r.length); });
    var svg = svgEl('svg', { viewBox: '0 0 ' + w + ' ' + h, 'class': 'pix ' + (cls || ''), 'aria-hidden': 'true' });
    rowsPix.forEach(function (row, y) {
      for (var x = 0; x < row.length; x++) if (pal[row[x]]) svg.appendChild(svgEl('rect', { x: x, y: y, width: 1, height: 1, fill: pal[row[x]] }));
    });
    return svg;
  }
  /* 방어 수단의 도트 그림(12×12). k 어두운 쇠, s 쇠, l 밝은 쇠, w 나무, y 노랑, r 빨강, o 주황, c 번개, b 파랑 */
  var WALL_PAL = { k: '#2a2c24', s: '#8d949e', l: '#cfd3d8', w: '#8a5a34', y: '#f0b400', r: '#e0392b', o: '#e0602b', c: '#7fe0f0', b: '#3f6f8f' };
  var WALL_PAL_OFF = { k: '#4a4b40', s: '#4a4b40', l: '#55564a', w: '#4a4b40', y: '#55564a', r: '#4a4b40', o: '#4a4b40', c: '#55564a', b: '#4a4b40' };
  var WALL_PIX = {
    wire:   ['............', 'w....w....w.', 'wl..lwl..lw.', 'w.ll.w.ll.w.', 'wl..lwl..lw.', 'w.ll.w.ll.w.', 'wl..lwl..lw.', 'w.ll.w.ll.w.', 'w....w....w.', 'w....w....w.', 'w....w....w.', 'w....w....w.'],
    tower:  ['..wwwwwwww..', '.wwwwwwwwww.', '..k......k..', '..kyyyyyyk..', '..ssssssss..', '..ssssssss..', '....w..w....', '....wwww....', '....w..w....', '....wwww....', '....w..w....', '...ww..ww...'],
    turret: ['............', '............', '..yyyyyy....', '..ssssssllll', '..ssrsss....', '..ssssssllll', '..ssssss....', '...kkkk.....', '...kkkk.....', '..kkkkkk....', '.kkkkkkkk...', '.kkkkkkkk...'],
    flame:  ['.......o....', '......oo..o.', '.....oyo.oo.', '....oyyooyo.', '....oyyyyyo.', '.....oyyyo..', 'rr....ooo...', 'rr..........', 'yyssssssk...', 'rr....ssk...', 'rr..........', 'rr..........'],
    emp:    ['.cc......cc.', '.cc..c...cc.', '.kk.c.c..kk.', 'owwo..c.owwo', '.kk....c.kk.', 'owwo.c..owwo', '.kk.c....kk.', 'owwo.c..owwo', '.kk......kk.', '.kk......kk.', '.kk......kk.', 'kkkk....kkkk'],
    rail:   ['............', '............', 'yyyyyy......', 'ssssssllllll', 'sbbsss.s.s.s', 'sbbsss.s.s.s', 'ssssssllllll', 'ssssss......', '..kkkk......', '..kkkk......', '.kkkkkk.....', 'kkkkkkkk....']
  };
  var dexTab = 'pet', dexShown = '';
  var LEAD_SHORT = { wire: '무리를 느리게 해요.', tower: '주역일 때 저격 한 발.', turret: '주역일 때 세 발 연사.', flame: '주역일 때 불길을 깔아요.', emp: '주역일 때 번개가 옮겨 붙어요.', rail: '주역일 때 끝까지 꿰뚫어요.' };
  /*
   * 도감 화면: 강아지 / 고양이 / 좀비 / 방어 수단 네 탭. 카드의 글은 한 줄에 들어가게 짧게 쓴다.
   *   아직 만나지 못한 것은 회색 그림자와 '???' 로 보이고, 어디서 만날 수 있는지만 알려 준다.
   */
  var DOC_PIX = ['.pppppp..', '.ppppppp.', '.pllllpp.', '.ppppppp.', '.plllllp.', '.ppppppp.', '.pllllpp.', '.ppppppp.', '.ppppkkp.', '.ppppppp.'];      // 서류의 모습(종이 p, 글줄 l, 도장 k)
  var CAR_PIX = ['..........', '.cccccccc.', '.cwccccwc.', '.cccccccc.', '.cccccccc.', 'dddddddddd', '.kk....kk.', '.kk....kk.'];      // 화물칸의 모습(몸통 c, 창 w, 받침 d, 바퀴 k)
  var FIND_PIX = ['...kkkk...', '..kcccck..', '.kccwccck.', '.kcccccck.', 'kccccccck.', 'kccccccck.', '.kcccccck.', '..dddddd..'];      // 발견물(5.4.0): 흙 위에 놓인 둥근 물건(몸 c, 빛 w, 흙 d, 테 k)
  var REG_PIX = ['..hhh...', '.hhhhh..', '.hsssh..', '..sss...', '.ccccc..', 'scccccs.', '.ccccc..', '.ccccc..', '.dd.dd..', '.dd.dd..'];      // 단골의 모습(머리 h, 살 s, 옷 c, 바지 d)
  function renderDex() {
    if (dexTab === 'pet') dexTab = 'dog';
    var key = dexTab + '|' + JSON.stringify(state.kennel) + '|' + JSON.stringify(state.petLv) + '|' + JSON.stringify(state.petStar) + '|' + JSON.stringify(state.defenses) + '|' + JSON.stringify(state.zdex) + '|' + JSON.stringify(state.regulars) + '|' + JSON.stringify(state.clients) + '|' + JSON.stringify(state.cargos) + '|' + JSON.stringify(state.records) + '|' + JSON.stringify(state.passers) + '|' + (state.pet ? state.pet.breed : '') + '|' + JSON.stringify(state.party) + '|' + state.zone;
    if (key === dexShown) return;
    dexShown = key;
    var tabs = $('dex-tabs'), box = $('dex');
    tabs.textContent = ''; box.textContent = '';
    function have(kind) { return C.PET_BREEDS.filter(function (b) { return b.kind === kind && state.kennel[b.id]; }).length; }
    [['dog', '강아지 ' + have('dog') + '/' + C.PET_BREEDS.filter(function (b) { return b.kind === 'dog'; }).length], ['cat', '고양이 ' + have('cat') + '/' + C.PET_BREEDS.filter(function (b) { return b.kind === 'cat'; }).length], ['zombie', '좀비 ' + C.zdexCount(state) + '/' + C.ZOMBIE_KINDS.length], ['regular', '단골 ' + C.regularCount(state) + '/' + C.REGULARS.length], ['client', '발견물 ' + C.MINE_FINDS.filter(function (f) { return state.clients[f.id] > 0; }).length + '/' + C.MINE_FINDS.length], ['cargo', '화물 ' + C.cargoCount(state) + '/' + C.CARGOS.length], ['record', '서류 ' + C.recordCount(state) + '/' + C.RECORDS.length], ['passer', '통행인 ' + C.passerCount(state) + '/' + C.PASSERS.length], ['wall', '방어 수단']].forEach(function (t) {
      var b = el('button', '', t[1]);
      b.type = 'button'; b.setAttribute('aria-pressed', t[0] === dexTab ? 'true' : 'false');
      b.addEventListener('click', function () { dexTab = t[0]; renderDex(); });
      tabs.appendChild(b);
    });
    // 탭이 여덟이라 폰에서는 옆으로 밀어서 본다: 고른 탭이 화면 밖에 있으면 보이는 자리로 옮긴다
    try { var on = tabs.querySelector('[aria-pressed="true"]'); if (on) tabs.scrollLeft = Math.max(0, on.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2); } catch (e) { /* 못 옮겨도 누르는 데는 지장이 없다 */ }
    function card(art, name, sub, text, locked, cls) {
      var c = el('div', 'dex-card' + (locked ? ' locked' : '') + (cls ? ' ' + cls : '')), body = el('div');
      var frame = el('div', 'dex-art'); frame.appendChild(art);
      body.appendChild(el('b', '', name)); body.appendChild(el('span', 'label', sub)); body.appendChild(el('p', '', text));
      c.appendChild(frame); c.appendChild(body); box.appendChild(c);
      return body;
    }
    if (dexTab === 'dog' || dexTab === 'cat') {
      // 등급 순(기본 → 고급 → 희귀)으로 늘어놓는다
      var order = { common: 0, fine: 1, rare: 2 };
      C.PET_BREEDS.filter(function (b) { return b.kind === dexTab; }).sort(function (x, y) { return order[x.rarity] - order[y.rarity]; }).forEach(function (b) {
        var got = !!state.kennel[b.id], kind = C.PET_KINDS[b.kind], rar = null;
        C.PET_RARITIES.forEach(function (r) { if (r.id === b.rarity) rar = r; });
        var art = el('i', 'dex-pet'), rname = rar ? rar.name : '';
        art.style.background = (got ? petIcon(b) : petShadow(b.kind)) + ' center / contain no-repeat';      // 4.4.6: 만난 친구는 품종 그림, 못 만난 친구는 종류마다 같은 그림자(품종이 드러나지 않는다)
        if (!got) { card(art, '???', rname + ' 등급', '데려오기에서 만날 수 있어요.', true, 'r-' + b.rarity); return; }
        var lv = C.petLevel(state, b.id), with_ = C.partyOf(state)[b.kind] === b.id;
        var ee = C.equipEffect(state, b.id), bonus = Math.round((ee ? ee.bonus : 0) * 100);      // 4.9.6 레벨 · 별까지 반영한 값(식을 한 곳에서만)
        card(art, state.kennel[b.id] + (with_ ? ' · 함께' : ''), starText(C.petStar(state, b.id)) + ' · ' + rname + ' · ' + b.name + ' · Lv ' + lv + ' / ' + C.PET_LEVEL_MAX, '장착 ' + kind.label + ' +' + bonus + '% · 특기 ' + C.petSkillText(b.id), false, 'r-' + b.rarity);
      });
    } else if (dexTab === 'zombie') {
      C.ZOMBIE_KINDS.forEach(function (z) {
        var n = state.zdex[z.id] || 0, rows = window.Scene && window.Scene.zombieFrames ? window.Scene.zombieFrames(z.frames)[0] : ['g'];
        var pal = {}, k;
        for (k in ZOMBIE_PAL) pal[k] = n ? (z.pal[k] || ZOMBIE_PAL[k]) : '#4a4b40';
        var rname = C.ZOMBIE_RARITIES[z.rarity];
        if (!n) { card(pixSvg(rows, pal, z.big ? 'big' : ''), '???', rname, z.zone > state.zone ? (z.zone + 1) + '구역을 열면 나와요.' : z.boss ? '변이체가 오는 밤에 나와요.' : '밤을 넘기다 보면 만나요.', true, 'z-' + z.rarity); return; }
        card(pixSvg(rows, pal, z.big ? 'big' : ''), z.name, rname + ' · 만난 밤 ' + fmt(n), z.text, false, 'z-' + z.rarity);
      });
    } else if (dexTab === 'passer') {
      // 통행인: 6구역에서 넉넉하게 막은 밤에 다리를 건넌 사람들
      C.PASSERS.forEach(function (r) {
        var n = state.passers[r.id] || 0;
        var pal = n ? { h: '#3a2e22', s: '#e8c39a', c: r.color, d: '#3b3f4a' } : { h: '#4a4b40', s: '#4a4b40', c: '#4a4b40', d: '#4a4b40' };
        if (!n) { card(pixSvg(REG_PIX, pal), '???', '아직 못 만났어요', '6구역에서 밤을 넉넉히 막으면 와요.', true); return; }
        card(pixSvg(REG_PIX, pal), r.name, '건넌 수 ' + fmt(n) + '번', r.text, false);
      });
    } else if (dexTab === 'record') {
      // 서류: 5구역에서 과제를 끝내다 찾은 병원 서류들
      C.RECORDS.forEach(function (r) {
        var n = state.records[r.id] || 0;
        var pal = n ? { p: r.color, l: '#8a8a82', k: '#17180f' } : { p: '#4a4b40', l: '#4a4b40', k: '#4a4b40' };
        if (!n) { card(pixSvg(DOC_PIX, pal), '???', '아직 못 찾았어요', '5구역에서 과제를 끝내다 보면 나와요.', true); return; }
        card(pixSvg(DOC_PIX, pal), r.name, '찾은 수 ' + fmt(n) + '장', r.text, false);
      });
    } else if (dexTab === 'cargo') {
      // 화물: 4구역에서 끌어온 표류 화물칸들
      C.CARGOS.forEach(function (r) {
        var n = state.cargos[r.id] || 0;
        var pal = n ? { c: r.color, w: '#e6e5db', d: '#3a3f4a', k: '#17180f' } : { c: '#4a4b40', w: '#4a4b40', d: '#4a4b40', k: '#4a4b40' };
        if (!n) { card(pixSvg(CAR_PIX, pal), '???', '아직 못 찾았어요', '4구역에서 표류 화물을 끌어오면 적혀요.', true); return; }
        card(pixSvg(CAR_PIX, pal), r.name, '끌어온 수 ' + fmt(n) + '번', r.text, false);
      });
    } else if (dexTab === 'client') {
      // 발견물(5.4.0): 3구역 광산의 옛 금고에서 나온 것들. 아직 못 찾은 것은 그림자로 보이고, 얼마나 내려가야 나오는지 알려 준다
      C.MINE_FINDS.forEach(function (f) {
        var n = state.clients[f.id] || 0, pal = n ? { c: f.color, w: '#fff6c8', d: '#3a2c20', k: '#17180f' } : { c: '#4a4b40', w: '#4a4b40', d: '#4a4b40', k: '#4a4b40' };
        if (!n) { card(pixSvg(FIND_PIX, pal), '???', '아직 못 찾았어요', '3구역 광산 지하 ' + f.need + 'm부터 옛 금고에서 나와요.', true); return; }
        card(pixSvg(FIND_PIX, pal), f.name, '찾은 수 ' + fmt(n) + '번', f.text, false);
      });
    } else if (dexTab === 'regular') {
      // 단골: 2구역에서 주문을 채워 준 사람들. 아직 못 만난 사람은 그림자로 보인다
      C.REGULARS.forEach(function (r) {
        var n = state.regulars[r.id] || 0;
        var pal = n ? { h: r.hair, s: '#e8c39e', c: r.color, d: '#3a3f4a' } : { h: '#4a4b40', s: '#4a4b40', c: '#4a4b40', d: '#4a4b40' };
        if (!n) { card(pixSvg(REG_PIX, pal), '???', '아직 못 만났어요', '2구역에서 주문을 채워 주면 만나요.', true); return; }
        card(pixSvg(REG_PIX, pal), r.name, '채운 주문 ' + fmt(n) + '번', r.text, false);
      });
    } else {
      C.DEFENSES.forEach(function (d) {
        var n = state.defenses[d.id] || 0, art = pixSvg(WALL_PIX[d.id] || ['k'], n ? WALL_PAL : WALL_PAL_OFF);
        card(art, d.name, n ? '가진 수 ' + fmt(n) : '아직 없어요', LEAD_SHORT[d.id] || d.desc, !n);
      });
    }
  }

  /** 도움말은 부가 요소라, 모듈이 빠졌거나 글을 만들다 오류가 나도 게임은 그대로 진행한다. */
  function buildHelp() {
    var list = [];
    try { if (window.Help) list = window.Help.sections(C); } catch (e) { console.warn('help', e); list = []; }
    if (!list.length) { $('help').appendChild(el('p', 'hint', '도움말을 불러오지 못했다.')); return; }
    // 항목마다 탭 하나. 한 번에 한 항목만 보여서 길게 내리지 않아도 된다
    var tabs = $('help-tabs'), shown = 0;
    function show(n) {
      shown = n;
      var sec = list[n], box = el('div', 'note'), ul = el('ul');
      $('help').textContent = '';
      box.appendChild(el('div', 'note-ver help-title', sec.title));
      sec.items.forEach(function (text) { ul.appendChild(el('li', '', text)); });
      box.appendChild(ul);
      $('help').appendChild(box);
      Array.prototype.forEach.call(tabs.children, function (b, k) { b.setAttribute('aria-pressed', k === n ? 'true' : 'false'); });
    }
    list.forEach(function (sec, n) {
      var btn = el('button', '', sec.tab || sec.title);
      btn.type = 'button';
      btn.addEventListener('click', function () { show(n); });
      tabs.appendChild(btn);
    });
    show(0);
  }
  /*
   * 통계: 맨 위에 큰 숫자 셋(어디까지 갔나, 항체, 진행 시간), 그 아래 '이번 회차'과 '전체'를 나눠 보여 준다.
   *   [id, 이름] 의 id 는 renderStats 가 값을 채우는 자리(rows.stats)다.
   */
  var STAT_HERO = [['best', '가장 멀리 간 구역'], ['antibody', '얻은 항체 샘플'], ['total', '진행 시간']];
  var STAT_GROUPS = [
    ['이번 회차', [['run', '걸린 시간'], ['runEarned', '모은 물자'], ['waves', '방어 성공한 밤']]],
    ['전체', [['lifetime', '모은 물자'], ['retreats', '철수'], ['clicks', '직접 수색'], ['play', '켜 둔 시간'], ['away', '자리 비운 시간'], ['days', '시작한 지']]],
    ['이야기의 끝', [['ended', '끝을 본 횟수'], ['bestDanger', '가장 높은 위험 단계'], ['fastest', '가장 빨리 끝낸 회차'], ['rescued', '구조한 생존자']]]      // 2.1.0
  ];
  function buildStats() {
    var root = $('stats-grid');
    function cells(list, cls) {
      var dl = el('dl', 'stats ' + cls);
      list.forEach(function (c) {
        var box = el('div');
        box.appendChild(el('dt', '', c[1]));
        rows.stats[c[0]] = el('dd', '', '-');
        box.appendChild(rows.stats[c[0]]);
        dl.appendChild(box);
      });
      return dl;
    }
    root.appendChild(cells(STAT_HERO, 'stats-hero'));
    STAT_GROUPS.forEach(function (g) { root.appendChild(el('h3', 'stats-h', g[0])); root.appendChild(cells(g[1], '')); });
  }
  function renderStats() {
    var st = C.stats(state, Date.now()), d = C.formatDuration, c = rows.stats;
    setText(c.total, d(st.total)); setText(c.play, d(st.play)); setText(c.away, d(st.away));
    setText(c.days, st.days === null ? '기록 없음' : st.days + '일째');
    setText(c.run, d(st.run)); setText(c.retreats, st.retreats + '번');
    setText(c.best, (st.bestZone + 1) + '구역');
    setText(c.antibody, fmt(st.antibodyTotal) + '개'); setText(c.runEarned, fmt(st.runEarned)); setText(c.lifetime, fmt(st.lifetimeEarned));
    setText(c.waves, st.wavesCleared + '밤'); setText(c.clicks, fmt(st.clicks) + '번');
    var ms = mainState();
    setText(c.ended, (ms.ended || 0) + '번'); setText(c.bestDanger, (ms.ended || 0) >= 1 ? '위험 ' + (ms.bestDanger || 0) : '-');
    setText(c.fastest, ms.bests && ms.bests.time > 0 ? d(ms.bests.time) : '-'); setText(c.rescued, fmt(Math.floor(ms.rescued || 0)) + '명 · 생산 +' + Math.round((C.rescueMult(ms) - 1) * 100) + '%');
    // 지난 구역: 이번 회차에 지나온 구역마다 머문 시간(지금 있는 구역은 계속 늘어난다)
    var key = st.zones.map(function (r) { return r.zone + ':' + (r.seconds === null ? '-' : Math.floor(r.seconds)); }).join('|');
    if (key === statsShown) return;
    statsShown = key;
    var list = $('stats-zones'), longest = 1;
    list.textContent = '';
    st.zones.forEach(function (r) { if (r.seconds > longest) longest = r.seconds; });
    st.zones.forEach(function (r) {
      var li = el('li', r.here ? 'bar here' : 'bar');
      fill(li, r.seconds === null ? 0 : r.seconds / longest);      // 머문 시간만큼 막대가 찬다(가장 오래 머문 구역이 가득)
      li.appendChild(el('span', '', (r.zone + 1) + '구역 ' + r.name + (r.here ? ' · 현재' : '')));
      li.appendChild(el('span', 'num', r.seconds === null ? '기록 없음' : (r.here ? '' : '머문 시간 ') + d(r.seconds)));
      list.appendChild(li);
    });
    if (st.runs.length) {
      var last = st.runs[0], note = el('li', 'hint', '지난번 철수: ' + (last.zone + 1) + '구역까지 · ' + d(last.seconds) + ' · 항체 +' + fmt(last.antibodies));
      list.appendChild(note);
    }
  }

  function wireOrder() {
    $('order-fill').addEventListener('click', function () {
      var r = C.fillOrder(state);
      if (!r.ok) return;
      if (zs2) zs2.filled('단골 · +' + fmt(r.gain), false);
      if (r.first) { toast('새 단골 · ' + r.name); log('새 단골이 생겼다. ' + r.name + '. 도감에 적었다.', 'good'); sfx('goal'); }
      else { log(r.name + '에게 상품을 팔았다. 물자 ' + fmt(r.gain) + ' 확보.', 'good'); sfx('sell'); }
      buzz(20); Store.save(); render();
    });
  }
  function wireSalvage() {
    $('salvage-fill').addEventListener('click', function () {
      var r = C.fillSalvage(state);
      if (!r.ok) return;
      if (r.first) { toast('새 화물 · ' + r.name); log(r.name + (C.hasBatchim(r.name) ? '을' : '를') + ' 끌어왔다. 도감에 적었다.', 'good'); sfx('goal'); }
      else { log(r.name + (C.hasBatchim(r.name) ? '을' : '를') + ' 끌어왔다. 물자 ' + fmt(r.gain) + ' 확보.', 'good'); sfx('train'); }
      buzz(20); Store.save(); render();
    });
  }
  /** 구역 자동 스위치 · 선제 공격 · 되갚기(5.4.0 전에는 3구역 공장의 품목 · 고장 · 트럭 단추도 여기서 붙였다). */
  function wireLineExtras() {
    // 구역마다 주문·사건 자동을 켜고 끈다(그 구역의 자동 개조가 있을 때만 보인다)
    $('auto-ev').addEventListener('change', function () {
      var zi = /^z\d$/.test(tab) ? Number(tab.slice(1)) : -1;
      if (!C.setAutoEvents(state, zi, $('auto-ev').checked).ok) return;
      sfx('click'); Store.save(); render();
    });
    $('strike').addEventListener('click', function () {
      if (!C.strike(state).ok) return;
      log('선제 공격을 나간다. 오늘 밤 무리는 절반이다.', 'good'); sfx('defense'); buzz(30); Store.save(); render();
    });
    $('counter').addEventListener('click', function () {
      if (!C.counterAttack(state).ok) return;
      log('버틴 만큼 되갚는다. 오늘 밤 무리는 절반이다.', 'good'); sfx('defense'); buzz(30); Store.save(); render();
    });
  }
  /*
   * 5구역 시험관 그림(3.9.2). 칸 하나에 16×30 도트: 유리관, 단계에 따라 차오르고 색이 변하는 약, 아래의 불꽃.
   *   1 붉음 → 2 주홍 → 3 주황 → 4 노랑 → 5 금빛(절정, 반짝임) → 6 탔다(검은 찌꺼기와 연기, 불은 꺼져 있다).
   */
  /*
   * 5구역 병실 그림(4.0.3). 184×108 도트 한 장.
   *   왼쪽: 혈청 냉장 상자(남은 혈청이 주사기로 보인다). 가운데: 의자에 앉은 사람들. 사람마다 머리 위에 '변하는 줄'과 '맞은 대수 여섯 칸'.
   *   살갗은 변할수록 잿빛 · 초록으로 바뀐다. 한 대를 맞으면 줄이 파랗게 멈춘다. 여섯 대를 채우면 금빛으로 빛나며 일어선다.
   *   한 대도 못 맞고 변하면 그 사람이 화면 앞으로 달려든다(잠깐 아무것도 누를 수 없다).
   */
  var wardFx = {}, wardBox = 0, wardLunge = null, wardBack = null, wardFace = null;
  var W_HAIR = ['#3a3a36', '#6b4a3a', '#17180f', '#8a6248', '#55564e'], W_SHIRT = ['#6b4a3a', '#3f5f7a', '#8a8a52', '#d8644e', '#55585f', '#7a5a8a'], W_SKIN = ['#f0d8b8', '#e0d0aa', '#c8c8a0', '#a8b890', '#8ab070'];
  var W_BODY = ['..hhhhhh..', '.hhhhhhhh.', '.hssssssh.', '.sesssses.', '.ssssssss.', '..ssmmss..', '...ssss...', '.cccccccc.', 'cccccccccc', 'acccccccca', 'acccccccca', 'acccccccca', '.pppppppp.', '.ppp..ppp.', '.ppp..ppp.', '.ppp..ppp.', '.kkk..kkk.'];
  /** 자판으로 누를 때: 가장 급한 사람(한 대도 못 맞은 사람 가운데 줄이 가장 찬 사람), 없으면 가장 많이 맞은 사람. */
  function wardPick() { var w = C.wardOf(state), best = 0, score = -1; w.seats.forEach(function (p, i) { var sc = !(p.dose >= 0) ? -1 : p.dose === 0 ? 10 + p.m : p.dose; if (sc > score) { score = sc; best = i; } }); return best; }
  /*
   * 4.1.0 6구역 다리 그림(184×108). 좋다고 하신 처음 시안(밤의 다리 옆모습)을 그대로 옮겼다: 밤하늘 · 불타는 강 건너 · 트러스 다리 · 왼쪽의 초소와 모래주머니.
   *   바탕(bridgeBackdrop)은 한 번만 그려 두고, 그 위에 건너오는 것들 · 예광탄 · 맞는 순간 · 난간(맨 앞)을 매번 그린다.
   *   좀비의 가로 자리: 초소 앞(BR_X0)이 0, 다리 끝이 1.
   */
  var BR_X0 = 48, BR_W = 130, bridgeBack = null, bridgeFx = [], bridgePopFn = null, bridgeLeak = 0;
  var BR_A = ['.ggg.', 'gkgkg', '.ggg.', '.grg.', 'cccccg', 'gccc..', '.ccc.', '.ccc.', '.d.d.', '.d.d.', 'dd.dd'], BR_B = ['.ggg.', 'kgkgg', '.ggg.', '.ggg.', '.cccg', 'gccc.', 'gccc.', '.ccc.', '.dd..', 'd..d.', 'd..dd'];
  var BR_BIG = ['...ppppp...', '..ppppppp..', '..pkpppkp..', '..ppppppp..', '...prrrp...', '.ppppppppp.', 'pppcccccppp', 'pp.ccccc.pp', 'pp.ccccc.pp', 'p..ccccc..p', '...ccccc...', '...cc.cc...', '...dd.dd...', '...dd.dd...', '..ddd.ddd..'];
  var BR_BIG2 = ['...ppppp...', '..ppppppp..', '..pkpppkp..', '..ppppppp..', '...prrrp...', '.ppppppppp.', 'pppcccccppp', 'pp.ccccc.pp', 'pp.ccccc.pp', '.p.ccccc.p.', '...ccccc...', '...cc.cc...', '..dd...dd..', '..dd...dd..', '.ddd...ddd.'];
  var BR_DOG = ['......gg', 'kgggggkg', 'gggggggr', '.gcccg..', '.d...d..'], BR_DOG2 = ['......gg', 'kgggggkg', 'gggggggr', '.gcccg..', 'd.....d.'];
  var BR_BOMB = ['..ggg..', '.gkgkg.', '.ggggg.', 'yyyyyyy', 'yyoyyoy', 'yyyyyyy', 'yoyyyoy', '.yyyyy.', '.d...d.', '.d...d.', 'dd..dd.'];
  var BR_SHIRT = ['#6b4a3a', '#3f5f7a', '#8a8a52', '#b8402e', '#c9c7ba', '#55585f'];
  function bridgeBackdrop() {
    if (bridgeBack) return bridgeBack;
    var cv = document.createElement('canvas'); cv.width = 184; cv.height = 108; var g = cv.getContext('2d'), K = '#0c0e14';
    var R = function (x, y, w, h, c) { px(g, x, y, w, h, c); }, P = function (x, y, c) { px(g, x, y, 1, 1, c); };
    ['#0d1326', '#101a30', '#14213a', '#1a2944', '#22324e', '#2c3a56'].forEach(function (c, i) { R(0, i * 8, 184, 8, c); });      // 밤하늘
    [[12, 6], [40, 12], [70, 4], [98, 16], [130, 8], [160, 14], [176, 5], [54, 22], [116, 26], [24, 28], [146, 30]].forEach(function (s, i) { P(s[0], s[1], i % 3 ? '#8a9ac0' : '#e8f0ff'); });
    g.save(); g.translate(-30, 2);      // 4.1.7: 달을 왼쪽으로 옮겼다(오른쪽 위 모서리에 단계 딱지가 붙는다)
    R(148, 8, 10, 10, '#e8e6dc'); R(147, 10, 12, 6, '#e8e6dc'); R(150, 7, 6, 12, '#e8e6dc'); P(151, 11, '#c9c7ba'); P(154, 14, '#c9c7ba'); R(152, 9, 2, 1, '#c9c7ba');      // 달
    /* 4.1.2: 달 둘레에 깔았던 네모난 빛을 없앴다(네모가 그대로 보였다). 대신 달무리를 점으로 둥글게 찍는다 */
    [[146, 6], [159, 6], [145, 19], [160, 19], [143, 12], [162, 13], [152, 4], [153, 21]].forEach(function (q) { P(q[0], q[1], '#3a4a6a'); });
    g.restore();
    [[0, 34, 10, 14], [10, 30, 8, 18], [20, 36, 12, 12], [34, 28, 6, 20], [42, 35, 10, 13], [56, 31, 7, 17], [66, 37, 12, 11], [82, 29, 8, 19], [94, 35, 9, 13], [108, 32, 7, 16], [118, 37, 12, 11], [134, 30, 8, 18], [146, 36, 10, 12], [160, 33, 8, 15], [170, 36, 14, 12]].forEach(function (b, i) { R(b[0], b[1], b[2], b[3], '#131a2c'); if (i % 2) P(b[0] + 2, b[1] + 3, '#f0b878'); if (i % 3 === 0) P(b[0] + b[2] - 3, b[1] + 6, '#f0b878'); });      // 강 건너 도시
    R(0, 48, 184, 60, '#0b1424'); for (var y = 50; y < 108; y += 3) for (var x = (y * 7) % 11; x < 184; x += 13) R(x, y, 5, 1, y < 70 ? '#16243c' : '#111c30');      // 강
    for (var y2 = 74; y2 < 106; y2 += 2) R(120 - (y2 % 4), y2, 8 - (y2 % 3), 1, '#3a4a6a');      // 달빛
    R(0, 36, 184, 2, '#3a4252'); for (var tx = -6; tx < 184; tx += 24) { for (var k = 0; k < 24; k++) { P(tx + k, 60 - k, '#2c3442'); P(tx + k, 36 + k, '#2c3442'); } R(tx, 36, 2, 26, '#3a4252'); }      // 트러스
    R(0, 62, 184, 3, '#8a8f98'); R(0, 62, 184, 1, '#b4b8c0'); R(0, 65, 184, 7, '#4a4f58'); R(0, 71, 184, 1, '#2a2e36'); for (var dx = 0; dx < 184; dx += 16) R(dx, 65, 1, 6, '#3a3f48');      // 상판
    for (var lx = 6; lx < 184; lx += 14) R(lx, 63, 6, 1, '#f0b400');
    [26, 92, 158].forEach(function (x) { R(x, 72, 10, 36, '#3a3f48'); R(x, 72, 2, 36, '#4a4f58'); R(x + 8, 72, 2, 36, '#2a2e36'); R(x - 2, 72, 14, 3, '#4a4f58'); for (var y = 80; y < 108; y += 8) R(x, y, 10, 1, '#2a2e36'); R(x - 1, 98, 12, 2, '#16243c'); });      // 교각
    R(2, 34, 26, 28, '#c9c7ba'); R(2, 34, 26, 2, '#e8e6dc'); R(2, 58, 26, 4, '#8a8a82'); R(0, 30, 30, 4, '#7a4f24'); R(0, 30, 30, 1, '#a8743a'); R(6, 40, 10, 8, K); R(7, 41, 8, 6, '#ffe9a0'); R(9, 42, 3, 5, '#3a3a36'); R(9, 41, 3, 2, '#e6c9a0'); R(19, 46, 6, 16, '#55564e'); R(20, 47, 4, 6, '#3a3a36');      // 초소
    R(18, 36, 8, 7, K); R(19, 37, 6, 5, '#f0b400'); spr(g, 20, 37, ['###', '#..', '###', '#.#', '###'], { '#': K });      // 표지 6
    R(12, 24, 4, 6, '#55564e'); R(11, 22, 6, 3, '#8a8a82'); R(16, 22, 2, 3, '#fff2c0');      // 탐조등
    [[30, 58], [36, 58], [33, 54]].forEach(function (b) { R(b[0], b[1], 6, 4, '#a89a6a'); R(b[0], b[1], 6, 1, '#c9bc8a'); R(b[0], b[1] + 3, 6, 1, '#7a6e48'); });      // 사수 앞의 모래주머니(방벽은 drawBridge 가 남은 만큼 쌓는다)
    for (var v = 0; v < 8; v++) { g.fillStyle = 'rgba(4,6,12,' + (0.26 - v * 0.03).toFixed(3) + ')'; g.fillRect(v, 0, 1, 108); g.fillRect(183 - v, 0, 1, 108); }      // 가장자리를 어둡게
    spr(g, 32, 45, ['.kk.', '.ss.', 'gggg', 'gggg=====', '.gg.', '.pp.'], { k: '#3a3a36', s: '#e6c9a0', g: '#4a6a3a', p: '#2a2e36', '=': '#17180f' });      // 사수와 기관총
    return (bridgeBack = cv);
  }
  /*
   * 4.1.2 다리 그림을 다듬었다(도트는 그대로, 움직임을 더했다).
   *   하늘: 구름이 흐르고 별이 깜빡인다. 강 건너 불에서 연기가 오른다. 강: 물결이 흐르고 달빛과 불빛이 일렁인다.
   *   탐조등이 다리 위를 천천히 훑는다. 쓰러진 것은 난간 너머 강으로 떨어져 물이 튄다. 방벽은 남은 만큼 쌓여 있고 위에 남은 양이 보인다.
   *   고친 버그: 달 둘레와 불 둘레에 깔았던 반투명 네모가 깜빡여 보였다 → 네모를 없애고 점으로 찍는다.
   */
  var bridgeFlash = null;      // 화면을 덮는 한 번의 번쩍임 { at, kind: 'breach' | 'nade' | 'warn' }
  function drawBridge() {
    var cv = $('bridgescene'); if (!cv) return;
    var g = cv.getContext('2d'), now = Date.now(), b = C.bridgeOf(state), K = '#0c0e14', on = state.posts > 0;
    var R = function (x, y, w, h, c) { px(g, x, y, w, h, c); };
    g.imageSmoothingEnabled = false; g.drawImage(bridgeBackdrop(), 0, 0);
    // 하늘: 흐르는 구름, 깜빡이는 별
    [[20, 18, 26, 9000], [96, 10, 20, 14000], [120, 22, 30, 11000]].forEach(function (c) { var cx = Math.round(((c[0] + now / c[3] * 8) % 230) - 40); R(cx, c[1], c[2], 2, '#26324c'); R(cx + 4, c[1] - 1, c[2] - 10, 1, '#26324c'); R(cx + 2, c[1] + 2, c[2] - 6, 1, '#1c2740'); });
    [[40, 12, 0], [130, 8, 700], [70, 4, 1300], [176, 5, 400]].forEach(function (s) { if (Math.floor((now + s[2]) / 900) % 3 === 0) R(s[0], s[1], 1, 1, '#ffffff'); });
    // 강 건너의 불과 연기(네모난 빛은 쓰지 않는다)
    var fl = Math.floor(now / 160) % 2; R(84, 27, 4, 2, '#f08a3a'); R(85, 26 - fl, 2, 1 + fl, '#ffd95a'); R(83 + fl * 5, 28, 1, 1, '#ffb060'); R(136, 28, 3, 2, '#f08a3a'); R(137, 27 - fl, 1, 1 + fl, '#ffd95a');
    [[86, 0], [86, 1400], [137, 700]].forEach(function (s) { var a = ((now + s[1]) % 4200) / 4200, sy = Math.round(25 - a * 16), sx = Math.round(s[0] + Math.sin(a * 5 + s[1]) * 2 + a * 3); if (sy > 6) { R(sx, sy, 2, 1, a < 0.5 ? '#4a4048' : '#2e2c3a'); if (a > 0.3) R(sx + 1, sy - 1, 2, 1, '#2e2c3a'); } });
    /* 4.1.7 단계가 오를수록 풍경이 달라진다.
       3단계부터: 강 건너에 불이 번진다(단계마다 한 곳씩, 여섯 곳까지). 5단계부터: 비가 내린다. 8단계부터: 달이 붉어지고 번개가 친다. 12단계부터: 하늘이 붉고 불티가 날린다 */
    var lvS = b.streak || 0;
    if (on && lvS >= 3) { [[22, 35], [58, 30], [110, 31], [162, 32], [44, 34], [148, 35]].slice(0, Math.min(6, lvS - 2)).forEach(function (q, i) { var f2 = Math.floor(now / 150 + i) % 2; R(q[0], q[1], 3, 2, '#f08a3a'); R(q[0] + 1, q[1] - 1 - f2, 1, 1 + f2, '#ffd95a'); var sa = ((now + i * 900) % 3800) / 3800; if (q[1] - 2 - sa * 14 > 6) R(Math.round(q[0] + 1 + sa * 4), Math.round(q[1] - 2 - sa * 14), 2, 1, '#3a3440'); R(q[0] + (f2 ? 0 : 1), 50 + i % 3, 3, 1, '#6a3a2a'); }); }
    if (on && lvS >= 8) { R(118, 10, 10, 10, '#d8644e'); R(117, 12, 12, 6, '#d8644e'); R(120, 9, 6, 12, '#d8644e'); R(121, 13, 1, 1, '#a84030'); R(124, 16, 1, 1, '#a84030'); R(122, 11, 2, 1, '#a84030'); }      // 붉은 달
    if (on && lvS >= 12) { g.fillStyle = 'rgba(160,30,20,.16)'; g.fillRect(0, 0, 184, 48); for (var em = 0; em < 9; em++) { var ea = ((now / 30 + em * 47) % 120) / 120; R(Math.round((em * 23 + now / 90) % 184), Math.round(46 - ea * 44), 1, 1, em % 2 ? '#ffb060' : '#f08a3a'); } }
    else if (on && lvS >= 5) { g.fillStyle = 'rgba(8,12,24,' + Math.min(0.22, 0.1 + lvS * 0.01).toFixed(2) + ')'; g.fillRect(0, 0, 184, 48); }
    // 강: 흐르는 물결, 달빛, 불빛
    for (var wy = 51; wy < 108; wy += 6) { var wo = Math.floor(now / (wy < 72 ? 260 : 180) + wy * 3) % 23; for (var wx = -wo; wx < 184; wx += 23) R(wx, wy, 4, 1, wy < 72 ? '#1e3050' : '#18263e'); }
    for (var my = 74; my < 106; my += 2) { var mo = Math.round(Math.sin(now / 500 + my) * 1.5); R(120 - (my % 4) + mo, my, 8 - (my % 3), 1, (my + Math.floor(now / 400)) % 6 ? '#3a4a6a' : '#5a6c90'); }
    for (var fy = 49; fy < 56; fy += 2) { R(84 + ((fy + Math.floor(now / 200)) % 3), fy, 3, 1, '#6a3a2a'); }
    if (!on) { g.fillStyle = 'rgba(8,10,16,.45)'; g.fillRect(0, 0, 184, 108); R(0, 56, 184, 1, '#b4b8c0'); for (var rx0 = 2; rx0 < 184; rx0 += 8) R(rx0, 57, 1, 5, '#8a8f98'); return; }
    // 탐조등: 다리 위를 천천히 훑는다(맨 앞의 것을 따라간다)
    var front = null; b.zs.forEach(function (z) { if (!front || z.x < front.x) front = z; });
    var aimX = front ? BR_X0 + front.x * BR_W : 150; bridgeBeam += (aimX - bridgeBeam) * 0.05; var bx = bridgeBeam + Math.sin(now / 1300) * 6;
    g.fillStyle = 'rgba(255,242,192,.09)'; g.beginPath(); g.moveTo(18, 23); g.lineTo(bx - 14, 62); g.lineTo(bx + 16, 62); g.closePath(); g.fill();
    g.fillStyle = 'rgba(255,242,192,.10)'; g.fillRect(Math.round(bx - 12), 62, 26, 2);
    if (b.heat > 0.5 || b.jam > 0) { R(36, 48, 5, 1, b.jam > 0 ? '#ff5a4a' : '#c96a3a'); if (b.jam > 0) { var st6 = (now % 900) / 900; R(39 + Math.round(Math.sin(st6 * 6) * 1.5), Math.round(46 - st6 * 9), 1, 2, 'rgba(232,230,220,' + (0.7 * (1 - st6)).toFixed(2) + ')'); R(41, Math.round(45 - ((st6 + 0.5) % 1) * 9), 1, 2, 'rgba(232,230,220,.35)'); } }
    // 방벽(초소 앞): 남은 만큼 쌓여 있다. 위의 줄이 남은 양
    var wmax = C.wallMax(state), wl = Math.max(0, b.wall) / wmax, rowsW = b.down > 0 ? 0 : Math.max(1, Math.ceil(wl * 3)), hurtW = bridgeLeak && now - bridgeLeak < 160;
    for (var wr = 0; wr < rowsW; wr++) for (var wc = 0; wc < 2; wc++) { var sbx = 43 + wc * 5 + (wr % 2) * 2 + (hurtW ? 1 : 0), sby = 58 - wr * 4; R(sbx, sby, 6, 4, hurtW ? '#e8d8a8' : '#a89a6a'); R(sbx, sby, 6, 1, '#c9bc8a'); R(sbx, sby + 3, 6, 1, '#7a6e48'); }
    if (b.down > 0) { [[42, 60], [47, 59], [52, 61], [45, 61]].forEach(function (q, i) { R(q[0], q[1], 4, 2, i % 2 ? '#7a6e48' : '#a89a6a'); }); }
    R(40, 40, 16, 4, K); R(41, 41, Math.round(14 * wl), 2, wl > 0.5 ? '#7fb85a' : wl > 0.25 ? '#e98a3c' : (Math.floor(now / 140) % 2 ? '#ff5a4a' : '#d8453a'));
    // 건너오는 것들(먼 것부터 그려 가까운 것이 앞에 온다)
    var zs = b.zs.slice().sort(function (p, q) { return q.x - p.x; });
    zs.forEach(function (z) {
      if (z.x > 1.03) return;
      var zx = BR_X0 + z.x * BR_W, x = Math.round(zx), k = z.k || (z.big ? 'big' : 'norm'), step = Math.floor(now / (k === 'big' ? 320 : k === 'run' ? 110 : 220) + (z.id || 0)) % 2, hurt = bridgeFx.some(function (f) { return f.kind === 'hit' && now - f.at < 90 && Math.abs(f.x - zx) < 3; });
      var WH = { g: '#fff', h: '#fff', k: '#fff', c: '#fff', d: '#fff', r: '#fff', p: '#fff', a: '#fff' };
      if (k === 'big') {
        g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x - 5, 62, 11, 1);
        spr(g, x - 5 + (hurt ? 1 : 0), 47, step ? BR_BIG : BR_BIG2, hurt ? WH : { p: '#9a5ac8', k: '#ffd95a', r: '#3a1a4a', c: '#5a3a7a', d: '#2a2e36' });
        R(x - 8, 41, 17, 4, K); R(x - 7, 42, Math.max(1, Math.round(15 * z.hp / z.max)), 2, '#b07ae0');
      } else {
        g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(x - 2, 62, 6, 1);
        if (k === 'dog') { g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(x - 3, 62, 8, 1); spr(g, x - 3, 57, step ? BR_DOG : BR_DOG2, hurt ? WH : { g: '#8aa86a', k: '#17180f', r: '#d8453a', c: '#6a8a52', d: '#4a5a3a' }); R(x + 6, 59, 3, 1, 'rgba(232,230,220,.3)'); return; }
        if (k === 'bomb') { var pu = Math.floor(now / 260 + (z.id || 0)) % 2; spr(g, x - 3, 51 - pu, BR_BOMB, hurt ? { g: '#fff', k: '#fff', y: '#fff', o: '#fff', d: '#fff' } : { g: '#9ab86a', k: '#17180f', y: pu ? '#d8c84a' : '#c9b83a', o: '#e98a3c', d: '#3a3a36' }); if (z.hp < z.max) { R(x - 3, 46, 8, 3, K); R(x - 2, 47, Math.max(1, Math.round(6 * z.hp / z.max)), 1, '#d8453a'); } return; }
        var pal = hurt ? WH : k === 'shield' ? { g: '#6a9a5a', h: '#5a8a3e', k: '#17180f', c: '#2a3a4a', d: '#1a1e24', r: '#b8402e' } : k === 'run' ? { g: '#a8c86a', h: '#5a8a3e', k: '#d8453a', c: '#b8402e', d: '#3a3a36', r: '#b8402e' } : k === 'tough' ? { g: '#6a9a5a', h: '#5a8a3e', k: '#17180f', c: '#55585f', d: '#2a2e36', r: '#b8402e' } : { g: (z.id || 0) % 3 ? '#7fb85a' : '#6aa85a', h: '#5a8a3e', k: '#17180f', c: BR_SHIRT[(z.id || 0) % 5], d: '#3a3a36', r: '#b8402e' };
        spr(g, x - 2 + (hurt ? 1 : 0) - (k === 'run' ? 1 : 0), 51, step ? BR_A : BR_B, pal);
        if (k === 'shield') { R(x - 4, 50, 3, 12, '#3a4a5a'); R(x - 4, 50, 1, 12, '#8aa0b4'); R(x - 3, 53, 1, 2, '#c9d8e0'); R(x - 1, 50, 5, 2, '#2a2e36'); }      // 방패 든 놈: 앞에 든 진압 방패와 검은 투구
        if (k === 'run') { R(x + 5, 54, 3, 1, 'rgba(232,230,220,.35)'); R(x + 6, 58, 2, 1, 'rgba(232,230,220,.25)'); }      // 뛰는 놈: 뒤로 바람 줄
        if (k === 'tough') { R(x - 1, 50, 5, 2, '#8a8f98'); R(x - 1, 50, 5, 1, '#b4b8c0'); R(x - 3, 56, 2, 5, '#6a6f78'); }      // 튼튼한 놈: 철모와 방패
        if (z.hp < z.max) { R(x - 3, 46, 8, 3, K); R(x - 2, 47, Math.max(1, Math.round(6 * z.hp / z.max)), 1, '#d8453a'); }
      }
    });
    // 쏘는 순간: 총구의 불꽃, 예광탄, 맞은 자리의 불티. 쓰러진 것은 난간 너머 강으로 떨어져 물이 튄다
    bridgeFx = bridgeFx.filter(function (f) { return now - f.at < (f.kind === 'kill' ? 900 : f.kind === 'boom' ? 500 : 300); });
    bridgeFx.forEach(function (f) {
      var a = now - f.at, ty = f.big ? 52 : 55;
      if (a < 0) return;
      if (f.kind === 'boom') { var e = a / 500, rr = Math.round(3 + e * 9); g.fillStyle = 'rgba(255,' + Math.round(230 - e * 120) + ',' + Math.round(140 - e * 120) + ',' + (0.85 * (1 - e)).toFixed(2) + ')'; g.fillRect(Math.round(f.x - rr), 60 - rr, rr * 2, rr); g.fillRect(Math.round(f.x - rr + 2), 58 - rr, rr * 2 - 4, 2); if (e < 0.4) R(Math.round(f.x - 1), 54, 3, 6, '#fff2c0'); for (var sk = 0; sk < 4; sk++) R(Math.round(f.x + (sk - 1.5) * (3 + e * 10)), Math.round(54 - e * 18 + sk * 2 + e * e * 22), 1, 1, '#ffd95a'); return; }
      if (!f.quiet && a < 110) { R(41, 48, 2, 1, '#fff2c0'); R(43, 47, 1, 1, '#ffd95a'); R(43, 49, 1, 1, '#ffd95a'); R(40, 46, 1, 1, 'rgba(255,217,90,.5)'); var t0 = a / 110, sx = 44, hx = sx + (f.x - sx) * t0, hy = 48 + (ty - 48) * t0; for (var s = 0; s < 3; s++) { var qx = hx - s * 5; if (qx > sx) R(Math.round(qx), Math.round(hy - s * 0.3), 4, 1, f.hand ? '#ffd95a' : '#e8a04a'); } }
      if (!f.quiet && a < 260) R(38 - Math.round(a / 40), 50 + Math.round(a * a / 9000), 1, 1, '#c9a820');      // 탄피
      if (a >= 60 && a < 260) { [[-1, -2], [3, 0], [0, 2], [-3, 1]].forEach(function (q, i) { var d = (a - 60) / 200; R(Math.round(f.x + q[0] * (1 + d * 2)), Math.round(ty + q[1] * (1 + d * 2)), 1, 1, i % 2 ? '#fff2c0' : '#b8402e'); }); }
      if (f.kind === 'kill') {
        var d2 = Math.max(0, (a - 80) / 820), fx2 = f.x + d2 * 6, fy2 = 52 + d2 * d2 * 150, col = f.big ? '#9a5ac8' : '#7fb85a', col2 = f.big ? '#5a3a7a' : '#6b4a3a';
        if (fy2 < 96) { var tw = Math.floor(a / 90) % 2; if (tw) { R(Math.round(fx2), Math.round(fy2), f.big ? 6 : 3, f.big ? 9 : 6, col2); R(Math.round(fx2), Math.round(fy2) - 2, f.big ? 5 : 3, 2, col); } else { R(Math.round(fx2) - 1, Math.round(fy2), f.big ? 9 : 6, f.big ? 6 : 3, col2); R(Math.round(fx2) + (f.big ? 8 : 5), Math.round(fy2), 2, f.big ? 5 : 3, col); } }
        else { var sp2 = Math.min(1, (fy2 - 96) / 40), sxw = Math.round(fx2); R(sxw - Math.round(2 + sp2 * 5), 97, 2, 1, '#8ab0d8'); R(sxw + Math.round(2 + sp2 * 5), 97, 2, 1, '#8ab0d8'); R(sxw - 1, 96 - Math.round((1 - sp2) * 5), 1, 2, '#c9e0f8'); R(sxw + 1, 95 - Math.round((1 - sp2) * 3), 1, 2, '#c9e0f8'); R(sxw - Math.round(sp2 * 7), 99, Math.round(sp2 * 14) + 1, 1, '#2a3c5c'); }
      }
    });
    R(0, 56, 184, 1, '#b4b8c0'); for (var rx = 2; rx < 184; rx += 8) R(rx, 57, 1, 5, '#8a8f98');      // 난간(맨 앞)
    if (lvS >= 5) { var rn = Math.min(46, 14 + lvS * 3); for (var ri = 0; ri < rn; ri++) { var rxp = (ri * 37 + Math.floor(now / 16) * 2) % 196 - 6, ryp = (ri * 53 + Math.floor(now / 16) * 5) % 108; R(rxp, ryp, 1, 3, 'rgba(160,190,230,.35)'); } for (var sp6 = 0; sp6 < 6; sp6++) { if ((Math.floor(now / 120) + sp6 * 3) % 5 === 0) R((sp6 * 31 + 50) % 184, 61, 2, 1, 'rgba(200,220,250,.5)'); } }      // 비: 빗줄기와 상판에 튀는 물
    if (lvS >= 8) { var lt = now % 6100; if (lt < 70 || (lt > 140 && lt < 190)) { g.fillStyle = 'rgba(220,230,255,.28)'; g.fillRect(0, 0, 184, 108); [[60, 0], [58, 6], [62, 12], [59, 18], [64, 24], [61, 30]].forEach(function (q) { R(q[0] + (lvS % 3) * 20, q[1], 2, 6, '#e8f0ff'); }); } }      // 번개
    // 떼가 온다(미리 알림): 오른쪽 끝이 붉게 깜빡이고 화살표가 보인다. 떼가 오는 동안에는 위아래에 붉은 띠
    if (b.warn > 0 && Math.floor(now / 180) % 2) { g.fillStyle = 'rgba(216,69,58,.35)'; g.fillRect(150, 36, 34, 28); [0, 8, 16].forEach(function (o) { R(176 - o, 49, 5, 1, '#ff5a4a'); R(176 - o, 48, 2, 3, '#ff5a4a'); R(177 - o, 47, 1, 5, '#ff5a4a'); }); }
    if (b.wave > 0) { var wp = Math.floor(now / 250) % 2 ? '.55' : '.3'; g.fillStyle = 'rgba(216,69,58,' + wp + ')'; g.fillRect(0, 0, 184, 2); g.fillRect(0, 106, 184, 2); R(0, 0, Math.round(184 * b.wave / C.WAVE_SECONDS), 2, '#ff5a4a'); }
    // 뚫렸다: 어둡고 붉게. 다시 세우는 동안 가운데에 차오르는 줄
    if (b.down > 0) { g.fillStyle = 'rgba(60,8,8,.55)'; g.fillRect(0, 0, 184, 108); R(60, 50, 64, 6, K); R(61, 51, Math.round(62 * (1 - b.down / C.BREACH_SECONDS)), 4, '#e98a3c'); }
    if (bridgeFlash && now - bridgeFlash.at < 350) { var fa = 1 - (now - bridgeFlash.at) / 350; g.fillStyle = (bridgeFlash.kind === 'nade' ? 'rgba(255,240,200,' : bridgeFlash.kind === 'up' ? 'rgba(240,180,0,' : 'rgba(216,69,58,') + (0.5 * fa).toFixed(2) + ')'; g.fillRect(0, 0, 184, 108); }
    if (bridgeFlash && bridgeFlash.kind === 'up' && now - bridgeFlash.at < 700) { var ua = (now - bridgeFlash.at) / 700, ux = Math.round(184 * ua); R(ux - 3, 0, 3, 108, 'rgba(255,242,192,' + (0.6 * (1 - ua)).toFixed(2) + ')'); R(0, 0, 184, 2, '#f0b400'); R(0, 106, 184, 2, '#f0b400'); }      // 단계가 올랐다: 금빛 띠가 다리를 훑고 지나간다
    cv.classList.toggle('ward-shake', !!(bridgeFlash && bridgeFlash.kind !== 'warn' && bridgeFlash.kind !== 'up' && now - bridgeFlash.at < 260));
  }
  var bridgeBeam = 150, bsc0 = null, bridgeLvSeen = null;
  var W_H = 112;        // 4.0.8: 병실 그림의 높이(도트). 아래 16도트는 이동 침대가 다니는 복도
  var wardEr = null, wardErFx = null, wardBoostFx = 0, wardArmed = false;      // 급한 환자가 들어온 때 · 살리거나 놓친 때 · 연구원이 강화 혈청을 가져온 때 · 강화 혈청을 들었는지
  var W_GURNEY = ['.....hhhh', '....hhhhhh.......bbbbbbbbbbbbbbbbbbbb', '...hhsssss..bbbbbBBBBBBBbbbbbbbbbbbbbbbbff', '..pPesssmsdbbbbbbbbbbbbbbbbbbbbbbbbbbbbbfff', '.pppPssssddbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbff', '.ppppppppbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb..r', 'wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww.r', 'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWrr', 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk', '..KkKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKkK', '...k.k................................k.k', '....k..................................k', '...k.k................................k.k', '..k...k..............................k...k', '.ooo.ooo............................ooo.ooo', '.oOo.oOo............................oOo.oOo', '.ooo.ooo............................ooo.ooo'];
  var W_GX = 66;        // 이동 침대가 서는 자리(도트)
  var W_LEFT = 28;      // 그림 왼쪽의 냉장 상자 자리(도트). 그 오른쪽을 의자들이 나눠 쓴다
  function wardBackdrop() {
    if (wardBack) return wardBack;
    var cv = document.createElement('canvas'); cv.width = 184; cv.height = W_H; var g = cv.getContext('2d'), K = '#0e1618';
    var R = function (x, y, w, h, c) { px(g, x, y, w, h, c); };
    R(0, 0, 184, W_H, '#1c2a2e'); for (var y = 0; y < 76; y += 8) for (var x = 0; x < 184; x += 8) { R(x, y, 7, 7, (x * 3 + y) % 40 === 0 ? '#22363c' : '#24383e'); R(x, y, 1, 1, '#2e4a52'); }      // 타일 벽(군데군데 바랜 타일)
    [[60, 22], [132, 30], [100, 52], [44, 60], [160, 58]].forEach(function (q) { R(q[0], q[1], 2, 1, '#1a2a2e'); R(q[0] + 1, q[1] + 1, 3, 1, '#1a2a2e'); });      // 금 간 자리
    [34, 118].forEach(function (lx) { R(lx, 1, 50, 2, '#d8f0f0'); R(lx, 3, 50, 1, '#8ab0b4'); R(lx - 1, 1, 1, 3, '#55585f'); R(lx + 50, 1, 1, 3, '#55585f'); for (var k = 0; k < 60; k++) { var w0 = 50 + k * 0.6; g.fillStyle = 'rgba(200,240,240,' + Math.max(0, 0.085 - k * 0.0014).toFixed(4) + ')'; g.fillRect(Math.round(lx + 25 - w0 / 2), 4 + k, Math.round(w0), 1); } });      // 천장등과 빛
    R(0, 7, 184, 1, '#8a8f98'); for (var rx = 4; rx < 184; rx += 8) R(rx, 8, 1, 1, '#8a8f98');      // 커튼 레일
    R(0, 38, 184, 2, '#3a5a62'); R(0, 40, 184, 1, '#16242a');      // 벽 허리띠
    R(0, 73, 184, 3, '#2a3a40'); R(0, 73, 184, 1, '#3a5a62');      // 걸레받이
    R(0, 76, 184, W_H - 76, '#3e4e54'); R(0, 76, 184, 1, '#5a6e76'); for (var fx = -8; fx < 184; fx += 16) R(fx, 82, 1, 6, '#34444a'); R(0, 88, 184, 1, '#34444a');      // 바닥
    /* 4.0.8 앞쪽 복도(그림을 16도트 늘렸다): 이동 침대가 다니는 길. 바닥에 노란 안내선과 화살표, 오른쪽에 응급 문 */
    R(0, 89, 184, W_H - 89, '#36464c'); for (var cxl = -4; cxl < 184; cxl += 20) R(cxl, 89, 1, W_H - 89, '#2e3c42'); R(0, 100, 184, 1, '#2e3c42');
    R(W_LEFT, 90, 184 - W_LEFT, 1, '#8a7a2a'); for (var ya = W_LEFT + 2; ya < 184; ya += 12) R(ya, 90, 6, 1, '#c9a820');
    R(W_LEFT, 110, 184 - W_LEFT, 1, '#8a7a2a'); for (var yb = W_LEFT + 8; yb < 184; yb += 12) R(yb, 110, 6, 1, '#c9a820');
    [150, 120, 90].forEach(function (ax) { R(ax, 100, 6, 1, '#4a5c62'); R(ax, 99, 2, 3, '#4a5c62'); R(ax + 1, 98, 1, 5, '#4a5c62'); });      // 왼쪽을 가리키는 화살표
    for (var gx = 6; gx < 184; gx += 22) { R(gx, 79, 9, 1, 'rgba(216,240,240,.10)'); R(gx + 4, 92, 12, 1, 'rgba(216,240,240,.06)'); }
    [34, 118].forEach(function (lx) { g.fillStyle = 'rgba(216,240,240,.05)'; g.fillRect(lx - 4, 77, 58, 30); });      // 바닥에 비친 등
    // 왼쪽: 시계와 혈청 냉장 상자
    R(8, 12, 11, 11, K); R(9, 13, 9, 9, '#e8e6dc'); R(13, 14, 1, 1, '#8a8a82'); R(13, 20, 1, 1, '#8a8a82'); R(10, 17, 1, 1, '#8a8a82'); R(16, 17, 1, 1, '#8a8a82');
    R(2, 34, 24, 44, K); R(3, 35, 22, 42, '#c9d8e0'); R(3, 35, 22, 2, '#e8f6ff'); R(3, 75, 22, 2, '#8aa0aa'); R(23, 37, 2, 38, '#a8bcc6'); R(5, 39, 17, 30, '#16262a'); R(5, 39, 17, 1, '#0a1214');
    R(10, 31, 8, 4, '#8a8f98'); R(10, 31, 8, 1, '#b4b8c0'); R(7, 71, 6, 3, '#e8e6dc'); R(9, 71, 2, 3, '#d8453a'); R(8, 72, 4, 1, '#d8453a'); R(19, 72, 2, 2, '#7fb85a'); g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(1, 78, 26, 2);
    // 가장자리를 어둡게(눈이 가운데로 모이게)
    for (var v = 0; v < 10; v++) { g.fillStyle = 'rgba(8,12,16,' + (0.22 - v * 0.022).toFixed(3) + ')'; g.fillRect(v, 0, 1, W_H); g.fillRect(183 - v, 0, 1, W_H); }
    return (wardBack = cv);
  }
  /*
   * 달려드는 얼굴(4.0.6): 48×56 도트로 새로 그렸다. 전에는 14도트 얼굴을 열 배로 늘린 것이라 네모난 초록 덩어리였다.
   *   헝클어진 머리, 꺼진 눈두덩과 노란 눈(붉은 눈동자), 찢어진 뺨, 벌린 입과 고르지 않은 이, 턱으로 흐르는 피, 어깨까지.
   */
  function wardFaceSprite() {
    if (wardFace) return wardFace;
    var cv = document.createElement('canvas'); cv.width = 48; cv.height = 56; var g = cv.getContext('2d');
    var R = function (x, y, w, h, c) { px(g, x, y, w, h, c); }, G = '#7fb85a', GD = '#5a8a3e', GL = '#9ad070', K = '#10140e';
    R(6, 46, 36, 10, '#3a3f48'); R(6, 46, 36, 2, '#4a505a'); R(18, 42, 12, 6, GD); R(20, 42, 8, 5, G);      // 어깨와 목
    R(10, 8, 28, 34, G); R(8, 12, 32, 26, G); R(12, 40, 24, 4, G); R(14, 43, 20, 2, GD);      // 머리통
    R(34, 12, 6, 26, GD); R(32, 36, 6, 6, GD); R(10, 10, 4, 22, GL); R(9, 14, 2, 14, GL);      // 그늘과 빛
    R(5, 20, 4, 8, GD); R(39, 20, 4, 8, GD); R(6, 22, 2, 4, '#3a6a2a');      // 귀
    R(8, 2, 32, 9, K); R(6, 6, 6, 10, K); R(36, 6, 6, 12, K); [[10, 11, 3], [16, 11, 2], [22, 10, 4], [30, 11, 3], [13, 13, 1], [27, 13, 1], [34, 12, 2]].forEach(function (h) { R(h[0], h[1], h[2], 3, K); }); R(12, 3, 8, 1, '#2a3024'); R(24, 4, 6, 1, '#2a3024');      // 머리카락
    R(11, 17, 11, 2, '#3a6a2a'); R(26, 17, 11, 2, '#3a6a2a'); R(12, 16, 8, 1, K); R(28, 16, 8, 1, K);      // 눈썹뼈
    [[12, 19], [27, 19]].forEach(function (e) { R(e[0], e[1], 9, 7, '#1c2a1a'); R(e[0] + 1, e[1] + 1, 7, 5, '#ffd95a'); R(e[0] + 1, e[1] + 1, 7, 1, '#fff2c0'); R(e[0] + 3, e[1] + 2, 3, 3, '#d8453a'); R(e[0] + 4, e[1] + 3, 1, 1, K); R(e[0] + 1, e[1] + 5, 2, 1, '#d8453a'); R(e[0] + 6, e[1] + 2, 2, 1, '#d8453a'); });      // 눈
    R(12, 26, 9, 1, '#3a6a2a'); R(27, 26, 9, 1, '#3a6a2a'); R(22, 24, 4, 5, GD); R(22, 28, 1, 1, K); R(25, 28, 1, 1, K);      // 눈 밑, 코
    R(9, 28, 6, 2, '#8a2a20'); R(10, 30, 4, 1, '#d8453a'); R(11, 27, 2, 1, '#8a2a20'); R(8, 30, 2, 3, '#8a2a20');      // 찢어진 뺨
    R(14, 31, 20, 11, '#2a0a0a'); R(13, 32, 1, 8, '#3a6a2a'); R(34, 32, 1, 8, '#3a6a2a'); R(16, 37, 16, 4, '#8a2a20'); R(18, 38, 12, 2, '#b8402e');      // 입 속과 혀
    [[15, 3], [18, 4], [21, 3], [24, 4], [27, 3], [30, 4]].forEach(function (t) { R(t[0], 31, 2, t[1], '#e8e6dc'); R(t[0], 31, 2, 1, '#c9c7ba'); });      // 윗니
    [[16, 2], [20, 3], [23, 2], [26, 3], [30, 2]].forEach(function (t) { R(t[0], 42 - t[1], 2, t[1], '#e8e6dc'); });      // 아랫니
    R(15, 42, 2, 6, '#b8402e'); R(16, 48, 1, 3, '#b8402e'); R(31, 42, 2, 4, '#b8402e'); R(32, 46, 1, 4, '#8a2a20'); R(22, 43, 3, 2, '#8a2a20');      // 턱으로 흐르는 피
    R(30, 22, 1, 3, '#3a6a2a'); R(17, 12, 3, 1, '#3a6a2a'); R(36, 30, 2, 1, '#3a6a2a');      // 살갗의 얼룩
    return (wardFace = cv);
  }
  var wardHand = null;
  function wardHandSprite() {      // 유리를 치는 손(16×20)
    if (wardHand) return wardHand;
    var cv = document.createElement('canvas'); cv.width = 16; cv.height = 20; var g = cv.getContext('2d');
    var R = function (x, y, w, h, c) { px(g, x, y, w, h, c); }, G = '#7fb85a', GD = '#5a8a3e';
    R(3, 8, 10, 9, G); R(11, 9, 2, 8, GD); R(5, 17, 6, 3, GD);
    [[2, 2, 7], [5, 0, 9], [8, 1, 8], [11, 3, 6]].forEach(function (f) { R(f[0], f[1], 2, f[2], G); R(f[0] + 1, f[1], 1, f[2], GD); R(f[0], f[1], 2, 1, '#10140e'); });
    R(0, 9, 3, 2, G); R(0, 8, 2, 1, '#10140e'); R(5, 11, 4, 1, GD); R(4, 14, 5, 1, GD); R(6, 10, 2, 1, '#8a2a20');
    return (wardHand = cv);
  }
  /* 사람 그림(4.0.5): 14×24 도트로 새로 그렸다. 4.0.4 는 10×17 그림을 두 배로 늘린 것이라 뭉툭했다. 머리 빛, 눈 흰자, 옷깃, 옷 그늘, 무릎 위의 손까지 그린다 */
  var W_MAN = ['....hhhhhh....', '...hHHhhhhh...', '..hhhhhhhhhh..', '..hhsssssshh..', '..hssssssssh..', '..swesssswes..', '..ssssssssss..', '..dssssssssd..', '...ssmmmmss...', '....dssssd....',
    '..cclccccclcc.', '.cccccccccCCc.', '.cccccccccCCc.', 'acccccccccCCca', 'acccccccccCCca', 'aacccccccCCcaa', '.sscccccccCss.', '..pppppppppp..', '..pppPPpppPP..', '..ppp....ppp..', '..ppp....ppp..', '..ppP....ppP..', '..ppp....ppp..', '.kkkk...kkkk..'];
  var W_SHADE = { '#6b4a3a': '#4a3428', '#3f5f7a': '#2c4458', '#8a8a52': '#62623a', '#d8644e': '#a84030', '#55585f': '#3a3c42', '#7a5a8a': '#563e62' };
  function drawWard() {
    var cv = $('labscene'); if (!cv) return;
    var g = cv.getContext('2d'), now = Date.now(), w = C.wardOf(state), n = w.seats.length, sp = (184 - W_LEFT) / n, on = state.staff > 0, K = '#0e1618';
    var R = function (x, y, ww, hh, c) { px(g, x, y, ww, hh, c); };
    g.imageSmoothingEnabled = false; g.drawImage(wardBackdrop(), 0, 0);
    // 냉장 상자 속 혈청(남은 대수만큼 주사기가 꽂혀 있다)
    var cap = C.serumCap(state), per = cap > 7 ? 2 : 1;
    for (var k0 = 0; k0 < cap; k0++) { var kc = k0 % per, kr = Math.floor(k0 / per), sy = 41 + kr * 4, sxx = per > 1 ? 6 + kc * 8 : 6, sw = per > 1 ? 7 : 15; if (sy > 66) break;
      if (k0 < w.stock) { R(sxx, sy, sw - 2, 2, '#e8f6ff'); R(sxx + 1, sy, sw - 5, 2, '#f0b400'); R(sxx + sw - 2, sy, 2, 1, '#b4b8c0'); } else R(sxx, sy + 1, sw, 1, '#22343a'); }
    if (w.stock >= cap && Math.floor(now / 500) % 2) R(19, 72, 2, 2, '#b8f08a');
    // 연구 조교(상자 앞): 샀을 때만 서 있다. 혈청이 한 대 생길 때마다 손을 든다
    if ((state.upgrades.autolab || 0) > 0) { var aup = w.make > 0.85 ? 1 : 0;
      spr(g, 17, 60, ['..hhhh..', '.hhhhhh.', '.hsssss.', '.sesses.', '.ssssss.', '..ssss..', '.wwwwww.', 'wwwwwwww', 'wwwwwwww', 'awwwwwwa', 'awwwwwwa', '.wwwwww.', '.wwwwww.', '.pp..pp.', '.pp..pp.', '.pp..pp.', '.kk..kk.'], { h: '#4a3428', s: '#e6c9a0', e: K, w: '#e8e6dc', a: '#e6c9a0', p: '#3f5f7a', k: '#2a2e36' });
      if (aup) { R(16, 66, 1, 3, '#e6c9a0'); R(14, 65, 3, 1, '#e8f6ff'); } g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(16, 77, 10, 1); }
    // 칸막이 커튼(자리 사이): 레일에서 내려와 묶여 있다
    for (var c0 = 0; c0 <= n; c0++) { var kx = Math.min(181, Math.max(0, Math.round(W_LEFT + sp * c0) - 1)); R(kx, 9, 3, 30, '#4a8892'); R(kx + 1, 9, 1, 30, '#5a9aa4'); R(kx, 39, 3, 2, '#3a6a72'); R(kx, 41, 3, 20, '#4a8892'); R(kx + 2, 41, 1, 20, '#3a6a72'); R(kx + 1, 61, 1, 6, '#4a8892'); }
    var outT = C.wardOutTimes(state);      // 4.7.3 멈춘 사람이 자리를 내 주기까지 남은 초(계기판 아래 줄이 줄어든다)
    for (var i = 0; i < n; i++) {
      var p = w.seats[i], cx = Math.round(W_LEFT + sp * i + sp / 2), x = cx - 7, fx = wardFx[i], has = on && p.dose >= 0;
      // 계기판(벽): 변하는 줄 + 맞은 대수 여섯 칸
      R(cx - 13, 16, 26, 17, K); R(cx - 12, 17, 24, 15, '#14242a'); R(cx - 12, 17, 24, 1, '#2e4a52'); R(cx - 12, 31, 24, 1, '#0a1214'); R(cx - 1, 33, 2, 4, '#2f474e'); R(cx + 9, 18, 2, 1, has ? '#7fb85a' : '#24383e');
      // 수액대: 맞은 대수만큼 주머니가 찬다
      R(cx + 10, 40, 1, 40, '#8a8f98'); R(cx + 8, 40, 5, 1, '#8a8f98'); R(cx + 8, 80, 5, 1, '#6a6f78'); R(cx + 8, 42, 4, 9, '#c9d8e0'); R(cx + 9, 43, 2, 7, '#22343a');
      if (has && p.dose > 0) { var bag = Math.min(7, Math.ceil(p.dose * 7 / C.WARD_DOSES)); R(cx + 9, 50 - bag, 2, bag, '#6aaede'); R(cx + 9, 51, 1, 10, '#6aaede'); }
      // 의자
      R(x - 2, 46, 2, 30, '#4a3428'); R(x + 14, 46, 2, 30, '#4a3428'); R(x - 2, 46, 18, 2, '#6b4a3a'); R(x - 2, 46, 18, 1, '#8a6248'); R(x, 50, 14, 12, '#5a3e30'); R(x - 2, 67, 18, 3, '#6b4a3a'); R(x - 2, 67, 18, 1, '#8a6248'); R(x - 1, 70, 2, 9, '#4a3428'); R(x + 13, 70, 2, 9, '#4a3428'); g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(x - 3, 79, 20, 2);
      if (fx && fx.kind === 'cure' && now - fx.at < 700) {      // 되돌아왔다: 금빛으로 빛나고 반짝임이 솟는다
        var cu = (now - fx.at) / 700; g.fillStyle = 'rgba(255,217,90,' + (0.42 * (1 - cu)).toFixed(2) + ')'; g.fillRect(cx - 14, 14, 28, 68);
        [[cx, 24], [cx - 9, 44], [cx + 8, 52], [cx - 3, 62]].forEach(function (q) { var yy = q[1] - Math.round(cu * 14); R(q[0], yy - 2, 1, 5, '#fff2c0'); R(q[0] - 2, yy, 5, 1, '#fff2c0'); });
      }
      if (fx && fx.boost && now - fx.at < 500) { g.fillStyle = 'rgba(180,138,255,' + (0.38 * (1 - (now - fx.at) / 500)).toFixed(2) + ')'; g.fillRect(cx - 14, 14, 28, 68); }
      if (!has) { R(cx - 10, 21, 20, 1, '#24383e'); continue; }
      var m = Math.min(1, p.m), stopped = p.dose > 0, hot = !stopped && m > 0.7, tone = W_SKIN[Math.min(4, Math.floor(m * 5))], dark = W_SKIN[Math.min(4, Math.floor(m * 5) + 1)], jit = hot ? Math.floor(now / 70) % 2 : 0, shirt = W_SHIRT[p.look % 6];
      spr(g, x + jit, 50, W_MAN, { h: W_HAIR[p.look % 5], H: 'rgba(255,255,255,.22)', s: tone, d: dark, w: hot ? '#f0b400' : '#e8e6dc', e: K, m: hot ? '#3a1414' : '#8a4a3a', c: shirt, C: W_SHADE[shirt] || shirt, l: '#e8e6dc', a: tone, p: '#2a2e36', P: '#1c2028', k: '#17180f' });
      R(x + jit, 64, 1, 2, '#d8453a'); R(x + 1 + jit, 63, 1, 1, '#8a2a20');      // 물린 자국(팔)
      if (!hot && (Math.floor(now / 100) + p.look * 7) % 34 === 0) { R(x + 3 + jit, 55, 2, 1, tone); R(x + 9 + jit, 55, 2, 1, tone); }      // 눈 깜빡임
      if (!hot && Math.floor((now + p.look * 300) / 900) % 2) R(x + 2, 60, 10, 1, 'rgba(255,255,255,.07)');      // 숨
      if (fx && fx.nurse && now - fx.at < 600) spr(g, x - 9, 57, ['.wwwwww.', '.wwrrww.', '.hsssss.', '.sesses.', '.ssssss.', '..ssss..', '.tttttt.', 'tttttttt', 'tttttttt', 'atttttts', 'attttttt', '.tttttt.', '.tttttt.', '.pp..pp.', '.pp..pp.', '.pp..pp.', '.kk..kk.'], { w: '#e8e6dc', r: '#d8453a', h: '#6b4a3a', s: '#e6c9a0', e: K, t: '#9ad0e8', a: '#e6c9a0', p: '#e8e6dc', k: '#8a8f98' });      // 간호사가 다가와 놓는다
      if (m > 0.4 && !stopped) { R(x + 3 + jit, 56, 2, 1, '#5a8a3e'); R(x + 10 + jit, 57, 1, 1, '#5a8a3e'); if (m > 0.7) { R(x + 6 + jit, 54, 2, 1, '#3a6a2a'); R(x + 13 + jit, 65, 1, 1, '#5a8a3e'); } }      // 번지는 얼룩
      // 변하는 줄(22칸): 찰수록 노랑 → 주황 → 빨강. 멈추면 파랑
      var fillW = Math.max(1, Math.round(22 * m)), colM = stopped ? '#6aaede' : m > 0.7 ? (Math.floor(now / 140) % 2 ? '#ff5a4a' : '#d8453a') : m > 0.4 ? '#e98a3c' : '#e0c04a';
      R(cx - 11, 20, 22, 5, '#0a1214'); R(cx - 11, 20, fillW, 5, colM); R(cx - 11, 20, fillW, 1, 'rgba(255,255,255,.3)'); if (stopped) R(cx - 11 + fillW, 20, 1, 5, '#e8f6ff');
      for (var d = 0; d < C.WARD_DOSES; d++) { R(cx - 11 + d * 4, 27, 3, 3, d < p.dose ? '#6aaede' : '#24383e'); if (d < p.dose) R(cx - 11 + d * 4, 27, 3, 1, '#e8f6ff'); }
      /* 4.7.3 나갈 차례가 된 사람(다음 한 명): 계기판 아래 가장자리에 남은 시간 줄. 줄어들다 2초 안이면 붉게 깜빡인다 */
      var oi = outT[i]; if (oi != null && oi <= C.WARD_ARRIVE) { var ow = Math.max(1, Math.round(24 * Math.min(1, oi / C.WARD_ARRIVE))), ob = oi <= 2 && Math.floor(now / 160) % 2; R(cx - 12, 31, 24, 1, '#0a1214'); R(cx - 12, 31, ow, 1, ob ? '#ff5a4a' : '#e8f6ff'); R(cx - 12, 32, ow, 1, ob ? '#7a2018' : '#4a6a78'); }
      if (hot) R(cx + 9, 18, 2, 1, Math.floor(now / 140) % 2 ? '#ff5a4a' : '#5a1a14');      // 급하다는 등
      if (fx && now - fx.at < 240) { R(x - 9, 64, 9, 2, '#e8f6ff'); R(x - 8, 64, 5, 2, '#f0b400'); R(x, 64, 2, 1, '#b4b8c0'); R(x - 10, 63, 1, 4, '#8a8f98'); if (fx.kind === 'stop') { g.fillStyle = 'rgba(106,174,222,.30)'; g.fillRect(cx - 14, 14, 28, 68); } }      // 주사 놓는 순간
    }
    /* 4.0.8 응급 등(오른쪽 위 벽): 급한 환자가 있으면 붉게 깜빡인다 */
    R(170, 10, 11, 5, K); R(171, 11, 9, 3, w.er ? (Math.floor(now / 200) % 2 ? '#ff5a4a' : '#7a2018') : '#3a2420'); R(174, 12, 3, 1, w.er ? '#fff' : '#5a3a34'); R(175, 11, 1, 3, w.er ? '#fff' : '#5a3a34');
    /* 강화 혈청: 상자 위 선반. 차오르는 줄(보라) + 다 차면 연구원이 들고 온다. 들고 있으면 사람들 위에 화살표 */
    var PU = '#b48aff', PU2 = '#e8d8ff', need = C.mixNeed(state);
    if (on) { R(3, 28, 22, 2, '#0a1214'); R(3, 28, w.boost ? 22 : Math.round(22 * Math.min(1, (w.mix || 0) / need)), 2, PU); }
    if (w.boost) { var gl = Math.floor(now / 250) % 2; R(5, 23, 14, 4, 'rgba(180,138,255,' + (gl ? '.45' : '.25') + ')'); R(6, 24, 9, 2, PU2); R(7, 24, 6, 2, PU); R(15, 24, 3, 1, '#b4b8c0'); }
    if (wardBoostFx && now - wardBoostFx < 1100) { var bt = (now - wardBoostFx) / 1100, bx = Math.round(70 - 42 * Math.min(1, bt * 1.2)), bob = Math.floor(now / 120) % 2;
      spr(g, bx, 80 - bob, ['..hhhh..', '.hhhhhh.', '.hsssss.', '.sgssgs.', '.ssssss.', '..ssss..', '.wwwwww.', 'wwwwwwww', 'wwwtwwww', 'awwtwwwa', 'awwwwwwa', '.wwwwww.', '.wwwwww.', '.pp..pp.', bob ? '.pp...pp' : 'pp...pp.', bob ? '.kk...kk' : 'kk...kk.'], { h: '#3a3028', s: '#e6c9a0', g: '#22343a', w: '#f0f2f4', t: '#3f7f8a', a: '#e6c9a0', p: '#3a4450', k: K });
      R(bx - 9, 88 - bob, 11, 4, 'rgba(180,138,255,.35)'); R(bx - 8, 89 - bob, 8, 2, PU2); R(bx - 7, 89 - bob, 5, 2, PU); g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(bx, 96, 8, 1); }
    if (wardArmed && w.boost && Math.floor(now / 300) % 2) { for (var ai = 0; ai < n; ai++) if (on && w.seats[ai].dose >= 0) { var ax = Math.round(W_LEFT + sp * ai + sp / 2); R(ax - 3, 41, 7, 1, PU); R(ax - 2, 42, 5, 1, PU); R(ax - 1, 43, 3, 1, PU); R(ax, 44, 1, 1, PU); } }
    /* 급한 환자: 이동 침대가 오른쪽에서 미끄러져 들어와 복도 가운데에 선다. 침대 옆 계기에 남은 시간과 여섯 칸 */
    var erShow = w.er || (wardErFx && now - wardErFx.at < 800 ? wardErFx : null);
    if (erShow) {
      var gone = !w.er, saved = gone && wardErFx.kind === 'cure', ein = wardEr ? Math.min(1, (now - wardEr) / 650) : 1, eo = 1 - (1 - ein) * (1 - ein), gxx = Math.round(190 - (190 - W_GX) * eo), gy = 91;
      if (gone && !saved) gxx = W_GX; var left = w.er ? Math.max(0, w.er.t / C.ER_TIME) : 0, dose = w.er ? w.er.dose : saved ? C.WARD_DOSES : wardErFx.dose || 0, late = w.er && left < 0.3, ej = late && Math.floor(now / 90) % 2 ? 1 : 0;
      if (ein < 1) { for (var gs = 1; gs <= 3; gs++) { g.fillStyle = 'rgba(232,246,255,' + (0.28 - gs * 0.07).toFixed(2) + ')'; g.fillRect(gxx + 46 + gs * 7, gy + 3 + gs * 3, 10, 1); } }
      if (saved) { var cu2 = (now - wardErFx.at) / 800; g.fillStyle = 'rgba(255,217,90,' + (0.4 * (1 - cu2)).toFixed(2) + ')'; g.fillRect(gxx - 4, gy - 16, 86, 36); }
      g.fillStyle = 'rgba(0,0,0,.32)'; g.fillRect(gxx + 1, gy + 17, 44, 1);
      var sick = Math.min(4, Math.floor((1 - left) * 5)), sk = saved ? '#e6c9a0' : W_SKIN[sick], sd = saved ? '#c9a880' : W_SKIN[Math.min(4, sick + 1)];
      spr(g, gxx, gy + ej, W_GURNEY, { h: W_HAIR[(erShow.look || 0) % 5], s: sk, d: sd, e: K, m: saved ? '#8a4a3a' : '#3a1414', p: '#e8e6dc', P: '#c4c2b6', b: saved ? '#3f7f8a' : '#b8433a', B: saved ? '#6ab0ba' : '#e06a5a', f: saved ? '#2c5f68' : '#8a2a20', w: '#e8f0f4', W: '#b4c4cc', k: '#a0a6b0', K: '#6a6f78', o: '#1a1e22', O: '#8a8f98', r: '#a0a6b0' });
      if (!saved) { R(gxx + 20, gy + 3 + ej, 5, 1, '#fff'); R(gxx + 22, gy + 1 + ej, 1, 5, '#fff'); }      // 담요의 흰 십자
      R(gxx + 5, gy - 13, 1, 16, '#8a8f98'); R(gxx + 3, gy - 13, 5, 1, '#8a8f98'); R(gxx + 2, gy - 11, 5, 7, '#c9d8e0'); R(gxx + 3, gy - 10, 3, 5, '#22343a'); if (dose > 0) { var eb = Math.min(5, Math.ceil(dose * 5 / C.WARD_DOSES)); R(gxx + 3, gy - 5 - eb, 3, eb, '#6aaede'); R(gxx + 4, gy - 4, 1, 5, '#6aaede'); }
      var px0 = gxx + 50; R(px0 - 1, gy + 1, 30, 14, K); R(px0, gy + 2, 28, 12, '#14242a'); R(px0, gy + 2, 28, 1, '#2e4a52'); R(px0 + 3, gy + 4, 22, 4, '#0a1214');
      if (saved) R(px0 + 3, gy + 4, 22, 4, '#f0b400'); else { var lw = Math.round(22 * left); R(px0 + 3, gy + 4, lw, 4, late ? (Math.floor(now / 140) % 2 ? '#ff5a4a' : '#d8453a') : '#e98a3c'); R(px0 + 3, gy + 4, lw, 1, 'rgba(255,255,255,.3)'); }
      for (var ed = 0; ed < C.WARD_DOSES; ed++) { R(px0 + 3 + ed * 4, gy + 10, 3, 3, ed < dose ? '#6aaede' : '#24383e'); if (ed < dose) R(px0 + 3 + ed * 4, gy + 10, 3, 1, '#e8f6ff'); }
      if (w.er && ein >= 1) { var bc = wardArmed && w.boost ? PU : late ? '#ff5a4a' : '#f0b400'; if (Math.floor(now / 350) % 2 || late) { var X0 = gxx - 4, Y0 = gy - 15, WW = 86, HH = 35; R(X0, Y0, 5, 1, bc); R(X0, Y0, 1, 5, bc); R(X0 + WW - 5, Y0, 5, 1, bc); R(X0 + WW - 1, Y0, 1, 5, bc); R(X0, Y0 + HH - 1, 5, 1, bc); R(X0, Y0 + HH - 5, 1, 5, bc); R(X0 + WW - 5, Y0 + HH - 1, 5, 1, bc); R(X0 + WW - 1, Y0 + HH - 5, 1, 5, bc); } }
      if (wardErFx && wardErFx.kind === 'dose' && now - wardErFx.at < 240) { R(gxx + 12, gy - 4, 9, 2, '#e8f6ff'); R(gxx + 13, gy - 4, 5, 2, wardErFx.boost ? PU : '#f0b400'); R(gxx + 21, gy - 3, 2, 1, '#b4b8c0'); }
      if (saved) [[gxx + 8, gy - 6], [gxx + 30, gy - 10], [gxx + 56, gy - 4], [gxx + 70, gy - 9]].forEach(function (q) { var yy = q[1] - Math.round((now - wardErFx.at) / 800 * 12); R(q[0], yy - 2, 1, 5, '#fff2c0'); R(q[0] - 2, yy, 5, 1, '#fff2c0'); });
    }
    /* 변한 사람이 달려든다(벌칙, 4.0.6 에 다시 그림).
       ① 자리에서 일어선다(0~0.2) ② 화면 앞으로 달려온다(0.2~0.5, 잔상) ③ 유리에 부딪혀 얼굴이 가득 찬다: 두 손이 유리를 치고 금이 간다(0.5~0.9) ④ 붉게 번지며 사라진다 */
    if (wardLunge && now - wardLunge.at < C.TURN_STUN * 1000) {
      var t = (now - wardLunge.at) / (C.TURN_STUN * 1000), sx0 = wardLunge.seat === 'er' ? W_GX + 20 : W_LEFT + sp * wardLunge.seat + sp / 2, face = wardFaceSprite();
      var e2 = t < 0.1 ? 0 : Math.min(1, (t - 0.1) / 0.35), ease = e2 * e2, sc = 0.5 + ease * 1.85, cx2 = sx0 + (92 - sx0) * ease, cy2 = 58 + (50 - 58) * ease, shake = t > 0.5 && t < 0.9 ? (Math.floor(now / 45) % 3 - 1) * 2 : 0;
      g.fillStyle = 'rgba(40,6,6,' + (0.15 + 0.5 * ease).toFixed(2) + ')'; g.fillRect(0, 0, 184, W_H);
      if (e2 > 0 && e2 < 1) for (var gh = 1; gh <= 2; gh++) { var es = Math.max(0, e2 - gh * 0.12), s2 = 0.5 + es * es * 1.85; g.globalAlpha = 0.25; g.drawImage(face, Math.round(sx0 + (92 - sx0) * es * es - 24 * s2), Math.round(58 - 8 * es * es - 28 * s2), Math.round(48 * s2), Math.round(56 * s2)); g.globalAlpha = 1; }      // 잔상
      g.drawImage(face, Math.round(cx2 - 24 * sc + shake), Math.round(cy2 - 28 * sc), Math.round(48 * sc), Math.round(56 * sc));
      if (t > 0.5) {
        var hs = 2.2, hy = t < 0.58 ? W_H - (t - 0.5) / 0.08 * 58 : 54 + (Math.floor(now / 60) % 2), hand = wardHandSprite();
        g.drawImage(hand, Math.round(6 - shake), Math.round(hy), Math.round(16 * hs), Math.round(20 * hs));
        g.save(); g.translate(184, 0); g.scale(-1, 1); g.drawImage(hand, Math.round(6 + shake), Math.round(hy + 4), Math.round(16 * hs), Math.round(20 * hs)); g.restore();
        g.fillStyle = 'rgba(232,246,255,.75)';      // 유리에 간 금
        [[22, 60, 1, -1, 16], [24, 62, -1, -1, 10], [20, 64, -1, 1, 12], [160, 66, 1, -1, 14], [162, 64, -1, -1, 12], [158, 68, 1, 1, 10], [92, 8, 1, 1, 8], [90, 8, -1, 1, 6]].forEach(function (c) { var len = Math.min(c[4], Math.round((t - 0.5) * 60)); for (var q = 0; q < len; q++) g.fillRect(c[0] + c[2] * q, c[1] + c[3] * Math.round(q * 0.7), 1, 1); });
      }
      if (t > 0.9) { g.fillStyle = 'rgba(120,10,10,' + ((t - 0.9) * 6).toFixed(2) + ')'; g.fillRect(0, 0, 184, W_H); }
      cv.classList.toggle('ward-shake', t > 0.5 && t < 0.9);
    } else if (cv.classList.contains('ward-shake')) cv.classList.remove('ward-shake');
  }
/*
   * 3.3.1 합치기 판의 도트 그림. 칸 하나는 32×27 도트: 어두운 바닥 + 품목 그림(14×14).
   *   왜: 색 네모에 글자만 적힌 판은 "보는 재미"가 없었다. 품목이 눈으로 구분되고, 합칠수록 물건이 그럴듯해져야 한다.
   *   품목 그림은 BOX_ART[단계 - 1](g, x, y) 가 그린다. 아홉 가지를 돌려 쓰고, 한 바퀴 돌 때마다 모서리에 별이 하나 붙는다(이름의 ★과 같다).
   */
  function px(g, x, y, w, h, c) { g.fillStyle = c; g.fillRect(x, y, w, h); }
  function spr(g, x, y, rows, pal) { for (var j = 0; j < rows.length; j++) for (var i = 0; i < rows[j].length; i++) { var c = pal[rows[j].charAt(i)]; if (c) px(g, x + i, y + j, 1, 1, c); } }
  var BK = '#17180f';
  var ZS = (function () {
    var BK = '#17180f';
    var AWN = ['#c8483a', '#3f7fb8', '#3f8a52', '#d89a1a'];      /* 차양 빛깔: 두 장면이 함께 쓴다 */
  function hash(x, y) { var n = (x * 374761393 + y * 668265263) >>> 0; n = ((n ^ (n >>> 13)) * 1274126177) >>> 0; return (n ^ (n >>> 16)) >>> 0; }
  /* 시설을 N곳 지을 때마다 두 배(본 게임의 10 · 25 · 50 · 100곳) */
  function mix(a, b, t) { var o = '#'; for (var i = 1; i < 7; i += 2) { var v = Math.round(parseInt(a.substr(i, 2), 16) * (1 - t) + parseInt(b.substr(i, 2), 16) * t); o += (v < 16 ? '0' : '') + v.toString(16); } return o; }
  function mile(n) { var m = 1; [10, 25, 50, 100].forEach(function (t) { if (n >= t) m *= 2; }); return m; }

  /* 그림 도구: 점 사각형 · 글자판 스프라이트 · 작은 숫자 */
  function tools(g) {
    function px(x, y, w, h, col) { g.fillStyle = col; g.fillRect(Math.round(x), Math.round(y), w, h); }
    function spr(x, y, rows, pal, sc) { sc = sc || 1; rows.forEach(function (r, j) { for (var i = 0; i < r.length; i++) { var col = pal[r.charAt(i)]; if (col) px(x + i * sc, y + j * sc, sc, sc, col); } }); }
    var DG = { 0: ['###', '#.#', '#.#', '#.#', '###'], 1: ['.#.', '##.', '.#.', '.#.', '###'], 2: ['###', '..#', '###', '#..', '###'], 3: ['###', '..#', '###', '..#', '###'], 4: ['#.#', '#.#', '###', '..#', '..#'],
      5: ['###', '#..', '###', '..#', '###'], 6: ['###', '#..', '###', '#.#', '###'], 7: ['###', '..#', '..#', '.#.', '.#.'], 8: ['###', '#.#', '###', '#.#', '###'], 9: ['###', '#.#', '###', '..#', '###'],
      '.': ['.', '.', '.', '.', '#'], x: ['...', '#.#', '.#.', '#.#', '...'] };
    /* 글자를 왼쪽부터 찍고 다음 x 를 돌려준다 */
    function num(s, x, y, col, sc) { sc = sc || 1; String(s).split('').forEach(function (d) { var G = DG[d]; if (!G) return; spr(x, y, G, { '#': col }, sc); x += (G[0].length + 1) * sc; }); return x; }
    /* 사람(6×12): 본 게임 3구역 일꾼과 같은 꼴. pal = { h 모자/머리, H 그 그늘, v 윗옷, w 윗옷 무늬 } */
    function man(x, y, pal, step, dir) {
      var P = { h: pal.h, H: pal.H || pal.h, s: '#f1c9a0', e: BK, v: pal.v, w: pal.w || pal.v, p: pal.p || '#3c4a5a', k: BK };
      g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(Math.round(x), Math.round(y) + 12, 6, 1);
      spr(x, y, ['.hhhh.', 'hhhhhH', pal.back ? '.hhhh.' : '.ssss.', pal.back ? '.hhhh.' : dir < 0 ? '.es.s.' : '.s.se.', '.ssss.', 'vvwwvv', 'vvvvvv', 'vvwwvv', '.pppp.', step ? '.p..p.' : '.pp.p.', step ? 'kk..p.' : '.p..kk', step ? '....kk' : 'kk....'], P);
    }
    return { px: px, spr: spr, num: num, man: man };
  }
  /* 그림 위에 글을 띄운다. x · y 는 그림 좌표(0~W, 0~H) */
  function floater(box, W, H) { return function (text, x, y, cls) { var s = el('span', cls || '', text); s.style.left = (x / W * 100) + '%'; s.style.top = (y / H * 100) + '%'; box.appendChild(s); setTimeout(function () { if (s.parentNode) s.parentNode.removeChild(s); }, 1600); }; }
  function tapAt(cv, fn) { cv.addEventListener('pointerdown', function (e) { var r = cv.getBoundingClientRect(); fn((e.clientX - r.left) / r.width * cv.width, (e.clientY - r.top) / r.height * cv.height); e.preventDefault(); }); }


    function town(cv, flBox, host) {
  var A, T = 0;
  var BLD = [{ name: '잔해 수색조', cost: 15, rate: 0.5 }, { name: '옥상 텃밭', cost: 120, rate: 4 }, { name: '빗물 정수기', cost: 1100, rate: 22 }, { name: '고철 작업장', cost: 12000, rate: 120 }];
  var KIND = [{ name: '빈집', mult: 1 }, { name: '가게', mult: 1.25 }, { name: '은닉처', mult: 2 }];
  var HW = [['#b9a58a', '#96846c', '#7a3b2e', '#a25240'], ['#9fb0b4', '#7f9094', '#3d4a5c', '#56687f'], ['#c9b27a', '#a48f5c', '#5a4a3a', '#76624e'], ['#a7b08c', '#868f6e', '#4d5a3a', '#66764e'], ['#c2a0a0', '#9f8080', '#5c3a44', '#7a4e5a']];
  var AWN = ['#c8483a', '#3f7fb8', '#3f8a52', '#d89a1a'];
  /* 동네가 바뀔 때마다 때와 날씨가 돈다: 노을 → 밤 → 아침 → 비 */
  var WX = [{ n: '노을', sky: ['#d9825a', '#f2bd84'], far: ['#8a5a52', '#a06a5c', '#7a4c46'], tint: null, lamp: true },
    { n: '밤', sky: ['#0e1328', '#2c3a66'], far: ['#1d2238', '#2a3050', '#161a2c'], tint: 'rgba(10,14,46,.42)', lamp: true },
    { n: '아침', sky: ['#7fb8e6', '#d6ecf6'], far: ['#8fa3b8', '#a6b8ca', '#7d91a6'], tint: null, lamp: false },
    { n: '비', sky: ['#5d6672', '#8c96a0'], far: ['#565e6a', '#666e7a', '#4a525e'], tint: 'rgba(36,46,66,.3)', lamp: true },
    { n: '눈', sky: ['#8f9aa8', '#d4dae2'], far: ['#8a94a2', '#a2acb8', '#7a8492'], tint: 'rgba(210,220,236,.10)', lamp: true }];
  var WX_HOODS = 3;      /* 이만큼의 동네를 뒤질 때마다 때 · 날씨가 바뀐다(동네마다 바뀌면 정신없다) */
  function aWi() { return A.wx; }
  function aWx() { return WX[aWi()]; }
  /* 눈이 쌓인 정도(0~1): 눈 오는 세 동네 동안 뒤진 만큼 조금씩 쌓인다 */
  function aSnow() { return aWi() === 4 ? Math.min(1, ((A.hood - A.wxAt) + (20 - aLeft()) / 20) / WX_HOODS * 1.25) : 0; }
  var AX0 = 2, ATOP = 16, ACW = 36, ARH = 33;
  function aHood() { A.done = []; A.kind = []; for (var i = 0; i < 20; i++) { var r = hash(A.seed * 31 + i, 77) % 100; A.kind.push(r >= 90 ? 2 : r >= 60 ? 1 : 0); A.done.push(0); } }
  function aNew() { A = { money: 0, b: [1, 0, 0, 0], patrol: 0, on: true, clock: 0, pop: [-9, -9, -9, -9], popBig: [0, 0, 0, 0], popP: -9, pc: -1, wx: 0, wxAt: 1, ev: [], evT: { bolt: 5, star: 4, truck: 7, bird: 3 }, flash: 0, gustIn: 6, gust: 0, gustLen: 1, windX: 0, seed: -1, hood: 1, stage: [0, 0, 0, 0], frac: [0, 0, 0, 0], tier: [0, 0, 0, 0], every: 3, patNext: -1, next: 0, fade: 0, pat: { x: -8 }, parts: [] }; aHood(); }
  function aLeft() { var n = 0; A.done.forEach(function (d) { if (!d) n++; }); return n; }
  function aNext() { for (var i = 0; i < 20; i++) if (!A.done[i]) return i; return -1; }
  function aNextPat() { return A.patNext; }
  function aEvery() { return A.every || 3; }
  var aSay = function () {}, aBuilt = function () {};
  /* 한 집이 뒤져졌을 때의 연출(값은 core 가 이미 계산했다). k 는 집의 종류(0 빈집 · 1 가게 · 2 은닉처), text 는 띄울 글 */
  function aSearch(i, auto, k, text) {
    if (!(i >= 0 && i < 20)) return; var cx = AX0 + (i % 5) * ACW + 17, cy = ATOP + Math.floor(i / 5) * ARH + 8;
    A.done[i] = T + 0.001;
    /* 짐 들고 뛰어나오는 사람은 한 번에 한 명, 3초에 한 번까지만(집마다 나오면 정신없다) */
    var running = A.ev.some(function (e) { return e.type === 'run'; });
    if (A.ev.length < 14) { if (!running && T - (A.runAt || -9) > 3) { A.runAt = T; A.ev.push({ type: 'run', x: cx - 3, y: cy + 6, t: 0, dir: i % 2 ? 1 : -1, gold: k === 2 }); } if ((hash(i, A.seed) >>> 10) % 4 === 0) A.ev.push({ type: 'crow', x: cx - 2, y: cy - 8, t: 0, dir: i % 2 ? -1 : 1 }); }
    for (var p = 0; p < 5; p++) A.parts.push({ x: cx - 6 + Math.random() * 12, y: cy + 12, vx: (Math.random() - 0.5) * 14, vy: -6 - Math.random() * 8, life: 0.5 });
    if (text) aSay(text, cx, cy, k === 2 ? 'gold' : ''); else if (k === 2) aSay('은닉처', cx, cy, 'gold');
  }
  /* 본 게임의 상태(v)를 장면에 옮긴다. 동네가 바뀌면 어두워졌다 밝아지고, 세 동네마다 때 · 날씨를 새로 뽑는다 */
  function aSync(v) {
    var i;
    if (v.seed !== A.seed) {
      var first = A.seed === -1; A.seed = v.seed; A.hood = v.hood; for (i = 0; i < 20; i++) A.done[i] = 0;
      if (first) { A.wx = Math.floor(Math.random() * WX.length); A.wxAt = A.hood; }
      else {
        /* 동네가 넘어갈 때 잠깐 어두워졌다 밝아진다. 다만 순찰조가 빨라 동네가 몇 초도 안 돼 넘어가는 살림에서는
         * 어두워지는 연출이 끝나기 전에 다시 시작돼 화면이 계속 검게 남는다(1232번째 동네에서 실제로 났던 일).
         * 그래서 직전 전환에서 3초가 안 지났으면 어둡게 하지 않고, 날씨도 45초에 한 번까지만 바꾼다. */
        var quick = T - (A.hoodT || -99) < 3; A.hoodT = T; A.fade = 0;
        /* 전환 연출은 동네가 넘어갈 때마다 나온다. 앞선 연출이 아직 도는 중(0.7초)일 때만 건너뛴다.
         * (5.3.6은 3초 안에 또 넘어가면 건너뛰어서, 손으로 빨리 넘기면 첫 번째만 나왔다.) */
        /* 5.4.1 전환은 '검게 덮였다가 다시 밝아지는' 한 가지로 통일. 연출이 아직 도는 중(0.7초)이면 새로 시작하지 않는다.
         * 순찰조가 빨라 3초 안에 또 넘어가는 살림에서는 덜 어둡게(0.5) 해서 화면이 자꾸 깜깜해지지 않게 한다. */
        if (T - (A.trAt === undefined ? -99 : A.trAt) >= 0.7) { A.trAt = T; A.trStr = quick ? 0.5 : 0.95; }
        if ((A.hood - A.wxAt >= WX_HOODS || A.hood < A.wxAt) && T - (A.wxT || -99) >= 45) { var nw = A.wx; while (nw === A.wx) nw = Math.floor(Math.random() * WX.length); A.wx = nw; A.wxAt = A.hood; A.wxT = T; }
        else if (A.hood < A.wxAt) A.wxAt = A.hood;
      }
    }
    for (i = 0; i < 20; i++) { A.kind[i] = v.kinds[i]; var on = (v.mask & (1 << i)) !== 0; if (on && !A.done[i]) A.done[i] = T - 5; else if (!on) A.done[i] = 0; }
    A.b = v.counts; A.patrol = v.patrol; A.on = v.on; A.every = v.every; A.patNext = v.patNext; A.stage = v.stage; A.frac = v.frac; A.tier = v.tier;
  }
  var aG = (function () {
    var g = cv.getContext('2d'), t = tools(g), px = t.px, spr = t.spr;
    aSay = floater(flBox, 184, 150);
    tapAt(cv, function (x, y) { var c = Math.floor((x - AX0) / ACW), r = Math.floor((y - ATOP) / ARH); host.tap(c >= 0 && c < 5 && r >= 0 && r < 4 ? r * 5 + c : -1); });
    var WIN_OFF = '#23262e', WIN_ON = '#ffd95a', WOOD = '#8a7a5a', OL = '#2b2620';
    function win(x, y, lit, board) { px(x, y, 7, 7, '#3a342e'); px(x + 1, y + 1, 5, 5, lit ? WIN_ON : WIN_OFF); if (lit) { px(x + 1, y + 1, 5, 1, '#fff2b0'); px(x + 1, y + 4, 2, 2, '#f0b400'); } else px(x + 1, y + 1, 2, 1, '#3a3f4c'); px(x + 3, y + 1, 1, 5, '#3a342e'); px(x - 1, y + 7, 9, 1, '#e8e0cc'); if (board) { px(x - 1, y + 2, 9, 1, WOOD); px(x - 1, y + 4, 9, 1, '#75664a'); px(x, y + 2, 1, 1, '#4a4030'); px(x + 6, y + 4, 1, 1, '#4a4030'); } }
    /* 집: 테두리 → 지붕(기와 결) → 벽(판자 결) → 창 · 문. h 로 꼴이 조금씩 다르다(다락창 · 현관 지붕 · 안테나 · 화단) */
    function house(bx, by, p, done, h) {
      var v = (h >>> 3) % 3, x, k;
      px(bx + 3, by + 1, 28, 3, OL); px(bx + 1, by + 3, 32, 3, OL); px(bx, by + 5, 34, 4, OL); px(bx + 2, by + 8, 30, 15, OL);
      px(bx + 23, by - 1, 5, 5, OL); px(bx + 24, by, 3, 4, '#6a5f54'); px(bx + 24, by, 3, 1, '#8a7c6e'); px(bx + 26, by + 1, 1, 3, '#4a423a');
      px(bx + 4, by + 2, 26, 2, p[3]); px(bx + 2, by + 4, 30, 2, p[2]); px(bx + 1, by + 6, 32, 2, p[2]); px(bx + 4, by + 2, 26, 1, 'rgba(255,255,255,.22)'); px(bx + 1, by + 7, 32, 1, 'rgba(0,0,0,.28)');
      for (x = 3; x < 31; x += 4) { px(bx + x, by + 4, 1, 1, 'rgba(0,0,0,.28)'); px(bx + x + 2, by + 6, 1, 1, 'rgba(0,0,0,.28)'); px(bx + x + 1, by + 5, 1, 1, 'rgba(255,255,255,.12)'); }
      px(bx + 3, by + 9, 28, 14, p[0]); px(bx + 28, by + 9, 3, 14, p[1]); px(bx + 3, by + 9, 28, 1, 'rgba(0,0,0,.3)'); px(bx + 3, by + 10, 1, 13, 'rgba(255,255,255,.18)');
      for (k = 12; k < 22; k += 3) px(bx + 4, by + k, 26, 1, 'rgba(0,0,0,.07)');
      px(bx + 3, by + 21, 28, 2, '#5a554a'); px(bx + 3, by + 21, 28, 1, '#6e685c');
      if ((h >>> 5) % 3 === 0) { px(bx + 8, by - 3, 1, 5, '#4a4d57'); px(bx + 6, by - 2, 5, 1, '#4a4d57'); px(bx + 7, by - 1, 3, 1, '#4a4d57'); }
      if (v === 1) { px(bx + 9, by + 2, 7, 6, OL); px(bx + 10, by + 3, 5, 4, done ? WIN_ON : WIN_OFF); px(bx + 12, by + 3, 1, 4, '#3a342e'); px(bx + 9, by + 2, 7, 1, p[3]); }
      win(bx + 6, by + 11, done, !done); win(bx + 22, by + 11, done, !done);
      if (done) { px(bx + 13, by + 12, 8, 11, OL); px(bx + 14, by + 13, 6, 10, '#17120e'); px(bx + 15, by + 15, 4, 8, '#4a3626'); px(bx + 15, by + 15, 4, 1, '#6a4e36'); px(bx + 20, by + 13, 2, 10, '#7a5638'); px(bx + 20, by + 13, 1, 10, '#96704a'); }
      else { px(bx + 13, by + 12, 8, 11, OL); px(bx + 14, by + 13, 6, 10, '#6b4a32'); px(bx + 14, by + 13, 1, 10, '#84603f'); px(bx + 15, by + 14, 4, 3, '#5a3e2a'); px(bx + 15, by + 18, 4, 4, '#5a3e2a'); px(bx + 18, by + 18, 1, 1, '#d8c070'); px(bx + 12, by + 15, 10, 1, WOOD); px(bx + 12, by + 19, 10, 1, '#75664a'); px(bx + 13, by + 15, 1, 1, '#4a4030'); px(bx + 20, by + 19, 1, 1, '#4a4030'); }
      if (v === 2) { px(bx + 11, by + 10, 12, 2, OL); px(bx + 11, by + 10, 12, 1, p[3]); px(bx + 11, by + 12, 1, 11, '#e8e0cc'); px(bx + 22, by + 12, 1, 11, '#e8e0cc'); }
      px(bx + 12, by + 23, 10, 1, '#a39f8c');
      if ((h >>> 7) % 2) { px(bx + 3, by + 19, 4, 4, '#2f5a30'); px(bx + 3, by + 19, 3, 2, '#4a7a3e'); px(bx + 4, by + 19, 1, 1, done ? '#e86a7a' : '#6a8a4e'); }
      if ((h >>> 8) % 2) { px(bx + 27, by + 20, 4, 3, '#2f5a30'); px(bx + 27, by + 20, 3, 1, '#4a7a3e'); }
    }
    function store(bx, by, h, done) {
      var aw = AWN[h % AWN.length], x, y;
      px(bx + 1, by + 4, 32, 19, OL); px(bx + 4, by - 1, 26, 8, OL);
      px(bx + 2, by + 5, 30, 18, '#d6cfbb'); px(bx + 29, by + 5, 3, 18, '#aaa38f'); px(bx + 2, by + 5, 1, 18, '#ebe5d4'); px(bx + 2, by + 21, 30, 2, '#5a554a');
      px(bx + 5, by, 24, 6, '#22201c'); px(bx + 6, by + 1, 22, 4, aw); px(bx + 6, by + 1, 22, 1, 'rgba(255,255,255,.3)'); px(bx + 6, by + 4, 22, 1, 'rgba(0,0,0,.25)'); for (var k = 0; k < 5; k++) px(bx + 8 + k * 4, by + 2, 2, 2, '#f1f0e6');
      for (x = 0; x < 32; x++) { var c = (x >> 2) % 2 ? aw : '#f1f0e6'; px(bx + 1 + x, by + 7, 1, 3, c); if (x % 4 !== 3) px(bx + 1 + x, by + 10, 1, 1, c); } px(bx + 1, by + 7, 32, 1, 'rgba(255,255,255,.3)'); px(bx + 1, by + 9, 32, 1, 'rgba(0,0,0,.14)'); px(bx + 2, by + 11, 30, 1, 'rgba(0,0,0,.22)');
      px(bx + 4, by + 13, 15, 8, '#3a342e'); px(bx + 5, by + 14, 13, 6, done ? WIN_ON : WIN_OFF);
      if (done) { px(bx + 5, by + 14, 13, 1, '#fff2b0'); px(bx + 6, by + 17, 3, 3, '#c8483a'); px(bx + 6, by + 17, 3, 1, '#e86a5a'); px(bx + 10, by + 16, 3, 4, '#3f8a52'); px(bx + 14, by + 18, 3, 2, '#3f7fb8'); px(bx + 5, by + 20, 13, 1, '#8a6800'); }
      else { px(bx + 5, by + 14, 3, 1, '#3a3f4c'); px(bx + 3, by + 15, 17, 1, WOOD); px(bx + 3, by + 18, 17, 1, '#75664a'); }
      px(bx + 21, by + 12, 9, 11, OL);
      if (done) { px(bx + 22, by + 13, 7, 10, '#17120e'); px(bx + 23, by + 16, 5, 7, '#4a3626'); px(bx + 22, by + 13, 7, 2, '#8a8e98'); px(bx + 22, by + 14, 7, 1, '#5e616a'); px(bx + 30, by + 17, 3, 3, '#b8853a'); px(bx + 30, by + 17, 3, 1, '#d8a654'); }
      else { px(bx + 22, by + 13, 7, 10, '#8a8e98'); for (y = 14; y < 23; y += 2) px(bx + 22, by + y, 7, 1, '#5e616a'); px(bx + 25, by + 21, 1, 1, '#d8c070'); }
      px(bx + 20, by + 23, 11, 1, '#a39f8c');
    }
    /* 눈이 얹힐 지붕 자리(칸마다 꼴이 달라서 그릴 때 적어 둔다): [x, y, 너비] */
    var ROOF = {}, houseA = house, storeA = store;
    function doorWin(bx, by, dx, done) { px(bx + dx - 1, by + 12, 8, 11, OL); if (done) { px(bx + dx, by + 13, 6, 10, '#17120e'); px(bx + dx + 1, by + 15, 4, 8, '#4a3626'); px(bx + dx + 6, by + 13, 2, 10, '#7a5638'); } else { px(bx + dx, by + 13, 6, 10, '#6b4a32'); px(bx + dx, by + 13, 1, 10, '#84603f'); px(bx + dx + 4, by + 18, 1, 1, '#d8c070'); px(bx + dx - 2, by + 15, 10, 1, WOOD); px(bx + dx - 2, by + 19, 10, 1, '#75664a'); } }
    function sw(x, y, w, h, lit, board) { px(x - 1, y - 1, w + 2, h + 2, OL); px(x, y, w, h, lit ? WIN_ON : WIN_OFF); if (lit) px(x, y, w, 1, '#fff2b0'); else px(x, y, 1, 1, '#3a3f4c'); if (board) px(x - 1, y + (h >> 1), w + 2, 1, WOOD); }
    /* 집 B: 평지붕 2층(콘크리트) · 옥상 물탱크 */
    function houseB(bx, by, p, done, h) {
      px(bx + 2, by + 1, 30, 22, OL); px(bx + 3, by + 2, 28, 20, p[0]); px(bx + 27, by + 2, 4, 20, p[1]); px(bx + 3, by + 2, 1, 20, 'rgba(255,255,255,.2)'); px(bx + 2, by + 1, 30, 2, p[2]); px(bx + 2, by + 1, 30, 1, p[3]); px(bx + 3, by + 11, 28, 1, 'rgba(0,0,0,.22)'); px(bx + 3, by + 21, 28, 1, '#5a554a');
      px(bx + 21, by - 3, 8, 5, OL); px(bx + 22, by - 2, 6, 3, '#8a8e98'); px(bx + 22, by - 2, 6, 1, '#b0b4be'); px(bx + 6, by - 1, 4, 3, OL); px(bx + 7, by, 2, 1, '#70757f');
      [6, 14, 22].forEach(function (o, q) { sw(bx + o, by + 5, 4, 4, done && (q + h) % 3 !== 0, !done && q === 1); });
      sw(bx + 6, by + 14, 6, 5, done, !done); doorWin(bx, by, 19, done); px(bx + 17, by + 23, 10, 1, '#a39f8c');
      ROOF.cur = [2, 0, 30];
    }
    /* 집 C: 낮은 지붕에 차고 딸린 단층 */
    function houseC(bx, by, p, done, h) {
      px(bx, by + 5, 34, 7, OL); px(bx + 2, by + 11, 30, 12, OL); px(bx + 3, by + 4, 28, 2, OL); px(bx + 4, by + 5, 26, 1, p[3]); px(bx + 1, by + 6, 32, 5, p[2]); px(bx + 1, by + 6, 32, 1, p[3]); px(bx + 1, by + 10, 32, 1, 'rgba(0,0,0,.3)'); for (var x = 3; x < 32; x += 4) px(bx + x, by + 8, 1, 1, 'rgba(0,0,0,.28)');
      px(bx + 3, by + 11, 28, 11, p[0]); px(bx + 28, by + 11, 3, 11, p[1]); px(bx + 3, by + 21, 28, 1, '#5a554a');
      px(bx + 4, by + 13, 14, 10, OL);
      if (done) { px(bx + 5, by + 14, 12, 9, '#17120e'); px(bx + 5, by + 14, 12, 2, '#8a8e98'); px(bx + 7, by + 18, 8, 4, ['#8a4234', '#44546a', '#7a7866'][h % 3]); px(bx + 8, by + 17, 6, 2, '#55626e'); px(bx + 7, by + 21, 2, 2, BK); px(bx + 13, by + 21, 2, 2, BK); }
      else { px(bx + 5, by + 14, 12, 9, '#9a9ea8'); for (var y = 15; y < 23; y += 2) px(bx + 5, by + y, 12, 1, '#70757f'); px(bx + 10, by + 21, 2, 1, '#d8c070'); }
      px(bx + 19, by + 13, 6, 10, OL); px(bx + 20, by + 14, 4, 9, done ? '#17120e' : '#6b4a32'); if (done) px(bx + 21, by + 16, 2, 7, '#4a3626'); else px(bx + 22, by + 18, 1, 1, '#d8c070');
      sw(bx + 27, by + 14, 3, 4, done, false); px(bx + 26, by + 2, 4, 5, OL); px(bx + 27, by + 3, 2, 3, '#6a5f54');
      ROOF.cur = [1, 5, 32];
    }
    /* 집 D: 계단 박공의 벽돌집 · 발코니 */
    function houseD(bx, by, p, done, h) {
      var br = ['#a8604a', '#8f5240', '#b87a5a'][h % 3], bd = mix(br, '#000000', 0.25), x, y;
      px(bx + 12, by - 1, 10, 4, OL); px(bx + 8, by + 1, 18, 4, OL); px(bx + 4, by + 3, 26, 20, OL);
      px(bx + 13, by, 8, 3, br); px(bx + 9, by + 2, 16, 3, br); px(bx + 5, by + 4, 24, 18, br); px(bx + 26, by + 4, 3, 18, bd); px(bx + 13, by, 8, 1, mix(br, '#ffffff', 0.25)); px(bx + 5, by + 4, 4, 1, mix(br, '#ffffff', 0.25)); px(bx + 25, by + 4, 4, 1, mix(br, '#ffffff', 0.25));
      for (y = 6; y < 22; y += 3) for (x = 6 + (y % 2) * 3; x < 27; x += 6) px(bx + x, by + y, 3, 1, bd);
      sw(bx + 15, by + 2, 4, 3, done, false); sw(bx + 8, by + 8, 5, 5, done, !done); sw(bx + 21, by + 8, 5, 5, done && h % 2 === 0, !done);
      px(bx + 6, by + 14, 22, 1, OL); for (x = 7; x < 28; x += 3) px(bx + x, by + 13, 1, 2, OL);
      doorWin(bx, by, 14, done); px(bx + 13, by + 11, 8, 1, OL); px(bx + 5, by + 21, 24, 1, '#5a554a'); px(bx + 12, by + 23, 10, 1, '#a39f8c');
      ROOF.cur = [12, -1, 10];
    }
    house = function (bx, by, p, done, h) { var sh = (h >>> 12) % 5; ROOF.cur = [4, 1, 26]; if (sh === 1) houseB(bx, by, p, done, h); else if (sh === 2) houseC(bx, by, p, done, h); else if (sh === 3) houseD(bx, by, p, done, h); else houseA(bx, by, p, done, h); };
    /* 가게 B: 약국(흰 벽 · 초록 십자 간판) */
    function storeB(bx, by, h, done) {
      px(bx + 1, by + 3, 32, 20, OL); px(bx + 2, by + 4, 30, 18, '#e4e6e0'); px(bx + 28, by + 4, 4, 18, '#b8bcb4'); px(bx + 2, by + 4, 30, 2, '#3f8a52'); px(bx + 2, by + 4, 30, 1, '#6ac46a'); px(bx + 2, by + 21, 30, 1, '#5a554a');
      px(bx + 12, by - 3, 10, 9, OL); px(bx + 13, by - 2, 8, 7, '#f4f6f0'); var gc = done && Math.floor(T * 2) % 2 ? '#8af08a' : '#3f8a52'; px(bx + 16, by - 1, 2, 5, gc); px(bx + 14, by + 1, 6, 1, gc); px(bx + 14, by + 1, 6, 2, gc);
      sw(bx + 4, by + 9, 11, 9, done, !done); if (done) { px(bx + 5, by + 12, 3, 3, '#c8483a'); px(bx + 9, by + 11, 2, 4, '#3f7fb8'); px(bx + 12, by + 13, 2, 2, '#f4f6f0'); px(bx + 4, by + 15, 11, 1, '#8a6800'); } else for (var y = 10; y < 18; y += 2) px(bx + 4, by + y, 11, 1, '#3a3f4c');
      px(bx + 18, by + 9, 11, 14, OL); px(bx + 19, by + 10, 9, 13, done ? '#cfe8f4' : '#4a5560'); px(bx + 23, by + 10, 1, 13, OL); if (done) px(bx + 19, by + 10, 9, 1, '#ffffff'); else { px(bx + 17, by + 14, 13, 1, WOOD); px(bx + 17, by + 18, 13, 1, '#75664a'); }
      px(bx + 17, by + 23, 13, 1, '#a39f8c'); ROOF.cur = [2, 3, 30];
    }
    /* 가게 C: 마트(가로로 긴 간판 · 통유리 · 손수레) */
    function storeC(bx, by, h, done) {
      var sc = AWN[h % AWN.length], x;
      px(bx, by + 2, 34, 21, OL); px(bx + 1, by + 9, 32, 13, '#c9c4b4'); px(bx + 29, by + 9, 4, 13, '#a39e8e'); px(bx + 1, by + 21, 32, 1, '#5a554a');
      px(bx + 1, by + 3, 32, 6, sc); px(bx + 1, by + 3, 32, 1, 'rgba(255,255,255,.35)'); px(bx + 1, by + 8, 32, 1, 'rgba(0,0,0,.3)'); for (x = 4; x < 30; x += 5) { px(bx + x, by + 5, 3, 2, done ? '#fff6c8' : '#f1f0e6'); px(bx + x + 1, by + 4, 1, 4, done ? '#fff6c8' : '#f1f0e6'); }
      px(bx + 2, by + 11, 30, 10, OL); px(bx + 3, by + 12, 12, 8, done ? WIN_ON : WIN_OFF); px(bx + 20, by + 12, 11, 8, done ? WIN_ON : WIN_OFF);
      if (done) { px(bx + 3, by + 12, 12, 1, '#fff2b0'); px(bx + 20, by + 12, 11, 1, '#fff2b0'); for (x = 0; x < 4; x++) { px(bx + 4 + x * 3, by + 15, 2, 2, AWN[(x + h) % 4]); px(bx + 21 + x * 3, by + 17, 2, 2, AWN[(x + h + 1) % 4]); } px(bx + 3, by + 17, 12, 1, '#8a6800'); px(bx + 20, by + 15, 11, 1, '#8a6800'); px(bx + 16, by + 12, 3, 10, '#17120e'); }
      else { px(bx + 2, by + 14, 30, 1, WOOD); px(bx + 2, by + 18, 30, 1, '#75664a'); px(bx + 16, by + 12, 3, 10, '#70757f'); }
      px(bx + 14, by + 23, 7, 1, '#a39f8c'); if (done) { px(bx + 28, by + 18, 5, 4, OL); px(bx + 29, by + 19, 3, 2, '#8a8e98'); px(bx + 28, by + 22, 1, 1, BK); px(bx + 32, by + 22, 1, 1, BK); }
      ROOF.cur = [1, 2, 32];
    }
    store = function (bx, by, h, done) { var sh = (h >>> 12) % 3; ROOF.cur = [5, -1, 24]; if (sh === 1) storeB(bx, by, h, done); else if (sh === 2) storeC(bx, by, h, done); else storeA(bx, by, h, done); };
    function crate(x, y) { px(x, y, 9, 8, BK); px(x + 1, y + 1, 7, 6, '#f0b400'); px(x + 1, y + 1, 7, 1, '#ffd95a'); px(x + 4, y + 1, 1, 6, '#8a6800'); px(x + 1, y + 4, 7, 1, '#8a6800'); }
    function lamp(x, y, on) { px(x, y, 1, 13, '#2b2e36'); px(x - 1, y + 12, 3, 1, '#2b2e36'); px(x - 2, y - 1, 5, 2, '#2b2e36'); px(x - 1, y + 1, 3, 1, on ? '#fff2b0' : '#8a8e98'); if (!on) return; g.fillStyle = 'rgba(255,230,150,.13)'; g.beginPath(); g.moveTo(x - 1, y + 2); g.lineTo(x + 2, y + 2); g.lineTo(x + 7, y + 13); g.lineTo(x - 6, y + 13); g.fill(); }

    /* 거점(아래 띠): 지은 시설 넷이 그림으로 보인다. 지으면 그 시설이 들썩이고 먼지가 인다. 팻말의 숫자는 지은 수 */
    var BASE_Y = 0, bparts = [], ob = document.createElement('canvas'); ob.width = 230; ob.height = 30; var og = ob.getContext('2d'), ot = tools(og);
    function plate(x, y, n) { var s2 = String(n), w = s2.length * 4 + 3; px(x - (w >> 1) - 1, y - 1, w + 2, 9, OL); px(x - (w >> 1), y, w, 7, n ? '#17180f' : '#3a382f'); t.num(s2, x - (w >> 1) + 2, y + 1, n ? '#ffd95a' : '#8a887c'); }
    function lot(x, y) { for (var q = 0; q < 30; q += 4) { px(x + q, y + 20, 2, 1, '#8a8676'); px(x + q, y + 8, 2, 1, '#6e6a5a'); } px(x, y + 9, 1, 11, '#6e6a5a'); px(x + 30, y + 9, 1, 11, '#6e6a5a'); }
    var MILE = [10, 25, 50, 100];
    function stageOf(n) { var st = 0; MILE.forEach(function (m) { if (n >= m) st++; }); return Math.min(3, st); }
    function tentAt(cx, y, hgt, c1, c2, c3) { for (var r = 0; r < hgt; r++) { px(cx - r, y + r, r * 2 + 2, 1, r % 4 === 3 ? c2 : c1); px(cx - r, y + r, 1, 1, c3); } px(cx - hgt, y + hgt, hgt * 2 + 2, 1, OL); px(cx - 1, y + hgt - 6, 4, 6, '#2b2620'); px(cx, y + hgt - 5, 2, 5, '#17120e'); }
    function tank(x, y, w, h) { px(x - 1, y - 1, w + 2, h + 2, OL); px(x, y, w, h, '#3f7fb8'); px(x, y, 2, h, '#6aa6d8'); px(x + w - 2, y, 2, h, '#275a8c'); for (var q = 3; q < h; q += 4) px(x, y + q, w, 1, '#275a8c'); }
    /* 시설 그림: st(0~3)는 2배 고비(10 · 25 · 50곳)를 넘을 때마다 하나씩 오른다. 단계마다 눈에 띄게 커진다 */
    var DRAWB = [
      function (x, y, st) {      /* 수색조: 천막 → 모닥불과 짐 → 큰 천막 → 망루 */
        if (st >= 3) { px(x, y + 5, 1, 16, OL); px(x + 7, y + 5, 1, 16, OL); px(x + 1, y + 10, 6, 1, '#5a4634'); px(x + 1, y + 15, 6, 1, '#5a4634'); px(x - 1, y + 4, 10, 2, OL); px(x, y + 4, 8, 1, '#96784e'); px(x - 1, y - 1, 10, 2, OL); px(x, y - 1, 8, 1, '#7a3b2e'); px(x + 3, y + 1, 3, 3, '#f1c9a0'); px(x + 3, y + 1, 3, 1, '#3a3028'); }
        if (st >= 2) tentAt(x + 22, y + 3, 17, '#7f8f6a', '#66754f', '#a3b38a');
        tentAt(x + (st >= 2 ? 13 : 16), y + 9, 11, '#9a8a64', '#75664a', '#b8a67a');
        var fx = x + (st >= 2 ? 13 : 16); px(fx + 1, y + 3, 1, 7, OL); px(fx + 2, y + 3, 5, 3, Math.floor(T * 3) % 2 ? '#c8483a' : '#b23a30'); px(fx + 2, y + 3, 5, 1, '#e86a5a');
        if (st >= 1) { var f = Math.floor(T * 7) % 2; px(x + 27, y + 19, 6, 2, OL); px(x + 28, y + 19, 4, 1, '#5a4634'); px(x + 28, y + 16 - f, 3, 3 + f, '#e8762a'); px(x + 29, y + 17, 1, 2, '#ffd95a'); g.fillStyle = 'rgba(255,170,60,.14)'; g.fillRect(x + 24, y + 13, 12, 9); }
      },
      function (x, y, st) {      /* 텃밭: 밭 하나 → 둘 → 셋 → 온실 */
        var beds = Math.min(3, st + 1), grow = 2 + st;
        for (var b = 0; b < beds; b++) { var bx2 = x + 1 + b * 11, by2 = y + 14; px(bx2, by2 - 1, 10, 8, OL); px(bx2 + 1, by2, 8, 6, '#7a5638'); px(bx2 + 1, by2, 8, 1, '#96704a'); px(bx2 + 1, by2 + 1, 8, 2, '#3a2c20');
          for (var q = 0; q < 3; q++) { var sw = Math.floor(T * 2 + q + b) % 4 === 0 ? 1 : 0; px(bx2 + 2 + q * 3, by2 + 1 - grow, 1, grow, '#3f8a52'); px(bx2 + 1 + q * 3 + sw, by2 - grow, 2, 1, '#6ac46a'); if (st >= 1) px(bx2 + 3 + q * 3, by2 - grow + 2, 1, 1, '#6ac46a'); if (st >= 2 && (q + b) % 2) px(bx2 + 2 + q * 3, by2 - grow + 1, 2, 2, '#c8483a'); } }
        if (st >= 3) { g.fillStyle = 'rgba(200,232,244,.2)'; g.fillRect(x, y + 4, 34, 17); px(x, y + 3, 34, 1, '#cfe8f4'); px(x - 1, y + 4, 1, 17, '#cfe8f4'); px(x + 34, y + 4, 1, 17, '#cfe8f4'); px(x + 11, y + 4, 1, 17, 'rgba(207,232,244,.6)'); px(x + 22, y + 4, 1, 17, 'rgba(207,232,244,.6)'); px(x + 3, y + 1, 28, 1, '#cfe8f4'); px(x + 1, y + 2, 32, 1, '#cfe8f4'); }
      },
      function (x, y, st) {      /* 정수기: 통 하나 → 작은 통 추가 → 급수탑 → 통 둘과 배관 */
        var up = st >= 2 ? 5 : 0, w = st >= 2 ? 18 : 14, tx = x + (st >= 2 ? 6 : 9);
        px(tx + 1, y + 16 - up, 2, 5 + up, OL); px(tx + w - 3, y + 16 - up, 2, 5 + up, OL); if (st >= 2) { px(tx + 3, y + 15, w - 6, 1, '#5e616a'); px(tx + 3, y + 18, w - 6, 1, '#5e616a'); }
        tank(tx, y + 6 - up, w, 10);
        px(tx + 2, y + 1 - up, w - 4, 2, OL); px(tx + 3, y + 2 - up, w - 6, 1, '#8a8e98'); px(tx + (w >> 1) - 3, y + 3 - up, 6, 2, OL); px(tx + (w >> 1) - 2, y + 3 - up, 4, 2, '#5e616a');
        px(tx + w, y + 13 - up, 4, 2, OL); px(tx + w + 3, y + 14 - up, 1, 3, OL); var dp = (T * 6) % (6 + up); px(tx + w + 3, y + 17 - up + Math.floor(dp), 1, 1, '#9ad0ff'); px(tx + w + 1, y + 20, 5, 1, '#6aa6d8');
        if (st >= 1) tank(x + 1, y + 13, 4, 7);
        if (st >= 3) { tank(x + 28, y + 9, 6, 11); px(x + 24, y + 11, 5, 1, '#8a8e98'); px(x + 5, y + 16, 3, 1, '#8a8e98'); }
      },
      function (x, y, st) {      /* 작업장: 헛간 → 불 켜진 창과 모루 → 높은 굴뚝과 기중기 → 톱니 간판 */
        var q;
        px(x + 2, y + 6, 22, 15, OL); px(x + 3, y + 7, 20, 13, '#7c808a'); for (q = 5; q < 22; q += 3) px(x + q, y + 7, 1, 13, '#666a74'); px(x + 1, y + 4, 24, 4, OL); px(x + 2, y + 5, 22, 2, '#4a4d57'); px(x + 2, y + 5, 22, 1, '#70757f');
        var ch = st >= 2 ? 6 : 0; px(x + 18, y - 1 - ch, 5, 6 + ch, OL); px(x + 19, y - ch, 3, 5 + ch, '#5a5148'); if (st >= 2) px(x + 19, y - ch + 2, 3, 1, '#c8483a');
        for (q = 0; q <= (st >= 2 ? 2 : 0); q++) { var sp2 = (T * 5 + q * 2) % 6; px(x + 20 + (Math.floor(T * 7 + q) % 3 - 1), y - 2 - ch - Math.floor(sp2), 1, 1, sp2 < 3 ? '#ffd95a' : '#e8762a'); }
        px(x + 6, y + 11, 8, 9, OL); px(x + 7, y + 12, 6, 8, Math.floor(T * 6) % 3 ? '#e8762a' : '#f0a040'); px(x + 8, y + 15, 4, 5, '#ffd95a');
        if (st >= 1) { px(x + 15, y + 11, 6, 5, OL); px(x + 16, y + 12, 4, 3, '#ffd95a'); px(x + 18, y + 12, 1, 3, OL); px(x + 26, y + 16, 6, 2, OL); px(x + 27, y + 18, 4, 1, OL); px(x + 28, y + 19, 2, 2, OL); px(x + 26, y + 16, 6, 1, '#8a8e98'); }
        if (st >= 2) { px(x + 28, y + 2, 1, 14, OL); px(x + 24, y + 2, 10, 1, OL); px(x + 33, y + 3, 1, 4 + Math.floor(T * 1.5) % 3, '#8a8e98'); px(x + 32, y + 7 + Math.floor(T * 1.5) % 3, 3, 2, '#b8853a'); }
        if (st >= 3) { var gf = Math.floor(T * 4) % 2; px(x + 5, y - 3, 9, 8, OL); spr(x + 6, y - 2, gf ? ['.#.#.#.', '#######', '.##.##.', '###.###', '.##.##.', '#######'] : ['#.#.#.#', '.#####.', '###.###', '.##.##.', '###.###', '.#####.'], { '#': '#f0b400' }); }
      }
    ];
    function base(dt) {
      var x, k, keep = [px, spr, g, t]; px = ot.px; spr = ot.spr; g = og; t = ot;
      px(0, BASE_Y, 230, 30, '#57503f'); for (k = 0; k < 40; k++) px(hash(k, 91) % 184, BASE_Y + 4 + hash(k, 17) % 22, 2, 1, k % 2 ? '#4a4435' : '#655d49');
      for (k = 0; k < 4; k++) {
        var n = A.b[k], x0 = 1 + k * 46, st = A.stage[k], age = T - A.pop[k], up = age < 0.35 ? Math.round(Math.sin(age / 0.35 * Math.PI) * 4) : 0, big = A.popBig[k] > 0 && T - A.popBig[k] < 0.9;
        g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(x0 + 2, BASE_Y + 24, 30, 2);
        if (n > 0) { DRAWB[k](x0, BASE_Y + 3 - up, st); if (age < 0.3) { g.fillStyle = 'rgba(255,246,200,' + (0.6 * (1 - age / 0.3)).toFixed(2) + ')'; g.fillRect(x0 - 1, BASE_Y + 3 - up, 36, 22); } } else lot(x0, BASE_Y + 4);
        if (big) { var ba = (T - A.popBig[k]) / 0.9, rr = Math.round(ba * 22); px(x0 + 17 - rr, BASE_Y + 14, rr * 2, 1, 'rgba(255,217,90,' + (1 - ba).toFixed(2) + ')'); px(x0 + 17, BASE_Y + 14 - Math.min(11, rr), 1, Math.min(22, rr * 2), 'rgba(255,217,90,' + (1 - ba).toFixed(2) + ')'); }
        /* 다음 2배까지: 지을 때마다 한 칸씩 찬다 */
        var fr = A.frac[k];
        px(x0, BASE_Y + 26, 34, 3, OL); px(x0 + 1, BASE_Y + 27, 32, 1, '#2b2e36'); px(x0 + 1, BASE_Y + 27, Math.round(32 * Math.min(1, fr)), 1, fr >= 1 ? '#fff6c8' : '#f0b400');
        plate(x0 + 38, BASE_Y + 6, n);
        for (var sI = 0; sI < 4; sI++) px(x0 + 35 + (sI % 2) * 4, BASE_Y + 16 + (sI >> 1) * 4, 3, 3, sI < A.tier[k] ? '#ffd95a' : '#3a382f');      /* 넘은 고비 수 */
      }
      /* 다섯째 칸: 순찰조(레벨만큼 점이 켜진다) */
      var pa = T - A.popP, pu = pa < 0.35 ? Math.round(Math.sin(pa / 0.35 * Math.PI) * 4) : 0;
      if (A.patrol > 0) { g.fillStyle = 'rgba(255,240,170,.3)'; g.beginPath(); g.moveTo(203, 14 - pu); g.lineTo(218, 9 - pu); g.lineTo(218, 22 - pu); g.fill(); t.man(196, 9 - pu, { h: '#3f7fb8', H: '#275a8c', v: '#3f7fb8', w: '#ffd95a' }, A.on ? Math.floor(T * 3) % 2 : 0, 1); if (pa < 0.3) { g.fillStyle = 'rgba(255,246,200,' + (0.6 * (1 - pa / 0.3)).toFixed(2) + ')'; g.fillRect(184, 0, 46, 26); } } else lot(190, 4);
      for (k = 0; k < 5; k++) px(187 + k * 8, 26, 6, 2, k < A.patrol ? '#ffd95a' : '#3a382f');
      bparts = bparts.filter(function (p) { p.life -= dt; p.vy += 60 * dt; p.x += p.vx * dt; p.y += p.vy * dt; if (p.life > 0) px(p.x, p.y, 2, 2, p.c); return p.life > 0; });
      px = keep[0]; spr = keep[1]; g = keep[2]; t = keep[3];
    }
    aBuilt = function (i, hit) { A.pop[i] = T; var x0 = 1 + i * 46; if (hit) A.popBig[i] = T;
      for (var q = 0; q < (hit ? 26 : 8); q++) bparts.push({ x: x0 + 4 + Math.random() * 26, y: BASE_Y + 20, vx: (Math.random() - 0.5) * (hit ? 60 : 26), vy: -18 - Math.random() * (hit ? 50 : 22), life: hit ? 1 : 0.6, c: q % 3 && !hit ? '#d8cfb4' : '#ffd95a' });
      if (hit) aSay(BLD[i].name + ' 2배!', 92, 70, 'big'); };

    /* 가끔 벌어지는 일: 보급 트럭 · 번개(비) · 별똥별(밤) · 새 떼(아침). 뒤질 때는 짐 든 사람이 뛰어나오고 까마귀가 날아간다 */
    function events(dt, wi) {
      var E = A.evT, k;
      E.truck -= dt; if (E.truck <= 0) { E.truck = 14 + Math.random() * 12; A.ev.push({ type: 'truck', x: -30, row: Math.floor(Math.random() * 4), t: 0 }); }
      if (wi === 3) { E.bolt -= dt; if (E.bolt <= 0) { E.bolt = 5 + Math.random() * 7; A.flash = 0.3; A.boltX = 20 + Math.random() * 140; } }
      if (wi === 1) { E.star -= dt; if (E.star <= 0) { E.star = 5 + Math.random() * 8; A.ev.push({ type: 'star', x: 40 + Math.random() * 130, y: 1, t: 0 }); } }
      if (wi === 2) { E.bird -= dt; if (E.bird <= 0) { E.bird = 8 + Math.random() * 6; A.ev.push({ type: 'bird', x: -12, y: 3 + Math.random() * 5, t: 0 }); } }
      A.ev = A.ev.filter(function (e) {
        e.t += dt;
        if (e.type === 'run') { if (e.t < 0.25) e.y += 20 * dt; else e.x += e.dir * 46 * dt; if (e.x < -10 || e.x > 190) return false;
          var bxx = e.x + (e.dir > 0 ? -3 : 6); px(bxx - 1, e.y + 3, 5, 5, OL); px(bxx, e.y + 4, 3, 3, e.gold ? '#f0b400' : '#b8853a'); px(bxx, e.y + 4, 3, 1, e.gold ? '#ffd95a' : '#d8a654');
          t.man(e.x, e.y, { h: '#3a3028', v: '#6a7a4a' }, Math.floor(T * 10) % 2, e.dir); return true; }
        if (e.type === 'crow') { e.x += e.dir * 26 * dt; e.y -= 22 * dt; if (e.y < -4) return false; spr(e.x, e.y, Math.floor(T * 10) % 2 ? ['#.#', '.#.'] : ['...', '###'], { '#': '#101216' }); return true; }
        if (e.type === 'star') { if (e.t > 0.6) return false; for (k = 0; k < 6; k++) px(e.x - e.t * 60 + k * 2, e.y + e.t * 16 - k * 0.5, 1, 1, 'rgba(255,246,200,' + (1 - k / 6).toFixed(2) + ')'); return true; }
        if (e.type === 'bird') { e.x += 30 * dt; if (e.x > 196) return false; for (k = 0; k < 5; k++) spr(e.x - k * 6, e.y + Math.abs(k - 2) * 2, Math.floor(T * 6 + k) % 2 ? ['#.#', '.#.'] : ['...', '###'], { '#': '#3a4656' }); return true; }
        if (e.type === 'truck') { e.x += 34 * dt; if (e.x > 190) return false; var ty = ATOP + e.row * ARH + 22, tx = Math.round(e.x);
          g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(tx, ty + 10, 25, 1);
          px(tx - 1, ty - 1, 18, 10, OL); px(tx, ty, 16, 8, '#5f7a56'); px(tx, ty, 16, 2, '#7a966e'); px(tx + 5, ty, 1, 8, '#4a6044'); px(tx + 11, ty, 1, 8, '#4a6044');
          px(tx + 16, ty + 1, 9, 8, OL); px(tx + 17, ty + 2, 7, 6, '#c8922a'); px(tx + 20, ty + 3, 3, 3, '#9ad0ff'); px(tx + 17, ty + 2, 7, 1, '#e8b85a');
          px(tx + 2, ty + 8, 4, 3, BK); px(tx + 3, ty + 9, 2, 1, '#70757f'); px(tx + 18, ty + 8, 4, 3, BK); px(tx + 19, ty + 9, 2, 1, '#70757f');
          if (wi === 1 || wi === 3 || wi === 4) { g.fillStyle = 'rgba(255,240,170,.3)'; g.beginPath(); g.moveTo(tx + 25, ty + 6); g.lineTo(tx + 44, ty + 2); g.lineTo(tx + 44, ty + 11); g.fill(); px(tx + 24, ty + 6, 1, 2, '#fff6c8'); }
          return true; }
        return false;
      });
      if (A.flash > 0) { A.flash -= dt; var fa = Math.max(0, A.flash / 0.3); if (fa > 0.5) { var bx3 = A.boltX, by3 = 0; for (k = 0; k < 7; k++) { var nx3 = bx3 + (hash(k, Math.floor(A.boltX)) % 7 - 3); px(Math.min(bx3, nx3), by3, Math.abs(nx3 - bx3) + 1, 1, '#fff6c8'); px(nx3, by3, 1, 3, '#fff6c8'); bx3 = nx3; by3 += 3; } } g.fillStyle = 'rgba(235,240,255,' + (0.45 * fa).toFixed(2) + ')'; g.fillRect(0, 0, 184, 150); }
    }
    function draw(dt) {
      var x, y, r, i, k;
      /* 하늘 · 해나 달 · 구름 · 먼 건물: 때와 날씨에 따라 달라진다 */
      A.gustIn -= dt; if (A.gustIn <= 0) { A.gustIn = 9 + Math.random() * 10; A.gustLen = 3 + Math.random() * 3; A.gust = A.gustLen; }
      if (A.gust > 0) A.gust -= dt;
      var gp = A.gust > 0 ? 1 - A.gust / A.gustLen : 1, wind = A.gust > 0 ? Math.min(1, Math.min(gp, 1 - gp) * 4) : 0; A.windX += (8 + wind * 150) * dt;
      var wx = aWx(), wi = aWi(), snow = aSnow(), cap = snow > 0.66 ? 3 : snow > 0.33 ? 2 : snow > 0.05 ? 1 : 0;
      for (y = 0; y < ATOP; y++) px(0, y, 184, 1, mix(wx.sky[0], wx.sky[1], y / (ATOP - 1)));
      if (wi === 0) { px(148, 5, 8, 8, '#ffe6a0'); px(146, 7, 12, 4, '#ffe6a0'); px(150, 3, 4, 12, '#ffe6a0'); px(149, 6, 6, 6, '#fff6d0'); }
      if (wi === 1) { for (k = 0; k < 22; k++) if ((Math.floor(T * 2) + k) % 7) px(hash(k, 41) % 184, hash(k, 43) % 11, 1, 1, k % 3 ? '#cfd6f0' : '#fff6c8'); px(30, 3, 7, 7, '#f4f0dc'); px(29, 5, 9, 3, '#f4f0dc'); px(32, 2, 3, 9, '#f4f0dc'); px(33, 3, 5, 5, wx.sky[0]); }
      if (wi === 2) { px(24, 4, 8, 8, '#fff6c8'); px(22, 6, 12, 4, '#fff6c8'); px(26, 2, 4, 12, '#fff6c8'); px(25, 5, 6, 6, '#ffffff'); }
      var cl = (T * (wi === 3 ? 4 : 1.5) + A.windX * 0.15) % 230, cc0 = wi === 3 ? 'rgba(60,66,76,.8)' : wi === 4 ? 'rgba(236,240,246,.7)' : wi === 1 ? 'rgba(70,84,130,.5)' : 'rgba(255,246,226,.6)';
      [[cl - 30, 3, 22], [cl + 70 > 214 ? cl + 70 - 244 : cl + 70, 6, 16], [cl + 140 > 214 ? cl + 140 - 244 : cl + 140, 2, 26]].forEach(function (c, ci) { if (ci === 2 && wi < 3) return; px(c[0], c[1], c[2], 2, cc0); px(c[0] + 4, c[1] - 1, c[2] - 9, 1, cc0); });
      for (x = 0; x < 184; x += 14) { var hh = 4 + hash(x, A.seed) % 8; px(x, ATOP - hh, 12, hh, wx.far[0]); px(x, ATOP - hh, 12, 1, wx.far[1]); px(x + 10, ATOP - hh, 2, hh, wx.far[2]); if (wi !== 2) { if (hash(x, 3) % 3 === 0) px(x + 3, ATOP - hh + 3, 2, 2, '#f2d08a'); if (hash(x, 8) % 4 === 0) px(x + 7, ATOP - hh + 2, 2, 2, '#f2d08a'); } }
      for (r = 0; r < 4; r++) {
        var by = ATOP + r * ARH;
        /* 마당: 풀밭 · 풀포기 · 울타리 */
        px(0, by, 184, 23, '#566342'); for (k = 0; k < 26; k++) { x = hash(k, r * 7 + A.seed) % 184; y = by + 2 + hash(k, r + 5) % 20; px(x, y, 1, 2, k % 3 ? '#44552f' : '#6e7d4e'); }
        px(0, by + 20, 184, 1, '#3f4a30');
        if (snow > 0) { g.fillStyle = 'rgba(240,244,250,' + (0.12 + 0.6 * snow).toFixed(2) + ')'; g.fillRect(0, by, 184, 23); }
        for (i = 0; i < 5; i++) {
          var idx = r * 5 + i, bx = AX0 + i * ACW, d = A.done[idx], h = hash(idx, A.seed), kd = A.kind[idx];
          g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(bx + 2, by + 22, 32, 2);
          if (kd === 1) store(bx, by, h, !!d); else house(bx, by, HW[h % HW.length], !!d, h);
          if (cap) { var rt = ROOF.cur; px(bx + rt[0], by + rt[1] - (cap > 1 ? 1 : 0), rt[2], cap, '#f4f6fa'); px(bx + rt[0] + 1, by + rt[1] + cap - (cap > 1 ? 1 : 0), rt[2] - 2, 1, '#cfd6e2'); if (cap > 1) px(bx + rt[0] + 3, by + rt[1] - 2, rt[2] - 8, 1, '#f4f6fa'); }
          if (cap > 2 && (h >>> 9) % 3 === 0) { px(bx + 27, by + 16, 5, 5, OL); px(bx + 28, by + 17, 3, 3, '#f4f6fa'); px(bx + 28, by + 13, 4, 4, OL); px(bx + 29, by + 14, 2, 2, '#f4f6fa'); px(bx + 30, by + 15, 1, 1, '#e8762a'); }
          if (!d) { g.fillStyle = 'rgba(14,16,34,.48)'; g.fillRect(bx, by - 1, 34, 24); if ((wi === 1 || wi === 3) && kd !== 1 && hash(idx, A.seed + Math.floor(T / 2.5)) % 6 === 0 && Math.floor(T * 2) % 5) { px(bx + 8, by + 14, 1, 1, '#ff4a3a'); px(bx + 10, by + 14, 1, 1, '#ff4a3a'); } if ((h >>> 10) % 4 === 0) spr(bx + 14, by, ['.##', '###', '.#.'], { '#': '#101216' }); }      /* 불 꺼진 집 · 지붕 위 까마귀 */
          else {
            if (kd !== 1 && [1, 2, 3].indexOf((h >>> 12) % 5) < 0) for (k = 0; k < 3; k++) { var ph = (T * 3 + k * 3 + idx) % 9; px(bx + 25 + Math.round(Math.sin(ph * 0.8 + idx) * 1.5), by - 2 - ph, ph > 5 ? 3 : 2, 2, 'rgba(240,232,214,' + (0.5 * (1 - ph / 9)).toFixed(2) + ')'); }      /* 굴뚝 연기: 사람이 든 집 */
            if (kd === 2) { crate(bx + 22, by + 15); if (Math.floor(T * 3 + idx) % 3 === 0) { px(bx + 32, by + 13, 1, 3, '#fff6c8'); px(bx + 31, by + 14, 3, 1, '#fff6c8'); } }
            g.fillStyle = 'rgba(255,217,90,.10)'; g.fillRect(bx + 4, by + 22, 26, 3);      /* 창에서 새는 빛 */
            var age = T - d; if (age < 0.3) { g.fillStyle = 'rgba(255,246,200,' + (0.7 * (1 - age / 0.3)).toFixed(2) + ')'; g.fillRect(bx, by - 1, 34, 24); }
          }
        }
        /* 길: 보도(턱) · 아스팔트 · 가운데 점선 · 맨홀 · 갈라진 틈 */
        px(0, by + 23, 184, 2, '#8f8b7a'); px(0, by + 23, 184, 1, '#aaa693'); for (x = 0; x < 184; x += 9) px(x, by + 23, 1, 2, '#77735f');
        px(0, by + 25, 184, 8, '#3d3f45'); px(0, by + 25, 184, 1, '#2c2e33'); if (cap) { px(0, by + 23, 184, 1, '#f4f6fa'); if (cap > 1) { px(0, by + 25, 184, 1, '#dfe4ec'); px(0, by + 32, 184, 1, '#dfe4ec'); } if (cap > 2) for (x = 3; x < 184; x += 7) px(x + hash(x, r) % 3, by + 26 + hash(x, r + 2) % 6, 2, 1, 'rgba(240,244,250,.5)'); } for (x = (r * 5) % 12; x < 184; x += 12) px(x, by + 28, 5, 1, '#77797c');
        for (k = 0; k < 7; k++) px(hash(k + 9, r + A.seed) % 184, by + 26 + hash(k, r) % 6, k % 2 ? 3 : 1, 1, '#303237');
        x = 30 + hash(r + 3, A.seed) % 120; px(x, by + 30, 5, 2, '#2c2e33'); px(x + 1, by + 30, 3, 1, '#4a4d55');
        if (hash(r, A.seed + 4) % 2) { x = 20 + hash(r, A.seed) % 130; var cc = ['#8a4234', '#44546a', '#7a7866'][r % 3]; px(x, by + 25, 15, 5, BK); px(x + 1, by + 26, 13, 3, cc); px(x + 1, by + 26, 13, 1, 'rgba(255,255,255,.2)'); px(x + 3, by + 23, 9, 3, BK); px(x + 4, by + 24, 3, 2, '#55626e'); px(x + 8, by + 24, 3, 2, '#55626e'); px(x + 2, by + 30, 3, 2, BK); px(x + 10, by + 30, 3, 2, BK); px(x + 14, by + 27, 1, 1, '#c8483a'); }      /* 버려진 차 */
      }
      /* 밤 · 비: 온 동네에 색을 덧씌우고, 불 켜진 창과 가로등만 다시 밝힌다 */
      if (wx.tint) { g.fillStyle = wx.tint; g.fillRect(0, ATOP, 184, 134);
        for (i = 0; i < 20; i++) if (A.done[i]) { var lx = AX0 + (i % 5) * ACW, ly = ATOP + Math.floor(i / 5) * ARH; g.fillStyle = 'rgba(255,217,90,.16)'; g.fillRect(lx + 3, ly + 8, 28, 17); } }
      for (r = 0; r < 4; r++) for (i = 1; i < 5; i += 2) lamp(AX0 + i * ACW - 2 + (r % 2) * ACW, ATOP + r * ARH + 12, wx.lamp);
      if (wi === 4) { for (k = 0; k < 60 + Math.round(wind * 50); k++) { var fx2 = (hash(k, 81) % 190 + Math.sin(T * 0.8 + k) * 6 + A.windX * (0.6 + (k % 3) * 0.25)) % 190 - 3, fy2 = (hash(k, 83) % 150 + T * (14 + k % 5 * 4)) % 150, fl = wind > 0.3 ? 1 + Math.round(wind * 3) : 0; px(fx2 - fl, fy2, (k % 4 === 0 ? 2 : 1) + fl, k % 4 === 0 ? 2 : 1, 'rgba(250,252,255,.9)'); }
        if (wind > 0) { g.fillStyle = 'rgba(240,244,250,' + (0.3 * wind).toFixed(2) + ')'; g.fillRect(0, 0, 184, 150); } }      /* 눈보라: 눈발이 옆으로 몰아치고 온통 뿌옇다 */
      if (wind > 0.05 && wi !== 4) { for (k = 0; k < 16; k++) { var lx2 = (hash(k, 91) % 200 + A.windX * (1 + (k % 4) * 0.2)) % 200 - 8, ly2 = (hash(k, 93) % 140 + Math.sin(T * 5 + k) * 5 + 150) % 150; if (wi === 3) px(lx2, ly2, 6, 1, 'rgba(196,214,236,' + (0.5 * wind).toFixed(2) + ')'); else { px(lx2, ly2, 2, 1, k % 3 === 0 ? '#e8e0cc' : k % 3 === 1 ? '#c8822a' : '#8a5a2a'); if (k % 3) px(lx2 + 1, ly2 + (Math.floor(T * 9 + k) % 2 ? 1 : -1), 1, 1, '#a06a2a'); } }
        for (k = 0; k < 5; k++) { var sx3 = (hash(k, 95) % 220 + A.windX * 2.2) % 220 - 20; px(sx3, 20 + k * 27 + hash(k, 97) % 9, 14, 1, 'rgba(255,255,255,' + (0.22 * wind).toFixed(2) + ')'); } }      /* 돌풍: 낙엽 · 종이 · 바람 줄 */
      if (wi === 3) { for (k = 0; k < 46; k++) { var rx = (hash(k, 61) % 200 + T * 30 + A.windX * 0.8) % 200 - 8, ry = (hash(k, 67) % 150 + T * (190 + wind * 80)) % 150; px(rx, ry, 1, 2, 'rgba(196,214,236,.55)'); px(rx + (wind > 0.3 ? 1 : 0), ry + 2, 1, 2, 'rgba(196,214,236,.55)'); }
        for (k = 0; k < 8; k++) { var ph2 = (T * 2 + k * 0.37) % 1, sx2 = hash(k + Math.floor(T * 2 + k * 0.37), 71) % 180, sy2 = ATOP + (k % 4) * ARH + 27 + hash(k, 73) % 5; px(sx2 - Math.round(ph2 * 2), sy2, 1 + Math.round(ph2 * 4), 1, 'rgba(196,214,236,' + (0.6 * (1 - ph2)).toFixed(2) + ')'); } }
      /* 다음에 뒤질 집: 노란 모서리 */
      var nx = aNext();
      if (nx >= 0 && A.next <= 0) { var hx = AX0 + (nx % 5) * ACW, hy = ATOP + Math.floor(nx / 5) * ARH - 1, c = Math.floor(T * 2.5) % 2 ? '#ffd95a' : '#f0b400';
        px(hx, hy, 5, 1, c); px(hx, hy, 1, 5, c); px(hx + 29, hy, 5, 1, c); px(hx + 33, hy, 1, 5, c); px(hx, hy + 23, 5, 1, c); px(hx, hy + 19, 1, 5, c); px(hx + 29, hy + 23, 5, 1, c); px(hx + 33, hy + 19, 1, 5, c); }
      /* 수색조: 길마다 한 사람은 늘 있고, 지을수록 늘어난다. 짐을 지고 오간다. 첫 사람은 개가 따라다닌다 */
      var n = A.b[0] > 0 ? Math.min(10, 1 + Math.floor((A.b[0] - 1) / 2)) : 0;
      for (k = 0; k < n; k++) { var sp = 8 + (k * 37 % 7), dir = (k + (k >> 2)) % 2 ? -1 : 1, wkx = ((T * sp * dir + k * 61) % 204 + 204) % 204 - 10, wy = ATOP + (k % 4) * ARH + 19 + (k > 3 ? 3 : 0) + (k > 7 ? -2 : 0);
        px(wkx + (dir > 0 ? -2 : 5), wy + 5, 3, 4, '#8a6a3a'); px(wkx + (dir > 0 ? -2 : 5), wy + 5, 3, 1, '#a8854a');
        if (wi === 1 || wi === 3) { g.fillStyle = 'rgba(255,240,170,.26)'; g.beginPath(); var fx0 = wkx + (dir > 0 ? 6 : 0); g.moveTo(fx0, wy + 6); g.lineTo(fx0 + dir * 15, wy + 1); g.lineTo(fx0 + dir * 15, wy + 12); g.fill(); px(fx0 + dir, wy + 6, 1, 1, '#fff6c8'); }
        t.man(wkx, wy, { h: ['#3a3028', '#6b4a3a', BK, '#8a3a2e'][k % 4], v: ['#6a7a4a', '#8a6a4a', '#5a6a7a', '#7a5a6a'][k % 4] }, Math.floor(T * 6 + k) % 2, dir);
        if (k === 0) { var dxx = wkx - dir * 9, st = Math.floor(T * 8) % 2; spr(dxx, wy + 8, dir > 0 ? ['#...##', '.#####', '.####.', st ? '.#..#.' : '#....#'] : ['##...#', '#####.', '.####.', st ? '.#..#.' : '#....#'], { '#': '#e8e0cc' }); } }
      /* 순찰조(샀을 때만): 보도를 따라 왼쪽에서 오른쪽으로 차분히 걷고, 문 앞에 서서 손전등을 비춘다.
         줄이 바뀌면 오른쪽 끝으로 나가 다음 줄 왼쪽에서 들어온다(집을 가로질러 뛰어다니면 정신없다) */
      if (A.patrol > 0) {
        var pn = aNextPat(), P = A.pat, go = pn >= 0 && A.on && A.next <= 0, trow = go ? Math.floor(pn / 5) : P.row || 0, tx = go ? AX0 + (pn % 5) * ACW + 6 : P.x, spd = Math.max(16, 44 / aEvery());
        if (P.row === undefined) { P.row = trow; P.x = -8; }
        if (go && trow !== P.row) { P.x += spd * 1.6 * dt; if (P.x > 188) { P.row = trow; P.x = -8; } var mv = true, dirP = 1; }
        else { var dx = tx - P.x; mv = Math.abs(dx) > 1; dirP = dx < 0 ? -1 : 1; if (mv) P.x += dirP * Math.min(Math.abs(dx), spd * dt); }
        var py = ATOP + P.row * ARH + 14;
        var night = wi === 1 || wi === 3; if ((!mv && go) || night) { g.fillStyle = 'rgba(255,240,170,' + (night ? '.4' : '.3') + ')'; g.beginPath(); var pf = P.x + (dirP > 0 ? 6 : 0), pl = night ? 22 : 10; g.moveTo(pf, py + 6); g.lineTo(pf + dirP * pl, py + (night ? -1 : 2)); g.lineTo(pf + dirP * pl, py + (night ? 14 : 11)); g.fill(); }
        t.man(P.x, py, { h: '#3f7fb8', H: '#275a8c', v: '#3f7fb8', w: '#ffd95a' }, mv ? Math.floor(T * 5) % 2 : 0, dirP);
        if (!A.on) spr(P.x + 7, py - 5 - Math.floor(T * 2) % 2, ['###', '.#.', '###'], { '#': '#f1f0e6' });
      }
      events(dt, wi);
      A.parts = A.parts.filter(function (p) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; if (p.life > 0) px(p.x, p.y, 2, 2, 'rgba(220,210,180,' + (p.life * 1.6).toFixed(2) + ')'); return p.life > 0; });
      /* 어두워진 화면은 0.5초에 걸쳐 다시 밝아진다. (5.3.2 · 5.3.3에는 이 줄이 빠져 있어서, 동네가 한 번 넘어가면 화면이 영영 검게 남았다.) */
      if (A.fade > 0) A.fade = Math.max(0, A.fade - dt); if (!(A.fade >= 0) || A.fade > 0.5) A.fade = 0;
      /* 동네가 넘어갈 때 화면 전체를 어둡게 덮던 연출은 뺐다(5.3.5). 이 덮개가 걷히지 않아 화면이 통째로 검게 남는 사고가 두 번 났다.
       * 5.4.1부터 전환은 아래의 '검정 → 밝아짐' 하나다. 줄여 가는 값이 아니라 지난 시간으로만 그려서 덮개가 남을 수 없다. */
      A.fade = 0;
      /* 동네가 넘어가는 연출: 0.7초 동안 검정에서 다시 밝아진다. 덮는 세기는 처음에 가장 크고(0.95, 연달아 넘어가면 0.5) 시간이 지나면 반드시 0이 된다. */
      var tp = (T - (A.trAt === undefined ? -99 : A.trAt)) / 0.7;
      if (tp >= 0 && tp < 1) {
        /* 검정에서 밝아지기: 시작할 때 가장 어둡고(trStr) 부드럽게(smoothstep) 걷힌다. 지난 시간만으로 계산하니 0.7초 뒤에는 반드시 0이다 */
        var sm = tp * tp * (3 - 2 * tp), dark = (A.trStr || 0.95) * (1 - sm);
        if (dark > 0.005) { g.fillStyle = 'rgba(10,11,14,' + dark.toFixed(3) + ')'; g.fillRect(0, 0, 184, 150); }
      }
      base(dt);
    }
    return { draw: draw, icon: ob };
  })();

      aNew();
      return { draw: function (dt, v) { T += dt; aSync(v); aG.draw(dt); }, searched: aSearch,
        /* 순찰조가 빨라 동네가 연달아 끝나는 살림에서는 알림이 겹쳐 쏟아진다. 순찰 완료 알림은 4초에 한 번까지만 띄운다(손으로 끝낸 것은 늘 띄운다) */
        done: function (n, auto, bonusText) { if (auto && T - (A.doneT || -99) < 4) return; A.doneT = T; aSay(n + '번째 동네 ' + (auto ? '순찰 완료' : '수색 완료'), 92, 66, 'big'); aSay(bonusText, 92, 84, 'gold'); },
        built: function (i, hit) { aBuilt(i, hit); }, patrolUp: function (lv) { A.popP = T; aSay('순찰조 Lv ' + lv, 92, 80, 'big'); }, icon: aG.icon, weather: function () { return aWx().n; } };
    }
    function market(cv, flBox, host) {
  var B, T = 0, FLOOR = 0.5, CEIL = 2, MEAN = 1.25, PEAK = 1.8, STEP = 10;
  var REG = ['김 영감', '떡집 아주머니', '고물상', '약초꾼', '국밥집'];
  var bSay = function () {};
  function bNew() { B = { money: 0, stalls: 1, porter: 0, crier: 0, broker: 0, on: true, peak: false, goods: 0, price: 1.3, prev: 1.3, clock: 0, hist: [1.1, 0.8, 1.5, 1.3], streak: 0, used: false, low: 0, order: null, orderIn: 18, orders: 0, sold: 0, parts: [], cust: [], popS: -9, popW: -9, rush: 0, autoSold: 0, popI: [-9, -9, -9, -9], ev: [], fw: [], dust: [], stPop: [], cry: 4, crier_: [], shock: 0, evT: { cat: 6, kid: 10, bike: 15, fw: 0, crowd: 5 } }; }
  function bCap() { return B.cap || 0; }
  /* 팔렸을 때 · 단골과 거래했을 때의 연출(값은 core 가 이미 계산했다) */
  function bSold(text, auto, peak) {
    B.sold = 0.8; if (auto) B.autoSold = 1.1;
    for (var k = 0; k < 14; k++) B.parts.push({ x: 20 + Math.random() * 150, y: 78 + Math.random() * 10, vx: (Math.random() - 0.5) * 20, vy: -30 - Math.random() * 30, life: 0.8 });
    bSay(text, auto ? 44 : 92, auto ? 92 : 70, peak ? 'big' : 'gold');
  }
  function bFilled(text, auto) { if (auto) B.autoSold = 1.1; bSay(text, 140, 92, 'gold'); }
  /* 본 게임의 상태(v)를 장면에 옮긴다 */
  function bSync(v) {
    FLOOR = v.floor; CEIL = v.ceil; MEAN = v.mean; PEAK = v.peakAt; STEP = v.step;
    if (v.price !== B.price) { B.prev = B.price; B.price = v.price; }
    B.stalls = v.stalls; B.porter = v.porter; B.crier = v.crier; B.broker = v.broker ? 1 : 0; B.on = v.on; B.peak = v.peak; B.goods = v.goods; B.cap = v.cap; B.clock = v.clock; B.hist = v.hist; B.streak = v.streak; B.stTier = v.stTier; B.stFrac = v.stFrac;
    B.order = v.order ? { who: REG[v.order.wi % REG.length], need: v.order.need, left: v.order.left, max: v.order.max } : null;
  }
  var bG = (function () {
    var g = cv.getContext('2d'), t = tools(g), px = t.px, spr = t.spr;
    bSay = floater(flBox, 184, 132);
    tapAt(cv, function (x, y) { if (B.order && x > 118 && y > 80) host.fill(); else host.sell(); });
    var SHIRT = ['#b8483e', '#3f78ac', '#3f8452', '#c8922a', '#80589c', '#cfc8b4'], HAIR = ['#3a3028', '#6b4a3a', BK, '#a8a290'], OL = '#2b2620', porters = [], bg = null, regX = 230, regV = 0;
    var STX = function (k) { return 9 + k * 28; };
    function lantern(x, y, lit) { px(x + 1, y - 2, 1, 2, BK); px(x, y, 3, 1, BK); px(x - 1, y + 1, 5, 4, lit ? '#f0b400' : '#5e4a44'); if (lit) { px(x, y + 1, 3, 4, '#ffd95a'); px(x, y + 2, 1, 2, '#fff6c8'); glow(x + 1, y + 3, 10, 10, 0.32 + 0.1 * Math.sin(T * 5 + x)); } else px(x, y + 1, 1, 4, '#75605a'); px(x, y + 5, 3, 1, BK); px(x + 1, y + 6, 1, 1, lit ? '#c8483a' : '#4a3a30'); }
    function box(x, y) { px(x, y, 7, 6, OL); px(x + 1, y + 1, 5, 4, '#b8853a'); px(x + 1, y + 1, 5, 1, '#d8a654'); px(x + 3, y + 1, 1, 4, '#7a5424'); }
    function stall(sx, sy, k, busy, stock) {
      var aw = AWN[k % AWN.length], x; if (stock === undefined) stock = 1; var items = stock > 0 ? Math.max(1, Math.ceil(stock * 6)) : 0, boxes = stock >= 0.999 ? 3 : stock > 0.66 ? 2 : stock > 0.33 ? 1 : 0;
      px(sx, sy + 5, 2, 22, OL); px(sx + 24, sy + 5, 2, 22, OL); px(sx + 1, sy + 5, 1, 22, '#7a6044'); px(sx + 24, sy + 5, 1, 22, '#5a4634');
      px(sx - 1, sy - 1, 28, 7, OL);
      for (x = 0; x < 26; x++) { var c = (x >> 2) % 2 ? aw : '#f1f0e6'; px(sx + x, sy, 1, 5, c); if (x % 4 !== 3) px(sx + x, sy + 5, 1, 1, c); } px(sx, sy, 26, 1, 'rgba(255,255,255,.35)'); px(sx, sy + 3, 26, 2, 'rgba(0,0,0,.14)');
      px(sx + 2, sy + 6, 22, 11, '#4a3222'); px(sx + 2, sy + 6, 22, 3, '#3a2618');
      px(sx + 4, sy + 7, 1, 3, '#4a3a30'); px(sx + 3, sy + 10, 3, 3, '#d89a1a'); px(sx + 3, sy + 10, 3, 1, '#ffd95a');
      px(sx + 10, sy + 7, 6, 3, HAIR[k % HAIR.length]); px(sx + 10, sy + 10, 6, 3, '#f1c9a0'); px(sx + (busy ? 11 : 12), sy + 11, 1, 1, BK); px(sx + (busy ? 13 : 14), sy + 11, 1, 1, BK); px(sx + 8, sy + 13, 10, 4, SHIRT[(k + 2) % SHIRT.length]); px(sx + 12, sy + 13, 2, 4, '#f1f0e6');
      if (busy) px(sx + 18, sy + 10 - Math.floor(T * 8) % 2, 2, 4, '#f1c9a0');
      px(sx, sy + 16, 26, 4, OL); px(sx + 1, sy + 17, 24, 2, '#b08a4e'); px(sx + 1, sy + 17, 24, 1, '#d0aa6a'); px(sx + 1, sy + 19, 24, 8, '#6b4a32'); px(sx + 1, sy + 19, 24, 1, '#4a3424'); for (x = 5; x < 24; x += 6) px(sx + x, sy + 20, 1, 7, '#5a3e2a'); px(sx + 1, sy + 26, 24, 1, '#3a2c20');
      [[2, '#c8483a'], [6, '#d89a1a'], [10, '#3f8a52'], [14, '#c8483a'], [18, '#e0d8c0'], [21, '#8a5aa8']].forEach(function (q, j) { if ((j * 5 + k) % 6 >= items) return; var c2 = [q[1], AWN[(k + j) % 4], q[1]][(k + j) % 3]; px(sx + q[0], sy + 14, 3, 3, c2); px(sx + q[0], sy + 14, 3, 1, 'rgba(255,255,255,.35)'); px(sx + q[0] + 2, sy + 15, 1, 2, 'rgba(0,0,0,.2)'); });
      if (boxes >= 1) box(sx + 17, sy + 21); if (boxes >= 2) box(sx + 10, sy + 21); if (boxes >= 3) box(sx + 14, sy + 16);
    }
    /* 바탕(한 번만 그린다): 야시장. 어두운 하늘과 건물 윤곽만 두고, 밝은 것은 좌판 · 등 · 간판뿐이다(자잘한 것을 줄여야 덜 조잡하다) */
    function backdrop() {
      bg = document.createElement('canvas'); bg.width = 184; bg.height = 132; var c = bg.getContext('2d'), x, y, k;
      function P(x0, y0, w, h, col) { c.fillStyle = col; c.fillRect(x0, y0, w, h); }
      for (y = 0; y < 62; y++) P(0, y, 184, 1, y < 38 ? mix('#12142a', '#2c2748', y / 38) : mix('#2c2748', '#6a4258', (y - 38) / 24));
      for (k = 0; k < 26; k++) P(hash(k, 31) % 184, hash(k, 33) % 30, 1, 1, k % 4 ? '#8088b0' : '#e8e4d0');
      P(133, 22, 6, 6, '#f4f0dc'); P(132, 24, 8, 2, '#f4f0dc'); P(135, 21, 2, 8, '#f4f0dc'); P(135, 22, 5, 5, '#1f1d3a');
      for (x = -3; x < 184; x += 13) { var fh = 12 + hash(x + 9, 5) % 18; P(x, 62 - fh - 8, 12, fh + 8, '#252746'); if (hash(x, 7) % 3 === 0) P(x + 3 + hash(x, 8) % 6, 62 - fh - 3, 1, 2, '#c8a060'); if (hash(x, 9) % 4 === 0) P(x + 2 + hash(x, 10) % 7, 62 - fh + 3, 1, 2, '#c8a060'); }
      for (k = 0; k < 8; k++) { var bx = k * 23, top = 34 + hash(k, 13) % 9; P(bx, top, 23, 62 - top, '#181a2e'); P(bx, top, 23, 1, '#2e3152'); P(bx + 22, top, 1, 62 - top, '#111222');
        if (hash(k, 15) % 2) { var wxx = bx + 5 + hash(k, 17) % 9; P(wxx, top + 5, 4, 5, '#f0c070'); P(wxx, top + 5, 4, 1, '#ffe2a0'); P(wxx + 2, top + 5, 1, 5, '#181a2e'); c.fillStyle = 'rgba(240,192,112,.10)'; c.fillRect(wxx - 2, top + 3, 8, 9); }
        if (hash(k, 19) % 3 === 0) P(bx + 14, top + 12, 3, 4, '#3a3d5c'); }
      P(0, 62, 184, 70, '#24232e');
      for (y = 62; y < 132; y += 10) for (x = ((Math.floor(y / 10)) % 2) * 9 - 9; x < 184; x += 18) { P(x, y, 17, 9, hash(x + 300, y) % 4 ? '#262530' : '#292833'); P(x, y + 9, 18, 1, '#1f1e28'); P(x + 17, y, 1, 9, '#1f1e28'); }
      for (y = 108; y < 132; y++) { c.fillStyle = 'rgba(8,8,16,' + (0.35 * (y - 108) / 24).toFixed(3) + ')'; c.fillRect(0, y, 184, 1); }
    }
    /* 등불이 바닥에 떨어뜨리는 따뜻한 빛 */
    /* 네모난 빛은 조잡해 보인다: 가장자리가 스르르 사라지는 둥근 빛을 쓴다 */
    function glow(cx, cy, rx, ry, a) { var gr = g.createRadialGradient(cx, cy, 0, cx, cy, rx); gr.addColorStop(0, 'rgba(255,200,120,' + a + ')'); gr.addColorStop(1, 'rgba(255,200,120,0)'); g.save(); g.translate(0, cy); g.scale(1, ry / rx); g.translate(0, -cy); g.fillStyle = gr; g.fillRect(cx - rx, cy - rx, rx * 2, rx * 2); g.restore(); }
    function pool(cx, cy, w, a) { glow(cx, cy + 3, w + 8, 8, Number(a) * 2.4); }
    function wheel(cx, cy) { px(cx - 2, cy - 5, 5, 11, OL); px(cx - 5, cy - 2, 11, 5, OL); px(cx - 4, cy - 4, 9, 9, OL); px(cx - 1, cy - 4, 3, 9, '#7a5638'); px(cx - 4, cy - 1, 9, 3, '#7a5638'); px(cx - 3, cy - 3, 7, 7, '#7a5638'); px(cx - 2, cy - 2, 5, 5, '#5a3e2a'); px(cx - 1, cy - 1, 3, 3, '#d0aa6a'); px(cx - 3, cy - 3, 2, 1, '#96704a'); }
    /* 짐수레(창고): 덮개 씌운 짐 더미 하나가 쌓인 만큼 높아진다 */
    function wagon(fill, flash) {
      var h = fill > 0 ? Math.max(3, Math.round(Math.sqrt(fill) * 20)) : 0, yy, full = fill >= 0.999;
      g.fillStyle = 'rgba(0,0,0,.25)'; g.fillRect(3, 127, 46, 2);
      px(46, 113, 10, 3, OL); px(47, 114, 8, 1, '#96704a'); px(54, 113, 2, 8, OL);
      for (yy = 0; yy < h; yy++) { var w = 26 + Math.round(14 * (yy + 1) / h), x0 = 24 - (w >> 1), top = 112 - h + yy; px(x0 - 1, top, w + 2, 1, OL); px(x0, top, w, 1, yy < 2 ? '#8fae96' : '#6f927a'); px(x0, top, 3, 1, '#a9c4ae'); px(x0 + w - 5, top, 5, 1, '#557560'); if (yy > 2 && yy % 5 === 0) px(x0 + 3, top, w - 8, 1, '#628570'); }
      if (h) { px(10, 112 - h, 28, 1, OL); px(15, 113 - h, 1, h - 1, '#3f5a48'); px(32, 113 - h, 1, h - 1, '#3f5a48'); if (h > 8) { box(7, 106); box(15, 106); box(31, 106); } }
      px(2, 100, 2, 13, OL); px(44, 100, 2, 13, OL); px(1, 112, 46, 6, OL); px(2, 113, 44, 4, '#96704a'); px(2, 113, 44, 1, '#b88e5e'); px(2, 116, 44, 1, '#6a4a32'); for (yy = 10; yy < 44; yy += 11) px(2 + yy, 113, 1, 4, '#6a4a32');
      wheel(12, 122); wheel(36, 122);
      if (full && Math.floor(T * 3) % 2) { px(0, 90, 48, 1, '#ffd95a'); px(0, 90, 1, 6, '#ffd95a'); px(47, 90, 1, 6, '#ffd95a'); }
      if (flash > 0) { g.fillStyle = 'rgba(255,246,200,' + (0.5 * flash).toFixed(2) + ')'; g.fillRect(0, 90, 50, 40); }
    }
    /* 탈것(오른쪽을 보고 그린다. 왼쪽으로 갈 때는 뒤집는다): 바퀴는 둥글게, 탄 사람은 앉은 자세로 */
    function mirror(cx, dir, f) { g.save(); if (dir < 0) { g.translate(cx * 2, 0); g.scale(-1, 1); } f(); g.restore(); }
    function wheel7(cx, cy, spin) { spr(cx - 3, cy - 3, ['..###..', '.#ooo#.', '#o#.#o#', '#o.H.o#', '#o#.#o#', '.#ooo#.', '..###..'], { '#': '#14151c', o: '#55585f', H: '#b0b4be', '.': null }); if (spin) px(cx + (Math.floor(T * 14) % 2 ? -1 : 1), cy - 1 + (Math.floor(T * 14) % 2 ? 2 : 0), 1, 1, '#8a8e98'); }
    function wheel5(cx, cy) { spr(cx - 2, cy - 2, ['.###.', '#ooo#', '#oHo#', '#ooo#', '.###.'], { '#': '#14151c', o: '#55585f', H: '#b0b4be' }); }
    function ln(x0, y0, x1, y1, col) { var n2 = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) || 1; for (var q = 0; q <= n2; q++) px(x0 + (x1 - x0) * q / n2, y0 + (y1 - y0) * q / n2, 1, 1, col); }
    function rider(x, y, pal, pedal) {      /* 앉은 사람: 머리 · 몸 · 앞으로 뻗은 팔 · 굽힌 다리 */
      px(x, y, 6, 2, pal.h); px(x + 1, y + 2, 4, 3, '#f1c9a0'); px(x + 4, y + 3, 1, 1, BK); px(x, y + 2, 1, 2, pal.h);
      px(x, y + 5, 5, 5, pal.v); px(x + 2, y + 6, 6, 2, pal.v); px(x + 7, y + 6, 2, 2, '#f1c9a0');
      px(x + 1, y + 10, 5, 2, pal.p || '#3c4a5a'); px(x + 4 + (pedal ? 1 : 0), y + 11, 2, 3 + (pedal ? 0 : 1), pal.p || '#3c4a5a'); px(x + 4 + (pedal ? 1 : 0), y + 14 + (pedal ? -1 : 0), 3, 1, BK);
    }
    /* 오토바이(스쿠터): x 는 왼쪽 끝, gy 는 바퀴가 닿는 땅. cargo 가 있으면 뒤에 배달통 */
    function scooter(x, gy, dir, moving, col, pal, cargo, lamp) {
      mirror(x + 11, dir, function () {
        g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x + 1, gy, 21, 1);
        if (lamp && moving) glow(x + 34, gy - 4, 16, 6, 0.3);
        wheel7(x + 4, gy - 3, moving); wheel7(x + 18, gy - 3, moving);
        spr(x, gy - 13, ['.................KK...', '................KGK...', '................KGK...', '...KKKKKK......KCCK...', '..KSSSSSSK....KCCCKL..', '.KCCCCCCCCKKKKCCCCKL..', '.KCccccCCCCCCCCCCK....', '.KCCCCCCCCCCCCCCK.....', '..KKKK.KKKKKKK.KK.....'], { K: OL, C: col, c: mix(col, '#ffffff', 0.3), S: '#2a2c33', G: '#8a8e98', L: '#fff6c8' });
        if (cargo) { px(x - 1, gy - 17, 9, 8, OL); px(x, gy - 16, 7, 6, '#e8e0cc'); px(x, gy - 16, 7, 1, '#ffffff'); px(x + 2, gy - 14, 3, 2, '#c8483a'); }
        if (pal) rider(x + 6, gy - 22, pal, false);
        if (moving) for (var q = 0; q < 2; q++) px(x - 4 - q * 3 - Math.floor(T * 10) % 2, gy - 3 - q, 2, 2, 'rgba(200,200,210,.35)');
      });
    }
    function bicycle(x, gy, dir, moving, pal) {
      mirror(x + 10, dir, function () {
        g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x + 1, gy, 19, 1);
        wheel7(x + 3, gy - 3, moving); wheel7(x + 17, gy - 3, moving);
        var F = '#c8483a'; ln(x + 3, gy - 3, x + 8, gy - 9, F); ln(x + 8, gy - 9, x + 10, gy - 3, F); ln(x + 3, gy - 3, x + 10, gy - 3, F); ln(x + 8, gy - 8, x + 15, gy - 9, F); ln(x + 10, gy - 3, x + 15, gy - 9, F); ln(x + 15, gy - 10, x + 17, gy - 3, '#8a8e98');
        px(x + 6, gy - 11, 5, 1, OL); px(x + 7, gy - 10, 1, 2, OL); px(x + 14, gy - 12, 1, 3, '#8a8e98'); px(x + 14, gy - 12, 4, 1, OL);
        px(x + 9, gy - 3 + (moving && Math.floor(T * 8) % 2 ? 1 : -1), 3, 1, OL);
        if (pal) rider(x + 6, gy - 21, pal, moving && Math.floor(T * 8) % 2 === 0);
        else { px(x - 1, gy - 14, 6, 5, OL); px(x, gy - 13, 4, 3, '#3f8a52'); px(x, gy - 13, 4, 1, '#6ac46a'); }
      });
    }
    function draw(dt) {
      var x, y, k;
      if (!bg) backdrop(); g.drawImage(bg, 0, 0);
      B.fw = B.fw.filter(function (f) { f.life -= dt; f.vy += 14 * dt; f.x += f.vx * dt; f.y += f.vy * dt; if (f.life > 0) { g.globalAlpha = Math.min(1, f.life * 1.6); px(f.x, f.y, 1, 1, f.c); if (f.life > 0.5) px(f.x - f.vx * 0.04, f.y - f.vy * 0.04, 1, 1, f.c); g.globalAlpha = 1; } return f.life > 0; });
      /* 줄에 건 세모 깃발 · 연속 호가 등 */
      for (x = 0; x < 184; x++) px(x, 6 + Math.round(3 * Math.sin((x % 46) / 46 * Math.PI)), 1, 1, '#4a4668');
      /* 줄에 건 꾸밈 등: 늘 켜져 있고 저마다 다른 박자로 일렁인다(연속 호가와 상관없다) */
      [10, 30, 50, 134, 154, 174].forEach(function (lx, j) { var ly = 7 + Math.round(3 * Math.sin((lx % 46) / 46 * Math.PI)), fl = 0.26 + 0.14 * Math.sin(T * (3 + j * 0.7) + j * 2) + (hash(j, Math.floor(T * 9)) % 9 === 0 ? -0.12 : 0), cc = ['#ffd95a', '#ff9a6a', '#ffd95a', '#9ad0ff', '#ffd95a', '#ff9a6a'][j]; px(lx, ly, 1, 2, '#4a4668'); px(lx - 1, ly + 2, 3, 3, cc); px(lx, ly + 2, 1, 2, '#fff6c8'); glow(lx, ly + 3, 8, 8, Math.max(0.08, fl)); });
      /* 별이 반짝인다 */
      for (k = 0; k < 12; k++) { var tw = Math.sin(T * (1.5 + k % 4 * 0.6) + k * 1.9); if (tw > 0.2) { var stx = hash(k, 51) % 184, sty = hash(k, 53) % 26; if (stx > 56 && stx < 128 && sty > 6) continue; px(stx, sty, 1, 1, '#fff6c8'); if (tw > 0.85) { px(stx - 1, sty, 3, 1, 'rgba(255,246,200,.6)'); px(stx, sty - 1, 1, 3, 'rgba(255,246,200,.6)'); } } }
      /* 시세 간판 */
      var pr = B.price, col = pr >= PEAK ? (Math.floor(T * 4) % 2 ? '#ffd95a' : '#fff6c8') : pr >= MEAN ? '#7ed492' : '#ff7b6b';
      px(67, 44, 5, 18, OL); px(112, 44, 5, 18, OL); px(68, 44, 3, 18, '#5a4634'); px(113, 44, 3, 18, '#5a4634'); px(68, 44, 1, 18, '#7a6044'); px(113, 44, 1, 18, '#7a6044');
      px(59, 9, 66, 38, BK); px(60, 10, 64, 36, '#4a4e58'); px(60, 10, 64, 1, '#70757f'); px(61, 11, 62, 34, '#2b2e36'); px(62, 12, 60, 32, '#0c0e12'); px(62, 12, 60, 1, '#1c2028');
      [[61, 11], [122, 11], [61, 44], [122, 44]].forEach(function (q) { px(q[0], q[1], 1, 1, '#8a8e98'); });
      /* 연속 호가 등 다섯 개: 간판 위에 나란히. 쌓은 만큼 켜지고, 아직 못 쌓은 등은 꺼져 있다 */
      for (k = 0; k < 5; k++) lantern(69 + k * 11, 3, k < B.streak);
      var s = pr.toFixed(2); spr(69, 19, ['#...#', '.#.#.', '..#..', '.#.#.', '#...#'], { '#': '#a8a290' }); x = t.num(s, 77, 16, col, 2);
      if (pr > B.prev) spr(x + 1, 18, ['..#..', '.###.', '#####'], { '#': '#7ed492' }); else if (pr < B.prev) spr(x + 1, 21, ['#####', '.###.', '..#..'], { '#': '#ff7b6b' });
      var hs = B.hist.slice(-12).concat([pr]), bx0 = 92 - hs.length * 2;
      hs.forEach(function (v, j) { var h2 = Math.max(1, Math.round((v - FLOOR) / (CEIL - FLOOR) * 9)), last = j === hs.length - 1; px(bx0 + j * 4, 39 - h2, 3, h2, last ? col : v >= PEAK ? '#b88a1a' : v >= MEAN ? '#3f7a52' : '#8a4a44'); });
      for (x = 64; x < 121; x += 3) px(x, 39 - Math.round((MEAN - FLOOR) / (CEIL - FLOOR) * 9), 1, 1, '#6a6d76');
      px(62, 42, 60, 2, '#1c2028'); px(62, 42, Math.round(60 * (1 - B.clock / STEP)), 2, B.clock > STEP - 3 && Math.floor(T * 5) % 2 ? '#fff6c8' : '#f0b400');
      var fl0 = bCap() > 0 ? B.goods / bCap() : 0; px(71, 46, 42, 7, BK); px(72, 47, 40, 5, '#2b2e36'); px(73, 48, 4, 3, '#b8853a'); px(73, 48, 4, 1, '#d8a654'); px(79, 48, 32, 3, '#0c0e12'); px(79, 48, Math.round(32 * fl0), 3, fl0 >= 0.999 && Math.floor(T * 4) % 2 ? '#fff6c8' : '#f0b400');
      /* 좌판: 재고가 쌓일수록 좌판 위 물건과 앞의 상자가 찬다. 팔면 비워진다 */
      var fill = bCap() > 0 ? B.goods / bCap() : 0;
      var n = B.stalls >= 40 ? 6 : B.stalls >= 20 ? 5 : B.stalls >= 10 ? 4 : B.stalls >= 6 ? 3 : B.stalls >= 3 ? 2 : B.stalls >= 1 ? 1 : 0;
      for (k = 0; k < 6; k++) { var sx = STX(k); if (k < n) { pool(sx + 13, 84, 17, '.10'); var ag = T - B.popS - k * 0.06, up = ag > 0 && ag < 0.3 ? Math.round(Math.sin(ag / 0.3 * Math.PI) * 4) : 0, dp = T - (B.stPop[k] || -9); if (dp < 0.2) up += 2; stall(sx, 54 - up, k, B.sold > 0, fill); if (pr < 0.85 && !(B.sold > 0)) spr(sx + 17, 60 - Math.floor(T * 1.5 + k) % 2, ['###', '.#.', '###'], { '#': '#cfc8b4' }); glow(sx + 13, 66 - up, 26, 22, 0.2); if (ag > 0 && ag < 0.25 && k === n - 1) { g.fillStyle = 'rgba(255,246,200,' + (0.6 * (1 - ag / 0.25)).toFixed(2) + ')'; g.fillRect(sx - 1, 53 - up, 28, 29); } } else { for (x = 1; x < 25; x += 4) { px(sx + x, 72, 2, 1, 'rgba(240,236,220,.16)'); px(sx + x, 81, 2, 1, 'rgba(240,236,220,.16)'); } } }
      var list = [];
      /* 손님: 길로 들어와 → 좌판 앞에 서서 고르고 → 봉지를 들고 나간다. 시세가 좋을수록 많다 */
      var strolling = B.cust.filter(function (c) { return !c.desk; }).length;
      var want = n ? Math.min(11, 2 + Math.round((pr - FLOOR) * 4) + (B.rush > 0 ? 4 : 0)) : 0;
      if (B.rush > 0) B.rush -= dt;
      while (strolling < want) { strolling++; var left = Math.random() < 0.5, vis = Math.random() < 0.8; B.cust.push({ x: left ? -8 : 188, y: 88 + Math.random() * 26, lane: 0, dir: left ? 1 : -1, sp: (B.rush > 0 ? 16 : 9) + Math.random() * 7, k: Math.floor(Math.random() * 99), st: vis ? 'in' : 'out', tx: STX(Math.floor(Math.random() * n)) + 4 + Math.random() * 12, wait: 1.2 + Math.random() * 1.8, bag: false }); B.cust[B.cust.length - 1].lane = B.cust[B.cust.length - 1].y; }
      B.cust.forEach(function (c) {
        if (c.st === 'in') { c.x += c.dir * c.sp * dt; if ((c.dir > 0 && c.x >= c.tx) || (c.dir < 0 && c.x <= c.tx)) { c.x = c.tx; c.st = c.desk ? 'look' : 'up'; if (c.desk) c.dir = -1; } }
        else if (c.st === 'up') { c.y -= c.sp * dt; if (c.y <= 72) { c.y = 72; c.st = 'look'; } }
        else if (c.st === 'look') { c.wait -= dt; if (c.wait <= 0) { c.st = c.desk ? 'out' : 'down'; c.bag = true; if (c.desk) c.dir = 1; } }
        else if (c.st === 'down') { c.y += c.sp * dt; if (c.y >= c.lane) { c.y = c.lane; c.st = 'out'; } }
        else c.x += c.dir * c.sp * dt;
      });
      /* 가끔 벌어지는 일: 흥정꾼 앞에 줄 서는 손님 · 고점의 불꽃놀이 · 지나가는 고양이 · 풍선 든 아이 · 배달 자전거 */
      var E = B.evT; E.cat -= dt; E.kid -= dt; E.bike -= dt; E.fw -= dt; E.crowd -= dt;
      if (B.broker > 0 && B.on && n && (E.crowd <= 0 || B.autoSold > 1.05)) { E.crowd = 12 + Math.random() * 9; var qn = 2 + Math.floor(Math.random() * 3); for (k = 0; k < qn; k++) B.cust.push({ x: 188 + k * 12, y: 107 + (k % 2) * 4, lane: 0, dir: -1, sp: 22 + Math.random() * 5, k: Math.floor(Math.random() * 99), st: 'in', tx: 36 + k * 8, wait: 1.6 + k * 0.5, bag: false, desk: true }); }
      if (E.cat <= 0) { E.cat = 11 + Math.random() * 12; B.ev.push({ type: 'cat', x: -8, dir: 1 }); }
      if (E.kid <= 0) { E.kid = 16 + Math.random() * 12; B.ev.push({ type: 'kid', x: 190, dir: -1 }); }
      if (E.bike <= 0) { E.bike = 22 + Math.random() * 16; B.ev.push({ type: 'bike', x: -20, dir: 1 }); }
      if (pr >= PEAK && E.fw <= 0) { E.fw = 0.9 + Math.random() * 0.8; var fxx = Math.random() < 0.5 ? 10 + Math.random() * 42 : 134 + Math.random() * 42, fyy = 16 + Math.random() * 16, fcol = ['#ffd95a', '#ff7b6b', '#7ed492', '#9ad0ff'][Math.floor(Math.random() * 4)]; for (k = 0; k < 14; k++) { var an = k / 14 * Math.PI * 2; B.fw.push({ x: fxx, y: fyy, vx: Math.cos(an) * 18, vy: Math.sin(an) * 18, life: 0.9, c: fcol }); } }
      B.ev = B.ev.filter(function (e) { var sp = e.type === 'bike' ? 62 : e.type === 'kid' ? 30 : 16; e.x += e.dir * sp * dt; if (e.x < -24 || e.x > 196) return false;
        list.push({ y: e.type === 'cat' ? 118 : e.type === 'kid' ? 112 : 116, f: function () { var st = Math.floor(T * 8) % 2, ex = Math.round(e.x);
          if (e.type === 'cat') { spr(ex, 121, st ? ['#.......o.o', '#.......ooo', '.#ooooooooe', '.oowoooooo.', '.o.o...o.o.'] : ['.#......o.o', '#.......ooo', '.#ooooooooe', '.oowoooooo.', 'o.o.....o.o'], { '#': '#b8621a', o: '#d8822a', w: '#f1e0c0', e: '#17180f' }); g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(ex + 1, 126, 9, 1); }
          else if (e.type === 'kid') { px(ex + 7, 104 + st, 1, 8, '#cfc8b4'); px(ex + 5, 99 + st, 5, 5, OL); px(ex + 6, 100 + st, 3, 3, '#ff7b6b'); px(ex + 6, 100 + st, 1, 1, '#ffb0a6'); t.man(ex, 112, { h: '#6b4a3a', v: '#9ad0ff', p: '#3c4a5a' }, st, e.dir); }
          else scooter(ex, 126, 1, true, '#3f78ac', { h: '#f0b400', v: '#e8e0cc', p: '#3c4a5a' }, true, true); } });
        return true; });
      B.cust = B.cust.filter(function (c) { return c.x > -12 && c.x < 192 + (c.desk ? 60 : 0); });
      B.cust.forEach(function (c) { list.push({ y: c.y, f: function () { var back = !c.desk && (c.st === 'up' || c.st === 'look'), mv = c.st !== 'look';
        if (B.shock > 0 && !c.desk && c.st !== 'look') { px(c.x + 2, c.y - 6, 2, 3, '#ffd95a'); px(c.x + 2, c.y - 2, 2, 1, '#ffd95a'); }
        if (c.bag) { px(c.x + (c.dir > 0 ? 6 : -3), c.y + 6, 3, 4, '#e8e0cc'); px(c.x + (c.dir > 0 ? 6 : -3), c.y + 6, 3, 1, '#b8853a'); }
        t.man(c.x, c.y - (c.st === 'look' && Math.floor(T * 3 + c.k) % 4 === 0 ? 1 : 0), { h: HAIR[c.k % HAIR.length], v: SHIRT[c.k % SHIRT.length], p: ['#3c4a5a', '#5a4a3a', '#4a4a4a'][c.k % 3], back: back }, mv ? Math.floor(T * 5 + c.k) % 2 : 0, c.dir); } }); });
      /* 짐꾼(샀을 때만): 좌판에서 상자를 받아 수레까지 지고 간다. 없으면 장사꾼이 던져 보낸다 */
      /* 짐꾼(샀을 때만): 왼쪽에서 상자를 지고 와 좌판에 내려놓는다(먼지가 일고 좌판이 들썩인다).
         팔고 나면 땀을 흘리며 뛰고, 재고가 가득 차면 상자에 앉아 쉰다. 가끔 발이 걸려 상자를 떨어뜨린다. 여덟 명부터 첫 짐꾼은 손수레에 세 상자씩 싣는다 */
      var np = B.porter > 0 && n ? Math.min(4, 1 + Math.floor(B.porter / 4)) : 0;
      while (porters.length < np) porters.push({ x: -10 - porters.length * 14, y: 98 + porters.length * 5, st: 'go', tx: 0, has: false, k: porters.length, trip: 0, sprint: 0 });
      if (porters.length > np) porters.length = np;
      if (B.sold > 0.75) porters.forEach(function (p) { p.sprint = 4; });
      porters.forEach(function (p) {
        var full = fill >= 0.999, sp = (24 + (T - B.popW < 1 ? 26 : 0)) * (p.sprint > 0 ? 1.9 : 1), gx, gy; if (p.sprint > 0) p.sprint -= dt;
        p.rest = full && !p.has && p.st === 'back' && p.x < 20 + p.k * 11; if (p.rest) { p.mv = false; return; }
        if (p.trip > 0) { p.trip -= dt; p.mv = false; return; }
        if (p.st === 'go') { if (!p.tx) { p.sk = Math.floor(Math.random() * n); p.tx = STX(p.sk) + 8; p.has = !full; } gx = p.tx; gy = 84; } else { gx = full ? 8 + p.k * 11 : -10; gy = full ? 112 : 98 + p.k * 5; }
        var dx = gx - p.x, dy = gy - p.y, d = Math.sqrt(dx * dx + dy * dy); p.dir = dx < 0 ? -1 : 1; p.mv = d > 1;
        if (d > 1) { p.x += dx / d * Math.min(d, sp * dt); p.y += dy / d * Math.min(d, sp * dt); if (p.has && p.x > 20 && p.x < 150 && Math.random() < dt * 0.04) p.trip = 0.9; }
        else if (p.st === 'go') { if (p.has) { B.stPop[p.sk] = T; for (var q = 0; q < 5; q++) B.dust.push({ x: p.x + 2 + Math.random() * 6, y: 94, vx: (Math.random() - 0.5) * 16, vy: -6 - Math.random() * 8, life: 0.5 }); } p.st = 'back'; p.has = false; } else if (!full) { p.st = 'go'; p.tx = 0; }
      });
      porters.forEach(function (p) { list.push({ y: p.y, f: function () {
        var cartP = p.k === 0 && B.porter >= 8, pal = { h: '#6b4a3a', H: '#4a3424', v: '#8a8e98', w: '#5e616a', p: '#4a3a30' }, x0 = Math.round(p.x), y0 = Math.round(p.y);
        if (p.rest) { box(x0 - 1, y0 + 8); t.man(x0, y0 - 1, pal, 0, 1); px(x0, y0 + 9, 6, 2, '#4a3a30'); spr(x0 + 7, y0 - 5 - Math.floor(T * 1.5 + p.k) % 2, ['###', '.#.', '###'], { '#': '#cfc8b4' }); return; }
        if (p.trip > 0) { box(x0 + (p.dir > 0 ? 9 : -9), y0 + 7); t.man(x0, y0 + 2, pal, 0, p.dir); px(x0 + 2, y0 - 4, 1, 3, '#ffd95a'); px(x0 + 2, y0, 1, 1, '#ffd95a'); return; }
        if (cartP) { var cxp = x0 + (p.dir > 0 ? 7 : -9); px(cxp, y0 + 10, 9, 2, OL); px(cxp + 1, y0 + 12, 3, 3, OL); px(cxp + 5, y0 + 12, 3, 3, OL); px(cxp + (p.dir > 0 ? 0 : 8), y0 + 2, 1, 9, OL); if (p.has) { box(cxp + 1, y0 + 4); box(cxp + 1, y0 - 1); box(cxp + 1, y0 - 6); } }
        else if (p.has) box(x0 + (p.dir > 0 ? -5 : 4), y0 + 2);
        t.man(x0, y0, pal, p.mv ? Math.floor(T * (p.sprint > 0 ? 12 : 7) + p.k) % 2 : 0, p.dir);
        if (p.sprint > 0 && p.mv) { var sd = Math.floor(T * 8 + p.k) % 3; px(x0 + (p.dir > 0 ? -2 - sd : 7 + sd), y0 + 1 + sd, 1, 2, '#9ad0ff'); px(x0 + (p.dir > 0 ? -4 - sd : 9 + sd), y0 + 8, 2, 1, 'rgba(200,200,210,.5)'); }
      } }); });
      B.dust = B.dust.filter(function (p) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; if (p.life > 0) px(p.x, p.y, 2, 2, 'rgba(210,200,180,' + (p.life * 1.4).toFixed(2) + ')'); return p.life > 0; });
      /* 흥정꾼(샀을 때만): 계산대와 종. 간판을 올려다보며 기다리다가(머리 위에 노리는 시세), 팔 때 종을 울리고 동전이 계산대로 모인다 */
      if (B.broker > 0) list.push({ y: 109, f: function () { g.save(); g.translate(-46, 0);
        pool(68, 124, 14, '.08'); var ring = B.autoSold > 0, okNow = B.on && pr >= (B.peak ? PEAK : MEAN), sw = ring ? (Math.floor(T * 12) % 2 ? 1 : -1) : 0;
        t.man(63, 104 - (ring && Math.floor(T * 8) % 2 ? 1 : 0), { h: '#3a3028', v: '#3f8452', w: '#ffd95a' }, 0, 1);
        if (ring) px(69, 105, 1, 4, '#f1c9a0');
        px(58, 113, 20, 4, OL); px(59, 114, 18, 2, '#b08a4e'); px(59, 114, 18, 1, '#d0aa6a'); px(59, 117, 18, 10, OL); px(60, 117, 16, 9, '#6b4a32'); px(60, 117, 16, 1, '#4a3424'); px(64, 119, 8, 5, OL); px(65, 120, 6, 3, '#f0b400'); px(67, 120, 2, 3, '#8a6800');
        px(60, 111, 6, 3, OL); px(61, 112, 4, 1, '#f1f0e6');      /* 장부 */
        px(78, 98, 1, 29, OL); px(74, 98, 5, 1, OL); px(74 + sw, 99, 1, 2, OL); px(72 + sw, 101, 5, 4, OL); px(73 + sw, 101, 3, 3, ring ? '#ffd95a' : '#d89a1a'); px(74 + sw * 2, 105, 1, 1, OL);
        if (ring) { var rp = Math.floor(T * 10) % 3; px(69 - rp, 100, 1, 3, '#fff6c8'); px(80 + rp, 100, 1, 3, '#fff6c8'); px(70 - rp, 98, 1, 1, '#fff6c8'); px(79 + rp, 98, 1, 1, '#fff6c8'); }
        if (!B.on) spr(70, 97 - Math.floor(T * 2) % 2, ['###', '.#.', '###'], { '#': '#f1f0e6' });
        else if (!ring) {      /* 기다리는 동안은 말줄임표, 노리는 시세가 되면 동전이 깜빡인다(화살표는 뜻을 알기 어려웠다) */
          px(56, 91, 11, 9, OL); px(57, 92, 9, 7, '#f1f0e6'); px(64, 100, 2, 1, OL);
          if (okNow) { var cb = Math.floor(T * 4) % 2; px(59, 93, 5, 5, OL); px(60, 94, 3, 3, cb ? '#ffd95a' : '#f0b400'); px(61, 94, 1, 3, '#8a6800'); }
          else for (var dq = 0; dq < 3; dq++) px(58 + dq * 3, 95 - (Math.floor(T * 3) % 3 === dq ? 1 : 0), 1, 1, '#6a6d76'); }
        g.restore(); } });
      /* 호객꾼(샀을 때만): 상자 위에 올라 확성기로 외친다. 살 때마다 손님이 몰려온다 */
      /* 호객꾼(샀을 때만): 길을 오가며 확성기로 외친다. 몇 초에 한 번 크게 외치면 폴짝 뛰고 말이 뜨고, 지나던 손님들이 놀라(!) 좌판으로 몰려온다. 많이 살수록 자주 외친다 */
      var nc = B.crier > 0 ? Math.min(2, 1 + Math.floor(B.crier / 10)) : 0;
      while (B.crier_.length < nc) B.crier_.push({ x: B.crier_.length ? 150 : 40, dir: B.crier_.length ? -1 : 1, hop: 0 }); if (B.crier_.length > nc) B.crier_.length = nc;
      if (nc) { B.cry -= dt; if (B.cry <= 0) { B.cry = Math.max(5, 12 - B.crier * 0.25) + Math.random() * 3; var who = B.crier_[Math.floor(Math.random() * nc)]; who.hop = 1.2; B.rush = 3; B.shock = 0.9; bSay(['싸요 싸요!', '골라 골라!', '떨이요 떨이!', '어서 오세요!', '오늘만 이 값!'][Math.floor(Math.random() * 5)], Math.max(30, Math.min(154, who.x + 3)), 84, 'gold'); } }
      if (B.shock > 0) B.shock -= dt;
      B.crier_.forEach(function (c, kk) { var cy = kk ? 97 : 93;
        if (c.hop > 0) c.hop -= dt; else { c.x += c.dir * 9 * dt; if (c.x > 158) c.dir = -1; if (c.x < 26) c.dir = 1; }
        list.push({ y: cy, f: function () { var hopping = c.hop > 0, jy = hopping ? Math.round(Math.abs(Math.sin(c.hop * 8)) * 4) : 0, d = c.dir, cx = Math.round(c.x), sh = hopping || Math.floor(T * 2.5 + kk) % 3 !== 0;
          t.man(cx, cy - jy, { h: '#c8483a', H: '#8a2e26', v: '#f0b400', w: '#17180f' }, hopping ? 0 : Math.floor(T * 5 + kk) % 2, d);
          var mx = d > 0 ? cx + 6 : cx - 5; px(mx, cy + 3 - jy, 5, 3, OL); px(mx + (d > 0 ? 0 : 3), cy + 4 - jy, 2, 1, '#f1f0e6'); px(mx + (d > 0 ? 3 : 0), cy + 2 - jy, 2, 5, OL); px(mx + (d > 0 ? 3 : 1), cy + 3 - jy, 1, 3, '#c8483a');
          if (sh) { var rings = hopping ? 3 : 1; for (var w2 = 0; w2 < rings; w2++) { var wv = (Math.floor(T * 8) + w2) % 3, wx3 = d > 0 ? mx + 6 + wv * 2 + w2 * 3 : mx - 2 - wv * 2 - w2 * 3; px(wx3, cy + 1 - wv - w2 - jy, 1, 2, '#fff6c8'); px(wx3, cy + 5 + wv + w2 - jy, 1, 2, '#fff6c8'); px(wx3 + d, cy + 3 - jy, 1, 1, '#fff6c8'); } }
        } }); });
      /* 단골은 저마다 오는 법이 다르다: 김 영감은 지팡이 짚고 걸어서, 떡집 아주머니는 김 나는 손수레, 고물상은 고물 트럭, 약초꾼은 자전거, 국밥집은 오토바이 */
      var o2 = B.order; if (o2) regV = REG.indexOf(o2.who);
      var vsp = [20, 24, 46, 38, 56][regV] || 30; if (o2) { if (regX > 146) regX = Math.max(146, regX - vsp * dt); } else if (regX < 230) regX += vsp * dt;
      if (regX < 230) list.push({ y: 104, f: function () { var o = B.order, here = o && regX <= 146.5, walking = !here, dir = o ? -1 : 1, st = walking ? Math.floor(T * 6) % 2 : 0, x0 = Math.round(regX), who = { h: ['#e8e0cc', '#6b4a3a', '#3a3028', '#a8a290', BK][regV], v: ['#7a6a5a', '#c8483a', '#5a6a7a', '#3f8452', '#80589c'][regV], w: '#f1f0e6' };
        function flip(cx, f) { g.save(); if (dir > 0) { g.translate(cx * 2, 0); g.scale(-1, 1); } f(); g.restore(); }
        function wheelS(cx, cy) { px(cx - 2, cy - 3, 5, 7, OL); px(cx - 3, cy - 2, 7, 5, OL); px(cx - 2, cy - 2, 5, 5, '#55585f'); px(cx - 1, cy - 1, 3, 3, '#24232e'); }
        if (regV === 0) { t.man(x0, 104, who, st, dir); px(x0 + (dir < 0 ? -2 : 7), 109 + st, 1, 8, '#b08a4e'); px(x0 + (dir < 0 ? -2 : 6), 109 + st, 2, 1, '#b08a4e'); }
        else if (regV === 1) { var cx1 = here ? x0 + 16 : x0 + (dir < 0 ? -10 : 16); t.man(x0, 104, who, st, dir);
          px(cx1 - 6, 106, 13, 9, OL); px(cx1 - 5, 107, 11, 7, '#b08a4e'); px(cx1 - 5, 107, 11, 1, '#d0aa6a'); px(cx1 - 4, 104, 9, 3, OL); px(cx1 - 3, 105, 7, 1, '#f1f0e6'); wheel5(cx1 - 3, 116); wheel5(cx1 + 3, 116);
          for (var q = 0; q < 3; q++) { var ph = (T * 3 + q * 2) % 6; px(cx1 - 2 + q * 2 + Math.round(Math.sin(ph + q)), 102 - ph, 1, 2, 'rgba(240,236,220,' + (0.6 * (1 - ph / 6)).toFixed(2) + ')'); } }
        else if (regV === 2) { var tx = here ? x0 + 10 : x0 - 4; flip(tx + 13, function () {
            g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(tx, 119, 27, 1);
            px(tx - 1, 104, 11, 13, OL); px(tx, 105, 9, 11, '#3f78ac'); px(tx, 105, 9, 1, '#6aa6d8'); px(tx + 1, 107, 4, 4, '#9ad0ff'); px(tx + 9, 109, 18, 8, OL); px(tx + 10, 110, 16, 6, '#6b4a32'); px(tx + 10, 110, 16, 1, '#84603f');
            px(tx + 11, 104, 6, 6, OL); px(tx + 12, 105, 4, 5, '#8a8e98'); px(tx + 18, 106, 7, 4, OL); px(tx + 19, 107, 5, 3, '#b87a5a'); px(tx + 15, 102, 5, 3, OL); px(tx + 16, 103, 3, 1, '#d89a1a');
            wheel7(tx + 4, 116, walking); wheel7(tx + 21, 116, walking); if (walking) { glow(tx - 12, 114, 14, 6, 0.3); px(tx - 1, 112, 1, 2, '#fff6c8'); } });
          if (here) t.man(x0, 104, who, 0, -1); }
        else if (regV === 3) { if (here) { bicycle(x0 + 9, 117, -1, false, null); t.man(x0, 104, who, 0, -1); } else bicycle(x0 - 4, 117, dir, true, who); }
        else { if (here) { scooter(x0 + 9, 117, -1, false, '#c8483a', null, false, false); t.man(x0, 104, who, 0, -1); } else scooter(x0 - 5, 117, dir, true, '#c8483a', who, false, true); }
        if (!here) return;
        var ok = B.goods >= o.need; g.save(); g.translate(-13, 0);
        px(141, 84, 36, 17, BK); px(142, 85, 34, 15, '#f1f0e6'); px(142, 99, 34, 1, '#cfc8b4'); px(160, 101, 4, 1, BK); px(161, 102, 2, 1, BK); px(160, 100, 4, 1, '#f1f0e6');
        box(144, 89); px(154, 89, 20, 4, OL); px(155, 90, 18, 2, '#cfc8b4'); px(155, 90, Math.round(18 * Math.min(1, B.goods / o.need)), 2, ok ? '#2f6b3c' : '#d89a1a');
        px(155, 95, 18, 1, '#cfc8b4'); px(155, 95, Math.round(18 * o.left / (o.max || 90)), 1, o.left < 20 ? '#c8483a' : '#6a6d76');
        if (ok && Math.floor(T * 3) % 2) { px(140, 83, 38, 1, '#ffd95a'); px(140, 101, 20, 1, '#ffd95a'); px(164, 101, 14, 1, '#ffd95a'); px(140, 83, 1, 19, '#ffd95a'); px(177, 83, 1, 19, '#ffd95a'); } g.restore(); } });
      list.sort(function (a, b) { return a.y - b.y; }).forEach(function (o) { o.f(); });
      /* 동전: 손으로 팔면 위로 튀고, 흥정꾼이 팔면 계산대로 모인다 */
      B.parts = B.parts.filter(function (p) { p.life -= dt;
        if (B.autoSold > 0) { p.x += (22 - p.x) * Math.min(1, dt * 5); p.y += (116 - p.y) * Math.min(1, dt * 5); } else { p.vy += 90 * dt; p.x += p.vx * dt; p.y += p.vy * dt; }
        if (p.life > 0) { px(p.x - 1, p.y, 4, 2, OL); px(p.x, p.y - 1, 2, 4, OL); px(p.x, p.y, 2, 2, '#ffd95a'); px(p.x, p.y, 1, 1, '#fff6c8'); } return p.life > 0; });
      if (B.autoSold > 0) B.autoSold -= dt;
    }
    /* 구매 줄 그림(좌판 · 짐꾼 · 호객꾼 · 흥정꾼): 따로 둔 그림판에 그려 줄마다 잘라 쓴다 */
    var ob = document.createElement('canvas'); ob.width = 184; ob.height = 30; var og = ob.getContext('2d'), ot = tools(og);
    function icons() {
      var keep = [px, spr, g, t], k; px = ot.px; spr = ot.spr; g = og; t = ot;
      px(0, 0, 184, 30, '#24232e');
      var cnt = [B.stalls, B.porter, B.crier, B.broker];
      for (k = 0; k < 4; k++) { var x0 = k * 46, a = T - B.popI[k], up = a < 0.35 ? Math.round(Math.sin(a / 0.35 * Math.PI) * 4) : 0, n = cnt[k];
        if (k === 0) { g.save(); g.beginPath(); g.rect(x0, 0, 46, 26); g.clip(); stall(x0 + 4, -1 - up, Math.min(5, Math.floor(n / 5)), a < 0.5); g.restore(); }
        else if (!n) { for (var q = 4; q < 30; q += 4) px(x0 + q, 22, 2, 1, '#55546a'); }
        else if (k === 1) { var m = Math.min(3, 1 + Math.floor(n / 4)); for (q = 0; q < m; q++) { var st = Math.floor(T * 6 + q) % 2; box(x0 + 3 + q * 10, 12 - up); t.man(x0 + 8 + q * 10, 10 - up, { h: '#6b4a3a', H: '#4a3424', v: '#8a8e98', w: '#5e616a', p: '#4a3a30' }, st, 1); } }
        else if (k === 2) { var sh = Math.floor(T * 2.5) % 3 !== 0; px(x0 + 9, 20, 9, 5, OL); px(x0 + 10, 21, 7, 3, '#b8853a'); px(x0 + 10, 21, 7, 1, '#d8a654'); t.man(x0 + 10, 8 - up - (sh ? 1 : 0), { h: '#c8483a', H: '#8a2e26', v: '#f0b400', w: '#17180f' }, 0, 1); px(x0 + 16, 11 - up, 5, 3, OL); px(x0 + 19, 10 - up, 2, 5, OL); px(x0 + 19, 11 - up, 1, 3, '#c8483a'); if (sh) { var wv = Math.floor(T * 8) % 3; px(x0 + 23 + wv * 2, 9 - wv - up, 1, 2, '#fff6c8'); px(x0 + 23 + wv * 2, 14 + wv - up, 1, 2, '#fff6c8'); } }
        else { var rg = B.autoSold > 0, sw2 = rg ? (Math.floor(T * 12) % 2 ? 1 : -1) : 0; t.man(x0 + 8, 6 - up, { h: '#3a3028', v: '#3f8452', w: '#ffd95a' }, 0, 1); px(x0 + 3, 15 - up, 18, 3, OL); px(x0 + 4, 16 - up, 16, 1, '#d0aa6a'); px(x0 + 4, 18 - up, 16, 7, OL); px(x0 + 5, 18 - up, 14, 6, '#6b4a32'); px(x0 + 9, 20 - up, 6, 3, '#f0b400'); px(x0 + 24, 3 - up, 1, 22, OL); px(x0 + 20, 3 - up, 5, 1, OL); px(x0 + 19 + sw2, 5 - up, 5, 4, OL); px(x0 + 20 + sw2, 5 - up, 3, 3, rg ? '#ffd95a' : '#d89a1a'); }
        if (a < 0.3) { g.fillStyle = 'rgba(255,246,200,' + (0.6 * (1 - a / 0.3)).toFixed(2) + ')'; g.fillRect(x0, 0, 34, 26); }
        var s2 = String(n), w = s2.length * 4 + 3; if (k < 3) { px(x0 + 38 - (w >> 1) - 1, 5, w + 2, 9, OL); px(x0 + 38 - (w >> 1), 6, w, 7, n ? '#17180f' : '#3a382f'); t.num(s2, x0 + 38 - (w >> 1) + 2, 7, n ? '#ffd95a' : '#8a887c'); }
        if (k === 0) { var fr = B.stFrac || 0; px(x0, 26, 34, 3, OL); px(x0 + 1, 27, 32, 1, '#3a3848'); px(x0 + 1, 27, Math.round(32 * Math.min(1, fr)), 1, '#f0b400'); for (q = 0; q < 4; q++) px(x0 + 35 + (q % 2) * 4, 16 + (q >> 1) * 4, 3, 3, q < (B.stTier || 0) ? '#ffd95a' : '#3a382f'); }
      }
      px = keep[0]; spr = keep[1]; g = keep[2]; t = keep[3];
    }
    return { draw: draw, icons: icons, icon: ob };
  })();

      bNew();
      return { draw: function (dt, v) { T += dt; bSync(v); bG.draw(dt); bG.icons(); }, sold: bSold, filled: bFilled,
        bought: function (k) { B.popI[k] = T; if (k === 0) B.popS = T; else if (k === 1) { B.popW = T; B.popS = T; } else if (k === 2) B.rush = 4; else B.autoSold = 1.1; }, icon: bG.icon };
    }
    return { town: town, market: market };
  })();

  /* ---------- 1 · 2구역 장면을 게임에 잇는다(5.3.2) ---------- */
  /* ====== 5.4.0 3구역 광산 장면 ======
   * 시안(/home/claude/z3mine)의 그림을 옮겼다. 그림 상태 S 는 매 프레임 core 의 광산 상태에서 옮겨 오고(sync), 보기만 하는 것은 여기서만 움직인다(vtick).
   * MS.mine(cv, flBox, host) → { draw(dt, state), event(ev), tapped(out), icon(id, ctx, state) }. host: { C, fmt, tap(x, y), blast(), cheer(), send() }
   */
  var MS = (function () {
    /* ================= 두 시안이 같이 쓰는 것 =================
     * 화면은 가로 184칸짜리 작은 캔버스에 그리고 CSS로 키운다(image-rendering: pixelated).
     * 글자는 캔버스가 아니라 그 위에 얹은 DOM으로 띄운다(글꼴이 또렷하게 보이도록).
     */
    var BK = '#17180f', OL = '#191612', T = 0;
    var hostFmt = null;
    function fmt(n) { return hostFmt ? hostFmt(n) : String(Math.round(n)); }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    /* 자리마다 늘 같은 값이 나오는 난수: 배경 무늬가 프레임마다 흔들리지 않게 한다 */
    function hash(x, y) { var n = (x * 374761393 + y * 668265263) >>> 0; n = ((n ^ (n >>> 13)) * 1274126177) >>> 0; return (n ^ (n >>> 16)) >>> 0; }
    function mix(a, b, t) { var o = '#'; for (var i = 1; i < 7; i += 2) { var v = Math.round(parseInt(a.substr(i, 2), 16) * (1 - t) + parseInt(b.substr(i, 2), 16) * t); o += (v < 16 ? '0' : '') + v.toString(16); } return o; }

    function makeKit(cv, fl, W, H) {
      var main = cv.getContext('2d'), K = { g: main, main: main, W: W, H: H, bannerY: H / 2 };
      /* 구매 줄 그림처럼 다른 캔버스에 그릴 때 잠깐 붓을 바꾼다 */
      K.to = function (ctx) { K.g = ctx || main; };
      K.px = function (x, y, w, h, col) { K.g.fillStyle = col; K.g.fillRect(Math.round(x), Math.round(y), w, h); };
      K.spr = function (x, y, rows, pal, flip) {
        x = Math.round(x); y = Math.round(y);
        for (var j = 0; j < rows.length; j++) { var r = rows[j]; for (var i = 0; i < r.length; i++) { var col = pal[r.charAt(flip ? r.length - 1 - i : i)]; if (col) { K.g.fillStyle = col; K.g.fillRect(x + i, y + j, 1, 1); } } }
      };
      /* 빛은 네모가 아니라 둥글게 번지게 그린다(네모난 빛은 조잡해 보인다) */
      K.glow = function (cx, cy, r, a, rgb) {
        var gr = K.g.createRadialGradient(cx, cy, 0, cx, cy, r); rgb = rgb || '255,210,130';
        gr.addColorStop(0, 'rgba(' + rgb + ',' + a + ')'); gr.addColorStop(1, 'rgba(' + rgb + ',0)'); K.g.fillStyle = gr; K.g.fillRect(cx - r, cy - r, r * 2, r * 2);
      };
      K.say = function (text, x, y, cls) {
        var s = el('span', cls || '', text); s.style.left = (Math.max(14, Math.min(W - 14, x)) / W * 100) + '%'; s.style.top = (y / H * 100) + '%'; fl.appendChild(s);
        setTimeout(function () { if (s.parentNode) s.parentNode.removeChild(s); }, cls === 'big' ? 1700 : 1100);
      };
      /* 큰 알림은 한 번에 하나만 띄운다. 여러 일이 겹치면 줄을 세워 차례로 보여 준다(겹쳐 뜨면 읽을 수 없다) */
      var q = [], wait = 0;
      K.banner = function (text) { if (q.indexOf(text) < 0 && q.length < 3) q.push(text); };
      K.tick = function (dt) { wait -= dt; if (wait <= 0 && q.length) { K.say(q.shift(), W / 2, K.bannerY, 'big'); wait = 1.9; } };
      K.clearBanner = function () { q.length = 0; wait = 0; };
      cv.addEventListener('pointerdown', function (e) { var r = cv.getBoundingClientRect(); if (K.tap) K.tap((e.clientX - r.left) / r.width * W, (e.clientY - r.top) / r.height * H); e.preventDefault(); });
      return K;
    }

    /* 사람(6×12). hat: 모자 색, lamp: 안전모 불빛(없으면 모자 색), 두 팔 든 모양과 내린 모양 */
    var MAN = {
      up: ['...#..', '.yyyy.', 'yyyyyl', '.ssss.', '.s.se.', '.ssss.', 'vvvvvv', 'vvvvvv', 'vvvvvv', '.pppp.', '.p..p.', 'kk..kk'],
      dn: ['......', '.yyyy.', 'yyyyyl', '.ssss.', '.s.se.', '.ssss.', 'vvvvvv', 'vvvvvv', 'vvvvvv', '.pppp.', '.pp.p.', 'kk..kk'],
      w1: ['......', '.yyyy.', 'yyyyyl', '.ssss.', '.s.se.', '.ssss.', 'vvvvvv', 'vvvvvv', 'vvvvvv', '.pppp.', '.p..p.', 'kk..kk'],
      w2: ['......', '.yyyy.', 'yyyyyl', '.ssss.', '.s.se.', '.ssss.', 'vvvvvv', 'vvvvvv', 'vvvvvv', '.pppp.', '..pp..', '.kkk..']
    };
    function manPal(hat, vest, lamp) { return { y: hat, l: lamp || hat, s: '#f1c9a0', e: BK, v: vest, p: '#3c3a36', k: BK, '#': hat }; }
    function shadow(K, x, y, w) { K.g.fillStyle = 'rgba(0,0,0,.4)'; K.g.fillRect(Math.round(x), Math.round(y), w, 1); }
    var ZOM = [
      ['..gggg', '.ggggg', '.grgrg', '.ggggg', '..gkk.', 'tttttt', 'tttttg', 'ttttt.', '.pppp.', '.p..p.', '.p..pp', 'kk....'],
      ['..gggg', '.ggggg', '.grgrg', '.ggggg', '..gkk.', 'tttttt', 'tttttg', 'ttttt.', '.pppp.', '.pp.p.', 'pp..p.', '....kk']
    ];
    function zomPal(k, hurt, big) { return { g: hurt ? '#ffffff' : big ? '#b8604a' : ['#7aa85a', '#6a9a6a', '#8a9a4a'][k % 3], r: '#ff3b2b', k: '#2a1c16', t: ['#5a4a6a', '#6a5a3a', '#4a5a6a'][k % 3], p: '#3a3430' }; }

    /* 연타 열기: 손으로 누를수록 차고, 가득 차면 잠깐 두 배가 된다. 손으로 할 때만 얻는 보상이다(가만히 < 자동 < 손). */
    function heatBar(K, x, y, w, heat, on) {
      var px = K.px, blink = Math.floor(T * 8) % 2;
      K.spr(x - 8, y - 2, ['..f..', '.ff..', '.fyf.', 'fyyf.', 'fywyf', '.fyf.'], { f: on && blink ? '#ffd95a' : '#e8762a', y: '#ffd95a', w: '#fff6c8' });
      px(x - 1, y - 1, w + 2, 5, OL); px(x, y, w, 3, '#2b2e36');
      px(x, y, Math.round(w * Math.max(0, Math.min(1, heat))), 3, on ? (blink ? '#fff6c8' : '#ffd95a') : '#e8762a');
      px(x, y, Math.round(w * Math.max(0, Math.min(1, heat))), 1, 'rgba(255,255,255,.35)');
    }
    /* 위험 테두리: 좀비가 가까이 올수록 화면 가장자리가 붉게, 더 빠르게 뛴다(0~1) */
    function danger(K, near) {
      if (!(near > 0)) return; var a = (0.10 + 0.22 * near) * (0.6 + 0.4 * Math.sin(T * (5 + near * 12))), g = K.g, W = K.W, H = K.H, gr;
      gr = g.createLinearGradient(0, 0, 26, 0); gr.addColorStop(0, 'rgba(255,30,20,' + a.toFixed(3) + ')'); gr.addColorStop(1, 'rgba(255,30,20,0)'); g.fillStyle = gr; g.fillRect(0, 0, 26, H);
      gr = g.createLinearGradient(W, 0, W - 26, 0); gr.addColorStop(0, 'rgba(255,30,20,' + a.toFixed(3) + ')'); gr.addColorStop(1, 'rgba(255,30,20,0)'); g.fillStyle = gr; g.fillRect(W - 26, 0, 26, H);
    }
    /* 바리케이드: 말뚝 둘에 널빤지를 엇갈려 댔다. frac(남은 정도)이 줄면 널빤지가 떨어져 나간다. hit이면 흔들린다 */
    function barricade(K, x, floor, frac, hit) {
      var px = K.px, j = hit ? Math.round(Math.sin(T * 40)) : 0, n = Math.ceil(4 * frac), i;
      px(x - 1 + j, floor - 20, 3, 20, OL); px(x + j, floor - 19, 1, 19, '#8a6e4c'); px(x + 5 + j, floor - 20, 3, 20, OL); px(x + 6 + j, floor - 19, 1, 19, '#6a5238');
      for (i = 0; i < n; i++) { var y = floor - 5 - i * 4; px(x - 3 + j, y - 1, 13, 4, OL); px(x - 2 + j, y, 11, 2, i % 2 ? '#8a6e4c' : '#a8845a'); px(x - 2 + j, y, 11, 1, 'rgba(255,255,255,.18)'); px(x - 1 + j, y + 1, 1, 1, '#c8ccd4'); px(x + 7 + j, y + 1, 1, 1, '#c8ccd4'); }
      if (frac > 0 && frac < 1) { px(x - 3, floor - 25, 13, 3, OL); px(x - 2, floor - 24, Math.round(11 * frac), 1, frac < 0.35 ? '#ff4a3a' : '#7ed492'); }
    }
    var SKY = [
      { n: '노을', a: '#c96f52', b: '#f6cf96', hill: '#8a5a52', dark: 0.0 }, { n: '밤', a: '#0e1328', b: '#2c3a66', hill: '#1d2238', dark: 0.25 },
      { n: '아침', a: '#7fb8e6', b: '#d6ecf6', hill: '#8fa3b8', dark: 0.0 }, { n: '비', a: '#5d6672', b: '#8c96a0', hill: '#565e6a', dark: 0.1 },
      { n: '눈', a: '#8f9aa8', b: '#d4dae2', hill: '#8a94a2', dark: 0.05 }
    ];

    function mine(cv, flBox, host) {
    var W = 184, H = 140, OFF = 20, GY = 44, BAND_Y = 28, TUN_Y = 76, FLOOR = 117, STEP = 6, FACE = 152, MY = FLOOR - 12;
    var K = makeKit(cv, flBox, W, H + OFF), px = K.px, spr = K.spr, g = K.main; K.bannerY = 50 + OFF;
    function say(text, x, y, cls) { K.say(text, x, y + OFF, cls); }      /* 땅속 좌표로 띄우는 글자 */
    var DG = { 0: ['###', '#.#', '#.#', '#.#', '###'], 1: ['.#.', '##.', '.#.', '.#.', '###'], 2: ['###', '..#', '###', '#..', '###'], 3: ['###', '..#', '###', '..#', '###'], 4: ['#.#', '#.#', '###', '..#', '..#'], 5: ['###', '#..', '###', '..#', '###'], 6: ['###', '#..', '###', '#.#', '###'], 7: ['###', '..#', '..#', '.#.', '.#.'], 8: ['###', '#.#', '###', '#.#', '###'], 9: ['###', '#.#', '###', '..#', '###'] };
    /* 지층: [이름, 광석 색, 밝은 색, 어두운 색] · 흙: [바탕, 어두운 무늬, 밝은 무늬] */
    var ORE = [['석탄', '#3a3d49', '#5c606c', '#22242b'], ['철광석', '#a8604a', '#d08a6c', '#74402e'], ['구리', '#c8822a', '#f0b05a', '#8a5a1a'], ['은', '#aab0bc', '#e6eaf0', '#6c727e'], ['금', '#f0b400', '#ffe27a', '#8a6800'], ['수정', '#5ab4f0', '#d0f2ff', '#3a70a4']];
    var EARTH = [['#4c3b2c', '#3a2c20', '#5c4936'], ['#4e3832', '#3a2925', '#60463e'], ['#47392a', '#34291d', '#5a4936'], ['#3b3d46', '#2a2c34', '#4c4f5a'], ['#40382a', '#2e281c', '#544a36'], ['#2c3648', '#1e2634', '#3c4960']];
    /* --- 게임 상태와 화면 상태를 잇는 곳 ---
     * S 는 그림이 읽는 한 덩어리다. 게임 규칙에 걸린 값(깊이 · 바위 · 좀비 · 큰 광차 · 쿨타임 …)은 매 프레임 core 에서 옮겨 오고(sync),
     * 보기만 하는 것(파편 · 광차 행렬 · 바구니꾼 · 승강기꾼 · 트럭 · 망루지기 · 새 · 정전 · 낙석 …)은 여기서만 움직인다(vtick).
     * 그래서 그림이 틀려도 물자는 틀리지 않고, 저장에도 그림 상태가 섞이지 않는다. */
    var OPT = { cart: true, hold: false, fever: false }, CARTX = 76, DOORX = 37, WALLX = 50, REACH = 44, SHUT_STOP = CARTX + 17;
    var GS = null;      // 게임 상태(state)
    var S = { depth: 1, hp: 1, max: 1, route: 0, bossT: 30, load: { n: 0, v: 0, t: 0 }, heat: 0, fever: 0, blastT: 0, cheer: 0, cheerT: 0, flee: 0, raidIn: 99, vein: 0,
      gem: null, chest: null, wallHp: 0, wall: 0, guard: 0, miners: 1, pick: 0, cartLv: 0, combo: 0, zom: [],
      carts: [], parts: [], shake: 0, swing: 0, slide: 0, drop: 0, bats: [], boom: 0, wallHit: 0, heal: 0, shot: 0, shotX: 0, fling: null,
      dark: 0, darkIn: 55, fall: 0, fallIn: 34, rocks: [], sky: Math.floor(Math.random() * 5), truck: null, dock: 0, pile: 0, trucks: 0,
      hauler: { x: 33, st: 'wait', carry: false, px: 33, scared: false, hidden: false, how: 0 }, amb: { birdsIn: 9, birds: null, crow: { st: 'away', x: 104, y: 0, t: 6 }, starIn: 6, star: null },
      sen: { face: 1, t: 0, gun: 0, shot: 0, sx: 0, act: 0 }, lm: { x: 33, scared: false }, toss: [], shut: [], hold: null, strayIn: 38, doorOpen: 0, top: [],
      gd: { x: 62, st: 'idle', t: 0, act: 0, face: 1, alert: 0 }, chestAnim: null };
    function M() { return C.mineOf(GS); }
    function tier() { return C.mineTier(S.depth); }
    function tierOf(d) { return C.mineTier(d); }
    function boss() { return C.mineBoss(S.depth); }
    function route() { return C.mineRoute(GS); }
    function rockHp() { return C.mineRockHp(GS); }
    function cap() { return C.mineCap(GS); }
    function wallMax() { return Math.max(1e-9, C.mineWallMax(GS)); }
    function isLive(z) { return C.mineLive(z); }
    function inReach(z) { return C.mineReach(z); }
    function chips(n, x, y, c1, c2) { for (var k = 0; k < n; k++) S.parts.push({ x: x + Math.random() * 6, y: y + Math.random() * 10, vx: -20 - Math.random() * 50, vy: -40 + Math.random() * 50, life: 0.5, c: Math.random() < 0.4 ? c1 : c2 }); }
    function burst(x, y, col) { for (var k = 0; k < 10; k++) S.parts.push({ x: x, y: y, vx: (Math.random() - 0.5) * 50, vy: -50 - Math.random() * 40, life: 0.6, c: col }); }
    function inflight() { var n = 0; S.shut.forEach(function (q) { if (q.st === 'go') n++; }); return n; }
    /** 게임 상태를 그림 상태로 옮긴다. */
    function sync() {
      var m = M(), lv = GS.machines;
      S.depth = m.depth; S.max = rockHp(); S.hp = m.hp > 0 ? m.hp : S.max; S.route = m.route; S.bossT = m.bossT;
      S.load = { n: Math.max(0, m.load.n - inflight()), v: m.load.v, t: m.load.t };
      S.heat = m.heat; S.fever = m.fever; S.blastT = m.blastT; S.cheer = m.cheer; S.cheerT = m.cheerT; S.flee = m.flee; S.raidIn = m.raidIn; S.vein = m.vein; S.combo = m.combo;
      S.gem = m.gem ? { x: m.gem.x, y: 108, t: m.gem.t } : null;
      S.chest = m.chest ? { x: m.chest.x, t: m.chest.t, open: 0 } : S.chestAnim && S.chestAnim.open < 1.2 ? S.chestAnim : null;
      S.wallHp = m.wallHp; S.wall = lv.wall || 0; S.guard = lv.guard || 0; S.pick = lv.pick || 0; S.cartLv = lv.minecart || 0; S.powder = lv.powder || 0;
      S.miners = Math.min(4, 1 + Math.floor((lv.miner || 0) / 10));      // 그림 속 광부 수: 광부 열 단계마다 한 명(넷까지)
      m.zom.forEach(function (z) { if (z.ph === undefined) z.ph = Math.random() * 6; });
      S.zom = m.zom.concat(S.top);
      S.wallHit = m.zom.some(function (z) { return z.st === 'bash'; }) ? 0.15 : 0;
    }

    function sheet(w, h) { var c = document.createElement('canvas'); c.width = w; c.height = h; var x = c.getContext('2d'); return { cv: c, P: function (a, b, ww, hh, col) { x.fillStyle = col; x.fillRect(Math.round(a), Math.round(b), ww, hh); } }; }
    var skyCv = null, skyKey = -1, caveCv = null, caveKey = -1, bandCv = null, bandKey = -1, bandInfo = { gal: [] };
    var light = document.createElement('canvas'); light.width = W; light.height = H; var lg = light.getContext('2d');
    /* 땅 위(48줄). 뒤: 하늘 · 해와 달 · 먼 언덕. 앞: 땅 · 권양탑 · 창고 · 광석 칸 · 울타리 · 망루 */
    var skyFront = null;
    function drawSky(sky) {
      var s = sheet(W, GY + 4), P = s.P, f = sheet(W, GY + 4), F = f.P, x, y, k, C = SKY[sky], snow = sky === 4;
      skyCv = s.cv; skyFront = f.cv; skyKey = sky;
      for (y = 0; y <= GY; y++) P(0, y, W, 1, mix(C.a, C.b, y / GY));
      if (sky === 0 || sky === 2) { var sc = sky === 0 ? '#ffe6a0' : '#fff6c8', sy = sky === 0 ? 22 : 6; P(118, sy, 10, 10, sc); P(116, sy + 2, 14, 6, sc); P(120, sy - 2, 6, 14, sc); P(119, sy + 1, 8, 8, '#ffffff'); }
      if (sky === 1) { for (k = 0; k < 34; k++) P(hash(k, 41) % W, hash(k, 43) % 30, 1, 1, k % 3 ? '#8088b0' : '#fff6c8'); ['..####..', '.###....', '###.....', '###.....', '###.....', '.###....', '..####..'].forEach(function (r, j) { for (var q = 0; q < 8; q++) if (r.charAt(q) === '#') P(118 + q, 7 + j, 1, 1, '#f4f0dc'); }); }
      for (x = 34; x < W; x += 9) { var h2 = 5 + hash(x, 13) % 8; P(x, GY - h2 - 6, 10, h2 + 6, mix(C.hill, C.b, 0.45)); }      /* 먼 언덕 */
      for (x = 30; x < W; x += 12) { var hh = 4 + hash(x, 3) % 9; P(x, GY - hh, 13, hh, C.hill); P(x, GY - hh, 13, 1, mix(C.hill, '#ffffff', 0.15)); if (snow) P(x, GY - hh, 13, 1, '#eef2f6'); }
      /* 앞: 땅과 건물 */
      F(0, GY, W, 4, snow ? '#e4e8ee' : '#5a6a3c'); F(0, GY, W, 1, snow ? '#ffffff' : '#7a8a52'); F(0, GY + 3, W, 1, 'rgba(0,0,0,.25)');
      if (!snow) for (x = 2; x < W; x += 5) F(x + hash(x, 1) % 3, GY - 1, 1, 2, '#6a7c46');
      [[130, 15], [141, 11]].forEach(function (tr) { var tx = tr[0], th = tr[1]; F(tx, GY - th, 2, th, '#3a2c22'); F(tx - 3, GY - th + 3, 3, 1, '#3a2c22'); F(tx - 4, GY - th + 1, 1, 2, '#3a2c22'); F(tx + 2, GY - th + 5, 3, 1, '#3a2c22'); F(tx + 4, GY - th + 3, 1, 2, '#3a2c22'); F(tx, GY - th - 2, 1, 2, '#3a2c22'); if (snow) F(tx - 3, GY - th + 2, 3, 1, '#ffffff'); });      /* 마른 나무 */
      for (x = 92; x <= 128; x += 12) { F(x, GY - 7, 2, 7, OL); F(x, GY - 7, 1, 7, '#8a6e4c'); } F(92, GY - 5, 38, 1, '#6a5238'); F(92, GY - 2, 38, 1, '#6a5238');      /* 울타리 */
      /* 권양탑 */
      F(9, 9, 4, GY - 9, OL); F(27, 9, 4, GY - 9, OL); F(10, 9, 2, GY - 9, '#8a6a44'); F(10, 9, 1, GY - 9, '#a8845a'); F(28, 9, 2, GY - 9, '#8a6a44'); F(28, 9, 1, GY - 9, '#a8845a');
      F(6, 12, 28, 4, OL); F(7, 13, 26, 2, '#a8845a'); F(7, 13, 26, 1, '#c8a070');
      for (y = 17; y < GY - 6; y += 9) for (k = 0; k < 8; k++) { F(13 + k * 2, y + k, 2, 1, '#6a5238'); F(26 - k * 2, y + k, 2, 1, '#5a4634'); }
      /* 창고 */
      F(36, 27, 26, GY - 27, OL); F(37, 28, 24, GY - 28, '#7a5638'); for (x = 39; x < 61; x += 4) F(x, 28, 1, GY - 28, '#6a4a30'); F(37, 28, 24, 1, '#96704a');
      F(34, 22, 30, 6, OL); F(35, 23, 28, 4, '#7a3b2e'); F(35, 23, 28, 1, '#a25240'); for (x = 37; x < 62; x += 5) F(x, 25, 1, 2, '#5e2c22'); if (snow) F(35, 22, 28, 2, '#f4f6f8');
      F(41, 33, 8, GY - 33, OL); F(42, 34, 6, GY - 34, '#17120e'); F(52, 31, 7, 6, OL); F(53, 32, 5, 4, '#ffd95a'); F(55, 32, 1, 4, OL); F(54, 13, 5, 10, OL); F(55, 14, 3, 9, '#6a5f54'); F(55, 14, 1, 9, '#8a7c6e');
      /* 광석 칸: 올라온 광석이 쌓이는 자리 */
      F(64, GY - 9, 2, 9, OL); F(88, GY - 9, 2, 9, OL); F(64, GY - 7, 26, 2, '#6a5238'); F(64, GY - 3, 26, 2, '#5a4634');
      /* 망루 */
      F(153, 22, 3, GY - 22, OL); F(167, 22, 3, GY - 22, OL); F(154, 22, 1, GY - 22, '#8a6e4c'); F(168, 22, 1, GY - 22, '#8a6e4c');
      for (k = 0; k < 12; k++) { F(155 + k, 24 + k, 1, 1, '#6a5238'); F(166 - k, 24 + k, 1, 1, '#5a4634'); } F(153, 36, 17, 1, '#6a5238');
      for (y = 24; y < GY; y += 4) F(171, y, 3, 1, '#8a6e4c'); F(171, 22, 1, GY - 22, '#6a5238'); F(173, 22, 1, GY - 22, '#6a5238');      /* 사다리 */
      F(149, 20, 25, 3, OL); F(150, 21, 23, 1, '#a8845a');
      F(150, 6, 2, 14, OL); F(172, 6, 2, 14, OL); F(147, 3, 29, 4, OL); F(148, 4, 27, 2, '#7a3b2e'); F(148, 4, 27, 1, '#a25240'); if (snow) F(148, 3, 27, 1, '#f4f6f8');
      F(150, 15, 9, 5, OL); F(151, 16, 7, 4, '#8a7a5a'); F(151, 16, 7, 1, '#a89870'); F(164, 15, 9, 5, OL); F(165, 16, 7, 4, '#8a7a5a'); F(165, 16, 7, 1, '#a89870');      /* 모래주머니 */
    }
    /* 트럭(앞이 왼쪽). x: 앞 끝, 짐칸에 실은 만큼 상자가 보인다 */
    /* 손수레: 한 사람이 끌고 온다. 떠날 때는 돌아서서 끌고 간다 */
    function drawHandcart(x, load, moving, out) {
      var b = GY - 3, k, st = Math.floor(T * 8) % 2, mx = out ? x + 26 : x - 8;
      for (k = 0; k < Math.min(6, load); k++) { var bx = x + 3 + (k % 3) * 6, by = b - 10 - Math.floor(k / 3) * 5; px(bx, by, 6, 6, OL); px(bx + 1, by + 1, 4, 4, k % 2 ? '#8a6a44' : '#a8845a'); }
      px(x, b - 5, 24, 4, OL); px(x + 1, b - 4, 22, 2, '#8a6e4c'); px(x + 1, b - 4, 22, 1, '#a8845a'); px(out ? x + 24 : x - 6, b - 4, 6, 1, '#6a5238');
      px(x + 8, b - 4, 8, 8, OL); px(x + 9, b - 3, 6, 6, '#3a342c'); px(x + 11, b - 1, 2, 2, '#b0b4be'); if (moving && st) px(x + 9, b, 6, 1, '#8a8e98'); else px(x + 12, b - 3, 1, 6, '#8a8e98');
      shadow(K, mx, GY, 6); spr(mx, GY - 12, moving ? (st ? MAN.w1 : MAN.w2) : MAN.dn, manPal('#8a5aa8', '#5a5a4a'), !out);
    }
    function drawTruck(x, load, moving, kind) {
      var b = GY - 3, col = kind === 1 ? '#3f78ac' : '#5f7a52', hi = kind === 1 ? '#6aa6d8' : '#86a276', lo = kind === 1 ? '#2a5a8a' : '#42583a', k, bob = moving && Math.floor(T * 10) % 2 ? 1 : 0;
      g.fillStyle = 'rgba(0,0,0,.3)'; g.fillRect(Math.round(x) + 2, GY, 36, 1);
      for (k = 0; k < Math.min(6, load); k++) { var bx = x + 16 + (k % 3) * 7, by = b - 12 - Math.floor(k / 3) * 5 - bob; px(bx, by, 7, 6, OL); px(bx + 1, by + 1, 5, 4, k % 2 ? '#8a6a44' : '#a8845a'); px(bx + 1, by + 1, 5, 1, 'rgba(255,255,255,.2)'); }
      px(x - 1, b - 13 - bob, 15, 14, OL); px(x, b - 12 - bob, 13, 12, col); px(x, b - 12 - bob, 13, 1, hi); px(x, b - 3 - bob, 13, 3, lo);
      px(x + 2, b - 10 - bob, 7, 5, '#182432'); px(x + 2, b - 10 - bob, 7, 1, '#6aa6d8'); px(x - 1, b - 4 - bob, 2, 3, '#fff6c8');
      px(x + 13, b - 8 - bob, 27, 9, OL); px(x + 14, b - 7 - bob, 25, 7, col); px(x + 14, b - 7 - bob, 25, 1, hi); px(x + 14, b - 3 - bob, 25, 3, lo); for (k = 0; k < 3; k++) px(x + 20 + k * 7, b - 6 - bob, 1, 4, lo);
      [x + 6, x + 31].forEach(function (wx) { px(wx - 3, b - 3, 7, 6, OL); px(wx - 2, b - 4, 5, 8, OL); px(wx - 1, b - 1, 3, 3, '#8a8e98'); if (moving && Math.floor(T * 12) % 2) px(wx, b - 1, 1, 3, '#c8ccd4'); else px(wx - 1, b, 3, 1, '#c8ccd4'); });
    }
    /* 땅 위에서 움직이는 것 전부(실제 화면 좌표) */
    function drawTop() {
      var t = tier(), k, C = SKY[S.sky], night = S.sky === 1;
      g.drawImage(skyCv, 0, 0);
      for (k = 0; k < 3; k++) {      /* 구름: 천천히 흐른다 */
        var cx = ((hash(k, 7) % 220) + T * (3 + k * 1.5)) % 240 - 40, cy = 4 + k * 7 + hash(k, 9) % 4, cw = 22 + hash(k, 11) % 14, cc = night ? 'rgba(60,70,110,.5)' : S.sky === 3 ? 'rgba(70,78,90,.7)' : 'rgba(255,255,255,.55)';
        px(cx, cy + 2, cw, 3, cc); px(cx + 4, cy, cw - 10, 2, cc); px(cx + 8, cy + 5, cw - 14, 1, cc);
      }
      var am = S.amb;
      if (am.star) { var sf = 1 - am.star.t / 0.6; for (k = 0; k < 6; k++) px(am.star.x + sf * 40 - k * 2, am.star.y + sf * 14 - k * 0.7, 2, 1, 'rgba(255,246,200,' + (0.9 - k * 0.14).toFixed(2) + ')'); }
      if (am.birds) for (k = 0; k < am.birds.n; k++) { var bxx = am.birds.x - Math.abs(k - (am.birds.n >> 1)) * 6, byy = am.birds.y + (k - (am.birds.n >> 1)) * 3; spr(bxx, byy, Math.floor(T * 6 + k) % 2 ? ['#.#', '.#.'] : ['...', '###'], { '#': night ? '#0c0d18' : '#2a2c34' }); }
      g.drawImage(skyFront, 0, 0);
      var cr = am.crow;
      if (cr.st !== 'away') { var fly = cr.st !== 'sit', cy2 = GY - 10 + cr.y; if (fly) spr(cr.x - 1, cy2, Math.floor(T * 10) % 2 ? ['#...#', '.###.', '..#..'] : ['.....', '#####', '..#..'], { '#': '#14151a' }); else { spr(cr.x - 1, cy2 + (Math.floor(T * 1.5) % 4 === 0 ? 1 : 0), ['.##.', '###o', '.##.'], { '#': '#14151a', o: '#c8822a' }); } }
      /* 권양탑 바퀴와 줄 */
      var lifting = S.carts.some(function (c) { return c.st === 1; }), wf = Math.floor(T * (lifting ? 12 : 1.5)) % 4;
      px(15, 2, 10, 12, OL); px(14, 4, 12, 8, OL); px(16, 3, 8, 10, '#70757f'); px(15, 5, 10, 6, '#70757f'); px(17, 5, 6, 6, '#24262d'); if (wf % 2) px(19, 3, 2, 10, '#b0b4be'); else px(15, 7, 10, 2, '#b0b4be'); px(19, 7, 2, 2, '#e0e4ea'); px(20, 13, 1, GY - 10, '#8a8e98');
      for (k = 0; k < 3; k++) { var ph = (T * 3 + k * 3) % 9; px(55 + Math.round(Math.sin(ph + k) * 1.5), 11 - ph, ph > 5 ? 3 : 2, 2, 'rgba(240,232,214,' + (0.5 * (1 - ph / 9)).toFixed(2) + ')'); }      /* 굴뚝 연기 */
      for (k = 0; k < S.pile; k++) { var qx = 67 + (k % 4) * 5 + (Math.floor(k / 4) % 2) * 2, qy = GY - 4 - Math.floor(k / 4) * 3; px(qx, qy, 5, 4, OL); px(qx, qy, 4, 3, ORE[t][k % 2 ? 1 : 0]); px(qx, qy, 3, 1, ORE[t][1]); }      /* 광석 더미 */
      /* 하역꾼과 손수레 · 권양탑 아래 내려놓인 광석 */
      for (k = 0; k < Math.min(3, S.dock); k++) { px(30 + k * 2, GY - 3 - k * 2, 5, 3, OL); px(30 + k * 2, GY - 3 - k * 2, 4, 2, ORE[t][k % 2]); }
      var hl = S.hauler, moving = hl.st !== 'wait' && !hl.scared, fwd = hl.st !== 'back', hx = Math.round(hl.x), st2 = Math.floor(T * 9) % 2, bx = fwd ? hx + 6 : hx - 9;
      if (hl.scared) {      /* 달아나는 중: 손수레는 그 자리에 두고 사람만 뛴다. 숨으면 창고 문틈으로 눈만 보인다 */
        if (hl.hidden && hl.how === 1) { var dk2 = Math.round(Math.sin(T * 30)); spr(hx + dk2, GY - 7, MAN.dn.slice(0, 7), manPal('#c8822a', '#5a6a7a'), fwd); if (Math.floor(T * 3) % 2) px(hx + 2, GY - 12, 2, 3, '#ffd95a'); }      /* 손수레 뒤에 웅크려 떤다 */
        else if (hl.hidden) { if (Math.floor(T * 2) % 4) { px(44, GY - 8, 1, 1, '#f1e6c8'); px(46, GY - 8, 1, 1, '#f1e6c8'); } }
        else { var rx = Math.round(hl.px), rl = hl.px > 44 === S.zom.some(function (z) { return z.st === 'top' && z.x < 150; }); shadow(K, rx, GY, 6); spr(rx, GY - 12 - (Math.floor(T * 14) % 2), Math.floor(T * 14) % 2 ? MAN.w1 : MAN.w2, manPal('#c8822a', '#5a6a7a'), rl); px(rx + 2, GY - 18, 2, 3, '#ffd95a'); px(rx + 2, GY - 14, 2, 1, '#ffd95a'); }
      } else {
        shadow(K, hx, GY, 6); spr(hx, GY - 12 + (!moving && Math.floor(T * 1.2) % 3 === 0 ? 1 : 0), moving ? (st2 ? MAN.w1 : MAN.w2) : MAN.dn, manPal('#c8822a', '#5a6a7a'), !fwd);
      }
      px(fwd ? hx + 4 : hx - 2, GY - 6, 4, 1, '#8a6a44');      /* 손잡이 */
      px(bx - 1, GY - 8, 10, 6, OL); px(bx, GY - 7, 8, 4, '#70757f'); px(bx, GY - 7, 8, 1, '#9a9ea8'); px(bx + 2, GY - 3, 4, 4, OL); px(bx + 3, GY - 2, 2, 2, moving && st2 ? '#c8ccd4' : '#8a8e98');
      if (hl.carry) { px(bx + 1, GY - 10, 6, 3, ORE[t][0]); px(bx + 2, GY - 11, 4, 1, ORE[t][1]); px(bx + 1, GY - 10, 5, 1, ORE[t][1]); }
      if (hl.dump > 0) for (k = 0; k < 4; k++) px(72 + k * 3, GY - 8 - Math.round(hl.dump * 20) + k % 2 * 2, 2, 2, ORE[t][k % 2]);
      /* 망루: 깃발 · 등 · 망루지기 */
      var fw = Math.floor(T * 4) % 2; px(175, -1, 1, 6, '#8a8e98'); px(176, 0, 5, 3, '#c8483a'); px(176 + (fw ? 3 : 2), fw ? 1 : 0, 3, 3, '#c8483a'); px(176, 0, 5, 1, '#e06a58');
      px(152, 8, 1, 3, '#4a3a2a'); px(151, 11, 3, 3, OL); px(152, 12, 1, 1, night || S.sky === 3 ? '#ffd95a' : '#8a6800');
      var sen = S.sen, sx = 159, sy = 8, fl = sen.face < 0, aim = S.zom.some(function (z) { return z.st === 'top'; });
      var hello = S.truck && S.truck.st === 'in', act = aim ? 0 : hello ? 3 : sen.act || 0;
      spr(sx, sy + (Math.floor(T * 1.5) % 4 === 0 && !aim ? 1 : 0), act === 2 || (act === 3 && Math.floor(T * 5) % 2) ? MAN.up : MAN.dn, manPal('#4e7a4a', '#5a6a4a'), hello ? false : fl);
      if (act === 1) px(fl ? sx : sx + 3, sy + 3, 3, 2, '#17181c');      /* 쌍안경 */
      if (fl) { px(sx - 6, sy + 6, 7, 1, '#2a2622'); px(sx - 1, sy + 7, 2, 2, '#6a5238'); } else { px(sx + 5, sy + 6, 7, 1, '#2a2622'); px(sx + 5, sy + 7, 2, 2, '#6a5238'); }
      if (sen.shot > 0) { var mx = fl ? sx - 8 : sx + 12; px(mx - 1, sy + 5, 3, 3, '#fff6c8'); var n = Math.max(1, Math.abs(sen.sx - mx) / 4); for (k = 1; k < n; k++) px(mx + (sen.sx - mx) * k / n, sy + 6 + (GY - 8 - sy - 6) * k / n, 2, 1, 'rgba(255,246,200,.75)'); }
      /* 트럭과 짐꾼 */
      var tk = S.truck;
      if (tk) {
        if (tk.kind === 2) drawHandcart(tk.x, tk.load, tk.st !== 'load', tk.st === 'out'); else drawTruck(tk.x, tk.load, tk.st !== 'load', tk.kind);
        if (tk.st === 'load') tk.men.forEach(function (mn, i) {
          if (mn.done) return; var go = mn.u < 0.5, f = go ? mn.u * 2 : (mn.u - 0.5) * 2, x0 = 78, x1 = tk.x + (tk.kind === 2 ? 8 : 20), mx2 = go ? x0 + (x1 - x0) * f : x1 + (x0 - x1) * f, step = Math.floor(T * 8 + i) % 2;
          shadow(K, mx2, GY, 6); spr(mx2, GY - 12, step ? MAN.w1 : MAN.w2, manPal(i ? '#c8822a' : '#3f78ac', i ? '#6a5a4a' : '#4a5a6a'), !go);
          if (mn.carry) { px(mx2 - 1, GY - 17, 8, 6, OL); px(mx2, GY - 16, 6, 4, ORE[t][0]); px(mx2, GY - 16, 5, 1, ORE[t][1]); }
        });
        if (tk.st === 'out' && tk.kind !== 2 && Math.floor(T * 8) % 2) px(tk.x - 3, GY - 6, 2, 2, 'rgba(230,230,236,.5)');
      }
      /* 땅 위로 몰려오는 좀비 */
      S.zom.forEach(function (z) {
        if (z.st !== 'top' && !z.up) return; var pal = zomPal(z.k, z.hurt > 0, z.big), y = GY - 12;
        if (z.st === 'dead') { g.globalAlpha = Math.max(0, 1 - z.t / 0.6); spr(z.x, y + 10, ['gggggggggg', 'tttttttppp'], pal); g.globalAlpha = 1; return; }
        shadow(K, z.x, GY, 6); spr(z.x, y + (Math.floor(T * 3 + z.ph) % 3 === 0 ? 1 : 0), ZOM[Math.floor(T * 4 + z.ph) % 2], pal, true);
        if (z.big) { px(z.x - 2, y - 5, 10, 3, OL); px(z.x - 1, y - 4, Math.round(8 * z.hp / z.hp0), 1, '#ff4a3a'); }
      });
      /* 비 · 눈 · 밤 불빛 */
      if (S.sky === 3) for (k = 0; k < 22; k++) px((hash(k, 61) % 190 + T * 30) % 190 - 3, (hash(k, 67) % 46 + T * 150) % 46, 1, 3, 'rgba(196,214,236,.6)');
      if (S.sky === 4) for (k = 0; k < 22; k++) px((hash(k, 81) % 190 + Math.sin(T + k) * 4) % 190, (hash(k, 83) % 46 + T * 12) % 46, 1, 1, '#ffffff');
      if (night) { g.fillStyle = 'rgba(8,10,34,.22)'; g.fillRect(0, 0, W, GY + 4); K.glow(55, 34, 14, 0.5, '255,217,90'); K.glow(152, 12, 14, 0.45, '255,217,90'); if (tk && tk.kind !== 2) K.glow(tk.x - 6, GY - 5, 14, 0.5, '255,246,200'); }
    }
    /* 수직갱과 막장 굴. 지층(t)이 바뀔 때만 다시 그린다. 가운데 단면 자리는 비워 둔다(그 아래에 단면을 먼저 그린다) */
    function drawCave(t) {
      var s = sheet(W, H), P = s.P, x, k, E = EARTH[t], back = mix(E[1], '#000000', 0.62); caveCv = s.cv; caveKey = t;
      P(0, TUN_Y, W, H - TUN_Y, E[0]);
      P(9, 27, 24, 93, OL); P(10, 27, 22, 93, '#120f0c'); P(10, 27, 2, 93, '#5a4634'); P(30, 27, 2, TUN_Y - 27, '#5a4634'); P(10, 27, 1, 93, '#7a6044');
      P(26, 30, 1, 88, '#4a3a2a'); P(29, 30, 1, TUN_Y - 32, '#4a3a2a');
      P(32, TUN_Y, FACE - 32, 120 - TUN_Y, back);
      for (k = 0; k < 90; k++) { x = 33 + hash(k, 5 + t) % 116; var yy = TUN_Y + 3 + hash(k, 9 + t) % 36; P(x, yy, 2 + hash(k, 2) % 4, 1, k % 3 ? mix(E[0], '#000000', 0.5) : mix(E[2], '#000000', 0.45)); }
      for (x = 32; x < FACE; x++) { var jag = 1 + hash(x >> 1, 7 + t) % 3; P(x, TUN_Y, 1, jag, E[1]); P(x, TUN_Y + jag, 1, 1, 'rgba(0,0,0,.55)'); }
      for (x = 46; x < FACE; x += 34) {      /* 버팀목과 가새 */
        P(x - 1, TUN_Y + 2, 5, 118 - TUN_Y, OL); P(x, TUN_Y + 2, 3, 118 - TUN_Y, '#6a5238'); P(x, TUN_Y + 2, 1, 118 - TUN_Y, '#8a6e4c');
        P(x - 6, TUN_Y + 1, 15, 4, OL); P(x - 5, TUN_Y + 2, 13, 2, '#6a5238'); P(x - 5, TUN_Y + 2, 13, 1, '#8a6e4c');
        for (k = 0; k < 5; k++) { P(x + 3 + k, TUN_Y + 9 - k, 1, 1, '#6a5238'); P(x - 1 - k, TUN_Y + 9 - k, 1, 1, '#6a5238'); }
      }
      P(32, FLOOR, FACE - 32, 1, '#8a8e98'); P(32, FLOOR + 1, FACE - 32, 2, '#3a342c'); for (x = 34; x < FACE - 2; x += 5) P(x, FLOOR + 1, 2, 2, '#5a4634');
      P(0, 120, W, 20, E[1]); for (k = 0; k < 40; k++) P(hash(k, 61 + t) % W, 122 + hash(k, 63) % 17, 3, 1, E[0]);
      for (k = 0; k < 9; k++) { x = hash(k, 91 + t) % 176; var ry = 123 + hash(k, 93) % 12; P(x + 1, ry, 5, 1, mix(E[2], '#000000', 0.2)); P(x, ry + 1, 7, 2, mix(E[1], '#000000', 0.3)); P(x + 1, ry + 1, 4, 1, mix(E[2], '#000000', 0.35)); if (k % 3 === 0) { P(x + 2, ry + 1, 2, 1, ORE[t][0]); } }      /* 바닥 아래 박힌 돌 */
      for (k = 0; k < 3; k++) P(58 + k * 30 + hash(k, 5) % 10, FLOOR - 1, 5, 1, 'rgba(120,170,210,.35)');      /* 고인 물 */
      if (t >= 5) for (k = 0; k < 6; k++) { x = 36 + hash(k, 33) % 110; P(x, TUN_Y + 2, 2, 4 + hash(k, 3) % 4, '#5ab4f0'); P(x, TUN_Y + 2, 1, 2, '#d0f2ff'); }      /* 수정 층: 천장에 수정 */
      else if (t >= 2) for (k = 0; k < 5; k++) { x = 40 + hash(k, 35) % 100; P(x, FLOOR - 2, 3, 1, '#8a5aa8'); P(x + 1, FLOOR - 1, 1, 1, '#e8e0cc'); }      /* 깊은 곳: 버섯 */
    }
    /* 지나온 땅의 단면. 1m가 6칸. 깊이마다 늘 같은 것이 묻혀 있도록 깊이를 씨앗으로 쓴다.
     * 화면 맨 아래 줄(굴 천장 바로 위)이 현재 깊이 - 1m, 위로 갈수록 얕은 곳이다. 위로 한 칸(6줄) 더 그려 두고 밀어 올리는 데 쓴다. */
    var FIND = {
      fossil: [['.###...', '#...#..', '#.##.#.', '#.#..#.', '.#..#..', '..##...'], '#d8cfb4'], bone: [['#....#', '######', '#....#'], '#d8cfb4'],
      skull: [['.###.', '#####', '#.#.#', '.###.', '.#.#.'], '#d8cfb4'], pipe: [['##############', 'oo##oooooo##oo'], '#8a5a3a'], helm: [['.###.', '#####'], '#c8a020'], stone: [['.###.', '#####', '.###.'], null]
    };
    function drawBand(depth) {
      var hgt = TUN_Y - BAND_Y + STEP, s = sheet(W, hgt), P = s.P, top = depth * STEP - (TUN_Y - BAND_Y) - STEP, r, mi, cx, h, x, k;
      bandCv = s.cv; bandKey = depth; bandInfo = { gal: [] };
      function cy(wp) { return wp - top; }
      for (r = 0; r < hgt; r++) { mi = Math.floor((top + r) / STEP); P(0, r, W, 1, EARTH[tierOf(mi)][0]); }
      var m0 = Math.floor(top / STEP) - 2, m1 = Math.floor((top + hgt) / STEP) + 1;
      for (mi = m0; mi <= m1; mi++) {
        var E = EARTH[tierOf(mi)], O = ORE[tierOf(mi)], y0 = cy(mi * STEP);
        for (cx = 0; cx < 23; cx++) { h = hash(cx * 31 + 7, mi * 17 + 3); if (h % 5 < 3) P(cx * 8 + (h >>> 3) % 7, y0 + (h >>> 6) % 6, 2 + (h >>> 9) % 4, 1, (h >>> 12) % 3 ? E[1] : E[2]); }
        if (mi >= 2 && (mi - 1) % 10 === 0) for (x = 0; x < W; x++) { P(x, y0 + hash(x >> 2, mi) % 2, 1, 1, 'rgba(0,0,0,.34)'); if (hash(x, mi + 5) % 4 === 0) P(x, y0 + 2, 1, 1, 'rgba(255,255,255,.07)'); }      /* 지층 경계 */
        if (mi < 3 && mi >= -8) for (k = 0; k < 3; k++) { x = 40 + hash(k + mi * 3, 81) % 136; P(x, y0, 1, 6, '#3a2c20'); if (hash(k, mi) % 2) P(x + 1, y0 + 2, 1, 2, '#3a2c20'); }      /* 얕은 곳: 나무뿌리 */
        h = hash(mi, 9001);
        if (mi >= 5 && mi % 10 === 5) {      /* 옛 굴: 수직갱에서 옆으로 난 버려진 굴 */
          var len = 44 + (h >>> 4) % 50, gy = y0 - 3;
          P(33, gy - 1, len + 1, 11, OL); P(33, gy, len, 9, '#100d0b'); for (x = 33; x < 33 + len; x += 3) P(x, gy, 2, 1 + hash(x, mi) % 2, E[1]);
          P(33, gy + 8, len, 1, '#5a5e68'); P(33 + len - 14, gy, 2, 9, '#5a4634'); P(33 + len - 17, gy, 8, 1, '#5a4634');
          bandInfo.gal.push({ x: 33 + len - 8, wp: mi * STEP + 2 });
        } else if (mi >= 8 && mi % 10 === 8) {      /* 지층마다 큰 볼거리 하나 */
          var tt = tierOf(mi), lx = 44 + (h >>> 5) % 96;
          if (tt <= 1) { P(lx, y0 - 2, 30, 1, '#d8cfb4'); for (k = 0; k < 6; k++) { P(lx + 2 + k * 5, y0 - 1, 1, 6 - Math.abs(k - 2), '#d8cfb4'); P(lx + 3 + k * 5, y0 + 4 - Math.abs(k - 2), 1, 1, '#d8cfb4'); } P(lx - 5, y0 - 4, 5, 4, '#d8cfb4'); P(lx - 4, y0 - 3, 1, 1, OL); }      /* 큰 뼈 */
          else if (tt === 2) { ['...#####...', '..#.....#..', '.#..###..#.', '#..#...#..#', '#.#..#..#.#', '#.#.#.#.#.#', '#.#..##.#.#', '#..#....#.#', '.#..####..#', '..#......#.', '...######..'].forEach(function (row, j) { for (var i = 0; i < row.length; i++) if (row.charAt(i) === '#') P(lx + i, y0 - 3 + j, 1, 1, '#d8cfb4'); }); }      /* 큰 암모나이트 */
          else if (tt === 5) { P(lx, y0 - 3, 18, 11, OL); P(lx + 1, y0 - 2, 16, 9, '#1a2030'); for (k = 0; k < 5; k++) { P(lx + 2 + k * 3, y0 + 2 - (k % 2) * 3, 2, 5 + (k % 2) * 2, '#5ab4f0'); P(lx + 2 + k * 3, y0 + 2 - (k % 2) * 3, 1, 3, '#d0f2ff'); } }      /* 수정 동굴 */
          else { for (k = 0; k < 34; k++) { P(lx - 8 + k, y0 - 3 + Math.floor(k / 3) + hash(k, mi) % 2, 2, 2, k % 4 ? O[0] : O[1]); } for (k = 0; k < 34; k += 7) P(lx - 8 + k, y0 - 3 + Math.floor(k / 3), 1, 1, '#ffffff'); }      /* 은 · 금 광맥 줄기 */
        } else if (mi >= 2 && h % 2 === 0) {
          var kinds = tierOf(mi) >= 3 ? ['ore', 'crystal', 'fossil', 'ore', 'skull', 'stone'] : mi < 12 ? ['stone', 'pipe', 'bone', 'helm', 'ore', 'stone'] : ['ore', 'fossil', 'bone', 'stone', 'skull', 'ore'];
          var kind = kinds[(h >>> 3) % kinds.length]; x = 40 + (h >>> 7) % 126;
          if (kind === 'ore') { for (k = 0; k < 3; k++) { var ox = x + [0, 4, 2][k], oy = y0 + [1, 2, 4][k]; P(ox, oy, 3, 2, O[0]); P(ox, oy, 2, 1, O[1]); } }
          else if (kind === 'crystal') { P(x, y0 + 2, 2, 4, '#5ab4f0'); P(x, y0 + 2, 1, 2, '#d0f2ff'); P(x + 3, y0, 2, 6, '#5ab4f0'); P(x + 3, y0, 1, 3, '#d0f2ff'); P(x + 6, y0 + 3, 2, 3, '#3a70a4'); }
          else { var f = FIND[kind], col = f[1] || E[2]; f[0].forEach(function (row, j) { for (var i = 0; i < row.length; i++) { var ch = row.charAt(i); if (ch === '#') P(x + i, y0 + j, 1, 1, col); else if (ch === 'o') P(x + i, y0 + j, 1, 1, '#5a3a26'); } }); }
        }
      }
    }
    function lamp(x, y) {
      var sw = Math.round(Math.sin(T * 1.3 + x)); px(x, TUN_Y + 2, 1, y - TUN_Y - 2, '#4a3a2a'); px(x - 2 + sw, y, 5, 5, OL); px(x - 1 + sw, y + 1, 3, 3, S.dark > 0 ? '#3a342c' : '#ffd95a');
      if (!(S.dark > 0)) px(x + sw, y + 1, 1, 2, '#fff6c8');
    }
    /* 광부: 곡괭이를 들어 올렸다 내리친다(세 박자) */
    function miner(x, y, phase, helm, vest, run) {
      var f = phase < 0.45 ? 0 : phase < 0.7 ? 1 : 2, pal = manPal(helm, vest, '#fff6c8'), k;
      shadow(K, x, y + 12, 6);
      if (run) { spr(x, y + (Math.floor(T * 10) % 2), MAN.dn, pal, true); spr(x + 7, y - 3, ['#', '#', '.', '#'], { '#': '#ffd95a' }); return; }
      spr(x, y, f === 2 ? MAN.dn : MAN.up, pal);
      if (f === 0) { px(x + 3, y - 4, 1, 7, '#8a6a44'); px(x, y - 5, 6, 2, OL); px(x + 1, y - 5, 4, 1, '#c8ccd4'); }
      else if (f === 1) { for (k = 0; k < 6; k++) px(x + 5 + k, y + 2 - k, 1, 1, '#8a6a44'); px(x + 9, y - 6, 3, 4, OL); px(x + 10, y - 5, 1, 3, '#c8ccd4'); }
      else { px(x + 5, y + 6, 7, 1, '#8a6a44'); px(x + 11, y + 3, 3, 7, OL); px(x + 12, y + 4, 1, 5, '#c8ccd4'); }
    }
    function drawZombie(z) {
      var y = MY + (z.st === 'drop' ? z.y : 0), pal = zomPal(z.k, z.hurt > 0, z.big);
      if (z.st === 'dead') { g.globalAlpha = Math.max(0, 1 - z.t / 0.6); spr(z.x, y + 6, ['gggggggggg', 'tttttttppp'], pal); g.globalAlpha = 1; return; }
      if (z.st === 'top' || z.st === 'hide' || z.up) return;
      if (z.st === 'drop') { if (y < 26) return; px(z.x + 3, 27, 1, Math.max(0, y - 27), '#4a3a2a'); }
      if (z.st === 'out' && z.t < 0.8) { g.save(); g.beginPath(); g.rect(0, 0, FACE, H); g.clip(); spr(z.x + Math.round((0.8 - z.t) * 14), y, ZOM[Math.floor(T * 6) % 2], pal, true); g.restore(); return; }
      shadow(K, z.x, y + 12, 6);
      spr(z.x + (z.st === 'bite' || z.st === 'bash' || z.st === 'tip' ? Math.round(Math.sin(T * 20)) : 0), y + (Math.floor(T * 3 + z.ph) % 3 === 0 ? 1 : 0), ZOM[Math.floor(T * 4 + z.ph) % 2], pal, z.dir < 0);
      if (inReach(z) && z.st !== 'bite' && Math.floor(T * 6) % 2) { px(z.x + 1, y - 9, 4, 1, '#ffd95a'); px(z.x + 2, y - 8, 2, 1, '#ffd95a'); }      /* 손이 닿는 좀비 표시 */
      if (z.big) { px(z.x - 2, y - 5, 10, 3, OL); px(z.x - 1, y - 4, Math.round(8 * z.hp / z.hp0), 1, '#ff4a3a'); px(z.x + 1, y - 1, 4, 1, '#3a2a20'); }
      else if (z.hp > 1) for (var k = 0; k < z.hp; k++) px(z.x + k * 2, y - 3, 1, 1, '#c8483a');
    }
    /* 기술 단추: 준비되면 제 색으로 깜빡이고, 기다리는 동안은 아래에서부터 차오르며 남은 초가 숫자로 보인다 */
    function skillBtn(x, y, col, dark, ready, frac, secs, icon, pal) {
      var blink = ready && Math.floor(T * 3) % 2, f = Math.max(0, Math.min(1, frac)), hgt = Math.round(15 * f);
      px(x - 1, y - 1, 34, 17, blink ? '#fff6c8' : OL); px(x, y, 32, 15, ready ? col : '#2b2e36');
      if (!ready) px(x, y + 15 - hgt, 32, hgt, dark); else { px(x, y, 32, 1, 'rgba(255,255,255,.35)'); px(x, y + 13, 32, 2, dark); }
      spr(x + 3, y + 3, icon, ready ? pal : { r: '#8a8e98', R: '#8a8e98', w: '#5e616a', f: '#5e616a', y: '#5e616a', W: '#8a8e98' });
      if (!ready && secs > 0) String(Math.ceil(secs)).split('').forEach(function (ch, q) { spr(x + 17 + q * 4, y + 5, DG[ch], { '#': '#e8e0cc' }); });
      else if (ready) { px(x + 20, y + 4, 2, 5, '#fff6c8'); px(x + 20, y + 10, 2, 2, '#fff6c8'); px(x + 25, y + 4, 2, 5, '#fff6c8'); px(x + 25, y + 10, 2, 2, '#fff6c8'); }
    }
    function minerX(m, fleeing) { return fleeing ? 100 - m * 12 - (6 - S.flee) * 6 : 131 - m * 13; }
    function draw(dt) {
      var t = tier(), k, x, m;
      if (skyKey !== S.sky) drawSky(S.sky); if (caveKey !== t) drawCave(t); if (bandKey !== S.depth) drawBand(S.depth);
      var sh = S.shake > 0 ? Math.round((Math.random() - 0.5) * 5 * Math.min(1, S.shake / 0.2)) : 0;
      g.save(); g.translate(sh, sh ? Math.round((Math.random() - 0.5) * 3) : 0);
      drawTop();
      g.save(); g.translate(0, OFF);      /* 여기부터 땅속: 예전 좌표 그대로 */
      /* 단면: 방금 1m 내려갔으면 6줄 아래에서 시작해 제자리로 밀려 올라간다 */
      var off = S.drop > 0 ? Math.round(STEP * S.drop / 0.25) : 0;
      g.save(); g.beginPath(); g.rect(0, BAND_Y, W, TUN_Y - BAND_Y); g.clip(); g.drawImage(bandCv, 0, BAND_Y - STEP + off);
      /* 무리 습격이 다가오면 옛 굴 어둠 속에서 붉은 눈이 깜빡인다 */
      if (S.raidIn < 6) bandInfo.gal.forEach(function (q, i) { var ey = BAND_Y - STEP + off + (q.wp - (S.depth * STEP - (TUN_Y - BAND_Y) - STEP)); if (Math.floor(T * 2 + i) % 3) { px(q.x, ey, 1, 1, '#ff3b2b'); px(q.x + 2, ey, 1, 1, '#ff3b2b'); px(q.x - 9, ey + 1, 1, 1, '#ff3b2b'); px(q.x - 7, ey + 1, 1, 1, '#ff3b2b'); } });
      g.restore();
      g.drawImage(caveCv, 0, 0);
      for (k = 32 + off; k < 118; k += STEP) px(26, k, 4, 1, '#4a3a2a');      /* 사다리 가로대도 같이 밀려 올라간다 */
      /* 실험 1: 광석이 쌓이는 광차. 덩이 수만큼 칸이 차고, 누르라는 화살표가 뜬다 */
      if (OPT.cart) {
        var L = S.load, lo = ORE[L.n ? L.t : t], tipping = S.zom.some(function (z) { return z.st === 'tip'; }), lx = CARTX + (tipping ? Math.round(Math.sin(T * 30) * 1.5) : 0), ly = 103, q, cp = cap();
      
        var hurry = L.n > 0 && (tipping || (S.raidIn < 3.5 && !(S.doorOpen > 0)) || S.zom.some(function (z) { return z.st === 'hide' || (isLive(z) && z.x < CARTX); }));
        /* 큰 광차는 단계가 오를수록 커진다: 6덩이 11×7 → 12덩이 17×9. 3단계부터 쇠띠, 6단계에 금빛 테 */
        var cw = 11 + (cp - 6), chh = 7 + (cp >= 9 ? 1 : 0) + (cp >= 12 ? 1 : 0), cx0 = lx + 6 - (cw >> 1); ly = 114 - chh; var ph2 = Math.ceil(L.n / 3), rim = cp >= 12 ? '#f0b400' : '#8a7c6e';
        for (q = 0; q < ph2; q++) { var hw = cw - 2 - 2 * q; if (hw < 3) hw = 3; px(lx + 6 - (hw >> 1), ly - 1 - q, hw, 1, q % 2 ? lo[0] : lo[1]); }
        if (L.n >= cp && Math.floor(T * 5) % 2) px(lx + 6, ly - ph2 - 2, 1, 2, '#ffffff');
        px(cx0, ly, cw, chh, OL); px(cx0 + 1, ly + 1, cw - 2, chh - 2, '#6a5f54'); px(cx0 + 1, ly + 1, cw - 2, 1, rim); px(cx0 + 1, ly + chh - 2, cw - 2, 1, '#4a423a');
        if (cp >= 9) { px(cx0 + 3, ly + 1, 1, chh - 2, '#8a8e98'); px(cx0 + cw - 4, ly + 1, 1, chh - 2, '#8a8e98'); }
        px(cx0 + 1, ly + chh, 3, 2, OL); px(cx0 + cw - 4, ly + chh, 3, 2, OL); if (cw >= 15) px(lx + 5, ly + chh, 3, 2, OL);
        S.toss.forEach(function (tq) { var f = tq.t / 0.3, o2 = ORE[tq.tier]; px(SHUT_STOP + 3 + (CARTX + 6 - SHUT_STOP - 3) * f, 102 - Math.sin(f * Math.PI) * 7, 2, 2, o2[1]); });
        S.shut.forEach(function (sq) {      /* 바구니꾼: 갈 때는 바구니에 광석을 이고, 올 때는 빈 바구니를 든다 */
          var sx = Math.round(sq.x), o3 = ORE[sq.tier], st4 = Math.floor(T * 9) % 2, go = sq.st === 'go';
          shadow(K, sx, MY + 12, 6); spr(sx, MY - (st4 ? 1 : 0), st4 ? MAN.w1 : MAN.w2, manPal('#4e9a6a', '#6a5a4a', '#fff6c8'), go);
          if (go) { px(sx - 1, MY - 6, 8, 5, OL); px(sx, MY - 5, 6, 3, '#a8845a'); px(sx, MY - 5, 6, 1, '#c8a070'); px(sx + 1, MY - 8, 4, 2, o3[0]); px(sx + 2, MY - 9, 2, 1, o3[1]); px(sx + 1, MY - 8, 3, 1, o3[1]); }
          else { px(sx + 5, MY + 5, 5, 4, OL); px(sx + 6, MY + 6, 3, 2, '#a8845a'); }
        });
        if (L.n) {
          var full = L.n >= cp, bw2 = cp * 2 - 1, bx2 = CARTX + 6 - (bw2 >> 1), by2 = ly - ph2 - 9, ar = Math.floor(T * (hurry ? 9 : 4)) % 2, ac = hurry ? (ar ? '#ff4a3a' : '#fff6c8') : full || ar ? '#ffd95a' : '#f0b400';
          px(bx2 - 1, by2 - 1, bw2 + 2, 4, OL); for (q = 0; q < cp; q++) px(bx2 + q * 2, by2, 1, 2, q < L.n ? (hurry ? '#ff9a5a' : full ? '#ffd95a' : '#7ed492') : '#2b2e36');
          spr(CARTX + 4, by2 + 4 + ar, ['#####', '.###.', '..#..'], { '#': ac });
        }
      }
      /* 광차와 승강기 */
      S.carts.forEach(function (c) {
        var o = ORE[c.t];
        if (c.st === 0) {
          if (c.n) { var cw3 = 11 + (c.cap || 6) - 6, ch3 = 7 + ((c.cap || 6) >= 9 ? 1 : 0) + ((c.cap || 6) >= 12 ? 1 : 0), y3 = 114 - ch3, x3 = c.x + 6 - (cw3 >> 1), ph3 = Math.ceil(c.n / 3); for (var q2 = 0; q2 < ph3; q2++) { var hw2 = Math.max(3, cw3 - 2 - 2 * q2); px(c.x + 6 - (hw2 >> 1), y3 - 1 - q2, hw2, 1, q2 % 2 ? o[0] : o[1]); } px(x3, y3, cw3, ch3, OL); px(x3 + 1, y3 + 1, cw3 - 2, ch3 - 2, '#6a5f54'); px(x3 + 1, y3 + 1, cw3 - 2, 1, (c.cap || 6) >= 12 ? '#f0b400' : '#8a7c6e'); px(x3 + 1, y3 + ch3, 3, 2, OL); px(x3 + cw3 - 4, y3 + ch3, 3, 2, OL); return; }
          px(c.x + 1, 107, 11, 7, OL); px(c.x + 2, 108, 9, 5, '#6a5f54'); px(c.x + 2, 108, 9, 1, '#8a7c6e'); px(c.x + 2, 112, 9, 1, '#4a423a');      /* 하나씩 가는 광차: 큰 광차와 같은 크기(11×7) */
          px(c.x + 3, 106, 7, 2, o[0]); px(c.x + 4, 105, 4, 1, o[1]); px(c.x + 3, 106, 5, 1, o[1]); if (c.big || c.t >= 3) px(c.x + 8, 105, 1, 1, '#ffffff');
          px(c.x + 2, 114, 3, 3, OL); px(c.x + 3, 115, 1, 1, '#8a8e98'); px(c.x + 8, 114, 3, 3, OL); px(c.x + 9, 115, 1, 1, '#8a8e98');
        } else {
          var cy2 = 106 - c.y; px(13, cy2 - 6, 16, 18, OL); px(14, cy2 - 5, 14, 16, '#2a241c'); px(14, cy2 - 5, 14, 1, '#8a6a44'); px(14, cy2 - 5, 1, 16, '#8a6a44'); px(27, cy2 - 5, 1, 16, '#6a5238');
          px(16, cy2 + 3, 10, 7, '#6a5f54'); px(17, cy2 + 1, 8, 3, o[1]); px(20, 27, 1, Math.max(0, cy2 - 33), '#8a8e98');
        }
      });
      /* 바위: 덩어리마다 위는 밝고 아래는 어둡다. 광석이 박혀 있고 깎일수록 금이 간다. 암반은 쇠띠를 두른다 */
      var o = ORE[t], E = EARTH[t], frac = Math.max(0, S.hp / S.max), sl = S.slide > 0 ? Math.round(S.slide / 0.25 * 32) : 0, fx = FACE + sl, bs = boss();
      px(fx - 1, TUN_Y, 34, 120 - TUN_Y, OL);
      for (var by = 0; by < 8; by++) for (var bx = 0; bx < 5; bx++) {
        var hh2 = hash(bx + S.depth * 7, by), isOre = hh2 % 6 === 0, base = bs ? ['#2e3038', '#3a3d48'][hh2 % 2] : E[hh2 % 2 ? 0 : 2], X = fx + bx * 7 - (by % 2) * 3, Y = TUN_Y + 1 + by * 6;
        if (Y > 118) continue; var bh = Math.min(5, 119 - Y);
        px(X, Y, 6, bh, base); px(X, Y, 6, 1, 'rgba(255,255,255,.12)'); if (bh === 5) px(X, Y + 4, 6, 1, 'rgba(0,0,0,.3)');
        if (isOre && bh === 5) { px(X + 1, Y + 1, 4, 3, o[0]); px(X + 1, Y + 1, 3, 1, o[1]); px(X + 3, Y + 2, 1, 1, o[2]); if ((Math.floor(T * 3) + bx + by) % 7 === 0) px(X + 2, Y, 1, 1, '#ffffff'); }
      }
      if (bs) {
        [TUN_Y + 9, TUN_Y + 31].forEach(function (yy) { px(fx, yy, 32, 3, OL); px(fx, yy + 1, 32, 1, '#8a8e98'); for (k = 0; k < 4; k++) px(fx + 3 + k * 8, yy + 1, 1, 1, '#e0e4ea'); });
        px(fx + 11, TUN_Y + 16, 10, 10, OL); px(fx + 12, TUN_Y + 17, 8, 8, o[0]); px(fx + 13, TUN_Y + 18, 6, 6, o[1]); px(fx + 15, TUN_Y + 20, 2, 2, '#ffffff');
      }
      function crack(pts) { for (var q = 1; q < pts.length; q++) { var a = pts[q - 1], b = pts[q], n2 = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])); for (var w = 0; w <= n2; w++) px(fx + a[0] + (b[0] - a[0]) * w / n2, TUN_Y + a[1] + (b[1] - a[1]) * w / n2, 1, 1, '#0c0a08'); } }
      if (frac < 0.8) crack([[0, 14], [5, 16], [8, 21], [13, 22]]); if (frac < 0.6) crack([[13, 22], [16, 28], [22, 29], [26, 36]]);
      if (frac < 0.4) crack([[8, 21], [6, 28], [10, 35], [8, 42]]); if (frac < 0.2) { crack([[20, 3], [18, 11], [22, 17], [16, 28]]); crack([[26, 36], [30, 41]]); }
      if (S.vein > 0) for (k = 0; k < 7; k++) if ((Math.floor(T * 6) + k) % 3 === 0) { var vx = fx + 3 + hash(k, 3) % 26, vy = TUN_Y + 4 + hash(k, 5) % 36; px(vx, vy - 1, 1, 3, '#fff6c8'); px(vx - 1, vy, 3, 1, '#fff6c8'); }
      /* 판자로 막아 둔 옛 굴: 습격이 가까우면 덜컹거리고 틈으로 붉은 눈이 보인다. 습격 때는 판자가 부서져 열린다 */
      var warn = S.raidIn < 3.5 && !(S.doorOpen > 0), dj = warn ? Math.round(Math.sin(T * 34) * (S.raidIn < 1.5 ? 1.4 : 0.7)) : 0, hiding = S.zom.some(function (z) { return z.st === 'hide'; });
      px(DOORX - 3, 96, 15, 22, OL); px(DOORX - 2, 97, 13, 20, '#070605'); px(DOORX - 3, 95, 15, 3, OL); px(DOORX - 2, 96, 13, 1, '#6a5238');
      if ((warn || hiding) && Math.floor(T * 3) % 3) { px(DOORX + 1, 104, 1, 1, '#ff3b2b'); px(DOORX + 3, 104, 1, 1, '#ff3b2b'); if (hiding || S.raidIn < 2) { px(DOORX + 6, 108, 1, 1, '#ff3b2b'); px(DOORX + 8, 108, 1, 1, '#ff3b2b'); } }
      var planks = S.doorOpen > 0 ? Math.floor((1 - S.doorOpen) * 3 + 0.001) : 3;
      if (planks < 3) { px(DOORX - 3, 100, 4, 2, '#8a6e4c'); px(DOORX + 8, 106, 4, 2, '#6a5238'); px(DOORX - 4, 116, 6, 1, '#6a5238'); px(DOORX + 5, 116, 5, 1, '#8a6e4c'); }      /* 부서진 판자 조각 */
      [112, 106, 100].forEach(function (yy, q) { if (q >= planks) return; var jx = q % 2 ? dj : -dj; px(DOORX - 4 + jx, yy - 1, 17, 4, OL); px(DOORX - 3 + jx, yy, 15, 2, q % 2 ? '#8a6e4c' : '#a8845a'); px(DOORX - 3 + jx, yy, 15, 1, 'rgba(255,255,255,.16)'); px(DOORX - 2 + jx, yy + 1, 1, 1, '#c8ccd4'); px(DOORX + 10 + jx, yy + 1, 1, 1, '#c8ccd4'); });
      if (warn && Math.floor(T * 8) % 2) { px(DOORX - 5, 99 + (Math.floor(T * 4) % 3) * 6, 2, 1, '#b0a290'); px(DOORX + 13, 102 + (Math.floor(T * 5) % 3) * 5, 2, 1, '#b0a290'); }
      /* 등불 · 카나리아 */
      lamp(63, 86); lamp(97, 86);
      px(124, TUN_Y + 2, 1, 6, '#4a3a2a'); px(121, TUN_Y + 8, 7, 7, OL); px(122, TUN_Y + 9, 5, 5, '#2a241c'); px(123, TUN_Y + 11 - (Math.floor(T * 4) % 5 === 0 ? 1 : 0), 3, 2, '#ffd95a'); px(126, TUN_Y + 11, 1, 1, '#e8762a');
      /* 승강기꾼: 광차가 올라가는 동안 줄을 감는다(팔을 바삐 움직인다). 놀라면 느낌표를 달고 뛴다 */
      var lm = S.lm, lmx = Math.round(lm.x), liftNow = S.carts.some(function (c) { return c.st === 1 || (c.st === 0 && c.x < 48); }), lst = Math.floor(T * (lm.scared ? 12 : 7)) % 2, lmMove = Math.abs(lm.x - (lm.scared ? 100 : 33)) > 1;
      shadow(K, lmx, MY + 12, 6);
      if (lmMove) { spr(lmx, MY - lst, lst ? MAN.w1 : MAN.w2, manPal('#b0b4be', '#5a4a6a', '#fff6c8'), !lm.scared); if (lm.scared) { px(lmx + 2, MY - 8, 2, 4, '#ff3b2b'); px(lmx + 2, MY - 3, 2, 1, '#ff3b2b'); } }
      else if (lm.scared) spr(lmx + Math.round(Math.sin(T * 30)), MY, MAN.dn, manPal('#b0b4be', '#5a4a6a', '#fff6c8'), true);
      else { spr(lmx, MY, liftNow && lst ? MAN.up : MAN.dn, manPal('#b0b4be', '#5a4a6a', '#fff6c8'), true); if (liftNow) { px(lmx - 2, MY - 2 + lst * 5, 2, 2, '#c8ccd4'); px(lmx - 1, MY - 12, 1, 12 + lst * 5, '#8a8e98'); } }
      /* 떨어진 돌 · 금고 · 보석 */
      S.rocks.forEach(function (r) { px(r.x, r.y, 7, 6, OL); px(r.x + 1, r.y + 1, 5, 4, E[2]); px(r.x + 1, r.y + 1, 4, 1, 'rgba(255,255,255,.2)'); });
      if (S.chest) {
        var cx2 = S.chest.x, op = S.chest.open > 0; px(cx2, 107, 12, 10, OL); px(cx2 + 1, 108, 10, 8, '#7a5638'); px(cx2 + 1, 111, 10, 1, '#f0b400'); px(cx2 + 5, 110, 2, 3, '#ffd95a');
        if (op) { px(cx2, 103, 12, 4, OL); px(cx2 + 1, 104, 10, 2, '#96704a'); px(cx2 + 2, 107, 8, 2, '#ffd95a'); } else { px(cx2 + 1, 108, 10, 2, '#96704a'); if (Math.floor(T * 3) % 2) { px(cx2 + 12, 105, 1, 3, '#fff6c8'); px(cx2 + 11, 106, 3, 1, '#fff6c8'); } }
      }
      if (S.gem) { var gy2 = S.gem.y + Math.round(Math.sin(T * 5)); spr(S.gem.x - 3, gy2 - 4, ['..##..', '.#ww#.', '#wccw#', '.#cc#.', '..##..'], { '#': '#3a70a4', w: '#ffffff', c: '#5ab4f0' }); }
      /* 경비원 · 광부(넷까지 보인다) · 나 · 좀비 */
      if (S.wall > 0) barricade(K, WALLX, FLOOR, S.wallHp / wallMax(), S.wallHit > 0);
      if (S.guard > 0) {      /* 경비원: 서성이기 · 쏘기 · 놀라기 · 판자 못질 */
        var gd = S.gd, gx = Math.round(gd.x), walking = gd.st === 'go' || gd.st === 'back' || (gd.st === 'idle' && gd.act === 2), gp = manPal('#3f7fb8', '#3f5a7a'), st3 = Math.floor(T * 8) % 2;
        shadow(K, gx, MY + 12, 6);
        if (gd.st === 'fix') {      /* 망치질: 팔을 들었다 내리치고, 맞을 때 불꽃이 튄다 */
          var hm = Math.floor(T * 5) % 2; spr(gx, MY, hm ? MAN.up : MAN.dn, gp, true);
          if (hm) { px(gx - 2, MY - 3, 1, 5, '#8a6a44'); px(gx - 4, MY - 5, 4, 3, '#8a8e98'); } else { px(gx - 5, MY + 5, 5, 1, '#8a6a44'); px(gx - 7, MY + 3, 3, 4, '#8a8e98'); px(gx - 9, MY + 4, 1, 1, '#fff6c8'); px(gx - 8, MY + 2, 1, 1, '#ffd95a'); }
        } else {
          var gl = S.shot > 0 ? S.shotX < gx : gd.st === 'go' ? true : gd.st === 'back' ? false : gd.face < 0;
          spr(gx, MY - (walking && st3 ? 1 : 0), walking ? (st3 ? MAN.w1 : MAN.w2) : gd.st === 'idle' && gd.act === 3 && !(S.shot > 0) ? MAN.up : MAN.dn, gp, gl);
          if (gd.st === 'idle' && gd.act === 3 && !(S.shot > 0)) px(gl ? gx - 1 : gx + 6, MY - 4, 1, 8, '#2a2622');      /* 총을 세워 살핀다 */
          else if (gl) { px(gx - 7, 110, 7, 1, OL); px(gx - 2, 111, 2, 2, '#6a5238'); if (S.shot > 0) { px(gx - 10, 109, 3, 3, '#fff6c8'); for (x = S.shotX + 6; x < gx - 10; x += 4) px(x, 110, 2, 1, 'rgba(255,246,200,.7)'); } }
          else { px(gx + 6, 110, 7, 1, OL); px(gx + 6, 111, 2, 2, '#6a5238'); if (S.shot > 0) { px(gx + 13, 109, 3, 3, '#fff6c8'); for (x = gx + 16; x < S.shotX; x += 4) px(x, 110, 2, 1, 'rgba(255,246,200,.7)'); } }
        }
        if (gd.alert > 0 && Math.floor(T * 8) % 4) { px(gx + 1, MY - 11, 4, 7, OL); px(gx + 2, MY - 10, 2, 4, '#ff3b2b'); px(gx + 2, MY - 5, 2, 1, '#ff3b2b'); px(gx, MY - 3, 6, 2, OL); px(gx + 2, MY - 3, 2, 1, '#ff3b2b'); }      /* 붉은 느낌표 */
      }
      var fleeing = S.flee > 0, pace = (S.fever > 0 ? 2.6 : 1.3) * (S.cheer > 0 ? 1.8 : 1);
      for (m = 0; m < Math.min(4, S.miners); m++) { var mx = minerX(m, fleeing); if (mx > 34) miner(mx, MY - (m % 2), (T * pace + m * 0.31) % 1, '#f0b400', ['#5a6a7a', '#6a5a4a', '#4a6a5a', '#6a4a5a'][m], fleeing); }
      if (S.cheer > 0 && !fleeing) for (m = 0; m < Math.min(4, S.miners); m++) if (Math.floor(T * 5 + m) % 3 === 0) { px(minerX(m, false) + 2, MY - 6, 2, 3, '#ffd95a'); px(minerX(m, false) + 2, MY - 2, 2, 1, '#ffd95a'); }      /* 독려: 기합 */
      var hc = OPT.hold && S.hold ? Math.max(0, Math.min(1, (T - S.hold.t0 - 0.3) / 1.2)) : 0, charging = OPT.hold && S.hold && T - S.hold.t0 >= 0.3;
      var turn = S.fling ? true : false;
      if (turn) { spr(142, MY, MAN.up, manPal('#c8483a', '#8a6a44', '#fff6c8'), true); var ft = 1 - S.fling.t / 0.12, fxx = 142 + (S.fling.x - 142) * ft; px(fxx, MY + 2 - Math.round(Math.sin(ft * Math.PI) * 8), 2, 2, '#b0a290'); }
      else {
        miner(142 + (charging ? Math.round(Math.sin(T * 40) * hc) : 0), MY, charging ? 0.1 : S.swing > 0 ? 0.75 + (1 - S.swing / 0.14) * 0.2 : 0.2, '#c8483a', '#8a6a44', false);
        if (charging) { px(139, MY - 11, 12, 4, OL); px(140, MY - 10, Math.round(10 * hc), 2, hc >= 1 ? (Math.floor(T * 10) % 2 ? '#ffffff' : '#ffd95a') : '#e8762a'); for (k = 0; k < 4; k++) if ((Math.floor(T * 12) + k) % 2) px(140 + k * 3 + Math.round(Math.sin(T * 9 + k) * 2), MY - 14 - k % 2 * 2, 1, 2, '#ffd95a'); }
        if (S.swing > 0.07) { px(153, 103, 3, 3, '#fff6c8'); px(152, 104, 5, 1, '#fff6c8'); px(154, 102, 1, 5, '#fff6c8'); }
        if (S.fever > 0) for (k = 0; k < 3; k++) px(150 + k * 2, 100 + (Math.floor(T * 20 + k * 3) % 8), 1, 2, k % 2 ? '#ffd95a' : '#e8762a');      /* 신들린 곡괭이: 불똥 */
      }
      S.zom.slice().sort(function (a, b) { return a.x - b.x; }).forEach(drawZombie);
      S.bats.forEach(function (b) { spr(b.x, b.y, Math.floor(T * 14 + b.ph) % 2 ? ['#...#', '.###.'] : ['.....', '#####'], { '#': '#0c0d10' }); });
      /* 물방울 · 낙석 먼지 · 파편 */
      for (k = 0; k < 3; k++) { var dp = (T * 0.7 + k * 0.37) % 1, dx = 52 + k * 37; if (dp < 0.5) px(dx, TUN_Y + 3 + dp * 74, 1, 2, 'rgba(150,200,240,.7)'); else if (dp < 0.6) px(dx - 1, FLOOR - 1, 3, 1, 'rgba(150,200,240,.6)'); }
      if (S.fall > 0) for (k = 0; k < 24; k++) px(34 + hash(k, 3) % 116, TUN_Y + 2 + ((hash(k, 5) % 38 + (1.2 - S.fall) * 60) % 38), 1, 2, 'rgba(160,140,110,' + (0.7 * S.fall / 1.2).toFixed(2) + ')');
      for (k = 0; k < 8; k++) { var mt = (T * 0.12 + k * 0.13) % 1; px((k % 2 ? 97 : 63) - 9 + hash(k, 21) % 18 + Math.sin(T * 0.7 + k) * 2, 90 + mt * 22, 1, 1, 'rgba(255,236,170,' + (0.5 * Math.sin(mt * Math.PI)).toFixed(2) + ')'); }      /* 등불 아래 떠다니는 먼지 */
      S.parts = S.parts.filter(function (p) { p.life -= dt; p.vy += 240 * dt; p.x += p.vx * dt; p.y += p.vy * dt; if (p.y > 116) { p.y = 116; p.vy = 0; p.vx *= 0.6; } if (p.life > 0) px(p.x, p.y, 2, 2, p.c); return p.life > 0; });
      /* 어둠과 빛: 굴은 짙게, 단면은 옅게 덮고 등불 · 안전모 불빛 · 승강기 · 보석 자리만 밝힌다 */
      var dk = S.dark > 0 ? 0.9 : 0.58 + SKY[S.sky].dark;
      lg.globalCompositeOperation = 'source-over'; lg.clearRect(0, 0, W, H);
      lg.fillStyle = 'rgba(6,5,10,' + (S.dark > 0 ? 0.55 : 0.16 + SKY[S.sky].dark * 0.6) + ')'; lg.fillRect(0, BAND_Y, W, TUN_Y - BAND_Y);
      lg.fillStyle = 'rgba(6,5,10,' + dk + ')'; lg.fillRect(0, TUN_Y, W, H - TUN_Y); lg.fillRect(9, BAND_Y, 24, TUN_Y - BAND_Y);
      lg.globalCompositeOperation = 'destination-out';
      function hole(cx, cy, r, a) { var gr = lg.createRadialGradient(cx, cy, 0, cx, cy, r); gr.addColorStop(0, 'rgba(0,0,0,' + a + ')'); gr.addColorStop(1, 'rgba(0,0,0,0)'); lg.fillStyle = gr; lg.fillRect(cx - r, cy - r, r * 2, r * 2); }
      if (!(S.dark > 0)) { hole(63, 96, 38, 0.95 + 0.04 * Math.sin(T * 9)); hole(97, 96, 38, 0.95 + 0.04 * Math.sin(T * 7 + 2)); hole(162, 98, 34, 0.75); hole(21, 60, 26, 0.5); }
      if (S.sky !== 1) hole(21, 32, 22, 0.55);
      hole(148, 104, 22, 0.9); for (m = 0; m < Math.min(4, S.miners); m++) hole(minerX(m, fleeing) + 6, 106, 13, 0.8);
      if (S.gem) hole(S.gem.x, S.gem.y - 2, 12, 0.8); if (S.chest) hole(S.chest.x + 6, 110, 12, 0.6); if (S.vein > 0) hole(166, 98, 30, 0.9); if (S.fever > 0) hole(150, 100, 40, 0.9);
      if (S.boom > 0) hole(150, 100, 90, 1); if (OPT.cart) hole(CARTX + 7, 106, 14, 0.55); if (S.raidIn < 3.5 || S.doorOpen > 0) hole(DOORX + 4, 106, 15, 0.7); if (S.guard > 0) hole(S.gd.x + 4, 108, 14, 0.75); if (S.wall > 0) hole(WALLX + 3, 104, 16, 0.6);
      S.carts.forEach(function (c) { if (c.st === 1) hole(21, 106 - c.y, 14, 0.7); else hole(c.x + 7, 108, 10, 0.5); });
      g.drawImage(light, 0, 0);
      /* 어둠 위에 그리는 것: 좀비의 붉은 눈 · 등불의 번짐 · 열기 · 폭발 */
      S.zom.forEach(function (z) { if (z.st === 'dead' || z.st === 'drop' || z.st === 'top' || z.st === 'hide') return; var ex = z.x + (z.dir < 0 ? 1 : 2); px(ex, 107, 1, 1, '#ff3b2b'); px(ex + 2, 107, 1, 1, '#ff3b2b'); });
      if (!(S.dark > 0)) { K.glow(63, 89, 14, 0.35, '255,217,90'); K.glow(97, 89, 14, 0.35, '255,217,90'); }
      if (S.fever > 0) { K.glow(150, 102, 60, 0.24 + 0.06 * Math.sin(T * 16), '255,140,40'); for (k = 0; k < 10; k++) { var fy = (hash(k, 7) % 40 + T * 46) % 40; px(36 + hash(k, 11) % 114, FLOOR - fy, 1, 2, 'rgba(255,190,90,' + (0.8 * (1 - fy / 40)).toFixed(2) + ')'); } }      /* 신들린 곡괭이: 굴 전체에 불티가 오른다 */
      /* 위험 테두리: 좀비가 광부에게 가까울수록, 암반 시간이 얼마 안 남을수록 붉게 뛴다 */
      var near = S.raidIn < 3 ? 0.25 : 0;
      S.zom.forEach(function (z) { if (z.st === 'drop' || z.st === 'hide') near = Math.max(near, 0.3); else if (z.st === 'tip') near = Math.max(near, 0.6 + 0.4 * Math.min(1, z.t / 1.6)); else if (z.st === 'bash') near = Math.max(near, 0.3 + 0.3 * (1 - S.wallHp / wallMax())); else if (z.st === 'walk' || z.st === 'out') near = Math.max(near, 0.35 + 0.65 * (1 - Math.min(1, Math.abs(z.x - 120) / 84))); else if (z.st === 'bite') near = 1; });
      if (bs && S.bossT < 10) near = Math.max(near, 0.4 + 0.6 * (1 - S.bossT / 10));
      danger(K, near);
      if (S.heal > 0) { g.fillStyle = 'rgba(190,150,255,' + (0.5 * S.heal / 0.6).toFixed(2) + ')'; g.fillRect(FACE, TUN_Y, 32, 120 - TUN_Y); }
      if (S.boom > 0) { g.fillStyle = 'rgba(255,240,200,' + (0.55 * S.boom / 0.5).toFixed(2) + ')'; g.fillRect(0, 0, W, H); }
      /* 바위 체력 · 깊이 팻말 · 열기 막대 */
      px(FACE - 1, TUN_Y - 7, 32, 5, OL); px(FACE, TUN_Y - 6, 30, 3, '#2b2e36'); px(FACE, TUN_Y - 6, Math.round(30 * frac), 3, S.vein > 0 ? '#ffd95a' : bs ? '#8a5aa8' : '#c8483a'); px(FACE, TUN_Y - 6, Math.round(30 * frac), 1, 'rgba(255,255,255,.3)');
      if (bs) {      /* 암반 제한 시간 */
        var bf = Math.max(0, S.bossT / C.mineBossTime(state)), hot = S.bossT < 10;
        px(FACE - 1, TUN_Y - 12, 32, 5, OL); px(FACE, TUN_Y - 11, 30, 3, '#2b2e36'); px(FACE, TUN_Y - 11, Math.round(30 * bf), 3, hot ? (Math.floor(T * 6) % 2 ? '#ff4a3a' : '#fff6c8') : '#e8762a');
        spr(FACE - 8, TUN_Y - 13, ['.###.', '#.#.#', '#.##.', '#...#', '.###.'], { '#': hot && Math.floor(T * 6) % 2 ? '#ff4a3a' : '#f1e6c8' });
      }
      var ds = String(S.depth), dw = ds.length * 4 + 7, dx0 = 180 - dw;
      px(dx0 - 3, 30, dw + 5, 11, OL); px(dx0 - 2, 31, dw + 3, 9, '#6a5238'); px(dx0 - 2, 31, dw + 3, 1, '#8a6e4c');
      ds.split('').forEach(function (ch, q) { spr(dx0 + q * 4, 33, DG[ch], { '#': '#ffd95a' }); }); spr(dx0 + ds.length * 4 + 1, 34, ['#.#.#', '#####', '#.#.#', '#.#.#'], { '#': '#e8e0cc' });
      heatBar(K, 64, 128, 64, S.heat, S.fever > 0 || (OPT.fever && S.heat >= 1));
      if (OPT.fever && S.heat >= 1 && !(S.fever > 0) && Math.floor(T * 3) % 2) { px(62, 125, 68, 1, '#fff6c8'); px(62, 133, 68, 1, '#fff6c8'); px(62, 125, 1, 9, '#fff6c8'); px(129, 125, 1, 9, '#fff6c8'); }
      skillBtn(4, 122, '#c8483a', '#7a2a24', S.blastT <= 0, 1 - S.blastT / 20, S.blastT, ['.....y...', '....f....', '..rrrrr..', '.rRrrrrr.', '.rRrrrrr.', '.rrwwwrr.', '.rrrrrrr.', '..rrrrr..'], { r: '#f1e6c8', R: '#ffffff', w: '#c8483a', f: '#8a7a66', y: '#ffd95a' });
      skillBtn(148, 122, '#3f78ac', '#2a4f74', S.cheerT <= 0 && S.miners > 0, S.miners ? 1 - S.cheerT / 25 : 0, S.cheer > 0 ? 0 : S.cheerT, ['.......w.', '....ww..w', 'wwwwwww..', 'wWwwwww.w', 'wwwwwww..', '....ww..w', '.......w.', '.........'], { w: '#f1e6c8', W: '#ffffff' });
      g.restore();
      g.restore();
    }


      var PICK = ['..hhhhh.......', '.hhHHHhhh.....', 'hh...whhhh....', 'h.....wwhhh...', '......www.hh..', '.....www...h..', '....www....h..', '...www........', '..www.........', '.www..........', 'www...........', 'ww............'];
      function icFloor() { px(0, 26, 46, 4, '#3a2c20'); px(0, 26, 46, 1, '#5c4936'); }
      function iconPick() {
          var head = S.pick >= 100 ? '#ffd95a' : S.pick >= 25 ? '#9ad0ff' : '#c8ccd4', dn = Math.floor(T * 2.5) % 2; icFloor();
          px(27, 15, 15, 12, OL); px(28, 16, 13, 10, EARTH[tier()][2]); px(28, 16, 13, 1, 'rgba(255,255,255,.2)'); px(31, 19, 5, 3, ORE[tier()][0]); px(31, 19, 4, 1, ORE[tier()][1]); px(36, 22, 3, 2, ORE[tier()][0]);
          spr(10 + dn * 3, 4 + dn * 3, PICK, { h: head, H: '#ffffff', w: '#8a6a44' }, true);
          if (dn) { px(26, 13, 1, 3, '#fff6c8'); px(25, 14, 3, 1, '#fff6c8'); }
        }
      function iconMiner() {
          var n = Math.min(4, S.miners), m; icFloor();
          if (!n) { spr(20, 21, ['.yyy.', 'yyyyy'], { y: '#6a5a2a' }); return; }
          for (m = 0; m < n; m++) { var p = (T * 1.3 + m * 0.31) % 1, x = 34 - m * 9; spr(x, 14, p > 0.7 ? MAN.dn : MAN.up, manPal('#f0b400', ['#5a6a7a', '#6a5a4a', '#4a6a5a', '#6a4a5a'][m], '#fff6c8')); if (p > 0.7) px(x + 5, 20, 5, 1, '#8a6a44'); else px(x + 3, 10, 1, 6, '#8a6a44'); }
        }
      function iconCart() {      /* 구매 줄 그림: 큰 광차가 단계만큼 커지고 더미가 높아진다 */
          var o = ORE[tier()], cp = cap(), cw = 15 + (cp - 6) * 2, chh = 9 + (cp >= 9 ? 1 : 0) + (cp >= 12 ? 2 : 0), x0 = 23 - (cw >> 1), y0 = 24 - chh, k; icFloor(); px(0, 25, 46, 1, '#8a8e98');
          for (k = 0; k < Math.min(7, 2 + S.cartLv); k++) { var wdt = Math.max(4, cw - 4 - k * 2); px(23 - wdt / 2, y0 - 1 - k, wdt, 1, k % 2 ? o[0] : o[1]); }
          px(x0, y0, cw, chh, OL); px(x0 + 1, y0 + 1, cw - 2, chh - 2, '#6a5f54'); px(x0 + 1, y0 + 1, cw - 2, 1, cp >= 12 ? '#f0b400' : '#8a7c6e'); px(x0 + 1, y0 + chh - 3, cw - 2, 2, '#4a423a');
          if (cp >= 9) { px(x0 + 4, y0 + 1, 1, chh - 2, '#8a8e98'); px(x0 + cw - 5, y0 + 1, 1, chh - 2, '#8a8e98'); }
          px(x0 + 1, y0 + chh - 1, 5, 4, OL); px(x0 + 2, y0 + chh, 3, 2, '#8a8e98'); px(x0 + cw - 6, y0 + chh - 1, 5, 4, OL); px(x0 + cw - 5, y0 + chh, 3, 2, '#8a8e98');
          if (S.cartLv && Math.floor(T * 3) % 3 === 0) { px(26, y0 - 6, 1, 3, '#ffffff'); px(25, y0 - 5, 3, 1, '#ffffff'); }
        }
      function iconPowder() {
          var n = Math.min(5, 1 + S.powder), k; icFloor();
          px(4, 15, 17, 12, OL); px(5, 16, 15, 10, '#7a5638'); px(5, 16, 15, 1, '#96704a'); px(5, 20, 15, 1, '#5a3e28'); px(10, 18, 5, 5, '#c8483a'); px(12, 19, 1, 3, '#fff6c8');
          for (k = 0; k < n; k++) { var x = 24 + k * 4; px(x, 14, 3, 12, OL); px(x, 15, 2, 10, '#c8483a'); px(x, 15, 1, 10, '#e06a58'); px(x, 18, 2, 1, '#f1e6c8'); px(x + 1, 11, 1, 3, '#8a7a66'); if (S.blastT <= 0 && (Math.floor(T * 6) + k) % 3 === 0) px(x + 1, 10, 1, 1, '#ffd95a'); }
        }
      function iconWall() {
          icFloor();
          if (!S.wall) { px(20, 8, 2, 18, '#3a3a46'); px(26, 8, 2, 18, '#3a3a46'); px(17, 14, 14, 2, '#3a3a46'); px(17, 20, 14, 2, '#3a3a46'); return; }
          var bash = Math.floor(T * 1.2) % 3 === 0; barricade(K, 20, 26, Math.min(1, 0.4 + S.wall * 0.15), bash); spr(8 + (bash ? 1 : 0), 14, ZOM[Math.floor(T * 4) % 2], zomPal(0, false));
        }
      function iconGuard() {
          icFloor();
          if (!S.guard) { spr(12, 14, MAN.dn, { y: '#3a3a46', l: '#3a3a46', s: '#3a3a46', e: '#3a3a46', v: '#3a3a46', p: '#3a3a46', k: '#3a3a46' }); return; }
          var fire = Math.floor(T * 1.5) % 3 === 0;
          spr(8, 14, MAN.dn, manPal('#3f7fb8', '#3f5a7a')); px(14, 19, 8, 1, '#b0b4be'); px(14, 20, 2, 2, '#6a5238');
          if (fire) { px(22, 18, 3, 3, '#fff6c8'); px(26, 19, 6, 1, 'rgba(255,246,200,.7)'); }
          spr(34, 14 + (fire ? 1 : 0), ZOM[Math.floor(T * 4) % 2], zomPal(1, fire), true);
        }
    /** 보기만 하는 것들의 한 걸음(게임 규칙과 상관없다). */
    function vtick(dt) {
      var k;
      T += dt; K.tick(dt);
      ['boom', 'shake', 'swing', 'slide', 'drop', 'shot', 'dark', 'fall', 'heal'].forEach(function (key) { if (S[key] > 0) S[key] -= dt; });
      if (S.fling) { S.fling.t -= dt; if (S.fling.t <= 0) S.fling = null; }
      if (S.chestAnim) { S.chestAnim.open += dt; if (S.chestAnim.open > 1.2) S.chestAnim = null; }
      S.toss = S.toss.filter(function (q) { q.t += dt; return q.t < 0.3; });
      /* 바구니꾼: 깬 바위 한 덩이를 이고 큰 광차까지 가서 던져 넣고 돌아온다 */
      S.shut.forEach(function (q) {
        if (q.st === 'go') { q.x -= 64 * dt; if (q.x <= SHUT_STOP) { q.x = SHUT_STOP; q.st = 'back'; S.toss.push({ t: 0, tier: q.tier }); } }
        else q.x += 80 * dt;
      });
      S.shut = S.shut.filter(function (q) { return !(q.st === 'back' && q.x >= 140); });
      /* 승강기꾼: 옛 굴이 터지면 광부들 쪽으로 달아났다가, 조용해지면 제자리로 */
      var lm = S.lm, scare2 = S.zom.some(function (z) { return z.st === 'hide' || (isLive(z) && z.x < 100); });
      lm.x += Math.max(-(scare2 ? 70 : 30) * dt, Math.min((scare2 ? 70 : 30) * dt, (scare2 ? 100 : 33) - lm.x)); lm.scared = scare2;
      /* 정전(보기만): 등불이 꺼지고 안전모 불빛만 남는다 */
      S.darkIn -= dt; if (S.darkIn <= 0) { S.dark = 5; S.darkIn = 60 + Math.random() * 30; K.banner('정전!'); }
      /* 낙석(보기만): 흙먼지와 돌이 떨어졌다가 부서진다 */
      S.fallIn -= dt;
      if (S.fallIn <= 0) { S.fall = 1.2; S.fallIn = 30 + Math.random() * 20; S.shake = Math.max(S.shake, 0.3); for (k = 0; k < 3; k++) S.rocks.push({ x: 50 + Math.random() * 80, y: TUN_Y + 2, vy: 0, land: false, t: 3 }); }
      S.rocks.forEach(function (r) { if (!r.land) { r.vy += 260 * dt; r.y += r.vy * dt; if (r.y >= 111) { r.y = 111; r.land = true; chips(3, r.x, 108, '#8a7a66', '#5a4f44'); } } else { r.t -= dt; if (r.t <= 0) chips(4, r.x, 108, '#8a7a66', '#5a4f44'); } });
      S.rocks = S.rocks.filter(function (r) { return r.t > 0; });
      /* 떠돌이 좀비(보기만): 땅 위로 가끔 하나 오고, 망루지기가 쏜다 */
      S.strayIn -= dt;
      if (S.strayIn <= 0) { S.top.push({ x: 190, hp: 2, hp0: 2, big: false, st: 'top', t: 0, dir: -1, k: Math.floor(Math.random() * 3), ph: Math.random() * 6, doomed: true, up: false }); S.strayIn = 50 + Math.random() * 40; }
      S.top.forEach(function (z) { z.t += dt; if (z.hurt > 0) z.hurt -= dt; if (z.st === 'top') { z.x -= 24 * dt; if (z.x < 40) z.x = 40; } });
      S.top = S.top.filter(function (z) { return !(z.st === 'dead' && z.t > 0.6); });
      /* 옛 굴 문: 경비원이 있으면 정리 뒤 걸어가 다시 못질한다. 없으면 조금 뒤 저절로 막힌다 */
      var gd = S.gd, danger2 = S.zom.some(function (z) { return z.st === 'hide' || isLive(z); }); gd.t += dt; if (gd.alert > 0) gd.alert -= dt;
      if (!S.guard) { if (S.doorOpen > 0 && !danger2) S.doorOpen = Math.max(0, S.doorOpen - dt / 3); }
      else if (danger2) { if (gd.st === 'go' || gd.st === 'fix') gd.st = 'back'; if (gd.st === 'back') { gd.x = Math.min(62, gd.x + 40 * dt); if (gd.x >= 62) { gd.st = 'idle'; gd.t = 0; } } else if (gd.st === 'idle') gd.x += Math.max(-30 * dt, Math.min(30 * dt, 62 - gd.x)); }
      else if (gd.st === 'idle') {
        if (S.doorOpen > 0) { gd.st = 'go'; gd.t = 0; }
        else if (gd.t > 3.5) { gd.t = 0; gd.act = Math.floor(Math.random() * 4); if (gd.act === 1) gd.face = -gd.face; }
        gd.x += Math.max(-12 * dt, Math.min(12 * dt, 62 + (gd.act === 2 ? Math.sin(gd.t * 1.8) * 7 : 0) - gd.x));
      }
      else if (gd.st === 'go') { gd.x = Math.max(DOORX + 11, gd.x - 26 * dt); if (gd.x <= DOORX + 11) { gd.st = 'fix'; gd.t = 0; } }
      else if (gd.st === 'fix') { S.doorOpen = Math.max(0, S.doorOpen - dt / 2.7); if (S.doorOpen <= 0) { gd.st = 'back'; gd.t = 0; } }
      else { gd.x = Math.min(62, gd.x + 22 * dt); if (gd.x >= 62) { gd.st = 'idle'; gd.t = 0; gd.act = 0; gd.face = 1; } }
      if (S.zom.some(function (z) { return z.st === 'hide'; })) S.doorOpen = 1;
      /* 망루지기 */
      var sen = S.sen, mark = null; sen.t += dt; if (sen.shot > 0) sen.shot -= dt;
      S.top.forEach(function (z) { if (z.st === 'top' && z.x < 180) mark = z; });
      if (mark) { sen.face = mark.x > 160 ? 1 : -1; sen.gun += dt; if (sen.gun >= 1.1) { sen.gun = 0; sen.shot = 0.14; sen.sx = mark.x + 3; mark.hp--; mark.hurt = 0.15; if (mark.hp <= 0) { mark.st = 'dead'; mark.up = true; mark.t = 0; } } }
      else if (sen.t > 3.2) { sen.t = 0; sen.face = -sen.face; sen.act = Math.floor(Math.random() * 3); }
      /* 새 · 까마귀 · 별똥별 */
      var am = S.amb, scare = S.top.some(function (z) { return z.st === 'top'; }) || (S.truck && S.truck.st !== 'load');
      if (am.birds) { am.birds.x += 30 * dt; if (am.birds.x > 210) am.birds = null; } else { am.birdsIn -= dt; if (am.birdsIn <= 0) { am.birds = { x: -30, y: 5 + Math.random() * 9, n: 3 + Math.floor(Math.random() * 4) }; am.birdsIn = 22 + Math.random() * 22; } }
      var cr = am.crow; cr.t -= dt;
      if (cr.st === 'away') { if (cr.t <= 0 && !scare) { cr.st = 'in'; cr.x = [92, 104, 116][Math.floor(Math.random() * 3)]; cr.y = -30; } }
      else if (cr.st === 'in') { cr.y += 40 * dt; if (cr.y >= 0) { cr.y = 0; cr.st = 'sit'; cr.t = 8 + Math.random() * 10; } }
      else if (cr.st === 'sit') { if (scare || cr.t <= 0) cr.st = 'off'; }
      else { cr.y -= 46 * dt; cr.x -= 30 * dt; if (cr.y < -40) { cr.st = 'away'; cr.t = 10 + Math.random() * 14; } }
      if (am.star) { am.star.t -= dt; if (am.star.t <= 0) am.star = null; } else if (S.sky === 1) { am.starIn -= dt; if (am.starIn <= 0) { am.star = { x: 40 + Math.random() * 100, y: 2 + Math.random() * 8, t: 0.6 }; am.starIn = 10 + Math.random() * 14; } }
      /* 하역꾼(땅 위): 올라온 광석을 광석 칸으로 나른다. 떠돌이 좀비가 가까우면 숨는다 */
      var hl = S.hauler, hsp = S.dock > 2 ? 62 : 36, threat = S.top.some(function (z) { return z.st === 'top' && z.x < 150; });
      if (threat && !hl.scared) { hl.scared = true; hl.px = hl.x; hl.how = Math.random() < 0.5 ? 0 : 1; if (hl.how === 1) hl.hidden = true; }
      if (hl.scared) {
        if (threat) { if (!hl.hidden) { hl.px += (hl.px < 44 ? 1 : -1) * 80 * dt; if (Math.abs(hl.px - 44) < 2) hl.hidden = true; } }
        else { hl.hidden = false; hl.px += (hl.px < hl.x ? 1 : -1) * 50 * dt; if (Math.abs(hl.px - hl.x) < 2) hl.scared = false; }
      }
      else if (hl.st === 'wait') { if (S.dock > 0) { S.dock--; hl.carry = true; hl.st = 'go'; } }
      else if (hl.st === 'go') { hl.x += hsp * dt; if (hl.x >= 62) { hl.x = 62; hl.carry = false; hl.st = 'back'; hl.dump = 0.3; S.pile = Math.min(9, S.pile + 1); } }
      else { hl.x -= hsp * 1.2 * dt; if (hl.x <= 33) { hl.x = 33; hl.st = 'wait'; } }
      if (hl.dump > 0) hl.dump -= dt;
      /* 실으러 오는 탈것: 트럭 · 삼륜차 · 손수레를 번갈아 */
      var tk = S.truck;
      if (!tk) { if (S.pile >= 6 && !threat) { var kind = S.trucks++ % 3; S.truck = { x: 200, st: 'in', t: 0, load: 0, kind: kind, men: kind === 0 ? [{ u: 0.5 }, { u: 0 }] : [{ u: 0.5 }] }; } }
      else {
        tk.t += dt;
        if (tk.st === 'in') { tk.x = Math.max(98, tk.x - (tk.kind === 2 ? 30 : Math.max(20, (tk.x - 98) * 2)) * dt); if (tk.x <= 98.5) { tk.x = 98; tk.st = 'load'; tk.t = 0; } }
        else if (tk.st === 'load') {
          var busy = false;
          tk.men.forEach(function (mn) {
            if (mn.done) return;
            if (S.pile <= 0 && mn.u >= 0.5 && !mn.carry) { mn.done = true; return; }
            busy = true; var u0 = mn.u; mn.u += dt / 2.4;
            if (u0 < 1 && mn.u >= 1) { mn.u -= 1; if (S.pile > 0) { S.pile--; mn.carry = true; } }
            if (u0 < 0.5 && mn.u >= 0.5 && mn.carry) { mn.carry = false; tk.load++; }
          });
          if (!busy) { tk.st = 'out'; tk.t = 0; }
        }
        else { tk.x += (tk.kind === 2 ? 34 : 10 + tk.t * 90) * dt; if (tk.x > 210) S.truck = null; }
      }
      /* 광차: 하나씩 가는 광차와 떠나는 큰 광차가 수직갱으로 가서 올라간다(물자는 캐는 순간 이미 들어왔다: 올라갈 때 값을 다시 보여 줄 뿐) */
      S.carts.forEach(function (c) {
        if (c.st === 0) { c.x -= 46 * dt; if (c.x <= 34) { c.st = 1; c.y = 0; } }
        else { c.y += 70 * dt; if (c.y >= 92) { c.st = 2; if (c.n) { say('덤 +' + fmt(c.v), 28, 4, 'gold'); return; } S.dock = Math.min(6, S.dock + 1); if (c.big) say('+' + fmt(c.v), 28, 14, 'gold'); } }
      });
      S.carts = S.carts.filter(function (c) { return c.st < 2; });
      if (S.carts.length > 6) S.carts.splice(0, S.carts.length - 6);      // 아주 빨리 캐면 줄이 끝없이 늘지 않게
      S.bats = S.bats.filter(function (b) { b.x += b.vx * dt; b.y += b.vy * dt + Math.sin(T * 12 + b.ph) * 0.6; return b.x > -10 && b.y > -10; });
    }
    /** core 가 낸 사건을 그림으로 보여 준다. */
    function event(ev) {
      var k, t = tier();
      switch (ev.type) {
        case 'mine-break': {
          var o = ORE[Math.min(ORE.length - 1, ev.tier || 0)];
          S.slide = 0.25; S.drop = 0.25; S.shake = Math.max(S.shake, ev.boss ? 0.5 : 0.12); chips(ev.boss ? 40 : 12, FACE, 90, o[1], o[2]);
          var rail = S.carts.filter(function (c) { return c.st === 0 && !c.n; }).length;
          if (ev.boss || rail < 3) S.carts.push({ x: 132, v: ev.value, t: ev.tier || 0, st: 0, big: !!ev.boss });
          if (ev.loaded) S.shut.push({ x: 136, st: 'go', tier: ev.tier || 0 });
          if (ev.boss) {
            S.sky = (S.sky + 1 + Math.floor(Math.random() * 4)) % 5;
            K.banner('암반 돌파! ' + ORE[tier()][0] + ' 층' + (ev.route ? ' · ' + ev.route : ''));
            for (k = 0; k < 8; k++) S.bats.push({ x: 150, y: 92 + Math.random() * 14, vx: -50 - Math.random() * 40, vy: -20 - Math.random() * 30, ph: Math.random() * 6 });
          }
          break;
        }
        case 'mine-boss-fail': S.heal = 0.6; S.shake = 0.35; K.banner('암반이 다시 굳었어요'); break;
        case 'mine-raid': S.doorOpen = 1; S.shake = Math.max(S.shake, 0.3); S.gd.alert = 1.6; chips(14, DOORX + 4, 104, '#a8845a', '#6a5238'); K.banner('무리 습격!'); break;
        case 'mine-kill': say('+' + fmt(ev.value), ev.x + 3, 98, 'gold'); chips(4, ev.x, 104, '#6a9a4a', '#c8483a'); break;
        case 'mine-shot': S.shot = 0.12; S.shotX = ev.x; break;
        case 'mine-send': {
          S.carts.push({ x: CARTX, v: ev.bonus, t: ev.tier || 0, st: 0, n: ev.n, cap: cap(), big: !!ev.full });
          S.shut.forEach(function (q) { if (q.st === 'go') q.st = 'back'; });
          for (k = 0; k < ev.n; k++) S.parts.push({ x: CARTX + 3 + Math.random() * 9, y: 104, vx: (Math.random() - 0.5) * 30, vy: -50 - Math.random() * 40, life: 0.5, c: '#ffd95a' });
          if (ev.why === 'auto') say('운반 반장이 먼저 보냈어요', CARTX + 7, 88, '');
          break;
        }
        case 'mine-spill': chips(8 + ev.n * 3, CARTX + 6, 104, ORE[t][1], ORE[t][0]); say('모은 광석을 엎었어요', CARTX + 7, 92, ''); S.shake = Math.max(S.shake, 0.25); S.shut.forEach(function (q) { if (q.st === 'go') q.st = 'back'; }); break;
        case 'mine-bite': {
          var lost = S.carts.filter(function (c) { return c.st === 0 && !c.n; }); S.carts = S.carts.filter(function (c) { return !(c.st === 0 && !c.n); });
          lost.forEach(function (c) { chips(10, c.x + 6, 104, ORE[c.t][1], ORE[c.t][0]); }); say('광부들이 달아났어요', 108, 92, ''); break;
        }
        case 'mine-wall-broken': chips(8, WALLX, 100, '#a8845a', '#6a5238'); break;
        case 'mine-blast': S.boom = 0.5; S.shake = 0.45; K.banner('발파!'); break;
        case 'mine-cheer': K.banner('영차! 광부 세 배'); break;
        case 'mine-fever': K.banner('신들린 곡괭이! 두 배'); break;
        case 'mine-vein': K.banner('광맥이다! 세 배'); break;
        case 'mine-gem': say('보석! +' + fmt(ev.value), ev.x, 100, 'gold'); burst(ev.x, 108, '#9ad0ff'); break;
        case 'mine-chest': {
          S.chestAnim = { x: ev.x, t: 0, open: 0.001 }; say('옛 금고! +' + fmt(ev.value), ev.x + 5, 96, 'gold');
          for (k = 0; k < 14; k++) S.parts.push({ x: ev.x + 5, y: 108, vx: (Math.random() - 0.5) * 60, vy: -60 - Math.random() * 40, life: 0.7, c: '#ffd95a' });
          var f = ev.find ? C.MINE_FINDS.filter(function (d) { return d.id === ev.find; })[0] : null;
          if (f) K.banner((ev.first ? '새 발견물: ' : '발견물: ') + f.name);
          break;
        }
      }
    }
    /** 화면을 누른 뒤(core 의 결과로) 손맛을 보여 준다. */
    function tapped(out) {
      if (!out || !out.ok) return;
      if (out.kind === 'zombie') { S.fling = { x: out.x + 3, t: 0.12 }; return; }
      if (out.kind === 'rock') {
        S.swing = 0.14; chips(S.fever > 0 ? 7 : 4, FACE - 2, 96, ORE[tier()][2], '#8a7a66');
        if (out.crit) { S.shake = Math.max(S.shake, 0.12); say('쾅!', 164, 84, 'gold'); }
      }
    }
    /* 누르기: 아래 구석은 발파 · 독려, 큰 광차는 보내기, 땅 위 좀비는 보기만, 그 밖은 전부 캐기 */
    K.tap = function (x, y) {
      if (!GS) return;
      if (y >= OFF + 117) { if (x < 42) { host.blast(); return; } if (x > 142) { host.cheer(); return; } }
      if (M().load.n > 0 && x >= CARTX - 8 && x <= CARTX + 22 && y >= OFF + 92 && y < OFF + 120) { host.send(); return; }
      host.tap(x, y - OFF);
    };
    hostFmt = host.fmt;
    function frame(dt, state) {
      GS = state; sync(); vtick(dt);
      draw(dt);
    }
    var ICONS = { pick: iconPick, miner: iconMiner, minecart: iconCart, powder: iconPowder, wall: iconWall, guard: iconGuard };
    /** 구매 줄 그림(46×30) 하나를 ctx 에 그린다. */
    function icon(id, ctx, state) {
      if (!ICONS[id]) return;
      GS = state; sync(); ctx.clearRect(0, 0, 46, 30); K.to(ctx);
      try { ICONS[id](); } finally { K.to(null); }
    }
    return { draw: frame, event: event, tapped: tapped, icon: icon, S: function () { return S; } };

    }
    /* ================= 4구역 환승역 승강장(5.6.0, 시안 z4station 을 옮겼다) =================
     * 게임 규칙은 모두 core 에 있다(trainInfo · pullCar · blowHorn · sendTrain · stepRail). 이 장면은 읽어서 보여 주기만 한다.
     *  - 열차는 빈 화차를 끌고 들어와 선다. 지게차가 승강장 끝 더미에서 짐을 하나씩 들어 다음 빈 화차에 싣는다.
     *    지게차의 움직임은 core 의 "다음 칸까지 남은 시간(next)"에 맞춘다: 포크가 다 올라가는 순간 core 에서 칸이 실린다.
     *    (전에는 화물칸이 굴러와 붙었다. 열차가 서기도 전에 칸이 붙는 것처럼 보였고, 붙을 때마다 꼬리가 늘어 무리가 뒤로 밀려 보였다)
     *  - 열차 꼬리 자리(END)는 늘 같다. 칸이 많으면(긴 승강장) 기관차가 왼쪽 밖으로 밀린다. 그래서 무리의 자리가 흔들리지 않는다.
     *  - 무리: 오른쪽 터널에서 나온다. 거리(near)는 맨 앞 좀비의 목표 자리일 뿐이고, 좀비마다 한 걸음씩 휘청이며 따라간다.
     *  - 승강장 사람들: 무리가 다가오면 돌아보고("!") · 뒷걸음질하고 · 달아난다. 열차가 떠나면 제자리로 돌아온다.
     *  - 개조가 보인다: 철조망(선로 위 가시철사, 좀비가 걸려 버둥거린다) · 경적(기관차 나팔) · 튼튼한 연결기(굵은 빨간 고리) · 역무원(깃발).
     * 그림이 틀려도 물자는 틀리지 않는다(그림 상태는 저장되지 않는다). */
    function station(cv, flBox, host) {
      var W = 184, H = 132, RAIL = 96, DECK = 88, LOCO_W = 31, CW = 12, GAP = 1, PLAT = 104, FOOT = 126, PILE_X = 150, END = 143, TUN = 176, FENCE_X = 158;
      /* 5.6.2 열차는 늘 화면 안에 다 들어온다: 칸이 많으면(긴 승강장 · 12칸) 화차를 좁힌다.
       * 전에는 칸 너비가 같아 12칸이면 기관차와 앞 화차가 왼쪽 밖으로 밀렸다. 짐은 앞 칸부터 실으니 실린 칸이 거의 안 보였다 */
      function fitCW(n) { return Math.max(7, Math.min(12, Math.floor((END - 4 - LOCO_W) / Math.max(1, n)) - GAP)); }
      var K = makeKit(cv, flBox, W, H), px = K.px, spr = K.spr, g = K.main; K.bannerY = 44;
      var GS = null, ti = null;
      var V = { sky: Math.floor(Math.random() * 5), x: 0, n: 8, mode: 'stand', leave: null, arrive: 0, gap: 0, cut: null, prev: 0, loadAt: [], seed: 0,
        fork: { x: PILE_X - 30, face: 1, lift: 0, carry: false }, zs: null, hit: 0, wave: null, flags: 0, flagT: 0, shake: 0, rushT: 0,
        people: [], birds: [], parts: [], steam: [], smoke: [], crows: [], crowIn: 6, flash: 0, flashIn: 9, walkerIn: 4, dog: null, dogIn: 18, paper: null, fear: 0, skyAt: -1 };
      var i;
      for (i = 0; i < 4; i++) V.birds.push({ x: 20 + i * 41 + (hash(i, 3) % 12), y: 7, st: 'sit', vx: 0, vy: 0, t: hash(i, 9) % 7 });
      V.people.push({ x: 64, hx: 64, seat: true, k: 3, t: 0, face: 1 });
      for (i = 0; i < 3; i++) V.people.push({ hx: [18, 84, 128][i], x: [18, 84, 128][i], k: i, t: hash(i, 7) % 5, face: i % 2 ? -1 : 1, bag: i % 2 });

      /* ---------- core 에서 읽어 오는 값 ---------- */
      function up(id) { return GS && GS.upgrades ? GS.upgrades[id] || 0 : 0; }
      function gradeV() { return Math.min(4, Math.floor(((GS && GS.routes && GS.routes.grade) || 0) / 3)); }      // 화물 등급 0~12 → 그림 다섯 가지
      function trainLen(n) { return LOCO_W + n * (CW + GAP); }
      function stopX(n) { return END - trainLen(n); }
      function carX(k) { return V.x + LOCO_W + k * (CW + GAP); }
      function standing() { return V.mode === 'stand' && ti && ti.running; }
      function loadedN() { return standing() ? ti.cars : 0; }
      function sync() {
        ti = C.trainInfo(GS);
        var sent = GS.trainsSent || 0;
        if (V.skyAt < 0) V.skyAt = sent;
        if (sent - V.skyAt >= 6) { V.skyAt = sent; V.sky = (V.sky + 1) % 5; bgCache = {}; }      // 열차 여섯 대마다 때 · 날씨가 바뀐다
        if (V.mode === 'stand') {
          if (V.n !== ti.max || CW !== fitCW(ti.max)) { V.n = ti.max; CW = fitCW(V.n); }
          V.x = stopX(V.n);
          if (ti.cars > V.prev) for (var k = V.prev; k < ti.cars; k++) { V.loadAt[k] = T; spark(carX(k) + 6, DECK - 2, 5); V.shake = Math.max(V.shake, 0.06); }
          if (ti.cars < V.prev) V.loadAt = [];
          V.prev = ti.cars;
        }
      }
      /* ---------- 사건(ui 의 handleEvents · 단추가 부른다) ---------- */
      function depart(ev) {
        if (!(ev.cars >= 0)) return;
        var kept = ev.kept || 0, n = V.n;
        if (ev.why === 'horde' && ev.cars > kept) { V.cut = { x: carX(kept), n: n - kept, loaded: ev.cars - kept, t: 0 }; V.shake = 0.4; }
        V.leave = { t: 0, v: 0, n: ev.why === 'horde' ? kept : n, loaded: kept }; V.mode = 'leave'; V.prev = 0; V.loadAt = []; V.zs = null; V.wave = null;
        if (ev.why === 'auto') { V.flags = 1; V.flagT = 0; }
        for (var k = 0; k < 8; k++) V.steam.push({ x: V.x + 24, y: 68, vx: -4 - Math.random() * 10, vy: -8 - Math.random() * 8, t: 0, life: 1 + Math.random() * 0.7 });
        if (ev.gain > 0) K.say(kept + '칸 출발 · +' + fmt(ev.gain), 70, 56, 'big');
        else if (ev.why === 'horde') K.say('무리에 닿아 ' + (ev.cars - kept) + '칸을 떼어 냈어요', 92, 56, 'big');
      }
      function event(ev) {
        if (!ev) return;
        if (ev.type === 'train') depart(ev);
        else if (ev.type === 'load' && standing() && ev.cars >= 1) K.say('+' + fmt(ev.gain), carX(ev.cars - 1) + 6, DECK - 20, 'gold');
        else if (ev.type === 'horde-sprint') K.banner('무리가 돌진해요! 경적!');
      }
      function horn(broke) {
        V.wave = { t: 0 }; V.hit = 0.6; V.shake = 0.25;
        if (broke) K.say('돌진을 막았어요', 150, 52, 'gold');
        V.birds.forEach(function (b) { if (b.st === 'sit') { b.st = 'fly'; b.vx = (Math.random() - 0.5) * 30; b.vy = -18 - Math.random() * 10; b.t = 0; } });
      }
      function tapped(res, x, y) {
        V.rushT = 0.7; spark(V.fork.x + 6, FOOT - 4, 2);
        if (res && res.full) K.say('다 실었어요 · 출발!', x, y);
      }
      function spark(x, y, n) { for (var k = 0; k < n; k++) V.parts.push({ x: x, y: y, vx: (Math.random() - 0.5) * 40, vy: -Math.random() * 30, t: 0, life: 0.35 + Math.random() * 0.25, c: Math.random() < 0.5 ? '#ffe27a' : '#ff9a3a' }); }

      /* ---------- 보기만 하는 움직임 ---------- */
      function vtick(dt) {
        T += dt; K.tick(dt);
        if (V.mode === 'leave') {      // 떠나는 열차: 점점 빨라진다
          var L = V.leave; L.t += dt; L.v += dt * 60; V.x -= L.v * dt;
          if (Math.random() < 0.5) V.steam.push({ x: V.x + 24, y: 68, vx: 14, vy: -8 - Math.random() * 6, t: 0, life: 0.9 });
          if (V.x + trainLen(L.n) < -10) { V.mode = 'gap'; V.gap = 0.6; V.leave = null; }
        } else if (V.mode === 'gap') {
          V.gap -= dt; if (V.gap <= 0) { V.mode = 'arrive'; V.n = ti ? ti.max : 8; CW = fitCW(V.n); V.x = -trainLen(V.n) - 6; V.seed++; }
        } else if (V.mode === 'arrive') {      // 빈 화차를 끌고 들어와 선다(끼익)
          var X = stopX(V.n), d = X - V.x; V.x += Math.max(dt * 8, d * Math.min(1, dt * 1.6));
          if (d < 50 && Math.random() < 0.5) spark(V.x + 6 + Math.random() * trainLen(V.n), RAIL - 1, 1);
          if (V.x >= X - 0.3) { V.mode = 'stand'; V.x = X; V.prev = 0; for (var k = 0; k < 4; k++) spark(Math.max(4, X + 6 + k * 40), RAIL - 1, 3); }
        }
        forkTick(dt); hordeTick(dt); people(dt); parts(dt); skyTick(dt);
        if (V.cut) { V.cut.t += dt; if (V.cut.t > 3) V.cut = null; }
        if (V.wave) { V.wave.t += dt; if (V.wave.t > 0.9) V.wave = null; }
        V.hit = Math.max(0, V.hit - dt); V.shake = Math.max(0, V.shake - dt); V.rushT = Math.max(0, V.rushT - dt);
        if (V.flags) { V.flagT += dt; if (V.flagT > 1.6) V.flags = 0; }
      }
      /* 지게차: core 의 다음 칸 진행(0~1)에 맞춰 자리를 정한다. 손으로 당기면 진행이 건너뛰니, 자리는 바로 옮기지 않고 따라가게 한다.
       *   0~0.3 앞 칸에서 더미로 돌아온다(포크를 내리며) · 0.3~0.4 짐을 든다 · 0.4~0.75 다음 빈 칸으로 간다 · 0.75~1 포크를 올린다 */
      function forkTick(dt) {
        var f = V.fork, home = PILE_X - 30, tx = home, face = 1, lift = 0, carry = false;
        if (standing() && !ti.full) {
          var cs = C.carSeconds(GS), prog = cs > 0 ? Math.max(0, Math.min(1, 1 - ti.next / cs)) : 1, slot = ti.cars, at = function (k) { return carX(k) + CW / 2 + 6; };
          if (prog < 0.3) { var a = prog / 0.3; tx = slot > 0 ? at(slot - 1) + (home - at(slot - 1)) * a : home; face = slot > 0 ? 1 : 1; lift = slot > 0 ? Math.max(0, 1 - a * 3) : 0; }
          else if (prog < 0.4) { tx = home; carry = prog > 0.35; }
          else if (prog < 0.75) { var b = (prog - 0.4) / 0.35; tx = home + (at(slot) - home) * b; face = -1; carry = true; }
          else { tx = at(slot); face = -1; carry = true; lift = (prog - 0.75) / 0.25; }
        }
        var k = Math.min(1, dt * (V.rushT > 0 ? 16 : 10));
        f.moving = Math.abs(tx - f.x) > 0.6;
        f.x += (tx - f.x) * k; f.lift += (lift - f.lift) * Math.min(1, dt * 12); f.face = face; f.carry = carry;
      }
      /* 무리: 좀비마다 자리(zs)를 갖고 걸을 때만 앞으로 간다(발 그림과 움직임을 맞춘다). 경적에 밀리면 휘청 물러나고, 돌진 때는 달린다 */
      var HZ = [0, 5, 9, 14, 18, 23, 28];
      function frontX() { return END + 2 + Math.max(0, Math.min(1, ti.near)) * (TUN + 6 - END - 2); }
      function snagged(zx) { return up('fence') > 0 && zx > FENCE_X - 5 && zx < FENCE_X + 9; }
      function hordeTick(dt) {
        if (!standing()) return;
        if (!V.zs) V.zs = HZ.map(function (o, k) { return { x: W + 8 + o, step: 0, ph: (k * 0.37) % 1, back: 0 }; });
        var run = ti.rush === 'run', front = frontX();
        V.zs.forEach(function (z, k) {
          var target = front + HZ[k], d = z.x - target;
          if (d < -1) { z.x += Math.min(-d, dt * 40); z.back = 0.3; }
          else if (d > 0.2) {
            if (run) z.x -= Math.min(d, dt * 60);
            else { z.ph = (z.ph + dt * (0.95 + (k % 3) * 0.15) * (snagged(z.x) ? 0.5 : 1)) % 1; z.step = z.ph < 0.45 ? 1 : 0; if (z.step) z.x -= Math.min(d, dt * Math.max(5, d * 1.2)); }      // 철조망에 걸리면 걸음 박자가 반으로
          } else z.step = 0;
          z.back = Math.max(0, z.back - dt);
        });
      }
      /* 승강장 사람들이 무리에 반응한다(겁 0.25↑ 돌아보고 "!" · 0.6↑ 뒷걸음질 · 0.85↑ 달아난다) */
      function people(dt) {
        var fear = standing() ? Math.max(0, Math.min(1, (0.65 - ti.near) / 0.45)) : 0;
        if (standing() && ti.rush) fear = Math.max(fear, 0.9);
        V.fear = fear;
        V.people.forEach(function (q, n) {
          q.t += dt;
          var fq = Math.max(0, fear - (n % 4) * 0.06), lvl = fq > 0.85 ? 3 : fq > 0.6 ? 2 : fq > 0.25 ? 1 : 0;      // 사람마다 알아채는 때가 조금씩 다르다
          if (lvl > (q.lvl || 0)) { q.alertT = 1.1; if (q.seat) q.seat = false; }
          q.lvl = lvl; q.alertT = Math.max(0, (q.alertT || 0) - dt); q.run = false; q.back = false;
          if (q.walk) {
            if (lvl >= 2 && q.face > 0) q.face = -1;
            q.run = lvl >= 3; q.x += q.face * dt * (lvl >= 3 ? 34 : lvl >= 2 ? 22 : 14); if (q.x < -10 || q.x > W + 10) q.gone = true; return;
          }
          if (q.seat) return;
          var goal = lvl >= 2 ? Math.min(q.hx, 6 + n * 9) : q.hx, d = goal - q.x;
          if (Math.abs(d) > 0.5) { q.x += Math.sign(d) * Math.min(Math.abs(d), dt * (lvl >= 3 ? 30 : lvl >= 2 ? 12 : 8)); q.run = lvl >= 3; q.back = lvl === 2 && d < 0; q.face = q.back || lvl === 1 ? 1 : Math.sign(d); q.moving = true; }
          else { q.moving = false; if (lvl >= 1) q.face = 1; if (lvl === 0 && q.k === 3) q.seat = true; }
        });
        V.people = V.people.filter(function (q) { return !q.gone; });
        V.walkerIn -= dt; if (V.walkerIn <= 0 && fear < 0.25) { V.walkerIn = 5 + Math.random() * 6; var f = Math.random() < 0.5 ? 1 : -1; V.people.push({ x: f > 0 ? -8 : W + 8, k: Math.floor(Math.random() * 6), t: 0, face: f, walk: true, bag: Math.random() < 0.6 }); }
        V.birds.forEach(function (b) {
          b.t += dt; if (b.st === 'fly') { b.x += b.vx * dt; b.y += b.vy * dt; b.vy += dt * 8; if (b.t > 3.5) b.st = 'back'; }
          if (b.st === 'back') { b.y += (7 - b.y) * dt * 2; if (Math.abs(b.y - 7) < 0.6) { b.st = 'sit'; b.y = 7; } }
        });
        if (V.dog && fear > 0.25 && V.dog.v > 0) { V.dog.v = 0; V.dog.bark = (V.dog.bark || 0) + dt; if (V.dog.bark > 2.5) V.dog.v = -40; }
        if (V.dog) { V.dog.x += V.dog.v * dt; V.dog.t += dt; if (V.dog.x > W + 10 || V.dog.x < -10) V.dog = null; }
        else { V.dogIn -= dt; if (V.dogIn <= 0) { V.dogIn = 20 + Math.random() * 15; var dv = fear > 0.25 ? -30 : Math.random() < 0.5 ? 24 : -24; V.dog = { x: dv > 0 ? -8 : W + 8, v: dv, t: 0 }; } }
        if (V.paper) { V.paper.t += dt; V.paper.x += dt * (18 + Math.sin(V.paper.t * 3) * 10); V.paper.y = V.paper.y0 + Math.sin(V.paper.t * 4) * 1.5; if (V.paper.x > W + 6) V.paper = null; }
        else if (Math.random() < dt / 14) V.paper = { x: -6, y0: 112 + Math.floor(Math.random() * 12), y: 0, t: 0 };
      }
      function parts(dt) {
        V.parts.forEach(function (q) { q.t += dt; q.x += q.vx * dt; q.y += q.vy * dt; q.vy += 90 * dt; });
        V.parts = V.parts.filter(function (q) { return q.t < q.life; });
        V.steam.forEach(function (q) { q.t += dt; q.x += q.vx * dt; q.y += q.vy * dt; q.vy *= 0.97; });
        V.steam = V.steam.filter(function (q) { return q.t < q.life; });
      }
      function skyTick(dt) {
        if (Math.random() < dt * 5) V.smoke.push({ x: 130 + Math.random() * 3, y: 46, r: 1.5, t: 0, life: 6 + Math.random() * 2 });
        V.smoke.forEach(function (q) { q.t += dt; q.y -= dt * 4.5; q.x += dt * (2.5 + q.t * 0.6); q.r += dt * 0.9; });
        V.smoke = V.smoke.filter(function (q) { return q.t < q.life && q.y > -6; });
        V.crowIn -= dt; if (V.crowIn <= 0) { V.crowIn = 12 + Math.random() * 10; for (var k = 0; k < 3 + Math.floor(Math.random() * 3); k++) V.crows.push({ x: -6 - k * 7, y: 20 + Math.random() * 14, v: 16 + Math.random() * 4, t: Math.random() }); }
        V.crows.forEach(function (c) { c.x += c.v * dt; c.t += dt; c.y += Math.sin(c.t * 2) * dt * 3; });
        V.crows = V.crows.filter(function (c) { return c.x < W + 8; });
        if (V.sky === 3) { V.flashIn -= dt; if (V.flashIn <= 0) { V.flashIn = 7 + Math.random() * 9; V.flash = 0.35; } }
        V.flash = Math.max(0, V.flash - dt);
      }

      /* ---------- 그리기 ---------- */
      var bgCache = {};
      function city(b, sk) {
        var night = sk.dark > 0.1, k, x, y;
        var far = mix(sk.hill, sk.b, 0.45);
        for (x = 0; x < W; x += 1) { var h1 = 14 + hash(x >> 2, 1) % 14 + (hash(x >> 4, 3) % 3 === 0 ? 8 : 0); px(x, 74 - h1, 1, h1, far); }
        px(152, 38, 1, 36, far); px(151, 42, 3, 1, far); px(150, 48, 5, 1, far);
        [{ x: -2, w: 26, h: 30, c: '#4a4e5c', roof: 'tank' }, { x: 26, w: 18, h: 22, c: '#5a4e4a', roof: 'ant' }, { x: 46, w: 30, h: 36, c: '#3e4656', roof: 'sign' }, { x: 78, w: 20, h: 26, c: '#52504a', roof: 'tank' },
          { x: 100, w: 24, h: 40, c: '#454a58', roof: 'ant' }, { x: 126, w: 22, h: 28, c: '#4c4540', roof: 'burnt' }, { x: 150, w: 36, h: 33, c: '#41495a', roof: 'tank' }].forEach(function (d, bi) {
          var top = 76 - d.h, base = mix(d.c, sk.hill, 0.35), lite = mix(base, sk.b, 0.25), dark = mix(base, '#000000', 0.25);
          px(d.x, top, d.w, d.h, base); px(d.x, top, 1, d.h, lite); px(d.x + d.w - 2, top, 2, d.h, dark); px(d.x, top, d.w, 1, lite);
          for (y = top + 3; y < 72; y += 5) for (x = d.x + 2; x < d.x + d.w - 3; x += 4) {
            var hsh = hash(x * 3 + bi, y), lit = night && hsh % 11 === 0, broken = hsh % 13 === 1;
            px(x, y, 2, 3, lit ? '#ffd27a' : broken ? '#1c1d22' : mix(sk.a, '#1e2430', night ? 0.6 : 0.35));
            if (!lit && !broken && !night) px(x, y, 1, 1, mix(sk.b, '#ffffff', 0.3));
            if (lit) { b.fillStyle = 'rgba(255,210,120,.16)'; b.fillRect(x - 1, y - 1, 4, 5); }
          }
          if (d.roof === 'tank') { px(d.x + d.w - 10, top - 6, 7, 5, dark); px(d.x + d.w - 10, top - 6, 7, 1, lite); px(d.x + d.w - 9, top - 1, 1, 1, dark); px(d.x + d.w - 5, top - 1, 1, 1, dark); }
          if (d.roof === 'ant') { px(d.x + 5, top - 9, 1, 9, dark); px(d.x + 3, top - 7, 5, 1, dark); px(d.x + 4, top - 4, 3, 1, dark); }
          if (d.roof === 'sign') { px(d.x + 4, top - 8, 22, 7, '#2a2c34'); px(d.x + 5, top - 7, 20, 5, night ? '#3a1c20' : '#6a3a34'); px(d.x + 8, top - 1, 1, 1, dark); px(d.x + 22, top - 1, 1, 1, dark); }
          if (d.roof === 'burnt') { px(d.x + 2, top - 3, 6, 3, '#2a2422'); px(d.x + 12, top - 2, 5, 2, '#2a2422'); for (k = 0; k < 6; k++) px(d.x + 3 + k * 3, top + 1 + (k % 2), 2, 1, '#1c1816'); }
        });
      }
      function backdrop() {
        var key = V.sky; if (bgCache[key]) return bgCache[key];
        var c = document.createElement('canvas'); c.width = W; c.height = H; var b = c.getContext('2d'); K.to(b);
        try {
          var sk = SKY[V.sky], k, x, y;
          for (y = 0; y < 78; y++) { b.fillStyle = mix(sk.a, sk.b, y / 78); b.fillRect(0, y, W, 1); }
          if (V.sky === 0) { px(83, 39, 12, 10, '#ffcf6a'); px(82, 41, 14, 6, '#ffcf6a'); px(85, 40, 8, 1, '#fff0b0'); }      // 지는 해: 건물 사이로 걸린다
          if (V.sky === 2) { px(26, 16, 8, 8, '#fff6d8'); px(25, 18, 10, 4, '#fff6d8'); }
          if (V.sky === 1) { px(159, 15, 7, 7, '#e8ecf6'); px(158, 17, 9, 3, '#e8ecf6'); px(161, 16, 2, 2, '#c8ccd8'); }
          city(b, sk);
          // 선로 뒤 옹벽(비워 두면 지난 그림이 남아 번진다)
          px(0, 74, W, 20, '#34353a'); px(0, 74, W, 1, '#4c4e55'); px(0, 75, W, 1, '#2a2b2f');
          for (x = 0; x < W; x += 23) { px(x, 76, 1, 18, '#2b2c30'); px(x + 1, 76, 1, 18, '#3c3e44'); }
          for (x = 10; x < W; x += 46) { px(x, 85, 5, 3, '#1c1d20'); px(x, 88, 5, 1, '#46484e'); px(x + 1, 88, 1, 3, 'rgba(90,110,120,.5)'); }
          [['#c8483a', 30], ['#3f78ac', 96], ['#e8a23a', 140]].forEach(function (q) { for (k = 0; k < 9; k++) if (hash(k, q[1]) % 3) px(q[1] + k, 79 + hash(k, q[1] + 1) % 4, 1, 1, q[0]); });
          px(0, 94, W, 10, '#3a3631'); for (k = 0; k < 300; k++) px(hash(k, 6) % W, 94 + hash(k, 7) % 10, 1, 1, ['#4c4740', '#2c2925', '#5a544b', '#655e54'][k % 4]);
          for (x = 0; x < W; x += 6) { px(x, RAIL + 1, 4, 2, '#5a4030'); px(x, RAIL + 1, 4, 1, '#6e5040'); }
          px(0, RAIL, W, 1, '#c8ccd4'); px(0, RAIL + 1, W, 1, '#6a7078'); px(0, RAIL + 4, W, 1, '#8a9098');
          px(0, PLAT, W, H - PLAT, '#8e8c84'); px(0, PLAT, W, 1, '#5a5852'); px(0, PLAT + 1, W, 1, '#a8a69c'); px(0, PLAT + 2, W, 3, '#e6b81e');
          for (x = 0; x < W; x += 3) px(x, PLAT + 3, 1, 1, '#b89012');
          for (y = PLAT + 9; y < H; y += 7) px(0, y, W, 1, '#7c7a72'); for (y = PLAT + 9; y < H; y += 7) for (x = (y >> 1) % 14; x < W; x += 14) px(x, y, 1, 7, '#7c7a72');
          px(0, 0, W, 4, '#24262c'); px(0, 4, W, 2, '#3a3d45'); px(0, 6, W, 1, '#1c1d22'); for (x = 0; x < W; x += 8) px(x, 4, 1, 2, '#2c2e35');
          px(0, 31, W, 1, '#24262c'); for (x = 40; x < W; x += 92) { px(x, 26, 2, 48, '#3a3c44'); px(x + 1, 26, 1, 48, '#4c4f58'); px(x - 5, 28, 12, 1, '#3a3c44'); }
        } finally { K.to(null); }
        bgCache[key] = c; return c;
      }
      function skyLive() {
        if (V.sky === 0) K.glow(89, 44, 34, 0.18 + 0.03 * Math.sin(T), '255,170,90');
        if (V.sky === 2) K.glow(30, 20, 22, 0.3, '255,250,220');
        if (V.sky === 1) { K.glow(162, 18, 14, 0.22, '220,230,255'); for (var k = 0; k < 24; k++) { var sx = hash(k, 31) % W, sy = 8 + hash(k, 32) % 20; if (Math.floor(T * 1.5 + k) % 7) px(sx, sy, 1, 1, '#dfe6ff'); } }
        g.fillStyle = V.sky === 1 ? 'rgba(60,70,100,.55)' : V.sky >= 3 ? 'rgba(120,128,140,.7)' : 'rgba(255,240,225,.55)';
        for (var c = 0; c < 4; c++) { var cx = ((hash(c, 41) % 220) + T * (2 + c)) % 240 - 40, cy = 12 + c * 7; g.fillRect(Math.round(cx), cy, 22, 2); g.fillRect(Math.round(cx) + 4, cy - 2, 12, 2); g.fillRect(Math.round(cx) + 8, cy - 3, 5, 1); }
        V.smoke.forEach(function (q) { var a = Math.max(0, 1 - q.t / q.life) * (V.sky === 1 ? 0.35 : 0.45); g.fillStyle = 'rgba(70,64,62,' + a.toFixed(2) + ')'; g.beginPath(); g.arc(q.x, q.y, q.r, 0, Math.PI * 2); g.fill(); });
        if (V.sky !== 2 && V.sky !== 4) K.glow(133, 48, 7, 0.25 + 0.1 * Math.sin(T * 6), '255,120,60');
        if (SKY[V.sky].dark > 0.1) { for (var s2 = 0; s2 < 5; s2++) if ((Math.floor(T * 2) + s2) % 7) px(53 + s2 * 4, 34, 2, 3, '#ff6a5a'); if (Math.floor(T * 1.2) % 2) { px(31, 45, 1, 1, '#ff4a3a'); px(105, 27, 1, 1, '#ff4a3a'); } }
        V.crows.forEach(function (c2) { spr(c2.x, c2.y, Math.floor(c2.t * 8) % 2 ? ['#.#', '.#.'] : ['...', '###'], { '#': '#1c1c20' }); });
      }
      var DIG = { 0: ['###', '#.#', '#.#', '#.#', '###'], 1: ['.#.', '##.', '.#.', '.#.', '###'], 2: ['###', '..#', '###', '#..', '###'], 3: ['###', '..#', '###', '..#', '###'], 4: ['#.#', '#.#', '###', '..#', '..#'], 5: ['###', '#..', '###', '..#', '###'], 6: ['###', '#..', '###', '#.#', '###'], 7: ['###', '..#', '..#', '.#.', '.#.'], 8: ['###', '#.#', '###', '#.#', '###'], 9: ['###', '#.#', '###', '..#', '###'] };
      function digits(s, x, y, col) { for (var k = 0; k < s.length; k++) { var d = DIG[s[k]]; if (d) spr(x + k * 4, y, d, { '#': col }); } }
      /* 전광판: 실린 칸 / 칸 수와 칸마다 등(8칸을 넘으면 초록: 한 칸 값이 크게 뛴다). 돌진 경고 때는 빨갛게 깜빡인다 */
      function board() {
        var x = 118, y = 9, n = loadedN(), max = V.n, warn = standing() && ti.rush === 'warn' && Math.floor(T * 8) % 2;
        px(x + 26, 6, 1, 3, '#3e424a'); px(x + 29, 6, 1, 3, '#3e424a');
        px(x - 1, y - 1, 62, 17, OL); px(x, y, 60, 15, warn ? '#3a0c0c' : '#101114'); px(x, y, 60, 1, '#26272c');
        var ns = String(n), ms = String(max), cx = x + 3;
        digits(ns, cx, y + 3, warn ? '#ff4a3a' : '#ffd23a'); cx += ns.length * 4;
        spr(cx, y + 3, ['..#', '..#', '.#.', '#..', '#..'], { '#': '#8a7a3a' }); cx += 4; digits(ms, cx, y + 3, '#8a7a3a');
        for (var k = 0; k < max; k++) px(x + 22 + k * 3, y + 4, 2, 4, k < n ? (k >= 8 ? '#7ed492' : '#ffd23a') : '#2a2b30');
        var bonus = max > 1 ? Math.min(1, Math.max(0, n - 1) / (max - 1)) : 0;
        px(x + 3, y + 11, 54, 2, '#2a2b30'); px(x + 3, y + 11, Math.round(54 * bonus), 2, '#7ed492');
        if (SKY[V.sky].dark > 0.1) K.glow(x + 30, y + 7, 24, 0.12, '255,210,90');
      }
      function signal(green) {
        px(4, 44, 2, 30, '#3a3c44'); px(2, 34, 6, 11, OL); px(3, 35, 4, 4, green ? '#2a1a1a' : '#ff3b2b'); px(3, 40, 4, 4, green ? '#5aff7a' : '#1f3a24');
        K.glow(5, green ? 42 : 37, 8, V.sky === 1 ? 0.55 : 0.28, green ? '90,255,120' : '255,60,40');
      }
      function lamps() {
        var night = SKY[V.sky].dark > 0.1;
        for (var x = 22; x < W; x += 46) { px(x - 1, 6, 1, 3, '#3a3c44'); px(x - 3, 9, 7, 2, '#2a2c32'); px(x - 2, 11, 5, 1, night ? '#fff2b0' : '#c8c4a8'); if (night) { K.glow(x, 14, 28, 0.2); K.glow(x, PLAT + 8, 24, 0.13); } }
      }
      function bogie(x, phase) {
        x = Math.round(x); var sp = Math.floor(phase) % 2;
        px(x - 1, RAIL - 7, 11, 3, OL); px(x, RAIL - 6, 9, 1, '#4a4e58');
        for (var k = 0; k < 2; k++) { var wx = x + k * 5; px(wx, RAIL - 4, 4, 4, OL); px(wx + 1, RAIL - 3, 2, 2, '#5a5e68'); px(wx + (sp ? 1 : 2), RAIL - 3, 1, 1, '#9aa0aa'); }
      }
      /* 기관차(왼쪽이 앞): 둥근 지붕의 운전실 · 몸통 · 난간 · 통풍구 · 경고 줄무늬 · 굴뚝 · 전조등 · 번호판 · 경적 나팔(개조할수록 늘어난다) */
      function loco(x, phase, head) {
        x = Math.round(x); var Y = '#f0b400', Yl = '#ffd95a', Yd = '#c08a00', Yx = '#8a6200', t = 70, k;
        px(x + 2, t, 9, 1, OL); px(x + 1, t + 1, 11, 1, OL); px(x, t + 2, 13, 20, OL);
        px(x + 2, t + 1, 8, 1, Yl); px(x + 1, t + 2, 11, 19, Y); px(x + 1, t + 2, 11, 1, Yl); px(x + 1, t + 2, 1, 18, Yl); px(x + 1, t + 17, 11, 4, Yd);
        px(x + 1, t + 4, 3, 6, OL); px(x + 1, t + 5, 2, 4, '#26303c'); px(x + 1, t + 5, 1, 1, '#8ab4d4');
        px(x + 5, t + 4, 6, 6, OL); px(x + 6, t + 5, 4, 4, '#26303c'); px(x + 6, t + 5, 2, 1, '#8ab4d4');
        if (SKY[V.sky].dark > 0.1) { px(x + 6, t + 6, 4, 3, '#ffe39a'); K.glow(x + 8, t + 8, 8, 0.25, '255,220,140'); }
        px(x + 4, t + 11, 1, 6, Yx); px(x + 8, t + 12, 4, 3, '#f1f0e6'); px(x + 9, t + 13, 1, 1, OL); px(x + 10, t + 13, 1, 1, OL);
        for (k = 0; k <= up('horn'); k++) { px(x + 3 + k * 4, t - 2, 3, 2, OL); px(x + 4 + k * 4, t - 2, 1, 1, '#c8ccd4'); px(x + 3 + k * 4, t - 3, 1, 1, OL); }
        var bx = x + 12, bw = LOCO_W - 12;
        px(bx, t + 6, bw, 16, OL); px(bx + 1, t + 5, bw - 2, 1, OL);
        px(bx, t + 7, bw - 1, 14, Y); px(bx + 1, t + 6, bw - 3, 1, Yl); px(bx, t + 17, bw - 1, 4, Yd);
        for (k = 0; k < 4; k++) { px(bx + 2 + k * 4, t + 9, 2, 6, Yx); px(bx + 2 + k * 4, t + 9, 2, 1, Yd); }
        for (k = 0; k < bw; k += 3) px(bx + k, t + 5, 1, 1, '#c8ccd4'); px(bx, t + 4, bw - 1, 1, '#9aa0aa');
        px(bx + 11, t + 1, 3, 5, OL); px(bx + 12, t + 2, 1, 3, '#5a5e68');
        for (k = 0; k < LOCO_W - 1; k += 4) { px(x + k, t + 18, 2, 2, OL); px(x + k + 2, t + 18, 2, 2, Y); }
        px(x - 1, t + 21, LOCO_W + 1, 2, OL); px(x, t + 21, LOCO_W - 1, 1, '#3a3d46');
        px(x - 2, t + 12, 2, 3, OL); px(x - 1, t + 13, 1, 1, '#fff6c8');
        if (head) K.glow(x - 2, t + 13, 18, SKY[V.sky].dark > 0.1 ? 0.55 : 0.22, '255,240,180');
        px(x - 2, t + 19, 2, 2, OL);
        bogie(x + 3, phase); bogie(x + LOCO_W - 13, phase);
      }
      var CRATE = ['#a8764a', '#9a6a40', '#b4824e'], BOX = ['#2f6aa0', '#c86a2a', '#2f7a4a', '#a83a3a', '#5a4a8a'];
      /* 화차(평판). load 면 등급에 맞는 화물(나무 상자 · 곡물 자루 · 탱크 · 컨테이너 · 냉동 컨테이너) */
      function car(x, load, gr, s, at, phase) {
        x = Math.round(x); var d = DECK, k;
        if (x > W + 2 || x < -CW - 4) return;
        px(x, d, CW, 3, OL); px(x + 1, d, CW - 2, 1, '#7a5a3a'); px(x + 1, d + 1, CW - 2, 1, '#4a3424');
        for (k = 2; k < CW - 1; k += 4) px(x + k, d, 1, 1, '#5a4030');
        if (up('coupler')) { px(x - 2, d, 3, 3, OL); px(x - 1, d + 1, 1, 1, '#c8483a'); } else px(x - 1, d + 1, 1, 1, OL);      // 연결기(튼튼하면 굵은 빨간 고리)
        if (CW >= 11) bogie(x + 1, phase); else { var sp2 = Math.floor(phase) % 2; px(x, RAIL - 7, CW, 3, OL); px(x + 1, RAIL - 6, CW - 2, 1, '#4a4e58'); [x + 1, x + CW - 5].forEach(function (wx) { px(wx, RAIL - 4, 4, 4, OL); px(wx + 1, RAIL - 3, 2, 2, '#5a5e68'); px(wx + (sp2 ? 1 : 2), RAIL - 3, 1, 1, '#9aa0aa'); }); }
        if (!load) { px(x + 2, d - 1, 1, 1, '#8a8f99'); px(x + CW - 3, d - 1, 1, 1, '#8a8f99'); return; }
        var drop = Math.max(0, 1 - (T - (at || -9)) / 0.18), y0 = d - Math.round(drop * 3);
        if (gr === 0) {
          var cwn = CW >= 11 ? 3 : 2;      // 좁은 화차는 상자 둘을 쌓는다
          for (k = 0; k < cwn; k++) { var bw = cwn === 3 ? 7 : CW, cx = cwn === 3 ? x + (k < 2 ? k * 5 : 3) : x, cy = y0 - (cwn === 3 ? (k < 2 ? 6 : 12) : 6 + k * 6), col = CRATE[(s + k) % 3];
            px(cx, cy, bw, 6, OL); px(cx + 1, cy + 1, bw - 2, 4, col); px(cx + 1, cy + 1, bw - 2, 1, mix(col, '#ffffff', 0.25)); px(cx + 1, cy + 3, bw - 2, 1, mix(col, '#000000', 0.25)); px(cx + (bw >> 1), cy + 1, 1, 4, mix(col, '#000000', 0.2)); }
        } else if (gr === 1) {
          (CW >= 11 ? [[0, -5], [4, -5], [7, -5], [2, -9], [5, -9]] : [[0, -5], [CW - 5, -5], [(CW - 5) >> 1, -9]]).forEach(function (p, j) { var sx = x + p[0], sy = y0 + p[1]; px(sx, sy + 1, 5, 4, OL); px(sx + 1, sy, 3, 1, OL); px(sx + 1, sy + 1, 3, 3, '#d8c08a'); px(sx + 1, sy + 1, 3, 1, '#ecd8a8'); px(sx + 2, sy + 2, 1, 1, j % 2 ? '#a8905a' : '#c8483a'); });
        } else if (gr === 2) {
          px(x + 1, y0 - 12, CW - 2, 12, OL); px(x + 2, y0 - 11, 1, 10, '#6a6e78'); px(x + CW - 3, y0 - 11, 1, 10, '#6a6e78');
          px(x + 3, y0 - 10, CW - 6, 8, '#d8dce2'); px(x + 3, y0 - 10, CW - 6, 2, '#f2f4f6'); px(x + 3, y0 - 4, CW - 6, 2, '#a8acb4');
          px(x + (CW >> 1) - 1, y0 - 7, 2, 2, '#e8762a'); px(x + (CW >> 1) - 1, y0 - 13, 2, 1, OL);
        } else {
          var reefer = gr === 4, col2 = reefer ? '#e6ecf0' : BOX[s % 5];
          px(x, y0 - 13, CW, 13, OL); px(x + 1, y0 - 12, CW - 2, 11, col2); px(x + 1, y0 - 12, CW - 2, 1, mix(col2, '#ffffff', 0.35)); px(x + 1, y0 - 2, CW - 2, 1, mix(col2, '#000000', 0.3));
          for (k = 2; k < CW - 4; k += 2) px(x + k, y0 - 11, 1, 9, mix(col2, '#000000', 0.18));
          px(x + CW - 4, y0 - 11, 1, 9, mix(col2, '#000000', 0.35)); px(x + CW - 3, y0 - 9, 1, 5, '#c8ccd4');
          if (reefer) { px(x + 1, y0 - 7, CW - 5, 2, '#3f78ac'); px(x + 2, y0 - 11, Math.min(3, CW - 6), 3, '#8a9098'); px(x + 3, y0 - 10, 1, 1, Math.floor(T * 3 + s) % 2 ? '#5aff7a' : '#1f3a24'); }
          else px(x + 2, y0 - 8, Math.min(4, CW - 6), 2, 'rgba(255,255,255,.6)');
        }
      }
      function cargoCol(gr, k) { return gr === 0 ? CRATE[k % 3] : gr === 1 ? '#d8c08a' : gr === 2 ? '#d8dce2' : gr === 4 ? '#e6ecf0' : BOX[k % 5]; }
      function pile() {
        var x = PILE_X, gr = gradeV();
        px(x - 1, FOOT - 1, 26, 2, 'rgba(0,0,0,.35)');
        for (var k = 0; k < 4; k++) { var cx = x + (k % 2) * 12, cy = FOOT - 10 - Math.floor(k / 2) * 9, col = cargoCol(gr, k);
          px(cx, cy, 11, 9, OL); px(cx + 1, cy + 1, 9, 7, col); px(cx + 1, cy + 1, 9, 1, mix(col, '#ffffff', 0.3)); px(cx + 1, cy + 7, 9, 1, mix(col, '#000000', 0.25));
          for (var j = 3; j < 10; j += 3) px(cx + j, cy + 2, 1, 5, mix(col, '#000000', 0.18)); }
      }
      /* 지게차(옆모습, 왼쪽을 볼 때 기준으로 그리고 오른쪽을 보면 뒤집는다): 마스트 · 포크 · 노란 차체 · 평형추 · 인부 · 보호틀 · 경광등 */
      function forklift(f) {
        var X = Math.round(f.x), face = f.face || -1, B = FOOT, L = Math.round(f.lift * (B - 1 - DECK)), night = SKY[V.sky].dark > 0.1, k;
        function q(lx, y, w, h, c) { px(face < 0 ? X + lx : X + 23 - lx - w, y, w, h, c); }
        var Y = '#f0a818', Yl = '#ffcc4a', Yd = '#b87a10', Gr = '#3a3d46', Gl = '#6a6e78';
        shadow(K, face < 0 ? X - 1 : X + 2, B, 21);
        var top = B - 24, inner = Math.max(0, L - 4);
        q(0, top, 2, 22, Gr); q(0, top, 1, 22, Gl);
        if (inner) { q(1, top - inner, 1, inner + 2, Gl); q(0, top - inner, 2, 1, Gr); }
        q(0, top + 3, 2, 1, '#2a2c32'); q(0, top + 12, 2, 1, '#2a2c32'); q(2, top + 2, 1, 1, night ? '#fff6c8' : '#d8d4b8');
        var fy = B - 2 - L;
        q(-2, fy - 6, 2, 7, '#2a2c32'); q(-1, fy - 6, 1, 7, '#565a64');
        q(-10, fy, 9, 1, '#8a8f99'); q(-10, fy + 1, 9, 1, '#4a4e58'); q(-10, fy, 1, 1, '#b8bcc4');
        if (f.carry) { var col = cargoCol(gradeV(), 1); q(-10, fy - 8, 8, 8, OL); q(-9, fy - 7, 6, 6, col); q(-9, fy - 7, 6, 1, mix(col, '#ffffff', 0.3)); q(-9, fy - 2, 6, 1, mix(col, '#000000', 0.25)); q(-6, fy - 7, 1, 5, mix(col, '#000000', 0.2)); }
        q(5, B - 22, 11, 1, Gr); q(5, B - 21, 11, 1, '#565a64'); q(5, B - 21, 1, 4, Gr); q(6, B - 17, 1, 5, Gr); q(15, B - 21, 1, 9, Gr);
        var busy = f.moving || f.lift > 0.05;
        if (busy && Math.floor(T * 6) % 2) { q(10, B - 24, 2, 2, '#ffb43a'); K.glow(face < 0 ? X + 11 : X + 12, B - 23, 6, 0.35, '255,180,60'); } else q(10, B - 24, 2, 2, '#a86a1a');
        q(9, B - 19, 4, 1, '#ff8a2a'); q(8, B - 18, 6, 2, '#ff8a2a'); q(9, B - 16, 4, 2, '#f1c9a0'); q(9, B - 16, 1, 1, OL);
        q(9, B - 14, 5, 4, '#e8762a'); q(10, B - 13, 1, 3, '#ffe27a'); q(7, B - 13, 2, 1, '#f1c9a0');
        q(6, B - 15, 1, 4, Gr); q(5, B - 15, 3, 1, Gr); q(13, B - 15, 2, 5, '#2a2c32');
        q(3, B - 10, 17, 6, OL); q(4, B - 10, 15, 5, Y); q(4, B - 10, 15, 1, Yl); q(4, B - 6, 15, 1, Yd);
        q(15, B - 13, 5, 4, OL); q(16, B - 13, 3, 1, OL); q(16, B - 12, 3, 3, Y); q(16, B - 12, 3, 1, Yl); q(19, B - 11, 1, 5, OL);
        q(16, B - 9, 3, 1, Yd); for (k = 0; k < 3; k++) q(5 + k * 3, B - 8, 2, 1, Yd); q(3, B - 8, 1, 2, '#c8483a');
        var sp = f.moving ? Math.floor(T * 10) % 2 : 0;
        q(3, B - 6, 6, 6, OL); q(4, B - 5, 4, 4, '#2c2d32'); q(5, B - 4, 2, 2, '#8a8f99'); q(sp ? 5 : 6, B - 4, 1, 1, '#c8ccd4');
        q(14, B - 5, 5, 5, OL); q(15, B - 4, 3, 3, '#2c2d32'); q(16, B - 3, 1, 1, '#8a8f99');
        q(2, B - 7, 8, 1, Yd); q(13, B - 6, 7, 1, Yd);
        if (night) K.glow(face < 0 ? X - 2 : X + 25, top + 3, 12, 0.3, '255,230,160');
      }
      /* 터널: 무리가 여기서 나온다. 입구 위 판에 남은 거리를 적는다(돌진 경고 때는 빨간 "!!!") */
      function tunnel() {
        var x = TUN, top = 58, y;
        for (y = top + 6; y < RAIL + 1; y++) { g.fillStyle = mix('#0c0b10', '#1c1a22', (y - top) / 40); g.fillRect(x + 3, y, W - x, 1); }
        px(x, top, 3, RAIL - top, '#4a4c54'); px(x + 1, top, 1, RAIL - top, '#5c5f68'); px(x, top, W - x, 6, '#3e4048'); px(x, top, W - x, 1, '#5c5f68'); px(x + 3, top + 6, W - x, 1, '#1a191f');
        for (var k = 0; k < 3; k++) px(x + 4 + k * 4, top + 2, 2, 2, '#2c2e35');
        var on = standing(), n = on ? Math.max(0, Math.round(ti.near * 100)) : 0, close = on && ti.near < 0.4, col = close && Math.floor(T * 6) % 2 ? '#ff4a3a' : '#ffd23a';
        var sx = W - 14;
        px(sx - 1, top - 9, 13, 9, OL); px(sx, top - 8, 11, 7, '#2a1c16'); if (on) digits(String(Math.min(99, n)), sx + 1 + (n < 10 ? 2 : 0), top - 7, col);
        if (on && ti.rush === 'warn' && Math.floor(T * 8) % 2) { px(sx - 1, top - 9, 13, 9, '#ff3b2b'); spr(sx + 3, top - 7, ['#.#.#', '#.#.#', '#.#.#', '.....', '#.#.#'], { '#': '#fff6c8' }); }
        px(sx + 3, top - 1, 1, 1, OL); px(sx + 7, top - 1, 1, 1, OL);
      }
      function fence(front) {
        var lv = up('fence'); if (!lv) return;
        var x = FENCE_X, k, j;
        for (k = 0; k < 2; k++) { px(x + k * 9, RAIL - 6 - lv * 2, 1, 6 + lv * 2, '#5a4030'); px(x + k * 9, RAIL - 6 - lv * 2, 1, 1, '#7a5a40'); }
        for (k = 0; k < lv; k++) { var y = RAIL - 3 - k * 2; for (j = 0; j < 11; j++) if ((j + k) % 3) px(x - 1 + j, y + ((j + k) % 2), 1, 1, j % 4 ? '#8a8f99' : '#c8ccd4'); if (front) px(x + 2 + (k % 2) * 4, y - 1, 1, 1, '#c8ccd4'); }
      }
      function horde() {
        if (!standing() || !V.zs) return;
        var run = ti.rush === 'run';
        for (var k = V.zs.length - 1; k >= 0; k--) {
          var z = V.zs[k], zx = Math.round(z.x);
          if (zx > W + 2) continue;
          var lean = z.step && !run ? -1 : 0, fr = run ? Math.floor(T * 12 + k) % 2 : z.step ? 1 : 0;
          var y = RAIL - 12 + (z.step ? 0 : (Math.floor(T * 2 + k) % 3 === 0 ? 1 : 0)), dark = zx > TUN + 1;
          var pal = dark ? { g: '#18161e', r: '#ff3b2b', k: '#18161e', t: '#121016', p: '#121016' } : zomPal(k, V.hit > 0.4, k === 3);
          var sway = z.back ? Math.round(Math.sin(T * 30 + k)) : snagged(zx) ? Math.round(Math.sin(T * 18 + k * 2)) : 0, f = ZOM[fr];
          spr(zx + lean + sway, y, f.slice(0, 8), pal, true); spr(zx, y + 8, f.slice(8), pal, true);
          if (!dark && !z.step && Math.floor(T * 1.3 + k) % 3 === 0) px(zx - 1, y + 6, 2, 1, pal.g);
          if (dark && k % 2 === 0) K.glow(zx + 3, y + 2, 3, 0.18, '255,50,40');
          if (!dark) { shadow(K, zx, RAIL, 6); if ((run || z.step) && Math.floor(T * 8 + k) % 4 === 0) px(zx + 5, RAIL - 1, 2, 1, 'rgba(200,180,150,.6)'); }
        }
      }
      /* 승강장 뒤쪽 줄: 의자 · 놓고 간 봉투 · 자판기 · 쓰레기통 · 시간표 · 바닥 얼룩 · 날씨 · 바람에 굴러가는 신문지 */
      function platformLife() {
        var night = SKY[V.sky].dark > 0.1, y0 = 116, k, x;
        px(44, 121, 5, 1, '#7a786f'); px(47, 122, 3, 1, '#7a786f'); px(118, 112, 1, 3, '#76746c'); px(119, 114, 2, 1, '#76746c'); px(138, 123, 1, 1, '#5a5852'); px(76, 125, 1, 1, '#5a5852');
        x = 52; px(x, y0 - 6, 22, 2, OL); px(x + 1, y0 - 6, 20, 1, '#3f78ac'); px(x, y0 - 4, 22, 1, '#2c5a86'); px(x + 2, y0 - 3, 1, 3, OL); px(x + 19, y0 - 3, 1, 3, OL); px(x, y0 - 10, 22, 1, OL); px(x + 1, y0 - 9, 20, 3, '#3f78ac'); px(x + 1, y0 - 9, 20, 1, '#5a92c4');
        shadow(K, x, y0, 22); px(x + 4, y0 - 8, 4, 2, '#c8b48a'); px(x + 4, y0 - 8, 4, 1, '#e0cfa4');
        x = 98; var on = !night || Math.floor(T * 3) % 23;
        px(x, y0 - 17, 11, 17, OL); px(x + 1, y0 - 16, 9, 15, '#b83a34'); px(x + 1, y0 - 16, 9, 1, '#d85a4a');
        px(x + 2, y0 - 14, 7, 7, on ? '#cfe6f2' : '#3a4048'); for (k = 0; k < 3; k++) px(x + 3 + k * 2, y0 - 13 + (k % 2) * 3, 1, 2, ['#e8a23a', '#3f78ac', '#7ed492'][k]);
        px(x + 2, y0 - 5, 4, 2, '#1c1d22'); px(x + 7, y0 - 6, 1, 3, '#ffd23a'); shadow(K, x, y0, 11); if (night && on) K.glow(x + 5, y0 - 9, 14, 0.3, '190,230,255');
        x = 116; px(x, y0 - 7, 6, 7, OL); px(x + 1, y0 - 6, 4, 6, '#4a5a4a'); px(x, y0 - 8, 6, 1, '#5a6a5a'); px(x + 1, y0 - 9, 2, 1, '#e8e4d8'); shadow(K, x, y0, 6);
        x = 30; px(x + 3, y0 - 18, 1, 18, '#3a3c44'); px(x, y0 - 22, 8, 7, OL); px(x + 1, y0 - 21, 6, 5, '#e8e4d8'); for (k = 0; k < 3; k++) px(x + 2, y0 - 20 + k * 2, k === 1 ? 3 : 4, 1, '#5a5e68');
        if (V.sky === 3) [[40, 124, 12], [86, 119, 9], [128, 127, 10]].forEach(function (p, j) {
          px(p[0], p[1], p[2], 2, 'rgba(70,90,120,.55)'); px(p[0] + 1, p[1], p[2] - 2, 1, 'rgba(160,180,210,.35)');
          var r = (T * 1.6 + j * 0.7) % 1; px(p[0] + p[2] / 2 - r * 4, p[1], Math.max(1, r * 8), 1, 'rgba(220,230,255,' + (0.6 * (1 - r)).toFixed(2) + ')');
        });
        if (V.sky === 4) { px(52, y0 - 11, 22, 1, '#f2f4f8'); px(98, y0 - 18, 11, 1, '#f2f4f8'); for (k = 0; k < 18; k++) px(hash(k, 51) % W, 106 + hash(k, 52) % 24, 2, 1, '#e6eaf0'); }
        var nw = V.paper; if (nw) { var f2 = Math.floor(nw.t * 6) % 3; spr(nw.x, nw.y - (f2 === 1 ? 2 : 0), [['###', '#.#'], ['.##', '##.'], ['##.', '.##']][f2], { '#': '#e8e4d8' }); }
      }
      function figures() {
        var night = SKY[V.sky].dark > 0.1;
        V.people.forEach(function (q) {
          var pal = manPal(['#3f78ac', '#c8483a', '#5a6a3a', '#6a5a3a', '#e8a23a', '#4a4a50'][q.k % 6], ['#6a7a8a', '#a8845a', '#4c6a8a', '#8a4a4a', '#5a5a7a', '#8a8a6a'][q.k % 6]);
          if (q.seat) { var nod = Math.floor(T * 0.6) % 5 === 0 ? 1 : 0; spr(q.x, 101 + nod, ['.yyyy.', 'yyyyyy', '.ssss.', '.s.se.', 'vvvvvv', 'vvvvvv', 'pppppp', '.p..p.'], pal); if (nod) { px(q.x + 6, 98, 1, 1, '#c8ccd4'); px(q.x + 8, 96, 1, 1, '#c8ccd4'); } return; }
          var mv = q.walk || q.moving, fr = mv ? (Math.floor(q.t * (q.run ? 12 : q.back ? 4 : 6)) % 2 ? MAN.w1 : MAN.w2) : q.lvl >= 1 ? MAN.dn : (Math.floor(q.t * 0.7) % 4 === 0 ? MAN.up : MAN.dn);
          var shake = q.lvl >= 2 && !mv ? (Math.floor(T * 14 + q.k) % 2) : 0, hop = q.run && Math.floor(q.t * 12) % 2 ? 1 : 0;
          spr(q.x + shake, FOOT - 12 - hop, fr, pal, q.face < 0); shadow(K, q.x, FOOT, 6);
          if (q.lvl >= 2 && !q.walk) px(q.x + (q.face > 0 ? 6 : -1), FOOT - 7, 1, 2, pal.s);
          if (q.alertT > 0 || (q.lvl >= 3 && Math.floor(T * 4 + q.k) % 2)) { var bx = q.x + 1, by = FOOT - 21 - (q.alertT > 0.9 ? 1 : 0); px(bx + 1, by, 3, 7, '#fff6e0'); px(bx, by + 1, 5, 5, '#fff6e0'); px(bx + 1, by + 7, 1, 1, '#fff6e0'); px(bx + 2, by + 1, 1, 3, '#e03a2a'); px(bx + 2, by + 5, 1, 1, '#e03a2a'); }
          if (q.bag) { px(q.x + (q.face > 0 ? 6 : -3), FOOT - 6, 3, 4, OL); px(q.x + (q.face > 0 ? 6 : -3) + 1, FOOT - 5, 1, 2, '#c89a5a'); }
        });
        if (up('autosig') > 0) {
          var sx = 12, upf = V.flags && Math.floor(V.flagT * 4) % 2 === 0;
          spr(sx, FOOT - 12, upf ? MAN.up : MAN.dn, manPal('#2a3a6a', '#2a3a6a')); shadow(K, sx, FOOT, 6);
          px(sx + 5, FOOT - (upf ? 18 : 10), 1, 8, '#c8ccd4'); px(sx + 6, FOOT - (upf ? 18 : 10), 4, 3, V.flags ? '#5aff7a' : '#ff3b2b');
        }
        if (V.dog && V.dog.v === 0) { var bk = Math.floor(T * 5) % 2; spr(V.dog.x, FOOT - 5 - bk, ['....##', '#####.', '.####.', '.#..#.'], { '#': '#a8845a' }); if (bk) { px(V.dog.x + 7, FOOT - 7, 1, 1, '#fff6e0'); px(V.dog.x + 9, FOOT - 8, 1, 1, '#fff6e0'); px(V.dog.x + 9, FOOT - 6, 1, 1, '#fff6e0'); } }
        else if (V.dog) { var dx = Math.round(V.dog.x), df = Math.floor(V.dog.t * 10) % 2; spr(dx, FOOT - 5, df ? ['....##', '#####.', '.####.', '.#..#.'] : ['....##', '#####.', '.####.', '#....#'], { '#': '#a8845a' }, V.dog.v < 0); }
        if (night) for (var x = 22; x < W; x += 46) K.glow(x, FOOT - 4, 18, 0.08);
      }
      function birds() {
        V.birds.forEach(function (b) { spr(b.x, b.y - 2, b.st === 'sit' ? (Math.floor(b.t * 1.3) % 5 === 0 ? ['.#.', '###'] : ['##.', '###']) : (Math.floor(b.t * 10) % 2 ? ['#.#', '.#.'] : ['...', '###']), { '#': '#8a8f99' }); });
      }
      function pillars() { for (var x = 1; x < W; x += 91) { px(x, 6, 3, PLAT - 2, '#3a3d45'); px(x + 1, 6, 1, PLAT - 2, '#565b66'); px(x - 1, PLAT + 2, 5, 2, '#2a2c32'); } }
      function weather() {
        var s = V.sky, k;
        if (s === 3) { g.fillStyle = 'rgba(180,200,230,.5)'; for (k = 0; k < 46; k++) { var x = (hash(k, 11) % W + T * 40) % W, y = (hash(k, 12) % H + T * 160) % H; if (y > 6) g.fillRect(Math.round(x), Math.round(y), 1, 3); } if (V.flash > 0) { g.fillStyle = 'rgba(230,240,255,' + (V.flash * 1.4).toFixed(2) + ')'; g.fillRect(0, 7, W, 67); } }
        if (s === 4) { g.fillStyle = 'rgba(255,255,255,.85)'; for (k = 0; k < 40; k++) { var sx = (hash(k, 13) % W + Math.sin(T + k) * 6 + T * 6) % W, sy = (hash(k, 14) % H + T * 18) % H; if (sy > 6) g.fillRect(Math.round(sx), Math.round(sy), 1, 1); } }
        if (SKY[s].dark) { g.fillStyle = 'rgba(10,14,30,' + SKY[s].dark + ')'; g.fillRect(0, 0, W, H); }
      }
      function draw() {
        var sh = V.shake > 0 ? Math.round(Math.sin(T * 60)) : 0, gr = gradeV(), running = ti && ti.running;
        g.save(); g.translate(sh, 0);
        g.drawImage(backdrop(), 0, 0); skyLive(); lamps(); board(); signal(V.mode === 'leave' || !!V.flags);
        tunnel();
        if (V.cut) { var cx = V.cut.x; for (var c = 0; c < V.cut.n; c++) car(cx + c * (CW + GAP), c < V.cut.loaded, gr, c, -9, 0); for (var z = 0; z < Math.min(7, V.cut.n * 2); z++) spr(cx + 1 + z * 5, DECK - 18 + (z % 2) * 3 - Math.min(5, V.cut.t * 8), ZOM[Math.floor(T * 5 + z) % 2], zomPal(z), true); }
        if (running && V.mode !== 'gap') {
          var phase = V.mode === 'leave' ? V.leave.t * 14 : V.mode === 'arrive' ? T * 8 : 0, n = V.mode === 'leave' ? V.leave.n : V.n, ld = V.mode === 'leave' ? V.leave.loaded : V.mode === 'stand' ? ti.cars : 0;
          loco(V.x, phase, true);
          for (var k = 0; k < n; k++) car(carX(k), k < ld, gr, (V.seed * 13 + k * 7) % 97, V.loadAt[k], phase);
          if (standing()) { fence(false); horde(); fence(true); }
        } else fence(false);
        if (V.wave) { var r = V.wave.t * 160, a = Math.max(0, 1 - V.wave.t / 0.9), ox = Math.max(2, V.x + 30); g.strokeStyle = 'rgba(255,240,180,' + a.toFixed(2) + ')'; g.lineWidth = 1; for (var w = 0; w < 3; w++) { var rr = r - w * 12; if (rr > 0) { g.beginPath(); g.arc(ox, 80, rr, -0.9, 0.9); g.stroke(); } } }
        V.steam.forEach(function (q) { var a2 = Math.max(0, 1 - q.t / q.life); g.fillStyle = 'rgba(232,232,238,' + (a2 * 0.75).toFixed(2) + ')'; var s = 2 + Math.round(q.t * 6); g.fillRect(Math.round(q.x), Math.round(q.y), s, s); });
        pillars(); birds(); platformLife(); pile(); figures(); forklift(V.fork);
        V.parts.forEach(function (q) { px(q.x, q.y, 1, 1, q.c); });
        weather();
        danger(K, standing() ? Math.max(0, 1 - ti.near / 0.35) : 0);
        g.restore();
      }
      K.tap = function (x, y) { if (host.tap) host.tap(x, y); };
      if (!hostFmt) hostFmt = host.fmt;
      function frame(dt, state) { GS = state; sync(); vtick(dt); draw(); }
      /* ---------- 구매 줄 그림(46×30): 그 줄이 무엇이고 지금 어디까지 왔는지(1~3구역 줄과 같은 꼴) ---------- */
      function bg(c) { px(0, 0, 46, 30, c || '#24232e'); }
      function rail() { px(0, 26, 46, 4, '#3a3631'); px(0, 26, 46, 1, '#c8ccd4'); }
      function at(dx, dy, fn) { K.g.save(); K.g.translate(dx, dy); try { fn(); } finally { K.g.restore(); } }
      function lvDots(lv, max, col) { for (var k = 0; k < max; k++) px(44 - (max - k) * 4, 2, 3, 2, k < lv ? col || '#ffd23a' : '#4a4b55'); }
      var ICONS = {
        train: function () { var sk = SKY[V.sky]; bg(mix(sk.a, sk.b, 0.5)); rail(); at(9, -71, function () { loco(0, Math.floor(T * 4), false); }); spr(2, 10 - Math.floor(T * 3) % 4, ['.##', '###'], { '#': 'rgba(232,232,238,.7)' }); },
        'route-grade': function () { var lv = (GS.routes.grade || 0), g0 = Math.min(4, Math.floor(lv / 3)), g1 = Math.min(4, Math.floor((lv + 1) / 3)); bg(); px(0, 26, 46, 1, '#c8ccd4');
          at(4, -70, function () { car(0, true, g0, 2, -9, 0); car(26, true, g1, 4, -9, 0); }); spr(19, 14, ['#..', '##.', '###', '##.', '#..'], { '#': '#7ed492' }); },
        'route-crew': function () { bg(); var f = { x: 22, face: -1, lift: 0.08 + 0.06 * Math.sin(T * 3), carry: true, moving: true }; at(0, -97, function () { forklift(f); }); },
        fence: function () { bg(); px(0, 25, 46, 1, '#c8ccd4'); var lv = up('fence');
          for (var k = 0; k < Math.max(1, lv); k++) for (var j = 0; j < 30; j++) if ((j + k) % 3) px(8 + j, 22 - k * 3 + (j + k) % 2, 1, 1, lv ? (j % 4 ? '#8a8f99' : '#c8ccd4') : '#4a4b55');
          px(8, 8, 1, 17, '#7a5a40'); px(38, 8, 1, 17, '#7a5a40'); spr(28 + Math.round(Math.sin(T * 9)), 12, ZOM[Math.floor(T * 3) % 2], zomPal(1), true); lvDots(lv, 5); },
        horn: function () { bg(); var lv = up('horn'); for (var h = 0; h <= lv; h++) { px(8, 7 + h * 7, 4, 4, '#8a8f99'); px(12, 6 + h * 7, 6, 6, '#c8ccd4'); px(18, 5 + h * 7, 2, 8, '#e8ecf0'); }
          var a = (T * 1.6) % 1; K.g.strokeStyle = 'rgba(255,240,180,' + (1 - a).toFixed(2) + ')'; K.g.lineWidth = 1; K.g.beginPath(); K.g.arc(20, 14, 5 + a * 16, -0.8, 0.8); K.g.stroke(); lvDots(lv, 2); },
        coupler: function () { bg(); px(0, 26, 46, 1, '#c8ccd4'); var on = up('coupler') > 0; at(3, -70, function () { car(0, true, gradeV(), 1, -9, 0); car(27, true, gradeV(), 3, -9, 0); });
          px(16, 18, 13, 3, OL); px(17, 19, 11, 1, on ? '#c8483a' : '#6a6e78'); px(20, 17, 5, 5, OL); px(21, 18, 3, 3, on ? '#ff8a6a' : '#8a8f99'); },
        longplat: function () { bg(); px(0, 26, 46, 1, '#c8ccd4'); var lv = up('longplat'); at(-2, -70, function () { for (var k = 0; k < 4; k++) car(k * 13, k < 3, gradeV(), k, -9, 0); });
          px(38, 7, 5, 1, '#7ed492'); px(40, 5, 1, 5, '#7ed492'); lvDots(lv, 2, '#7ed492'); },
        autosig: function () { bg(); var upf = Math.floor(T * 2) % 2 === 0; spr(18, 14, upf ? MAN.up : MAN.dn, manPal('#2a3a6a', '#2a3a6a')); px(23, upf ? 7 : 15, 1, 8, '#c8ccd4'); px(24, upf ? 7 : 15, 5, 3, up('autosig') ? '#5aff7a' : '#ff3b2b'); px(0, 26, 46, 1, '#c8ccd4'); },
        yard: function () { bg(); px(0, 26, 46, 1, '#c8ccd4'); px(6, 8, 34, 18, '#4a4c54'); px(5, 6, 36, 3, '#3a3c44'); px(10, 12, 26, 14, '#1c1d22'); at(14, -73, function () { loco(0, 0, false); });
          var sp = Math.floor(T * 6) % 3; if (sp < 2) { px(34 + sp, 14, 1, 1, '#ffe27a'); px(33, 15 + sp, 1, 1, '#ff9a3a'); } spr(36, 2, ['.#.#', '..##', '.##.', '##..'], { '#': '#c8ccd4' }); },
        buoy: function () { bg('#2c3a5a'); for (var k = 0; k < 46; k += 6) px((k + Math.floor(T * 6)) % 46, 22 + (k % 12 ? 0 : 1), 3, 1, '#5a7aa8'); var bob = Math.round(Math.sin(T * 3));
          px(18, 10 + bob, 9, 10, OL); px(19, 11 + bob, 7, 3, '#e03a2a'); px(19, 14 + bob, 7, 3, '#f2f4f6'); px(19, 17 + bob, 7, 2, '#e03a2a'); px(22, 6 + bob, 1, 4, '#3a3c44'); if (Math.floor(T * 2) % 2) K.glow(22, 6 + bob, 5, 0.5, '255,220,120'); }
      };
      var ICON_IDS = Object.keys(ICONS);
      function icon(id, ctx, state) {
        if (!ICONS[id]) return;
        GS = state; ti = C.trainInfo(state); ctx.clearRect(0, 0, 46, 30); K.to(ctx); var keep = CW; CW = 12;
        try { ICONS[id](); } finally { K.to(null); CW = keep; }
      }
      return { draw: frame, event: event, horn: horn, tapped: tapped, icon: icon, ICON_IDS: ICON_IDS, idle: function (dt) { T += dt; }, V: function () { return V; } };
    }
    return { mine: mine, station: station };
  })();
  var zs1 = null, zs2 = null, zsRaf = 0, zsLast = 0, zsAcc = 0, zsPrev1 = null, zsPrev2 = null, zsIc = {};
  var ZS_FPS = 20;      /* 도트 장면은 초당 20장이면 충분하다. 60장으로 그리면 폰이 뜨거워진다 */
  var ZS_ROWS1 = ['scouts', 'garden', 'purifier', 'workshop'], ZS_ROWS2 = ['stall', 'porter', 'crier'];
  function zsKind(id) { return id === 'cache' ? 2 : id === 'store' ? 1 : 0; }
  /** 2배 고비까지 얼마나 찼는가: { tier 넘은 고비 수, frac 다음 고비까지 0~1 } */
  function zsMile(n) { var marks = C.MILESTONES || [10, 25, 50, 100], prev = 0, next = null; for (var i = 0; i < marks.length; i++) { if (n >= marks[i]) prev = marks[i]; else { next = marks[i]; break; } } return { tier: C.milestoneTier(n), frac: next === null ? 1 : (n - prev) / (next - prev) }; }
  function zsView1() {
    var kinds = [], ce = C.cacheExtra(state), i, counts = [], stage = [], frac = [], tier = [];
    for (i = 0; i < C.SWEEP_TILES; i++) kinds.push(zsKind(C.tileKind(state.sweepSeed, i, ce).id));
    ZS_ROWS1.forEach(function (id) { var n = state.buildings[id] || 0, m = zsMile(n); counts.push(n); stage.push(Math.min(3, m.tier)); tier.push(m.tier); frac.push(m.frac); });
    var auto = C.autoOn(state, 0);
    return { seed: state.sweepSeed, hood: state.sweeps + 1, mask: state.sweepMask, kinds: kinds, counts: counts, stage: stage, frac: frac, tier: tier,
      patrol: auto ? Math.max(1, Math.round(C.mods(state).patrol) || 1) : 0, on: auto, every: C.sweepInterval(state), patNext: auto ? C.patrolNext(state) : -1 };
  }
  function zsView2() {
    var r = C.priceRange(state), o = state.order, wi = 0, m = zsMile(state.stalls || 0);
    if (o) for (var i = 0; i < C.REGULARS.length; i++) if (C.REGULARS[i].id === o.who) wi = i;
    return { floor: r.floor, ceil: r.ceil, mean: r.mean, peakAt: C.peakPrice(state), step: C.PRICE_STEP, price: state.price, clock: state.priceClock, hist: state.priceHistory || [], streak: state.streak || 0,
      stalls: state.stalls || 0, porter: state.hands.porter || 0, crier: state.hands.crier || 0, broker: C.autoOn(state, 1), on: !!state.autoSell && C.autoEvents(state, 1), peak: !!state.sellPeak,
      goods: state.goods || 0, cap: C.goodsCap(state), stTier: m.tier, stFrac: m.frac, order: o ? { wi: wi, need: o.need, left: o.left, max: C.ORDER_SECONDS } : null };
  }
  /** 구매 줄 왼쪽의 그림판. 줄이 아직 없으면 null(다음에 다시 찾는다). 보이지 않으면 그리지 않는다. */
  function zsIcon(id) {
    var c = zsIc[id];
    if (!c) { var row = $('row-' + id); if (!row) return null; c = document.createElement('canvas'); c.className = 'row-ic'; c.width = 46; c.height = 30; c.setAttribute('aria-hidden', 'true'); row.classList.add('has-ic'); row.insertBefore(c, row.firstChild); zsIc[id] = c; }
    return c.offsetParent !== null ? c : null;
  }
  function zsIcons(src, ids) { ids.forEach(function (id, i) { var c = zsIcon(id); if (c) c.getContext('2d').drawImage(src, i * 46, 0, 46, 30, 0, 0, 46, 30); }); }
  /** 그림판이 화면 밖으로 밀려나 있는가(스크롤해서 안 보이면 그릴 필요가 없다). */
  var zsSlow = 0;
  function zsOff(cv) { var r = cv.getBoundingClientRect(); if (!(r.bottom < 0 || r.top > (window.innerHeight || 0))) return false; var now = Date.now(); if (now - zsSlow > 1000) { zsSlow = now; return false; } return true; }
  function zsLoop(now) {
    zsRaf = 0;
    var c1 = $('z1-cv'), c2 = $('z2-cv'), c3 = $('z3-cv'), c4 = $('platform'), v1 = !!c1 && c1.offsetParent !== null, v2 = !!c2 && c2.offsetParent !== null, v3 = !!c3 && c3.offsetParent !== null, v4 = !!c4 && c4.offsetParent !== null;
    var r4 = zsShown('rows-z3') || zsShown('ups-z3');      // 4구역 구매 줄(운영 · 개조)이 보이면 줄 그림도 움직인다
    if ((!v1 && !v2 && !v3 && !v4 && !r4) || document.hidden) return;      // 안 보이면 멈춘다(다시 보이면 render 가 깨운다)
    zsAcc += Math.min(0.25, Math.max(0, (now - zsLast) / 1000)); zsLast = now;
    if (zsAcc >= 1 / ZS_FPS) {
      var dt = Math.min(0.2, zsAcc); zsAcc = 0;
      try {
        if (v1 && !zs1) zs1 = ZS.town(c1, $('z1-fl'), { tap: function (i) { search(i >= 0 ? i : undefined); } });
        if (v2 && !zs2) zs2 = ZS.market(c2, $('z2-fl'), { sell: function () { $('sell').click(); }, fill: function () { var b = $('order-fill'); if (b && !$('order').hidden && !b.disabled) b.click(); else $('sell').click(); } });
        if (v3 && !zs3) zs3 = MS.mine(c3, $('z3-fl'), mineHost());
        if ((v4 || r4) && !zs4 && c4) zs4 = MS.station(c4, $('z4-fl'), { fmt: fmt, tap: function (x, y) { zs4Tap.x = x; zs4Tap.y = y; } });      // 누르기(칸 당기기)는 #platform 의 click 이 한다
        if (v1 && zsOff(c1)) v1 = false; if (v2 && zsOff(c2)) v2 = false; if (v3 && zsOff(c3)) v3 = false; if (v4 && zsOff(c4)) v4 = false;      /* 화면 밖이면 그리기만 건너뛴다(누르기 처리는 이미 붙어 있다) */
        if (v1) {
          var a = zsView1();
          if (zsPrev1) a.counts.forEach(function (n, i) { if (n > zsPrev1.counts[i]) zs1.built(i, a.tier[i] > zsPrev1.tier[i]); });
          if (zsPrev1 && a.patrol > zsPrev1.patrol) zs1.patrolUp(a.patrol);
          zsPrev1 = a; zs1.draw(dt, a); zsIcons(zs1.icon, ZS_ROWS1);
        }
        if (v2) {
          var m = zsView2();
          if (zsPrev2) { if (m.stalls > zsPrev2.stalls) zs2.bought(0); if (m.porter > zsPrev2.porter) zs2.bought(1); if (m.crier > zsPrev2.crier) zs2.bought(2); if (m.broker && !zsPrev2.broker) zs2.bought(3); }
          zsPrev2 = m; zs2.draw(dt, m); zsIcons(zs2.icon, ZS_ROWS2);
        }
        if (v4) zs4.draw(dt, state); else if (r4 && zs4) zs4.idle(dt);
        if (r4 && zs4) zs4.ICON_IDS.forEach(function (id) { var ic = zsIcon(id); if (ic) zs4.icon(id, ic.getContext('2d'), state); });
        if (v3) { zs3.draw(dt, state); ZS_ROWS3.forEach(function (id) { var ic = zsIcon(id); if (ic) zs3.icon(id, ic.getContext('2d'), state); }); }
      } catch (e) {
        /* 그림이 실패하면 왜 실패했는지 그림판 위에 작게 적는다(화면 한 장만 받아도 원인을 알 수 있게). 게임은 아래 단추로 계속된다 */
        try { var eb = $(v1 ? 'z1-fl' : v2 ? 'z2-fl' : v3 ? 'z3-fl' : 'z4-fl'); if (eb && !eb.getAttribute('data-err')) { eb.setAttribute('data-err', '1'); var es = document.createElement('i'); es.style.cssText = 'position:absolute;left:4px;right:4px;bottom:4px;font:11px/1.3 monospace;color:#ffd95a;background:rgba(0,0,0,.7);padding:3px;word-break:break-all'; es.textContent = '그림 오류: ' + String(e && e.message || e).slice(0, 140); eb.appendChild(es); } } catch (e2) { /* 알림조차 못 띄워도 게임은 계속된다 */ }
        window.ZONE7_SCENE_ERROR = String(e && e.stack || e); /* 그림이 없어도 아래 단추로 게임은 된다. 화면 테스트가 이 값을 본다 */ }
    }
    zsRaf = requestAnimationFrame(zsLoop);
  }
  function zsWake() { if (!zsRaf && typeof requestAnimationFrame === 'function') { zsLast = performance.now(); zsRaf = requestAnimationFrame(zsLoop); } }
  /* 3구역 광산 장면의 집(5.4.0). 1 · 2구역 장면과 같은 고리(zsLoop)에서 그린다. */
  var zs4 = null, zs4Tap = { x: 92, y: 110 };      // 5.6.0 4구역 승강장 장면
  function zsShown(id) { var e = $(id); return !!e && !e.hidden && e.offsetParent !== null; }
  var zs3 = null, ZS_ROWS3 = ['pick', 'miner', 'minecart', 'powder', 'wall', 'guard'];
  function mineEvents(list) { if (list && list.length) handleEvents(list); }
  function mineHost() {
    return { C: C, fmt: fmt,
      tap: function (x, y) { var evs = [], out = C.mineTap(state, x, y, evs); if (zs3) zs3.tapped(out); mineEvents(evs); if (out && out.ok) { if (out.kind === 'rock') sfx('gtap'); render(); } },
      blast: function () { var evs = [], r = C.mineBlast(state, evs); if (r.ok) { sfx('defense'); buzz(30); mineEvents(evs); render(); } else if (r.reason === 'cool') toast('발파 준비 중이에요'); },
      cheer: function () { var evs = [], r = C.mineCheer(state, evs); if (r.ok) { sfx('upgrade'); mineEvents(evs); render(); } else if (r.reason === 'cool') toast('독려 준비 중이에요'); },
      send: function () { var evs = [], r = C.mineSend(state, evs, 'hand'); if (r.ok) { sfx('sell'); mineEvents(evs); render(); } } };
  }
  /** 4·6·7구역의 사건 칸과 5구역의 밤샘 연구. */
  var ZEV_TEXT = {
    rail:  { lead: '급한 화물을 실어 달라는 무전이 왔어요.', now: '바로 받는다', boost: '단골로 만든다', what: '화물 값', done: '특별 화물을 실어 보냈다.', kept: '화물을 맡기는 단골이 생겼다.' },
    guard: { lead: '사람들이 다리 앞에 줄을 섰어요.', now: '통과시킨다', boost: '쉬어 가게 한다', what: '통행 물자', done: '행렬을 통과시켰다.', kept: '행렬이 초소 옆에서 쉬어 갔다. 소문이 난다.' },
    tower: { lead: '어딘가에서 무전이 들어왔어요.', now: '응답한다', boost: '', what: '', done: '무전에 응답했다.', kept: '' }
  };
  function wireZoneEvents() {
    C.ZONE_EVENTS.forEach(function (def) {
      def.choices.forEach(function (choice) {
        $('zev-' + def.id + '-' + choice).addEventListener('click', function () {
          var r = C.answerZoneEvent(state, def.id, choice, false), t = ZEV_TEXT[def.id];
          if (!r.ok) return;
          if (choice === 'boost') log(t.kept + ' ' + t.what + ' +' + Math.round(r.boost * 100) + '%.', 'good');
          else if (r.people) log(t.done + ' 생존자 ' + fmt(r.people) + '명이 왔다.', 'good');
          else log(t.done + ' 물자 ' + fmt(r.gain) + ' 확보.', 'good');
          sfx(choice === 'boost' ? 'perk' : 'route'); buzz(25); Store.save(); render();
        });
      });
    });
    C.PUSHES.forEach(function (def) {
      if (!$('push-' + def.id)) return;      // 7구역의 직접 방송 단추는 주파수 맞추기로 바뀌었다(3.1.0)
      $('push-' + def.id).addEventListener('click', function () {
        var r = C.pushZone(state, def.id);
        if (!r.ok) return;
        log(def.id === 'guard' ? '초소를 한 바퀴 돈다. ' + r.seconds + '초 동안 통행 물자가 ' + C.PUSH_MULT + '배다.' : '마이크를 잡았다. ' + r.seconds + '초 동안 생존자가 ' + C.PUSH_MULT + '배로 모인다.', 'good');
        sfx('signal'); buzz(25); Store.save(); render();
      });
    });
  }
  /*
   * ---------- 7구역: 주파수와 정착지(3.1.0) ----------
   * 주파수: 바늘은 0.1초마다 그려진다(frame). 띠 안에 있을 때 "지금 맞춘다"를 누르면 먼 무리가 온다.
   * 정착지: 건물 아홉을 3 × 3 으로 놓는다. 세로 줄이 한 줄기다. 아직 앞 건물을 짓지 않은 칸은 이름도 효과도 '???'.
   */
  function renderTune() {
    var rate = C.survivorRate(state), t = state.tune, cool = t.cool > 0, band = C.tuneBand(state), dial = $('t7-dial'), btn = $('t7-tune');
    $('t7-needle').style.left = (C.tunePos(state) * 100).toFixed(2) + '%';
    $('t7-band').style.left = ((t.band - band / 2) * 100).toFixed(1) + '%'; $('t7-band').style.width = (band * 100).toFixed(1) + '%';
    dial.classList.toggle('cool', cool || !(rate > 0));
    setText($('t7-freq'), (87.5 + C.tunePos(state) * 20.5).toFixed(1) + ' MHz');
    var autoT = C.mods(state).autotower > 0 && C.autoEvents(state, 6); setText($('t7-gain'), !(rate > 0) ? '' : (autoT ? '송신 기사 · ' : cool ? '' : '눌러서 맞추기 · ') + '+' + fmt(Math.floor(C.tuneGain(state) * (autoT ? C.TUNE_AUTO : 1))) + '명');
    btn.disabled = cool || !(rate > 0);
    setText(btn, !(rate > 0) ? '안테나를 먼저 세워요' : cool ? '다시 잡는 중 ' + Math.ceil(t.cool) + '초' : '주파수 맞추기');
    fill(btn, cool ? 1 - t.cool / C.TUNE_COOL : 0);
  }
  function wireTower() {
    wireCamp();
    $('t7-tune').addEventListener('click', function () {
      var r = C.tuneNow(state, Math.random), dial = $('t7-dial');
      if (!r.ok) return;
      dial.classList.remove('hit', 'miss'); void dial.offsetWidth; dial.classList.add(r.hit ? 'hit' : 'miss');
      if (r.hit) { if (campPopFn) campPopFn(22, 60, '+' + fmt(Math.floor(r.gain)) + '명', 'done'); log('주파수를 맞췄다. 먼 무리가 응답했다. 생존자 ' + fmt(Math.floor(r.gain)) + '명.', 'good'); sfx('answer'); buzz(25); }
      else { if (campPopFn) campPopFn(22, 60, '잡음뿐이에요', 'bad'); sfx('tab'); }
      Store.save(); render();
    });
  }
  /*
   * ---------- 4.3.0 7구역 정착지 그림을 다시 그렸다(184×128): 언덕의 세 단, 옆모습 ----------
   * 왜(해 보신 말씀): ① 위에서 본 밝은 풀밭 지도가 이 게임의 다른 화면(해 질 녘 옆모습)과 달라 "초등학생 작품 같다" ② 약점을 덧붙이다 보니 화면이 무거워졌다 ③ 밤은 어둡게 덮는 것이 아니라 밤이어야 한다.
   * 그림: 하늘과 먼 폐허 앞에 언덕의 세 단. 꼭대기에 송신탑, 왼쪽 아래에 문, 오른쪽에 통나무 벽. 가로 = 살림 · 혈청 · 방어, 세로(위에서 아래) = 줄의 차례.
   *   낮은 해 질 녘, 습격은 밤이다. 밤은 색 하나하나를 달빛 아래의 색으로 바꿔 칠하고(campNight), 하늘 · 달 · 별 · 불빛은 따로 그린다. 낮과 밤은 겹쳐 그리며 넘어간다.
   * 화면: 제목 줄(왼쪽 이름 · 오른쪽 단계) → 그림 → 띠(생존자 · 습격까지) → 주파수 칸 → (습격 때만) 세 쪽 단추. 카드와 기록 줄은 없앴다.
   *   띠의 생존자: 낮에는 놓을 수 있는 사람, 습격 때는 아직 세우지 않은 사람(그때 움직일 수 있는 사람을 보여 준다).
   */
  /* 4.3.7: 건물이 재료 단계(판잣집 → 벽돌 → 이층 → 요새)로 커져서 그림을 128 → 160 으로 늘리고 단 사이를 30 → 40, 자리 폭을 38 → 44 로 넓혔다(큰 건물이 윗단을 가리지 않게) */
  var CAMP_HT = 160, CAMP_PX = [46, 91, 136], CAMP_FL = [62, 102, 142], CAMP_W = 44, CAMP_H = 40, CAMP_COL = ['#7fb85a', '#6aaede', '#e98a3c'], CAMP_SIDE = ['서쪽 문', '동쪽 벽', '남쪽 비탈'];
  var CAMP_DIGIT = [['###', '#.#', '#.#', '#.#', '###'], ['.#.', '##.', '.#.', '.#.', '###'], ['###', '..#', '###', '#..', '###'], ['###', '..#', '###', '..#', '###'], ['#.#', '#.#', '###', '..#', '..#'], ['###', '#..', '###', '..#', '###'], ['###', '#..', '###', '#.#', '###'], ['###', '..#', '..#', '..#', '..#'], ['###', '#.#', '###', '#.#', '###'], ['###', '#.#', '###', '..#', '###']];
  var campGridOpen = -1, campPlaceFn = null, campRescueFn = null, sc0 = 0, campBacks = {}, campWalk = [], campFlash = null, campPopFn = null, campNightAt = 0, campWasNight = false, campTmp = null, campNC = {};
  function campPlot(d) { return { x: CAMP_PX[d.col], by: CAMP_FL[d.row] }; }
  /** 달빛 아래의 색: 채도를 빼고 푸르게 가라앉힌다. '#rrggbb' 만 바꾼다(반투명 색은 그대로). */
  function campNight(c) { if (c.charAt(0) !== '#' || c.length !== 7) return c; if (campNC[c]) return campNC[c]; var r = parseInt(c.substr(1, 2), 16), gg = parseInt(c.substr(3, 2), 16), b = parseInt(c.substr(5, 2), 16), l = r * 0.3 + gg * 0.5 + b * 0.2; return (campNC[c] = 'rgb(' + Math.round((r * 0.45 + l * 0.55) * 0.34 + 6) + ',' + Math.round((gg * 0.45 + l * 0.55) * 0.4 + 10) + ',' + Math.round((b * 0.45 + l * 0.55) * 0.62 + 26) + ')'); }
  /** 바탕(하늘 · 먼 폐허 · 언덕 · 세 단 · 계단 · 문 · 벽 · 송신탑). 낮과 밤을 따로 한 번씩만 그려 둔다. */
  function campBackdrop(night) {
    var key = night ? 'n' : 'd'; if (campBacks[key]) return campBacks[key];
    var cv = document.createElement('canvas'); cv.width = 184; cv.height = CAMP_HT; var g = cv.getContext('2d'), K = '#16110f', raw = false;
    var R = function (x, y, w, h, c) { px(g, Math.round(x), Math.round(y), w, h, night && !raw ? campNight(c) : c); };
    raw = true;
    if (!night) {
      ['#f2a864', '#eb9459', '#dd7f54', '#c66b52', '#a25a54', '#7a4b56'].forEach(function (c, i) { R(0, i * 8, 184, 8, c); });
      for (var i = 0; i < 6; i++) for (var x = (i * 5) % 4; x < 184; x += 4) R(x, i * 8 + 7, 2, 1, ['#eb9459', '#dd7f54', '#c66b52', '#a25a54', '#7a4b56', '#5e3f50'][i]);
      R(140, 26, 18, 10, '#ffe2a0'); R(138, 29, 22, 7, '#ffe2a0'); R(143, 24, 12, 2, '#ffe2a0'); [[134, 31], [162, 30], [137, 25], [159, 25], [148, 21], [152, 22]].forEach(function (q) { R(q[0], q[1], 1, 1, '#f6c98a'); });
      [[8, 9, 30], [70, 5, 22], [104, 13, 34]].forEach(function (c) { R(c[0], c[1], c[2], 2, '#c66b52'); R(c[0] + 5, c[1] - 1, c[2] - 12, 1, '#dd7f54'); R(c[0] + 3, c[1] + 2, c[2] - 8, 1, '#a25a54'); });
    } else {
      ['#0b1022', '#0e152b', '#121c36', '#172442', '#1d2c4c', '#243454'].forEach(function (c, i) { R(0, i * 8, 184, 8, c); });
      for (var i2 = 0; i2 < 6; i2++) for (var x3 = (i2 * 5) % 4; x3 < 184; x3 += 4) R(x3, i2 * 8 + 7, 2, 1, ['#0e152b', '#121c36', '#172442', '#1d2c4c', '#243454', '#2a3a5a'][i2]);
      R(124, 9, 12, 12, '#e8e6dc'); R(122, 12, 16, 6, '#e8e6dc'); R(127, 7, 6, 16, '#e8e6dc'); R(127, 12, 2, 2, '#c9c7ba'); R(132, 16, 2, 1, '#c9c7ba'); R(130, 10, 1, 1, '#c9c7ba');
      [[120, 6], [140, 9], [118, 20], [141, 21], [130, 3], [131, 26]].forEach(function (q) { R(q[0], q[1], 1, 1, '#3a4a6a'); });
      [[8, 13, 30], [70, 9, 22], [150, 25, 28]].forEach(function (c) { R(c[0], c[1], c[2], 2, '#1a2540'); R(c[0] + 5, c[1] - 1, c[2] - 12, 1, '#1a2540'); R(c[0] + 3, c[1] + 2, c[2] - 8, 1, '#141d34'); });
    }
    var far = night ? '#18203a' : '#6a4654', farL = night ? '#222c4a' : '#7a5260', near = night ? '#0f1528' : '#4a3442', win = '#f0b878';
    [[54, 30, 9, 18], [64, 26, 7, 22], [72, 33, 12, 15], [86, 24, 8, 24], [96, 31, 10, 17], [108, 27, 6, 21], [116, 34, 12, 14], [130, 29, 9, 19], [142, 33, 13, 15], [158, 27, 8, 21], [168, 32, 16, 16]].forEach(function (b, i) { R(b[0], b[1], b[2], b[3], far); R(b[0], b[1], 1, b[3], farL); if (i % 3 === 0) { R(b[0] + 2, b[1] - 3, 1, 3, far); R(b[0] + b[2] - 3, b[1] - 2, 2, 2, far); } if (night ? i % 4 === 1 : i % 2) R(b[0] + 2, b[1] + 4, 1, 1, win); });
    [[60, 36, 14, 12], [80, 38, 10, 10], [100, 35, 16, 13], [124, 38, 12, 10], [150, 36, 14, 12], [172, 39, 12, 9]].forEach(function (b, i) { R(b[0], b[1], b[2], b[3], near); if (night) { if (i % 2) R(b[0] + 3, b[1] + 4, 1, 1, win); } else for (var k = 2; k < b[2] - 1; k += 4) if ((k + i) % 3) R(b[0] + k, b[1] + 3 + (k % 2) * 3, 1, 1, i % 2 ? win : '#3a2836'); });
    raw = false;
    R(0, 48, 184, CAMP_HT - 48, '#2c2622'); for (var y2 = 48; y2 < CAMP_HT; y2 += 3) for (var x2 = (y2 * 7) % 10; x2 < 184; x2 += 10) R(x2, y2, 3, 1, (x2 + y2) % 4 ? '#342d27' : '#241f1b');
    for (var hx = 0; hx < 44; hx++) { var top = 44 + Math.round(Math.pow(Math.max(0, hx - 24) / 20, 1.6) * 14); R(hx, top, 1, CAMP_HT, '#332b25'); R(hx, top, 1, 1, '#5a6a3a'); if (hx % 3 === 0) R(hx, top - 1, 1, 1, '#6a7a42'); if (hx % 7 === 2) R(hx, top + 3 + (hx % 5), 2, 1, '#3e352d'); }
    CAMP_FL.forEach(function (fy, r) {
      R(44, fy, 140, 2, '#8a7a5e'); R(44, fy, 140, 1, '#a8977a'); for (var k = 46; k < 184; k += 9) R(k, fy + 1, 4, 1, '#6e6048');
      if (r < 2) { R(44, fy + 2, 140, 6, '#5c554c'); R(44, fy + 2, 140, 1, '#6e665c'); for (var bx = 44; bx < 184; bx += 8) { R(bx + (r ? 4 : 0), fy + 3, 1, 2, '#454039'); R(bx + (r ? 0 : 4), fy + 5, 1, 3, '#454039'); } R(44, fy + 5, 140, 1, '#454039'); R(44, fy + 8, 140, 1, '#211c19'); }
      else { R(0, fy + 2, 184, CAMP_HT - fy - 2, '#3a332c'); for (var qx = 0; qx < 184; qx += 6) R(qx, fy + 3 + (qx % 4), 3, 1, '#2c2622'); }
    });
    R(0, 142, 44, 2, '#8a7a5e'); R(0, 142, 44, 1, '#a8977a');
    [[CAMP_FL[0], CAMP_FL[1]], [CAMP_FL[1], CAMP_FL[2]]].forEach(function (s) { var sn = Math.round((s[1] - s[0]) / 3); for (var k = 0; k < sn; k++) { var sw = Math.max(1, 11 - Math.round(k * 10 / sn)); R(45 - sw, s[0] + k * 3, sw, 3, '#6e665c'); R(45 - sw, s[0] + k * 3, sw, 1, '#8a8072'); } R(33, s[0] - 6, 1, s[1] - s[0] + 6, '#4a4038'); for (var k2 = 0; k2 < s[1] - s[0]; k2 += 5) R(33, s[0] - 6 + k2, 2, 1, '#7a6a52'); });
    R(0, 122, 3, 20, '#4a4038'); R(0, 122, 3, 1, '#7a6a52'); R(8, 120, 3, 22, '#4a4038'); R(8, 120, 3, 1, '#7a6a52'); R(0, 118, 11, 3, K); R(1, 119, 9, 1, '#f0b400'); for (var st = 1; st < 10; st += 4) R(st, 119, 2, 1, K);
    for (var wy = 34; wy < 142; wy++) R(180, wy, 4, 1, wy % 6 < 3 ? '#5a4a3c' : '#4a3c30'); for (var wk = 36; wk < 142; wk += 9) { R(179, wk, 5, 1, '#7a6a52'); R(181, wk + 3, 2, 3, '#6a6f78'); } R(179, 32, 5, 2, '#8a8f98'); for (var bw = 179; bw < 184; bw += 2) R(bw, 31, 1, 1, '#b4b8c0');
    raw = true; var tc = night ? '#141a2e' : '#3a2c34', tc2 = night ? '#0e1424' : '#2a2028';
    for (var ty = 6; ty < 44; ty++) { var hw = 1 + ((ty - 6) / 6 | 0); R(18 - hw, ty, 1, 1, tc); R(18 + hw, ty, 1, 1, tc2); if (ty % 6 === 1) R(18 - hw, ty, hw * 2 + 1, 1, tc); if (ty % 6 === 4 && hw > 1) { R(18 - hw + 1, ty, 1, 1, tc2); R(18 + hw - 1, ty - 1, 1, 1, tc2); R(18, ty, 1, 1, tc2); } }
    R(18, 1, 1, 2, tc2); for (var cb = 0; cb < 22; cb++) { R(18 + cb, 12 + Math.round(cb * 1.5), 1, 1, tc2); if (cb < 16) R(18 - cb, 12 + cb * 2, 1, 1, tc2); }
    raw = false;
    R(4, 36, 16, 9, K); R(5, 37, 14, 8, '#6a5a4a'); R(5, 37, 14, 1, '#8a7a62'); R(3, 34, 18, 3, K); R(4, 35, 16, 1, '#8a4a2e'); R(13, 39, 4, 6, '#2a2420');
    R(18, 139, 5, 3, K); R(19, 140, 3, 2, '#4a4038');
    for (var v = 0; v < 7; v++) { g.fillStyle = 'rgba(10,6,8,' + (0.2 - v * 0.028).toFixed(3) + ')'; g.fillRect(v, 0, 1, CAMP_HT); g.fillRect(183 - v, 0, 1, CAMP_HT); g.fillRect(0, CAMP_HT - 1 - v, 184, 1); }
    return (campBacks[key] = cv);
  }
  /*
   * 4.3.7 건물 그림(옆모습): CAMP_ART[id](R, L, x, by, t). by 는 바닥, 폭 44 · 높이 40 안에 그린다. L(x, y, w, h, 색)은 불빛(밤에도 제 색으로 남는다).
   *   t 는 재료 단계(campTier): 0 = 1~3단계(천막 · 판잣집) · 1 = 4~6단계(벽돌 · 컨테이너) · 2 = 7~9단계(이층 · 콘크리트) · 3 = 10단계(요새).
   *   왜: 예전에는 3단계 뒤로 깃발 · 줄등 · 간판을 덧붙였는데 '스티커 같다'고 하셨다. 단계가 오르면 건물의 재료가 바뀌게 했다.
   */
  var CAMP_ART = (function () {
    var K = '#16110f';
    function H(R,L){
     var o={};
     o.win=function(x,y,w,h,lit,c){R(x,y,w,h,K);if(lit)L(x+1,y+1,w-2,h-2,c||'#f0c878');else{R(x+1,y+1,w-2,h-2,'#8ab0c4');R(x+1,y+1,Math.max(1,(w-2)>>1),1,'#c8e0ec')}R(x+(w>>1),y+1,1,h-2,'#5a4028')};
     o.bricks=function(x,y,w,rows,c1,c2,m){for(var r=0;r<rows;r++){for(var k=0;k<w+4;k+=4){var bx=k+(r%2?2:0);if(bx>=w)continue;R(x+bx,y+r*2,Math.min(3,w-bx),1,(r+k)%3?c1:c2)}R(x,y+r*2+1,w,1,m)}};
     o.bags=function(x,y,n){for(var k=0;k<n;k++){R(x+k*5,y,5,3,'#a89a6a');R(x+k*5,y,5,1,'#c9bc8a');R(x+k*5,y+2,5,1,'#7a6e48')}};
     o.crate=function(x,y){R(x,y,5,4,K);R(x+1,y+1,3,2,'#a8854f');R(x+1,y+1,3,1,'#c9a868')};
     o.solar=function(x,y,n){for(var p=0;p<n;p++){R(x+p*6,y,5,4,K);R(x+p*6+1,y+1,3,2,'#2c4a6a');R(x+p*6+1,y+1,1,1,'#6a8aba');R(x+p*6+2,y+4,1,1,'#6a6f78')}};
     o.rows=function(x,by,w){R(x,by-3,w,3,'#5a4630');R(x,by-3,w,1,'#7a6040');for(var q=1;q<w-1;q+=2){R(x+q,by-5,1,2,'#7fb85a');if(q%4===1)R(x+q,by-6,1,1,q%8===1?'#d8644e':'#a8d86a')}};
     o.tent=function(x,by,w,c1,c2){var m=w>>1;for(var a=0;a<w;a++){var h=Math.max(2,m+1-Math.abs(m-a));R(x+a,by-h,1,h,a<m?c1:c2);R(x+a,by-h,1,1,a<m?'#f4f4ec':c2)}};
     o.sh=function(x,by,w){R(x,by,w,1,'rgba(0,0,0,.3)')};
     o.cross=function(x,y,s){R(x,y,s,s,'#fff');var t=Math.max(1,(s/3)|0),c=(s-t)>>1;R(x+c,y+1,t,s-2,'#d8453a');R(x+1,y+c,s-2,t,'#d8453a')};
     o.chain=function(x,by,w,h){for(var k=0;k<w;k+=5)R(x+k,by-h,1,h,'#6a6f78');R(x,by-h,w,1,'#8a8f98');for(var k=0;k<w;k+=3)for(var y=2;y<h;y+=3)R(x+k+(y%6===2?1:0),by-h+y,1,1,'rgba(160,166,176,.35)')};
     o.wire=function(x,y,w){for(var k=0;k<w;k+=3){R(x+k,y,2,1,'#a0a6b0');R(x+k+1,y-1,1,1,'#a0a6b0');R(x+k+2,y+1,1,1,'#7a8088')}};
     o.stripe=function(x,y,w,h){for(var k=0;k<w;k++)for(var j=0;j<h;j++)R(x+k,y+j,1,1,((k+j)>>1)%2?'#17180f':'#f0b400')};
     return o;
    }
    var B={
    farm: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){h.rows(x+1,by,27);h.rows(x+3,by-4,23);for(var k=0;k<30;k+=4)R(x+k,by-6,1,6,'#6a5a44');R(x,by-5,30,1,'#8a7a5e');
      R(x+35,by-14,1,14,'#8a6a42');R(x+32,by-11,7,1,'#8a6a42');R(x+33,by-17,4,4,'#e8c890');R(x+32,by-18,6,2,'#a8854f');R(x+34,by-10,3,4,'#6b4a3a');R(x+34,by-15,1,1,K);R(x+36,by-15,1,1,K);R(x+39,by-4,4,4,'#6a8aa0');R(x+39,by-4,4,1,'#8ab0c4');return}
     if(t===1){for(var a=0;a<28;a++){var hh=Math.round(Math.sin((a+.5)/28*Math.PI)*12)+3;R(x+a,by-hh,1,hh,'rgba(232,240,236,.85)');R(x+a,by-hh,1,1,'#f4f8f6');if(a%7===0)R(x+a,by-hh,1,hh,'#b8c4c0')}for(var s=0;s<5;s++){R(x+3+s*5,by-6,3,4,'#4f9a4a');R(x+4+s*5,by-7,1,1,'#d8644e')}R(x+12,by-7,4,7,'rgba(90,110,100,.7)');
      h.rows(x+30,by,13);R(x+33,by-11,6,8,K);R(x+34,by-10,4,7,'#4a6a8a');R(x+34,by-10,4,1,'#6a8aba');return}
     if(t===2){R(x+1,by-16,30,16,K);R(x+2,by-15,28,15,'#9ad8cc');for(var k=0;k<28;k+=5)R(x+2+k,by-15,1,15,'#e8f6f0');R(x+2,by-8,28,1,'#e8f6f0');for(var a=0;a<32;a++){var hh=Math.max(0,6-Math.abs(15-a)/2.5|0);if(hh)R(x+a,by-16-hh,1,hh,a%5===0?'#e8f6f0':'#b8ece4')}
      for(var s=0;s<5;s++){R(x+3+s*5,by-12,4,3,'#4f9a4a');R(x+4+s*5,by-13,1,1,'#d8644e');R(x+3+s*5,by-5,4,3,'#4f9a4a');R(x+5+s*5,by-6,1,1,'#f0b400')}R(x+3,by-9,26,1,'#8a6a42');R(x+13,by-7,5,7,'#6ab0a4');
      R(x+33,by-19,8,9,K);R(x+34,by-18,6,7,'#5a7a90');R(x+34,by-18,6,1,'#8ab0c4');R(x+35,by-11,1,11,'#4a4038');R(x+39,by-11,1,11,'#4a4038');h.crate(x+36,by-4);return}
     R(x,by-24,34,24,K);R(x+1,by-23,32,23,'#5a6a74');for(var f=0;f<3;f++){R(x+2,by-21+f*7,30,5,'#2a1e3a');L(x+2,by-21+f*7,30,1,'#c08aff');for(var s=0;s<7;s++){R(x+3+s*4,by-18+f*7,3,2,'#4fba5a');R(x+4+s*4,by-19+f*7,1,1,'#7fe07a')}}
     R(x+1,by-23,32,1,'#8a9aa4');h.solar(x+2,by-29,5);R(x+34,by-20,2,20,'#8a8f98');R(x+34,by-20,5,2,'#8a8f98');R(x+37,by-18,6,9,K);R(x+38,by-17,4,7,'#4a6a8a');R(x+38,by-17,4,1,'#6a8aba');h.crate(x+37,by-4)},
    clinic: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){h.tent(x,by,27,'#f0f0e8','#c8c8be');R(x+11,by-6,5,6,'#3a342e');h.cross(x+11,by-12,5);R(x+13,by-16,1,2,'#8a8f98');
      R(x+29,by-4,13,2,'#e8e6dc');R(x+29,by-2,1,2,'#6a6f78');R(x+41,by-2,1,2,'#6a6f78');R(x+30,by-6,3,2,'#e6c9a0');R(x+33,by-5,8,1,'#6aaede');return}
     if(t===1){R(x,by-15,31,15,K);R(x+1,by-14,29,14,'#e2dfd2');for(var k=0;k<29;k+=2)R(x+1+k,by-14,1,14,'#cfccbf');R(x+1,by-14,29,1,'#f4f2e8');R(x+1,by-2,29,1,'#a8a598');
      h.cross(x+3,by-12,7);h.win(x+13,by-11,6,5,1);R(x+22,by-11,6,11,K);R(x+23,by-10,4,10,'#8aa0aa');R(x+23,by-10,4,1,'#b8ccd4');R(x+20,by-14,11,2,'#d8453a');R(x+20,by-14,11,1,'#f0705e');
      R(x+33,by-7,8,7,K);R(x+34,by-6,6,5,'#55585f');R(x+35,by-5,2,1,'#7fb85a');R(x+38,by-10,1,4,'#3a3a36');return}
     if(t===2){R(x,by-28,36,28,K);R(x+1,by-27,34,27,'#d6d2c4');R(x+1,by-27,34,1,'#ecebe0');R(x+1,by-14,34,1,'#b0ada0');for(var k=0;k<34;k+=12)R(x+1+k,by-27,1,27,'#c4c0b2');
      [3,11,26].forEach(function(q){h.win(x+q,by-24,6,6,q===11);h.win(x+q,by-11,6,6,q!==11)});R(x+18,by-11,6,11,K);R(x+19,by-10,4,10,'#8aa0aa');R(x+16,by-13,10,2,'#d8453a');
      R(x+12,by-35,11,8,K);h.cross(x+13,by-34,9);for(var s=0;s<6;s++)R(x+36+s,by-6+s,1,1,'#8a8a82');R(x+36,by-1,7,1,'#8a8a82');return}
     R(x+1,by-30,40,30,K);R(x+2,by-29,38,29,'#c4c0b2');R(x+2,by-29,38,1,'#e2dfd2');R(x+2,by-15,38,1,'#8a8a82');
     [1,39].forEach(function(q){R(x+q,by-30,2,30,'#55585f');for(var r=0;r<7;r++)R(x+q,by-28+r*4,1,1,'#a0a6b0')});
     [5,13,29].forEach(function(q){h.win(x+q,by-26,6,6,1);R(x+q,by-12,6,4,'#6a6f78');L(x+q+1,by-11,4,1)});R(x+20,by-12,7,12,K);R(x+21,by-11,5,11,'#6a6f78');for(var s=0;s<5;s++)R(x+21,by-10+s*2,5,1,'#55585f');
     h.cross(x+19,by-26,9);R(x+5,by-33,32,3,'#6e6e66');R(x+13,by-34,16,1,'#f0b400');R(x+20,by-35,2,1,'#f0b400');R(x+37,by-38,1,8,'#8a8f98');R(x+35,by-39,5,2,'#55585f');L(x+36,by-37,3,1,'#fff2c0');
     h.bags(x,by-3,3);h.bags(x+28,by-3,3)},
    guard7: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){h.tent(x+1,by,23,'#6a8a52','#4a6a3a');R(x+10,by-6,4,6,'#2a2e26');h.bags(x+25,by-3,3);R(x+30,by-7,1,4,'#6a6f78');R(x+29,by-9,3,2,'#55504a');L(x+30,by-8,1,1,'#ffd98a');h.crate(x+38,by-4);return}
     if(t===1){R(x,by-14,22,14,K);for(var k=0;k<20;k+=3)R(x+1+k,by-13,3,13,k%2?'#6a7a4a':'#55643a');for(var a=0;a<24;a++)R(x-1+a,by-17+Math.round(a/8),1,3,a%3?'#4a5a3a':'#3a4a2e');h.win(x+3,by-10,5,4,1);R(x+12,by-9,5,9,'#2a2e26');
      for(var r=0;r<3;r++)h.bags(x+24+(r%2)*2,by-3-r*3,4-(r>1?1:0));R(x+30,by-11,9,1,'#17180f');R(x+31,by-10,2,2,'#3a3a36');return}
     if(t===2){R(x,by-15,27,15,K);h.bricks(x+1,by-14,25,7,'#8a5a40','#9a6a4a','#b89a7a');h.win(x+3,by-11,5,5,1);h.win(x+19,by-11,5,5,0);R(x+11,by-10,6,10,K);R(x+12,by-9,4,9,'#4a3a2a');for(var a=0;a<29;a++)R(x-1+a,by-18+Math.round(Math.abs(14-a)/5),1,3,a%4?'#55585f':'#6e727a');
       R(x+28,by-28,12,28,K);h.bricks(x+29,by-27,10,13,'#8a5a40','#9a6a4a','#b89a7a');R(x+30,by-20,8,2,K);L(x+31,by-20,6,1,'#f0c878');R(x+27,by-30,14,3,K);R(x+28,by-29,12,1,'#6e727a');for(var c2=0;c2<14;c2+=3)R(x+27+c2,by-32,2,2,'#55585f');
       h.bags(x+28,by-3,3);return}
     R(x+2,by-16,40,16,K);R(x+3,by-15,38,15,'#7a7a72');R(x+3,by-15,38,1,'#9a9a92');for(var k=0;k<38;k+=9)R(x+3+k,by-15,1,15,'#66665e');R(x+6,by-11,10,2,K);R(x+28,by-11,10,2,K);R(x+18,by-11,8,11,K);R(x+19,by-10,6,10,'#55585f');for(var r=0;r<4;r++)R(x+19,by-9+r*2,1,1,'#a0a6b0');
     for(var a=0;a<44;a++){var hh=Math.max(1,3-Math.abs(22-a)/8|0);R(x+a,by-17-hh,1,hh+1,(a*7)%5<2?'#3a5a2e':(a*7)%5<4?'#4a6a3a':'#5a5030')}for(var a=0;a<44;a+=3)R(x+a,by-15,1,2,'#3a5a2e');
     R(x+38,by-26,1,8,'#6a6f78');R(x+36,by-28,5,3,'#55585f');L(x+40,by-27,2,1,'#fff2c0');h.bags(x,by-3,3);h.bags(x+29,by-3,3)},
    mess: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){x+=2;R(x-1,by-14,30,14,K);var pl=['#8e6c48','#a8845c','#7a5a3a','#9a7650'];for(var k=0;k<28;k+=3)R(x+k,by-13,3,13,pl[(k/3)%4]);R(x+18,by-11,6,5,'#6a6f78');R(x+18,by-11,6,1,'#8a8f98');
      R(x+2,by-10,7,6,K);L(x+3,by-9,5,4,'#f0b878');R(x+5,by-9,1,4,'#8a6a42');R(x+11,by-9,5,9,K);R(x+12,by-8,3,8,'#b8402e');R(x+12,by-8,1,8,'#d8644e');
      for(var a=0;a<32;a++){var y=by-19+Math.round(a/9);R(x-2+a,y,1,5,K);R(x-2+a,y+1,1,3,a%3===0?'#a84a3a':a%3===1?'#8a3a2e':'#7a3226')}R(x+21,by-17,6,2,'#6a6f78');R(x+4,by-25,2,7,K);R(x+4,by-25,1,7,'#8a8f98');
      R(x+31,by-5,4,5,'#6a4a30');R(x+31,by-5,4,1,'#8a6a42');R(x+36,by-3,3,3,'#a8854f');R(x+36,by-3,3,1,'#c9a868');return}
     if(t===1){x+=2;R(x-1,by-15,32,15,K);h.bricks(x,by-14,30,7,'#9a5a40','#a8664a','#c8a888');h.win(x+2,by-11,7,7,1);h.win(x+21,by-11,7,7,0);R(x+12,by-9,6,9,K);R(x+13,by-8,4,8,'#6a4428');
      for(var a=0;a<10;a++)R(x+10+a,by-12,1,3,a%2?'#e8e6dc':'#c0392b');for(var a=0;a<34;a++){var hh=Math.max(1,7-Math.abs(16-a)/3|0);R(x-2+a,by-15-hh,1,hh+1,K);if(hh>1)R(x-2+a,by-14-hh,1,hh,(a+hh)%2?'#8a3a2e':'#a84a3a')}
      R(x+22,by-25,5,8,K);for(var r=0;r<4;r++)R(x+23,by-24+r*2,3,1,r%2?'#9a5a40':'#a8664a');R(x+32,by-3,7,1,'#8a6a42');R(x+33,by-2,1,2,'#6a5238');R(x+37,by-2,1,2,'#6a5238');return}
     if(t===2){x+=2;R(x-1,by-11,34,11,K);h.bricks(x,by-10,32,5,'#9a5a40','#a8664a','#c8a888');h.win(x+2,by-9,6,6,1);h.win(x+24,by-9,6,6,1);R(x+12,by-9,6,9,K);R(x+13,by-8,4,8,'#6a4428');for(var a=0;a<10;a++)R(x+10+a,by-11,1,2,a%2?'#e8e6dc':'#c0392b');
      R(x+1,by-22,30,10,K);for(var k=0;k<28;k+=3)R(x+2+k,by-21,3,9,k%2?'#7a5a3a':'#8e6c48');[4,13,22].forEach(function(q){h.win(x+q,by-19,5,5,1)});
      R(x-1,by-14,34,1,'#5c554c');for(var k=-1;k<33;k+=3)R(x+k,by-16,1,2,'#7a6a52');R(x-1,by-17,34,1,'#a8977a');
      for(var a=0;a<34;a++){var hh=Math.max(1,5-Math.abs(15-a)/4|0);R(x-2+a,by-22-hh,1,hh+1,K);if(hh>1)R(x-2+a,by-21-hh,1,hh,'#55585f')}
      R(x+20,by-33,8,7,K);R(x+21,by-32,6,5,'#6a7a8a');R(x+21,by-32,6,1,'#8aa0b4');R(x+22,by-27,1,2,'#4a4038');R(x+26,by-27,1,2,'#4a4038');R(x+6,by-30,2,6,K);R(x+6,by-30,1,6,'#9a5a40');
      for(var s=0;s<6;s++)R(x+33,by-11+s*2,4,1,'#a8854f');R(x+33,by-12,1,12,'#6a5238');return}
     x+=3;R(x-1,by-12,36,12,K);R(x,by-11,34,11,'#8a8a82');for(var k=0;k<34;k+=8)R(x+k,by-11,1,11,'#6e6e66');R(x,by-6,34,1,'#6e6e66');R(x,by-11,34,1,'#a8a8a0');
     [2,26].forEach(function(q){R(x+q,by-9,6,5,K);L(x+q+1,by-8,4,3);for(var s=0;s<2;s++)R(x+q+1,by-8+s*2,4,1,'#6a6f78')});R(x+12,by-10,10,10,K);R(x+13,by-9,8,9,'#6a6f78');for(var s=0;s<4;s++)R(x+13,by-8+s*2,8,1,'#55585f');L(x+13,by-3,8,3);
     [0,33].forEach(function(q){R(x+q-1,by-24,3,24,'#55585f');for(var r=0;r<6;r++)R(x+q,by-22+r*4,1,1,'#a0a6b0')});
     R(x-1,by-24,36,12,K);h.bricks(x,by-23,34,5,'#9a5a40','#a8664a','#c8a888');[4,14,24].forEach(function(q){h.win(x+q,by-21,6,6,1)});R(x-2,by-26,38,2,'#6e6e66');R(x-2,by-26,38,1,'#a8a8a0');
     for(var a=0;a<14;a++){var hh=Math.round(Math.sin((a+.5)/14*Math.PI)*5)+2;R(x+a,by-26-hh,1,hh,a%4===0?'#e8f6f0':'#8ecfc4')}for(var s=0;s<3;s++)R(x+2+s*4,by-28,2,2,'#4f9a4a');h.solar(x+18,by-31,3);
     for(var k=0;k<6;k++){R(x-3+k*7,by-3,6,3,'#a89a6a');R(x-3+k*7,by-3,6,1,'#c9bc8a')}},
    lab7: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);var G='#b8f08a';
     if(t===0){R(x+1,by-14,29,14,K);R(x+2,by-13,27,13,'#8a949e');for(var k=0;k<27;k+=2)R(x+2+k,by-13,1,13,'#7a848e');R(x+2,by-13,27,1,'#a8b2bc');R(x+2,by-2,27,1,'#646e78');
      [4,11].forEach(function(q){R(x+q,by-10,6,5,K);L(x+q+1,by-9,4,3,G)});R(x+19,by-10,6,10,K);R(x+20,by-9,4,9,'#55606a');R(x+20,by-9,4,1,'#7a848e');
      [5,21].forEach(function(q){R(x+q,by-17,5,3,K);R(x+q+1,by-16,3,2,'#6a6f78');R(x+q+2,by-16,1,2,'#3a3e44')});
      R(x+32,by-10,3,10,K);R(x+32,by-9,3,9,'#5a8a6a');R(x+32,by-9,1,9,'#7aaa8a');R(x+36,by-8,3,8,K);R(x+36,by-7,3,7,'#c9c7ba');R(x+36,by-7,1,7,'#e8e6dc');R(x+33,by-11,1,1,'#8a8f98');R(x+37,by-9,1,1,'#8a8f98');return}
     if(t===1){R(x,by-17,32,17,K);R(x+1,by-16,30,16,'#aab8c6');for(var r=0;r<3;r++)R(x+1,by-11+r*5,30,1,'#8494a2');for(var k=10;k<30;k+=10)R(x+1+k,by-16,1,16,'#8494a2');R(x+1,by-16,30,1,'#c4d0dc');R(x+1,by-14,30,2,'#3f5f7a');
      [3,10,17].forEach(function(q){R(x+q,by-10,5,4,K);L(x+q+1,by-9,3,2,G)});R(x+24,by-10,5,10,K);R(x+25,by-9,3,9,'#6a7a88');
      R(x+22,by-20,1,3,'#8a8f98');R(x+18,by-24,8,1,'#c9d0d8');R(x+19,by-23,6,1,'#c9d0d8');R(x+20,by-22,4,1,'#a8b0b8');R(x+22,by-26,1,2,'#8a8f98');R(x+5,by-20,5,3,K);R(x+6,by-19,3,2,'#6a6f78');
      R(x+32,by-12,4,2,'#8a8f98');R(x+34,by-12,2,12,'#8a8f98');R(x+36,by-11,7,11,K);R(x+37,by-10,5,10,'#6a7a8a');R(x+37,by-10,5,1,'#8aa0b4');R(x+37,by-6,5,1,'#55606a');return}
     if(t===2){R(x,by-26,36,26,K);R(x+1,by-25,34,25,'#b4b8b4');R(x+1,by-25,34,1,'#d0d4d0');R(x+1,by-13,34,1,'#8a8e8a');for(var k=0;k<34;k+=11)R(x+1+k,by-25,1,25,'#9ca09c');
      for(var q=0;q<4;q++){R(x+3+q*8,by-22,6,5,K);L(x+4+q*8,by-21,4,3,G)}[3,11,27].forEach(function(q){R(x+q,by-10,6,5,K);L(x+q+1,by-9,4,3,G)});R(x+19,by-11,6,11,K);R(x+20,by-10,4,10,'#55606a');R(x+18,by-12,8,1,'#3f5f7a');
      R(x+3,by-33,8,7,K);R(x+4,by-32,6,5,'#8a8f98');for(var s=0;s<3;s++)R(x+4,by-31+s*2,6,1,'#55585f');R(x+28,by-36,3,10,K);R(x+29,by-36,1,10,'#9ca09c');R(x+28,by-36,3,1,'#6a6f78');
      R(x+37,by-9,6,9,K);R(x+38,by-8,4,8,'#4a6a5a');L(x+39,by-7,2,5,G);return}
     R(x,by-28,40,28,K);R(x+1,by-27,38,27,'#6a7480');for(var k=0;k<38;k+=8)R(x+1+k,by-27,1,27,'#55606a');for(var r=0;r<4;r++)R(x+1,by-20+r*6,38,1,'#55606a');for(var k=0;k<38;k+=8)for(var r=0;r<5;r++)R(x+3+k,by-25+r*6,1,1,'#9aa4b0');R(x+1,by-27,38,1,'#8a949e');
     h.stripe(x+1,by-4,38,2);[3,10,27,34].forEach(function(q){R(x+q,by-21,4,7,K);L(x+q+1,by-20,2,5,G)});
     R(x+15,by-15,11,15,K);R(x+16,by-14,9,14,'#f0b400');R(x+17,by-13,7,13,'#4a525c');R(x+19,by-11,3,3,K);L(x+20,by-10,1,1,G);R(x+20,by-6,1,6,'#2a3038');
     R(x+30,by-40,1,12,'#8a8f98');for(var k=0;k<12;k+=3){R(x+28,by-39+k,5,1,'#8a8f98')}R(x+29,by-41,3,1,'#8a8f98');L(x+7,by-30,3,2,'#ff5a4a');R(x+6,by-29,5,1,'#55585f');R(x+14,by-31,10,3,'#55585f');R(x+14,by-31,10,1,'#7a848e')},
    watch: function(R,L,x,by,t){var h=H(R,L);
     var tower=function(Hh,leg,legD,cab,roof){h.sh(x+10,by,24);R(x+12,by-Hh,2,Hh,leg);R(x+30,by-Hh,2,Hh,legD);for(var k=0;k<Hh-2;k++){R(x+13+Math.round(k*16/Hh),by-Hh+1+k,1,1,legD);R(x+30-Math.round(k*16/Hh),by-Hh+1+k,1,1,legD)}for(var l=0;l<Hh-2;l+=3)R(x+20,by-Hh+2+l,4,1,'#a8854f');R(x+20,by-Hh,1,Hh,'#8a6a42');R(x+23,by-Hh,1,Hh,'#8a6a42')};
     if(t===0){h.sh(x+6,by,32);R(x+12,by-12,2,12,'#7a5a3a');R(x+28,by-12,2,12,'#5e4630');R(x+11,by-13,20,2,K);R(x+12,by-13,18,1,'#a8854f');for(var k=12;k<30;k+=4)R(x+k,by-17,1,4,'#8a6a42');R(x+11,by-17,20,1,'#8a6a42');
      for(var l=0;l<11;l+=3)R(x+18,by-11+l,5,1,'#a8854f');R(x+18,by-12,1,12,'#8a6a42');R(x+22,by-12,1,12,'#8a6a42');
      R(x+2,by-7,6,7,K);R(x+3,by-6,4,6,'#6a4a30');R(x+3,by-4,4,1,'#4a3020');h.crate(x+33,by-4);h.crate(x+35,by-8);return}
     if(t===1){tower(18,'#7a5a3a','#5e4630');R(x+9,by-26,26,8,K);R(x+10,by-25,24,6,'#8a6a42');R(x+10,by-25,24,1,'#a8854f');for(var q=0;q<24;q+=4)R(x+10+q,by-24,1,5,'#5e4630');R(x+7,by-31,30,4,K);R(x+8,by-30,28,2,'#6a3a26');R(x+8,by-30,28,1,'#8a4a2e');R(x+12,by-28,1,3,'#5e4630');R(x+31,by-28,1,3,'#5e4630');
      R(x+21,by-28,2,2,'#c9a040');R(x+21,by-29,2,1,'#5e4630');h.crate(x+2,by-4);h.crate(x+37,by-4);return}
     if(t===2){h.sh(x+10,by,24);R(x+12,by-22,2,22,'#6a6f78');R(x+30,by-22,2,22,'#55585f');for(var k=0;k<20;k+=5){for(var j=0;j<5;j++){R(x+14+Math.round(j*16/5),by-22+k+j,1,1,'#55585f');R(x+29-Math.round(j*16/5),by-22+k+j,1,1,'#55585f')}R(x+12,by-22+k,20,1,'#6a6f78')}
      for(var l=0;l<22;l+=3)R(x+20,by-22+l,4,1,'#8a8f98');R(x+20,by-22,1,22,'#6a6f78');R(x+23,by-22,1,22,'#6a6f78');
      R(x+9,by-31,26,9,K);R(x+10,by-30,24,7,'#7a7e86');R(x+10,by-30,24,1,'#9aa0a8');R(x+12,by-28,20,3,K);L(x+13,by-27,18,1,'#f0c878');R(x+8,by-34,28,3,K);R(x+9,by-33,26,1,'#55585f');
      R(x+3,by-30,6,3,'#55504a');L(x+1,by-30,2,3,'#fff2c0');R(x+35,by-30,6,3,'#55504a');L(x+41,by-30,2,3,'#fff2c0');h.bags(x+1,by-3,2);h.bags(x+33,by-3,2);return}
     h.sh(x+4,by,36);R(x+15,by-26,14,26,K);R(x+16,by-25,12,25,'#8a8a82');for(var r=0;r<6;r++)R(x+16,by-22+r*4,12,1,'#6e6e66');R(x+16,by-25,1,25,'#a8a8a0');R(x+19,by-9,6,9,K);R(x+20,by-8,4,8,'#55585f');
     R(x+9,by-36,26,10,K);R(x+10,by-35,24,8,'#9a9a92');R(x+10,by-35,24,1,'#b4b4ac');for(var q=0;q<4;q++){R(x+12+q*6,by-32,4,2,K);L(x+12+q*6,by-32,4,1,'#f0c878')}R(x+8,by-38,28,2,'#6e6e66');R(x+8,by-38,28,1,'#a8a8a0');
     R(x+21,by-40,1,2,'#8a8f98');L(x+20,by-41,3,1,'#ff5a4a');R(x+4,by-35,5,3,'#55504a');L(x+2,by-35,2,3,'#fff2c0');R(x+35,by-35,5,3,'#55504a');L(x+40,by-35,2,3,'#fff2c0');
     R(x+30,by-26,4,3,'#55585f');R(x+33,by-27,2,5,'#6a6f78');h.bags(x+1,by-3,3);h.bags(x+29,by-3,3);h.wire(x+1,by-5,14);h.wire(x+29,by-5,14)},
    store: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){[[2,0],[7,0],[12,0],[4,1],[9,1],[6,2]].forEach(function(c){h.crate(x+c[0],by-4-c[1]*4)});for(var a=0;a<16;a++)R(x+19+a,by-10+Math.round(a/3),1,10-Math.round(a/3),a%3?'#55643a':'#6a7a4a');R(x+18,by-11,1,11,'#4a4038');R(x+19,by-11,16,1,'#7a8a5a');
      R(x+37,by-7,4,7,K);R(x+38,by-6,2,6,'#4a6a8a');R(x+38,by-6,2,1,'#6a8aba');return}
     if(t===1){R(x+1,by-16,27,16,K);for(var k=0;k<25;k+=3)R(x+2+k,by-15,3,15,k%2?'#7a5a3a':'#8e6c48');for(var a=0;a<30;a++)R(x+a,by-19+Math.abs(14-a)/4,1,3,a%4?'#55585f':'#6e727a');
      R(x+8,by-12,12,12,K);R(x+9,by-11,5,11,'#6a4a30');R(x+15,by-11,4,11,'#6a4a30');R(x+9,by-11,10,1,'#8a6a42');for(var k=0;k<10;k++)R(x+9+k,by-11+Math.round(k*1.1),1,1,'#8a6a42');R(x+14,by-11,1,11,K);
      h.crate(x+30,by-4);h.crate(x+35,by-4);h.crate(x+32,by-8);return}
     if(t===2){R(x,by-17,33,17,K);h.bricks(x+1,by-16,31,8,'#7a4a30','#8a5a3a','#a8866a');for(var a=0;a<35;a++)R(x-1+a,by-20+Math.abs(16-a)/5,1,3,a%4?'#55585f':'#6e727a');
      R(x+7,by-12,18,12,K);R(x+8,by-11,16,6,'#7a7e86');for(var s=0;s<3;s++)R(x+8,by-10+s*2,16,1,'#5a5e66');R(x+8,by-5,16,5,'#2a2420');h.crate(x+10,by-4);h.crate(x+16,by-4);L(x+14,by-15,4,1,'#f0c878');
      R(x+34,by-1,9,1,'#8a6a42');R(x+34,by-2,9,1,'#a8854f');R(x+35,by-6,3,4,'#d8c898');R(x+38,by-6,4,4,'#c9b888');R(x+36,by-9,4,3,'#d8c898');return}
     for(var a=0;a<38;a++){var hh=Math.round(Math.sin((a+.5)/38*Math.PI)*16)+6;R(x+a,by-hh,1,hh,K);if(a>0&&a<37){R(x+a,by-hh+1,1,hh-1,a%4?'#7a8088':'#8a9098');R(x+a,by-hh+1,1,1,'#a8b0b8')}}
     R(x+10,by-14,18,14,K);R(x+11,by-13,16,13,'#3a3a36');h.stripe(x+11,by-13,16,2);for(var k=0;k<3;k++){h.crate(x+12+k*5,by-4)}h.crate(x+14,by-8);L(x+18,by-20,3,1,'#f0c878');
     R(x+40,by-32,2,32,'#f0b400');for(var k=0;k<30;k+=4)R(x+40,by-30+k,2,1,'#17180f');R(x+22,by-33,20,2,'#f0b400');R(x+22,by-33,20,1,'#ffd040');R(x+25,by-31,1,6,'#3a3a36');R(x+23,by-25,5,4,K);R(x+24,by-24,3,2,'#a8854f')},
    ward: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){h.chain(x,by,43,8);h.tent(x+3,by,13,'#e0d8a0','#b8b078');h.tent(x+16,by,11,'#e0d8a0','#b8b078');h.tent(x+28,by,13,'#e0d8a0','#b8b078');h.chain(x,by,43,8);return}
     if(t===1){[[2,0],[22,0]].forEach(function(c){R(x+c[0],by-12,18,12,K);R(x+c[0]+1,by-11,16,11,'#c8b860');for(var k=0;k<16;k+=2)R(x+c[0]+1+k,by-11,1,11,'#b0a050');R(x+c[0]+1,by-11,16,1,'#e0d080');R(x+c[0]+6,by-8,5,4,K);L(x+c[0]+7,by-7,3,2)});
      R(x+20,by-22,1,10,'#6a6f78');R(x+18,by-24,5,2,'#55585f');L(x+19,by-23,3,1,'#fff2c0');h.chain(x,by,43,10);h.wire(x,by-11,43);return}
     if(t===2){R(x+3,by-20,34,20,K);R(x+4,by-19,32,19,'#c8c4b4');R(x+4,by-19,32,1,'#dcd8ca');h.stripe(x+4,by-18,32,2);for(var q=0;q<4;q++){R(x+6+q*8,by-13,5,5,K);L(x+7+q*8,by-12,3,3);R(x+8+q*8,by-12,1,3,K)}R(x+17,by-7,6,7,K);R(x+18,by-6,4,6,'#55585f');
      h.chain(x,by,43,7);h.wire(x,by-8,43);return}
     R(x+1,by-26,38,26,K);R(x+2,by-25,36,25,'#9a9a92');R(x+2,by-25,36,2,'#b4b4ac');for(var r=0;r<4;r++)R(x+2,by-20+r*5,36,1,'#80807a');for(var k=0;k<36;k+=9)R(x+2+k,by-25,1,25,'#80807a');h.stripe(x+2,by-27,36,2);
     [5,29].forEach(function(q){R(x+q,by-20,6,3,K);L(x+q+1,by-19,4,1,'#fff2c0')});R(x+14,by-17,12,17,K);R(x+15,by-16,10,16,'#f0b400');R(x+16,by-15,8,15,'#55585f');R(x+16,by-9,8,1,'#3a3e44');R(x+19,by-13,2,2,'#8ab0c4');
     R(x+20,by-33,1,6,'#6a6f78');L(x+19,by-35,3,2,'#f0b400');R(x+5,by-31,1,4,'#6a6f78');R(x+3,by-33,5,2,'#55585f');L(x+4,by-32,3,1,'#fff2c0');
     R(x+40,by-16,2,16,'#8a8f98');R(x+38,by-16,5,1,'#8a8f98');R(x+38,by-15,1,2,'#8a8f98');for(var k=0;k<3;k++)R(x+38+((k*2)%3),by-12+k*3,1,1,'rgba(200,230,240,.6)');h.wire(x,by-1,43)},
    school: function(R,L,x,by,t){var h=H(R,L);h.sh(x,by,42);
     if(t===0){R(x+2,by-14,1,14,'#6a5a44');R(x+26,by-14,1,14,'#6a5a44');R(x+1,by-16,27,3,K);R(x+2,by-15,25,1,'#c9a868');R(x+2,by-14,25,1,'#a8854f');for(var k=0;k<25;k+=4)R(x+2+k,by-13,2,1,'#c9a868');
      for(var b=0;b<3;b++){R(x+5+b*7,by-4,5,1,'#8a6a42');R(x+5+b*7,by-3,1,3,'#6a5238');R(x+9+b*7,by-3,1,3,'#6a5238')}
      R(x+30,by-14,12,10,K);R(x+31,by-13,10,8,'#2e5a40');R(x+32,by-11,4,1,'#e8e6dc');R(x+33,by-9,6,1,'#e8e6dc');R(x+32,by-7,3,1,'#e8e6dc');R(x+31,by-4,1,4,'#6a5238');R(x+40,by-4,1,4,'#6a5238');return}
     if(t===1){R(x+1,by-14,28,14,K);for(var k=0;k<26;k+=3)R(x+2+k,by-13,3,13,k%2?'#9a7650':'#a8845c');for(var a=0;a<30;a++)R(x+a,by-17+Math.round(Math.abs(15-a)/5),1,3,a%4?'#2a5a40':'#3a7a5a');
      h.win(x+4,by-10,6,5,1);h.win(x+20,by-10,6,5,1);R(x+12,by-9,6,9,K);R(x+13,by-8,4,8,'#5a3a24');R(x+13,by-24,1,6,'#6a5238');R(x+17,by-24,1,6,'#6a5238');R(x+12,by-25,7,1,'#6a5238');R(x+14,by-23,3,3,'#c9a040');R(x+15,by-20,1,1,'#8a6a20');
      R(x+32,by-11,1,11,'#6a6f78');R(x+40,by-11,1,11,'#6a6f78');R(x+32,by-11,9,1,'#6a6f78');R(x+35,by-10,1,6,'#8a8f98');R(x+34,by-4,3,1,'#d8644e');return}
     if(t===2){R(x,by-16,32,16,K);h.bricks(x+1,by-15,30,8,'#9a6448','#a87050','#d0b898');for(var a=0;a<34;a++)R(x-1+a,by-19+Math.round(Math.abs(16-a)/6),1,3,a%4?'#2a5a40':'#3a7a5a');
      R(x+11,by-27,10,10,K);R(x+12,by-26,8,9,'#d0b898');R(x+13,by-25,6,6,'#e8e6dc');R(x+15,by-24,1,3,K);R(x+16,by-22,2,1,K);for(var a=0;a<12;a++)R(x+10+a,by-29+Math.abs(6-a)/3,1,2,'#2a5a40');
      [3,22].forEach(function(q){h.win(x+q,by-12,7,6,1)});R(x+13,by-10,6,10,K);R(x+14,by-9,4,9,'#5a3a24');
      R(x+34,by-12,1,12,'#6a6f78');R(x+42,by-12,1,12,'#6a6f78');R(x+34,by-12,9,1,'#6a6f78');R(x+36,by-11,1,7,'#8a8f98');R(x+40,by-11,1,6,'#8a8f98');R(x+35,by-4,3,1,'#d8644e');R(x+39,by-5,3,1,'#6aaede');return}
     R(x,by-26,36,26,K);h.bricks(x+1,by-25,34,13,'#9a6448','#a87050','#d0b898');R(x+1,by-13,34,1,'#7a5040');[2,9,23,30].forEach(function(q){h.win(x+q,by-23,5,6,1);h.win(x+q,by-11,5,6,1)});R(x+15,by-11,6,11,K);R(x+16,by-10,4,10,'#5a3a24');
     R(x+13,by-37,10,11,K);R(x+14,by-36,8,10,'#d0b898');R(x+15,by-35,6,6,'#e8e6dc');R(x+17,by-34,1,3,K);R(x+18,by-32,2,1,K);for(var a=0;a<12;a++)R(x+12+a,by-39+Math.abs(6-a)/3,1,2,'#2a5a40');
     for(var a=0;a<38;a++)R(x-1+a,by-28,1,2,a%4?'#2a5a40':'#3a7a5a');h.solar(x+1,by-32,2);h.solar(x+24,by-32,2);
     R(x+38,by-10,1,10,'#6a6f78');R(x+42,by-10,1,10,'#6a6f78');R(x+38,by-10,5,1,'#8a8f98');R(x+38,by-5,5,1,'#8a8f98')}
    };
    return B;
  })();
  function campTier(lv) { return lv >= 10 ? 3 : lv >= 7 ? 2 : lv >= 4 ? 1 : 0; }
  /** 한 장면을 그린다(낮 또는 밤). */
  function drawCampScene(g, night, now) {
    var c = C.campOf(state), n = c.night, K = '#16110f', lights = [], raw = false, over = [];
    var R = function (x, y, w, h, col) { px(g, Math.round(x), Math.round(y), w, h, night && !raw ? campNight(col) : col); };
    var L = function (x, y, w, h, col) { lights.push([x, y, w, h, col || '#ffd98a']); if (!night) R(x, y, w, h, '#f0b878'); };
    g.imageSmoothingEnabled = false; g.drawImage(campBackdrop(night), 0, 0);
    // 송신탑의 붉은 등과 전파(주파수가 맞으면 밝다), 강 건너의 불
    raw = true; var blink = Math.floor(now / 500) % 2; R(17, 3, 3, 3, blink ? '#ff5a4a' : '#8a2a20'); if (night) [[88, 23], [156, 26], [112, 26]].forEach(function (f, i) { var fl = Math.floor(now / 170 + i) % 2; R(f[0], f[1], 3, 2, '#f08a3a'); R(f[0] + 1, f[1] - 1 - fl, 1, 1 + fl, '#ffd95a'); for (var k = 0; k < 4; k++) R(f[0] + 1 + k + Math.round(Math.sin(now / 900 + k) * 1), f[1] - 3 - k * 3, 2 + (k > 1 ? 1 : 0), 2, 'rgba(60,56,76,' + (0.8 - k * 0.15) + ')'); });
    var tuneHot = state.tune && state.tune.cool > C.TUNE_COOL - 0.6; if (state.antennas > 0) [[24, 8, 7], [27, 5, 11], [30, 2, 15]].forEach(function (q, i) { if (!tuneHot && (Math.floor(now / 350) + i) % 4 === 3) return; for (var a = 0; a < q[2]; a++) R(q[0] + Math.round(Math.sin(a / (q[2] - 1) * Math.PI) * 2), q[1] + a, 1, 1, tuneHot ? '#ffd95a' : night ? 'rgba(200,214,240,.5)' : 'rgba(255,226,160,.55)'); });
    raw = false; L(7, 39, 3, 3); L(4, 99, 2, 2);
    function lamp(x, by) { R(x, by - 14, 1, 14, '#3a342e'); R(x - 1, by - 15, 3, 2, '#55504a'); L(x - 1, by - 13, 3, 1); }
    lamp(26, 142);      // 4.3.7: 단 위의 가로등은 뺐다(넓어진 건물과 겹쳤다. 밤에는 건물 창이 대신 밝다)
    raw = true; var ff = Math.floor(now / 140) % 2; R(20, 137 - ff, 1, 3 + ff, '#ffd95a'); R(19, 138, 3, 1, '#f08a3a'); raw = false;
    // 아홉 자리. aim: 사람이 가는 자리(4.3.8: 이장이 켜져 있으면 이장이 보낼 자리. 전에는 깃발만 표시해서, 깃발 자리가 막히면 이장이 어디로 보내는지 안 보였다)
    var aim = !n && C.elderOn(state) ? C.elderTarget(state) || c.flag : c.flag;
    C.SETTLE.forEach(function (d) {
      var p = campPlot(d), x = p.x, by = p.by, lv = C.settleLv(state, d.id), why = C.settleBlock(state, d.id), work = C.settleWork(state, d.id), need = C.settleNeed(state, d.id), broken = C.settleBroken(state, d.id), col = CAMP_COL[d.col];
      if (lv > 0) { CAMP_ART[d.id](R, L, x, by, campTier(lv));
        raw = true; over.push(function () { raw = true; if (aim !== d.id) { raw = false; return; }      /* 4.3.4: 단계는 고른 건물에만 보인다(모든 건물에 숫자를 달면 빽빽했다) */ var bz = work > 0 && need > 0;      /* 4.7.2 짓는 중이면 단계 숫자를 줄 오른쪽 끝에 둔다(전에는 차오르는 줄이 숫자를 덮었다) */ if (lv <= 3) { var px0 = bz ? x + CAMP_W - 16 : x + 15; for (var k = 0; k < 3; k++) { R(px0 + k * 5, by + 3, 4, 2, K); R(px0 + 1 + k * 5, by + 3, 2, 1, k < lv ? col : '#4a443c'); } } else { var ds = String(lv), dw = ds.length * 4 + 1, cx0 = bz ? x + CAMP_W - (dw >> 1) - 2 : x + 22; R(cx0 - (dw >> 1) - 1, by + 2, dw + 2, 7, K); for (var di = 0; di < ds.length; di++) spr(g, cx0 - (dw >> 1) + di * 4, by + 3, CAMP_DIGIT[+ds.charAt(di)], { '#': col }); } raw = false; });
        if (broken) { R(x, by - 30, CAMP_W, 30, 'rgba(20,10,6,.5)'); for (var f = 0; f < 3; f++) { var fx = x + 7 + f * 13, fl = Math.floor(now / 120 + f) % 2; R(fx, by - 8 - fl, 3, 5 + fl, '#f08a3a'); R(fx + 1, by - 10 - fl, 1, 3, '#ffd95a'); var sa = ((now + f * 700) % 2400) / 2400; R(fx + 1 + sa * 3, by - 11 - sa * 12, 2, 1, 'rgba(60,56,64,' + (0.8 - sa * 0.7).toFixed(2) + ')'); } } raw = false;
      } else {
        var lock = why === 'prev' || why === 'locked'; R(x + 2, by - 6, 1, 6, '#6a5a44'); R(x + 40, by - 6, 1, 6, '#6a5a44'); for (var e = 3; e < 40; e += 3) R(x + e, by - 5 + (e % 2), 2, 1, lock ? '#4a443c' : '#c9bc8a');
        if (!(work > 0)) { R(x + 21, by - 12, 1, 12, '#6a5a44'); R(x + 17, by - 17, 9, 6, K); raw = !lock; R(x + 18, by - 16, 7, 4, lock ? '#3a342e' : col); if (!lock) { R(x + 21, by - 16, 1, 4, '#fff'); R(x + 19, by - 14, 5, 1, '#fff'); } raw = false; }
      }
      if (work > 0 && need > 0) {      // 놓는 중: 차오르는 노란 줄(4.3.8: 비계 칸은 뺐다. 줄만으로 짓는 중인 걸 안다고 하셨다)
        var bw = aim === d.id && lv > 0 ? CAMP_W - (lv <= 3 ? 17 : String(lv).length * 4 + 5) : CAMP_W;      // 4.7.2 단계 숫자가 보일 때는 줄을 그만큼 짧게
        over.unshift(function () { raw = true; R(x - 1, by + 3, bw, 4, K); R(x, by + 4, Math.max(1, Math.round((bw - 2) * work / need)), 2, '#f0b400'); raw = false; });
      }
      if (aim === d.id) { raw = true; var bc = '#e8e6dc', X = x - 2, Y = by - 42, W = CAMP_W + 4, H = 50; R(X, Y, 5, 1, bc); R(X, Y, 1, 5, bc); R(X + W - 5, Y, 5, 1, bc); R(X + W - 1, Y, 1, 5, bc); R(X, Y + H - 1, 5, 1, bc); R(X, Y + H - 5, 1, 5, bc); R(X + W - 5, Y + H - 1, 5, 1, bc); R(X + W - 1, Y + H - 5, 1, 5, bc); raw = false; }
    });
    over.forEach(function (f) { f(); });
    // 사람(3×6)과 무리
    var SH = ['#3f5f7a', '#8a8a52', '#b8402e', '#6b4a3a', '#c9c7ba', '#5a7a3a', '#9a5ac8', '#d8a03a'];
    function man(x, y, i, carry, gun) { R(x, y, 3, 2, '#e6c9a0'); R(x, y, 3, 1, i % 3 ? '#3a3028' : i % 2 ? '#6b4a3a' : '#17180f'); R(x, y + 2, 3, 2, gun ? '#4a6a3a' : SH[i % SH.length]); R(x, y + 4, 1, 2, '#2a2e36'); R(x + 2, y + 4, 1, 2, '#2a2e36'); if (carry) { R(x + 3, y + 1, 2, 2, K); R(x + 3, y + 1, 2, 1, '#c9a868'); } if (gun) R(x + 3, y + 2, 3, 1, '#17180f'); }
    function zed(x, y, i) { R(x, y, 3, 2, i % 2 ? '#7fb85a' : '#6aa85a'); R(x + (i % 2 ? 0 : 2), y, 1, 1, '#17180f'); R(x, y + 2, 3, 2, ['#6b4a3a', '#3f5f7a', '#55585f'][i % 3]); R(x + 3, y + 2, 1, 1, '#7fb85a'); R(x, y + 4, 1, 2, '#3a3a36'); R(x + 2, y + 4, 1, 2, '#3a3a36'); }
    if (!n) C.SETTLE.forEach(function (d, di) { var lv = C.settleLv(state, d.id); if (!lv || C.settleBroken(state, d.id)) return; var p = campPlot(d); for (var k = 0; k < Math.min(2, lv); k++) man(p.x + 6 + k * 28 + Math.round(Math.sin(now / 1100 + di * 2 + k * 3) * 4), p.by - 6, di + k); });
    var free = n ? C.guardPool(state) : C.settleFree(state), crowd = free <= 0 ? 0 :      /* 4.3.9: 습격 때도 문 앞에 아직 세우지 않은 사람이 보인다 */ Math.min(9, 1 + Math.floor(Math.log(free + 1) / Math.LN10 * 1.6));
    [12, 16, 8, 22, 4, 27, 19, 30, 14].slice(0, crowd).forEach(function (qx, i) { man(qx, 136 - ((Math.floor(now / 600) + i) % 5 === 0 ? 1 : 0), i); });
    campWalk = campWalk.filter(function (w) { return now - w.at < w.ms; });
    campWalk.forEach(function (w, wi) { var tt = (now - w.at) / w.ms; if (tt < 0) return; var pts = w.path, seg = Math.min(pts.length - 2, Math.floor(tt * (pts.length - 1))), lt = tt * (pts.length - 1) - seg, a = pts[seg], b = pts[seg + 1]; man(a[0] + (b[0] - a[0]) * lt, a[1] + (b[1] - a[1]) * lt - (Math.floor(now / 110 + wi) % 2), wi + 3, !w.gun, w.gun); });
    (c.strays || []).forEach(function (s, si) { var q = campStrayPos(s), wv = Math.floor(now / 160 + si) % 2; man(q[0] - 4, q[1] - 3, s.id); man(q[0], q[1] - 3 - wv, s.id + 1); R(q[0] + 1, q[1] - 5 - wv, 1, 2, '#e6c9a0'); if (s.t / C.STRAY_TIME < 0.5) zed(q[0] + (s.side === 0 ? -5 : 5), q[1] - 3, si); });
    // 습격: 쪽마다 붙은 무리, 그쪽에 선 사람들, 깎인 자리
    if (n) {
      var zAll = Math.min(60, 16 + (c.nightLv || 0) * 2), into = Math.max(0, 1 - ((n.t0 || C.RAID_SECONDS) - n.t) / 2.5);      // 4.7.2 더 많이, 그리고 처음 2.5초는 바깥에서 몰려 들어온다
      for (var sd = 0; sd < 3; sd++) {
        var zN = Math.round(zAll * n.w[sd]), gN = Math.round(Math.min(1, n.g[sd] / C.sideNeed(n, sd)) * 8), dmg = 1 - Math.max(0, n.fences[sd]);
        for (var zi = 0; zi < zN; zi++) { var uu = ((zi * 37 + sd * 11) % 100) / 100, jig = Math.floor(now / 200 + zi) % 2; var off = Math.round(into * (18 + (zi % 5) * 4)); if (sd === 0) zed(1 + (zi % 3) * 2 + jig - off, 116 + (zi % 4) * 5 + (zi % 2), zi); else if (sd === 1) zed(180 + (zi % 2) - jig + off, 40 + uu * 96, zi); else zed(14 + uu * 160, 147 + (zi % 2) - jig + off, zi); }
        for (var gi = 0; gi < gN; gi++) { if (sd === 0) man(12 + gi * 3, 136 - (gi % 2), gi, 0, 1); else if (sd === 1) man(174 - (gi % 3) * 4, CAMP_FL[gi % 3] - 6, gi, 0, 1); else man(48 + gi * 16, 136, gi, 0, 1); }
        raw = true; if (gN > 0 && zN > 0 && Math.floor(now / 90 + sd) % 3 === 0) { if (sd === 0) R(4, 137, 5, 1, '#ffd95a'); else if (sd === 1) R(177, CAMP_FL[(now / 90 | 0) % 3] - 4, 5, 1, '#ffd95a'); else R(50 + ((now / 90 | 0) * 29 % 110), 142, 1, 4, '#ffd95a'); }
        for (var di2 = 0; di2 < Math.round(dmg * 6); di2++) { if (sd === 0) R(1 + (di2 % 2) * 7, 124 + di2 * 3, 2, 2, '#f08a3a'); else if (sd === 1) R(180 + (di2 % 2), 40 + di2 * 16, 3, 3, '#f08a3a'); else R(20 + di2 * 26, 144, 3, 1, '#f08a3a'); } raw = false;
      }
    }
    // 불빛: 밤에는 제 색으로 다시 밝히고, 등 아래에는 점을 성기게 찍어 번지게 한다(네모로 깔지 않는다)
    raw = true;
    if (night) {
      lights.forEach(function (l) { R(l[0], l[1], l[2], l[3], l[4]); if (l[2] >= 3 && l[3] >= 3) { R(l[0] - 1, l[1] - 1, l[2] + 2, 1, 'rgba(255,217,138,.22)'); R(l[0] - 1, l[1] + l[3], l[2] + 2, 1, 'rgba(255,217,138,.22)'); R(l[0] - 1, l[1], 1, l[3], 'rgba(255,217,138,.22)'); R(l[0] + l[2], l[1], 1, l[3], 'rgba(255,217,138,.22)'); } });
      [[26, 129]].forEach(function (q) { for (var yy = 0; yy < 13; yy++) { var w2 = Math.round(1 + yy / 13 * 5); for (var xx = -w2; xx <= w2; xx++) if ((xx + yy) % 2 === 0) R(q[0] + xx, q[1] + yy, 1, 1, 'rgba(255,217,138,.20)'); } });
      for (var a2 = 0; a2 < 6; a2++) for (var bb = -a2; bb <= a2; bb++) if ((a2 + bb) % 2 === 0) R(20 + bb, 141 - a2, 1, 1, 'rgba(240,138,58,.22)');
    }
    if (n) for (var sb = 0; sb < 3; sb++) {      // 쪽마다: 모자라면 붉게(몰린 쪽은 깜빡인다), 남은 벽이 줄로 보인다
      var band = sb === 0 ? [0, 80, 34, 62] : sb === 1 ? [164, 30, 20, 112] : [34, 142, 150, 18], hot = sb === n.side, weak = C.sideHold(state, sb) < 1 && n.w[sb] > 0.02;
      if (weak) R(band[0], band[1], band[2], band[3], 'rgba(216,69,58,' + (hot ? (Math.floor(now / 250) % 2 ? '.3' : '.16') : '.08') + ')');
      var bx2 = sb === 0 ? 3 : sb === 1 ? 152 : 78, by2 = sb === 0 ? 112 : sb === 1 ? 38 : 152, fe = Math.max(0, n.fences[sb]); R(bx2 - 1, by2 - 1, 28, 5, K); R(bx2, by2, Math.round(26 * fe), 3, fe > 0.5 ? '#7fb85a' : fe > 0.25 ? '#e98a3c' : '#ff5a4a');
    }
    raw = false;
  }
  function drawCamp() {
    var cv = $('campscene'); if (!cv) return;
    var g = cv.getContext('2d'), now = Date.now(), isNight = !!C.campOf(state).night;
    if (isNight !== campWasNight) { campWasNight = isNight; campNightAt = now; }
    var bl = Math.min(1, (now - campNightAt) / 1200), amt = isNight ? bl : 1 - bl;      // 0 = 낮, 1 = 밤. 1.2초에 걸쳐 겹쳐 넘어간다
    if (amt <= 0 || amt >= 1) drawCampScene(g, amt >= 1, now);
    else { if (!campTmp) { campTmp = document.createElement('canvas'); campTmp.width = 184; campTmp.height = CAMP_HT; } drawCampScene(g, false, now); drawCampScene(campTmp.getContext('2d'), true, now); g.globalAlpha = amt; g.drawImage(campTmp, 0, 0); g.globalAlpha = 1; }
    if (campFlash && now - campFlash.at < 400) { var fa = 1 - (now - campFlash.at) / 400; g.fillStyle = (campFlash.kind === 'done' ? 'rgba(240,180,0,' : campFlash.kind === 'held' ? 'rgba(127,184,90,' : 'rgba(216,69,58,') + (0.4 * fa).toFixed(2) + ')'; if (campFlash.rect) g.fillRect(campFlash.rect[0], campFlash.rect[1], campFlash.rect[2], campFlash.rect[3]); else g.fillRect(0, 0, 184, CAMP_HT); }
    cv.classList.toggle('ward-shake', !!(campFlash && campFlash.kind === 'breach' && now - campFlash.at < 300));
  }
  /** 울타리 밖 무리의 자리(도트): 0 서쪽 언덕 비탈 · 1 동쪽 벽 앞 · 2 남쪽 비탈 아래. */
  function campStrayPos(s) { return s.side === 0 ? [8, 82 + s.u * 34] : s.side === 1 ? [174, CAMP_FL[Math.min(2, Math.floor(s.u * 3))] - 3] : [46 + s.u * 124, 150]; }
  /** 문에서 그 자리까지의 길(계단을 오른다). */
  function campPath(d) { var p = campPlot(d), pts = [[8, 136], [34, 136]]; if (d.row <= 1) pts.push([44, 96]); if (d.row === 0) { pts.push([36, 96]); pts.push([44, 56]); } pts.push([p.x + 14, p.by - 6]); return pts; }
  function campSendWalkers(path, n, gun) { var now = Date.now(); for (var k = 0; k < n; k++) campWalk.push({ at: now + k * 130, ms: 1300, path: path, gun: !!gun }); if (campWalk.length > 40) campWalk = campWalk.slice(-40); }
  function renderCamp() {
    C.campSeen(state);      // 이 화면을 보고 있는 동안은 습격까지의 시간이 간다
    var c = C.campOf(state), n = c.night, free = C.settleFree(state), has = C.survivorRate(state) > 0 || state.survivors > 0, started = C.settleCount(state) >= 1, lvN = c.nightLv || 0;
    var ttl = $('camp-title'), head = $('camp-head'); setText(ttl, n ? '습격' : '정착지'); ttl.classList.toggle('raid', !!n); setText(head, lvN > 0 ? lvN + '단계' : ''); head.classList.remove('bad');
    /* 띠: 생존자(낮에는 놓을 수 있는 사람 = '일할 생존자', 습격 때는 아직 세우지 않은 사람 = '싸울 생존자') · 습격까지 남은 시간. 4.3.1: 낮과 밤에 세는 사람이 다르니 어느 쪽인지 적는다 */
    // 4.3.3: 띠에는 늘 모인 생존자 전체를 적는다(낮과 밤에 다른 수를 같은 이름으로 적어 말이 안 됐다)
    var s0 = $('camp-s0'), s1 = $('camp-s1'); setText(s0, IC.people + fmt(Math.floor(state.survivors || 0)) + '명'); setText(s1, n ? (n.final ? '최후의 밤 ' : '습격 ') + clock(Math.max(0, n.t)) : started ? '습격까지 ' + clock(Math.max(0, C.RAID_EVERY - (c.clock || 0))) : ''); var s1c = n ? 'bad' : 'has'; if (s1.className !== s1c) s1.className = s1c;
    var gb = $('camp-guard'); if (gb.hidden !== !n) gb.hidden = !n;
    var er = $('camp-elder-row'), hasE = (state.upgrades.elder || 0) > 0; if (er.hidden !== !hasE) er.hidden = !hasE; if (hasE && $('camp-elder').checked !== C.elderOn(state)) $('camp-elder').checked = C.elderOn(state);
    if (n) CAMP_SIDE.forEach(function (nm, k) { var b = $('camp-g' + k), h = C.sideHold(state, k), key = nm + Math.round(h * 100) + (k === n.side); if (b.getAttribute('data-k') !== key) { b.setAttribute('data-k', key); b.innerHTML = ''; b.appendChild(document.createTextNode(nm)); b.appendChild(el('small', '', Math.round(h * 100) + '%')); } b.className = (k === n.side && h < 1 ? 'hot' : '') + (h >= 1 ? ' ok' : ''); });
    if (!n && started) sc0 = C.raidNeed(state);
    /* 문 앞의 생존자(지금 놓을 수 있는 수): 문 앞 무리 위에 작게. 습격 때는 숨긴다(모두가 싸우러 나가므로) */
    var gl = document.getElementById('camp-gate') || (function () { var e = el('span', 'plot-need can', ''); e.id = 'camp-gate'; e.style.left = (16 / 184 * 100) + '%'; e.style.top = (132 / CAMP_HT * 100) + '%'; $('camp-wrap').appendChild(e); return e; })();
    /* 4.3.9: 습격 때도 문 앞의 수를 띄운다. 습격에는 아직 어느 쪽에도 세우지 않은 생존자(guardPool). 왜(해 보신 말씀): 밤이 되면 세울 사람이 몇 남았는지 안 보여서 답답했다 */
    var gShow = has, gN = n ? C.guardPool(state) : free; if (gl.hidden !== !gShow) gl.hidden = !gShow;
    if (gShow) { setText(gl, fmt(gN) + '명'); var gc = 'plot-need' + (n && gN < 1 ? ' broken' : ' can'); if (gl.className !== gc) gl.className = gc; }
    /* 자리 위의 숫자(더 놓아야 하는 사람): 고른 자리와, 문 앞의 사람으로 지금 끝낼 수 있는 자리에만 */
    var wrapN = $('camp-wrap');
    C.SETTLE.forEach(function (d) { var id = 'need-' + d.id, lb = document.getElementById(id), p = campPlot(d), why = C.settleBlock(state, d.id), needN = C.settleNeed(state, d.id), leftN = needN - C.settleWork(state, d.id), show = !n && needN > 0 && why !== 'prev' && why !== 'locked' && (c.flag === d.id || (free >= leftN && free > 0));
      if (!lb) { lb = el('span', 'plot-need', ''); lb.id = id; lb.style.left = ((p.x + CAMP_W / 2) / 184 * 100) + '%'; lb.style.top = ((p.by - 12) / CAMP_HT * 100) + '%'; wrapN.appendChild(lb); }
      if (lb.hidden !== !show) lb.hidden = !show; if (show) { setText(lb, fmt(leftN) + '명'); var cls = 'plot-need' + (C.settleBroken(state, d.id) ? ' broken' : free >= 1 ? ' can' : ''); if (lb.className !== cls) lb.className = cls; } });
    var seenS = {};
    (c.strays || []).forEach(function (s) { var id = 'stray-' + s.id, b = document.getElementById(id), q = campStrayPos(s); seenS[id] = 1;
      if (!b) { b = el('button', 'stray-dot', '!'); b.type = 'button'; b.id = id; b.setAttribute('aria-label', '울타리 밖의 생존자를 들인다'); b.style.left = (Math.max(9, Math.min(175, q[0])) / 184 * 100) + '%'; b.style.top = (Math.min(150, q[1] - 2) / CAMP_HT * 100) + '%'; b.addEventListener('click', function (e) { e.stopPropagation(); if (campRescueFn) campRescueFn(s.id); }); wrapN.appendChild(b); }
      var lf = Math.max(0, s.t / (s.t0 || C.STRAY_TIME)); b.style.setProperty('--p', lf.toFixed(3)); b.classList.toggle('late', lf < 0.35); });
    Array.prototype.slice.call(wrapN.querySelectorAll('.stray-dot')).forEach(function (b) { if (!seenS[b.id]) b.remove(); });
    drawCamp();
    var sc = $('campscene'); sc.classList.toggle('tappable', has); sc.setAttribute('data-free', free); sc.setAttribute('data-levels', C.settleLevels(state)); sc.setAttribute('data-raid', n ? n.side : ''); sc.setAttribute('data-guards', n ? n.guards : 0); sc.setAttribute('data-flag', c.flag || ''); sc.setAttribute('data-need', sc0);
    /* 기록 줄은 처음 몇 번의 안내에만 쓴다(그 뒤로는 비운다) */
    var note = !has ? '안테나를 세우면 생존자가 모여요' : (state.sendsRun || 0) < 3 ? '자리를 누르면 생존자가 가서 지어요' : (state.straysRun || 0) < 3 ? '울타리 밖에서 손 흔드는 생존자를 누르면 들어와요' : n && (state.nightsHeld || 0) + (state.campBreaches || 0) < 2 ? '무리가 몰리는 쪽에 생존자를 세워요' : '';
    var nt = $('camp-note'); setText(nt, note); if (nt.hidden !== !note) nt.hidden = !note;
  }
  function wireCamp() {
    function campPop(xd, yd, text, cls) {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var wrap = $('camp-wrap'); if (!wrap || wrap.querySelectorAll('.ward-pop').length > 10) return;
      var s = el('span', 'ward-pop' + (cls ? ' ' + cls : ''), text); s.style.left = (Math.max(22, Math.min(162, xd)) / 184 * 100) + '%'; s.style.top = (yd / CAMP_HT * 100) + '%';
      s.addEventListener('animationend', function () { s.remove(); }); wrap.appendChild(s);
    }
    campPopFn = campPop;
    function guard(side) {
      var r = C.sendGuard(state, side); if (!r.ok) { if (r.reason === 'people') campPop(92, 60, '세울 생존자가 없어요', 'bad'); return; }
      var sd = r.side, to = sd === 0 ? [14, 136] : sd === 1 ? [172, 96] : [100, 136];
      campSendWalkers(sd === 1 ? [[60, 136], [34, 136], [44, 96], to] : [[60, 136], to], 3, true); campPop(to[0], to[1] - 14, (r.moved >= 0 ? '옮김 ' : '+') + fmt(r.sent), ''); sfx('fortify'); buzz(10); render();
    }
    [0, 1, 2].forEach(function (k) { $('camp-g' + k).addEventListener('click', function () { guard(k); }); });
    $('camp-elder').addEventListener('change', function () { if (!C.setElder(state, $('camp-elder').checked).ok) return; sfx('click'); Store.save(); render(); });      // 4.3.8: 이장을 켜고 끈다
    $('t7-dial').addEventListener('click', function () { $('t7-tune').click(); });      // 주파수 칸을 눌러 맞춘다(송신 기사가 있으면 알아서 맞춘다)
    $('campscene').addEventListener('click', function (e) {
      var cv = $('campscene'), rc = cv.getBoundingClientRect(), key = !(e.clientX > 0) && !(e.clientY > 0), c = C.campOf(state);
      var x = (e.clientX - rc.left) / rc.width * 184, y = (e.clientY - rc.top) / rc.height * CAMP_HT;
      if (key) { if (c.strays && c.strays.length) rescue(c.strays[0]); else if (c.night) guard(-1); else if (c.flag) place(c.flag); return; }
      var near = null, nd = 14; (c.strays || []).forEach(function (s) { var q = campStrayPos(s), d = Math.max(Math.abs(q[0] - x), Math.abs(q[1] - y)); if (d < nd) { nd = d; near = s; } }); if (near) { rescue(near); return; }
      if (x < 30 && y < 48) { $('t7-tune').click(); return; }      // 송신탑: 주파수를 맞춘다
      var hit = null; C.SETTLE.forEach(function (d) { var p = campPlot(d); if (x >= p.x - 2 && x <= p.x + CAMP_W + 2 && y >= p.by - CAMP_H + 4 && y <= p.by + 3) hit = d;      /* 4.3.7: 단마다 40 줄씩 겹치지 않게 나눈다 */ });
      if (hit) { place(hit.id); return; }
      if (c.night) { if (x < 34) guard(0); else if (x > 174) guard(1); else if (y > 142) guard(2); }
    });
    campRescueFn = function (id) { var c2 = C.campOf(state), s2 = (c2.strays || []).filter(function (q) { return q.id === id; })[0]; if (s2) rescue(s2); };
    function rescue(s) {
      var q = campStrayPos(s), r = C.rescueStray(state, s.id); if (!r.ok) return;
      campSendWalkers(s.side === 1 ? [[q[0], q[1] - 3], [60, q[1] - 3]] : s.side === 0 ? [[q[0], q[1]], [8, 136], [20, 136]] : [[q[0], 142], [20, 136]], 3, false); campPop(q[0], Math.min(132, q[1] - 14), '+' + fmt(Math.floor(r.gain)) + '명', 'done'); sfx('buy'); buzz(12); Store.save(); render();
    }
    campPlaceFn = function (id) { place(id); };
    function place(id) {
      var d = C.SETTLE.filter(function (q) { return q.id === id; })[0], p = campPlot(d), c = C.campOf(state), fresh = c.flag !== id, r = C.buildSettle(state, id);
      if (fresh && C.settleBlock(state, id) !== 'prev') campPop(p.x + 22, p.by - 46, d.name + ' · ' + d.desc, '');      // 처음 고른 자리: 무엇을 하는 건물인지 한 번 뜬다(카드를 없앤 대신)
      if (!r.ok) { if (r.reason === 'people' || r.reason === 'done') { c.flag = id; if (r.reason === 'people') campPop(p.x + 19, p.by - 24, '놓을 생존자가 없어요', 'bad'); render(); } return; }
      campSendWalkers(campPath(d), Math.min(5, 2 + Math.floor(r.sent / Math.max(1, r.need) * 20)), false); campPop(p.x + 19, p.by - 26, '+' + fmt(r.sent) + '명', '');
      if (r.done) campDone(d, r.lv, r.repaired, false); else { sfx('click'); buzz(8); }
      Store.save(); render();
    }
  }
  /** 다 놓았다: 팝업 없이, 그 자리의 반짝임과 뜨는 글 · 일지 한 줄로만 알린다. */
  function campDone(d, lv, repaired, auto) {
    var p = campPlot(d); campFlash = { at: Date.now(), kind: 'done', rect: [p.x - 2, p.by - 40, CAMP_W + 4, 46] };
    if (campPopFn) campPopFn(p.x + 22, p.by - 44, repaired ? d.name + ' 고침' : d.name + ' ' + lv + '단계', 'done');
    log(repaired ? d.name + (C.hasBatchim(d.name) ? '을' : '를') + ' 고쳤다.' : lv === 1 ? d.name + (C.hasBatchim(d.name) ? '이' : '가') + ' 섰다. ' + d.desc + '.' : d.name + (C.hasBatchim(d.name) ? '이' : '가') + ' ' + lv + '단계가 됐다.', 'good');
    if (!auto || (tab === 'z6' && pane === 'play')) { sfx('goal'); buzz(25); }
  }
  var settleBuilt = '';      // 방금 지은 건물(한 번 반짝인다)
  function renderSettle() {
    // 혈청: 가운데 줄의 건물이 문턱이다
    var stage = state.serumStage, sMax = C.SERUM_COSTS.length, sCost = C.serumCost(state), need = C.serumNeeds(state), rNext = C.rescueNext(state);
    Array.prototype.forEach.call($('serum-steps').children, function (i, n) { i.className = n < stage ? 'on' : ''; });
    /* 4.7.5 문턱(밤 단계 · 건물 단계 · 최후의 밤). 단추는 막힌 까닭을 차례로 하나만 적는다: 건물 → 문턱 → 최후의 밤 → 물자 */
    /* 4.7.8 다음 단계의 할 일을 한 줄씩 적고, 채운 것에는 ✓(무엇을 하면 되는지, 얼마나 왔는지가 보이게) */
    var ck = function (done, t) { return (done ? '✓ ' : '· ') + t; };
    var gate = C.serumGate(state), gateTxt = gate ? ['혈청 ' + gate.stage + '단계에 필요한 것',
      ck(gate.nightNow >= gate.night, '습격을 막아 밤 단계 ' + Math.min(gate.nightNow, gate.night) + ' / ' + gate.night),
      ck(gate.lvNow >= gate.lvSum, '건물 단계 합 ' + Math.min(gate.lvNow, gate.lvSum) + ' / ' + gate.lvSum),
      gate.final ? ck(gate.finalHeld, '최후의 밤 막기') : '',
      ck(sCost <= state.supplies, IC.supply + fmt(Math.min(state.supplies, sCost)) + ' / ' + fmt(sCost))].filter(Boolean).join('\n') : '';
    var wantFinal = !!gate && !need && gate.base && gate.final && !gate.finalHeld, nightOn = !!(state.camp && state.camp.night);
    var sb = $('serum'); sb.classList.toggle('final', wantFinal);
    setText(sb, stage >= sMax ? '혈청을 완성했다' : need ? '혈청 ' + (stage + 1) + '단계 · ' + (stage + 1 >= sMax && !need.serum ? '정착지를 다 지어야 해요' : '가운데 줄의 다음 건물이 필요해요')
      : !gate.base ? '혈청 ' + (stage + 1) + '단계 · 습격을 막고 건물을 키워요' : wantFinal ? (nightOn ? '습격이 끝나면 최후의 밤을 맞을 수 있어요' : '최후의 밤을 맞는다') : '혈청 ' + (stage + 1) + '단계 · ' + IC.supply + fmt(sCost));
    sb.disabled = stage >= sMax || !!need || (gate && !gate.base) || (wantFinal ? nightOn : !(sCost <= state.supplies));
    var ro = C.rescueOffer(state), rb = $('rescue-send');      // 4.8.7 구조대 보내기
    if (rb) { rb.hidden = !ro; if (ro) { setText(rb, '구조대 보내기 · ' + IC.supply + fmt(ro.cost) + ' → ' + IC.people + '+' + fmt(ro.gain) + '명'); rb.disabled = !(state.supplies >= ro.cost); } }
    setText($('serum-note'), (gateTxt ? gateTxt + '\n' : '') + '혈청 ' + stage + ' / ' + sMax + '단계' + ((state.ended || 0) >= 1 ? '\n구조한 생존자 누적 ' + fmt(Math.floor(state.rescued)) + '명 · 생산 +' + Math.round((C.rescueMult(state) - 1) * 100) + '%' + (rNext ? ' · 다음 ' + fmt(rNext) + '명' : ' · 최대') : ''));
  }
  /** 순찰·직접 방송 단추를 그린다(밤샘 연구와 같은 모양). */
  function renderPush(id, label) {
    var p = state.push[id], b = $('push-' + id), on = p.left > 0;
    b.disabled = on || p.cool > 0 || !(C.zevReward(state, id, false) > 0);
    b.className = 'surge' + (on ? ' on' : '');
    setText(b, on ? label + ' 중 ' + Math.ceil(p.left) + '초' : p.cool > 0 ? '다음 ' + label + ' ' + clock(p.cool) : label + ' ×' + C.PUSH_MULT);
    fill(b, on ? p.left / C.PUSH_SECONDS : p.cool > 0 ? 1 - p.cool / C.PUSH_COOL : 0);
  }
  /** 사건 칸 하나를 그린다. */
  function renderZoneEvent(id) {
    var ev = state.zev && state.zev[id], box = $('zev-' + id), t = ZEV_TEXT[id];
    box.hidden = !ev;
    if (!ev) return;
    setText($('zev-' + id + '-left'), clock(ev.left));
    var reward = C.zevReward(state, id, false);
    setText($('zev-' + id + '-text'), t.lead);
    setText($('zev-' + id + '-now'), t.now + ' · ' + (id === 'tower' ? IC.people + '+' + fmt(reward) + '명' : IC.supply + '+' + fmt(reward)));
    if (t.boost) {
      var cur = id === 'rail' ? state.railBoost : state.guardBoost, full = cur >= C.ZEV_BOOST_MAX - 1e-9, bb = $('zev-' + id + '-boost');
      bb.disabled = full;
      setText(bb, full ? t.what + ' +' + Math.round(cur * 100) + '% · 최대' : t.boost + ' · ' + t.what + ' +' + Math.round(C.ZEV_BOOST * 100) + '% (현재 +' + Math.round(cur * 100) + '% / 최대 +' + Math.round(C.ZEV_BOOST_MAX * 100) + '%)');
    }
  }
  function wireContract() {      // 5.4.0: 3구역 납품 의뢰가 없어졌다(큰 광차는 장면 안에서 눌러 보낸다)
  }
  function wirePerkReroll() {
    // 2.8.5: 다시 뽑기도 한 번 더 묻는다. 횟수가 정해져 있는데, 화면을 막 누르다 창이 뜨면 그대로 눌려 한 번을 날렸다.
    // 확인 창은 뜬 뒤 0.5초 동안 "다시 뽑기"를 받지 않는다(특전 고르기와 같은 보호).
    $('perk-reroll').addEventListener('click', function () {
      var left = C.rerollsLeft(state);
      if (!(left > 0)) return;
      confirmBox('특전 다시 뽑기', '후보 셋을 새로 뽑을까요? 이번 회차에 ' + left + '번 남았어요.', '취소', '다시 뽑기', function () {
        var r = C.rerollPerks(state, Math.random);
        if (!r.ok) return;
        log('특전 후보를 다시 뽑았다.', '');
        sfx('click'); Store.save(); render();
      }, 500);
    });
  }
  /* ---------- 특전 고르기 ---------- */
  /** 골라야 할 특전이 있으면 선택 창을 띄운다. 게임은 뒤에서 계속 진행된다. */
  function renderPerkChoice() {
    // 일지 창이 떠 있는 동안에는 특전 창을 띄우지 않는다: 목표를 채우면 일지와 특전이 한꺼번에 열려 두 창이 겹쳤다. 일지를 닫으면 이어서 뜬다
    if (!$('story').hidden) { if (!$('perk').hidden) { $('perk').hidden = true; perkShown = ''; } return; }
    var key = state.pendingPerks.join(',') + '|' + C.rerollsLeft(state);
    if (key === perkShown) return;
    perkShown = key;
    var box = $('perk-list');
    box.textContent = '';
    if (!state.pendingPerks.length) { $('perk').hidden = true; return; }
    setText($('perk-lead'), (state.perkFrom === 'boss' ? '변이체를 막아냈어요.' : '구역 미션을 채웠어요.') + ' 하나를 골라 주세요. 이번 회차가 끝날 때까지 남아요.');
    state.pendingPerks.forEach(function (id) {
      var def = null;
      C.PERKS.forEach(function (k) { if (k.id === id) def = k; });
      if (!def) return;
      var btn = el('button', 'sync-pick'), name = el('b', '', def.name);
      btn.type = 'button';
      // 2.9.0: 한도가 있는 특전(채혈)은 마지막 레벨에 '최대'를 붙인다
      var lvText = 'Lv ' + state.perks[id] + ' → ' + (state.perks[id] + 1) + (def.max > 0 ? (state.perks[id] + 1 >= def.max ? ' (최대)' : ' / ' + def.max) : '');
      name.setAttribute('data-lv', lvText);
      btn.appendChild(name);
      btn.appendChild(el('span', '', '레벨당 ' + def.desc));
      // 고르기 전에 한 번 더 묻는다(2.8.1). 다른 것을 연달아 누르던 중에 특전 창이 뜨면, 읽기도 전에 누른 자리의 특전이 골라졌다.
      // 확인 창의 '고른다'는 뜬 뒤 0.5초 동안 눌리지 않는다: 연달아 누르던 손이 확인까지 눌러 버리지 않게.
      btn.addEventListener('click', function () {
        confirmBox('특전 고르기', '〈' + def.name + '〉 ' + lvText + '\n레벨당 ' + def.desc + '\n이 특전을 고를까요?', '다시 본다', '고른다', function () {
          var r = C.choosePerk(state, id);
          if (!r.ok) return;
          log('특전을 골랐다: ' + def.name + ' Lv ' + r.level + '.', 'good');
          sfx('perk'); Store.save(); render();
        }, 500);
      });
      box.appendChild(btn);
    });
    // 다시 뽑기(영구 특성): 남은 횟수가 있을 때만 단추가 보인다
    var left = C.rerollsLeft(state), rr = $('perk-reroll');
    rr.hidden = left < 1;
    setText(rr, '다시 뽑기 · 이번 회차에 ' + left + '번 남음');
    $('perk').hidden = false;
  }

  /* ---------- 그리기 ---------- */
  function render() {
    recSoon();      // 5.2.8 추천 꼬리표(그린 뒤에 잰다)
    renderNames();
    try { renderDaily(C.dailyInfo(mainState(), todayStr())); } catch (e) { /* 임무 줄이 없어도 게임은 돈다 */ }      // 5.0.6 상황 칸의 임무 줄
    syncNative(); syncNativeAttend();
    var m = C.mods(state), per = C.incomePerSec(state);      // 순찰조가 벌어 오는 몫까지 더해서 보여 준다
    setText($('supplies'), IC.supply + fmt(state.supplies));      // 4.7.4 물자 상자 아이콘
    setText($('pps'), '초당 +' + fmt(per) + (state.buff ? ' · 지원 ×' + state.buff.mult + ' (' + Math.ceil(state.buff.left) + '초)' : ''));
    setText($('antibodies'), fmt(state.antibodies));
    setText($('click-value'), '+' + fmt(C.clickValue(state)));
    setText($('day'), ('00' + state.day).slice(-3));
    var label = C.zoneLabel(state);
    // 제목 줄의 구역 이름(2.3.2): 좁은 휴대폰에서는 '6구역 강변 검문소'가 '6구역 강…'으로 잘렸다(360px 에서는 일곱 구역 모두).
    // 다 들어가지 않으면 '6구역'만 적는다. 이름은 바로 아래 줄(구역 · 하는 일)에 다시 나온다. 재는 일은 글이나 너비가 바뀔 때만 한다.
    var baseKey = label + '|' + window.innerWidth;
    if (baseKey !== baseNoKey) {
      baseNoKey = baseKey;
      var bn = $('base-no'); bn.textContent = label;
      if (bn.scrollWidth > bn.clientWidth + 1) bn.textContent = C.ZONES[state.zone].no + '구역';
    }
    // 배경 음악의 곡: 변이체가 온 밤이나 위험 11단계부터는 dread, 무리가 온 밤은 night, 그 밖에는 day
    try {
      if (window.Sound) {
        var fightNow = C.dayPhase(state).phase === 'battle';
        window.Sound.setMood((fightNow && C.isBossWave(C.currentWave(state))) || C.dangerOf(state) >= 11 ? 'dread' : fightNow || state.dayClock / C.DAY_SECONDS > 0.82 ? 'night' : 'day');
      }
    } catch (e) { /* 소리는 없어도 된다 */ }
    var dTag = $('danger-tag'), dNow = C.dangerOf(state);      // 위험 단계로 하는 회차는 그림 오른쪽 위에 붉은 딱지로 알린다(제목 줄은 좁아서 잘렸다)
    dTag.hidden = !(dNow > 0); if (dNow > 0) setText(dTag, '위험 ' + dNow);
    setText($('zone-name'), label);
    var lead = state.retreats ? '철수 ' + state.retreats + '번' : C.ZONES[state.zone].lead;      // 한 줄에 들어가게 둘 중 하나만 적는다
    setText($('zone-trait'), lead);
    setText($('m-zone-trait'), label + ' · ' + lead);
    var cells = $('route').children;
    for (var i = 0; i < cells.length; i++) { var cls = i < state.zone ? 'past' : i === state.zone ? 'here' : ''; if (cells[i].className !== cls) cells[i].className = cls; }
    renderJournal();

    // 다음 할 일
    guideNow = C.guide(state);
    // 끝 화면: 일지와 특전 창이 모두 닫힌 뒤에 띄운다(겹치지 않게)
    if (pendingEnding && $('ending').hidden && $('story').hidden && $('perk').hidden) {
      setText($('ending-text'), '끝까지 왔어요.\n노란 우비는 탑 꼭대기에 걸려 있어요.');
      var pe = pendingEnding;
      setText($('ending-stats'), (pe.count > 1 ? pe.count + '번째 끝 · ' : '') + '이번 회차 ' + duration(pe.runSeconds || 0) + (pe.danger > 0 ? ' · 위험 ' + pe.danger : '') + '\nD+' + pe.day + ' · 철수 ' + pe.retreats + '번 · 켜 둔 시간 ' + duration(pe.seconds));
      // 받은 것: 뽑기권, 구조한 생존자(누적이 문턱을 넘으면 생산이 는다), 위험 단계 첫 돌파, 기록
      var got = ['뽑기권 +' + (3 + (pe.dangerTickets || 0)) + '장'];
      if (pe.saved > 0) got.push('구조한 생존자 +' + fmt(pe.saved) + '명 (누적 ' + fmt(Math.floor(pe.rescued || 0)) + '명)');
      if (pe.tierUp) got.push('구조한 사람이 늘어 전체 생산 +' + Math.round(C.RESCUE_BONUS * 100) + '% (철수해도 남아요)');
      if (pe.higher) got.push('위험 ' + pe.danger + ' 첫 돌파 · 전체 생산 +' + Math.round((C.DANGER_PROD - 1) * 100) + '% (철수해도 남아요)');
      if (pe.fastest) got.push('가장 빠른 기록');
      setText($('ending-got'), got.join('\n'));
      // 새로 열린 것: 처음 끝을 봤을 때, 그리고 더 높은 위험 단계를 돌파했을 때
      var fresh = [];
      if (pe.count === 1) { fresh.push('위험 단계 · 철수 화면에서 다음 회차를 더 어렵게 걸 수 있어요. 보상이 커져요.'); fresh.push('끝까지 가는 도전 · 모험 화면에서 고를 수 있어요.'); }
      else if (pe.higher && pe.danger < C.DANGER_MAX) fresh.push('위험 ' + (pe.danger + 1) + ' · 철수 화면에서 고를 수 있어요.');
      $('ending-new-box').hidden = !fresh.length; setText($('ending-new'), fresh.join('\n'));
      setText($('ending-after'), '거점은 계속 돌아가요.\n철수하면 1구역부터 다시 시작해요.');
      $('ending').hidden = false; sfx('goal');
      try { $('ending-ok').focus(); } catch (e) { /* 초점을 못 옮겨도 된다 */ }
    }
    // 끝까지 올린 줄은 색을 바꾼다(1.5.9): 값 자리에 '최대'가 적힌 줄
    Array.prototype.forEach.call(document.querySelectorAll('button.row'), function (b) {
      var c = b.querySelector('.row-cost'), full = !!c && c.textContent === '최대';
      if (b.__max !== full) { b.__max = full; b.classList.toggle('row-max', full); }
    });
    // 아래 탭의 붉은 점: 살 것이 있는데 다른 화면을 보느라 놓치지 않게 한다
    var feedCost = state.pet ? C.petFeedCost(state) : Infinity;
    var canFeed = isFinite(feedCost) && feedCost <= state.treats;
    var canTrait = state.antibodies > 0 && C.TRAITS.some(function (t) { return C.traitCost(state, t.id) <= state.antibodies; });
    var nz = C.nextZone(state), canOpen = !!nz && nz.ready && nz.enough && !(nz.wait > 0) && !(nz.soon && state.gate);
    var canFill = fillReady(state.zone);      // 지금 있는 구역의 것만(2.8.0: 지나온 구역은 부르지 않는다)      // 주문·의뢰·화물, 그리고 3구역의 고장과 출하 트럭
    // 4.6.0 붉은 점은 '새로 할 수 있게 됐을 때'만 켜지고, 그 탭을 한 번 보면 꺼진다. 할 수 없게 됐다가 다시 할 수 있게 되면 또 켜진다
    navDot('mnav-exped', canTrait || canFeed);      // 성장(특성 · 일행)
    navDot('mnav-shop', state.tickets > 0 || C.attendInfo(state, todayStr()).can);      // 상점: 뽑기권으로 뽑을 수 있을 때 · 4.7.0 출석을 받을 수 있을 때
    navDot('mnav-manage', canOpen || canFill);
    navDot('mnav-base', C.strikeReady(state) || C.counterReady(state));      // 상황: 선제 공격이나 반격을 쓸 수 있다
    $('pet-feed').classList.toggle('ready', canFeed);
    // 줄을 문장 끝에서 나눈다: 문장마다 한 줄, 진행 숫자(괄호)는 아랫줄. 좁은 화면에서 낱말 중간이나 문장 중간에서 꺾이지 않게 한다
    var guideText = goalLines(guideNow.text);
    ['', 'm-'].forEach(function (pre) { setText($(pre + 'goal'), guideText); $(pre + 'goal-go').hidden = !guideNow.view; });

    // 구조 신호
    $('signal').hidden = !(state.signalLeft > 0);
    setText($('signal-left'), Math.ceil(state.signalLeft) + '초');

    // 오늘 밤
    var strength = C.nightStrength(state), defense = C.defensePower(state), safe = defense >= strength, boss = C.isBossWave(C.currentWave(state));
    var ph = C.dayPhase(state), fighting = ph.phase === 'battle', scale = Math.max(strength, defense, 1);
    $('day-bar').style.width = Math.max(0, Math.min(100, (fighting ? ph.left / ph.total : 1 - ph.left / ph.total) * 100)).toFixed(1) + '%';
    $('night-timer-row').classList.toggle('battle', fighting);
    setText($('night-timer-label'), fighting ? (state.siege && !safe ? '농성 중 · 버티는 시간' : safe ? '방어 중 · 버티는 시간' : '방어 중 · 당장 보강해야 한다') : '무리 도착까지');
    setText($('night-timer'), clock(ph.left));
    setText($('horde-strength'), fmt(strength));
    setText($('defense-power'), fmt(defense));
    $('horde-bar').style.width = (strength / scale * 100).toFixed(1) + '%';
    $('defense-bar').style.width = (defense / scale * 100).toFixed(1) + '%';
    var pill = $('night-pill'), sieging = state.siege && !safe;
    setText(pill, safe ? '방어 가능' : sieging ? '농성 중' : '방벽 위험');
    pill.className = 'pill ' + (safe ? 'pill-safe' : sieging ? 'pill-siege' : 'pill-danger');
    var plan = safe ? null : C.defensePlan(state);
    // 변이체가 오는 밤은 제목 옆 딱지와 칸의 테두리로 알린다(글에 섞어 적으면 줄이 넘쳐 읽기 어려웠다)
    $('night-boss').hidden = !boss;
    $('night').classList.toggle('boss', boss);
    // 두 줄로 나눠 적는다: 윗줄은 오늘 밤의 결과, 아랫줄은 지금까지 막아낸 밤과 그 보너스
    setText($('night-hint'), safe ? '방어 성공 시 물자 +' + fmt(C.nightReward(state)) + (boss ? ' · 간식 +' + C.TREAT_BOSS + ((state.bossPerks || 0) < C.BOSS_PERKS_MAX ? ' · 특전 하나' : '') : '')
      : sieging ? '방어력이 모자라요. 방벽을 보강해 주세요.' : '방어력이 모자라요. 방어 실패 시 물자의 ' + Math.round(C.BREACH_LOSS * 100) + '%를 잃어요.');
    setText($('night-sub'), '방어 성공한 밤 ' + state.wavesCleared + '번 · 생산 +' + Math.round(state.wavesCleared * C.WAVE_BONUS * 100) + '%' + (state.defStreak > 0 ? '\n연속 방어 ' + state.defStreak + '번 · 전리품 ×' + C.defStreakMult(state).toFixed(1) + ' (최대 ×' + C.DEF_STREAK_MAX.toFixed(1) + ')' : ''));
    // 방어 여유 게이지, 선제 공격, 반격(1.5.3)
    var eased = C.easeOn(state);
    $('edge-bar').style.width = Math.round((state.edge || 0) * 100) + '%';
    setText($('edge-label'), eased ? '오늘 밤 무리 절반' : '방어 여유 ' + Math.floor((state.edge || 0) * 100) + '%');
    $('strike').hidden = !C.strikeReady(state); $('counter').hidden = !C.counterReady(state);
    setText($('strike'), '선제 공격 · 오늘 밤 무리 절반'); setText($('counter'), '반격 · 오늘 밤 무리 절반');
    var fb = $('fortify');
    fb.hidden = safe;
    if (plan) { fb.disabled = plan.cost > state.supplies; setText(fb, '필요한 만큼 보강 · 물자 ' + fmt(plan.cost)); }

    // 철수
    var gain = C.antibodiesOnRetreat(state), rb = $('retreat'), can = C.canRetreat(state);
    rb.disabled = !can;
    setText($('retreat-count'), state.retreats ? state.retreats + '번 철수함' : '');
    setText(rb, can ? '철수하고 ' + IC.antibody + '+' + fmt(gain) + ' 받기' : '아직 철수할 수 없다');
    // 철수의 기준은 "이번 회차에 모은 물자"(쓴 것도 포함한 누적)다. 지금 가진 물자와 헷갈리지 않게 이름을 붙여 적는다
    // 2.9.9: 물자 숫자("1.35구")는 적지 않는다. 받는 샘플을 크게, 지난번과 견준 한 줄, 다음 샘플(또는 철수 문턱)까지는 막대와 남은 시간으로.
    $('rt-gain').hidden = !can; $('rt-two').hidden = !can;
    setText($('rt-num'), '+' + fmt(gain));
    var lastRun = state.runLog && state.runLog.length ? state.runLog[state.runLog.length - 1] : null, cmp = '';
    if (can && lastRun && lastRun.antibodies > 0) cmp = gain > lastRun.antibodies ? '지난번 철수보다 ' + fmt(gain - lastRun.antibodies) + '개 많아요.' : gain < lastRun.antibodies ? '지난번 철수(+' + fmt(lastRun.antibodies) + ')보다 ' + fmt(lastRun.antibodies - gain) + '개 적어요.' : '지난번 철수와 같아요.';
    setText($('retreat-hint'), can ? cmp : state.pendingPerks.length ? '아직 고르지 않은 특전이 있어요.' : '');
    var rtGoal = can ? C.nextAntibodyAt(state) : C.RETREAT_MIN, rtRate = C.incomePerSec(state), rtLeft = rtRate > 0 ? Math.max(0, rtGoal - state.runEarned) / rtRate : Infinity;
    setText($('rt-next-label'), can ? '다음 샘플 +1까지' : state.pendingPerks.length ? '' : '철수할 수 있을 때까지');
    setText($('rt-next-eta'), (!can && state.pendingPerks.length) ? '' : !isFinite(rtLeft) ? '' : rtLeft < 60 ? '1분 안쪽' : rtLeft < 3600 ? '약 ' + Math.ceil(rtLeft / 60) + '분' : rtLeft < 86400 ? '약 ' + Math.ceil(rtLeft / 3600) + '시간' : '');      // 하루가 넘으면 적지 않는다(막 시작한 사람에게 "하루 넘게"는 겁만 준다)
    // 위험 단계(2.1.0): 끝을 본 뒤에 보인다. 다음 회차에 걸 단계를 − / + 로 고른다
    var dMax = C.dangerMax(state), dRow = $('danger-row');
    dRow.hidden = !(dMax > 0);
    if (dMax > 0) {
      var dn = Math.min(state.dangerNext || 0, dMax);
      setText($('danger-val'), '위험 ' + dn);
      $('danger-down').disabled = dn <= 0; $('danger-up').disabled = dn >= dMax;
      setText($('danger-text'), dn > 0 ? '어려워지는 것 · 밤의 무리 ×' + C.dangerHorde(dn).toFixed(2) + ', 다음 구역을 여는 값 ×' + fmt(C.dangerCost(dn)) + '\n더 받는 것 · 철수할 때 항체 샘플 +' + Math.round(dn * C.DANGER_ANTIBODY * 100) + '%, 끝을 보면 뽑기권 +' + dn * C.DANGER_TICKETS : '다음 회차의 위험 단계를 올리면 더 어렵고, 보상이 커요.\n처음 돌파한 단계마다 전체 생산이 ' + Math.round((C.DANGER_PROD - 1) * 100) + '% 늘어요.');
    }
    setText($('retreat-sub'), can ? '' : state.pendingPerks.length ? '' : '물자를 더 모으면 철수할 수 있어요. 철수하면 항체 샘플을 받아요.');
    // 막대: 철수 전에는 철수 문턱까지, 철수할 수 있게 된 뒤에는 다음 샘플까지
    $('retreat-bar').hidden = !!state.pendingPerks.length && !can;
    $('retreat-bar').firstChild.style.width = Math.min(100, state.runEarned / (can ? C.nextAntibodyAt(state) : C.RETREAT_MIN) * 100).toFixed(1) + '%';

    renderZone(m);
    if (!$('zmap').hidden) renderZoneMap();
    renderTraits();
    renderPerkChoice();
    if ($('record').getAttribute('data-rtab') === 'stats') renderStats();
    if ($('record').getAttribute('data-rtab') === 'dex') renderDex();
    if ($('record').getAttribute('data-rtab') === 'ach') renderAch();
  }

  /** 구역 화면: 고른 탭에 따라 목표, 거래 칸, 목록을 바꿔 보여 준다. */
  /** 그 구역에서 지금 채울 수 있는 것이 있는가: 2구역 단골 주문, 3구역 납품 의뢰, 4구역 표류 화물. */
  function fillReady(zi) {
    if (C.autoEvents(state, zi)) return false;      // 자동에 맡긴 구역은 점으로 부르지 않는다(1.5.9: 지금 있는 구역도. 자동이 몇 초 안에 처리하는데 그 사이 점이 깜박여서, 살 것도 없는데 자꾸 부르는 것처럼 보였다)
    if (zi === 1) return !!state.order && state.goods >= state.order.need;
    if (zi === 2) return C.mineOf(state).load.n >= 3;      // 5.4.0 보낼 만큼 모인 큰 광차      // 납품, 고장, 출하 트럭
    if (zi === 3) return (!!state.salvage && state.salvage.have >= state.salvage.need) || !!(state.zev && state.zev.rail);
    if (zi === 5) return !!(state.zev && state.zev.guard);
    if (zi === 6) return !!(state.zev && state.zev.tower);
    return false;
  }
  /** 구역 탭에 점을 찍을 일: 채울 것이 있거나, 지금 구역에서 다음 문을 열 수 있다. */
  /*
   * 살 것이 있어서 구역 탭에 점을 찍을 일(1.5.2). 지나온 구역도 부른다: 자동이 대신 해 주는 것은 사건이지 구매가 아니다.
   *   개조: 그 구역의 개조 가운데 지금 살 수 있는 것이 있다.
   *   건물: 늘 뭔가는 살 수 있으므로 "살 수 있다"로 부르면 점이 꺼지지 않는다. 지금 사면 2배 문턱을 넘길 수 있을 때만 부른다.
   */
  function reach(count, canBuy, list) { var next = C.nextMilestone(count, list); return next !== null && canBuy >= next - count; }
  function zoneBuyReady(zi) {
    if (zi > state.zone) return false;
    if (C.UPGRADES.some(function (u) { return u.zone === zi && C.upgradeCost(state, u.id) <= state.supplies; })) return true;
    if (zi === 0) return C.BUILDINGS.some(function (b) { return reach(state.buildings[b.id], C.maxBuildings(state, b.id)); });
    if (zi === 1) return reach(state.stalls, C.maxStalls(state));
    if (zi === 2) { var lv = C.lineInfo(state).levels; return C.MACHINES.some(function (d) { return reach(lv, C.maxMachines(state, d.id), C.LINE_MILESTONES); }); }
    if (zi === 3) return reach(state.trains, C.maxTrains(state), C.FLEET_MILESTONES);
    if (zi === 4) return reach(state.staff, C.maxStaff(state));
    if (zi === 5) return reach(state.posts, C.maxPosts(state));
    if (zi === 6) return reach(state.antennas, C.maxAntennas(state));
    return false;
  }
  function zoneTodo(zi) {
    if (zi < state.zone) return false;      // 지나온 구역은 점으로 부르지 않는다(2.8.0). 지나온 구역은 알아서 돌아가는 곳이라, 점이 늘 켜져 있으면 지금 구역의 점이 묻힌다
    if (fillReady(zi) || zoneBuyReady(zi)) return true;
    var nz = C.nextZone(state);
    return zi === state.zone && !!nz && nz.ready && nz.enough && !(nz.wait > 0);
  }
  /** 3.1.0: 아직 열어 본 적 없는 것은 이름도 내용도 '???'로 가린다(구역, 원정, 도전, 정착지 모두 같은 규칙). */
  var HID = '???';
  function zoneSeen(zi) { return zi <= Math.max(state.zone, state.bestZone || 0); }
  function renderZone(m) {
    var zi = tab === 'wall' ? -1 : Number(tab.slice(1));
    Object.keys(rows.tabs).forEach(function (id) {
      var b = rows.tabs[id], n = id === 'wall' ? -1 : Number(id.slice(1));
      b.setAttribute('aria-pressed', String(id === tab));
      // 구역 탭은 번호만 보여 주고, 고른 탭만 "4구역"으로 넓게 편다: 일곱 구역이 다 열려도 한 줄에 여유 있게 들어간다.
      if (n >= 0) setText(b, id === tab ? (n + 1) + '구역' : String(n + 1));
      if (n > state.zone) b.setAttribute('data-locked', '1'); else b.removeAttribute('data-locked');
      b.hidden = n > state.zone + 1;      // 아직 먼 구역의 탭은 숨긴다: 초반에 탭이 여섯 개나 보이지 않게
      b.classList.toggle('avail', n >= 0 && n <= state.zone && id !== tab && zoneTodo(n));
      // 살 수 있는 개조가 있으면 노란 네모(1.5.2).
      // 2.8.3: 지나온 구역은 이 네모도 켜지 않는다. 2.8.0에서 빨간 점만 끄고 이 노란 네모를 남겨, 지나온 구역 탭에 표시가 그대로 보였다
      var zUp = id !== tab && (n < 0 || n === state.zone) && C.UPGRADES.some(function (u) { return u.zone === n && C.upgradeCost(state, u.id) <= state.supplies; });
      b.classList.toggle('upready', zUp && !b.classList.contains('avail'));      // 그 구역에 지금 할 일이 있으면 점(1.2.4)
    });
    var open = zi >= 0 && zi <= state.zone, soon = zi >= 0 && C.ZONES[zi].kind === 'soon';
    setText($('tab-hint'), tab === 'wall' ? HINTS.wall : open ? HINTS[tab] : zoneSeen(zi) ? (zi + 1) + '구역 ' + C.ZONES[zi].name + ' · ' + (C.ZONES[zi].lead || '아직 닿지 못한 곳') : (zi + 1) + '구역 ' + HID + ' · 아직 가 보지 못한 곳이에요');
    // 구역 화면은 한 번에 한 가지만 보인다: 운영(놀이 화면 + 주된 구매), 강화, 목표
    var play = pane === 'play', zoneTab = zi >= 0 && open;
    $('zone-panes').hidden = !zoneTab;
    Array.prototype.forEach.call($('zone-panes').children, function (b) { b.setAttribute('aria-pressed', String(b.dataset.pane === pane)); });
    for (var uz = 0; uz < C.ZONES.length; uz++) $('ups-z' + uz).hidden = !(tab === 'z' + uz && open && pane === 'up');
    $('search').hidden = !(tab === 'z0' && play);
    $('rows-z0').hidden = !(tab === 'z0' && play);
    $('rows-z1').hidden = !(tab === 'z1' && open);
    $('rows-z2').hidden = !(tab === 'z2' && open);
    $('rows-z3').hidden = !(tab === 'z3' && open);
    $('rail').hidden = !(tab === 'z3' && open);
    $('rows-z4').hidden = !(tab === 'z4' && open);
    $('lab').hidden = !(tab === 'z4' && open);
    $('rows-z5').hidden = !(tab === 'z5' && open);
    $('guard').hidden = !(tab === 'z5' && open);
    $('rows-z6').hidden = !(tab === 'z6' && open);
    $('tower').hidden = !(tab === 'z6' && open);
    zsWake();      // 1 · 2구역 장면: 보이면 그리기를 다시 시작한다(안 보이면 스스로 멈춘다)
    $('settle').hidden = !(tab === 'z6' && open && pane === 'up');
    if (tab === 'z6' && open && pane === 'up') renderSettle();
    var aeZone = /^z\d$/.test(tab) ? Number(tab.slice(1)) : -1, aeShow = aeZone >= 1 && aeZone <= state.zone && C.autoOn(state, aeZone);      // 5.3.1 3구역은 일꾼 스위치(조립공 · 배차원)가 대신한다
    $('auto-ev-row').hidden = !aeShow;
    if (aeShow) {
      $('auto-ev').checked = C.autoEvents(state, aeZone);
      setText($('auto-ev-text'), ['', '단골 주문 자동', '발파 기사 · 운반 반장', '역무원 · 표류·특별 화물 자동', '연구 조교 · 간호사', '초소장 · 행렬 자동', '송신 기사 · 주파수·무전 자동'][aeZone] + ' · 효율 ' + Math.round(C.autoShare(state, aeZone) * 100) + '%');
    }
    $('rows-wall').hidden = tab !== 'wall';
    $('wall-now').hidden = tab !== 'wall';
    $('wall-extra').hidden = tab !== 'wall';
    $('trade').hidden = !(tab === 'z1' && open);
    $('line').hidden = !(tab === 'z2' && open);
    ['rows-z1', 'rows-z2', 'rows-z3', 'rows-z4', 'rows-z5', 'rows-z6', 'trade', 'line', 'rail', 'lab', 'guard', 'tower'].forEach(function (id) { if (!play) $(id).hidden = true; });
    $('pane-goals').hidden = !(zi >= 0) || (open && pane !== 'goal');
    $('qty').hidden = soon || (zi > state.zone) || (zoneTab && !play);
    // 강화나 목표에 볼 것이 생기면 전환 단추에 점을 찍는다
    if (zoneTab) {
      var upReady = C.UPGRADES.some(function (u) { return u.zone === zi && C.upgradeCost(state, u.id) <= state.supplies; });
      var nz = C.nextZone(state), goalReady = zi === state.zone && !!nz && nz.ready && nz.enough && !(nz.wait > 0) && !(nz.soon && state.gate);
      $('zone-panes').children[0].classList.toggle('avail', fillReady(zi) && pane !== 'play');      // 운영: 채울 수 있는 주문·의뢰·화물이 있다
      $('zone-panes').children[1].classList.toggle('avail', upReady && pane !== 'up');
      $('zone-panes').children[2].classList.toggle('avail', goalReady && pane !== 'goal');
    }

    // 목표와 다음 구역
    if (zi >= 0) {
      var gs = open ? C.goals(state, zi) : [], xs = open ? C.extGoals(state, zi) : [];
      // 5.5.0 문 열기 카드: 머리(구역 그림 · 이름 · 채운 %) · 진행 막대 · 미션 여섯
      var nDone = gs.filter(function (q) { return q.done; }).length, lastZone = zi >= C.ZONES.length - 1;
      $('gate-card').hidden = !open;
      if (open) {
        if (rows.gcIcon !== zi) { rows.gcIcon = zi; var gi0 = $('gc-icon'); while (gi0.firstChild) gi0.removeChild(gi0.firstChild); zmapIcon(gi0, zi, 0, 0); }
        setText($('gc-kick'), (zi + 1) + '구역 ' + C.ZONES[zi].name + ' · 미션');
        setText($('gc-title'), lastZone ? '마지막 방송' : (zi + 2) + '구역 문 열기');
        setText($('gc-pct'), Math.round(nDone / Math.max(1, gs.length) * 100) + '%');
        $('gc-fill').style.width = (nDone / Math.max(1, gs.length) * 100).toFixed(1) + '%';
        rows.gcMarks.forEach(function (m) { m.el.classList.toggle('got', nDone >= m.at); });
        $('gate-card').classList.toggle('all', nDone >= gs.length && gs.length > 0);
      }
      rows.goals.forEach(function (r, i) {
        var g = gs[i];
        r.li.hidden = !g;
        if (!g) return;
        // 방금 채운 칸은 한 번 톡 튄다(같은 구역을 보는 동안만: 탭을 바꿔 들어올 때는 튀지 않는다)
        var key = zi + ':' + g.id;
        var just = g.done && r.was === key + ':0';
        r.was = key + ':' + (g.done ? 1 : 0);
        // 연장: 채운 칸은 그대로 줄을 긋고, 아랫줄에 다음 크기(연장)를 작게 적는다. 채우면 간식과 물자를 받는다
        var x = xs[i];
        if (x) {
          r.li.className = 'done ext' + (just ? ' just' : '');
          setText(r.text, g.text);
          setText(r.num, '연장 ' + (x.unit === 'time' ? clock(x.value) + ' / ' + clock(x.need) : fmt(x.value) + ' / ' + fmt(x.need)));
          r.bar.style.width = Math.min(100, x.value / x.need * 100).toFixed(1) + '%';
          return;
        }
        r.li.className = (g.done ? 'done' : '') + (just ? ' just' : '');
        setText(r.text, g.text);
        // 시간으로 재는 목표(정속 가동 등)는 분:초로 보여 준다
        setText(r.num, g.done ? '완료' : g.unit === 'time' ? clock(g.value) + ' / ' + clock(g.need) : fmt(g.value) + ' / ' + fmt(g.need));
        r.bar.style.width = (g.done ? 0 : Math.min(100, g.value / g.need * 100)).toFixed(1) + '%';
      });
      var n = C.nextZone(state), ob = $('open-zone'), showOpen = !!n && (zi === state.zone || zi === n.index) && !(n.soon && state.gate);
      // 7구역: 다음 문은 없지만 정찰(송신 준비) 시간이 남았으면 같은 자리에 알려 준다(1.6.2)
      var lastWait = !n && zi === state.zone && !state.endedRun ? C.scoutLeft(state) : 0;
      ob.hidden = !showOpen && !(lastWait > 0);
      if (!showOpen && lastWait > 0) {
        ob.disabled = true;
        if (!ob.firstChild) { ob.appendChild(el('span', 'oz-main')); ob.appendChild(el('span', 'oz-sub num')); var ozl = el('span', 'oz-bar'); ozl.appendChild(el('i')); ob.appendChild(ozl); }
        setText(ob.children[0], '송신을 준비하고 있어요'); setText(ob.children[1], '남은 시간 ' + clock(lastWait));
        ob.children[2].firstChild.style.width = (100 - lastWait / C.scoutNeed(state.zone) * 100).toFixed(1) + '%';
      }
      if (showOpen) {
        ob.disabled = !n.ready || !n.enough || n.wait > 0;
        // 두 줄로 나눠 적는다: 윗줄은 할 일, 아랫줄은 모은 물자 / 필요한 물자(막대와 함께)
        if (!ob.firstChild) { ob.appendChild(el('span', 'oz-main')); ob.appendChild(el('span', 'oz-sub num')); var ozb = el('span', 'oz-bar'); ozb.appendChild(el('i')); ob.appendChild(ozb); }
        setText(ob.children[0], n.ready ? n.zone.no + '구역 ' + n.zone.name + '의 문을 연다' : '미션 ' + (gs.length - nDone) + '개 남았어요');
        // 문 값은 이번 회차 누적 물자로 잰다(1.4.0). 가진 물자는 줄지 않는다
        setText(ob.children[1], '이번 회차 누적 ' + fmt(Math.min(n.have, n.cost)) + ' / ' + fmt(n.cost) + (n.wait > 0 ? ' · 길 정찰 ' + clock(n.wait) : ''));
        if (n.ready && n.enough && n.wait > 0) setText(ob.children[0], n.zone.no + '구역 가는 길을 정찰하고 있어요');
        ob.children[2].firstChild.style.width = (n.cost > 0 ? Math.min(100, n.have / n.cost * 100) : 100).toFixed(1) + '%';
      }
      var soonText = !open && soon ? (state.gate ? C.ZONES[zi].name + '의 문 앞까지 왔어요. 이 구역은 다음 버전에서 열려요. 현재는 철수해서 항체 샘플을 모아 두면 돼요.' : '이 구역은 다음 버전에서 열려요. 현재는 문 앞까지 갈 수 있어요.')
        : !open ? '아직 열지 않은 구역이에요. 앞 구역의 미션을 모두 채우면 문을 열 수 있어요.' : '';
      $('soon').hidden = !soonText;
      setText($('soon'), soonText);
    } else $('soon').hidden = true;

    if (tab === 'z0' && play) {
      var nextIdx = C.nextTile(state), done = C.sweepCount(state);
      rows.tiles.forEach(function (b, i) {
        var searched = C.tileSearched(state, i), kind = C.tileKind(state.sweepSeed, i, C.cacheExtra(state));
        var cls = 'tile' + (searched ? ' done ' + kind.id : i === nextIdx ? ' next' : '') + (b.classList.contains('hit') ? ' hit' : '');
        if (b.className !== cls) b.className = cls;
        setText(b, searched ? kind.name : '');
        b.setAttribute('aria-label', searched ? kind.name + ' · 수색한 칸' : '아직 수색하지 않은 칸');
      });
      setText($('search-count'), done + ' / ' + C.SWEEP_TILES + '집');
      var patrol = C.autoOn(state, 0), every = C.sweepInterval(state);
      var flashing = Date.now() < sweepFlashUntil;
      setText($('search-note'), flashing ? sweepFlashText : '주택가 · ' + (state.sweeps + 1) + '번째 동네' + (zs1 ? ' · ' + zs1.weather() : ''));
      $('search-note').classList.toggle('flash', flashing);
      fill($('search-bar'), patrol ? state.sweepClock / every : 0);            // 수색조가 다음 칸을 뒤질 때까지
      $('search-bar').hidden = !patrol;
      $('search').classList.toggle('auto', patrol);          // 순찰조가 돌면 지도를 작게 접는다(눌러서 뒤질 일이 줄어드니까)
      setText($('search-bonus'), '다 수색하면 물자 +' + fmt(C.sweepBonus(state)) + ' · 가게 ×1.25, 은닉처 ×2');
    }
    if (tab === 'z0' && play) {
      C.BUILDINGS.forEach(function (b) {
        var r = rows.buildings[b.id], n = state.buildings[b.id], q = qtyFor(C.maxBuildings(state, b.id), C.COUNT_MAX - n), cost = C.buildingCost(state, b.id, q);
        setText(r.count, n + ' / ' + C.COUNT_MAX);
        setMile(r, n, q, cost <= state.supplies);
        setText(r.info, (n ? '초당 ' + fmt(C.buildingRate(state, b.id)) : '하나에 초당 ' + fmt(b.baseRate * m.z1 * C.globalMult(state))) );      // 5.3.2 '몇 곳에서 2배'는 줄 왼쪽 그림의 막대와 점이 보여 준다
        setText(r.cost, isFinite(cost) ? '×' + q + ' ' + IC.supply + fmt(cost) : '최대');
        r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
      });
    }
    if (tab === 'z1' && open) {
      var range = C.priceRange(state), cap = C.goodsCap(state), pr = $('price');
      setText(pr, '×' + state.price.toFixed(2));
      pr.className = 'trade-price num' + (state.price >= C.peakPrice(state) ? ' high' : state.price < range.mean * 0.8 ? ' low' : '');
      setText($('price-range'), '범위 ' + range.floor.toFixed(1) + ' ~ ' + range.ceil.toFixed(1) + ' · 평균 ' + range.mean.toFixed(2));
      setText($('price-next'), Math.ceil(C.PRICE_STEP - state.priceClock) + '초 뒤 시세가 바뀌어요');
      setText($('goods'), fmt(state.goods) + ' / ' + fmt(cap));
      /* 5.3.2 머리줄 한 줄로 줄였다(1구역과 같은 꼴): 왼쪽은 쌓인 상품, 오른쪽은 시세와 다음 시세까지. 큰 시세 글과 막대는 장면의 간판이 대신한다 */
      setText($('z2-goods'), '상품 ' + fmt(state.goods) + ' / ' + fmt(cap)); $('z2-note').textContent = '야시장 · ' + Math.ceil(C.PRICE_STEP - state.priceClock) + '초 뒤 시세 바뀜';
      $('goods-bar').style.width = (cap > 0 ? Math.min(100, state.goods / cap * 100) : 0).toFixed(1) + '%';
      // 시세판: 막대의 높이는 시세 범위 안에서의 위치(바닥 8% ~ 천장 100%). 맨 오른쪽이 지금 시세다.
      var span = Math.max(0.01, range.ceil - range.floor);
      var height = function (p) { return (8 + 92 * Math.max(0, Math.min(1, (p - range.floor) / span))).toFixed(1) + '%'; };
      var tone = function (p) { return p >= C.peakPrice(state) ? ' high' : p < range.mean ? ' low' : ''; };
      var hist = state.priceHistory, pad = C.PRICE_HISTORY - hist.length;
      rows.bars.forEach(function (b, i) {
        var now = i === C.PRICE_HISTORY, p = now ? state.price : hist[i - pad];
        var has = typeof p === 'number';
        b.style.height = has ? height(p) : '0';
        var cls = has ? (now ? 'now' : '') + tone(p) : '';
        if (b.className !== cls) b.className = cls;
      });
      $('board-mean').style.bottom = height(range.mean);
      $('board-peak').style.bottom = height(C.peakPrice(state));
      $('board-peak').hidden = C.peakPrice(state) > range.ceil;
      // 연속 호가
      rows.pips.forEach(function (p, i) { var c = i < state.streak ? 'on' : ''; if (p.className !== c) p.className = c; });
      var mult = C.streakMult(state);
      setText($('streak-note'), state.streak
        ? '연속 호가 ' + state.streak + ' · 판매 +' + Math.round((mult - 1) * 100) + '%' + (state.price < range.mean ? ' · 직접 팔면 끊겨요' : state.streakUsed ? '' : ' · 바로 팔면 올라요')
        : '평균 이상에서 팔리면 연속 호가가 쌓여요');
      var sb = $('sell'), worth = state.goods * state.price * C.goodsValue(state) * mult;
      sb.disabled = !(state.goods > 0);
      setText(sb, state.goods > 0 ? '바로 판다 · 물자 +' + fmt(worth) + (state.price >= C.peakPrice(state) ? ' · 고점' : '') : '팔 상품이 없다');
      $('auto-sell').checked = state.autoSell;
      // 자동 판매: 흥정꾼(개조)이 있어야 한다. 막대는 다음 자동 판매까지 — 시세가 평균 이상이면 창고의 1/4, 아니면 가득 찰 때까지
      var broker = C.autoOn(state, 1), selling = broker && state.autoSell, goodPrice = state.price >= (state.sellPeak ? C.peakPrice(state) : C.priceRange(state).mean);
      var sellEvery = C.sellInterval(state);
      $('auto-sell-row').hidden = !broker;
      $('sell-peak-row').hidden = !selling; $('sell-peak').checked = !!state.sellPeak;
      $('sell-bar').hidden = !selling;
      // 시세가 좋을 때는 다음 판매까지의 시간, 낮을 때는 창고가 찰 때까지(회색)
      fill($('sell-bar'), !selling ? 0 : goodPrice ? state.sellClock / sellEvery : (cap > 0 ? state.goods / cap : 0));
      $('sell-bar').classList.toggle('wait', !goodPrice);
      setText($('sell-auto'), !broker ? '개조에서 흥정꾼을 사면 알아서 팔아요.' : !state.autoSell ? '자동 판매가 꺼져 있어요.'
        : state.order ? '단골 주문에 넘길 상품을 모으는 중이에요' : goodPrice ? (state.sellPeak ? '고점이에요' : '시세가 좋아요') + ' · 흥정꾼이 ' + secs(sellEvery) + '마다 팔아요' : (state.sellPeak ? '고점을 기다려요' : '시세가 낮아 기다려요') + ' · 창고가 차면 팔아요');
      // 단골 주문: 왔을 때만 칸이 보인다. 상품이 모자라면 단추가 꺼지고 얼마나 모자란지 알려 준다
      var od = state.order, ob2 = $('order');
      ob2.hidden = !od;
      if (od) {
        var reg = null; C.REGULARS.forEach(function (r) { if (r.id === od.who) reg = r; });
        setText($('order-left'), clock(od.left));
        setText($('order-text'), (reg ? reg.name + (C.hasBatchim(reg.name) ? '이' : '가') : '단골이') + ' 상품 ' + fmt(od.need) + '개를 찾아요.\n거래하면 물자 +' + fmt(C.orderReward(state)) + ' · 간식 +' + C.ORDER_TREATS);
        fill($('order-bar'), od.left / C.ORDER_SECONDS);
        var enough = state.goods >= od.need;
        $('order-fill').disabled = !enough;
        setText($('order-fill'), enough ? '거래' : '상품이 ' + fmt(od.need - state.goods) + '개 모자라요');
      }
      setText($('order-note'), '단골 ' + C.regularCount(state) + ' / ' + C.REGULARS.length + ' · 이번 회차 주문 ' + state.ordersRun + '번 · 상품 값 +' + Math.round((C.orderMult(state) - 1) * 100) + '% (최대 ' + Math.round(C.ORDER_BONUS_MAX * 100) + '%)');
      var q2 = qtyFor(C.maxStalls(state), C.COUNT_MAX - state.stalls), sc = C.stallCost(state, q2);
      setText(rows.stall.count, state.stalls + ' / ' + C.COUNT_MAX);
      setMile(rows.stall, state.stalls, q2, sc <= state.supplies);
      setText(rows.stall.info, '초당 상품 ' + fmt(C.goodsRate(state)) + ' · 초당 물자 ' + fmt(C.tradeRate(state)));
      setText(rows.stall.cost, isFinite(sc) ? '×' + q2 + ' ' + IC.supply + fmt(sc) : '최대');
      rows.stall.btn.disabled = !(sc <= state.supplies); afford(rows.stall.cost, sc);
      C.HANDS.forEach(function (d) {
        var r = rows.hands[d.id], n = state.hands[d.id], q = qtyFor(C.maxHands(state, d.id), d.max - n), cost = C.handCost(state, d.id, q);
        setText(r.count, n + ' / ' + d.max);
        setText(r.info, '현재 +' + Math.round((C.handBonus(state, d.id) - 1) * 100) + '%');
        setText(r.cost, isFinite(cost) ? '×' + q + ' ' + IC.supply + fmt(cost) : '최대');
        r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
      });
    }
    if (tab === 'z2' && open) {
      // 5.4.0 3구역 광산: 머리줄(초당) · 장면 아래 안내 한 줄 · 줄 여섯
      var mn = C.mineOf(state), mInfo = C.lineInfo(state), mHand = C.mineTapPower(state) * C.minePerHp(state) * C.mods(state).mergebonus;
      C.MACHINES.forEach(function (d) {
        var r = rows.machines[d.id], lv = state.machines[d.id] || 0, q = qtyFor(C.maxMachines(state, d.id), d.max - lv), cost = C.machineCost(state, d.id, q);
        setText(r.count, (d.id === 'miner' || d.id === 'pick' ? '' : 'Lv ') + lv + ' / ' + d.max);
        setText(r.info, d.id === 'pick' ? '한 번에 +' + fmt(mHand) + ' · 좀비에게 ' + C.mineHandHit(state)
          : d.id === 'miner' ? '초당 +' + fmt(C.lineRate(state))
          : d.id === 'minecart' ? '캐는 값 ×' + fmt(Math.pow(C.MINE_CART_MULT, lv)) + (lv < d.max ? ' → ×' + fmt(Math.pow(C.MINE_CART_MULT, lv + 1)) : '') + ' · 큰 광차 ' + C.mineCap(state) + '덩이'
          : d.id === 'powder' ? '발파 ' + Math.round(C.mineBlastCool(state)) + '초마다'
          : d.id === 'wall' ? (lv ? '좀비 하나를 ' + Math.round(C.mineWallMax(state)) + '초 붙잡아요' : '옛 굴 앞에서 좀비를 붙잡아요')
          : (lv ? C.mineGunEvery(state).toFixed(1) + '초에 한 발' : '좀비를 알아서 쏴요'));
        if (d.id === 'miner' || d.id === 'pick') setMile(r, lv, q, cost <= state.supplies, C.LINE_MILESTONES);
        setText(r.cost, isFinite(cost) ? '×' + q + ' ' + IC.supply + fmt(cost) : '최대');
        r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
      });
      var zLive = mn.zom.some(C.mineLive), zNear = mn.zom.some(function (z) { return C.mineLive(z) && C.mineReach(z); });
      setText($('z3-head'), '초당 ' + fmt(C.lineRate(state)));
      setText($('z3-note'), '광산 · 지하 ' + mn.depth + 'm · ' + mInfo.ore + ' 층' + (mInfo.route.name ? ' · ' + mInfo.route.name : ''));
      setText($('z3-sub'), C.mineBoss(mn.depth) ? '암반 ' + Math.max(0, Math.ceil(mn.bossT)) + '초' : '암반까지 ' + (10 - mn.depth % 10) + 'm');
      setText($('line-note'), mn.zom.some(function (z) { return z.st === 'tip'; }) ? '좀비가 큰 광차를 뒤엎으려 해요! 쫓거나 광차를 눌러 보내요.'
        : zNear ? '좀비가 코앞이에요! 화면을 눌러 쫓아내요.' : zLive ? '옛 굴에서 좀비가 나왔어요. 가까이 오면 화면을 눌러 쫓아내요.'
        : mn.flee > 0 ? '광부들이 달아났어요. 곧 돌아와요.' : mn.load.n > 0 && mn.raidIn < 3.5 ? '옛 굴이 덜컹거려요! 큰 광차를 눌러 먼저 보낼 수 있어요.'
        : mn.fever > 0 ? '신들린 곡괭이! 손과 광부 모두 두 배예요.' : mn.vein > 0 ? '광맥이에요. 캐는 값이 세 배예요.'
        : C.mineBoss(mn.depth) ? '단단한 암반이에요. ' + Math.round(C.mineBossTime(state)) + '초 안에 깨면 크게 받아요.'
        : mn.load.n >= 3 ? '큰 광차에 ' + mn.load.n + '덩이(덤 +' + Math.round(C.mineLoadBonus(state) * 100) + '%). 누르면 보내요.'
        : (state.mergesAll || 0) < 30 && (state.mergesRun || 0) < 30 ? '화면 어디든 누르면 캐요. 아래 왼쪽 구석은 발파, 오른쪽 구석은 독려예요.' : '');
      $('line').setAttribute('data-rate', fmt(C.lineRate(state)));      // 화면 테스트가 읽는다
      $('line').setAttribute('data-depth', mn.depth);
      $('line').setAttribute('data-load', mn.load.n);
      $('line').setAttribute('data-merges', state.mergesRun || 0);
    }
    if (tab === 'z3' && open) {
      renderZoneEvent('rail');
      // 표류 화물: 발견됐을 때만 칸이 보인다. 발견된 뒤로 열차가 싣고 온 화물 값이 차고, 다 차면 끌어올 수 있다
      var sv = state.salvage, sb2 = $('salvage');
      sb2.hidden = !sv;
      if (sv) {
        var cg = null; C.CARGOS.forEach(function (r) { if (r.id === sv.who) cg = r; });
        setText($('salvage-left'), clock(sv.left));
        setText($('salvage-text'), '선로에 멈춰 선 ' + (cg ? cg.name + (C.hasBatchim(cg.name) ? '을' : '를') : '화물칸을') + ' 찾았어요.\n끌어오면 물자 +' + fmt(C.salvageReward(state)) + ' · 간식 +' + C.SALVAGE_TREATS);      // 얼마나 쌓아야 하는지는 아래 단추에 적는다(여기에 한 줄 더 적으니 휴대폰에서 두 줄로 넘어갔다)
        fill($('salvage-bar'), sv.need > 0 ? sv.have / sv.need : 0);
        var sdone = sv.have >= sv.need;
        $('salvage-fill').disabled = !sdone;
        setText($('salvage-fill'), sdone ? '끌어온다' : '열차 화물 ' + fmt(sv.have) + ' / ' + fmt(sv.need) + ' · ' + Math.floor(sv.need > 0 ? sv.have / sv.need * 100 : 0) + '%');
      }
      setText($('salvage-note'), '화물 ' + C.cargoCount(state) + ' / ' + C.CARGOS.length + ' · 화물 값 +' + Math.round((C.salvageMult(state) - 1) * 100) + '% (최대 ' + Math.round(C.SALVAGE_BONUS_MAX * 100) + '%)');
      // 3.7.0 승강장의 열차
      var cargo = C.cargoValue(state), ti = C.trainInfo(state), unit = C.RAIL_SCALE * cargo, autoT = C.autoOn(state, 3) && C.autoEvents(state, 3);
      setText($('plat-cars'), ti.running ? '화물칸 ' + ti.cars + ' / ' + ti.max + (ti.cars ? ' · ×' + ti.mult.toFixed(2) : '') : '');
      var pips = $('plat-pips');
      if (pips.children.length !== ti.max) { pips.textContent = ''; pips.style.gridTemplateColumns = 'repeat(' + ti.max + ', minmax(0, 1fr))'; for (var pi = 0; pi < ti.max; pi++) pips.appendChild(el('i')); }
      for (var pk = 0; pk < pips.children.length; pk++) {
        var pe = pips.children[pk], cls = pk < ti.cars ? 'on' : pk === ti.cars && ti.running ? 'next' : '';
        if (pe.className !== cls) pe.className = cls;
        if (cls === 'next') pe.style.setProperty('--p', Math.round((1 - ti.next / C.carSeconds(state)) * 100) + '%');
      }
      // 무리와의 거리: 막대만 보여 준다(숫자는 없다). 걸음이 고르지 않고 가끔 달려들어서, 언제 닿을지는 눈으로 가늠해야 한다
      var nearPct = ti.running ? Math.max(0, Math.min(100, ti.near * 100)) : 100, danger = ti.running && ti.near <= 0.3;
      $('plat-horde-bar').style.width = nearPct.toFixed(1) + '%';
      setText($('plat-horde-left'), !ti.running ? '' : ti.rush ? '달려와요!' : ti.near > 0.6 ? '멀어요' : ti.near > 0.3 ? '다가와요' : '코앞이에요');
      $('plat-horde-bar').parentNode.parentNode.classList.toggle('near', danger || !!ti.rush);
      // 3.8.6 돌진: 줄 전체가 경고로 바뀐다(이름표 · 막대 · 경적 단추). 경적이 남아 있으면 경적이, 없으면 출발 단추가 깜빡인다
      var hordeRow = $('plat-horde-bar').parentNode.parentNode;
      hordeRow.classList.toggle('rush', !!ti.rush);
      setText($('plat-horde-label'), ti.rush ? '무리 돌진!' : '무리와의 거리');
      $('train-horn').classList.toggle('alert', !!ti.rush && ti.horn > 0);
      $('train-go').classList.toggle('alert', !!ti.rush && !(ti.horn > 0));
      var go = $('train-go'), nextMult = ti.cars < ti.max ? C.carMult(ti.cars + 1) : 0;
      go.disabled = !(ti.running && ti.cars >= 1);
      var goKey = (ti.cars >= 1 ? fmt(ti.gain) : '-') + (ti.full ? 'F' : '');
      if (go._t !== goKey) { go._t = goKey; go.textContent = ''; go.appendChild(el('span', '', ti.full ? '꽉 찼어요 · 출발' : '출발')); go.appendChild(el('span', '', ti.cars >= 1 ? '+' + fmt(ti.gain) : ti.running ? '첫 짐을 싣는 중' : '열차가 없어요')); }
      go.classList.toggle('full', ti.running && ti.full);
      var hb = $('train-horn'); hb.disabled = !(ti.running && ti.horn > 0); setText(hb, '경적 ' + (ti.running ? ti.horn : 0));
      $('platform').classList.toggle('tappable', ti.running && !ti.full);
      setText($('plat-note'), !ti.running ? '기관차를 사면 승강장에 열차가 서요.'
        : ti.rush ? (ti.horn > 0 ? '경적으로 돌진을 막으세요' : '경적이 없어요 · 바로 보내세요')
        : ti.full ? '보내야 다음 열차가 와요'
        : (state.trainsSent || 0) < 5 ? '그림을 누르면 지게차가 서둘러요 · 무리가 닿기 전에 보내세요'      // 3.8.4: 누르는 법은 처음 몇 대만. 횟수 기록은 목표와 업적에 있어서 뺐다
        : ti.hand && !ti.rushed ? '서두른 열차에는 무리가 돌진할 수 있어요 · 경적으로 막아요'      // 3.9.2: 돌진이 언제 오고 어떻게 막는지 그 자리에서 알려 준다
        : ti.cars >= 1 ? '한 칸 더 실으면 ×' + nextMult.toFixed(2) : '');
      $('platform').setAttribute('data-pulls', state.pullsRun || 0); $('platform').setAttribute('data-sent', state.trainsSent || 0);      // 화면 테스트가 읽는다
      zsWake();      // 5.6.0: 승강장 그림은 장면 고리(zsLoop)가 그린다
      C.ROUTES.forEach(function (d) {
        var r = rows.routes[d.id], lv = state.routes[d.id] || 0, cost = C.routeCost(state, d.id);
        setText(r.count, 'Lv ' + lv + ' / ' + d.max);
        // 줄마다 "지금 어떤가 → 사면 어떻게 되나"
        setText(r.info, d.id === 'grade' ? '×' + fmt(Math.pow(C.GRADE_STEP, lv)) + (lv < d.max ? ' → ×' + fmt(Math.pow(C.GRADE_STEP, lv + 1)) : '')
          : lv < d.max ? C.carSeconds(state).toFixed(2) + '초 → ' + (C.carSeconds(state) * C.CREW_STEP).toFixed(2) + '초' : C.carSeconds(state).toFixed(2) + '초마다');      // 3.8.8: 3구역 줄과 같은 꼴(현재 → 다음)
        setText(r.cost, isFinite(cost) ? '×1 ' + IC.supply + fmt(cost) : '최대');
        r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
      });
      var tq = qtyFor(C.maxTrains(state), C.TRAIN_MAX - state.trains), tcost = C.trainCost(state, tq);
      setText(rows.train.count, state.trains + ' / ' + C.TRAIN_MAX);
      setMile(rows.train, state.trains, tq, tcost <= state.supplies, C.FLEET_MILESTONES);
      setText(rows.train.info, state.trains ? '초당 ' + fmt(C.railRate(state)) + ' · 레벨당 +' + fmt(C.railRate(state) / state.trains) : '사면 승강장에 열차가 서요');
      setText(rows.train.cost, isFinite(tcost) ? '×' + tq + ' ' + IC.supply + fmt(tcost) : '최대');
      rows.train.btn.disabled = !(tcost <= state.supplies); afford(rows.train.cost, tcost);
    }
    if (tab === 'z6' && open) {
      renderZoneEvent('tower');
      var sRate = C.survivorRate(state);
      renderCamp();
      var free7 = C.settleFree(state), flag7 = C.campOf(state).flag;
      /* 정착지 1 · 2 · 3: 단의 단계(세 건물의 합, 30이 끝). 앞 단이 하나도 안 선 단은 ???. 펼치면 그 단의 세 칸 */
      rows.tier7.forEach(function (tr, r) {
        var ds = C.SETTLE.filter(function (d) { return d.row === r; }), open7 = ds.some(function (d) { var w = C.settleBlock(state, d.id); return w !== 'prev' && w !== 'locked'; }), sum = 0, max = ds.length * C.LV_MAX, done7;
        ds.forEach(function (d) { sum += C.settleLv(state, d.id); }); done7 = sum >= max;
        setText(tr.row.count, open7 ? 'Lv ' + sum + ' / ' + max : HID); setText(tr.row.desc, open7 ? ds.map(function (d) { var w = C.settleBlock(state, d.id); return w === 'prev' || w === 'locked' ? HID : d.name; }).join(' · ') : HID);
        setText(tr.row.info, open7 ? (done7 ? '세 건물이 모두 ' + C.LV_MAX + '단계' : '일할 생존자 ' + fmt(free7) + '명') : ''); setText(tr.row.cost, !open7 ? '' : done7 ? '건설 완료' : campGridOpen === r ? '접기' : '펼치기');
        tr.row.btn.disabled = !open7; tr.row.btn.classList.toggle('open', campGridOpen === r); tr.row.btn.classList.toggle('row-max', done7);
        var showG = open7 && campGridOpen === r; if (tr.grid.hidden !== !showG) tr.grid.hidden = !showG; if (!showG) return;
        ds.forEach(function (d) { var t8 = tr.tiles[d.id], why8 = C.settleBlock(state, d.id), hid = why8 === 'prev' || why8 === 'locked', lv8 = C.settleLv(state, d.id), need8 = C.settleNeed(state, d.id), left8 = need8 - C.settleWork(state, d.id), brk8 = C.settleBroken(state, d.id);
          setText(t8.name, hid ? HID : d.name); setText(t8.lv, hid ? '' : brk8 ? '부서짐' : 'Lv ' + lv8 + (lv8 >= C.LV_MAX ? ' · 완료' : '')); setText(t8.need, hid ? HID : need8 > 0 ? fmt(left8) + '명' : '건설 완료');
          t8.btn.disabled = hid || !(free7 >= 1) || !(need8 > 0); var cls8 = (flag7 === d.id ? 'flagged ' : '') + (brk8 ? 'broken ' : '') + (hid ? 'hid' : ''); if (t8.btn.className !== cls8) t8.btn.className = cls8; });
      });
      C.CAMP_ROWS.forEach(function (d) { var r7 = rows.camp[d.id], lv7 = C.campRow(state, d.id), c7 = C.campRowCost(state, d.id), pct = function (v) { return Math.round(v * 100) + '%'; };
        var now7 = d.id === 'cart' ? '무리 +' + pct(C.CART_STEP * lv7) : d.id === 'wall7' ? '더디게 +' + pct(C.WALL7_STEP * lv7) : '세울 수 −' + pct(1 - Math.pow(1 - C.ARMS_STEP, lv7)), nx7 = d.id === 'cart' ? '+' + pct(C.CART_STEP * (lv7 + 1)) : d.id === 'wall7' ? '+' + pct(C.WALL7_STEP * (lv7 + 1)) : '−' + pct(1 - Math.pow(1 - C.ARMS_STEP, lv7 + 1));
        setText(r7.count, 'Lv ' + lv7 + ' / ' + d.max); setText(r7.info, now7 + (isFinite(c7) ? ' → ' + nx7 : '')); setText(r7.cost, isFinite(c7) ? '×1 ' + IC.supply + fmt(c7) : '최대'); r7.btn.disabled = !(c7 <= state.supplies); afford(r7.cost, c7); r7.btn.classList.toggle('row-max', !isFinite(c7)); });
      renderTune();
      var aq = qtyFor(C.maxAntennas(state), C.COUNT_MAX - state.antennas), acost = C.antennaCost(state, aq);
      setText(rows.antenna.count, state.antennas + ' / ' + C.COUNT_MAX);
      setMile(rows.antenna, state.antennas, aq, acost <= state.supplies);
      setText(rows.antenna.info, state.antennas ? '초당 ' + fmt(sRate) + '명' : '세우면 생존자가 모여요');
      setText(rows.antenna.cost, isFinite(acost) ? '×' + aq + ' ' + IC.supply + fmt(acost) : '최대');
      rows.antenna.btn.disabled = !(acost <= state.supplies); afford(rows.antenna.cost, acost);
    }
    if (tab === 'z5' && open) {
      renderZoneEvent('guard');
      /* 4.1.0 6구역 다리. 제목 줄 오른쪽: 지금 한 마리를 잡으면 받는 것(연속 배수까지). 그림 아래: 연속 줄 → 초소장 바 → 행렬 카드 → 기록 한 줄 */
      var gRate = C.guardRate(state), br = C.bridgeOf(state), cap = C.comboCap(state), gAuto = (state.upgrades.autoguard || 0) > 0, gSw = C.autoEvents(state, 5);
      var gr = $('guard-rate'), urgent = br.down > 0 || br.warn > 0 || br.wave > 0;
      setText(gr, !(state.posts > 0) ? '' : br.down > 0 ? '뚫렸다 · 방벽을 다시 세우는 중' : br.warn > 0 ? '무리 습격이 온다' : br.wave > 0 ? '무리 습격 · ' + Math.ceil(br.wave) + '초' : '한 마리 +' + fmt(gRate * C.BRIDGE_SPAWN * br.combo));
      gr.classList.toggle('bad', urgent);
      /* 4.1.4: 단계는 제목이 아니라 그림 오른쪽 위 딱지에 적는다(제목에서는 눈에 안 들어왔다). 오르내릴 때 딱지가 움직인다 */
      var lvEl = $('br-level'), lv6 = state.posts > 0 ? (br.streak || 0) : 0; if (lvEl.hidden !== !(lv6 > 0)) lvEl.hidden = !(lv6 > 0); setText(lvEl, lv6 + '단계');
      if (bridgeLvSeen !== null && lv6 !== bridgeLvSeen && (lv6 > bridgeLvSeen || br.down > 0)) { var lc = lv6 > bridgeLvSeen ? 'up' : 'down'; lvEl.classList.remove('up', 'down'); void lvEl.offsetWidth; lvEl.classList.add(lc); if (lc === 'up') bridgeFlash = { at: Date.now(), kind: 'up' }; }
      bridgeLvSeen = lv6; $('bridgescene').setAttribute('data-level', lv6);
      var hr6 = $('heat-row'), jam6 = br.jam > 0; $('heat-bar').style.width = (Math.min(1, br.heat || 0) * 100).toFixed(1) + '%'; setText($('heat-label'), jam6 ? '과열' : '총열'); hr6.classList.toggle('jam', jam6); hr6.classList.toggle('hot', !jam6 && br.heat > 0.75); bsc0 = $('bridgescene'); bsc0.setAttribute('data-heat', (br.heat || 0).toFixed(2)); bsc0.setAttribute('data-jam', jam6 ? 1 : 0);
      var nb = $('nade-btn'), nNeed = C.nadeNeed(state), nReady = (br.nade || 0) >= nNeed, nShow = state.posts > 0; if (nb.hidden !== !nShow) nb.hidden = !nShow;
      setText($('nade-name'), nReady ? '수류탄 던지기' : '수류탄'); setText($('nade-count'), nReady ? '' : (br.nade || 0) + ' / ' + nNeed); nb.disabled = !nReady || br.down > 0 || !br.zs.length;
      bsc0 = $('bridgescene'); bsc0.setAttribute('data-wall', br.wall); bsc0.setAttribute('data-down', br.down > 0 ? 1 : 0); bsc0.setAttribute('data-wave', br.wave > 0 ? 'wave' : br.warn > 0 ? 'warn' : ''); bsc0.setAttribute('data-nade', br.nade || 0);
      $('combo-bar').style.width = (Math.max(0, Math.min(1, (br.combo - 1) / Math.max(0.01, cap - 1))) * 100).toFixed(1) + '%';
      setText($('combo-x'), '×' + br.combo.toFixed(1)); $('combo-x').parentNode.classList.toggle('cold', br.combo <= 1.001);
      var ga = $('guard-auto'), gaText = !(state.posts > 0) ? '초소를 세우면 다리를 막아요' : !gAuto ? '' : !gSw ? '초소장이 쉬고 있어요' : '초소장 · ' + secs(C.bridgeShotSeconds(state)) + '마다 한 발';
      setText(ga, gaText); if (ga.hidden !== !gaText) ga.hidden = !gaText;
      var gb = $('guard-bar'), gbOn = state.posts > 0 && gAuto && gSw; if (gb.hidden !== !gbOn) gb.hidden = !gbOn; if (gbOn) fill(gb, br.zs.length ? br.shot : 0);
      drawBridge();
      var bsc = $('bridgescene'); bsc.setAttribute('data-zs', br.zs.length); bsc.setAttribute('data-kills', state.handKills || 0); bsc.classList.toggle('tappable', state.posts > 0);
      setText($('guard-note'), !(state.posts > 0) ? '' : (state.handKills || 0) < 3 ? '건너오는 것을 눌러 쏘아요. 연달아 잡으면 더 받아요' : (state.breaches || 0) < 1 && (state.handKills || 0) < 40 ? '닿으면 방벽이 깎여요. 다 깎이면 뚫려요' : (br.streak || 0) > 0 && (state.wavesHeld || 0) < 4 ? '무리 습격을 막으면 단계가 올라요. 더 많이 오고 더 받아요' : '다리 안전도 ×' + C.bridgeSafety(state).toFixed(2) + ' · 통행인 ' + C.passerCount(state) + ' / ' + C.PASSERS.length);
      var fl6 = state.firepower || 0, fc6 = C.fireCost(state), ml6 = state.morale || 0, mc6 = C.moraleCost(state);
      setText(rows.fire.count, 'Lv ' + fl6 + ' / ' + C.FIRE_MAX); setText(rows.fire.info, '한 발 ' + (1 + fl6) + (isFinite(fc6) ? ' → ' + (2 + fl6) : ''));
      setText(rows.fire.cost, isFinite(fc6) ? '×1 ' + IC.supply + fmt(fc6) : '최대'); rows.fire.btn.disabled = !(fc6 <= state.supplies); afford(rows.fire.cost, fc6); rows.fire.btn.classList.toggle('row-max', !isFinite(fc6));
      setText(rows.morale.count, 'Lv ' + ml6 + ' / ' + C.MORALE_MAX); setText(rows.morale.info, '연속 ×' + cap.toFixed(1) + (isFinite(mc6) ? ' → ×' + (cap + 0.5).toFixed(1) : ''));
      setText(rows.morale.cost, isFinite(mc6) ? '×1 ' + IC.supply + fmt(mc6) : '최대'); rows.morale.btn.disabled = !(mc6 <= state.supplies); afford(rows.morale.cost, mc6); rows.morale.btn.classList.toggle('row-max', !isFinite(mc6));
      var pq = qtyFor(C.maxPosts(state), C.COUNT_MAX - state.posts), pcost = C.postCost(state, pq);
      setText(rows.post.count, state.posts + ' / ' + C.COUNT_MAX);
      setMile(rows.post, state.posts, pq, pcost <= state.supplies);
      setText(rows.post.info, state.posts ? '한 마리 ' + fmt(gRate * C.BRIDGE_SPAWN) : '세우면 다리를 막아요');
      setText(rows.post.cost, isFinite(pcost) ? '×' + pq + ' ' + IC.supply + fmt(pcost) : '최대');
      rows.post.btn.disabled = !(pcost <= state.supplies); afford(rows.post.cost, pcost);
    }
    if (tab === 'z4' && open) {
      /* 4.0.3 5구역 여섯 대. 차림은 1구역과 같다: 머리줄(왼쪽 숫자 · 오른쪽 자동 안내) → 막대 → 누르는 그림 → 카드(연구 성과) → 기록 한 줄 */
      var ward = C.wardOf(state), nT = ward.seats.length, swOn = !(state.autoOff && state.autoOff[4]);
      var hasAide = (state.upgrades.autolab || 0) > 0, hasNurse = (state.upgrades.nurse || 0) > 0;
      /* 4.0.7 제목 줄(4구역과 같은 꼴: 왼쪽 이름 · 오른쪽 한마디). 오른쪽에는 지금 병실의 형편을 적는다: 위험한 사람이 있으면 그 수(붉게), 없으면 기다리는 사람 수 */
      /* 4.0.8 제목 줄 오른쪽: 혈청을 놓으면 무엇을 얻는지(멈추면 한 대 값, 되돌리면 그 열두 배) */
      var lp = $('lab-points'), dv = C.doseValue(state); setText(lp, !(state.staff > 0) ? '' : '멈춤 +' + fmt(dv) + ' · 되돌림 +' + fmt(dv * C.WARD_CURE)); lp.classList.remove('bad');
      /* 4.0.6 무슨 일이 일어났는지 글로 보이게 한다.
         ① 그림 아래 한 줄: 자리마다의 상태(기다림 · 위험 · 멈춤 · 몇 대째 · 빈 자리). ② 집계 한 줄: 이번 회차에 멈춘 · 되돌린 · 변한 사람 수(자동에 맡긴 동안의 것도 여기 쌓인다) */
      var strip = $('ward-strip'), cells = strip.children, colsT = C.SEAT_MAX + 1, outs = C.wardOutTimes(state);      /* 4.7.3 멈춘 사람이 나가기까지 남은 초 */
      strip.style.gridTemplateColumns = W_LEFT + 'fr ' + ward.seats.map(function () { return ((184 - W_LEFT) / nT).toFixed(2) + 'fr'; }).join(' ');
      for (var sc = 0; sc < colsT; sc++) {
        var cel = cells[sc], ps = sc === 0 ? null : ward.seats[sc - 1], show = sc === 0 || sc <= nT, txt = '', cls = '';
        if (cel.hidden !== !show) cel.hidden = !show;
        if (!show) continue;
        if (sc === 0) { txt = IC.serum + ward.stock; cls = ward.stock > 0 ? 'has' : 'none'; }
        else if (!(state.staff > 0) || !(ps.dose >= 0)) { txt = '빈 자리'; cls = 'none'; }
        else if (ps.dose === 0) { txt = ps.m > 0.7 ? '위험' : '기다림'; cls = ps.m > 0.7 ? 'bad' : ''; }
        else if (ps.dose === 1) { var ot = outs[sc - 1]; txt = ot == null ? '멈춤' : '멈춤 ' + Math.max(1, Math.ceil(ot)) + '초'; cls = ot != null && ot <= 2 ? 'stop leave' : 'stop'; }      /* 4.7.3 나갈 때까지 남은 초. 2초 안이면 붉게 깜빡인다 */
        else { txt = ps.dose + ' / ' + C.WARD_DOSES; cls = 'stop'; }
        setText(cel, txt); if (cel.className !== cls) cel.className = cls;
      }
      /* 4.0.8 회진 차트 · 급한 환자 보상 · 강화 혈청 단추 */
      if (!ward.boost) wardArmed = false;
      var bb = $('boost-btn'); if (bb.hidden !== !ward.boost) bb.hidden = !ward.boost;
      if (ward.boost) { setText(bb, wardArmed ? '강화 혈청 · 놓을 사람을 눌러요' : '강화 혈청 · 세 대 몫'); bb.classList.toggle('armed', wardArmed); }
      var ep = $('er-pick'), hasPick = !!ward.pick; if (ep.hidden !== !hasPick) ep.hidden = !hasPick;
      if (hasPick) ['er-pick-a', 'er-pick-b'].forEach(function (id, k) { var d = C.BOON_BY[ward.pick[k]], key = d.id + ':' + C.boonOf(state, d.id), b = $(id); if (b.getAttribute('data-k') !== key) { b.setAttribute('data-k', key); b.innerHTML = ''; b.appendChild(document.createTextNode(d.name)); b.appendChild(el('small', '', d.text)); } });
      var chEl = $('ward-chart'), ch = ward.chart, showCh = state.staff > 0 && !hasPick; if (chEl.hidden !== !showCh) chEl.hidden = !showCh;
      if (showCh) {
        var doneN = 0; ch.lines.forEach(function (l) { if (l.have >= l.need) doneN++; });
        setText($('chart-name'), ch.done ? '회진을 마쳤어요' : (ch.hard ? '빡빡한 차트 · ' : '회진 차트 · ') + ((state.chartNo || 0) + 1) + '호');
        setText($('chart-count'), ch.done ? '다음 차트 고르기' : C.chartFull(state) ? '물자 한 뭉치' : '혈청 값 +' + Math.round((ch.hard ? C.CHART_HARD : C.CHART_EASY) * 100) + '%');      // 4.1.1: 상한(+200%)에 닿으면 물자로 받는다
        chEl.classList.toggle('hard', !!ch.hard && !ch.done);
        var lines = $('chart-lines'); if (lines.hidden !== !!ch.done) lines.hidden = !!ch.done; if ($('chart-next').hidden !== !ch.done) $('chart-next').hidden = !ch.done;
        if (!ch.done) ch.lines.forEach(function (l, k) { var row = lines.children[k], ok = l.have >= l.need; if (row.classList.contains('ok') !== ok) row.classList.toggle('ok', ok); setText(row.children[1], C.CHART_TEXT[l.k]); setText(row.children[2], l.have + ' / ' + l.need); });
        else if ($('chart-easy').getAttribute('data-k') !== (C.chartFull(state) ? 'f' : '1')) { var cf = C.chartFull(state); [['chart-easy', '가벼운 차트', cf ? '물자 한 뭉치' : '혈청 값 +' + Math.round(C.CHART_EASY * 100) + '%'], ['chart-hard', '빡빡한 차트', cf ? '한 명이라도 변하면 다시 채워요 · 물자 세 뭉치' : '한 명이라도 변하면 다시 채워요 · +' + Math.round(C.CHART_HARD * 100) + '%']].forEach(function (q) { var b = $(q[0]); b.setAttribute('data-k', cf ? 'f' : '1'); b.innerHTML = ''; b.appendChild(document.createTextNode(q[1])); b.appendChild(el('small', '', q[2])); }); }
      }
      $('labscene').setAttribute('data-er', ward.er ? ward.er.dose : ''); $('labscene').setAttribute('data-boost', ward.boost ? 1 : 0); $('lab').setAttribute('data-chart', ward.chart.lines.map(function (l) { return l.have + '/' + l.need; }).join(',') + (ward.chart.done ? ',done' : ''));
      setText($('lab-rate'), !(state.staff > 0) ? '연구원을 뽑으면 사람들이 와요' : !hasAide && !hasNurse ? '개조에서 연구 조교와 간호사를 사요' : !swOn ? '연구 조교와 간호사가 쉬고 있어요'
        : hasAide && hasNurse ? '' : hasAide ? '연구 조교 · ' + secs(C.serumSeconds(state)) + '마다 한 대' : '간호사 · 급한 사람부터');      // 4.0.8: 둘 다 일하고 있으면 적지 않는다(그림에 둘이 서 있고, 자리가 모자라다)
      if ($('lab-rate').hidden !== !$('lab-rate').textContent) $('lab-rate').hidden = !$('lab-rate').textContent;
      var sFull = ward.stock >= C.serumCap(state);
      fill($('lab-bar'), state.staff > 0 && !sFull ? ward.make : 0);
      setText($('serum-name'), sFull ? '혈청이 가득 찼어요' : '혈청 만들기'); setText($('serum-count'), ward.stock + ' / ' + C.serumCap(state));
      $('serum-btn').disabled = !(state.staff > 0) || sFull || ward.stun > 0;
      drawWard();
      $('labscene').setAttribute('data-seats', ward.seats.map(function (p) { return p.dose >= 0 ? p.dose : 'x'; }).join(','));
      $('labscene').setAttribute('data-stock', ward.stock);
      $('labscene').classList.toggle('tappable', state.staff > 0);
      setText($('lab-note'), !(state.staff > 0) ? '' : (state.dosesRun || 0) < 3 ? '단추로 혈청을 만들고, 사람을 눌러 놓아요'
        : (state.curesRun || 0) < 3 ? '한 대면 변하는 것이 멈추고, 여섯 대를 채우면 되돌아와요' : '');
      $('lab-note').classList.remove('boosted');
      setText($('lab-record'), '');      // 4.0.6: 서류 줄은 두지 않는다
      $('lab').setAttribute('data-doses', state.dosesRun || 0); $('lab').setAttribute('data-cures', state.curesRun || 0); $('lab').setAttribute('data-taps', state.serumTaps || 0); $('lab').setAttribute('data-turned', state.turnedRun || 0); $('lab').setAttribute('data-forks', state.projectsDone || 0);      // 화면 테스트가 읽는다
      // 줄: 시험관 · 시약 등급
      var rkc = C.rackCost(state), rgc = C.reagentCost(state), rgl = state.reagent || 0;
      setText(rows.rack.count, nT + ' / ' + C.SEAT_MAX); setText(rows.rack.info, isFinite(rkc) ? nT + '개 → ' + (nT + 1) + '개' : nT + '개');
      setText(rows.rack.cost, isFinite(rkc) ? '×1 ' + IC.supply + fmt(rkc) : '최대'); rows.rack.btn.disabled = !(rkc <= state.supplies); afford(rows.rack.cost, rkc); rows.rack.btn.classList.toggle('row-max', !isFinite(rkc));
      setText(rows.reagent.count, 'Lv ' + rgl + ' / ' + C.REAGENT_MAX); setText(rows.reagent.info, '×' + fmt(Math.pow(C.REAGENT_STEP, rgl)) + (isFinite(rgc) ? ' → ×' + fmt(Math.pow(C.REAGENT_STEP, rgl + 1)) : ''));
      setText(rows.reagent.cost, isFinite(rgc) ? '×1 ' + IC.supply + fmt(rgc) : '최대'); rows.reagent.btn.disabled = !(rgc <= state.supplies); afford(rows.reagent.cost, rgc); rows.reagent.btn.classList.toggle('row-max', !isFinite(rgc));
      var sq = qtyFor(C.maxStaff(state), C.COUNT_MAX - state.staff), scost = C.staffCost(state, sq);
      setText(rows.staff.count, state.staff + ' / ' + C.COUNT_MAX);
      setMile(rows.staff, state.staff, sq, scost <= state.supplies);
      setText(rows.staff.info, '초당 ' + fmt(C.labRate(state)));      // 1.5.9: 연구원은 약품(물자)도 만든다
      setText(rows.staff.cost, isFinite(scost) ? '×' + sq + ' ' + IC.supply + fmt(scost) : '최대');
      rows.staff.btn.disabled = !(scost <= state.supplies); afford(rows.staff.cost, scost);
    }
    if (tab === 'wall') {
      // 방벽을 사는 자리에서 바로 견줘 볼 수 있게: 지금 방어력과 오늘 밤 무리(1.5.1)
      var wDef = C.defensePower(state), wStr = C.nightStrength(state);
      setText($('wall-now'), '방어력 ' + fmt(wDef) + ' · 오늘 밤 무리 ' + fmt(wStr) + ' · ' + (wDef >= wStr ? '방어 가능' : '모자람 ' + fmt(wStr - wDef)));
      $('wall-now').classList.toggle('bad', wDef < wStr);
      C.DEFENSES.forEach(function (d) {
        var r = rows.defenses[d.id], q = qtyFor(C.maxDefenses(state, d.id), 1e6), cost = C.defenseCost(state, d.id, q);
        setText(r.count, String(state.defenses[d.id]));
        setText(r.info, '하나에 방어력 +' + fmt(d.power * m.defense));
        setText(r.cost, '×' + q + ' ' + IC.supply + fmt(cost));
        r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
        var adLeft = C.autoDefLeft(state, d.id);
        setText(rows.autoDef[d.id], d.name + ' · ' + (adLeft ? adLeft + '개 더' : '끔'));
        rows.autoDef[d.id].setAttribute('aria-pressed', adLeft ? 'true' : 'false');
      });
      var fixer = m.repair >= 1;
      $('auto-defs').hidden = !fixer;
      setText($('auto-def-note'), fixer ? '수리공이 ' + secs(C.repairInterval(state)) + '마다 하나씩 사요.\n눌러서 몇 개 더 살지 정해요.' : '개조에서 수리공을 사면 방어 수단을 알아서 사 줘요.');
    }
    C.UPGRADES.forEach(function (u) {
      if ((u.zone < 0 ? 'wall' : 'z' + u.zone) !== tab) return;
      var r = rows.upgrades[u.id], lv = state.upgrades[u.id], cost = C.upgradeCost(state, u.id);
      var softCap = C.upgradeSoftCap(state, u.id);
      setText(r.count, 'Lv ' + lv + ' / ' + u.max);
      // 순찰조: 지금 몇 초마다 뒤지는지와 사고 난 뒤의 초를 함께 보여 준다
      var infoText = '';
      if (u.id === 'patrol') {
        var probe = Object.create(state); probe.upgrades = Object.create(state.upgrades); probe.upgrades.patrol = lv + 1;
        var nowS = secs(C.sweepInterval(state)), nextS = secs(C.sweepInterval(probe));
        infoText = !lv ? '사면 ' + nextS + '마다 한 칸' : lv >= u.max ? '현재 ' + nowS + '마다 한 칸' : '현재 ' + nowS + ' → ' + nextS;
      }
      if (u.id === 'broker') {             // 흥정꾼: 몇 초마다 파는지(지금 → 산 뒤)
        var bp = Object.create(state); bp.upgrades = Object.create(state.upgrades); bp.upgrades.broker = lv + 1;
        var bNow = secs(C.sellInterval(state)), bNext = secs(C.sellInterval(bp));
        infoText = !lv ? '사면 ' + bNext + '마다 판매' : lv >= u.max ? '현재 ' + bNow + '마다 판매' : '현재 ' + bNow + ' → ' + bNext;
      }
      if (u.id === 'autoline') {           // 5.4.0 발파 기사: 발파 준비 시간(현재 → 산 뒤)
        var ap = Object.create(state); ap.upgrades = Object.create(state.upgrades); ap.upgrades.autoline = lv + 1;
        var aNow = Math.round(C.mineBlastCool(state)) + '초', aNext = Math.round(C.mineBlastCool(ap)) + '초';
        infoText = !lv ? '사면 발파 ' + aNext + '마다' : lv >= u.max ? '현재 발파 ' + aNow + '마다' : '현재 ' + aNow + ' → ' + aNext;
      }
      if (u.id === 'repair') infoText = !lv ? '사면 5초마다 하나' : '현재 ' + secs(C.repairInterval(state)) + '마다 하나';
      if (!infoText && lv > 0 && C.effectNow(u, lv)) infoText = '현재 ' + C.effectNow(u, lv);
      // 숙련 상한: 철수와 특성이 적으면 그 위로는 값이 크게 뛴다
      if (softCap < u.max && lv >= softCap && lv < u.max) infoText = (infoText ? infoText + ' · ' : '') + '숙련 상한 Lv ' + softCap + ' · 넘기면 값이 ' + C.CAP_OVER + '배씩';      // 지금까지 쌓인 효과(1.3.0). 설명 줄은 레벨당 오르는 양이다
      setText(r.info, infoText);
      setText(r.cost, isFinite(cost) ? IC.supply + fmt(cost) : lv >= u.max ? '최대' : '잠김');
      r.btn.disabled = !(cost <= state.supplies); afford(r.cost, cost);
      r.btn.classList.toggle('row-owned', lv >= u.max);
    });
  }

  /** 일행 칸: 주인공 이름, 지금 데리고 다니는 친구, 함께 있는 친구들(누르면 바꾼다), 데려오기 단추와 값. */
  /** 4.4.5 품종 그림(칸 그림 15×12칸을 3배로)을 작은 이미지로 만들어 둔다(품종마다 한 번). */
  var petIcons = {};
  function petIcon(b) {
    if (petIcons[b.id]) return petIcons[b.id];
    var u = 'none'; try { var cv = document.createElement('canvas'); cv.width = 47; cv.height = 38; var g = cv.getContext('2d'); if (g && window.Scene && window.Scene.paintPetBig) { window.Scene.paintPetBig(g, 1, 1, 3, { kind: b.kind, id: b.id }); u = 'url("' + cv.toDataURL('image/png') + '")'; } } catch (e) { /* 그림이 없어도 된다 */ }
    return (petIcons[b.id] = u);
  }
  /** 4.4.6 장착 칸 둘(강아지 · 고양이). 누르면 그 아이가 라라 곁을 걷고 간식을 받는다. 빈 칸은 '비어 있어요'. */
  function renderPetSlots() {
    var box = $('pet-slots'), party = C.partyOf(state);
    var key = party.dog + '|' + party.cat + '|' + (state.pet ? state.pet.breed : '') + '|' + (party.dog ? state.kennel[party.dog] : '') + '|' + (party.cat ? state.kennel[party.cat] : '');
    if (box.getAttribute('data-key') === key) return;
    box.setAttribute('data-key', key);
    while (box.firstChild) box.removeChild(box.firstChild);
    ['dog', 'cat'].forEach(function (kind) {
      var id = party[kind], b = null, btn = el('button'), icon = el('i'), txt = el('span');
      C.PET_BREEDS.forEach(function (x) { if (x.id === id) b = x; });
      btn.type = 'button'; btn.id = 'slot-' + kind;
      icon.style.background = (b ? petIcon(b) : petShadow(kind)) + ' center / contain no-repeat #2a2622';
      txt.appendChild(el('small', '', C.PET_KINDS[kind].name + ' 칸'));
      txt.appendChild(document.createTextNode(b ? state.kennel[b.id] : '비어 있어요'));
      btn.appendChild(icon); btn.appendChild(txt);
      btn.setAttribute('aria-pressed', String(!!b && !!state.pet && state.pet.breed === b.id));
      btn.disabled = !b;
      if (b) btn.addEventListener('click', function () { if (C.choosePet(state, b.id).ok) { sfx('click'); Store.save(); render(); } });
      box.appendChild(btn);
    });
  }
  /** 못 만난 친구의 그림자(종류마다 하나. 품종이 드러나지 않는다). */
  var petShadows = {};
  function petShadow(kind) {
    if (petShadows[kind]) return petShadows[kind];
    var u = 'none'; try { var cv = document.createElement('canvas'); cv.width = 47; cv.height = 38; var g = cv.getContext('2d'); if (g && window.Scene && window.Scene.paintPetBig) { window.Scene.paintPetBig(g, 1, 1, 3, { kind: kind, shadow: true }); u = 'url("' + cv.toDataURL('image/png') + '")'; } } catch (e) { /* 그림이 없어도 된다 */ }
    return (petShadows[kind] = u);
  }
  /*
   * 4.5.3 친구 만들기 연출. 데려오기를 누르면 결과(adoptPet)는 이미 정해지고 저장된다. 이 창은 그것을 보여 주기만 한다.
   *   1) 오른쪽 수풀 뒤에 그림자가 숨어 있고, 눈만 반짝인다. 눈빛이 등급이다: 기본 흰빛 · 고급 파란빛 · 희귀 금빛.
   *   2) 누를 때마다 라라가 간식(강아지 뼈다귀 · 고양이 생선)을 던지고, 아이가 한 걸음씩 다가온다. 기본 3번 · 고급 4번 · 희귀 5번.
   *   3) 마지막 간식을 먹으면 그림자가 걷히고 하트가 터진다. 이름 · 등급 · 장착 효과와 특기를 보여 준다.
   *   간식은 보여 주는 것일 뿐 줄어들지 않는다(재화인 간식과 헷갈리지 않게 단추는 '간식 던지기'). 건너뛰기는 바로 3)으로 간다.
   */
  var BF_EYE = { common: '#ffffff', fine: '#8fc3ff', rare: '#ffd95a' }, BF_NEED = { common: 3, fine: 4, rare: 5 };
  var bf = null;
  function bfNow() { return (window.performance && performance.now ? performance.now() : Date.now()) / 1000; }
  function bfOpen(r) {
    var need = BF_NEED[r.rarity.id] || 3;
    bf = { r: r, need: need, fed: 0, x: 132, tx: 132, walkUntil: 0, treat: null, revealAt: 0, hearts: [], t0: bfNow(), raf: 0 };
    $('bf-veil').hidden = false;
    setText($('bf-msg'), '누군가 숨어서 보고 있어요');
    setText($('bf-sub'), '눈빛을 잘 보세요');
    setText($('bf-act'), '간식 던지기 · 0 / ' + need);
    $('bf-skip').hidden = false;
    bfLoop();
  }
  function bfClose() { if (bf && bf.raf) cancelAnimationFrame(bf.raf); bf = null; $('bf-veil').hidden = true; render(); }
  function bfReveal() {
    if (!bf || bf.revealAt) return;
    var r = bf.r, kind = C.PET_KINDS[r.breed.kind], sk = C.petSkillText(r.breed.id);
    bf.revealAt = bfNow(); bf.x = bf.tx = 58; bf.treat = null;
    for (var i = 0; i < 9; i++) bf.hearts.push({ x: 66 + (i % 3) * 4 - 4, y: 40, vx: (i - 4) * 5, vy: -18 - (i % 3) * 6 });
    try { if (!(window.Sound && window.Sound.sample && window.Sound.sample(r.breed.kind === 'cat' ? 'cat' : 'dog'))) sfx('gopen' + ({ common: 0, fine: 1, rare: 2 }[r.rarity.id] || 0)); } catch (e) { /* 소리는 없어도 된다 */ }      // 4.5.6 고양이 · 강아지가 나타날 때 녹음한 울음소리(없으면 뽑기 소리)
    if (r.rarity.id === 'rare') buzz([30, 40, 30]);
    setText($('bf-msg'), r.starUp ? r.breed.name + ' 별 ' + r.star + '개로 강화!' : r.dup ? r.breed.name + (C.hasBatchim(r.breed.name) ? '은' : '는') + ' 이미 별 ' + C.PET_STAR_MAX + '개예요' : r.breed.name + (C.hasBatchim(r.breed.name) ? '이' : '가') + ' 친구가 됐어요!');
    setText($('bf-sub'), r.rarity.name + ' · ' + kind.name + '\n' + (r.starUp ? starText(r.star) + ' · 장착 효과 +' + Math.round(C.PET_STAR_STEP * 100 * (r.star - 1)) + '%' : r.dup ? '친구 조각 ' + IC.pshard + r.shards + ' 얻었어요 · ' + IC.pshard + C.PET_SHARD_PULL + '개로 한 번 더 데려와요' : '장착 ' + C.breedDesc(r.breed).split(' · ').pop() + (sk ? ' · 특기 ' + sk : '')));
    setText($('bf-act'), '좋아요');
    $('bf-skip').hidden = true;
  }
  function bfTap() {
    if (!bf) return;
    if (bf.revealAt) { if (bfNow() - bf.revealAt > 0.4) bfClose(); return; }
    if (bf.treat) return;      // 던진 간식이 아직 날아가는 중
    bf.fed++; bf.treat = { at: bfNow(), from: 30, to: bf.x - 4 };
    sfx('gtap'); buzz(8);
    setText($('bf-act'), '간식 던지기 · ' + bf.fed + ' / ' + bf.need);
    setText($('bf-msg'), bf.fed === 1 ? '킁킁… 냄새를 맡았어요' : bf.fed < bf.need ? '조금 더 다가왔어요' : '거의 다 왔어요');
  }
  function bfDraw() {
    var cv = $('bf-cv'), g = cv && cv.getContext ? cv.getContext('2d') : null; if (!g || !bf) return;
    var S = window.Scene, now = bfNow(), t = now - bf.t0, W = cv.width, H = cv.height, G = 60, r = bf.r;
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#3a4250'; g.fillRect(0, 0, W, H);                       // 저녁 하늘
    g.fillStyle = '#4a5260'; g.fillRect(0, 34, W, 26);                      // 먼 벽
    g.fillStyle = '#5a5e52'; g.fillRect(0, G, W, H - G);                    // 땅
    g.fillStyle = '#6b6f60'; g.fillRect(0, G, W, 1);
    // 간식이 날아간다(포물선). 닿으면 아이가 한 걸음 다가온다
    if (bf.treat) {
      var k = Math.min(1, (now - bf.treat.at) / 0.45), tx = bf.treat.from + (bf.treat.to - bf.treat.from) * k, ty = G - 14 - Math.sin(k * Math.PI) * 18;
      if (r.breed.kind === 'dog') { g.fillStyle = '#f1efe6'; g.fillRect(tx - 2, ty, 5, 1); g.fillRect(tx - 3, ty - 1, 1, 3); g.fillRect(tx + 3, ty - 1, 1, 3); }
      else { g.fillStyle = '#8fc3ff'; g.fillRect(tx - 2, ty - 1, 4, 3); g.fillRect(tx + 2, ty - 2, 1, 1); g.fillRect(tx + 2, ty + 2, 1, 1); g.fillStyle = '#17180f'; g.fillRect(tx - 1, ty, 1, 1); }
      if (k >= 1) {
        var step = (132 - 58) / bf.need;
        bf.treat = null; bf.tx = Math.max(58, bf.x - step); bf.walkUntil = now + 0.5;
        if (bf.fed >= bf.need) setTimeout(bfReveal, 550);
      }
    }
    if (bf.x > bf.tx) bf.x = Math.max(bf.tx, bf.x - 60 * (1 / 60));
    var walking = now < bf.walkUntil && bf.x > bf.tx + 0.5, pet = { kind: r.breed.kind, id: r.breed.id, shadow: !bf.revealAt, walk: walking, step: Math.floor(t * 8) % 2 };
    if (S && S.paintLara) S.paintLara(g, 8, G - 36, 2, false, C.cosmeticLook(state), 'stand', 0);
    if (S && S.paintPet) S.paintPet(g, Math.round(bf.x), G - 22, 2, false, pet, 'none', t);
    // 수풀(처음에는 아이를 반쯤 가린다)
    g.fillStyle = '#3f5a3a'; g.fillRect(126, G - 12, 34, 12); g.fillRect(130, G - 16, 26, 4); g.fillStyle = '#4f6f48'; g.fillRect(132, G - 14, 6, 2); g.fillRect(146, G - 10, 8, 2);
    // 그림자일 때는 눈만 반짝인다(등급의 빛)
    if (!bf.revealAt) {
      var blink = (t % 2.4) < 0.12, ey = walking ? 3 : 4, eyeCol = BF_EYE[r.rarity.id] || '#ffffff';
      if (!blink) { g.fillStyle = eyeCol; g.fillRect(Math.round(bf.x) + 3 * 2, G - 22 + ey * 2, 2, 2); g.fillRect(Math.round(bf.x) + 5 * 2, G - 22 + ey * 2, 2, 2); }
      if (r.rarity.id !== 'common' && Math.floor(t * 3) % 3 === 0) { g.fillStyle = eyeCol; g.fillRect(Math.round(bf.x) + 10, G - 22 + ey * 2 - 3, 1, 1); }
    } else {
      // 하트가 터진다
      var dt = now - bf.revealAt;
      bf.hearts.forEach(function (h) {
        var hx = Math.round(h.x + h.vx * dt), hy = Math.round(h.y + h.vy * dt + 20 * dt * dt);
        if (dt > 1.6) return;
        g.fillStyle = '#ff6f9f'; g.fillRect(hx, hy, 1, 1); g.fillRect(hx + 2, hy, 1, 1); g.fillRect(hx, hy + 1, 3, 1); g.fillRect(hx + 1, hy + 2, 1, 1);
      });
    }
  }
  function bfLoop() { if (!bf) return; try { bfDraw(); } catch (e) { /* 그림이 없어도 결과는 이미 저장됐다 */ } bf.raf = requestAnimationFrame(bfLoop); }
  function renderPet() {
    var p = C.petInfo(state), cost = C.petPullCost(state), have = C.kennelCount(state);
    $('pet-empty').hidden = !!p; $('pet-card').hidden = !p;
    $('hero-input').placeholder = state.heroName;
    document.querySelectorAll('[data-gender]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-gender') === state.heroGender ? 'true' : 'false'); });
    setText($('pet-kind'), (p ? '친구 ' + have + ' / ' + C.PET_BREEDS.length : '아직 친구가 없어요') + ' · ' + IC.treat + fmt(state.treats));
    ['dog', 'cat'].forEach(function (kind) {
      var b = $('adopt-' + kind), k = C.PET_KINDS[kind];
      setText(b.firstChild, k.name + (have ? ' 데려오기' : ' 맞이하기'));
      var free = have && C.petFreeReady(state, kind, todayStr());      // 5.0.1 오늘 무료
      var short = !free && cost > state.antibodies;      // 4.7.5 모자라면 값 옆에 '샘플 부족!'을 붉게 적는다
      setText(b.lastChild, free ? '오늘 무료 1번' : cost ? IC.antibody + fmt(cost) + (short ? ' · 샘플 부족!' : '') + (have ? ' · 무료까지 ' + untilMidnight() : '') : '첫 친구는 그냥 와요');      // 5.0.4 무료를 썼으면 다음 무료까지 남은 시간
      b.classList.toggle('can', !!free);
      b.lastChild.classList.toggle('short', short); b.disabled = short;
      var sb = $('adopt-' + kind + '-shard');      // 4.9.8 조각 데려오기: 조각이 있을 때만 보인다
      var tb = $('adopt-' + kind + '-tix');      // 5.0.1 데려오기권: 있을 때만
      if (tb) { var tx = state.petTix || 0; tb.hidden = !(tx > 0); setText(tb.firstChild, k.name + ' · 데려오기권'); setText(tb.lastChild, IC.ptix + tx); }
      if (sb) { var sh = state.petShards || 0; sb.hidden = !(sh > 0); setText(sb.firstChild, k.name + ' · 조각으로'); setText(sb.lastChild, IC.pshard + sh + ' / ' + C.PET_SHARD_PULL); sb.disabled = sh < C.PET_SHARD_PULL; }
    });
    setText($('pet-odds'), C.PET_RARITIES.map(function (r) { return r.name + ' ' + r.weight + '%'; }).join(' · ') + ' · 겹치면 별 +1(최대 ' + C.PET_STAR_MAX + '개, 별마다 장착 효과 +' + Math.round(C.PET_STAR_STEP * 100) + '%) · 5성 뒤엔 친구 조각 ' + IC.pshard + '(' + C.PET_SHARD_PULL + '개로 한 번 더 데려오기)');
    if (!p) return;
    setText($('pet-name'), p.name);
    var plv = C.petLevel(state, p.breed.id), feed = C.petFeedCost(state);
    setText($('pet-desc'), starText(C.petStar(state, p.breed.id)) + ' · ' + p.rarity.name + ' · ' + p.breed.name + ' · Lv ' + plv + ' / ' + C.PET_LEVEL_MAX);
    setText($('pet-eff'), '장착 · ' + C.petEffectText(state) + (p.skill ? ' · 특기 ' + p.skill : ''));      // 4.4.6 장착 효과와 특기
    var own = C.petOwnBonus(state), pct = function (v) { return (Math.round(v * 1000) / 10) + '%'; };
    setText($('pet-own'), '보유 효과 · ' + C.PET_KINDS.dog.label + ' +' + pct(own.dog) + ' · ' + C.PET_KINDS.cat.label + ' +' + pct(own.cat) + ' · 만난 친구마다 쌓여요');
    setText($('pet-feed'), isFinite(feed) ? '간식 주기 · ' + IC.treat + fmt(feed) : '다 컸어요(최대 레벨)');
    $('pet-feed').disabled = !(feed <= state.treats);
    $('pet-input').placeholder = p.name;
    var face = $('pet-face');
    face.className = 'pet-face ' + p.rarity.id;
    face.style.background = petIcon(p.breed) + ' center / contain no-repeat #2a2622';      // 4.4.4: 품종 그림(큰 그림)
    // 함께 있는 친구들: 목록이 바뀌었을 때만 다시 만든다(매 프레임 만들면 누르는 도중에 단추가 사라진다)
    renderPetSlots();
    var party = C.partyOf(state);
    var key = C.PET_BREEDS.filter(function (b) { return state.kennel[b.id]; }).map(function (b) { return b.id + ':' + state.kennel[b.id]; }).join('|') + '>' + state.pet.breed + '>' + party.dog + '>' + party.cat;
    var box = $('kennel');
    if (box.getAttribute('data-key') === key) return;
    box.setAttribute('data-key', key);
    while (box.firstChild) box.removeChild(box.firstChild);
    if (have < 2) return;
    C.PET_BREEDS.forEach(function (b) {
      if (!state.kennel[b.id]) return;
      var btn = el('button', b.rarity), dot = el('i');
      btn.type = 'button'; btn.id = 'kennel-' + b.id;
      dot.style.background = petIcon(b) + ' center / contain no-repeat #2a2622';
      btn.appendChild(dot); btn.appendChild(document.createTextNode(state.kennel[b.id]));
      btn.title = C.breedDesc(b) + ' · 특기 ' + C.petSkillText(b.id);
      btn.setAttribute('aria-pressed', String(party[b.kind] === b.id));      // 4.4.6 장착한 아이(강아지 하나 · 고양이 하나)가 눌려 있다
      btn.addEventListener('click', function () { if (C.choosePet(state, b.id).ok) { sfx('click'); Store.save(); render(); } });
      box.appendChild(btn);
    });
  }
  var TRAIT_GROUPS = [
    { name: '모든 구역', ids: ['immune', 'bulwark', 'quick', 'thrift'] },
    { name: '구역마다', ids: ['dealer', 'engineer', 'railman', 'scholar'] },
    { name: '철수와 다음 회차', ids: ['pioneer', 'legacy', 'rest', 'reroll', 'auto'] }
  ];
  /** '전체 생산 +200%' 와 '전체 생산 +225%' → '전체 생산 +200% → +225%'(같은 앞말은 한 번만 적는다). */
  function traitStep(a, b) {
    if (!b) return a; if (!a) return b;
    var ta = a.split(' '), tb = b.split(' '), k = 0; while (k < ta.length - 1 && k < tb.length - 1 && ta[k] === tb[k]) k++;
    return { a: a, b: tb.slice(k).join(' ') };
  }
  var exTab = 'trait';      // 4.4.0 특성 탭 안의 칸(특성 · 일행)
  function renderExTab() {
    document.querySelectorAll('[data-ex-set]').forEach(function (b) { var on = b.getAttribute('data-ex-set') === exTab; if (b.getAttribute('aria-pressed') !== String(on)) b.setAttribute('aria-pressed', String(on)); });
    document.querySelectorAll('[data-ex]').forEach(function (sec) { var hide = sec.getAttribute('data-ex') !== exTab; if (sec.hidden !== hide) sec.hidden = hide; });
  }
  function renderTraits() {
    renderExTab();
    renderPet();
    setText($('trait-points'), fmt(state.antibodies));
    var grpLeft = [0, 0, 0], grpMax = [[], [], []];
    C.TRAITS.forEach(function (t) {
      var r = rows.traits[t.id], lv = state.traits[t.id], cost = C.traitCost(state, t.id);
      setText(r.count, 'Lv ' + lv + ' / ' + t.max);
      // 자동화: 3구역 발파 준비 시간이 지금 몇 초이고 찍으면 몇 초가 되는지 보여 준다
      var tInfo = '';
      if (t.id === 'auto') {
        var lvNow = state.traits.auto || 0, tp = Object.create(state); tp.traits = Object.create(state.traits); tp.traits.auto = lvNow + 1;
        var cNow = Math.round(C.mineBlastCool(state)) + '초', cNext = Math.round(C.mineBlastCool(tp)) + '초';
        tInfo = lvNow >= t.max ? '발파 ' + cNow + '마다' : '발파 ' + cNow + ' → ' + cNext + '마다';
      }
      if (!tInfo && lv > 0) tInfo = C.effectNow(t, lv) ? '현재 ' + C.effectNow(t, lv) : t.id === 'pioneer' ? '현재 시작 물자 ' + fmt(100 * Math.pow(10, lv)) : t.id === 'reroll' ? '현재 한 회차에 ' + lv + '번' : '';
      setText(r.info, tInfo);
      /* 4.4.0 효과 한 줄: 현재 → 한 단계 올린 뒤(찍지 않았으면 올렸을 때의 효과만). 선발대 · 다시 뽑기 · 자동화는 자기 말로 */
      var nowT = lv > 0 ? C.effectNow(t, lv) : '', nextT = lv < t.max ? C.effectNow(t, lv + 1) : '';
      if (t.id === 'pioneer') { nowT = lv > 0 ? '시작 물자 ' + fmt(100 * Math.pow(10, lv)) : ''; nextT = lv < t.max ? '시작 물자 ' + fmt(100 * Math.pow(10, lv + 1)) : ''; }
      if (t.id === 'reroll') { nowT = lv > 0 ? '한 회차에 ' + lv + '번' : ''; nextT = lv < t.max ? '한 회차에 ' + (lv + 1) + '번' : ''; }
      if (t.id === 'auto') { nowT = tInfo; nextT = ''; }
      var stp = traitStep(nowT, nextT), dk = typeof stp === 'string' ? stp : stp.a + '→' + stp.b;
      if (r.desc.getAttribute('data-k') !== dk) { r.desc.setAttribute('data-k', dk); r.desc.textContent = ''; if (typeof stp === 'string') r.desc.textContent = stp || t.desc; else { r.desc.appendChild(document.createTextNode(stp.a + ' ')); r.desc.appendChild(el('i', '', '→ ' + stp.b)); } }
      setText(r.cost, isFinite(cost) ? IC.antibody + fmt(cost) : '최대');      // 특성 값은 항체 샘플
      r.barI.style.width = Math.round(lv / t.max * 100) + '%';
      r.btn.disabled = !(cost <= state.antibodies);
      var full = lv >= t.max; r.btn.classList.toggle('row-owned', full); if (r.btn.hidden !== full) r.btn.hidden = full;
      if (full) grpMax[r.grp].push(t.name); else grpLeft[r.grp]++;
    });
    rows.traitGrp.forEach(function (gr, k) { setText(gr.num, grpLeft[k] ? grpLeft[k] + '' : '모두 최대'); var ck = grpMax[k].join('|'); if (gr.chips.getAttribute('data-k') !== ck) { gr.chips.setAttribute('data-k', ck); gr.chips.textContent = ''; grpMax[k].forEach(function (nm) { gr.chips.appendChild(el('span', '', nm + ' 최대')); }); } });
    $('trait-reset').disabled = C.traitsSpent(state) === 0;
    renderChallenges();
    /* 4.4.0 특전 팝업: 고를 수 있는 특전을 모두 적는다(가진 것이 위). 줄마다 레벨, 지금 효과 → 한 장 더 고르면, 최대가 있는 것은 최대 효과 */
    var total = 0; C.PERKS.forEach(function (p) { total += state.perks[p.id] || 0; });
    setText($('perk-count'), total + '장');
    var shown = C.PERKS.filter(function (p) { return !p.retired || state.perks[p.id] > 0; }).sort(function (a, b) { return (state.perks[b.id] || 0) - (state.perks[a.id] || 0); });
    var key = shown.map(function (p) { return p.id + (state.perks[p.id] || 0); }).join('|'), list = $('perks');
    if (list.getAttribute('data-key') === key) return;
    list.setAttribute('data-key', key); list.textContent = '';
    shown.forEach(function (p) {
      var lv = state.perks[p.id] || 0, full = p.max > 0 && lv >= p.max, row = el('div', 'perk-r' + (lv ? '' : ' zero')), nm = el('div'), ef = el('div', 'ef');
      nm.appendChild(el('b', '', p.name)); nm.appendChild(el('span', 'lv', 'Lv ' + lv + (p.max > 0 ? ' / ' + p.max : '')));
      row.appendChild(nm); row.appendChild(el('span', 'mx', full ? '최대' : p.max > 0 ? '최대 ' + C.effectNow(p, p.max).split(' ').pop() : ''));
      var stp = traitStep(lv ? C.effectNow(p, lv) : '', full ? '' : C.effectNow(p, lv + 1));
      if (typeof stp === 'string') ef.textContent = lv ? stp : '한 장 고르면 ' + stp; else { ef.appendChild(document.createTextNode(stp.a + ' ')); ef.appendChild(el('i', '', '→ ' + stp.b)); }
      row.appendChild(ef); list.appendChild(row);
    });
  }

  /** 일지 목록과 '최근 일지' 한 줄. 열린 일지가 바뀔 때만 다시 그린다. */
  /**
   * 일지: 구역(장)마다 탭이 하나씩 있고, 고른 장의 글을 편 순서대로 보여 준다.
   * 아직 열리지 않은 편은 자리만 보이고(몇 편이 남았는지 알 수 있게), 아직 가지 못한 구역의 장은 누를 수 없다.
   */
  var baseNoKey = '';        // 제목 줄의 구역 이름을 마지막으로 잰 때의 글과 화면 너비
  var journalTab = 0;        // 보고 있는 장(구역 번호). 0 이면 가장 최근에 글이 적힌 장을 고른다
  function renderJournal() {
    var read = C.BEATS.filter(function (b) { return state.story[b.id]; });
    var chapters = [], byZone = {};
    C.BEATS.forEach(function (b) { if (!byZone[b.zone]) { byZone[b.zone] = []; chapters.push(b.zone); } byZone[b.zone].push(b); });
    // 처음에는 글이 적힌 장 가운데 가장 뒤의 장을 연다(철수 글은 1장에 있으므로 '마지막에 적힌 글'로 고르면 1장이 열린다)
    if (!journalTab || !byZone[journalTab]) { journalTab = chapters[0]; read.forEach(function (b) { if (b.zone > journalTab) journalTab = b.zone; }); }
    var key = read.map(function (b) { return b.id; }).join(',') + '|' + journalTab + '|' + state.heroName + '|' + state.heroGender;
    if (key === journalShown) return;
    journalShown = key;
    var tabs = $('journal-tabs'), list = $('journal'), latest = read.length ? read[read.length - 1] : null;
    tabs.textContent = ''; list.textContent = '';
    chapters.forEach(function (zone) {
      var got = byZone[zone].filter(function (b) { return state.story[b.id]; }).length;
      // 끝을 본 뒤에 열리는 장(2.3.1): 첫 쪽을 받기 전에는 이름도 쪽 수도 가리고 '???' 로만 보인다. 이름부터가 이야기의 내용이라서다.
      // 2.3.0 에서는 장을 아예 숨겼는데, 뭔가 더 있다는 것은 보여 주는 편이 낫다는 말이 있었다
      var hiddenCh = zone === C.MOM_CHAPTER && !got;
      var btn = el('button', '', hiddenCh ? '???' : (zone === C.MOM_CHAPTER ? '' : zone + '장 ') + byZone[zone][0].zoneName + ' ' + got + '/' + byZone[zone].length);
      btn.type = 'button'; btn.disabled = !got; btn.setAttribute('aria-pressed', zone === journalTab ? 'true' : 'false');
      btn.addEventListener('click', function () { journalTab = zone; renderJournal(); });
      tabs.appendChild(btn);
    });
    byZone[journalTab].forEach(function (b, k) {
      var li = el('li');
      if (!state.story[b.id]) {
        li.className = 'locked';
        li.appendChild(el('span', 'j-no', (k + 1) + (b.mom ? '쪽' : '편')));
        li.appendChild(el('span', 'j-title', b.mom ? '아직 반창고를 떼지 않았어요. 구역을 지나면 이어져요.' : '아직 적지 않았어요. 이 구역의 목표를 채우면 이어져요.'));
      } else {
        li.appendChild(el('span', 'j-no', b.mom ? (k + 1) + '쪽' : b.zone + '장 ' + (k + 1) + '편'));
        li.appendChild(el('span', 'j-title', b.title));
        C.fillStory(b.text, state.heroName, state.heroGender).split('\n\n').forEach(function (para) { li.appendChild(el('p', '', para)); });      // 이름 자리에 지금의 주인공 이름을 넣는다
      }
      list.appendChild(li);
    });
    var momGot = C.momRead(state) > 0;      // 수첩을 받기 전에는 전체 편수에도 넣지 않는다
    setText($('journal-count'), read.length + ' / ' + C.BEATS.filter(function (b) { return momGot || !b.mom; }).length + '편');
  }

  /** 도트 화면에 넘길 값. 장면은 예전 구조의 이름(시설 열 종, 연구, 장비)을 쓰므로 지금 상태를 거기에 맞춰 옮긴다. */
  function sceneView() {
    var b = { scouts: state.buildings.scouts, garden: state.buildings.garden, purifier: state.buildings.purifier, workshop: state.buildings.workshop,
      port: state.stalls, district: state.zone >= 1 ? state.stalls : 0 };   // 좌판은 하역장·자치구 방으로 보인다
    var wearNow = C.cosmeticLook(mainState());      // 외형은 본 게임의 것을 쓴다(원정 중에도 같은 옷)
    return { danger: C.dangerOf(state), look: wearNow, coat: wearNow.coat, flag: wearNow.flag, t: state.dayClock / C.DAY_SECONDS, battle: C.dayPhase(state).phase === 'battle', day: state.day, zone: state.zone,
      safe: C.defensePower(state) >= C.nightStrength(state), boss: C.isBossWave(C.currentWave(state)), def: state.defenses, buildings: b,
      expedition: null, buff: !!state.buff, signal: state.signalLeft > 0, horde: state.zone >= 1 ? 'swarm' : 'walker', special: C.nightSpecials(state, state.day),
      research: { maps: state.upgrades.maps > 0, ration: state.upgrades.stock > 0, shift: state.upgrades.shifts > 0 },
      upgrades: { crowbar: state.upgrades.crowbar > 0, backpack: state.upgrades.cart > 0 }, gear: {},
      settle: state.settle || null,      // 7구역 정착지의 지은 건물(3.1.0)
      still: prefs.shake === 'off',
      pet: (function () { var p = C.petInfo(state); return p ? { kind: p.kind, id: p.breed.id, body: p.breed.body, patch: p.breed.patch } : null; })(),
      pet2: (function () { var p = C.petInfo(state), o = p && C.partyOf(state)[p.kind === 'dog' ? 'cat' : 'dog']; return o ? { kind: p.kind === 'dog' ? 'cat' : 'dog', id: o } : null; })() };      // 4.4.6 함께 장착한 다른 종류의 친구(라라 앞을 걷는다)
  }

  /* ---------- 일어난 일 알리기 ---------- */
  function handleEvents(events) {
    // 업적이 한꺼번에 여럿 달성되면(초기화 뒤 다시 채워질 때 등) 알림을 하나로 묶는다
    var achN = events.filter(function (ev) { return ev.type === 'achievement'; }).length, achMany = achN > 3;
    if (achMany) { toast('업적 ' + achN + '개 달성'); log('업적 ' + achN + '개를 달성했다.', 'good'); sfx('goal'); }
    events.forEach(function (ev) {
      if (ev.found) ev.found.forEach(function (f) {      // 도감에 새로 적힌 좀비
        toast('도감 · 새 좀비 〈' + f.name + '〉'); log('처음 보는 것이 무리에 섞여 있었다. 〈' + f.name + '〉 ' + C.ZOMBIE_RARITIES[f.rarity] + '.', 'story');
        if (f.rarity === 'rare' || f.rarity === 'epic') sfx('goal');
      });
      if (zs3 && ev.type && ev.type.indexOf('mine-') === 0) { try { zs3.event(ev); } catch (e) { window.ZONE7_SCENE_ERROR = String(e && e.stack || e); } }
      if (ev.type === 'patrol') { if (zs1) zs1.searched(ev.tile, true, zsKind(ev.kind), ''); }
      else if (ev.type === 'sweep') { if (zs1) zs1.done(state.sweeps, true, '+' + fmt(ev.bonus)); }
      else if (ev.type === 'sold') { if (zs2 && ev.auto) zs2.sold('딸랑! 흥정꾼 +' + fmt(ev.gain), true, ev.peak); }
      else if (ev.type === 'order-filled') { if (zs2) zs2.filled('흥정꾼이 거래 · +' + fmt(ev.gain), true); }
      switch (ev.type) {
        case 'defended':
          heldLogged = false;
          // 무전 로그에는 굵직한 일만 남긴다: 변이체를 막은 밤과 10번째마다의 밤
          if (ev.boss || ev.wave % 10 === 0) log((ev.boss ? '변이체가 이끈 무리를 막아냈다. ' : ev.wave + '번째 밤을 막아냈다. ') + '물자 ' + fmt(ev.reward) + ' 확보.', 'good');
          if (ev.passer) {      // 6구역: 넉넉하게 막은 밤에 누가 다리를 건넜다
            toast((ev.passer.first ? '6구역 새 통행인 · ' : '6구역 통행인 · ') + ev.passer.name);
            log(ev.passer.name + (C.hasBatchim(ev.passer.name) ? '이' : '가') + ' 다리를 건넜다.' + (ev.passer.first ? ' 도감에 적었다.' : ''), 'good');
          }
          if (ev.edgeFull) { toast('선제 공격을 할 수 있어요'); log('방어 여유가 가득 찼다. 선제 공격을 할 수 있다.', 'good'); }
          sfx('defended'); buzz(20); if (scene) scene.night(true);
          break;
        case 'breached':
          log('방벽이 뚫렸다. 문을 걸어 잠그고 버틴다.', 'bad');
          sfx('breached'); buzz([40, 60, 40]); flash(); if (scene) scene.night(false);
          break;
        case 'held':
          if (!heldLogged) { heldLogged = true; log('무리가 문을 두드리다 물러갔다. 방벽을 보강하기 전까지는 버티기만 한다.', 'bad'); }
          if (ev.counterReady) { toast('반격할 수 있어요'); log('버틴 만큼 되갚을 때다. 반격할 수 있다.', 'good'); }
          if (scene) scene.night('held');
          break;
        case 'arrive':
          if (!ev.siege && ev.defense < ev.strength) { log('무리가 도착했다. ' + C.BATTLE_SECONDS + '초 안에 방벽을 보강하지 않으면 뚫린다.', 'bad'); sfx('dusk'); }
          break;
        case 'challenge-done':
          log('도전 〈' + ev.name + '〉 성공. ' + (ev.first ? '훈장을 받았다. ' + (C.CHALLENGES.filter(function (d) { return d.id === ev.id; })[0] || { perk: { text: '' } }).perk.text + '. ' : '') + '간식 ' + ev.treats + '개.', 'good');
          toast('도전 성공 · ' + ev.name + (ev.first ? ' · 훈장' : '') + ' · 간식 +' + ev.treats); sfx('goal');
          if (fxShow) fxShow('도전 성공', ev.name + (ev.first ? ' · 훈장' : ''), 1, -1, -1);
          if (ev.flags && ev.flags.length) log(ev.flags.join(', ') + (C.hasBatchim(ev.flags[ev.flags.length - 1]) ? '을' : '를') + ' 받았다. 옷장에서 달 수 있다.', 'good');
          break;
        case 'challenge-failed':
          log('도전 〈' + ev.name + '〉 실패. ' + (ev.why === 'time' ? '시간이 다 됐다.' : '조건을 지키지 못했다.') + ' 회차는 그대로 이어진다.', 'bad');
          toast('도전 실패 · ' + ev.name); sfx('breached');
          if (fxShow) fxShow('도전 실패', ev.name, -1, -1, -1);
          break;
        case 'goal-ext':
          log((ev.zone + 1) + '구역 연장 미션 완료: ' + ev.text + '. 물자 ' + fmt(ev.gain) + ', 간식 ' + ev.treats + '개.', 'good');
          toast('연장 미션 · ' + ev.text + ' · 간식 +' + ev.treats); sfx('upgrade');
          break;
        case 'goal':
          // 5.5.0 미션: 2 · 4 · 6개째에만 특전을 고른다. 홀수째는 칸에 체크만 하고 지나간다
          log((ev.zone + 1) + '구역 미션 ' + (ev.done || '') + '/' + (ev.of || C.GOAL_N) + ' 완료: ' + ev.text + '.' + (ev.perk ? ' 특전을 하나 고른다.' : ''), 'good');
          toast('미션 완료 · ' + ev.text + (ev.of ? ' (' + ev.done + '/' + ev.of + ')' : '')); sfx('goal');
          break;
        case 'surge': if (tab === 'z2' && pane === 'play') sfx('surge'); break;      // 알아서 들어간 전력: 3구역을 보고 있을 때만 소리를 낸다
        case 'settle-done':      // 4.2.0: 이장이 다 놓았다(손으로 놓은 것은 누른 자리에서 바로 알린다). 팝업은 띄우지 않는다
          if (ev.auto) campDone(C.SETTLE.filter(function (q) { return q.id === ev.id; })[0], ev.lv, ev.repaired, true);
          break;
        case 'camp-night':
          campFlash = { at: Date.now(), kind: 'breach' }; if (tab === 'z6' && pane === 'play') { sfx('rush'); buzz([40, 40, 40]); if (campPopFn) campPopFn(92, 56, ev.final ? '최후의 밤 · ' + C.FINAL_SECONDS + '초를 버텨요' : '습격 · ' + CAMP_SIDE[ev.side] + '으로 몰린다', 'bad'); }
          if (!ev.final) log('정착지에 무리가 붙었다.', 'bad');
          break;
        case 'stray-in':
          if (tab === 'z6' && pane === 'play') sfx('tab');
          break;
        case 'camp-send':      // 4.3.8: 이장이 보냈다. 문에서 그 자리(또는 그쪽 울타리)로 걸어가는 사람으로 보인다
          if (tab === 'z6' && pane === 'play') { if (ev.id) { var sd8 = C.SETTLE.filter(function (q) { return q.id === ev.id; })[0]; if (sd8) campSendWalkers(campPath(sd8), 2, false); } else if (ev.side >= 0) { var to8 = ev.side === 0 ? [14, 136] : ev.side === 1 ? [172, 96] : [100, 136]; campSendWalkers(ev.side === 1 ? [[60, 136], [34, 136], [44, 96], to8] : [[60, 136], to8], 2, true); } }
          break;
        case 'camp-shift':
          if (tab === 'z6' && pane === 'play') { sfx('tab'); buzz(15); if (campPopFn) campPopFn(92, 56, ev.pin ? '협공! 두 쪽으로 몰린다' : CAMP_SIDE[ev.side] + '으로 몰린다', 'bad'); }
          break;
        case 'night-mile':      // 4.7.8 밤 단계 이정표
          if (tab === 'z6' && pane === 'play' && campPopFn) campPopFn(92, 40, '밤 단계 ' + ev.lv + ' · 간식 +' + ev.treats, 'done');
          toast('밤 단계 ' + ev.lv + ' 달성 · ' + IC.treat + '+' + ev.treats);
          break;
        case 'camp-held':
          campFlash = { at: Date.now(), kind: 'held' }; if (tab === 'z6' && pane === 'play') { sfx('goal'); buzz(30); if (campPopFn) campPopFn(92, 56, '습격을 막았다 +' + fmt(Math.floor(ev.gain)) + '명', 'done'); }
          log('습격을 막았다. 생존자가 ' + fmt(Math.floor(ev.gain)) + '명 더 왔다.', 'good');
          if (ev.final) { log('최후의 밤을 넘겼다. 혈청 마지막 단계를 만들 수 있다.', 'good'); notice('최후의 밤을 막았어요. 구역 › 개조에서 혈청 마지막 단계를 만들 수 있어요.'); }
          break;
        case 'camp-breach':
          campFlash = { at: Date.now(), kind: 'breach' }; if (tab === 'z6' && pane === 'play') { sfx('rush'); buzz([80, 40, 140]); if (campPopFn) campPopFn(92, 56, ev.name ? '뚫렸다 · ' + ev.name + ' 부서짐' : '뚫렸다', 'bad'); }
          log(ev.name ? '정착지가 뚫렸다. ' + ev.name + (C.hasBatchim(ev.name) ? '이' : '가') + ' 부서졌다.' : '정착지가 뚫렸다.', 'bad');
          if (ev.final) log('최후의 밤에 뚫렸다. 건물을 고치고 다시 맞을 수 있다.', 'bad');
          break;
        case 'train':      // 3.4.0: 승강장의 열차가 떠났다(why: hand 손으로 · auto 역무원 · full 만차 · horde 무리에 닿음)
          if (zs4) zs4.event(ev);
          if (ev.why === 'horde') { if (state.zone === 3) log('무리가 승강장에 닿았다. 뒤쪽 ' + (ev.cars - ev.kept) + '칸을 떼고 떠났다.', 'bad'); if (tab === 'z3' && pane === 'play') { sfx('breached'); buzz(60); } }
          else if (ev.full) { if (state.zone === 3) log('12칸 만차를 보냈다. 물자 ' + fmt(ev.gain) + ' 확보.', 'good'); if (tab === 'z3' && pane === 'play') sfx('goal'); }
          else if (tab === 'z3' && pane === 'play') sfx('train');
          break;
        case 'load':      // 5.6.0: 칸이 실려 몫을 받았다(승강장 그림에 +물자를 띄운다)
          if (zs4) zs4.event(ev);
          break;
        case 'horde-sprint':      // 무리가 달려든다: 4구역을 보고 있을 때만 알린다
          if (zs4) zs4.event(ev);
          if (tab === 'z3' && pane === 'play') { sfx('rush'); buzz([40, 60, 40]); }
          break;
        case 'ending':
          pendingEnding = ev;      // 일지 창과 특전 창이 닫힌 뒤에 끝 화면을 띄운다(render 가 본다)
          log('혈청을 완성했다. 7구역에 닿았다.', 'story');
          log('생존자 ' + fmt(ev.saved) + '명을 구조했다. 모두 ' + fmt(Math.floor(ev.rescued)) + '명.' + (ev.tierUp ? ' 거점이 더 북적인다. 전체 생산이 늘었다.' : ''), 'good');
          if (ev.higher) { log('위험 ' + ev.danger + '단계에서 끝을 봤다. 위험 ' + Math.min(C.DANGER_MAX, ev.danger + 1) + '단계를 고를 수 있다. 전체 생산이 영구히 늘었다.', 'good'); toast('위험 ' + ev.danger + '단계 돌파'); }
          else if (ev.fastestHere && ev.count > 1) { log('이 단계의 가장 빠른 기록이다. ' + C.formatDuration(ev.runSeconds) + '.', 'good'); toast('새 기록 · ' + C.formatDuration(ev.runSeconds)); }
          if (ev.count === 1) log('이제 철수할 때 다음 회차의 위험 단계를 고를 수 있다.', 'good');
          if (ev.dangerTickets) log('위험 단계 보상으로 뽑기권 ' + ev.dangerTickets + '장을 받았다.', 'good');
          break;
        case 'salvage':
          toast('4구역 표류 화물 · ' + ev.name); log('선로에서 ' + ev.name + (C.hasBatchim(ev.name) ? '을' : '를') + ' 찾았다.', ''); if (!pastZoneText('4구역')) sfx('signal');
          break;
        case 'salvage-gone':
          log('표류 화물을 놓쳤다.', '');
          break;
        case 'order':
          toast('2구역 단골 주문 · ' + ev.name); log(ev.name + (C.hasBatchim(ev.name) ? '이' : '가') + ' 상품 ' + fmt(ev.need) + '개를 찾는다.', ''); if (!pastZoneText('2구역')) sfx('signal');
          break;
        case 'order-filled':      // 흥정꾼·자동 제어반·자동 신호가 알아서 넘긴 것(1.3.1)
        case 'salvage-filled':
          if (ev.first) { toast('새로 적었다 · ' + ev.name); log(ev.name + '. 도감에 적었다.', 'good'); }
          else log(ev.name + (ev.type === 'order-filled' ? '에게 흥정꾼이 상품을 팔았다.' : (C.hasBatchim(ev.name) ? '을' : '를') + ' 알아서 거뒀다.') + ' 물자 ' + fmt(ev.gain) + ' 확보.', 'good');
          break;
        case 'ward-turned':      // 5구역: 변한 사람이 달려든다
          wardLunge = { at: Date.now(), seat: ev.at, look: ev.look || 0 }; if (ev.at === 'er') wardErFx = null;
          if (tab === 'z4' && pane === 'play') { sfx('rush'); buzz([60, 40, 120]); }
          break;
        case 'bridge-shot':      // 4.1.0: 초소장이 쏜다
          if (tab === 'z5' && pane === 'play') { bridgeFx.push({ at: Date.now(), x: BR_X0 + Math.min(1, ev.x) * BR_W, kind: ev.kill ? 'kill' : 'hit', big: ev.big, hand: false }); if (bridgeFx.length > 60) bridgeFx.shift(); (ev.booms || []).forEach(function (bx6) { bridgeFx.push({ at: Date.now(), x: BR_X0 + Math.min(1, bx6) * BR_W, kind: 'boom' }); }); if (ev.kill && ev.gain > 0 && bridgePopFn) bridgePopFn(BR_X0 + ev.x * BR_W, 40, '+' + fmt(ev.gain), 'hit'); }
          break;
        case 'bridge-leak':
          bridgeLeak = Date.now(); if (tab === 'z5' && pane === 'play' && ev.big) { sfx('rush'); buzz(40); if (bridgePopFn) bridgePopFn(46, 30, '연속이 끊겼다', 'bad'); }
          break;
        case 'bridge-warn':      // 4.1.2: 떼가 온다
          if (tab === 'z5' && pane === 'play') { bridgeFlash = { at: Date.now(), kind: 'warn' }; sfx('rush'); buzz([40, 40, 40]); if (bridgePopFn) bridgePopFn(130, 24, '무리 습격', 'wave'); }
          break;
        case 'bridge-held':
          if (tab === 'z5' && pane === 'play') { sfx('goal'); buzz(30); if (bridgePopFn) bridgePopFn(100, 24, '습격을 막았다 +' + fmt(ev.gain), 'held'); }
          log('무리 습격을 막았다. 다리 ' + ev.streak + '단계.', 'good');
          break;
        case 'bridge-breach':
          bridgeFlash = { at: Date.now(), kind: 'breach' }; bridgeFx = [];
          if (tab === 'z5' && pane === 'play') { sfx('rush'); buzz([80, 40, 140]); if (bridgePopFn) bridgePopFn(92, 30, '뚫렸다', 'wave'); }
          break;
        case 'ward-er':      // 4.0.8: 이동 침대가 들어온다
          wardEr = Date.now(); wardErFx = null; if (tab === 'z4' && pane === 'play') { sfx('signal'); buzz(20); }
          break;
        case 'ward-nurse':
          wardFx[ev.at] = { at: Date.now(), kind: 'stop', nurse: true };
          break;
        case 'mastered':
          toast(ev.all ? '세 품목을 모두 익혔다' : ev.name + ' 숙련'); log(ev.name + (C.hasBatchim(ev.name) ? '이' : '가') + ' 손에 익었다.' + (ev.all ? ' 세 품목을 모두 익혀 라인이 더 빨리 돈다.' : ''), 'good'); sfx('goal');
          break;
        case 'zev':
          toast(({ rail: '4구역 ', guard: '6구역 ', tower: '7구역 ' }[ev.id] || '') + ev.name + (C.hasBatchim(ev.name) ? '이' : '가') + ' 왔어요'); log(ZEV_TEXT[ev.id].lead.replace('왔어요.', '왔다.').replace('섰어요.', '섰다.').replace('들어왔어요.', '들어왔다.'), ''); sfx('signal');
          break;
        case 'zev-auto':
          log(ev.id === 'rail' ? '자동 신호가 특별 화물을 실어 보냈다. 물자 ' + fmt(ev.gain) + ' 확보.' : ev.id === 'guard' ? '초소장이 행렬을 통과시켰다. 물자 ' + fmt(ev.gain) + ' 확보.' : '송신 기사가 무전에 응답했다. 생존자 ' + fmt(ev.people) + '명이 왔다.', 'good');
          break;
        case 'zev-gone':
          break;
        case 'boss-perk':
          log('변이체를 막은 몫으로 특전 하나를 고른다.', 'good');
          break;
        case 'mine-raid':
          if (state.zone === 2) { log('막아 둔 옛 굴에서 좀비가 나온다.', 'bad'); if (tab === 'z2' && pane === 'play') { sfx('rush'); buzz([40, 60, 40]); } }
          break;
        case 'mine-break':
          if (ev.boss) { log('지하 ' + ev.depth + 'm 암반을 깼다.' + (ev.route ? ' 아래는 ' + ev.route + '다.' : ''), 'good'); if (tab === 'z2' && pane === 'play') { sfx('goal'); buzz(30); } }
          break;
        case 'mine-boss-fail':
          if (tab === 'z2' && pane === 'play') sfx('rush');
          break;
        case 'mine-spill':
          log('좀비가 큰 광차를 뒤엎었다. 모은 ' + ev.n + '덩이를 잃었다.', 'bad');
          break;
        case 'mine-send':
          if (ev.why === 'auto') log('운반 반장이 큰 광차를 먼저 보냈다. 덤 ' + fmt(ev.bonus) + '.', 'good');
          else if (tab === 'z2' && pane === 'play') { sfx(ev.full ? 'goal' : 'sell'); buzz(ev.full ? 30 : 15); }
          break;
        case 'mine-chest':
          if (ev.first && ev.find) { var mf = C.MINE_FINDS.filter(function (d) { return d.id === ev.find; })[0]; if (mf) { toast('새 발견물 · ' + mf.name); log('옛 금고에서 ' + mf.name + (C.hasBatchim(mf.name) ? '을' : '를') + ' 찾았다. 도감에 적었다.', 'good'); } }
          if (tab === 'z2' && pane === 'play') sfx('goal');
          break;
        case 'mine-kill':
        case 'mine-gem':
          if (tab === 'z2' && pane === 'play') sfx('buy');
          break;
        case 'order-gone':
          log('단골이 기다리다 돌아갔다.', '');
          break;
        case 'achievement':
          if (achMany) break;
          toast('업적 달성 · ' + ev.name); log('업적을 달성했다. 〈' + ev.name + '〉 ' + ev.text + '.', 'good'); sfx('goal'); buzz(25);
          break;
        case 'story':
          log(ev.mom ? '엄마의 수첩에서 반창고를 하나 뗐다. 〈' + ev.title + '〉' : '일지에 새 글을 적었다. 〈' + ev.title + '〉', 'story');
          journalTab = ev.zone;                                 // 일지를 열면 방금 적힌 장이 보인다
          if (prefs.storyPop !== 'off') Story.push(ev.mom ? ev.zoneName : ev.zone + '구역 ' + ev.zoneName + ' · 생존 일지', ev.text, ev.title);
          else notice('일지에 새 글이 적혔어요. 기록 > 일지에서 읽을 수 있어요.');
          break;
      }
    });
  }
  /** 자리를 비운 동안 벌어진 일을 한 번에 알린다. */
  /*
   * 돌아왔을 때의 정산 화면: 게임을 켜 둔 채 다른 앱에 다녀오면 시작 화면이 다시 나오지 않으므로,
   * 자리 비움 보상을 띄우기 전에 짧은 로딩 화면(우비 소년과 좀비의 추격)을 먼저 보여 준다.
   *   길이는 비운 시간에 비례한다: 1.2초 ~ 3.2초(최대치인 4시간을 비웠을 때). done 은 끝난 뒤 부를 함수.
   *   화면을 만들지 못하면(요소 없음 등) 바로 done 을 부른다.
   */
  var BACK_MIN_MS = 1200, BACK_SPAN_MS = 2000;
  function backSplash(elapsed, done) {
    var box = $('back');
    if (!box || !box.hidden) { done(); return; }
    var ms = BACK_MIN_MS + BACK_SPAN_MS * Math.max(0, Math.min(1, elapsed / C.OFFLINE_CAP));
    setText($('back-text'), duration(Math.min(elapsed, C.OFFLINE_CAP)) + ' 동안의 일을 정산하는 중…');
    var bar = $('back-bar');
    bar.style.transition = 'none'; bar.style.width = '0'; void bar.offsetWidth;
    bar.style.transition = 'width ' + ms + 'ms linear'; bar.style.width = '100%';
    box.hidden = false;
    setTimeout(function () { box.hidden = true; try { done(); } catch (e) { console.error(e); } }, ms);
  }
  function reportAway(r, splash) {
    var first = !r.logged; r.logged = true;      // 정산 화면을 거쳐 두 번째로 불릴 때는 로그를 또 남기지 않는다
    if (first && r.nights > 0) log('자리를 비운 동안 밤 ' + r.nights + '번을 막아냈다. 물자 ' + fmt(r.nightReward) + ' 확보.', 'good');
    if (first && r.held) log('막을 수 없는 무리가 와서 문을 걸어 잠그고 버텼다. 방벽을 보강해야 한다.', 'bad');
    if (r.elapsed < AWAY_THRESHOLD || !(r.gain > 0)) return;
    // 돌아왔을 때의 보상 창: 쌓인 물자를 크게 보여 준다. 물자는 이미 들어와 있고, "받기"는 창을 닫을 뿐이다.
    if (splash) { backSplash(r.elapsed, function () { reportAway(r, false); }); return; }
    var total = r.gain + (r.nightReward || 0), lines = [];
    setText($('away-gain'), '+' + fmt(total));
    setText($('away-text'), (r.capped ? '오래 비웠어요. 최대치인 ' + duration(r.counted) + '치만 계산했어요' : duration(r.elapsed) + ' 동안 거점이 돌아갔어요') + ' · 효율 ' + Math.round(r.rate * 100) + '%');
    if (r.nights > 0) lines.push('방어 성공한 밤 ' + r.nights + '번 · 전리품 ' + fmt(r.nightReward));
    if (r.trains > 0) lines.push('돌아온 열차 ' + r.trains + '편');
    if (r.held) lines.push('막을 수 없는 밤이 와서 버티는 중이에요');
    var list = $('away-list');
    while (list.firstChild) list.removeChild(list.firstChild);
    lines.forEach(function (t) { list.appendChild(el('li', '', t)); });
    $('away').hidden = false;
    try { $('away-ok').focus(); } catch (e) { /* 초점을 못 옮겨도 닫을 수 있다 */ }
  }
  /** '바로 가기': 안내가 가리키는 화면을 연다. */
  function goTo(view) {
    var target = view === 'trait' ? 'exped' : view === 'base' ? 'base' : 'manage';
    if (view === 'zone') { tab = 'z' + state.zone; pane = C.goals(state, state.zone).some(function (g) { return !g.done; }) && state.buildings.scouts > 0 ? 'goal' : 'play'; }
    if (view === 'wall') tab = 'wall';
    var nav = target === 'exped' ? $('mnav-exped') : document.querySelector('[data-mview-set="' + target + '"]');
    if (nav) nav.click();
    if (target === 'exped') { var gs = document.querySelector('[data-grow-set="exped"]'); if (gs) gs.click(); }      // 4.5.4 성장 탭의 특성 칸으로
    render();
    var box = document.querySelector('[data-view="' + target + '"]');
    try { if (box) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* 오래된 브라우저: 화면만 바뀐다 */ }
  }

  function flash() {
    if (prefs.shake === 'off') return;                 // 설정에서 화면 흔들림을 껐다
    var p = $('night');
    p.classList.remove('shake');
    void p.offsetWidth; // 애니메이션을 다시 시작시키기 위한 리플로
    p.classList.add('shake');
  }

  function frame() {
    var now = Date.now();
    var dt = (now - lastFrame) / 1000;
    lastFrame = now;
    if (!document.hidden && now - Cloud.lastCycle >= CLOUD_EVERY_MS) Cloud.check(); // 1분마다 서버와 맞춘다
    if (!document.hidden && now - Update.lastCheck >= UPDATE_EVERY_MS) Update.check(); // 30분마다 새 버전 확인(설치형만)
    if (paused) return;    // 다른 기기가 진행 중: 이 기기의 시간은 흐르지 않는다
    if (!(dt > 0)) return; // 시스템 시계가 뒤로 간 경우
    if (dt > AWAY_THRESHOLD) { if (!home) reportAway(C.applyOffline(state, dt), true); }      // 탭이 잠들었다 깨어남: 정산 화면을 먼저 보여 준다. 스테이지는 그동안 멈춰 있었던 것으로 친다
    else { handleEvents(C.tick(state, dt)); if (!document.hidden && C.dailyPlay(mainState(), dt, todayStr()) > 0) log('켜 두고 지킨 덕에 간식 1개를 얻었다.'); }      // 4.9.6 켜 두고 노는 시간
    if (home && state.stage && C.stageStatus(state).over) endStage(false);      // 스테이지가 끝났다: 결과를 본 게임에 적고 돌아간다

    if (now >= nextFlavor) {
      if (nextFlavor) log(nextChatter());
      nextFlavor = now + 120000 + Math.random() * 120000;      // 2~4분에 한 줄(전에는 30초쯤마다라 로그를 뒤덮었다)
    }
    if (!document.hidden) {
      if (now - lastSave >= AUTOSAVE_MS) { lastSave = now; Store.save(); }
    }
    render();
  }
  /** 한 프레임의 오류가 게임 전체를 멈추지 않게 감싼다. 안내는 한 번만 띄운다. */
  function safeFrame() {
    try { frame(); }
    catch (e) {
      console.error(e);
      if (!frameErrorShown) { frameErrorShown = true; notice('화면 갱신 중 문제가 생겼습니다. 저장 코드를 복사한 뒤 새로 고쳐 주세요.'); }
    }
  }

  /* ---------- 입력 연결 ---------- */
  function popNumber(text) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var wrap = $('scavenge-wrap');
    var s = el('span', 'pop', text);
    s.style.left = (30 + Math.random() * 40) + '%';
    s.addEventListener('animationend', function () { s.remove(); });
    wrap.appendChild(s);
  }

  /** 두 번 눌러야 실행되는 버튼. 4초 안에 다시 누르지 않으면 원래대로 돌아간다. */
  function twoStep(btn, armedText, action) {
    var timer = null, original = '';
    btn.addEventListener('click', function () {
      if (btn.dataset.armed) {
        clearTimeout(timer); delete btn.dataset.armed;
        action();
        return;
      }
      original = btn.textContent;
      btn.dataset.armed = '1';
      btn.textContent = armedText;
      timer = setTimeout(function () { delete btn.dataset.armed; btn.textContent = original; render(); }, 4000);
    });
  }

  /*
   * 저장 코드: 저장 글(JSON)을 base64 로 바꾼 것.
   *   btoa 는 한글을 그대로 넣으면 오류를 낸다(주인공·친구 이름에 한글이 들어가면서 코드가 안 만들어지던 원인, 0.8.10 에서 고침).
   *   그래서 먼저 UTF-8 로 바꾼 뒤 base64 로 만든다. 읽을 때는 거꾸로 하되, 예전 코드(한글이 없던 때의 것)도 읽을 수 있게 한다.
   */
  function encodeSave(json) { return btoa(unescape(encodeURIComponent(json))); }
  function decodeSave(code) {
    var raw = atob(code);
    try { return decodeURIComponent(escape(raw)); } catch (e) { return raw; }
  }
  /** 5.1.1 '3분 전' · '2시간 전' · '어제' 같은 말 */
  function agoText(at) { var m = Math.max(0, Math.round((Date.now() - at) / 60000)); return m < 1 ? '방금' : m < 60 ? m + '분 전' : m < 1440 ? Math.floor(m / 60) + '시간 전' : Math.floor(m / 1440) + '일 전'; }
  /** 5.1.1 설정의 되살리기 줄: 백업 · 되돌리기가 있을 때만 보인다 */
  function renderBak() {
    var b = readBak(), u = readUndo();
    if ($('bak-row')) { $('bak-row').hidden = !b; if (b) setText($('bak-info'), agoText(b.at) + ' 백업(10분마다 저장돼요)으로 돌아가요.'); }
    if ($('undo-row')) { $('undo-row').hidden = !u; if (u) setText($('undo-info'), agoText(u.at) + ', 불러오기 · 처음부터 다시 직전의 기록으로 돌아가요.'); }
  }
  /** 백업 글로 되살린다. 지금 기록은 되돌리기 칸에 둔다(되살리기도 되돌릴 수 있게). */
  function restoreFrom(b, what) {
    if (!b) return;
    if (home) { saveMsg('원정 중에는 되살릴 수 없어요. 거점으로 돌아온 뒤에 하세요.', true); return; }
    var next; try { next = C.deserialize(b.text, Date.now()); } catch (e) { saveMsg('되살릴 기록을 읽을 수 없어요: ' + e.message, true); return; }
    var cur = C.serialize(mainState());
    state = next; Store.save(); writeUndo(cur);
    saveMsg(what, false); log('기록을 되살렸다.', 'good');
    Cloud.flush(); renderBak(); render();
  }
  function saveMsg(text, bad) {
    var m = $('save-msg');
    m.textContent = text;
    m.className = 'save-msg' + (bad ? ' save-bad' : '');
  }

  function wire() {
    $('scavenge').addEventListener('click', function () { search(); });   // 수색 지도의 다음 칸을 뒤진다
    // 구역 화면 안의 전환(운영 / 강화 / 목표)
    Array.prototype.forEach.call($('zone-panes').children, function (b) {
      b.addEventListener('click', function () { pane = b.dataset.pane; render(); });
    });
    // 구역 지도: 구역 화면의 단추나 머리띠의 구역 번호를 누르면 열린다
    var openMap = function () { zmapPick = state.zone; renderZoneMap(); $('zmap').hidden = false; };
    $('zmap-open').addEventListener('click', openMap);
    $('route').addEventListener('click', openMap);
    $('zmap-close').addEventListener('click', function () { $('zmap').hidden = true; });
    $('perk-open').addEventListener('click', function () { renderTraits(); $('perks-veil').hidden = false; sfx('click'); });      // 4.4.0 특전 팝업
    $('perks-close').addEventListener('click', function () { $('perks-veil').hidden = true; });
    $('danger-down').addEventListener('click', function () { if (C.setDangerNext(state, (state.dangerNext || 0) - 1).ok) { sfx('tab'); Store.save(); render(); } });
    $('danger-up').addEventListener('click', function () { if (C.setDangerNext(state, (state.dangerNext || 0) + 1).ok) { sfx('tab'); Store.save(); render(); } });
    Array.prototype.forEach.call(document.querySelectorAll('[data-hub]'), function (b) { b.addEventListener('click', function () { if (b.disabled) return; setHubTab(b.dataset.hub); if (b.dataset.hub === 'exped') renderStages(); }); });
    $('gacha-pull').addEventListener('click', gOpenMachine);      // 4.4.1: 뽑기는 기계 창에서(1회 · 10회)
    $('gacha-close').addEventListener('click', gClose);
    $('gacha-odds-toggle').addEventListener('click', function () { var o = $('gacha-odds'); o.hidden = !o.hidden; if (!o.hidden) gOdds(); setText($('gacha-odds-toggle'), o.hidden ? '확률 보기' : '확률 접기'); sfx('click'); });
    $('gacha-cv').addEventListener('click', function (e) { var rc = $('gacha-cv').getBoundingClientRect(); gTap((e.clientX - rc.left) / rc.width * GW, (e.clientY - rc.top) / rc.height * GH); });
    $('ticket-buy').addEventListener('click', function () {
      if (C.buyTicket(state).ok) { sfx('buy'); Store.save(); renderShop(); return; }
      /* 4.7.6 간식이 모자라면: 얼마나 모자란지 알리고 단추 줄을 한 번 흔든다(뽑기 기계의 뽑기권 부족과 같은 모양) */
      toast('간식이 부족해요 · ' + IC.treat + fmt(Math.max(1, C.TICKET_TREATS - Math.floor(state.treats || 0))) + ' 더 필요해요'); sfx('tab'); buzz([30, 30, 30]);
      var row = $('ticket-buy').parentElement; row.classList.remove('nope'); void row.offsetWidth; row.classList.add('nope');
    });
    $('odds-toggle').addEventListener('click', function () { oddsOpen = !oddsOpen; renderShop(); });
    $('stage-quit').addEventListener('click', function () {
      if (!home) return;
      confirmBox('원정에서 돌아가기', '스테이지를 그만두고 거점으로 돌아가요. 여기까지 한 것은 남지 않아요.', '계속한다', '돌아간다', function () { endStage(true); });
    });
    $('hub-open').addEventListener('click', openHub);
    $('hub-close').addEventListener('click', function () { $('hub').hidden = true; });
    // 4.5.3 친구 만들기 창: 그림이나 단추를 누르면 간식을 던진다. 건너뛰기는 바로 결과로
    $('bf-cv').addEventListener('click', bfTap);
    $('bf-act').addEventListener('click', bfTap);
    $('bf-skip').addEventListener('click', function () { sfx('click'); bfReveal(); });
    $('bf-cv').addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); bfTap(); } });
    $('away-ok').addEventListener('click', function () { $('away').hidden = true; sfx('buy'); });
    ['goal-go', 'm-goal-go'].forEach(function (id) { $(id).addEventListener('click', function () { if (guideNow && guideNow.view) goTo(guideNow.view); }); });
    $('signal').addEventListener('click', function () {
      var r = C.answerSignal(state);
      if (!r.ok) return; // 누르는 순간 신호가 끊긴 경우
      toast(r.kind === 'supplies' ? '보급품 · ' + IC.supply + '+' + fmt(r.gain) : r.kind === 'treats' ? '보급품 · ' + IC.treat + '+' + r.treats : '지원 · ' + r.seconds + '초 동안 생산 ' + r.mult + '배');
      sfx(r.kind === 'treats' ? 'feed' : 'answer'); render();
    });
    $('fortify').addEventListener('click', function () {
      var r = C.fortify(state);
      if (!r.ok) return; // 그사이 물자가 모자라졌거나 이미 충분해진 경우
      sfx('fortify'); render();
    });
    $('open-zone').addEventListener('click', function () {
      var r = C.openZone(state);
      if (!r.ok) return;
      if (r.soon) log(r.zone.no + '구역 ' + r.zone.name + '의 문 앞에 닿았다. 문은 아직 열리지 않는다.', 'good');
      else { log(r.zone.no + '구역 ' + r.zone.name + '의 문을 열었다. 앞 구역은 그대로 남아 물자를 보낸다.', 'good'); tab = 'z' + r.index; pane = 'play';      /* 2.8.9: 새 구역은 운영 화면부터. 목표 화면에서 넘어가면 새 구역의 목표 화면에 그대로 서 있었다 */ moveFx(r.zone.no + '구역', r.zone.name, 1, r.index - 1, r.index); }
      sfx('relocate'); Store.save(); Cloud.flush(); render();
    });
    // 4구역: 청신호. 이 신호로 도착한 열차가 있으면 평소의 도착 알림을 그대로 낸다.
    // 3.8.0: 승강장 그림을 누르면 다음 칸이 빨리 붙는다(손이 쉬지 않게). 누른 자리에 불꽃이 튄다
    $('platform').addEventListener('click', function () {
      var res = C.pullCar(state);
      if (!res.ok) return;
      if (zs4) zs4.tapped(res, zs4Tap.x, zs4Tap.y);
      sfx(res.added ? 'buy' : 'click'); if (res.added) buzz(12);
      render();
    });
    $('train-horn').addEventListener('click', function () {
      var res = C.blowHorn(state);
      if (!res.ok) return;
      if (zs4) zs4.horn(res.broke); log(res.broke ? '경적으로 무리의 돌진을 막았다.' : '경적을 울렸다. 무리가 물러선다.', ''); sfx('signal'); buzz(35); Store.save(); render();
    });
    $('train-go').addEventListener('click', function () {
      var res = C.sendTrain(state);
      if (!res.ok) return;
      if (zs4) zs4.event(res);
      log(res.kept + '칸 열차를 보냈다. 물자 ' + fmt(res.gain) + ' 확보.' + (res.full ? ' 만차다.' : ''), res.kept >= C.LONG_CARS ? 'good' : '');
      sfx(res.kept >= C.LONG_CARS ? 'goal' : 'train'); buzz(res.kept >= C.LONG_CARS ? 40 : 20); Store.save(); render();
    });
    $('green').addEventListener('click', function () {
      var r = C.greenSignal(state);
      if (!r.ok) return;
      var gain = 0; r.arrivals.forEach(function (ev) { gain += ev.gain; });
      if (gain > 0) popNumber('+' + fmt(gain));
      handleEvents(r.arrivals);
      sfx('green'); render();
    });
    // 일행: 데려오기(등급 뽑기), 친구 이름, 주인공 이름
    ['dog', 'cat'].forEach(function (kind) {
      var b = $('adopt-' + kind), k = C.PET_KINDS[kind];
      b.appendChild(el('span', '', k.name)); b.appendChild(el('small', '', k.what));
      b.addEventListener('click', function () { adopt(kind, C.petFreeReady(state, kind, todayStr()) ? 'free' : undefined); });      // 5.0.1 오늘 무료가 남았으면 무료로
      var sb = $('adopt-' + kind + '-shard');      // 4.9.8 친구 조각으로 데려오기
      if (sb) { sb.appendChild(el('span', '', '')); sb.appendChild(el('small', '', '')); sb.addEventListener('click', function () { adopt(kind, 'shards'); }); }
      var tb = $('adopt-' + kind + '-tix');      // 5.0.1 데려오기권으로
      if (tb) { tb.appendChild(el('span', '', '')); tb.appendChild(el('small', '', '')); tb.addEventListener('click', function () { adopt(kind, 'tix'); }); }
    });
    function adopt(kind, pay) {
      var k = C.PET_KINDS[kind];
      (function () {
        var r = C.adoptPet(state, kind, undefined, pay, todayStr());
        if (!r.ok) return;
        if (!r.dup) log(r.rarity.name + ' 등급 ' + k.name + ' ' + r.breed.name + (C.hasBatchim(r.breed.name) ? '이' : '가') + ' 일행이 됐다. ' + C.breedDesc(r.breed) + '.', 'good');
        else if (r.starUp) log(r.breed.name + ' 별이 ' + r.star + '개가 됐다. 장착 효과가 더 커졌다.', 'good');      // 4.9.6
        $('pet-input').value = '';
        Store.save(); render();
        bfOpen(r);      // 4.5.3 결과는 이미 정해져 저장됐다. 연출은 보여 주기만 한다(닫거나 건너뛰어도 잃는 것이 없다)
      })();
    }
    var renamer = function (inputId, change, done) {
      var go = function () {
        var r = change($(inputId).value);
        if (!r.ok) { toast(r.reason === 'empty' ? '새 이름을 적어 주세요' : '아직 친구가 없어요'); return; }
        $(inputId).value = '';
        toast(done(r.name)); sfx('buy'); Store.save(); render();
      };
      $(inputId).addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); go(); } });
      return go;
    };
    $('pet-rename').addEventListener('click', renamer('pet-input', function (v) { return C.renamePet(state, v); }, function (n) { return '이제 ' + n + ' (이)라고 불러요'; }));
    $('hero-rename').addEventListener('click', renamer('hero-input', function (v) { return C.setHeroName(state, v); }, function (n) { return '주인공의 이름은 이제 ' + n; }));
    // 3구역: 전력 투입
    $('sell').addEventListener('click', function () {
      var r = C.sellGoods(state);
      if (!r.ok) return;
      popNumber('+' + fmt(r.gain)); if (zs2) zs2.sold((r.peak ? '고점! +' : '+') + fmt(r.gain), false, r.peak);
      if (r.streak === C.STREAK_MAX && r.bonus < C.streakMult(state)) toast('연속 호가 최대 · 판매 +' + Math.round(C.STREAK_MAX * C.STREAK_BONUS * 100) + '%');
      var sb = $('sell'); sb.classList.remove('flash'); void sb.offsetWidth; sb.classList.add('flash');
      sfx(r.peak ? 'peak' : 'sell'); render();
    });
    $('auto-sell').addEventListener('change', function () { C.setAutoSell(state, $('auto-sell').checked); Store.save(); render(); });
    $('sell-peak').addEventListener('change', function () { C.setSellPeak(state, $('sell-peak').checked); Store.save(); render(); });
    // 철수는 되돌릴 수 없으니 확인 창을 한 번 거친다(안전한 쪽 단추에 초점이 간다)
    $('retreat').addEventListener('click', function () {
      if (!C.canRetreat(state)) return;
      confirmBox('철수', '거점을 버리고 1구역에서 다시 시작해요. 항체 샘플 +' + fmt(C.antibodiesOnRetreat(state)) + '개를 받아요. 물자, 시설, 방벽, 연 구역은 사라지고 항체 샘플, 영구 특성, 일지, 업적, 도감은 남아요.', '남는다', '철수한다', doRetreat);
    });
    /*
     * 구역을 넘어가거나 철수할 때의 화면 효과(1.6.0).
     *   MOVE_FX 가운데 하나를 고른다. 바로 앞에 나온 것은 다시 고르지 않는다(pickMoveFx).
     *   dir +1 = 다음 구역, -1 = 철수(같은 효과를 반대 방향으로). 그림 속 라라도 같은 쪽으로 달려 나간다.
     *   동작 줄이기 설정이면 글자만 잠깐 보여 준다. 효과는 누르는 것을 막지 않는다(pointer-events: none).
     */
    function moveFx(big, small, dir, from, to) {
      try {
        var box = $('move-fx'); if (!box) return;
        lastFx = pickMoveFx(lastFx, Math.random);
        setText($('move-fx-big'), big); setText($('move-fx-small'), small);
        box.className = 'move-fx fx-' + lastFx + (dir < 0 ? ' back' : '');
        box.hidden = false; void box.offsetWidth; box.classList.add('go');
        clearTimeout(moveFx.timer);
        moveFx.timer = setTimeout(function () { box.hidden = true; box.classList.remove('go'); }, 2300);
        if (from >= 0 && scene && scene.travel) scene.travel(from, dir);      // from 이 음수면 글자 효과만(도전 시작·성공·실패처럼 자리를 옮기지 않는 일)
        // 위쪽 구역 번호 칸: 새로 선 구역이 노랗게 차오른다
        var li = to >= 0 ? $('route').children[to] : null;
        if (li) { li.classList.remove('arrive'); void li.offsetWidth; li.classList.add('arrive'); }
        buzz(dir < 0 ? [30, 40, 30] : 30);
      } catch (e) { console.warn('moveFx', e); }
    }
    fxShow = moveFx;      // 사건 처리(wire 밖)에서도 같은 효과를 쓸 수 있게 내어 둔다
    function doRetreat() {
      var wasZone = state.zone, r = C.retreat(state, Date.now());
      if (!r.ok) return;
      state = r.state;
      moveFx('철수', (state.retreats + 1) + '회차 · 다시 1구역', -1, wasZone, 0);
      tab = 'z0'; perkShown = '';
      log('거점을 버리고 철수했다. 항체 샘플 ' + fmt(r.gained) + '개를 챙겼다. 다시 1구역이다.', 'good');
      notice('항체 샘플 ' + fmt(r.gained) + '개를 얻었어요. 특성 화면에서 영구 특성을 찍어 보세요.');
      sfx('relocate'); Store.save(); Cloud.flush(); render();
    }
    $('trait-reset').addEventListener('click', function () {
      confirmBox('특성 되돌리기', '찍은 특성을 모두 지우고, 쓴 항체 샘플을 전부 돌려받아요. 비용 없이 바로 다시 찍을 수 있어요.', '그만둔다', '되돌린다', function () {
        var r = C.resetTraits(state);
        if (r.ok) { log('특성을 되돌렸다. 항체 샘플 ' + fmt(r.refunded) + '개를 돌려받았다.'); Store.save(); render(); }
      });
    });
    document.querySelectorAll('[data-qty]').forEach(function (b) {
      b.addEventListener('click', function () {
        qtyMode = b.dataset.qty === 'max' ? 'max' : Number(b.dataset.qty);
        document.querySelectorAll('[data-qty]').forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
        render();
      });
    });

    $('notice-close').addEventListener('click', function () { $('notice').hidden = true; });
    $('story').addEventListener('click', Story.advance);
    document.addEventListener('keydown', function (e) {
      if (!$('story').hidden && (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); Story.advance(); }
    });

    /*
     * 휴대폰의 뒤로 가기(2.7.0): 전에는 누르면 곧바로 게임에서 나가 홈 화면이 됐다. 이제 게임 안에서 한 단계씩 물러난다.
     *   열린 창이 있으면 그 창을 닫는다 → 원정 중이면 돌아갈지 묻는다 → 상황 화면이 아니면 상황 화면으로 → 상황 화면이면 "한 번 더 누르면 나가요".
     *   2초 안에 한 번 더 누르면 정말 나간다. 고르기 전에는 닫을 수 없는 창(특전 고르기)은 그대로 둔다.
     * 받는 길은 둘이다: 안드로이드 앱은 앱이 직접 묻고(window.Zone7Back), 브라우저와 웹 앱은 방문 기록으로 받는다(아래).
     */
    (function () {
      var armed = 0;
      function shown(el) { return !!el && !el.hidden && el.getClientRects().length > 0; }      // offsetParent 로 보면 안 된다: 화면에 고정된 창(position: fixed)은 보여도 offsetParent 가 없다
      function goBack() {
        var veils = Array.prototype.slice.call(document.querySelectorAll('.story-veil, [role="dialog"], [role="alertdialog"]')).filter(shown);
        if (veils.length) {
          // 뒤에 있는 창부터 본다. 닫을 수 있는 창을 만나면 그것을 닫는다(특전 고르기처럼 닫을 수 없는 창이 함께 떠 있어도 다른 창은 닫힌다)
          for (var vi = veils.length - 1; vi >= 0; vi--) {
            var top = veils[vi];
            if (top.id === 'story') { Story.advance(); return true; }
            var x = top.querySelector('.feedback-close, [id$="-close"], #confirm-no, [data-close]');
            if (x && shown(x)) { x.click(); return true; }
          }
          return true;      // 닫는 단추가 없는 창(특전 고르기)만 있으면 그대로 둔다. 그래도 게임에서 나가지는 않는다
        }
        if (home && shown($('stage-quit'))) { $('stage-quit').click(); return true; }
        var base = document.querySelector('[data-mview-set="base"]');
        if (base && shown(base) && base.getAttribute('aria-pressed') !== 'true') { base.click(); return true; }
        return false;
      }
      /** 한 걸음 물러난다. 게임 안에서 처리했으면 'stay', 정말 나가야 하면 'exit'. 상황 화면에서는 2초 안에 두 번 눌러야 나간다. */
      function step() {
        var done = false;
        try { done = goBack(); } catch (e) { done = false; }
        if (done) { armed = 0; return 'stay'; }
        if (Date.now() - armed < 2000) { armed = 0; return 'exit'; }
        armed = Date.now(); toast('한 번 더 누르면 게임을 나가요');
        return 'stay';
      }
      // 안드로이드 앱(껍데기)의 뒤로 가기는 앱이 받아서 이 함수에 묻는다(MainActivity.onBackPressed). 'exit' 일 때만 앱이 뒤로 물러난다.
      window.Zone7Back = step;
      /*
       * 브라우저와 홈 화면에 설치한 웹 앱(2.7.1): 2.7.0 은 시작할 때 방문 기록을 한 칸 쌓아 두는 방식이었는데, 실제 휴대폰에서는 그냥 나가졌다.
       * 크롬은 사람이 화면을 건드리지 않은 채 쌓인 칸을 뒤로 가기에서 건너뛴다(뒤로 가기를 막는 사이트를 거르는 장치).
       * 그래서 사람이 화면을 누를 때마다 한 칸씩, 세 칸까지 쌓아 둔다. 건드린 뒤에 쌓인 칸은 건너뛰지 않는다.
       * 뒤로 가기로 한 칸이 빠지면(popstate) 한 걸음 물러나고, 빠진 칸은 다음에 화면을 누를 때 다시 채운다.
       */
      var depth = 0, DEPTH_MAX = 3;
      function arm() { if (depth >= DEPTH_MAX) return; try { history.pushState({ zone7: depth + 1 }, ''); depth++; } catch (e) { /* 기록을 쌓지 못하는 환경: 전처럼 바로 나간다 */ } }
      ['pointerdown', 'keydown'].forEach(function (type) { document.addEventListener(type, arm, { passive: true, capture: true }); });
      window.addEventListener('popstate', function () {
        depth = Math.max(0, depth - 1);
        if (step() === 'exit') { try { history.go(-(depth + 1)); } catch (e) { /* 더 물러날 곳이 없다 */ } depth = 0; }
      });
    })();

    /*
     * 옆으로 밀어 탭 넘기기(2.8.0): 화면을 왼쪽으로 밀면 다음 탭, 오른쪽으로 밀면 앞 탭으로 간다.
     *   기록 화면: 일지 · 업적 · 도감 · 무전 · 통계 · 패치 · 도움말 · 설정
     *   구역 화면: 1구역 · 2 · 3 … · 방벽
     *   모험 창  : 도전 · 원정(4.4.8: 상점은 일행 탭)
     * 밀기로 치는 것: 가로로 60px 넘게, 세로보다 두 배 넘게, 0.6초 안에. 위아래로 읽는 중에 잘못 넘어가지 않게 한다.
     * 넘기지 않는 곳: 옆으로 미는 줄(탭 줄, 도감의 묶음 줄), 음량 막대, 글을 적는 칸, 그리고 다른 창(일지 알림, 확인창)이 떠 있을 때.
     * 끝에서는 더 넘어가지 않는다(처음으로 돌아가지 않는다).
     */
    (function () {
      var sx = 0, sy = 0, st = 0, ok = false, strip = null, stripAt = 0, onZoneTabs = false;
      function vis(el) { return !!el && !el.hidden && el.getClientRects().length > 0; }
      function group() {
        if (vis($('hub'))) return Array.prototype.slice.call(document.querySelectorAll('#hub [data-hub]'));
        if (Array.prototype.slice.call(document.querySelectorAll('.story-veil, [role="dialog"], [role="alertdialog"]')).some(vis)) return null;      // 다른 창이 떠 있다
        var now = document.querySelector('[data-mview-set][aria-pressed="true"]'), view = now ? now.getAttribute('data-mview-set') : '';
        if (view === 'record') return Array.prototype.slice.call(document.querySelectorAll('[data-rtab-set]'));
        if (view === 'manage') return Array.prototype.slice.call(document.querySelectorAll('#zone-tabs button'));
        return null;
      }
      /** 누른 곳이 옆으로 미는 줄이나 막대 안인가. */
      function blocked(el) {
        strip = null;
        for (var p = el; p && p !== document.body; p = p.parentElement) {
          var tag = p.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
          // 2.8.6: 옆으로 미는 줄(일지의 장 목록 같은 것) 위에서는 그 줄이 먼저 움직인다. 전에는 여기서 아예 막아서,
          // 줄이 끝까지 가 있어 더 움직이지 않을 때도 탭이 넘어가지 않았다. 이제 줄을 기억해 두었다가, 손을 뗐을 때 줄이 그대로면 탭을 넘긴다.
          if (!strip && p.scrollWidth > p.clientWidth + 4) { var ox = getComputedStyle(p).overflowX; if (ox === 'auto' || ox === 'scroll') { strip = p; stripAt = p.scrollLeft; } }
        }
        return false;
      }
      /** dir: 1 다음, -1 앞. 넘겼으면 true. 테스트와 다른 입력(키보드)도 쓸 수 있게 밖에 둔다. */
      function turn(dir, zonesOnly) {
        var g = group(); if (!g) return false;
        // 2.9.1: 구역 화면에서는 먼저 운영 · 개조 · 목표를 넘긴다. 끝(목표에서 다음, 운영에서 앞)에서는 옆 구역으로 간다.
        //        구역 탭 줄 위에서 밀면(zonesOnly) 바로 구역을 넘긴다.
        if (!zonesOnly && g.length && g[0].parentElement === $('zone-tabs') && vis($('zone-panes'))) {
          var ps = Array.prototype.slice.call($('zone-panes').children).filter(vis), pa = -1;
          ps.forEach(function (b, i) { if (b.getAttribute('aria-pressed') === 'true') pa = i; });
          if (pa >= 0 && pa + dir >= 0 && pa + dir < ps.length) { ps[pa + dir].click(); try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* 넘어가기만 하면 된다 */ } return true; }
        }
        g = g.filter(function (b) { return vis(b) && !b.disabled && !b.hasAttribute('data-locked'); });
        var at = -1; g.forEach(function (b, i) { if (b.getAttribute('aria-pressed') === 'true') at = i; });
        var to = at + dir;
        if (at < 0 || to < 0 || to >= g.length) return false;
        g[to].click();
        // 2.9.1: 밀어서 넘긴 뒤에는 초점을 어디에도 두지 않는다. 2.8.7 에서 넘어간 탭으로 초점을 옮겼더니 그 탭에 초점 테두리가 새로 생겼다
        //        (남아 있던 테두리의 진짜 까닭은 :hover 였고 2.8.9 에서 고쳤다).
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* 초점은 그대로 둬도 된다 */ }
        try { g[to].scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) { /* 줄이 길 때 고른 탭이 보이게만 한다 */ }
        return true;
      }
      window.Zone7Swipe = turn;
      document.addEventListener('touchstart', function (e) {
        var t = e.touches && e.touches.length === 1 ? e.touches[0] : null;
        ok = !!t && !blocked(e.target);
        onZoneTabs = !!(e.target && e.target.closest && e.target.closest('#zone-tabs'));
        if (t) { sx = t.clientX; sy = t.clientY; st = Date.now(); }
      }, { passive: true });
      // 옆으로 미는 중이라는 것이 분명해지면 브라우저의 기본 동작을 막는다. 일부 브라우저는 옆으로 미는 것을 '앞 페이지로 가기'로 받아서,
      // 탭을 넘기려다 게임 안의 뒤로 가기가 눌리거나 게임에서 나가졌다(시험 중에 실제로 그랬다). 위아래로 미는 것은 건드리지 않는다.
      document.addEventListener('touchmove', function (e) {
        var t = e.touches && e.touches.length === 1 ? e.touches[0] : null;
        if (!ok || !t) return;
        var dx = Math.abs(t.clientX - sx), dy = Math.abs(t.clientY - sy);
        if (!strip && dx > 12 && dx > dy * 1.5 && e.cancelable) e.preventDefault();      // 옆으로 미는 줄 위에서는 줄이 움직이게 둔다
      }, { passive: false });
      document.addEventListener('touchend', function (e) {
        var t = e.changedTouches && e.changedTouches[0];
        if (!ok || !t) return;
        ok = false;
        var dx = t.clientX - sx, dy = t.clientY - sy;
        if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2 || Date.now() - st > 600) return;
        if (strip && Math.abs(strip.scrollLeft - stripAt) > 2) return;      // 줄이 움직였다: 줄을 민 것이지 탭을 넘긴 것이 아니다
        turn(dx < 0 ? 1 : -1, onZoneTabs);
      }, { passive: true });
    })();

    // 효과음: 브라우저 규칙상 첫 입력 뒤에야 소리를 낼 수 있다. 켬/끔은 이 브라우저에 기억한다.
    var SOUND_KEY = 'zone7-sound';
    function applySound(on, remember) {
      if (window.Sound) window.Sound.setEnabled(on);
      document.querySelectorAll('[data-sound-toggle]').forEach(function (b) {
        b.setAttribute('aria-pressed', String(on));
        b.textContent = on ? '소리 켬' : '소리 끔';
      });
      if (remember) { try { localStorage.setItem(SOUND_KEY, on ? 'on' : 'off'); } catch (e) { /* 기억만 못 한다 */ } }
    }
    var soundOn = true;
    try { soundOn = localStorage.getItem(SOUND_KEY) !== 'off'; } catch (e) { soundOn = true; }
    applySound(soundOn, false);
    document.querySelectorAll('[data-sound-toggle]').forEach(function (b) {
      b.addEventListener('click', function () { soundOn = !soundOn; applySound(soundOn, true); if (soundOn) sfx('buy'); });
    });
    ['pointerdown', 'keydown'].forEach(function (type) {
      document.addEventListener(type, function () { if (window.Sound) window.Sound.unlock(); }, { passive: true });
    });

    // 기록 탭: 일지·유물·특전·업적·패치노트·저장 중 하나를 고른다
    document.querySelectorAll('[data-rtab-set]').forEach(function (b) {
      b.addEventListener('click', function () {
        $('record').setAttribute('data-rtab', b.dataset.rtabSet);
        if (b.dataset.rtabSet === 'stats') renderStats(); // 다음 갱신을 기다리지 않고 바로 채운다
        if (b.dataset.rtabSet === 'dex') renderDex();
        if (b.dataset.rtabSet === 'ach') { achShown = ''; renderAch(); }
        document.querySelectorAll('[data-rtab-set]').forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
        sfx('tab');
      });
    });

    // 폰 하단 메뉴: 네 가지 보기 중 하나를 고른다(데스크톱에서는 메뉴가 숨겨져 있고 전부 보인다).
    // 4.4.8 일행 탭을 열면 상점(옷장 · 뽑기)을 새로 그린다
    // 4.5.4 성장 탭의 두 칸(특성 · 일행). 아래 탭 '성장'은 마지막으로 본 칸을 연다
    document.querySelectorAll('[data-grow-set]').forEach(function (b) {
      b.addEventListener('click', function () {
        var v = b.getAttribute('data-grow-set'), nav = $('mnav-exped');
        nav.setAttribute('data-mview-set', v); document.body.setAttribute('data-mview', v); sfx('tab');
        document.querySelectorAll('[data-grow-set]').forEach(function (o) { o.setAttribute('aria-pressed', String(o.getAttribute('data-grow-set') === v)); });
        render();
      });
    });
    $('mnav-hub').addEventListener('click', function () { sfx('click'); openHub(); });      // 4.5.5 모험 단추는 창을 연다
    // 4.7.0 출석 받기
    $('attend-claim').addEventListener('click', function () {
      var r = C.claimAttend(state, todayStr());
      if (!r.ok) { renderAttend(); return; }
      log('출석 ' + (r.day + 1) + '일째 보상을 받았다: ' + attendText(r.reward) + '.', 'good');
      toast('출석 ' + (r.day + 1) + '일째 · ' + attendText(r.reward) + (r.doubled ? ' · 프리미엄 두 배' : '')); sfx('buy');
      Store.save(); renderAttend(); render();
      setTimeout(function () { $('attend-veil').hidden = true; }, 700);      // 받은 것을 잠깐 보여 주고 닫는다(5.0.3 임무는 따로 창)
    });
    $('attend-open').addEventListener('click', function () { sfx('click'); $('attend-veil').hidden = false; renderAttend(); });
    $('daily-claim').addEventListener('click', function () {      // 4.9.6 오늘의 임무 보상
      var r = C.missionClaimAll(mainState(), todayStr());      // 5.0.6 세 기간을 한꺼번에
      if (!r.ok) { renderAttend(); return; }
      var got = IC.treat + r.treats + (r.tickets ? ' · ' + IC.ticket + r.tickets : '') + (r.petTix ? ' · ' + IC.ptix + r.petTix : '');
      log('임무 보상을 받았다.', 'good'); toast('임무 보상 · ' + got); sfx('buy');
      Store.save(); renderAttend(); render();
    });
    $('store-open').addEventListener('click', function () { sfx('click'); $('store-veil').hidden = false; renderStore(); });
    $('store-close').addEventListener('click', function () { $('store-veil').hidden = true; });
    $('pass-open').addEventListener('click', function () { sfx('click'); $('pass-veil').hidden = false; renderPass(); });
    $('pass-close').addEventListener('click', function () { $('pass-veil').hidden = true; });
    $('pass-claim').addEventListener('click', function () { var r = C.passClaim(state, todayStr()); if (!r.ok) return; sfx('goal'); toast('수첩 보상 ' + r.got.length + '칸을 받았어요'); Store.save(); renderShop(); });
    $('pass-buy').addEventListener('click', function () { sfx('click'); openPassBuy(); });      // 5.2.5 수첩 창 → 결제 팝업
    $('pbuy-close').addEventListener('click', function () { $('pbuy-veil').hidden = true; });
    $('pbuy-a-btn').addEventListener('click', function () { toast('결제는 준비 중이에요'); });      // 결제를 붙이면 C.grantPaid(state, 'pass', 날짜)
    $('pbuy-b-btn').addEventListener('click', function () { toast('결제는 준비 중이에요'); });      // 결제를 붙이면 C.grantPaid(state, 'passplus', 날짜)
    $('pass-buy-treat').addEventListener('click', function () {
      var r = C.buyPassPremium(state, todayStr());
      if (r.ok) { sfx('buy'); toast('프리미엄 수첩을 열었어요'); $('pbuy-veil').hidden = true; Store.save(); renderShop(); renderStore(); renderPass(); return; }
      if (r.reason === 'treats') toast('간식이 부족해요 · ' + IC.treat + fmt(Math.max(1, C.PASS_PRICE - Math.floor(state.treats || 0))) + ' 더 필요해요');
    });
    $('attend-close').addEventListener('click', function () { $('attend-veil').hidden = true; });
    $('daily-close').addEventListener('click', function () { $('daily-veil').hidden = true; });
    Array.prototype.forEach.call(document.querySelectorAll('.mission-go'), function (b) { b.addEventListener('click', function () { sfx('click'); $('daily-veil').hidden = false; renderAttend(); }); });      // 5.0.6 상황 칸에서 바로
    // 4.7.1 받을 수 있는 날에는 하루에 한 번 저절로 뜬다(다른 창이 떠 있으면 닫힌 뒤에)
    var attendShown = '';
    setInterval(function () {
      try { if (!$('attend-veil').hidden || document.body.getAttribute('data-mview') === 'shop') renderAttend(); } catch (e) { /* 다음에 */ }      // 남은 시간을 새로 쓴다
      try {
        var d = todayStr(); if (attendShown === d || home || window.ZONE7_NO_ATTEND_POPUP) return;
        if (!C.attendInfo(state, d).can) return;
        if (Array.prototype.some.call(document.querySelectorAll('.story-veil, #story'), function (v) { return !v.hidden; })) return;
        attendShown = d; renderAttend(); $('attend-veil').hidden = false;
      } catch (e) { /* 다음에 다시 본다 */ }
    }, 2500);
    var shopNav = document.querySelector('[data-mview-set="shop"]'); if (shopNav) shopNav.addEventListener('click', function () { renderShop(); });      // 4.5.1 상점 탭
    var lastNav = null;      // 4.6.0 기록 단추를 한 번 더 누르면 보던 탭으로 돌아간다
    document.querySelectorAll('[data-mview-set]').forEach(function (b) {
      b.addEventListener('click', function () {
        var target = b;
        if (b.id === 'mnav-record' && b.getAttribute('aria-pressed') === 'true') target = lastNav || $('mnav-base');
        else if (b.id !== 'mnav-record') lastNav = b;
        else { var cur = document.querySelector('.mnav [data-mview-set][aria-pressed="true"]'); if (cur) lastNav = cur; }
        if (target.id) dotSeen[target.id] = true;
        if (document.body.getAttribute('data-mview') === 'shop' && target.dataset.mviewSet !== 'shop') { seeCosTab(cosTab); lookPick = ''; }      // 4.7.6 상점을 나가면 보던 칸의 NEW 를 지운다
        document.body.setAttribute('data-mview', target.dataset.mviewSet);
        document.querySelectorAll('[data-mview-set]').forEach(function (o) { o.setAttribute('aria-pressed', String(o === target)); });
        if (target.classList.contains('dot')) target.classList.remove('dot');
      });
    });

    // 화면 테마: 기본 라이트. 고른 값은 이 브라우저에 기억한다(게임 진행과 별개인 화면 설정).
    var SKIN_KEY = 'zone7-skin';
    function applySkin(skin, remember) {
      var dark = skin === 'dark';
      if (dark) document.documentElement.setAttribute('data-skin', 'dark');
      else document.documentElement.removeAttribute('data-skin');
      document.querySelectorAll('[data-skin-set]').forEach(function (b) {
        b.setAttribute('aria-pressed', String((b.dataset.skinSet === 'dark') === dark));
      });
      if (remember) { try { localStorage.setItem(SKIN_KEY, dark ? 'dark' : 'light'); } catch (e) { /* 기억만 못 할 뿐 적용은 된다 */ } }
    }
    document.querySelectorAll('[data-skin-set]').forEach(function (b) {
      b.addEventListener('click', function () { applySkin(b.dataset.skinSet, true); });
    });
    applySkin(document.documentElement.getAttribute('data-skin') === 'dark' ? 'dark' : 'light', false);
    $('save-now').addEventListener('click', function () {
      saveMsg(Store.save() ? '이 브라우저에 저장했습니다.' : '저장하지 못했습니다. 저장 코드를 복사해 두세요.', false);
    });

    // 저장 코드: 브라우저 저장이 사라져도 옮겨 갈 수 있는 백업 수단.
    // 업데이트 알림 띠의 두 단추. 알파 0.6 에서 화면을 새로 짜면서 이 연결이 빠져 있었다(눌러도 반응이 없던 원인, 0.9.0 에서 고침).
    $('update-now').addEventListener('click', function () { Update.apply(); });
    wirePrefs();
    wireNotify();
    wireMultiTouch();
    wirePerkReroll(); wireTower();
    wireOrder();
    wireContract(); wireLineExtras(); wireZoneEvents();
    wireSalvage();
    // 배경 음악(2.5.0): 켬/끔과 음량을 효과음과 따로 기억한다. 곡은 render 가 상황에 맞춰 고른다(pickMood)
    (function () {
      // 기본값(2.6.0): 음원 파일이 실려 있으면 켬, 없으면(합성 음악뿐이면) 끔. 직접 고른 적이 있으면 그것을 따른다.
      var files = 0;
      try { if (window.Sound && window.ZONE7_BGM) files = window.Sound.setTracks(window.ZONE7_BGM); } catch (e) { files = 0; }
      var saved = recall('zone7-bgm');
      if (files > 0 && window.ZONE7_BGM_CREDIT) { $('bgm-credit-row').hidden = false; setText($('bgm-credit'), String(window.ZONE7_BGM_CREDIT)); }      // 음원을 만든 사람
      var btn = $('bgm-toggle'), bar = $('bgm-volume'), label = $('bgm-volume-num'), on = saved === 'on' || (saved !== 'off' && files > 0);
      function show() { btn.setAttribute('aria-pressed', String(on)); setText(btn, on ? '음악 켬' : '음악 끔'); }
      function vol(v, keep) {
        var n = 50;
        try { if (window.Sound) n = window.Sound.setMusicVolume(v); } catch (e) { /* 소리는 없어도 된다 */ }
        bar.value = n; setText(label, String(n));
        if (keep) remember('zone7-bgm-volume', n);
      }
      try { if (window.Sound) { window.Sound.setMusicEnabled(on); window.Sound.startMusic(); } } catch (e) { /* 소리는 없어도 된다 */ }
      show(); vol(recall('zone7-bgm-volume'), false);
      btn.addEventListener('click', function () { on = !on; try { if (window.Sound) window.Sound.setMusicEnabled(on); } catch (e) { /* 없어도 된다 */ } remember('zone7-bgm', on ? 'on' : 'off'); show(); });
      bar.addEventListener('input', function () { vol(bar.value, true); });
    })();
    // 음량: 0 ~ 100(기본 50). 기기에 기억한다. 손을 떼면 그 크기로 소리를 한 번 들려준다
    (function () {
      var bar = $('volume'), label = $('volume-num');
      function apply(v, keep) {
        var n = 50;
        try { if (window.Sound) n = window.Sound.setVolume(v); } catch (e) { /* 소리는 없어도 된다 */ }
        bar.value = n; setText(label, String(n));
        if (keep) remember('zone7-volume', n);
      }
      apply(recall('zone7-volume'), false);
      bar.addEventListener('input', function () { apply(bar.value, true); });
      bar.addEventListener('change', function () { sfx('buy'); });
    })();
    $('pet-feed').addEventListener('click', function () { var r = C.feedPet(state); if (r.ok) { sfx('feed'); try { if (window.Scene && window.Scene.tossTreat) window.Scene.tossTreat(); } catch (e) { /* 장면은 없어도 된다 */ }      // 5.0.5 간식 던지는 장면
      toast('Lv ' + r.level + ' · ' + C.petEffectText(state)); Store.save(); render(); } });
    // 주인공의 성별: 고르면 일지의 호칭이 바뀐다(설정 안 함이면 중립)
    document.querySelectorAll('[data-ex-set]').forEach(function (b) { b.addEventListener('click', function () { exTab = b.getAttribute('data-ex-set'); sfx('click'); renderExTab(); }); });
    document.querySelectorAll('[data-gender]').forEach(function (b) {
      b.addEventListener('click', function () { if (C.setHeroGender(state, b.getAttribute('data-gender')).ok) { Store.save(); render(); renderJournal(); } });
    });
    wireFeedback();
    $('export').addEventListener('click', function () {
      var code;
      try { code = encodeSave(C.serialize(mainState())); }
      catch (e) { saveMsg('저장 코드를 만들지 못했습니다.', true); return; }
      $('save-code').value = code;
      var done = function () { saveMsg('저장 코드를 복사했습니다. 메모장에 붙여 두세요.', false); };
      var manual = function () { $('save-code').select(); saveMsg('아래 칸의 코드를 직접 복사해 주세요.', false); };
      try { navigator.clipboard.writeText(code).then(done, manual); }
      catch (e) { manual(); }
    });

    $('import').addEventListener('click', function () {
      var text = $('save-code').value.trim();
      if (!text) { saveMsg('불러올 저장 코드를 아래 칸에 붙여 넣으세요.', true); return; }
      try {
        var json;
        try { json = decodeSave(text.replace(/\s+/g, '')); } catch (e) { throw new Error('저장 코드 형식이 아닙니다. 처음부터 끝까지 복사했는지 확인하세요.'); }      // 5.1.1 메신저가 넣은 줄바꿈 · 띄어쓰기는 지운다
        var next = C.deserialize(json, Date.now());      // 먼저 읽어 본다(못 읽으면 지금 기록은 그대로)
        if (home) throw new Error('원정 중에는 불러올 수 없어요. 거점으로 돌아온 뒤에 불러오세요.');
        writeUndo(C.serialize(mainState()));      // 5.1.1 지금 하던 기록을 따로 둔다(잘못 불러왔으면 '되돌리기')
        state = next;
        Store.save();
        saveMsg('불러왔습니다. 전에 하던 기록은 따로 두었어요(아래 되돌리기).', false); renderBak();
        log('기록을 복원했다.', 'good');
        Cloud.flush();
        render();
      } catch (e) { saveMsg(e.message, true); }
    });

    twoStep($('reset'), '한 번 더 누르면 모든 기록이 사라진다', function () {
      writeUndo(C.serialize(mainState()));      // 5.1.1 잘못 눌렀을 때 되돌릴 수 있게 지우기 직전 기록을 따로 둔다
      Store.clear(); try { localStorage.removeItem(BAK_KEY); } catch (e) { /* 없어도 된다 */ }
      renderBak();
      state = C.createState(Date.now());
      $('log').textContent = '';
      log('모든 기록을 지우고 처음부터 다시 시작한다.');
      Cloud.flush(); // 계정 저장도 새 게임으로 덮어쓴다
      render();
    });
    twoStep($('restore-bak'), '한 번 더 누르면 백업으로 돌아간다', function () { restoreFrom(readBak(), '백업으로 되살렸어요. 방금 전 기록은 되돌리기에 두었어요.'); });      // 5.1.1
    twoStep($('restore-undo'), '한 번 더 누르면 되돌린다', function () { restoreFrom(readUndo(), '되돌렸어요.'); });
    renderBak(); setInterval(renderBak, 30000);

    // 탭을 닫거나 숨길 때 마지막 순간을 저장한다.
    document.addEventListener('visibilitychange', function () {
      webPushSync(document.hidden);      // 웹 앱 알림: 가려질 때 맡기고, 돌아오면 취소한다
      if (document.hidden) { if (!paused) Store.save(); Cloud.flush(); } // 진행 중인 기기면 최신 진행을 바로 올려 둔다
      else { Cloud.check(); Update.check(); } // 돌아왔을 때 다른 기기가 가져갔는지, 새 버전이 나왔는지 확인한다
    });
    // 강제 귀환: 보상을 못 받는다는 것을 먼저 알리고, 확인했을 때만 불러들인다
  }

  /* ---------- 시작 ---------- */
  /**
   * snapshot: 페이지가 새 버전으로 교체될 때 뷰어가 넘겨주는 직전 상태(없으면 {}).
   * 스냅샷 → 브라우저 저장 → 새 게임 순으로 시도한다.
   */
  function start(snapshot) {
    var now = Date.now();
    // 시작 화면에 진행을 알린다. 시작 화면이 없으면(테스트 등) 아무 일도 하지 않는 대역을 쓴다.
    var boot = window.BOOT || { mark: function () {}, skip: function () {} };
    boot.mark('code');
    // 뷰어가 진행 중이던 게임을 넘겨받아 페이지만 바꾼 경우에는 시작 화면을 건너뛴다(하던 플레이가 끊기지 않게).
    if (snapshot && snapshot.version === C.SAVE_VERSION) boot.skip();
    var loaded = { state: null, error: null };
    if (snapshot && snapshot.version === C.SAVE_VERSION) state = C.sanitizeState(snapshot, now);
    else {
      loaded = Store.load();
      state = loaded.state || C.createState(now);
    }

    boot.mark('save');
    build();
    wire();

    if (loaded.error) notice(loaded.error);
    if (loaded.state) {
      log('무전기를 다시 켰다. 거점은 무사하다.');
      reportAway(C.applyOffline(state, (now - state.lastSeen) / 1000));
      noteMineRefund();
    } else if (!snapshot || !snapshot.version) {
      log('방벽을 손봐야 한다. 철조망 하나면 첫 밤은 넘길 수 있다.');
      log('잔해를 수색해 물자를 모으고, 수색조를 꾸려라.');
      if (!loaded.error) notice('알파 0.6 부터 구조가 새로 바뀌었어요. "다음 할 일"을 따라가면 돼요. 자세한 설명은 기록 > 도움말에 있어요.');
    }

    if (resumeStage(now)) log('하던 원정으로 돌아왔다.', 'good');
    lastFrame = now; lastSave = now;
    render();
    // 도트 화면은 부가 요소다. 모듈이 없거나 캔버스를 못 써도 게임은 그대로 진행한다.
    try { if (window.Scene) scene = window.Scene.mount($('scene'), sceneView); }
    catch (e) { console.warn('scene', e); scene = null; }
    boot.mark('ready');
    setInterval(safeFrame, 100);
    try { renderShop(); } catch (e) { /* 상점은 일행 탭을 열 때 다시 그린다 */ }      // 4.4.8 상점이 일행 탭에 늘 있으니(넓은 화면) 처음에 한 번 그린다
    icInit();
    window.ZONE7_STARTED = true;      // 안전장치(template.html)에게 무사히 시작했다고 알린다. 게임은 여기서 이미 돌고 있다
    // 아래 셋은 부가 기능이다(1.2.2): 여기서 오류가 나도 게임 시작을 막지 않게 하나씩 감싼다
    try { Cloud.init(); } catch (e) { console.warn('cloud', e); }
    try { Update.afterUpdate(); } catch (e) { console.warn('update', e); }
    try { Update.check(); } catch (e) { console.warn('update', e); }
  }

  // 뷰어가 페이지를 교체할 때 진행 상황을 넘겨받을 수 있도록 현재 상태를 제공한다.
  var hot = window.claude && window.claude.hot;
  // 3.0.1: 넘겨주는 것은 언제나 본 게임이다. 전에는 원정 중이면 원정 판(0에서 시작한 판)을 넘겨서, 새 페이지가 그것을 본 게임으로 알고 이어 갔다.
  //        원정 판은 Store.save 가 따로 적어 두고, 새 페이지가 resumeStage 로 되찾는다.
  try { if (hot && hot.snapshot) hot.snapshot(function () { if (home) { try { Store.save(); } catch (e) { /* 넘기기만 하면 된다 */ } } return mainState(); }); } catch (e) { /* 뷰어 밖에서는 없다 */ }
  if (hot && hot.ready) hot.ready(start);
  else start((hot && hot.data) || {});
})();
