'use strict';
/**
 * server.js — 「等我说停」 replica backend. Node.js built-ins only (http/fs/path).
 *
 * Run:  node server.js        (listens on port 8787, serves ./public + JSON API)
 *
 * Implements the contract in 《API文档》:
 *  - POST /api/room action multiplex + seq increment polling (sync.poll / sync.snapshot)
 *  - server-authoritative game engine on a 100ms tick
 *  - guest identity, rooms, matching, content (decks/lines), friends/DM, voice signaling
 *
 * Interpretation choices (where the spec leaves a parameter open) are marked
 * with [interpretation] comments and summarized in the delivery report.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.join(__dirname, 'public');
const db = store.db;
const { uid, randomCode, pairKeyOf } = store;

/* ==================================================================== config */

const CFG = {
  tickMs: 100,
  sampleMs: 1000,
  countdownMs: 3000,
  reconnectGraceMs: 300000,    // disconnect -> dissolve after 5min without any poll/action
  waitingTtlMs: 30 * 60000,    // waiting room expiry
  settledRetentionMs: 10 * 60000,
  matchTimeoutMs: 60000,
  waitlistConfirmMs: 30000,
  // Progress model (游戏规则 §4.2): dp/dt = k(bpm) * durationScale * sqrt(80 - p)  [%/s]
  // k anchors at 120-minute games: k(55)=0.13, k(100)=0.20.
  // [interpretation] k interpolation: single power law through both anchors,
  //   exponent = ln(0.20/0.13)/ln(100/55) ≈ 0.72, so k(bpm) = 0.13 * (bpm/55)^0.72.
  kAnchorBpm: 55,
  kAnchor: 0.13,
  kExponent: 0.72,
  // [interpretation] duration scale: sqrt(clamp(120/plannedMinutes, 1, 3)) — short games faster.
  durationScaleCap: 3,
  drainRate: 3.3,              // %/s stop-phase drain above 20% (游戏规则 §4.3)
  ebbRate: 8,                  // %/s holder hold-to-ebb (80% -> 0 in ~10s)
  ebbDecay: 0.5,               // %/s slow self-decrease when untouched; no self-rise, sprint does not accelerate
  sprintRateBase: 3.0,         // %/s at sprint start, growing to sprintRateMax
  sprintRateMax: 4.2,
  expBase: 8, expPerSecondDivisor: 9, expPerHold: 4, expPerSprint: 3, expAllowedBonus: 5, expCap: 80,
};

function kFor(bpm, plannedSeconds) {
  const k = CFG.kAnchor * Math.pow(Math.max(30, Math.min(320, bpm)) / CFG.kAnchorBpm, CFG.kExponent);
  const plannedMinutes = Math.max(1, plannedSeconds / 60);
  const scale = Math.sqrt(Math.min(CFG.durationScaleCap, Math.max(1, 120 / plannedMinutes)));
  return k * scale;
}
function drainRate(p) {
  if (p >= 20) return CFG.drainRate;
  if (p <= 0) return 0;
  return CFG.drainRate * Math.sqrt(p / 20); // easing tail: 80 -> 0 in ~29s total
}
function sprintRate(p) {
  return Math.min(CFG.sprintRateMax, CFG.sprintRateBase + 0.03 * p);
}

/** Speed label tiers (游戏规则 §3.2). */
function speedLabel(bpm, sprinting) {
  if (sprinting) return '最快';
  if (bpm < 53) return '很慢';
  if (bpm < 70) return '慢速';
  if (bpm < 100) return '均速';
  if (bpm < 140) return '快速';
  if (bpm < 165) return '高速';
  if (bpm < 190) return '更快';
  if (bpm < 220) return '极速';
  if (bpm < 245) return '飞快';
  if (bpm < 300) return '狂飙';
  if (bpm < 310) return '失控';
  return '极限';
}

/* ==================================================================== content filter */

let CONTACT_RE = /(1[3-9]\d{9})|((wx|vx|v信|微\s*信|扣扣|qq)\s*[:：]?\s*\d{4,})|(https?:\/\/|www\.)/i;
let BANNED_WORDS = ['约炮', '嫖娼', '卖淫', '毒品', '赌博网站', '代开发票'];
function filtered(text) {
  if (text == null) return false;
  const t = String(text);
  if (CONTACT_RE.test(t)) return true;
  return BANNED_WORDS.some((w) => t.includes(w));
}
function validNickname(name) {
  if (typeof name !== 'string') return false;
  const t = name.trim();
  return t.length >= 1 && t.length <= 16 && !filtered(t);
}

/* ==================================================================== runtime config */

/** Whitelist of CFG keys an admin may override, with [min,max] range validation. */
const CFG_RULE_RANGES = {
  tickMs: [50, 1000], sampleMs: [100, 5000], countdownMs: [500, 10000],
  reconnectGraceMs: [10000, 600000], waitingTtlMs: [60000, 7200000],
  settledRetentionMs: [0, 3600000], matchTimeoutMs: [10000, 600000],
  waitlistConfirmMs: [5000, 120000],
  kAnchorBpm: [30, 100], kAnchor: [0.01, 1], kExponent: [0.1, 3], durationScaleCap: [1, 10],
  drainRate: [0.1, 50], ebbRate: [0.1, 100], ebbDecay: [0, 10],
  sprintRateBase: [0.1, 20], sprintRateMax: [0.1, 30],
  expBase: [0, 200], expPerSecondDivisor: [1, 120], expPerHold: [0, 50],
  expPerSprint: [0, 50], expAllowedBonus: [0, 50], expCap: [1, 1000],
};
/** Apply published config to runtime (CFG / titles / content filter). Safe to re-run. */
function applyRuntimeConfig() {
  const cfg = db.config || {};
  const rules = cfg.rules || {};
  for (const [key, range] of Object.entries(CFG_RULE_RANGES)) {
    if (rules[key] == null) continue;
    const n = Number(rules[key]);
    if (Number.isFinite(n)) CFG[key] = Math.min(range[1], Math.max(range[0], n));
  }
  if (Array.isArray(cfg.titles) && cfg.titles.length) store.setTitles(cfg.titles);
  const sensitive = cfg.sensitive || {};
  if (typeof sensitive.contactRe === 'string' && sensitive.contactRe) {
    try { CONTACT_RE = new RegExp(sensitive.contactRe, 'i'); } catch (e) { /* keep previous regex */ }
  }
  if (Array.isArray(sensitive.bannedWords)) {
    const words = sensitive.bannedWords.map(String).filter(Boolean);
    if (words.length) BANNED_WORDS = words;
  }
}
applyRuntimeConfig();

/* ==================================================================== http plumbing */

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (e) { resolve(null); } // sendBeacon posts JSON as text/plain — same parse path
    });
    req.on('error', () => resolve(null));
  });
}
function sendJson(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function ok(res, data, extra) {
  sendJson(res, Object.assign({ ok: true, data: data === undefined ? {} : data }, extra || {}));
}
function fail(res, code, message, extra) {
  sendJson(res, { ok: false, error: Object.assign({ code, message }, extra || {}) });
}
const ERRMSG = {
  ROOM_NOT_FOUND: '找不到这个房间，请核对房间码。',
  ROOM_CODE_INVALID: '请输入好友提供的 6 位房间码。',
  ROOM_FULL: '房间已满。',
  DURATION_NO_OVERLAP: '你们的时长范围没有重叠，调整范围后再试试。',
  PHASE_MISMATCH: '现在这个阶段不能这样操作。',
  ROLE_FORBIDDEN: '你的角色不能做这个操作。',
  PARAM_OUT_OF_RANGE: '参数超出允许范围。',
  CONTENT_FILTERED: '内容包含不合适的词或联系方式，换个说法试试。',
  ADULT_REQUIRED: '请先确认你已满 18 岁。',
  NOT_FRIENDS: '你们还不是好友，先加好友再私信吧。',
  BLOCKED: '对方暂时不可达。',
  RATE_LIMITED: '操作太频繁了，稍等一下再试。',
  USER_BANNED: '账号已被封禁，如有疑问请联系管理员。',
  USER_MUTED: '你已被禁言，暂时不能发言或发布内容。',
  MAINTENANCE: '系统正在维护中，请稍后再来。',
  REGISTRATION_PAUSED: '当前暂停新用户进入，请稍后再试。',
  MATCHING_PAUSED: '当前暂停匹配，请稍后再试。',
  UNAUTHORIZED: '管理身份凭证无效或已过期，请重新登录。',
  FORBIDDEN: '当前账号没有执行该操作的权限。',
  ADMIN_LOGIN_FAILED: '管理员账号或密码不正确。',
  TARGET_NOT_FOUND: '找不到目标对象。',
};
function failCode(res, code, extra) { return fail(res, code, ERRMSG[code] || '操作失败，请重试。', extra); }

/* Simple in-memory rate limiter: key -> [timestamps] */
const rlBuckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const arr = (rlBuckets.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  rlBuckets.set(key, arr);
  return arr.length > limit;
}

/* ==================================================================== auth */

function authGuest(req) {
  const key = req.headers['x-guest-key'];
  const g = store.guestByKey(key);
  if (g) { g.lastSeenAt = Date.now(); }
  return g;
}
function requireGuest(req, res) {
  const g = authGuest(req);
  if (!g) { fail(res, 'ADULT_REQUIRED', '身份凭证无效或已失效，请重新进入。'); return null; }
  if (!g.adultConfirmedAt) { failCode(res, 'ADULT_REQUIRED'); return null; }
  if (store.isGuestBanned(g)) { failCode(res, 'USER_BANNED'); return null; }
  return g;
}
/** Helper for REST handlers: muted users may read but may not publish/speak. */
function guestMuted(req, res, guest) {
  if (store.isGuestMuted(guest)) { failCode(res, 'USER_MUTED'); return true; }
  return false;
}

/* ==================================================================== static files */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};
function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const st = fs.statSync(file);
  const etag = '"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
  /* html/js/css 必须协商缓存：否则手机浏览器拿旧版 index.html，新功能/音效永远不生效 */
  const cache = ext === '.html' ? 'no-store, must-revalidate'
    : ['.js', '.css', '.json'].includes(ext)
    ? 'no-cache, must-revalidate' : 'public, max-age=86400';
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': cache, ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

/* ==================================================================== rooms & games */

let roomCounter = 0;
function newRoomCode() {
  let code;
  do { code = randomCode(6); } while (store.rooms.has(code));
  store.issuedCodes.add(code);
  return code;
}

function createRoom(opts) {
  const now = Date.now();
  const room = {
    code: newRoomCode(),
    name: '',
    hostUserId: opts.hostUserId,
    mode: opts.mode || 'duo', // 'duo' | 'solo' | 'match'
    isPublic: false,
    publicConsent: {},
    durationRange: { min: opts.durationMin, max: opts.durationMax }, // minutes (intersection snapshot)
    plannedSeconds: opts.plannedSeconds,
    phase: 'waiting',
    members: [],        // { guestId, role, ready, micState, lastSeenAt }
    spectators: [],     // guestIds
    formerSpectators: {}, // guestId -> seq at removal (for final poll drain)
    waitlistOpen: false,
    waitlist: [],       // guestIds, FIFO
    waitlistOffer: null, // { guestId, role, expiresAt }
    extendRequest: null, // { by, seconds, at }
    seq: 0,
    events: [],         // ring buffer of Event (with internal _aud audience field)
    idem: new Map(),    // clientActionId -> stored response body
    confirms: new Map(),// `${guestId}:${action}` -> { token, expiresAt }
    voice: {
      state: 'idle', requestedBy: null,
      participants: {}, // guestId -> { micMuted, deafened, netQuality, latencyMs }
      publicListen: { controllerAgreed: false, holderAgreed: false, active: false, pendingBy: null },
    },
    game: null,
    chatLog: [],        // room public screen, kept across games in this room
    chatArchived: 0,
    createdAt: now,
    expiresAt: now + CFG.waitingTtlMs,
    dissolvedAt: 0,
    dissolvedReason: null,
    countdownEndsAt: 0,
  };
  store.rooms.set(room.code, room);
  // archive header
  db.roomsArchive = db.roomsArchive || [];
  return room;
}

function addMember(room, guestId, role) {
  const m = { guestId, role, ready: false, micState: 'muted', lastSeenAt: Date.now() };
  room.members.push(m);
  return m;
}
function memberOf(room, guestId) { return room.members.find((m) => m.guestId === guestId) || null; }
function peerOf(room, guestId) { return room.members.find((m) => m.guestId !== guestId) || null; }
function roleOf(room, guestId) {
  const m = memberOf(room, guestId);
  if (m) return m.role;
  if (room.spectators.includes(guestId)) return 'spectator';
  return null;
}

/** Assign roles from two preferences. Returns [roleForA, roleForB]. */
function normRolePref(p) {
  return (p === '说停' || p === 'controller') ? '说停' : (p === '忍住' || p === 'holder') ? '忍住' : '都可以';
}
function assignRoles(prefA, prefB) {
  const want = (p) => { const n = normRolePref(p); return n === '说停' ? 'controller' : n === '忍住' ? 'holder' : null; };
  const a = want(prefA), b = want(prefB);
  if (a && b && a !== b) return [a, b];
  if (a && !b) return [a, a === 'controller' ? 'holder' : 'controller'];
  if (b && !a) return [b === 'controller' ? 'holder' : 'controller', b];
  if (a && b && a === b) return [a, a === 'controller' ? 'holder' : 'controller']; // first come keeps pref
  const first = Math.random() < 0.5 ? 'controller' : 'holder';
  return [first, first === 'controller' ? 'holder' : 'controller'];
}

/* ------------------------------------------------------------------ events */

/**
 * Append an event to the room stream.
 * opts.audience: 'all' (default, incl. spectators) | 'members' | guestId (directed).
 * opts.priority: priority events (sprint start/end, countdown) are never merged/delayed.
 */
function emit(room, type, actor, payload, opts) {
  opts = opts || {};
  room.seq += 1;
  const ev = {
    seq: room.seq, type, actor: actor || null, at: Date.now(),
    payload: payload || {}, _aud: opts.audience || 'all',
  };
  if (opts.priority) ev.priority = true;
  room.events.push(ev);
  if (room.events.length > 2000) room.events.splice(0, room.events.length - 2000);
  const g = room.game;
  if (g && !g.settledFlag) {
    g.trail.push({ tOffsetMs: Date.now() - g.startedAt, type, payload: ev.payload });
  }
  return ev;
}
function publicEvent(ev) {
  const { _aud, ...rest } = ev;
  return rest;
}
function eventsFor(room, viewerId, viewerRole, sinceSeq) {
  return room.events
    .filter((ev) => ev.seq > sinceSeq)
    .filter((ev) => {
      if (ev._aud === 'all') return true;
      if (ev._aud === 'members') return viewerRole === 'controller' || viewerRole === 'holder' || viewerRole === 'solo';
      return ev._aud === viewerId; // directed
    })
    .map(publicEvent);
}

/* ------------------------------------------------------------------ game factory */

function newGame(room) {
  const now = Date.now();
  return {
    gameId: uid('g'),
    startedAt: now,
    endsAt: now + room.plannedSeconds * 1000,
    bpm: 55,
    intensity: 0,
    autoRhythm: false,
    auto: null,          // { nextAt, step } auto-rhythm program state
    autoStop: null,      // { endsAt } program-inserted stop
    progressReal: 0,
    manualAbove80: false,
    progressPeak: 0,
    sprint: null,        // { endsAt, prevBpm, durationSec }
    timedStop: null,     // { endsAt, kind }
    stopStartedAt: 0,
    longestHoldSeconds: 0,
    counters: { heldCount: 0, stopCount: 0, pauseCount: 0, almostCount: 0 },
    heldThisStop: false,
    pleadUsed: false,
    almostFlag: false,
    grant: null,         // { mode: 'allow_now'|'allow_count10', by }
    count10: null,       // { endsAt }
    ebbActive: false,
    ebbResidualUntil: 0,
    pausedFrom: null,
    pausedAt: 0,
    pausedAccumMs: 0,
    pauseReady: {},
    rematchAccept: {},
    sprintCompleted: 0,
    bpmIntegral: 0,      // bpm * seconds accumulated, for avgBpm
    sampling: [],
    lastSampleAt: now,
    trail: [],
    chatStartIndex: room.chatLog.length,
    settledFlag: false,
    soloLineIdx: 0,
    soloDriftAt: now + 4000,
  };
}

function stageOf(room) {
  if (!room.game) return null;
  if (room.phase === 'stopped') return '停';
  if (room.phase === 'sprinting') return '冲刺';
  return room.game.bpm < 70 ? '慢一点' : '继续';
}
function categoryOf(room) {
  if (room.phase === 'stopped') return '停';
  if (!room.game) return '继续';
  return room.game.bpm < 70 ? '慢一点' : '继续';
}
function displayProgress(room) {
  const g = room.game;
  if (!g) return 0;
  if (g.manualAbove80 && g.progressReal > 80) return round1(g.progressReal);
  return round1(Math.min(g.progressReal, 80));
}
function round1(x) { return Math.round(x * 10) / 10; }

function statusText(room) {
  const g = room.game;
  if (!g) return '没感觉';
  const disp = displayProgress(room);
  if (room.phase === 'stopped' && disp <= 1) return '放心了';
  if (g.progressReal > 80) return '就差一点';
  if (g.almostFlag && (room.phase === 'playing' || room.phase === 'sprinting')) return '快到了';
  if (disp >= 79) return '快到了';
  if (disp >= 51) return '越来越近';
  if (disp >= 23) return '有感觉了';
  return '还早';
}

/* ------------------------------------------------------------------ snapshot */

function memberView(m, spectatorView) {
  const g = store.guestById(m.guestId);
  const base = {
    role: m.role, ready: m.ready, micState: m.micState,
    nickname: g ? g.nickname : '', displayNo: g ? g.displayNo : '',
  };
  if (!spectatorView) base.guestId = m.guestId;
  return base;
}

function buildSnapshot(room, viewerId) {
  const role = roleOf(room, viewerId);
  const spectatorView = role === 'spectator';
  const g = room.game;
  const now = Date.now();
  const snap = {
    snapshotSeq: room.seq,
    serverNow: now,
    room: {
      code: room.code,
      name: room.name || '',
      isPublic: room.isPublic,
      phase: room.phase,
      mode: room.mode,
      plannedSeconds: room.plannedSeconds,
      durationRange: { min: room.durationRange.min, max: room.durationRange.max },
      members: room.members.map((m) => memberView(m, spectatorView)),
      spectatorCount: room.spectators.length,
      waitlistOpen: room.waitlistOpen,
      waitlistCount: room.waitlist.length,
      yourRole: role,
    },
    game: null,
    voice: {
      state: room.voice.state,
      requestedBy: room.voice.requestedBy,
      participants: room.voice.participants,
      publicListen: room.voice.publicListen,
    },
    recentChat: room.chatLog.slice(-30),
  };
  if (g) {
    snap.game = {
      gameId: g.gameId,
      bpm: room.phase === 'stopped' ? 30 : g.bpm,
      stage: stageOf(room),
      intensity: g.intensity,
      autoRhythm: g.autoRhythm,
      progress: round1(g.progressReal),
      displayProgress: displayProgress(room),
      statusText: statusText(room),
      endsAt: g.endsAt,
      remainingSeconds: Math.max(0, Math.round((g.endsAt - now) / 1000)),
      sprint: g.sprint ? { endsAt: g.sprint.endsAt, startedAt: g.sprint.startedAt, durationSec: g.sprint.durationSec, remainingSeconds: Math.max(0, Math.round((g.sprint.endsAt - now) / 1000)) } : null,
      timedStop: g.timedStop ? { endsAt: g.timedStop.endsAt, remainingSeconds: Math.max(0, Math.round((g.timedStop.endsAt - now) / 1000)) } : null,
      extendRequest: room.extendRequest || null,
      grant: g.grant,
      count10: g.count10 ? { remainingSeconds: Math.max(0, Math.round((g.count10.endsAt - now) / 1000)) } : null,
      counters: g.counters,
    };
  }
  return snap;
}

/* ------------------------------------------------------------------ phase helpers */

function enterStop(room, opts) {
  opts = opts || {};
  const g = room.game;
  if (g.sprint) endSprint(room, true);
  room.phase = 'stopped';
  g.timedStop = opts.seconds ? { endsAt: Date.now() + opts.seconds * 1000, kind: opts.kind || 'timed' } : null;
  g.stopStartedAt = Date.now();
  g.heldThisStop = false;
  g.almostFlag = false;
  g.counters.stopCount += 1;
  emit(room, 'stage_changed', opts.actor || null, { stage: '停' });
  if (opts.seconds) emit(room, 'timed_stop_started', opts.actor || null, { endsAt: g.timedStop.endsAt, seconds: opts.seconds });
}
function exitStop(room, bpm, actor) {
  const g = room.game;
  if (g.stopStartedAt) {
    const held = (Date.now() - g.stopStartedAt) / 1000;
    if (held > g.longestHoldSeconds) g.longestHoldSeconds = held;
    g.stopStartedAt = 0;
  }
  g.timedStop = null;
  g.autoStop = null;
  room.phase = 'playing';
  g.bpm = bpm;
  emit(room, 'stage_changed', actor || null, { stage: stageOf(room) });
  emit(room, 'tempo_changed', actor || null, { bpm });
}
function endSprint(room, interrupted) {
  const g = room.game;
  const prev = g.sprint ? g.sprint.prevBpm : 100;
  g.sprint = null;
  room.phase = 'playing';
  g.bpm = prev;
  emit(room, 'sprint_ended', null, { interrupted }, { priority: true });
  emit(room, 'tempo_changed', null, { bpm: prev });
  if (!interrupted) {
    g.sprintCompleted += 1;
    emit(room, 'toast', null, { text: '冲刺完成！', target: 'all' });
  }
}
function disableAutoRhythm(room, actor) {
  const g = room.game;
  if (g && g.autoRhythm) {
    g.autoRhythm = false;
    g.auto = null;
    emit(room, 'auto_rhythm_changed', actor || null, { on: false });
  }
}

/* ------------------------------------------------------------------ settlement */

/** Stamp catalogue: settlement determines which stamp ids each player earned.
 *  [interpretation] The album itself is browser-local per spec; the server only
 *  reports ids earned in this game. Categories per 功能需求 9.11, tiers 夜/潮/金. */
const STAMPS = [
  { id: 'first_duo', cat: '初次', tier: '夜', test: (s) => s.totalGamesBefore === 0 && !s.solo },
  { id: 'first_solo', cat: '初次', tier: '夜', test: (s) => s.totalGamesBefore === 0 && s.solo },
  { id: 'hold_1', cat: '忍耐', tier: '夜', test: (s) => s.role === 'holder' && s.heldCount >= 1 },
  { id: 'hold_3', cat: '忍耐', tier: '潮', test: (s) => s.role === 'holder' && s.heldCount >= 3 },
  { id: 'hold_long_60', cat: '忍耐', tier: '金', test: (s) => s.role === 'holder' && s.longestHoldSeconds >= 60 },
  { id: 'ending_allowed', cat: '结局', tier: '夜', test: (s) => s.ending === 'allowed' || s.ending === 'solo_lottery_allowed' },
  { id: 'ending_denied', cat: '结局', tier: '夜', test: (s) => s.ending === 'denied' || s.ending === 'solo_lottery_denied' },
  { id: 'ending_in_game', cat: '结局', tier: '潮', test: (s) => s.ending === 'in_game_allowed' },
  { id: 'long_30min', cat: '时长', tier: '潮', test: (s) => s.actualSeconds >= 1800 },
  { id: 'peak_80', cat: '节拍', tier: '潮', test: (s) => s.peakProgress >= 80 },
  { id: 'peak_90', cat: '节拍', tier: '金', test: (s) => s.peakProgress >= 90 },
  { id: 'sprint_done', cat: '掌控与默契', tier: '夜', test: (s) => s.sprintCompleted >= 1 },
  { id: 'full_time', cat: '日常', tier: '夜', test: (s) => s.reachedVerdict },
];

function settle(room, ending) {
  const g = room.game;
  if (!g || g.settledFlag) return null;
  g.settledFlag = true;
  const now = Date.now();
  if (g.stopStartedAt) {
    const held = (now - g.stopStartedAt) / 1000;
    if (held > g.longestHoldSeconds) g.longestHoldSeconds = held;
    g.stopStartedAt = 0;
  }
  const actualSeconds = Math.max(0, Math.round((now - g.startedAt - g.pausedAccumMs) / 1000));
  const avgBpm = actualSeconds > 0 ? Math.round(g.bpmIntegral / actualSeconds) : g.bpm;
  let maxBpm = 0;
  for (const s of g.sampling) if (s.bpm > maxBpm) maxBpm = s.bpm;
  if (g.bpm > maxBpm && room.phase !== 'stopped') maxBpm = Math.max(maxBpm, g.sprint ? 240 : g.bpm);
  const eventBonus = CFG.expPerHold * g.counters.heldCount + CFG.expPerSprint * g.sprintCompleted +
    (ending === 'allowed' || ending === 'in_game_allowed' ? CFG.expAllowedBonus : 0);
  const exp = Math.max(0, Math.min(CFG.expCap, Math.round(CFG.expBase + actualSeconds / CFG.expPerSecondDivisor + eventBonus)));

  const isSolo = room.mode === 'solo';
  const controller = room.members.find((m) => m.role === 'controller' || m.role === 'solo');
  const holder = room.members.find((m) => m.role === 'holder') || controller;
  const record = {
    id: g.gameId,
    roomCode: room.code,
    controllerId: controller ? controller.guestId : null,
    holderId: holder ? holder.guestId : null,
    plannedSeconds: room.plannedSeconds,
    actualSeconds,
    ending,
    peakProgress: round1(g.progressPeak),
    maxBpm,
    avgBpm,
    heldCount: g.counters.heldCount,
    stopCount: g.counters.stopCount,
    pauseCount: g.counters.pauseCount,
    almostCount: g.counters.almostCount,
    longestHoldSeconds: Math.round(g.longestHoldSeconds),
    expGranted: exp,
    boundaryReview: null,
    startedAt: g.startedAt,
    endedAt: now,
    curve: g.sampling,
  };
  // stamps per player
  const stamps = {};
  for (const m of room.members) {
    const guest = store.guestById(m.guestId);
    const ctx = {
      role: isSolo ? 'holder' : m.role, solo: isSolo, ending,
      heldCount: g.counters.heldCount, longestHoldSeconds: g.longestHoldSeconds,
      actualSeconds, peakProgress: g.progressPeak, sprintCompleted: g.sprintCompleted,
      totalGamesBefore: guest ? guest.totalGames : 0,
      reachedVerdict: ending === 'allowed' || ending === 'denied',
    };
    stamps[m.guestId] = STAMPS.filter((s) => { try { return s.test(ctx); } catch (e) { return false; } }).map((s) => s.id);
  }
  record.stampsEarned = stamps;
  db.games.push(record);
  for (const row of g.sampling) db.gameEvents.push({ gameId: g.gameId, tOffsetMs: row.tOffsetMs, type: 'sample', payload: { progress: row.progress, bpm: row.bpm, stage: row.stage } });
  for (const row of g.trail) db.gameEvents.push({ gameId: g.gameId, tOffsetMs: row.tOffsetMs, type: row.type, payload: row.payload });
  archiveChat(room);
  // growth (both players equal exp)
  const titles = {};
  for (const m of room.members) {
    const guest = store.guestById(m.guestId);
    if (guest) titles[m.guestId] = store.grantGrowth(guest, exp, actualSeconds);
  }
  record.titlesAfter = titles;
  room.phase = 'settled';
  room.game.settledRecord = record;
  store.save();
  emit(room, 'game_settled', null, { settlement: record }, { priority: true });
  return record;
}

function archiveChat(room) {
  for (let i = room.chatArchived; i < room.chatLog.length; i++) {
    const m = room.chatLog[i];
    db.messages.push({ id: m.id, scope: 'room', roomCode: room.code, senderId: m.senderId, kind: m.kind, body: m.body, createdAt: m.at });
  }
  room.chatArchived = room.chatLog.length;
}

function dissolve(room, reason) {
  if (room.phase === 'dissolved') return;
  const wasMatchUnstarted = room.mode === 'match' && (room.phase === 'waiting' || room.phase === 'countdown');
  const memberIds = room.members.map((m) => m.guestId);
  room.phase = 'dissolved';
  room.dissolvedAt = Date.now();
  room.dissolvedReason = reason;
  emit(room, 'room_dissolved', null, { reason });
  archiveChat(room);
  for (const inv of db.invites) {
    if (inv.roomCode === room.code && inv.status === 'pending') inv.status = 'withdrawn';
  }
  if (wasMatchUnstarted && memberIds.length === 2) {
    for (const mid of memberIds) {
      db.matchRecords.push({
        id: uid('mr'), userId: mid, partnerId: memberIds.find((x) => x !== mid),
        roomCode: room.code, result: '配上了，没开始', at: Date.now(),
      });
    }
  }
  store.save();
}

/* ------------------------------------------------------------------ engine tick */

function startCountdown(room) {
  room.phase = 'countdown';
  room.countdownEndsAt = Date.now() + CFG.countdownMs;
  room.game = newGame(room);
  emit(room, 'phase_changed', null, { phase: 'countdown' });
}
function beginGame(room) {
  room.phase = 'playing';
  emit(room, 'phase_changed', null, { phase: 'playing' });
  emit(room, 'toast', null, { text: '开始', target: 'all' });
}
function checkReady(room) {
  if (room.phase !== 'waiting') return;
  if (room.members.length === 2 && room.members.every((m) => m.ready)) startCountdown(room);
  else if (room.mode === 'solo' && room.members.length === 1) startCountdown(room);
}

function gameTick(room, dtMs) {
  const g = room.game;
  const now = Date.now();
  const dt = dtMs / 1000;

  // count-10 grant countdown runs its own course
  if (g.count10) {
    if (now >= g.count10.endsAt) {
      g.count10 = null;
      emit(room, 'toast', null, { text: '倒数完成', target: 'all' });
      settle(room, 'in_game_allowed');
    }
    return;
  }

  // sprint timer
  if (g.sprint && now >= g.sprint.endsAt) endSprint(room, false);

  // timed stop timer (manual timed stop / plead-triggered / solo stop)
  if (g.timedStop && room.phase === 'stopped' && now >= g.timedStop.endsAt) {
    g.timedStop = null;
    exitStop(room, 100, null);
  }

  // auto-rhythm program
  if (g.autoRhythm && (room.phase === 'playing' || room.phase === 'stopped')) {
    if (!g.auto) g.auto = { nextAt: now + 15000, step: 'to_slow' };
    if (g.autoStop) {
      if (now >= g.autoStop.endsAt && room.phase === 'stopped') {
        g.autoStop = null;
        exitStop(room, 100, null); // program-internal stop resumes to 继续 per program
        g.auto.nextAt = now + 12000 + Math.random() * 15000;
      }
    } else if (now >= g.auto.nextAt && room.phase === 'playing') {
      const roll = Math.random();
      if (roll < 0.25) {
        // insert a program stop (5–25s), no countdown shown
        enterStop(room, {});
        g.autoStop = { endsAt: now + (5 + Math.random() * 20) * 1000 };
        g.timedStop = null; // program stop is not a "timed stop" UI state
      } else if (g.bpm >= 100) {
        g.bpm = 55;
        emit(room, 'tempo_changed', null, { bpm: 55 });
        g.auto.nextAt = now + 12000 + Math.random() * 18000;
      } else {
        g.bpm = 100;
        emit(room, 'tempo_changed', null, { bpm: 100 });
        g.auto.nextAt = now + 15000 + Math.random() * 20000;
      }
    }
  }

  // solo tempo drift (98–112)
  if (room.mode === 'solo' && room.phase === 'playing' && now >= g.soloDriftAt) {
    g.bpm = Math.max(98, Math.min(112, g.bpm + Math.round((Math.random() - 0.5) * 10)));
    g.soloDriftAt = now + 4000 + Math.random() * 4000;
    emit(room, 'tempo_changed', null, { bpm: g.bpm });
  }

  // time-up
  if (now >= g.endsAt) {
    if (room.mode === 'solo') {
      settle(room, Math.random() < 0.5 ? 'solo_lottery_allowed' : 'solo_lottery_denied');
    } else {
      room.phase = 'awaiting_verdict';
      emit(room, 'phase_changed', null, { phase: 'awaiting_verdict' });
      emit(room, 'toast', null, { text: '时间到，等 TA 裁定。', target: 'holder' });
    }
    return;
  }

  // progress integration: 不自己涨；没人碰就慢慢往下掉，冲刺也不加速
  const p = g.progressReal;
  if (room.phase === 'playing' || room.phase === 'sprinting') {
    g.progressReal = Math.max(0, p - CFG.ebbDecay * dt);
    if (g.ebbResidualUntil && now < g.ebbResidualUntil) {
      g.progressReal = Math.max(0, g.progressReal - CFG.ebbRate * 0.5 * dt);
    }
  } else if (room.phase === 'stopped') {
    g.progressReal = Math.max(0, p - drainRate(p) * dt);
    if (g.progressReal < 0.05) g.progressReal = 0;
  }
  if (g.ebbActive) {
    g.progressReal = Math.max(0, g.progressReal - CFG.ebbRate * dt);
  }
  if (g.progressReal <= 80) g.manualAbove80 = false;
  if (g.progressReal > g.progressPeak) g.progressPeak = g.progressReal;
  g.bpmIntegral += (room.phase === 'stopped' ? 0 : g.bpm) * dt;

  // 1s sampling
  if (now - g.lastSampleAt >= CFG.sampleMs) {
    g.lastSampleAt = now;
    const sample = {
      tOffsetMs: now - g.startedAt, progress: round1(g.progressReal),
      bpm: room.phase === 'stopped' ? 30 : g.bpm, stage: stageOf(room),
    };
    g.sampling.push(sample);
    emit(room, 'progress_sample', null, {
      progress: round1(g.progressReal), displayProgress: displayProgress(room),
      remainingSeconds: Math.max(0, Math.round((g.endsAt - now) / 1000)),
    });
  }
}

let reaperAt = 0;
function roomTick(room, dtMs) {
  const now = Date.now();
  if (room.phase === 'countdown' && now >= room.countdownEndsAt) beginGame(room);
  if (room.game && !room.game.settledFlag &&
      ['playing', 'stopped', 'sprinting'].includes(room.phase)) {
    gameTick(room, dtMs);
  }
  if (now - reaperAt >= 1000) {
    // waiting room TTL
    if (room.phase === 'waiting' && now > room.expiresAt) dissolve(room, 'expired');
    // settled retention
    if (room.phase === 'settled' && room.game && now - room.game.settledRecord.endedAt > CFG.settledRetentionMs) dissolve(room, 'ended');
    // disconnect grace: a member silent for >5min during a live game counts as left
    if (['countdown', 'playing', 'stopped', 'sprinting', 'paused', 'awaiting_verdict'].includes(room.phase)) {
      for (const m of room.members) {
        if (now - m.lastSeenAt > CFG.reconnectGraceMs) { dissolve(room, 'peer_left'); break; }
      }
    }
    // waitlist offer expiry -> next in queue
    if (room.waitlistOffer && now > room.waitlistOffer.expiresAt) {
      const expired = room.waitlistOffer.guestId;
      room.waitlist = room.waitlist.filter((x) => x !== expired);
      room.waitlistOffer = null;
      offerWaitlist(room);
      emit(room, 'waitlist_changed', null, { queueLength: room.waitlist.length, yourPosition: null });
    }
  }
}
function offerWaitlist(room) {
  if (room.phase !== 'waiting' || room.members.length >= 2 || !room.waitlistOpen) return;
  const head = room.waitlist[0];
  if (!head) return;
  room.waitlistOffer = {
    guestId: head,
    role: room.members.length === 1
      ? (room.members[0].role === 'controller' ? 'holder' : 'controller')
      : 'holder',
    expiresAt: Date.now() + CFG.waitlistConfirmMs,
  };
}

setInterval(() => {
  const now = Date.now();
  const first = reaperAt === 0;
  for (const room of store.rooms.values()) {
    if (room.phase !== 'dissolved') roomTick(room, CFG.tickMs);
  }
  if (first || now - reaperAt >= 1000) {
    reaperAt = now;
    // hard-delete long-dissolved rooms
    for (const [code, room] of store.rooms) {
      if (room.phase === 'dissolved' && now - room.dissolvedAt > CFG.settledRetentionMs) store.rooms.delete(code);
    }
    // match pool timeout sweep (60s unmet -> released)
    for (let i = store.matchPool.length - 1; i >= 0; i--) {
      if (now - store.matchPool[i].enteredAt > CFG.matchTimeoutMs) {
        poolReleased.set(store.matchPool[i].guestId, now);
        store.matchPool.splice(i, 1);
      }
    }
  }
}, CFG.tickMs);
const poolReleased = new Map();

/* ==================================================================== room actions */

function issueConfirm(room, guestId, action) {
  const token = uid('cf');
  room.confirms.set(guestId + ':' + action, { token, expiresAt: Date.now() + 30000 });
  return token;
}
function consumeConfirm(room, guestId, action, token) {
  const key = guestId + ':' + action;
  const rec = room.confirms.get(key);
  if (!rec || rec.token !== token || Date.now() > rec.expiresAt) return false;
  room.confirms.delete(key);
  return true;
}

function pushChat(room, kind, body, sender) {
  const msg = {
    id: uid('m'), kind, body,
    senderId: sender ? sender.id : null,
    senderName: sender ? sender.nickname : '系统',
    at: Date.now(),
  };
  room.chatLog.push(msg);
  emit(room, 'chat_message', sender ? sender.id : null, {
    messageId: msg.id, kind, body, sender: sender ? { guestId: sender.id, nickname: sender.nickname } : null,
  });
  return msg;
}

function requireMember(ctx, roles) {
  const m = memberOf(ctx.room, ctx.guest.id);
  if (!m) throw { code: 'ROLE_FORBIDDEN' };
  if (roles && !roles.includes(m.role)) throw { code: 'ROLE_FORBIDDEN' };
  return m;
}
function requireGame(ctx, phases) {
  const room = ctx.room;
  if (!room.game || room.game.settledFlag || !phases.includes(room.phase)) throw { code: 'PHASE_MISMATCH' };
  return room.game;
}
const GAME_PHASES = ['playing', 'stopped', 'sprinting'];

const actions = {};

/* ---------------- room.create (no room field; REST-style data response) */
actions['room.create'] = (ctx) => {
  const b = ctx.body;
  const guest = ctx.guest;
  const idemKey = guest.id + ':' + (b.clientActionId || '');
  if (b.clientActionId && store.createIdem.has(idemKey)) {
    const room = store.rooms.get(store.createIdem.get(idemKey));
    if (room) { ctx.restData = { code: room.code, invitePath: '/?room=' + room.code, snapshot: buildSnapshot(room, guest.id) }; return; }
  }
  const durationMin = Number(b.durationMin), durationMax = Number(b.durationMax);
  const plannedMinutes = Number(b.plannedMinutes);
  if (!Number.isFinite(durationMin) || !Number.isFinite(durationMax) || durationMin < 1 || durationMax > 120 || durationMin > durationMax) {
    throw { code: 'DURATION_INVALID', message: '时长范围要在 1–120 分钟之间。', extra: { allowedRange: { min: 1, max: 120 } } };
  }
  if (!Number.isFinite(plannedMinutes) || plannedMinutes < durationMin || plannedMinutes > durationMax) {
    throw { code: 'DURATION_INVALID', message: '每局时长要落在你能接受的范围内。', extra: { allowedRange: { min: durationMin, max: durationMax } } };
  }
  const mode = b.mode === 'solo' ? 'solo' : 'duo';
  const room = createRoom({
    hostUserId: guest.id, mode,
    durationMin, durationMax, plannedSeconds: Math.round(plannedMinutes * 60),
  });
  room.hostRolePref = normRolePref(b.rolePref);
  if (mode === 'solo') {
    addMember(room, guest.id, 'solo');
    emit(room, 'member_joined', guest.id, { guestId: guest.id, role: 'solo' });
    checkReady(room); // solo starts countdown immediately
  } else {
    const pref = normRolePref(b.rolePref);
    const role = pref === '说停' ? 'controller' : pref === '忍住' ? 'holder' : null;
    const m = addMember(room, guest.id, role);
    m.rolePref = pref;
    emit(room, 'member_joined', guest.id, { guestId: guest.id, role });
  }
  if (b.clientActionId) store.createIdem.set(idemKey, room.code);
  ctx.restData = { code: room.code, invitePath: '/?room=' + room.code, snapshot: buildSnapshot(room, guest.id) };
};

/* ---------------- join / spectate / leave */
actions['join'] = (ctx) => {
  const room = ctx.room, guest = ctx.guest, b = ctx.body;
  const existing = memberOf(room, guest.id);
  if (existing) { ctx.stateSnapshot = buildSnapshot(room, guest.id); return; }
  if (room.phase !== 'waiting') throw { code: room.members.length >= 2 ? 'ROOM_FULL' : 'PHASE_MISMATCH' };
  if (room.members.length >= 2) throw { code: 'ROOM_FULL' };
  const host = room.members[0];
  if (host && store.isBlockedEitherWay(guest.id, host.guestId)) throw { code: 'BLOCKED' };
  // duration negotiation: intersection + clamp UP to the intersection minimum
  const profile = db.profiles[guest.id] || store.defaultProfile(guest.id);
  const jMin = Number.isFinite(Number(b.durationMin)) ? Number(b.durationMin) : profile.durationMin;
  const jMax = Number.isFinite(Number(b.durationMax)) ? Number(b.durationMax) : profile.durationMax;
  const interMin = Math.max(room.durationRange.min, jMin);
  const interMax = Math.min(room.durationRange.max, jMax);
  if (interMin > interMax) throw { code: 'DURATION_NO_OVERLAP' };
  const plannedMin = Math.min(interMax, Math.max(interMin, room.plannedSeconds / 60));
  room.plannedSeconds = Math.round(plannedMin * 60);
  room.durationRange = { min: interMin, max: interMax };
  // roles fixed at join
  const joinerPref = normRolePref(b.rolePref || profile.rolePref);
  const [hostRole, joinerRole] = assignRoles(host ? host.rolePref || room.hostRolePref || '都可以' : '都可以', joinerPref);
  if (host) host.role = hostRole;
  const m = addMember(room, guest.id, joinerRole);
  m.rolePref = joinerPref;
  // a player is no longer a spectator
  room.spectators = room.spectators.filter((x) => x !== guest.id);
  emit(room, 'member_joined', guest.id, { guestId: guest.id, role: joinerRole });
  if (plannedMin * 60 !== room.plannedSeconds) { /* unreachable, kept for clarity */ }
  ctx.stateSnapshot = buildSnapshot(room, guest.id);
  ctx.extraData = { yourRole: joinerRole, plannedSeconds: room.plannedSeconds };
};

actions['spectate'] = (ctx) => {
  const room = ctx.room, guest = ctx.guest;
  if (memberOf(room, guest.id)) throw { code: 'ROLE_FORBIDDEN' };
  if (!room.isPublic) throw { code: 'CONSENT_REQUIRED', message: '这个房间没有公开，暂时不能旁观。' };
  if (!room.spectators.includes(guest.id)) room.spectators.push(guest.id);
  ctx.stateSnapshot = buildSnapshot(room, guest.id);
  ctx.extraData = { yourRole: 'spectator' };
};

actions['leave'] = (ctx) => {
  const room = ctx.room, guest = ctx.guest;
  const m = memberOf(room, guest.id);
  if (!m) {
    if (room.spectators.includes(guest.id)) {
      room.spectators = room.spectators.filter((x) => x !== guest.id);
      room.formerSpectators[guest.id] = room.seq;
    }
    return; // idempotent
  }
  emit(room, 'member_left', guest.id, { guestId: guest.id, role: m.role });
  room.members = room.members.filter((x) => x.guestId !== guest.id);
  if (room.phase === 'settled' && room.waitlistOpen && room.waitlist.length > 0 && room.members.length === 1) {
    // waitlist vacancy at rematch stage: keep the room, offer the seat
    room.phase = 'waiting';
    room.game = null;
    room.members.forEach((x) => { x.ready = false; });
    room.expiresAt = Date.now() + CFG.waitingTtlMs;
    emit(room, 'phase_changed', null, { phase: 'waiting' });
    offerWaitlist(room);
    emit(room, 'waitlist_changed', null, { queueLength: room.waitlist.length, yourPosition: null });
    return;
  }
  dissolve(room, 'peer_left');
};

/* ---------------- waiting-room */
actions['ready'] = (ctx) => {
  const m = requireMember(ctx);
  const room = ctx.room;
  if (room.phase !== 'waiting') throw { code: 'PHASE_MISMATCH' };
  m.ready = !!ctx.body.ready;
  emit(room, 'ready_changed', ctx.guest.id, { guestId: ctx.guest.id, ready: m.ready });
  checkReady(room);
};
actions['duration.set'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  if (room.phase !== 'waiting') throw { code: 'PHASE_MISMATCH' };
  const minutes = Number(ctx.body.plannedMinutes);
  if (!Number.isFinite(minutes) || minutes < room.durationRange.min || minutes > room.durationRange.max) {
    throw { code: 'DURATION_INVALID', message: '时长要落在双方能接受的范围内。', extra: { allowedRange: room.durationRange } };
  }
  room.plannedSeconds = Math.round(minutes * 60);
  room.members.forEach((x) => { x.ready = false; });
  emit(room, 'duration_changed', ctx.guest.id, { plannedSeconds: room.plannedSeconds });
  emit(room, 'toast', null, { text: '时长已调整为 ' + minutes + ' 分钟，双方需要重新准备', target: 'all' });
};
actions['rename'] = (ctx) => {
  requireMember(ctx);
  const name = String(ctx.body.name || '').trim();
  if (name.length < 1 || name.length > 12 || filtered(name)) throw { code: 'CONTENT_FILTERED' };
  ctx.room.name = name;
  emit(ctx.room, 'room_renamed', ctx.guest.id, { name });
};
actions['set_public'] = (ctx) => {
  const m = requireMember(ctx);
  const room = ctx.room;
  const open = !!ctx.body.open;
  if (!open) {
    room.isPublic = false;
    room.publicConsent = {};
    const ev = emit(room, 'public_changed', ctx.guest.id, { isPublic: false });
    for (const s of room.spectators) room.formerSpectators[s] = ev.seq;
    room.spectators = [];
    return;
  }
  room.publicConsent[ctx.guest.id] = true;
  const allAgreed = room.members.every((x) => room.publicConsent[x.guestId]);
  if (allAgreed) {
    room.isPublic = true;
    emit(room, 'public_changed', ctx.guest.id, { isPublic: true });
  } else {
    emit(room, 'public_changed', ctx.guest.id, { isPublic: false, pendingConsent: true }, { audience: 'members' });
    emit(room, 'toast', null, { text: '等 TA 同意公开。', target: m.role === 'controller' ? 'holder' : 'controller' }, { audience: 'members' });
  }
};

/* ---------------- tempo & stage (controller) */
function manualTempo(ctx, bpm) {
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES.concat(['paused']));
  if (room.phase === 'paused') throw { code: 'PHASE_MISMATCH' };
  disableAutoRhythm(room, ctx.guest.id);
  if (g.sprint) { endSprint(room, true); room.phase = 'playing'; }
  if (room.phase === 'stopped') { exitStop(room, bpm, ctx.guest.id); return; }
  g.bpm = bpm;
  room.phase = 'playing';
  emit(room, 'tempo_changed', ctx.guest.id, { bpm });
}
actions['tempo.set'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const bpm = Number(ctx.body.bpm);
  if (!Number.isInteger(bpm) || bpm < 30 || bpm > 320) throw { code: 'PARAM_OUT_OF_RANGE' };
  manualTempo(ctx, bpm);
};
actions['preset'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const p = ctx.body.preset;
  if (p !== 'slow' && p !== 'continue') throw { code: 'PARAM_OUT_OF_RANGE' };
  manualTempo(ctx, p === 'slow' ? 55 : 100);
};
actions['intensity'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES);
  const level = Number(ctx.body.level);
  if (!Number.isInteger(level) || level < 0 || level > 5) throw { code: 'PARAM_OUT_OF_RANGE' };
  let cap = 5;
  for (const m of room.members) {
    const prof = db.profiles[m.guestId];
    if (prof) cap = Math.min(cap, prof.intensityCap);
  }
  if (level > cap) throw { code: 'PARAM_OUT_OF_RANGE', message: '超过了双方能接受的最高强度。' };
  g.intensity = level; // pure signal: never enters any progress/rate/settlement formula
  emit(room, 'intensity_changed', ctx.guest.id, { level });
  pushChat(room, 'intensity', level === 0 ? 'TA · 力度关了' : 'TA · 力度 ' + level, null);
};
actions['stop'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  requireGame(ctx, ['playing', 'sprinting']);
  disableAutoRhythm(room, ctx.guest.id);
  enterStop(room, { actor: ctx.guest.id });
};
actions['resume'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  const g = requireGame(ctx, ['stopped']);
  if (g.autoStop) { g.autoStop = null; }
  exitStop(room, 100, ctx.guest.id); // manual resume is always 继续 · 100
};
actions['timed_stop'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  requireGame(ctx, ['playing', 'sprinting']);
  const seconds = Number(ctx.body.seconds);
  if (![10, 20, 30].includes(seconds)) throw { code: 'PARAM_OUT_OF_RANGE' };
  disableAutoRhythm(room, ctx.guest.id);
  enterStop(room, { seconds, kind: 'timed', actor: ctx.guest.id });
};
actions['sprint'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  const g = requireGame(ctx, ['playing', 'sprinting', 'stopped']);
  if (g.sprint) throw { code: 'SPRINT_ACTIVE' };
  if (room.phase !== 'playing') throw { code: 'PHASE_MISMATCH' };
  const seconds = Number(ctx.body.seconds);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 60 || seconds % 5 !== 0) throw { code: 'PARAM_OUT_OF_RANGE' };
  disableAutoRhythm(room, ctx.guest.id);
  const startedAt = Date.now();
  g.sprint = { startedAt, endsAt: startedAt + seconds * 1000, prevBpm: g.bpm, durationSec: seconds };
  g.bpm = 240;
  room.phase = 'sprinting';
  emit(room, 'sprint_started', ctx.guest.id, { endsAt: g.sprint.endsAt, startedAt, seconds }, { priority: true });
  emit(room, 'tempo_changed', ctx.guest.id, { bpm: 240 });
};
actions['sprint.end'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  requireGame(ctx, ['playing', 'sprinting']);
  if (!room.game.sprint) throw { code: 'PHASE_MISMATCH' };
  endSprint(room, true);
};
actions['auto_rhythm'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES);
  const on = !!ctx.body.on;
  if (on) {
    if (room.phase === 'stopped') exitStop(room, 100, ctx.guest.id);
    g.autoRhythm = true;
    g.auto = null;
    g.bpm = 100;
    room.phase = 'playing';
    emit(room, 'auto_rhythm_changed', ctx.guest.id, { on: true });
    emit(room, 'tempo_changed', ctx.guest.id, { bpm: 100 });
  } else {
    const wasAutoStop = !!g.autoStop;
    g.autoRhythm = false;
    g.auto = null;
    g.autoStop = null;
    emit(room, 'auto_rhythm_changed', ctx.guest.id, { on: false });
    if (wasAutoStop && room.phase === 'stopped') exitStop(room, 55, ctx.guest.id);
    else if (room.phase === 'playing' || room.phase === 'sprinting') {
      if (g.sprint) { endSprint(room, true); }
      room.phase = 'playing';
      g.bpm = 55;
      emit(room, 'tempo_changed', ctx.guest.id, { bpm: 55 });
    }
  }
};

/* ---------------- extension (consent based) */
actions['extend'] = (ctx) => {
  const room = ctx.room, b = ctx.body;
  const m = requireMember(ctx);
  if (b.accept !== undefined) {
    // respond path: the non-requester answers
    const req = room.extendRequest;
    if (!req) throw { code: 'NO_PENDING_EXTEND' };
    if (req.by === ctx.guest.id) throw { code: 'ROLE_FORBIDDEN' };
    room.extendRequest = null;
    if (b.accept) {
      room.plannedSeconds += req.seconds;
      if (room.game) room.game.endsAt += req.seconds * 1000;
      emit(room, 'extend_resolved', ctx.guest.id, { accepted: true, seconds: req.seconds });
      pushChat(room, 'extend', 'TA / 好，加时', null);
    } else {
      emit(room, 'extend_resolved', ctx.guest.id, { accepted: false, seconds: req.seconds });
      // 游戏规则 §7.2 (verified behaviour): the refusal IS kept on the public screen
      pushChat(room, 'extend', 'TA / 不加时', null);
      emit(room, 'toast', null, { text: 'TA 不想加时', target: 'controller' });
    }
    return;
  }
  // initiate path: controller only
  if (m.role !== 'controller') throw { code: 'ROLE_FORBIDDEN' };
  requireGame(ctx, GAME_PHASES);
  const seconds = Number(b.seconds);
  if (![30, 120, 300, 600].includes(seconds)) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (room.extendRequest) throw { code: 'EXTEND_PENDING' };
  if (room.plannedSeconds + seconds > room.durationRange.max * 60) {
    throw { code: 'EXTEND_AT_CAP', message: '已经到双方能接受的最长时间了，不能再加。' };
  }
  room.extendRequest = { by: ctx.guest.id, seconds, at: Date.now() };
  emit(room, 'extend_requested', ctx.guest.id, { seconds });
  pushChat(room, 'extend', '想加时 ' + seconds + ' 秒', ctx.guest);
};

/* ---------------- content: cards / lines / ask */
function senderPool(ctx, type, zone) {
  return effectiveInUseDecks(ctx.guest.id, type, zone)
    .reduce((items, e) => items.concat(e.deck.items.map((item) => ({ item, deck: e.deck, source: e.source }))), []);
}
actions['card.send'] = (ctx) => {
  /* 指令卡只有主控能发；被控用回应卡（reply.send），接口层拦越权 */
  const m = requireMember(ctx, ['controller']);
  const room = ctx.room, b = ctx.body;
  requireGame(ctx, GAME_PHASES);
  let card = null, source = 'official';
  if (b.customText != null) {
    const text = String(b.customText).trim();
    if (!text || text.length > 48 || filtered(text)) throw { code: 'CONTENT_FILTERED' };
    card = { id: null, category: ['继续', '慢一点', '停', '随时'].includes(b.category) ? b.category : '随时', body: text, opennessReq: '不用' };
    source = 'created';
  } else {
    const pool = senderPool(ctx, 'card');
    let found = null;
    if (b.cardId) found = pool.find((p) => p.item.id === b.cardId);
    else if (b.deckId && b.cardIndex != null) {
      const deck = db.decks.find((d) => d.id === b.deckId);
      if (deck && pool.some((p) => p.deck.id === deck.id)) found = { item: deck.items[Number(b.cardIndex)], deck, source: pool.find((p) => p.deck.id === deck.id).source };
    }
    if (!found || !found.item) throw { code: 'CARD_NOT_AVAILABLE' };
    card = found.item;
    source = found.source === 'official' ? 'official' : found.deck.ownerId === ctx.guest.id ? 'created' : 'imported';
    // openness filter against the RECEIVER's profile acceptance list
    const peer = peerOf(room, ctx.guest.id);
    const peerProfile = peer ? db.profiles[peer.guestId] : null;
    const accepted = peerProfile ? peerProfile.cardAcceptance || [] : [];
    if (card.opennessReq && card.opennessReq !== '不用' && !accepted.includes(card.opennessReq)) {
      throw { code: 'CARD_NOT_AVAILABLE' };
    }
  }
  // category = phase switch rule
  const g = room.game;
  const cat = card.category;
  if (cat && cat !== '随时') {
    const cur = categoryOf(room);
    if (cat !== cur) {
      disableAutoRhythm(room, ctx.guest.id);
      if (cat === '停') enterStop(room, { actor: ctx.guest.id });
      else {
        const target = cat === '继续' ? 100 : 55;
        if (room.phase === 'stopped') exitStop(room, target, ctx.guest.id);
        else {
          if (g.sprint) { endSprint(room, true); room.phase = 'playing'; }
          g.bpm = target;
          emit(room, 'tempo_changed', ctx.guest.id, { bpm: target });
        }
      }
    }
  }
  emit(room, 'card_sent', ctx.guest.id, {
    kind: 'instruction', audience: 'controller', role: m.role,
    cardId: card.id, body: card.body, category: card.category,
    source: source === 'created' ? '自己写的' : source === 'imported' ? '带来的卡' : '现成的卡',
  });
  pushChat(room, 'card', card.body, ctx.guest);
};
actions['line.send'] = (ctx) => {
  const m = requireMember(ctx, ['controller', 'holder']);
  const room = ctx.room, b = ctx.body;
  requireGame(ctx, GAME_PHASES);
  const zone = m.role === 'controller' ? '说停用' : '忍住用';
  let body = null;
  if (b.customText != null) {
    body = String(b.customText).trim();
    if (!body || body.length > 48 || filtered(body)) throw { code: 'CONTENT_FILTERED' };
  } else if (b.lineId) {
    const pool = senderPool(ctx, 'line', zone);
    const found = pool.find((p) => p.item.id === b.lineId);
    if (!found) throw { code: 'LINE_NOT_AVAILABLE' };
    body = found.item.body;
  } else throw { code: 'LINE_NOT_AVAILABLE' };
  emit(room, 'line_sent', ctx.guest.id, { kind: 'line', audience: m.role, role: m.role, body, zone });
  pushChat(room, 'line', body, ctx.guest);
};
actions['reply.send'] = (ctx) => {
  /* 回应卡只有被控能发；主控用指令卡（card.send） */
  const m = requireMember(ctx, ['holder']);
  const room = ctx.room, b = ctx.body;
  requireGame(ctx, GAME_PHASES);
  let card = null, source = 'official';
  if (b.customText != null) {
    const text = String(b.customText).trim();
    if (!text || text.length > 48 || filtered(text)) throw { code: 'CONTENT_FILTERED' };
    card = { id: null, category: ['回应', '求饶', '表态', '撒个娇', '状态', '继续', '慢一点', '停', '随时'].includes(b.category) ? b.category : '撒个娇', body: text };
    source = 'created';
  } else {
    const pool = senderPool(ctx, 'reply');
    let found = null;
    if (b.cardId) found = pool.find((p) => p.item.id === b.cardId);
    else if (b.deckId && b.cardIndex != null) {
      const deck = db.decks.find((d) => d.id === b.deckId && d.type === 'reply');
      if (deck && pool.some((p) => p.deck.id === deck.id)) found = { item: deck.items[Number(b.cardIndex)], deck, source: pool.find((p) => p.deck.id === deck.id).source };
    }
    if (!found || !found.item) throw { code: 'CARD_NOT_AVAILABLE' };
    card = found.item;
    source = found.source === 'official' ? 'official' : found.deck.ownerId === ctx.guest.id ? 'created' : 'imported';
  }
  emit(room, 'reply_sent', ctx.guest.id, {
    kind: 'reply', audience: 'holder', role: m.role,
    cardId: card.id, body: card.body, category: card.category,
    source: source === 'created' ? '自己写的' : source === 'imported' ? '带来的卡' : '现成的卡',
  });
  pushChat(room, 'reply', card.body, ctx.guest);
};
/* ---------------- holder responses */
actions['holder.almost'] = (ctx) => {
  requireMember(ctx, ['holder']);
  const g = requireGame(ctx, ['playing', 'sprinting']);
  g.counters.almostCount += 1;
  g.almostFlag = true;
  emit(ctx.room, 'holder_almost', ctx.guest.id, { counters: g.counters });
  pushChat(ctx.room, 'system', 'TA 我快到了！', null);
};
actions['holder.held'] = (ctx) => {
  requireMember(ctx, ['holder']);
  const g = requireGame(ctx, ['stopped']);
  if (!g.heldThisStop) { g.counters.heldCount += 1; g.heldThisStop = true; }
  emit(ctx.room, 'holder_held', ctx.guest.id, { counters: g.counters });
};
actions['holder.give_up'] = (ctx) => {
  requireMember(ctx, ['holder']);
  requireGame(ctx, GAME_PHASES.concat(['paused']));
  if (!consumeConfirm(ctx.room, ctx.guest.id, 'holder.give_up', ctx.body.confirmToken)) {
    const token = issueConfirm(ctx.room, ctx.guest.id, 'holder.give_up');
    throw { code: 'CONFIRM_REQUIRED', message: '再点一下，确认没忍住。', extra: { confirmToken: token } };
  }
  settle(ctx.room, 'gave_up');
};
actions['holder.beg'] = (ctx) => {
  requireMember(ctx, ['holder']);
  requireGame(ctx, ['stopped']);
  emit(ctx.room, 'line_sent', ctx.guest.id, { body: '求你，让我动一下', system: true });
  pushChat(ctx.room, 'line', '求你，让我动一下', ctx.guest);
};
actions['holder.plead'] = (ctx) => {
  requireMember(ctx, ['holder']);
  const room = ctx.room;
  const g = requireGame(ctx, ['playing', 'sprinting']);
  emit(room, 'line_sent', ctx.guest.id, { body: '求你……让我去吧', system: true });
  pushChat(room, 'line', '求你……让我去吧', ctx.guest);
  if (!g.pleadUsed) {
    g.pleadUsed = true;
    enterStop(room, { seconds: 10, kind: 'plead', actor: ctx.guest.id }); // first plead forces a ~10s timed stop
  }
};
actions['holder.progress'] = (ctx) => {
  requireMember(ctx, ['holder']);
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES);
  const op = ctx.body.op;
  if (op === 'hold_start') g.ebbActive = true;
  else if (op === 'hold_end') { g.ebbActive = false; g.ebbResidualUntil = Date.now() + 800; }
  else if (op === 'drag_set') {
    const v = Number(ctx.body.value);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw { code: 'PARAM_OUT_OF_RANGE' };
    g.progressReal = v;
    g.manualAbove80 = v > 80;
    if (v > g.progressPeak) g.progressPeak = v;
  } else throw { code: 'PARAM_OUT_OF_RANGE' };
  emit(room, 'progress_manual', ctx.guest.id, { op, value: round1(g.progressReal) });
};

/* ---------------- pause / end / verdict */
actions['pause.request'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES);
  g.counters.pauseCount += 1;
  g.pausedFrom = room.phase;
  g.pausedAt = Date.now();
  g.pauseReady = {};
  room.phase = 'paused';
  emit(room, 'game_paused', ctx.guest.id, {});
};
actions['pause.ready'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  const g = room.game;
  if (!g || room.phase !== 'paused') throw { code: 'PHASE_MISMATCH' };
  g.pauseReady[ctx.guest.id] = true;
  emit(room, 'ready_changed', ctx.guest.id, { guestId: ctx.guest.id, ready: true });
  const need = room.mode === 'solo' ? 1 : 2;
  if (Object.keys(g.pauseReady).length >= need && room.members.every((m) => g.pauseReady[m.guestId])) {
    const delta = Date.now() - g.pausedAt;
    g.endsAt += delta;
    if (g.sprint) { g.sprint.endsAt += delta; if (g.sprint.startedAt) g.sprint.startedAt += delta; }
    if (g.timedStop) g.timedStop.endsAt += delta;
    if (g.autoStop) g.autoStop.endsAt += delta;
    if (g.count10) g.count10.endsAt += delta;
    g.pausedAccumMs += delta;
    room.phase = g.pausedFrom || 'playing';
    g.pausedFrom = null;
    emit(room, 'game_resumed', ctx.guest.id, {});
  }
};
actions['end_game'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  if (!room.game || room.game.settledFlag ||
      !['playing', 'stopped', 'sprinting', 'paused', 'awaiting_verdict', 'countdown'].includes(room.phase)) {
    throw { code: 'PHASE_MISMATCH' };
  }
  settle(room, 'ended'); // [interpretation] end_game has no dedicated ending in the spec enum
};
actions['verdict'] = (ctx) => {
  requireMember(ctx, ['controller']);
  const room = ctx.room;
  const g = room.game;
  const decision = ctx.body.decision;
  if (room.phase === 'awaiting_verdict') {
    if (decision === 'allow') { settle(room, 'allowed'); return; }
    if (decision === 'deny') { settle(room, 'denied'); return; }
    throw { code: 'PARAM_OUT_OF_RANGE' };
  }
  if (room.phase === 'stopped' && g && !g.settledFlag) {
    if (decision !== 'allow_now' && decision !== 'allow_count10') throw { code: 'PARAM_OUT_OF_RANGE' };
    if (g.grant) throw { code: 'VERDICT_ALREADY_GIVEN', message: '准许只能给一次。' };
    g.grant = { mode: decision, by: ctx.guest.id };
    emit(room, 'verdict_granted', ctx.guest.id, { mode: decision });
    pushChat(room, 'system', decision === 'allow_now' ? '现在可以去了' : '数到十再去', null);
    if (decision === 'allow_count10') {
      g.count10 = { endsAt: Date.now() + 10000 };
      emit(room, 'countdown_started', ctx.guest.id, { from: 10 }, { priority: true });
    }
    return;
  }
  throw { code: 'PHASE_MISMATCH' };
};
actions['holder.confirm_go'] = (ctx) => {
  requireMember(ctx, ['holder']);
  const room = ctx.room;
  const g = requireGame(ctx, GAME_PHASES);
  if (!g.grant || g.grant.mode !== 'allow_now') throw { code: 'NO_GRANT', message: 'TA 还没有准许。' };
  if (!consumeConfirm(room, ctx.guest.id, 'holder.confirm_go', ctx.body.confirmToken)) {
    const token = issueConfirm(room, ctx.guest.id, 'holder.confirm_go');
    throw { code: 'CONFIRM_REQUIRED', message: '确定，我去了', extra: { confirmToken: token } };
  }
  settle(room, 'in_game_allowed');
};

/* ---------------- chat & danmaku */
actions['chat.send'] = (ctx) => {
  requireMember(ctx);
  if (store.isGuestMuted(ctx.guest)) throw { code: 'USER_MUTED' };
  const text = String(ctx.body.text || '').trim();
  if (!text || text.length > 200) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (filtered(text)) throw { code: 'CONTENT_FILTERED' };
  if (rateLimited('chat:' + ctx.room.code + ':' + ctx.guest.id, 20, 10000)) throw { code: 'RATE_LIMITED' };
  pushChat(ctx.room, 'chat', text, ctx.guest);
};
const QUICK_PHRASES = ['嗯，我在。', '好，听你的。', '继续。', '慢一点。', '停一下。', '我很好，别担心。'];
actions['chat.quick'] = (ctx) => {
  requireMember(ctx);
  if (store.isGuestMuted(ctx.guest)) throw { code: 'USER_MUTED' };
  let text = ctx.body.text != null ? String(ctx.body.text).trim() : '';
  if (!text && ctx.body.quickIndex != null) {
    const i = Number(ctx.body.quickIndex);
    text = QUICK_PHRASES[((i % QUICK_PHRASES.length) + QUICK_PHRASES.length) % QUICK_PHRASES.length];
  }
  if (!text || text.length > 200) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (filtered(text)) throw { code: 'CONTENT_FILTERED' };
  pushChat(ctx.room, 'quick', text, ctx.guest);
};
actions['danmaku.send'] = (ctx) => {
  const room = ctx.room;
  if (store.isGuestMuted(ctx.guest)) throw { code: 'USER_MUTED' };
  if (roleOf(room, ctx.guest.id) !== 'spectator') throw { code: 'ROLE_FORBIDDEN' };
  const text = String(ctx.body.text || '').trim();
  if (!text || text.length > 100) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (filtered(text)) throw { code: 'CONTENT_FILTERED' };
  emit(room, 'danmaku', ctx.guest.id, { body: text, sender: { nickname: ctx.guest.nickname } });
};

/* ---------------- waitlist */
actions['waitlist.open'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  if (room.members.length < 2) throw { code: 'PHASE_MISMATCH' };
  room.waitlistOpen = true;
  emit(room, 'waitlist_changed', ctx.guest.id, { queueLength: room.waitlist.length, yourPosition: null });
};
actions['waitlist.close'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  room.waitlistOpen = false;
  room.waitlist = [];
  room.waitlistOffer = null;
  emit(room, 'waitlist_changed', ctx.guest.id, { queueLength: 0, yourPosition: null });
};
actions['waitlist.join'] = (ctx) => {
  const room = ctx.room;
  if (roleOf(room, ctx.guest.id) !== 'spectator') throw { code: 'ROLE_FORBIDDEN' };
  if (!room.waitlistOpen) throw { code: 'WAITLIST_CLOSED', message: '这间房还没有开放候补。' };
  if (!room.waitlist.includes(ctx.guest.id)) room.waitlist.push(ctx.guest.id);
  ctx.extraData = { yourPosition: room.waitlist.indexOf(ctx.guest.id) + 1, queueLength: room.waitlist.length };
  emit(room, 'waitlist_changed', ctx.guest.id, { queueLength: room.waitlist.length, yourPosition: null });
};
actions['waitlist.leave'] = (ctx) => {
  const room = ctx.room;
  room.waitlist = room.waitlist.filter((x) => x !== ctx.guest.id);
  if (room.waitlistOffer && room.waitlistOffer.guestId === ctx.guest.id) {
    room.waitlistOffer = null;
    offerWaitlist(room);
  }
  emit(room, 'waitlist_changed', ctx.guest.id, { queueLength: room.waitlist.length, yourPosition: null });
};
actions['waitlist.confirm'] = (ctx) => {
  const room = ctx.room;
  const offer = room.waitlistOffer;
  if (!offer || offer.guestId !== ctx.guest.id || Date.now() > offer.expiresAt) {
    throw { code: 'CONFIRM_EXPIRED', message: '确认超时或已顺延到下一位。' };
  }
  room.waitlist = room.waitlist.filter((x) => x !== ctx.guest.id);
  room.spectators = room.spectators.filter((x) => x !== ctx.guest.id);
  room.waitlistOffer = null;
  const m = addMember(room, ctx.guest.id, offer.role);
  m.rolePref = '都可以';
  emit(room, 'member_joined', ctx.guest.id, { guestId: ctx.guest.id, role: offer.role });
  emit(room, 'waitlist_changed', ctx.guest.id, { queueLength: room.waitlist.length, yourPosition: null });
  ctx.stateSnapshot = buildSnapshot(room, ctx.guest.id);
};

/* ---------------- rematch */
actions['rematch'] = (ctx) => {
  requireMember(ctx);
  const room = ctx.room;
  const g = room.game;
  if (room.phase !== 'settled' || !g) throw { code: 'PHASE_MISMATCH' };
  const accept = !!ctx.body.accept;
  if (!accept) {
    g.rematchAccept = {};
    emit(room, 'rematch_state', ctx.guest.id, { accepts: {} });
    return;
  }
  const newMinutes = Number(ctx.body.plannedMinutes);
  if (Number.isFinite(newMinutes) && Math.round(newMinutes * 60) !== room.plannedSeconds) {
    if (newMinutes < room.durationRange.min || newMinutes > room.durationRange.max) {
      throw { code: 'DURATION_INVALID', message: '时长要落在双方能接受的范围内。', extra: { allowedRange: room.durationRange } };
    }
    room.plannedSeconds = Math.round(newMinutes * 60);
    room.phase = 'waiting';
    room.game = null;
    room.members.forEach((x) => { x.ready = false; });
    emit(room, 'rematch_state', ctx.guest.id, { accepts: {}, durationChanged: true, plannedSeconds: room.plannedSeconds });
    emit(room, 'toast', null, { text: '时长已调整为 ' + newMinutes + ' 分钟', target: 'all' });
    return;
  }
  g.rematchAccept[ctx.guest.id] = true;
  emit(room, 'rematch_state', ctx.guest.id, { accepts: g.rematchAccept });
  if (room.members.length === 2 && room.members.every((x) => g.rematchAccept[x.guestId])) {
    room.phase = 'waiting';
    room.game = null;
    room.members.forEach((x) => { x.ready = true; }); // both pre-readied -> countdown via checkReady
    emit(room, 'phase_changed', null, { phase: 'waiting' });
    checkReady(room);
  }
};

/* ---------------- voice signaling */
function voiceEmit(room, extra) {
  emit(room, 'voice_state', null, Object.assign({
    state: room.voice.state, requestedBy: room.voice.requestedBy,
    participants: room.voice.participants, publicListen: room.voice.publicListen,
  }, extra || {}));
}
actions['voice.signal'] = (ctx) => {
  const m = requireMember(ctx);
  const room = ctx.room;
  const v = room.voice;
  if (!['idle', 'connecting', 'connected'].includes(v.state)) throw { code: 'PHASE_MISMATCH' };
  const kind = ctx.body.kind;
  if (!['offer', 'answer', 'ice'].includes(kind)) throw { code: 'PARAM_OUT_OF_RANGE' };
  if ((kind === 'offer' || kind === 'answer') && !ctx.body.sdp) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (kind === 'ice' && !ctx.body.candidate) throw { code: 'PARAM_OUT_OF_RANGE' };
  if (v.state === 'idle') v.state = 'connecting';
  if (v.state === 'connecting') { v.state = 'connected'; voiceEmit(room, {}); }
  const peer = peerOf(room, ctx.guest.id);
  if (peer) {
    emit(room, 'voice_signal', ctx.guest.id,
      { kind, sdp: ctx.body.sdp || null, candidate: ctx.body.candidate || null, from: ctx.guest.id },
      { audience: peer.guestId }); // directed: never in the spectator projection
  }
};
actions['voice.mute'] = (ctx) => {
  const m = requireMember(ctx);
  const v = ctx.room.voice;
  if (!['idle', 'connecting', 'connected'].includes(v.state)) throw { code: 'PHASE_MISMATCH' };
  const p = v.participants[ctx.guest.id] || (v.participants[ctx.guest.id] = { micMuted: true, deafened: false, netQuality: null, latencyMs: null });
  p.micMuted = !!ctx.body.muted;
  if (ctx.body.netQuality != null) p.netQuality = ctx.body.netQuality;
  if (ctx.body.latencyMs != null) p.latencyMs = ctx.body.latencyMs;
  m.micState = p.micMuted ? 'muted' : 'unmuted';
  voiceEmit(ctx.room, { by: ctx.guest.id });
};
actions['voice.hangup'] = (ctx) => {
  requireMember(ctx);
  const v = ctx.room.voice;
  v.state = 'idle';
  v.requestedBy = null;
  v.participants = {};
  ctx.room.members.forEach((m) => { m.micState = 'muted'; });
  voiceEmit(ctx.room, {});
};

/* ---------------- solo mode */
const SOLO_LINES = [
  '跟着拍子，慢慢来。', '就这样，保持住。', '呼吸放稳，别乱。', '很好，继续跟着我。',
  '慢一点，感受每一拍。', '保持这个节奏，不许停。', '你做得很好，再坚持一下。', '数着拍子，一、二、一、二。',
];
actions['solo.next_line'] = (ctx) => {
  requireMember(ctx, ['solo']);
  const g = requireGame(ctx, ['playing']);
  g.soloLineIdx = (g.soloLineIdx + 1) % SOLO_LINES.length;
  g.bpm = 98 + Math.floor(Math.random() * 15);
  emit(ctx.room, 'line_sent', null, { body: SOLO_LINES[g.soloLineIdx], system: true });
  emit(ctx.room, 'tempo_changed', null, { bpm: g.bpm });
};
actions['solo.almost'] = (ctx) => {
  requireMember(ctx, ['solo']);
  requireGame(ctx, ['playing', 'sprinting']);
  enterStop(ctx.room, { seconds: 15, kind: 'solo', actor: ctx.guest.id }); // solo stop auto-recovers after 15s
};
actions['solo.held'] = (ctx) => {
  requireMember(ctx, ['solo']);
  const g = requireGame(ctx, ['stopped']);
  if (!g.heldThisStop) { g.counters.heldCount += 1; g.heldThisStop = true; }
  emit(ctx.room, 'holder_held', ctx.guest.id, { counters: g.counters });
};
actions['solo.give_up'] = (ctx) => {
  requireMember(ctx, ['solo']);
  requireGame(ctx, GAME_PHASES.concat(['paused']));
  settle(ctx.room, 'gave_up');
};

/* ---------------- sync (read-only actions) */
actions['sync.poll'] = (ctx) => {
  const room = ctx.room;
  const lastSeq = Number(ctx.body.lastSeq);
  if (!Number.isFinite(lastSeq)) throw { code: 'PARAM_OUT_OF_RANGE' };
  const role = roleOf(room, ctx.guest.id);
  let events;
  if (role) {
    events = eventsFor(room, ctx.guest.id, role, lastSeq);
  } else if (room.formerSpectators[ctx.guest.id] != null) {
    const removalSeq = room.formerSpectators[ctx.guest.id];
    if (lastSeq >= removalSeq) throw { code: 'ROOM_NOT_FOUND' };
    events = room.events.filter((ev) => ev.seq > lastSeq && ev.seq <= removalSeq && ev._aud === 'all').map(publicEvent);
  } else throw { code: 'ROLE_FORBIDDEN' };
  ctx.syncResponse = { ok: true, serverSeq: room.seq, events, state: null };
};
actions['sync.snapshot'] = (ctx) => {
  const room = ctx.room;
  if (!roleOf(room, ctx.guest.id) && room.formerSpectators[ctx.guest.id] == null) throw { code: 'ROLE_FORBIDDEN' };
  ctx.syncResponse = { ok: true, snapshot: buildSnapshot(room, ctx.guest.id), snapshotSeq: room.seq };
};

/* ---------------- dispatcher */
const WRITE_ACTIONS = new Set(Object.keys(actions).filter((a) => !a.startsWith('sync.')));

async function handleRoomAction(req, res) {
  const body = await readBody(req);
  if (!body || !body.action) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const guest = requireGuest(req, res);
  if (!guest) return;
  const action = body.action;
  const handler = actions[action];
  if (!handler) return fail(res, 'PARAM_OUT_OF_RANGE', '未知的动作：' + action);

  // room.create is REST-shaped (API doc §5.1)
  if (action === 'room.create') {
    if (!body.clientActionId) return fail(res, 'PARAM_OUT_OF_RANGE', '缺少 clientActionId。');
    const ctx = { req, res, guest, body };
    try { handler(ctx); } catch (e) { return failFromThrow(res, e); }
    return ok(res, ctx.restData || {});
  }

  const code = body.room;
  if (typeof code !== 'string' || !/^[A-Z0-9]{6}$/.test(code)) return failCode(res, 'ROOM_CODE_INVALID');
  const room = store.rooms.get(code);
  if (!room) return failCode(res, 'ROOM_NOT_FOUND');

  const ctx = { req, res, guest, body, room };
  const isWrite = WRITE_ACTIONS.has(action);
  if (isWrite) {
    if (!body.clientActionId) return fail(res, 'PARAM_OUT_OF_RANGE', '缺少 clientActionId。');
    if (room.idem.has(body.clientActionId)) {
      return sendJson(res, room.idem.get(body.clientActionId));
    }
  }
  // presence heartbeat
  const m = memberOf(room, guest.id);
  if (m) m.lastSeenAt = Date.now();

  const seqBefore = room.seq;
  try {
    handler(ctx);
  } catch (e) {
    return failFromThrow(res, e);
  }
  if (ctx.syncResponse) return sendJson(res, ctx.syncResponse);
  const role = roleOf(room, guest.id);
  const resp = {
    ok: true,
    serverSeq: room.seq,
    events: eventsFor(room, guest.id, role, seqBefore),
    state: ctx.stateSnapshot || null,
  };
  if (ctx.extraData) resp.data = ctx.extraData;
  if (isWrite && body.clientActionId) {
    room.idem.set(body.clientActionId, resp);
    if (room.idem.size > 200) room.idem.delete(room.idem.keys().next().value);
  }
  return sendJson(res, resp);
}
function failFromThrow(res, e) {
  if (e && e.code) return fail(res, e.code, e.message || ERRMSG[e.code] || '操作失败，请重试。', e.extra);
  return fail(res, 'INTERNAL', '服务端出错了，请重试。');
}

/* ==================================================================== REST endpoints */

/* ---------------- guest identity */
async function handleGuestKeep(req, res) {
  const existing = authGuest(req);
  if (existing) {
    store.ensureOfficialInUse(existing.id);
    return ok(res, {
      id: existing.id, nickname: existing.nickname, displayNo: existing.displayNo,
      adultConfirmedAt: existing.adultConfirmedAt,
      titleLevel: existing.titleLevel, titleName: store.titleForExp(existing.expTotal).name,
    });
  }
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  if (body.adultConfirmed !== true) return failCode(res, 'ADULT_REQUIRED');
  if (!validNickname(body.nickname)) return fail(res, 'NICKNAME_INVALID', '昵称不能为空、不能太长，也不能包含不合适的内容。');
  const { guest, guestKey, recoveryCode } = store.createGuest(String(body.nickname).trim());
  store.ensureOfficialInUse(guest.id);
  return ok(res, {
    id: guest.id, guestKey, recoveryCode, nickname: guest.nickname, displayNo: guest.displayNo,
    adultConfirmedAt: guest.adultConfirmedAt, titleLevel: 1, titleName: store.TITLES[0].name,
  });
}
async function handleGuestRecover(req, res) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  if (rateLimited('recover:' + req.socket.remoteAddress, 5, 60000)) return failCode(res, 'RATE_LIMITED');
  const guest = store.guestByRecovery(body.recoveryCode);
  if (!guest) return fail(res, 'RECOVERY_FAILED', '恢复码不对，或这个身份不存在。');
  const guestKey = store.rotateGuestKey(guest); // recovery rotates the key; only the hash is ever stored
  guest.lastSeenAt = Date.now();
  return ok(res, {
    id: guest.id, guestKey, nickname: guest.nickname, displayNo: guest.displayNo,
    titleLevel: guest.titleLevel, titleName: store.titleForExp(guest.expTotal).name,
  });
}

/* ---------------- pair pre-check */
function handlePair(req, res, code) {
  if (!/^[A-Z0-9]{6}$/.test(code)) return failCode(res, 'ROOM_CODE_INVALID');
  const room = store.rooms.get(code);
  if (!room || room.phase === 'dissolved') return failCode(res, 'ROOM_NOT_FOUND');
  return ok(res, {
    code, exists: true, memberCount: room.members.length,
    isPublic: room.isPublic, phase: room.phase,
  });
}

/* ---------------- public rooms / spectating lists */
function onlineCount() {
  const cutoff = Date.now() - 5 * 60000;
  return Math.max(1, db.guests.filter((g) => g.lastSeenAt > cutoff).length);
}
function handleActiveRooms(req, res, query) {
  const filter = query.get('filter') || 'all';
  const page = Math.max(1, Number(query.get('page') || 1));
  const pageSize = Math.min(50, Math.max(1, Number(query.get('pageSize') || 20)));
  const live = ['waiting', 'countdown', 'playing', 'stopped', 'sprinting', 'paused', 'awaiting_verdict'];
  let rooms = [...store.rooms.values()].filter((r) => r.isPublic && live.includes(r.phase));
  if (filter === 'playing') rooms = rooms.filter((r) => !['waiting'].includes(r.phase));
  if (filter === 'waiting') rooms = rooms.filter((r) => r.phase === 'waiting');
  if (filter === 'joinable') rooms = rooms.filter((r) => r.phase !== 'awaiting_verdict');
  const total = rooms.length;
  const pageRooms = rooms.slice((page - 1) * pageSize, page * pageSize).map((r) => {
    const host = store.guestById(r.hostUserId);
    const g = r.game;
    return {
      code: r.code,
      name: r.name || (host ? host.nickname + '的房间' : '公开房间'),
      phase: r.phase,
      bpm: g ? (r.phase === 'stopped' ? 0 : g.bpm) : 0,
      speedLabel: g ? speedLabel(g.bpm, r.phase === 'sprinting') : '',
      progress: g ? displayProgress(r) : 0,
      elapsedSeconds: g ? Math.round((Date.now() - g.startedAt) / 1000) : 0,
      spectatorCount: r.spectators.length,
      joinable: true,
    };
  });
  return ok(res, { rooms: pageRooms, total, onlineCount: onlineCount() });
}

/* ---------------- voice samples */
function handleVoiceSampleGet(req, res) {
  const intros = db.voiceIntros.slice(-50).reverse().map((v) => {
    const author = store.guestById(v.userId);
    const prof = db.profiles[v.userId];
    return {
      id: v.id, nickname: author ? author.nickname : '', displayNo: author ? author.displayNo : '',
      gender: prof ? prof.genderSelf : '不限', audioUrl: v.audioRef, durationMs: v.durationMs,
      textIntro: v.textIntro, createdAt: v.createdAt, available: v.available !== false,
    };
  });
  return ok(res, { intros });
}
async function handleVoiceSamplePost(req, res, guest) {
  if (guestMuted(req, res, guest)) return;
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  if (filtered(body.textIntro || '')) return failCode(res, 'CONTENT_FILTERED');
  db.voiceIntros = db.voiceIntros.filter((v) => v.userId !== guest.id);
  const intro = {
    id: uid('vs'), userId: guest.id, audioRef: String(body.audioRef || ''),
    durationMs: Number(body.durationMs || 0), textIntro: String(body.textIntro || ''),
    createdAt: Date.now(), available: true,
  };
  db.voiceIntros.push(intro);
  store.save();
  return ok(res, { id: intro.id });
}

/* ---------------- friend identity */
async function handleFriendIdentity(req, res, guest) {
  const body = await readBody(req);
  if (!body || !body.op) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const me = guest.id;
  const done = (state) => ok(res, { state, unreadDmCount: store.unreadDmCount(me) });
  const target = body.targetUserId || body.fromUserId;
  if (body.op === 'heart.send') {
    const t = store.guestById(body.targetUserId);
    if (!t) return fail(res, 'TARGET_NOT_FOUND', '找不到这个人。');
    if (db.blocks.some((x) => x.userId === body.targetUserId && x.blockedUserId === me)) return failCode(res, 'BLOCKED');
    if (store.areFriends(me, body.targetUserId)) return fail(res, 'ALREADY_FRIENDS', '你们已经是好友了。');
    const reverse = db.hearts.find((h) => h.fromUserId === body.targetUserId && h.toUserId === me);
    if (reverse) { reverse.state = 'accepted'; store.save(); return done('accepted'); }
    const fwd = db.hearts.find((h) => h.fromUserId === me && h.toUserId === body.targetUserId);
    if (fwd) return done(fwd.state);
    db.hearts.push({ fromUserId: me, toUserId: body.targetUserId, state: 'pending', remark: null, remarks: {}, createdAt: Date.now() });
    store.save();
    return done('pending');
  }
  if (body.op === 'heart.respond') {
    const row = db.hearts.find((h) => h.fromUserId === body.fromUserId && h.toUserId === me && h.state === 'pending');
    if (!row) return fail(res, 'TARGET_NOT_FOUND', '没有待回应的心动。');
    if (body.accept) { row.state = 'accepted'; store.save(); return done('accepted'); }
    db.hearts = db.hearts.filter((h) => h !== row);
    store.save();
    return done('none');
  }
  if (body.op === 'heart.remove') {
    db.hearts = db.hearts.filter((h) => !((h.fromUserId === me && h.toUserId === target) || (h.fromUserId === target && h.toUserId === me)));
    store.save();
    return done('none');
  }
  if (body.op === 'block.add') {
    if (!db.blocks.some((x) => x.userId === me && x.blockedUserId === target)) {
      db.blocks.push({ userId: me, blockedUserId: target, createdAt: Date.now() });
    }
    db.hearts = db.hearts.filter((h) => !((h.fromUserId === me && h.toUserId === target) || (h.fromUserId === target && h.toUserId === me)));
    store.save();
    return done('none');
  }
  if (body.op === 'block.remove') {
    db.blocks = db.blocks.filter((x) => !(x.userId === me && x.blockedUserId === target));
    store.save();
    return done('none');
  }
  if (body.op === 'remark.set') {
    const row = db.hearts.find((h) => h.state === 'accepted' &&
      ((h.fromUserId === me && h.toUserId === target) || (h.fromUserId === target && h.toUserId === me)));
    if (!row) return fail(res, 'TARGET_NOT_FOUND', '你们还不是好友。');
    row.remarks = row.remarks || {};
    row.remarks[me] = String(body.remark || '');
    store.save();
    return done('accepted');
  }
  return fail(res, 'PARAM_OUT_OF_RANGE', '未知的 op。');
}

/* ---------------- profile */
function profileView(guest) {
  const p = db.profiles[guest.id] || store.defaultProfile(guest.id);
  return Object.assign({}, p, {
    nickname: guest.nickname, displayNo: guest.displayNo,
    titleLevel: guest.titleLevel, titleName: store.titleForExp(guest.expTotal).name,
  });
}
async function handleProfileSave(req, res, guest) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const p = db.profiles[guest.id] || (db.profiles[guest.id] = store.defaultProfile(guest.id));
  if (body.genderSelf && body.genderSelf !== p.genderSelf) {
    if (Date.now() < (p.genderLockedUntil || 0)) {
      return fail(res, 'GENDER_CHANGE_COOLDOWN', '性别诚信锁定中，暂时不能修改。');
    }
    if (p.genderChangedAt && Date.now() - p.genderChangedAt < 24 * 3600000) {
      return fail(res, 'GENDER_CHANGE_COOLDOWN', '性别修改冷却中（24 小时）。');
    }
    if (!body.genderHonestConfirmed) {
      return fail(res, 'GENDER_CONFIRM_REQUIRED', '请先完成性别如实确认。');
    }
    p.genderSelf = body.genderSelf;
    p.genderChangedAt = Date.now();
  }
  const fields = ['genderSeek', 'rolePref', 'micPref', 'cardAcceptance', 'controllerStyle',
    'durationMin', 'durationMax', 'intensityCap', 'tags', 'rhythmPref', 'waitingRoomEnabled', 'preferredAddress'];
  for (const f of fields) if (body[f] !== undefined) p[f] = body[f];
  if (body.visibility) p.visibility = Object.assign({}, p.visibility, body.visibility);
  p.durationMin = Math.max(1, Math.min(120, Number(p.durationMin) || 10));
  p.durationMax = Math.max(p.durationMin, Math.min(120, Number(p.durationMax) || 30));
  p.intensityCap = Math.max(0, Math.min(5, Number(p.intensityCap) || 0));
  p.saved = true;
  store.save();
  return ok(res, { profile: profileView(guest) });
}
async function handlePreferences(req, res, guest) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const p = db.profiles[guest.id] || (db.profiles[guest.id] = store.defaultProfile(guest.id));
  if (body.nickname != null) {
    if (!validNickname(body.nickname)) return fail(res, 'NICKNAME_INVALID', '昵称不合法。');
    guest.nickname = String(body.nickname).trim();
  }
  if (body.visibility) p.visibility = Object.assign({}, p.visibility, body.visibility);
  if (body.preferences) p.preferences = Object.assign({}, p.preferences, body.preferences);
  store.save();
  return ok(res, { profile: profileView(guest) });
}
function handleProfileMe(req, res, guest) {
  const myGames = db.games.filter((g) => g.controllerId === guest.id || g.holderId === guest.id);
  const asHolder = db.games.filter((g) => g.holderId === guest.id && g.controllerId !== guest.id);
  const held = asHolder.reduce((s, g) => s + g.heldCount, 0);
  const stops = asHolder.reduce((s, g) => s + g.stopCount, 0);
  const today = new Date().toISOString().slice(0, 10);
  const gamesToday = myGames.filter((g) => new Date(g.endedAt).toISOString().slice(0, 10) === today).length;
  return ok(res, {
    guest: { nickname: guest.nickname, displayNo: guest.displayNo, titleLevel: guest.titleLevel, titleName: store.titleForExp(guest.expTotal).name },
    growth: { expTotal: guest.expTotal, totalGames: guest.totalGames, totalSeconds: guest.totalSeconds, streakDays: guest.streakDays },
    stats: { games: myGames.length, heldRate: stops > 0 ? Math.round((held / stops) * 100) / 100 : null },
    todayChallenge: { key: 'play_1', name: '完成一局', progress: gamesToday, target: 1, done: gamesToday >= 1 },
    friendsCount: db.hearts.filter((h) => h.state === 'accepted' && (h.fromUserId === guest.id || h.toUserId === guest.id)).length,
    unreadDmCount: store.unreadDmCount(guest.id),
    recentMatches: db.matchRecords.filter((r) => r.userId === guest.id).slice(-5).reverse(),
    profile: profileView(guest),
  });
}
async function handleBoundaryReview(req, res, guest) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const game = db.games.find((g) => g.id === body.gameId);
  if (!game) return fail(res, 'PARAM_OUT_OF_RANGE', '找不到这一局。');
  if (game.holderId !== guest.id) return failCode(res, 'ROLE_FORBIDDEN');
  if (!['很尊重我的边界', '还可以', '越界了'].includes(body.review)) return failCode(res, 'PARAM_OUT_OF_RANGE');
  game.boundaryReview = body.review;
  store.save();
  return ok(res, { recorded: true });
}

/* ---------------- decks (cards + lines) */
/** A deck only counts as content when it holds at least one item. */
function deckUsable(deck) { return !!deck && Array.isArray(deck.items) && deck.items.length > 0; }
/** Who may open / set a deck in use: its owner, official content, or published + approved. */
function deckAccessible(deck, viewerId) {
  if (!deck) return false;
  if (deck.ownerId === viewerId || deck.ownerId === 'official') return true;
  return deck.status === 'published' && (deck.reviewStatus || 'approved') === 'approved';
}
/**
 * Decks that actually feed the in-game panels (card.send / line.send and the panel lists).
 * Own decks come first; the official deck follows as long as nothing opts out of it.
 */
function effectiveInUseDecks(guestId, type, zone) {
  const own = [];
  for (const rel of db.userDecks) {
    if (rel.userId !== guestId || rel.relation !== 'in_use') continue;
    const deck = db.decks.find((d) => d.id === rel.deckId && d.type === type);
    if (!deckUsable(deck) || !deckAccessible(deck, guestId)) continue;
    if (deck.ownerId === 'official' && !deck.presetDeck) continue;
    if (type === 'line' && rel.zone !== zone) continue;
    own.push({ deck, source: rel.source });
  }
  const official = db.decks.filter((d) => d.ownerId === 'official' && !d.presetDeck && d.type === type && deckUsable(d));
  // cards: official cards follow the user's own deck unless every in-use deck opts out;
  // lines: the official set is the default for any zone without a set of the user's own.
  const follow = (type === 'card' || type === 'reply') ? (!own.length || own.some((o) => o.deck.alsoOfficial !== false)) : !own.length;
  return own.concat(follow ? official.map((deck) => ({ deck, source: 'official' })) : []);
}
function deckView(deck, viewerId) {
  const owner = store.guestById(deck.ownerId);
  const official = deck.ownerId === 'official';
  const mine = deck.ownerId === viewerId;
  const rels = db.userDecks.filter((r) => r.userId === viewerId && r.deckId === deck.id);
  const inUseZones = rels.filter((r) => r.relation === 'in_use').map((r) => r.zone).filter(Boolean);
  const categoryCounts = {};
  for (const item of deck.items) {
    const key = deck.type === 'line' ? (item.zone || '说停用') : item.category;
    categoryCounts[key] = (categoryCounts[key] || 0) + 1;
  }
  return {
    id: deck.id, type: deck.type, ownerId: deck.ownerId,
    ownerNickname: official ? '官方' : owner ? owner.nickname : '',
    authorName: official ? (deck.signature || '官方') : deck.signature || (mine && owner ? owner.nickname : (mine ? '' : '匿名玩家')),
    isMine: mine, isOfficial: official, isPreset: !!deck.presetDeck,
    name: deck.name, tags: deck.tags, signature: deck.signature,
    shareCode: deck.ownerId === viewerId || deck.status === 'published' ? deck.shareCode : null,
    status: deck.status, reviewStatus: deck.reviewStatus || 'approved', likeCount: deck.likeCount, importCount: deck.importCount,
    itemCount: deck.items.length, categoryCounts,
    usable: deckUsable(deck) && deckAccessible(deck, viewerId),
    alsoOfficial: (deck.type === 'card' || deck.type === 'reply') && deck.alsoOfficial !== false,
    relation: rels.some((r) => r.relation === 'in_use') ? 'in_use' : rels.length ? 'collected' : null,
    source: rels.length ? rels[0].source : null,
    inUse: rels.some((r) => r.relation === 'in_use'), inUseZones,
    liked: deck.likedBy.includes(viewerId),
    createdAt: deck.createdAt, updatedAt: deck.updatedAt,
  };
}
function deckDetail(deck, viewerId) {
  return Object.assign(deckView(deck, viewerId), { items: deck.items });
}
function handleDecksList(req, res, guest, query) {
  const type = ['line', 'reply'].includes(query.get('type')) ? query.get('type') : 'card';
  const sort = query.get('sort') || 'hot';
  const tag = query.get('tag');
  const q = String(query.get('q') || '').trim().toLowerCase();
  const viewer = guest.id;
  const savedByViewer = (d) => db.userDecks.some((r) => r.userId === viewer && r.deckId === d.id);
  if (query.get('inUse') === '1') {
    // exactly what the in-game panels draw from; items included so panels need no extra round trip
    return ok(res, { decks: effectiveInUseDecks(viewer, type, query.get('zone')).map((e) => deckDetail(e.deck, viewer)) });
  }
  let list;
  if (query.get('mine') === '1' || sort === 'mine') {
    list = db.decks.filter((d) => d.type === type && d.ownerId === viewer);
  } else if (query.get('collected') === '1') {
    list = db.decks.filter((d) => d.type === type && d.ownerId !== viewer && deckUsable(d) && deckAccessible(d, viewer) && savedByViewer(d));
  } else {
    // public square: published, approved and non-empty decks; the viewer's own decks stay visible to them
    list = db.decks.filter((d) => d.type === type && deckUsable(d) && (d.ownerId === viewer || deckAccessible(d, viewer)));
  }
  if (tag) list = list.filter((d) => d.tags.includes(tag));
  if (q) list = list.filter((d) => String(d.name || '').toLowerCase().includes(q) || d.tags.some((t) => String(t).toLowerCase().includes(q)) || d.items.some((it) => String(it.body || '').toLowerCase().includes(q)));
  if (sort === 'new') list.sort((a, b) => b.createdAt - a.createdAt);
  else if (sort === 'hot') list.sort((a, b) => b.likeCount + b.importCount - (a.likeCount + a.importCount));
  else list.sort((a, b) => b.updatedAt - a.updatedAt);
  return ok(res, { decks: list.map((d) => deckView(d, viewer)) });
}
async function handleDeckSave(req, res, guest) {
  if (guestMuted(req, res, guest)) return;
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const type = ['line', 'reply'].includes(body.type) ? body.type : 'card';
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length > 30) return fail(res, 'DECK_TOO_LARGE', '每套最多 30 条。');
  const OPENNESS = ['不用', '凶一点的话', '羞耻任务', '一点点疼', '会震动的玩具', '可以放进去的玩具', '吸的玩具', '只给女生'];
  const cleanItems = [];
  for (const raw of items) {
    const text = String(raw.body || '').trim();
    if (!text || text.length > 48) return fail(res, 'PARAM_OUT_OF_RANGE', '每条内容要在 1–48 字之间。');
    if (filtered(text)) return failCode(res, 'CONTENT_FILTERED');
    if (type === 'card') {
      if (!['继续', '慢一点', '停', '随时'].includes(raw.category)) return fail(res, 'PARAM_OUT_OF_RANGE', '卡片分类不对。');
      cleanItems.push({ id: raw.id || uid('card'), category: raw.category, body: text, opennessReq: OPENNESS.includes(raw.opennessReq) ? raw.opennessReq : '不用', sortOrder: cleanItems.length });
    } else if (type === 'reply') {
      if (!['回应', '求饶', '表态', '撒个娇', '状态', '继续', '慢一点', '停', '随时'].includes(raw.category)) return fail(res, 'PARAM_OUT_OF_RANGE', '回应卡分类不对。');
      cleanItems.push({ id: raw.id || uid('reply'), category: raw.category, body: text, audience: 'holder', sortOrder: cleanItems.length });
    } else {
      if (!['说停用', '忍住用'].includes(raw.zone)) return fail(res, 'PARAM_OUT_OF_RANGE', '句集分区不对。');
      cleanItems.push({ id: raw.id || uid('line'), zone: raw.zone, category: String(raw.category || '撩一下'), body: text, sortOrder: cleanItems.length });
    }
  }
  // a deck is only a deck when it holds content: never create or keep an empty one
  if (!cleanItems.length) return fail(res, 'DECK_EMPTY', type === 'line' ? '句集至少要有 1 句，整套删除请用「删除句集」。' : '卡组至少要有 1 张卡片，整组删除请用「删除卡组」。');
  let deck = body.id ? db.decks.find((d) => d.id === body.id && d.ownerId === guest.id) : null;
  if (body.id && !deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
  if (!deck) {
    deck = {
      id: uid('deck'), type, ownerId: guest.id, name: '', tags: [], signature: null,
      shareCode: randomCode(6), status: 'draft', likeCount: 0, importCount: 0, likedBy: [],
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      alsoOfficial: true, items: [], createdAt: Date.now(), updatedAt: Date.now(),
    };
    db.decks.push(deck);
    // new card decks become in_use automatically (spec §8.1); line sets do not
    db.userDecks.push({ userId: guest.id, deckId: deck.id, relation: type === 'line' ? 'collected' : 'in_use', source: 'created', zone: null });
  }
  deck.name = String(body.name || deck.name || '未命名').slice(0, 30);
  if (Array.isArray(body.tags)) deck.tags = body.tags.slice(0, 3).map(String);
  if (body.signature !== undefined) deck.signature = body.signature ? String(body.signature).slice(0, 20) : null;
  if (type !== 'line' && typeof body.alsoOfficial === 'boolean') deck.alsoOfficial = body.alsoOfficial;
  deck.items = cleanItems;
  deck.updatedAt = Date.now();
  store.save();
  return ok(res, { deck: deckDetail(deck, guest.id) });
}
function deckByIdForOwner(id, guest) {
  return db.decks.find((d) => d.id === id && d.ownerId === guest.id) || null;
}
async function handleDeckAction(req, res, guest, id, action) {
  const body = await readBody(req) || {};
  if (action === 'publish' || action === 'withdraw') {
    if (action === 'publish' && guestMuted(req, res, guest)) return;
    const deck = deckByIdForOwner(id, guest);
    if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    if (action === 'publish') {
      const min = deck.type === 'card' ? 3 : 5;
      if (deck.items.length < min) return fail(res, 'DECK_TOO_SMALL', '发布门槛：指令卡至少 3 张、句集至少 5 句。');
      deck.status = 'published';
      if (deck.reviewStatus !== 'rejected') deck.reviewStatus = 'pending';
    } else deck.status = 'withdrawn';
    deck.updatedAt = Date.now();
    store.save();
    return ok(res, { deck: deckDetail(deck, guest.id) });
  }
  if (action === 'use') {
    const deck = db.decks.find((d) => d.id === id);
    if (!deck || !deckAccessible(deck, guest.id)) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    if (!deckUsable(deck)) return fail(res, 'DECK_EMPTY', '这套还是空的，先加几条内容再用。');
    if (deck.type === 'card' || deck.type === 'reply') {
      for (const r of db.userDecks) {
        if (r.userId === guest.id && r.relation === 'in_use') {
          const other = db.decks.find((d) => d.id === r.deckId);
          if (other && other.type === deck.type) r.relation = 'collected';
        }
      }
      upsertUserDeck(guest.id, id, 'in_use', null);
    } else {
      const zone = body.zone;
      if (!['说停用', '忍住用'].includes(zone)) return fail(res, 'PARAM_OUT_OF_RANGE', '句集要按分区设置在用套。');
      for (const r of db.userDecks) {
        if (r.userId === guest.id && r.relation === 'in_use' && r.zone === zone) {
          const other = db.decks.find((d) => d.id === r.deckId);
          if (other && other.type === 'line') r.relation = 'collected';
        }
      }
      upsertUserDeck(guest.id, id, 'in_use', zone);
    }
    store.save();
    return ok(res, { deck: deckDetail(deck, guest.id) });
  }
  if (action === 'unuse') {
    const deck = db.decks.find((d) => d.id === id);
    if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    if (deck.ownerId === 'official' && !deck.presetDeck) return fail(res, 'PARAM_OUT_OF_RANGE', '官方内容是默认兜底，不能停用。');
    let changed = false;
    for (const r of db.userDecks) {
      if (r.userId === guest.id && r.deckId === id && r.relation === 'in_use') { r.relation = 'collected'; changed = true; }
    }
    if (!changed) return fail(res, 'PARAM_OUT_OF_RANGE', '这套本来就不在用。');
    store.save();
    return ok(res, { deck: deckDetail(deck, guest.id) });
  }
  if (action === 'delete') {
    if (!deckByIdForOwner(id, guest)) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    store.deleteDeck(id);
    return ok(res, { deleted: true, id });
  }
  if (action === 'collect') {
    const deck = db.decks.find((d) => d.id === id);
    if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    const rel = db.userDecks.find((r) => r.userId === guest.id && r.deckId === id && (r.zone == null));
    if (rel && rel.relation === 'collected') {
      db.userDecks = db.userDecks.filter((r) => r !== rel);
    } else if (!rel) {
      db.userDecks.push({ userId: guest.id, deckId: id, relation: 'collected', source: deck.ownerId === guest.id ? 'created' : 'official', zone: null });
    }
    store.save();
    return ok(res, { deck: deckView(deck, guest.id) });
  }
  if (action === 'like') {
    const deck = db.decks.find((d) => d.id === id);
    if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    const i = deck.likedBy.indexOf(guest.id);
    if (i >= 0) deck.likedBy.splice(i, 1); else deck.likedBy.push(guest.id);
    deck.likeCount = deck.likedBy.length;
    store.save();
    return ok(res, { deck: deckView(deck, guest.id) });
  }
  if (action === 'report') {
    const deck = db.decks.find((d) => d.id === id);
    if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
    db.reports.push({ id: uid('rp'), reporterId: guest.id, targetUserId: deck.ownerId, deckId: id, roomCode: null, gameId: null, reason: String(body.reason || ''), status: 'pending', handlerId: null, conclusion: '', handledAt: 0, createdAt: Date.now() });
    deck.reportCount = (Number(deck.reportCount) || 0) + 1;
    store.save();
    return ok(res, { received: true });
  }
  return fail(res, 'PARAM_OUT_OF_RANGE', '未知的套组操作。');
}
function upsertUserDeck(userId, deckId, relation, zone) {
  const rel = db.userDecks.find((r) => r.userId === userId && r.deckId === deckId && (r.zone || null) === (zone || null));
  if (rel) rel.relation = relation;
  else db.userDecks.push({ userId, deckId, relation, source: 'created', zone: zone || null });
}
async function handleDeckImport(req, res, guest) {
  const body = await readBody(req);
  if (!body || !body.shareCode) return fail(res, 'PARAM_OUT_OF_RANGE', '请提供分享码。');
  const src = db.decks.find((d) => d.shareCode === String(body.shareCode).toUpperCase() && d.status === 'published');
  if (!src || src.ownerId === guest.id || (src.reviewStatus || 'approved') !== 'approved') return fail(res, 'SHARE_CODE_NOT_FOUND', '找不到这个分享码对应的套组。');
  if (!body.confirm) return ok(res, { preview: deckDetail(src, guest.id) });
  const copy = {
    id: uid('deck'), type: src.type, ownerId: guest.id, name: src.name, tags: src.tags.slice(),
    signature: src.signature, shareCode: randomCode(6), status: 'draft',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [],
    items: src.items.map((it) => Object.assign({}, it, { id: uid(src.type === 'card' ? 'card' : 'line') })),
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  db.decks.push(copy);
  src.importCount += 1;
  db.userDecks.push({ userId: guest.id, deckId: copy.id, relation: body.useNow ? 'in_use' : 'collected', source: 'imported_code', zone: null });
  if (src.type === 'line' && body.useNow) {
    // imported line sets apply to both zones when set in use via import shortcut
    db.userDecks.push({ userId: guest.id, deckId: copy.id, relation: 'in_use', source: 'imported_code', zone: '说停用' });
    db.userDecks.push({ userId: guest.id, deckId: copy.id, relation: 'in_use', source: 'imported_code', zone: '忍住用' });
  }
  store.save();
  return ok(res, { deck: deckDetail(copy, guest.id) });
}

/* ---------------- DM */
function handleDmConversations(req, res, guest) {
  const byPair = new Map();
  for (const m of db.dms) {
    if (!m.pairKey.split(':').includes(guest.id)) continue;
    if (!byPair.has(m.pairKey)) byPair.set(m.pairKey, []);
    byPair.get(m.pairKey).push(m);
  }
  const conversations = [];
  for (const [pairKey, msgs] of byPair) {
    const partnerId = pairKey.split(':').find((x) => x !== guest.id);
    const partner = store.guestById(partnerId);
    const last = msgs[msgs.length - 1];
    conversations.push({
      pairKey, partnerId,
      partner: partner ? { nickname: partner.nickname, displayNo: partner.displayNo } : null,
      lastMessage: last ? { body: last.body, at: last.createdAt, fromMe: last.senderId === guest.id } : null,
      unread: msgs.filter((m) => m.senderId !== guest.id && m.readAt == null).length,
    });
  }
  conversations.sort((a, b) => (b.lastMessage ? b.lastMessage.at : 0) - (a.lastMessage ? a.lastMessage.at : 0));
  return ok(res, { conversations, unreadDmCount: store.unreadDmCount(guest.id) });
}
function handleDmMessages(req, res, guest, pairKey, query) {
  const parts = pairKey.split(':');
  if (!parts.includes(guest.id) || parts.length !== 2) return failCode(res, 'ROLE_FORBIDDEN');
  const limit = Math.min(200, Math.max(1, Number(query.get('limit') || 50)));
  const msgs = db.dms.filter((m) => m.pairKey === pairKey);
  // reading clears this conversation's unread badge for the reader (no read receipts to sender)
  let changed = false;
  for (const m of msgs) if (m.senderId !== guest.id && m.readAt == null) { m.readAt = Date.now(); changed = true; }
  if (changed) store.save();
  return ok(res, { messages: msgs.slice(-limit) });
}
async function handleDmSend(req, res, guest, pairKey) {
  if (guestMuted(req, res, guest)) return;
  const parts = pairKey.split(':');
  if (!parts.includes(guest.id) || parts.length !== 2) return failCode(res, 'ROLE_FORBIDDEN');
  const partnerId = parts.find((x) => x !== guest.id);
  if (store.isBlockedEitherWay(guest.id, partnerId)) return failCode(res, 'BLOCKED');
  if (!store.areFriends(guest.id, partnerId)) return failCode(res, 'NOT_FRIENDS');
  const body = await readBody(req);
  const text = body && String(body.text || '').trim();
  if (!text || text.length > 1000) return fail(res, 'PARAM_OUT_OF_RANGE', '消息不能为空，也不能太长。');
  if (filtered(text)) return failCode(res, 'CONTENT_FILTERED');
  if (rateLimited('dm:' + guest.id, 30, 60000)) return failCode(res, 'RATE_LIMITED');
  const msg = { id: uid('dm'), pairKey, senderId: guest.id, body: text, createdAt: Date.now(), readAt: null };
  db.dms.push(msg);
  store.save();
  return ok(res, { message: msg });
}

/* ---------------- invites */
async function handleInviteCreate(req, res, guest) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const target = store.guestById(body.targetUserId);
  if (!target) return fail(res, 'TARGET_NOT_FOUND', '找不到这个人。');
  if (store.isBlockedEitherWay(guest.id, target.id)) return failCode(res, 'BLOCKED');
  const prof = db.profiles[guest.id] || store.defaultProfile(guest.id);
  const planned = Math.min(prof.durationMax, Math.max(prof.durationMin, 10));
  const room = createRoom({
    hostUserId: guest.id, mode: 'duo',
    durationMin: prof.durationMin, durationMax: prof.durationMax, plannedSeconds: planned * 60,
  });
  room.hostRolePref = normRolePref(prof.rolePref);
  const m = addMember(room, guest.id, normRolePref(prof.rolePref) === '说停' ? 'controller' : normRolePref(prof.rolePref) === '忍住' ? 'holder' : null);
  m.rolePref = normRolePref(prof.rolePref);
  emit(room, 'member_joined', guest.id, { guestId: guest.id, role: m.role });
  const invite = {
    id: uid('inv'), fromUserId: guest.id, toUserId: target.id, roomCode: room.code,
    roleOffer: body.roleOffer === 'controller' ? 'holder' : body.roleOffer === 'holder' ? 'controller' : 'holder', /* roleOffer 传的是邀请人自己的偏好，存给被邀请者的是对方角色 */
    status: 'pending', createdAt: Date.now(),
  };
  db.invites.push(invite);
  const recent = db.invites.filter((i) => i.fromUserId === guest.id && i.toUserId === target.id && Date.now() - i.createdAt < 3600000).length;
  store.save();
  return ok(res, { inviteId: invite.id, roomCode: room.code, suggestMute: recent >= 3 });
}
function handleInviteList(req, res, guest) {
  const inbox = db.invites.filter((i) => i.toUserId === guest.id).slice(-50).reverse().map((i) => {
    const from = store.guestById(i.fromUserId);
    return Object.assign({}, i, { fromNickname: from ? from.nickname : '', fromDisplayNo: from ? from.displayNo : '' });
  });
  return ok(res, { invites: inbox });
}
async function handleInviteRespond(req, res, guest, id) {
  const body = await readBody(req) || {};
  const invite = db.invites.find((i) => i.id === id && i.toUserId === guest.id);
  if (!invite) return fail(res, 'TARGET_NOT_FOUND', '找不到这个邀请。');
  if (body.dismiss) { invite.status = 'dismissed'; store.save(); return ok(res, { status: 'dismissed' }); }
  if (!body.accept) { invite.status = 'declined'; store.save(); return ok(res, { status: 'declined' }); }
  const room = store.rooms.get(invite.roomCode);
  if (!room || room.phase !== 'waiting' || room.members.length >= 2) {
    invite.status = 'withdrawn';
    store.save();
    return failCode(res, 'ROOM_NOT_FOUND');
  }
  const prof = db.profiles[guest.id] || store.defaultProfile(guest.id);
  const interMin = Math.max(room.durationRange.min, prof.durationMin);
  const interMax = Math.min(room.durationRange.max, prof.durationMax);
  if (interMin > interMax) return failCode(res, 'DURATION_NO_OVERLAP');
  room.plannedSeconds = Math.round(Math.min(interMax, Math.max(interMin, room.plannedSeconds / 60)) * 60);
  room.durationRange = { min: interMin, max: interMax };
  const host = room.members[0];
  if (host) host.role = invite.roleOffer === 'controller' ? 'holder' : 'controller';
  const m = addMember(room, guest.id, invite.roleOffer);
  m.rolePref = invite.roleOffer === 'controller' ? '说停' : '忍住';
  invite.status = 'accepted';
  emit(room, 'member_joined', guest.id, { guestId: guest.id, role: invite.roleOffer });
  store.save();
  return ok(res, { roomCode: room.code, snapshot: buildSnapshot(room, guest.id) });
}

/* ---------------- matching */
function matchCompatible(aProf, bProf, aId, bId) {
  if (store.isBlockedEitherWay(aId, bId)) return false;
  const seekOk = (seek, self) => seek === '不限' || self === '不限' || seek === self;
  if (!seekOk(aProf.genderSeek, bProf.genderSelf) || !seekOk(bProf.genderSeek, aProf.genderSelf)) return false;
  if (Math.max(aProf.durationMin, bProf.durationMin) > Math.min(aProf.durationMax, bProf.durationMax)) return false;
  const a = normRolePref(aProf.rolePref), b = normRolePref(bProf.rolePref);
  if (a !== '都可以' && b !== '都可以' && a === b) return false;
  return true;
}
async function handleMatchEnter(req, res, guest) {
  const body = await readBody(req) || {};
  const prof = Object.assign({}, db.profiles[guest.id] || store.defaultProfile(guest.id));
  if (body.rolePref !== undefined) prof.rolePref = normRolePref(body.rolePref);
  else prof.rolePref = normRolePref(prof.rolePref);
  if (store.matchPool.some((e) => e.guestId === guest.id)) {
    return ok(res, { matched: false, waitingCount: store.matchPool.length });
  }
  for (let i = 0; i < store.matchPool.length; i++) {
    const cand = store.matchPool[i];
    if (cand.guestId === guest.id) continue;
    const candGuest = store.guestById(cand.guestId);
    if (!candGuest) continue;
    if (!matchCompatible(cand.profile, prof, cand.guestId, guest.id)) continue;
    store.matchPool.splice(i, 1);
    const interMin = Math.max(cand.profile.durationMin, prof.durationMin);
    const interMax = Math.min(cand.profile.durationMax, prof.durationMax);
    const room = createRoom({
      hostUserId: cand.guestId, mode: 'match',
      durationMin: interMin, durationMax: interMax, plannedSeconds: 600, // matched games are fixed at 10 minutes
    });
    const [candRole, myRole] = assignRoles(cand.profile.rolePref, prof.rolePref);
    const m1 = addMember(room, cand.guestId, candRole); m1.rolePref = cand.profile.rolePref;
    const m2 = addMember(room, guest.id, myRole); m2.rolePref = prof.rolePref;
    emit(room, 'member_joined', cand.guestId, { guestId: cand.guestId, role: candRole });
    emit(room, 'member_joined', guest.id, { guestId: guest.id, role: myRole });
    return ok(res, {
      matched: true, roomCode: room.code, yourRole: myRole, plannedSeconds: 600,
      partner: { nickname: candGuest.nickname, displayNo: candGuest.displayNo, gender: cand.profile.genderSelf, line: cand.profile.preferredAddress || '' },
      partnerAccepts: { durationRange: { min: cand.profile.durationMin, max: cand.profile.durationMax }, intensityCap: cand.profile.intensityCap, micPref: cand.profile.micPref },
    });
  }
  store.matchPool.push({ guestId: guest.id, enteredAt: Date.now(), profile: JSON.parse(JSON.stringify(prof)) });
  return ok(res, { matched: false, waitingCount: store.matchPool.length });
}
function handleMatchLeave(req, res, guest) {
  const idx = store.matchPool.findIndex((e) => e.guestId === guest.id);
  if (idx >= 0) store.matchPool.splice(idx, 1);
  for (const room of store.rooms.values()) {
    if (room.mode === 'match' && room.phase === 'waiting' && memberOf(room, guest.id)) dissolve(room, 'peer_left');
  }
  return ok(res, { left: true });
}
function handleMatchStatus(req, res, guest) {
  const inPool = store.matchPool.some((e) => e.guestId === guest.id);
  for (const room of store.rooms.values()) {
    if (room.mode === 'match' && room.phase !== 'dissolved' && memberOf(room, guest.id)) {
      return ok(res, { inPool: false, matched: true, roomCode: room.code, phase: room.phase, waitingCount: store.matchPool.length });
    }
  }
  const releasedAt = poolReleased.get(guest.id);
  return ok(res, {
    inPool, matched: false, waitingCount: store.matchPool.length,
    released: !inPool && releasedAt && Date.now() - releasedAt < 5 * 60000 ? true : false,
  });
}

/* ---------------- lobby people */
const lobbyShouts = [];
async function handleLobbyShout(req, res, guest) {
  if (guestMuted(req, res, guest)) return;
  const body = await readBody(req);
  const text = String((body && body.text) || '').trim();
  if (!text || text.length > 100) return fail(res, 'PARAM_OUT_OF_RANGE', '喊话内容要在 1–100 字之间。');
  if (filtered(text)) return failCode(res, 'CONTENT_FILTERED');
  lobbyShouts.push({ id: uid('sh'), guestId: guest.id, nickname: guest.nickname, text, at: Date.now() });
  if (lobbyShouts.length > 50) lobbyShouts.splice(0, lobbyShouts.length - 50);
  return ok(res, { received: true, shouts: lobbyShouts.slice(-20) });
}
function handleLobbyPeople(req, res, guest, query) {
  const gender = query.get('gender');
  const onlineOnly = query.get('onlineOnly') === '1';
  const joinableOnly = query.get('joinableOnly') === '1';
  const sort = query.get('sort') || 'newest';
  const page = Math.max(1, Number(query.get('page') || 1));
  const pageSize = Math.min(50, Math.max(1, Number(query.get('pageSize') || 20)));
  const cutoff = Date.now() - 30 * 60000;
  let people = db.guests
    .filter((g) => g.id !== guest.id && g.lastSeenAt > cutoff && !store.isBlockedEitherWay(guest.id, g.id))
    .map((g) => ({ guest: g, profile: db.profiles[g.id] || store.defaultProfile(g.id) }));
  if (gender) people = people.filter((x) => x.profile.genderSelf === gender);
  if (onlineOnly) people = people.filter((x) => Date.now() - x.guest.lastSeenAt < 5 * 60000);
  if (joinableOnly) people = people.filter((x) => x.profile.waitingRoomEnabled);
  if (sort === 'fastest') people.sort((a, b) => a.profile.durationMin - b.profile.durationMin);
  else if (sort === 'longest') people.sort((a, b) => b.profile.durationMax - a.profile.durationMax);
  else if (sort === 'intensity') people.sort((a, b) => a.profile.intensityCap - b.profile.intensityCap);
  else people.sort((a, b) => b.guest.lastSeenAt - a.guest.lastSeenAt);
  const total = people.length;
  const cards = people.slice((page - 1) * pageSize, page * pageSize).map((x) => ({
    userId: x.guest.id, nickname: x.guest.nickname, displayNo: x.guest.displayNo,
    gender: x.profile.genderSelf, online: Date.now() - x.guest.lastSeenAt < 5 * 60000,
    rolePref: x.profile.rolePref, durationMin: x.profile.durationMin, durationMax: x.profile.durationMax,
    intensityCap: x.profile.intensityCap, line: x.profile.preferredAddress || '',
    titleName: store.titleForExp(x.guest.expTotal).name,
  }));
  return ok(res, { people: cards, total, onlineCount: onlineCount() });
}

/* ==================================================================== admin auth & helpers */

const ALL_PERMISSIONS = [
  'config.view', 'config.edit', 'config.publish', 'content.review',
  'users.view', 'users.sanction', 'stats.view', 'system.settings', 'audit.view',
];
const ROLE_PERMISSIONS = {
  super_admin: ALL_PERMISSIONS.slice(),
  content_operator: ['config.view', 'config.edit', 'config.publish', 'content.review', 'stats.view'],
  reviewer: ['config.view', 'content.review', 'users.view', 'stats.view', 'audit.view'],
};
/** token -> { adminId, expiresAt }. In-memory only; never persisted. */
const adminSessions = new Map();
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000;

function permissionsFor(role) { return (ROLE_PERMISSIONS[role] || []).slice(); }
function adminToken(req) {
  const auth = String(req.headers['authorization'] || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-admin-token'] || '').trim();
}
function sessionAdmin(req) {
  const token = adminToken(req);
  if (!token) return null;
  const s = adminSessions.get(token);
  if (!s) return null;
  if (s.expiresAt <= Date.now()) { adminSessions.delete(token); return null; }
  const admin = store.findAdminById(s.adminId);
  if (!admin || admin.status !== 'active') return null;
  return { admin, token, permissions: permissionsFor(admin.role) };
}
/** Returns the session context or null (and sends the error response). */
function requireAdmin(req, res, permission) {
  const ctx = sessionAdmin(req);
  if (!ctx) { failCode(res, 'UNAUTHORIZED'); return null; }
  if (permission && !ctx.permissions.includes(permission)) { failCode(res, 'FORBIDDEN'); return null; }
  return ctx;
}
function adminAudit(req, admin, action, targetType, targetId, before, after) {
  store.audit({
    adminId: admin.id, adminUsername: admin.username, action,
    targetType: targetType || null, targetId: targetId || null,
    before: before == null ? null : brief(before),
    after: after == null ? null : brief(after),
    ip: String(req.socket && req.socket.remoteAddress || ''),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
}
/** Keep audit snapshots small: drop long arrays / hashes. */
function brief(obj) {
  if (obj == null || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/hash|salt|key|password|recovery/i.test(k)) continue;
    if (Array.isArray(v)) out[k] = '[array:' + v.length + ']';
    else if (v && typeof v === 'object') out[k] = brief(v);
    else out[k] = typeof v === 'string' ? v.slice(0, 120) : v;
  }
  return out;
}
/** Recursively collect admin-written text fields; skip schema/technical keys. */
function collectTexts(obj, out) {
  if (!out) out = [];
  if (!obj || typeof obj !== 'object') return out;
  /* sprint: 管理员冲刺环绕文案豁免敏感词过滤（成人站，管理员明确配置的羞辱短语） */
  const skipKeys = { sensitive: 1, rules: 1, titles: 1, id: 1, styleId: 1, mode: 1, sprint: 1,
    officialCards: 1, officialLines: 1, officialReplies: 1,
    status: 1, type: 1, zone: 1, category: 1, opennessReq: 1, publishedAt: 1,
    startsAt: 1, endsAt: 1, weight: 1, level: 1, exp: 1, version: 1,
    publishedVersion: 1, createdAt: 1, updatedAt: 1, durationMs: 1, sortOrder: 1 };
  for (const [k, v] of Object.entries(obj)) {
    if (skipKeys[k]) continue;
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object') collectTexts(v, out);
  }
  return out;
}
function configFiltered(config) {
  return collectTexts(config).some((t) => filtered(t));
}
function queryOf(req) { return new URL(req.url, 'http://localhost').searchParams; }
function paging(query, defSize, maxSize) {
  const page = Math.max(1, Number(query.get('page') || 1) || 1);
  const pageSize = Math.min(maxSize || 100, Math.max(1, Number(query.get('pageSize') || defSize || 20) || defSize || 20));
  return { page, pageSize };
}
function csvCell(v) {
  const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return '"' + s.replace(/"/g, '""') + '"';
}
function toCsv(rows, fields) {
  const head = fields.map((f) => csvCell(f)).join(',');
  const body = rows.map((r) => fields.map((f) => csvCell(r[f])).join(',')).join('\r\n');
  return '\uFEFF' + head + '\r\n' + body;
}
function adminUserView(g) {
  return {
    id: g.id, nickname: g.nickname, displayNo: g.displayNo,
    status: g.status || 'active', banUntil: g.banUntil || 0,
    muteUntil: g.muteUntil || 0, sanctionReason: g.sanctionReason || '',
    expTotal: g.expTotal || 0, titleLevel: g.titleLevel || 1,
    titleName: store.titleForExp(g.expTotal || 0).name,
    totalGames: g.totalGames || 0, totalSeconds: g.totalSeconds || 0,
    reportCount: store.guestReportCount(g.id),
    createdAt: g.createdAt, lastSeenAt: g.lastSeenAt,
  };
}
function adminDeckView(d) {
  const owner = d.ownerId === 'official' ? null : store.guestById(d.ownerId);
  return {
    id: d.id, type: d.type, ownerId: d.ownerId,
    ownerNickname: d.ownerId === 'official' ? '官方' : owner ? owner.nickname : '',
    name: d.name, tags: d.tags, status: d.status,
    reviewStatus: d.reviewStatus || 'approved', reviewedAt: d.reviewedAt || 0,
    reviewedBy: d.reviewedBy || null, reportCount: d.reportCount || 0,
    likeCount: d.likeCount || 0, importCount: d.importCount || 0,
    itemCount: (d.items || []).length, empty: !deckUsable(d),
    alsoOfficial: d.type === 'card' && d.alsoOfficial !== false,
    inUseCount: db.userDecks.filter((r) => r.deckId === d.id && r.relation === 'in_use').length,
    createdAt: d.createdAt, updatedAt: d.updatedAt,
  };
}
/** Publish gate for the sprint copy library: one fallback + at least one enabled line. */
function sprintCopiesIssue(copies, needEnabled) {
  if (!Array.isArray(copies)) return '冲刺文案格式不对。';
  if (!copies.some((c) => c && c.isFallback && String(c.text || '').trim())) return '冲刺文案至少要有一条兜底文案。';
  if (needEnabled && !copies.some((c) => c && !c.isFallback && c.status === 'enabled' && String(c.text || '').trim())) return '冲刺文案至少要启用一条。';
  return '';
}

/* ---------------- admin: auth */

async function handleAdminLogin(req, res) {
  const body = await readBody(req);
  if (!body || !body.username || !body.password) return fail(res, 'PARAM_OUT_OF_RANGE', '请输入账号和密码。');
  if (rateLimited('admin-login:' + (req.socket.remoteAddress || ''), 10, 60000)) return failCode(res, 'RATE_LIMITED');
  const admin = store.findAdminByUsername(body.username);
  if (!admin || admin.status !== 'active' || !store.verifyAdminPassword(admin, body.password)) {
    return failCode(res, 'ADMIN_LOGIN_FAILED');
  }
  const token = crypto.randomBytes(24).toString('hex');
  adminSessions.set(token, { adminId: admin.id, expiresAt: Date.now() + ADMIN_SESSION_MS });
  store.touchAdminLogin(admin);
  adminAudit(req, admin, 'admin.login', 'admin', admin.id, null, { lastLoginAt: admin.lastLoginAt });
  return ok(res, {
    token,
    admin: { id: admin.id, username: admin.username, role: admin.role, permissions: permissionsFor(admin.role) },
  });
}
function handleAdminLogout(req, res) {
  const ctx = sessionAdmin(req);
  const token = adminToken(req);
  if (token) adminSessions.delete(token);
  if (ctx) adminAudit(req, ctx.admin, 'admin.logout', 'admin', ctx.admin.id, null, null);
  return ok(res, { loggedOut: true });
}
function handleAdminMe(req, res, ctx) {
  const a = ctx.admin;
  return ok(res, {
    admin: { id: a.id, username: a.username, role: a.role, permissions: ctx.permissions },
  });
}

/* ---------------- admin: config */

function handleAdminGetConfig(req, res) {
  return ok(res, {
    config: store.adminConfig(),
    official: store.officialContent(),
    version: Number(db.config.version) || 0,
    publishedVersion: Number(db.config.publishedVersion) || 0,
    effective: store.effectiveConfig(),
  });
}
async function handleAdminPostConfig(req, res, ctx) {
  const body = await readBody(req);
  if (!body || !body.config || typeof body.config !== 'object') return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  if (configFiltered(body.config)) return failCode(res, 'CONTENT_FILTERED');
  const publish = !!body.publish;
  if (publish && !ctx.permissions.includes('config.publish')) return failCode(res, 'FORBIDDEN');
  if (body.note != null && filtered(body.note)) return failCode(res, 'CONTENT_FILTERED');
  // a saved config always keeps a fallback line; publishing additionally needs one enabled line
  const copiesIssue = sprintCopiesIssue(body.config.sprint && body.config.sprint.copies, publish);
  if (copiesIssue) return fail(res, 'PARAM_OUT_OF_RANGE', copiesIssue);
  let official = store.officialContent();
  const officialIgnored = [];
  // the official card / line pools must never be emptied from the console
  const hasContent = (list) => Array.isArray(list) && list.some((x) => x && String(x.body || '').trim());
  const officialCards = hasContent(body.config.officialCards) ? body.config.officialCards : null;
  const officialLines = hasContent(body.config.officialLines) ? body.config.officialLines : null;
  const officialReplies = hasContent(body.config.officialReplies) ? body.config.officialReplies : null;
  if (Array.isArray(body.config.officialCards) && !officialCards) officialIgnored.push('officialCards');
  if (Array.isArray(body.config.officialLines) && !officialLines) officialIgnored.push('officialLines');
  if (Array.isArray(body.config.officialReplies) && !officialReplies) officialIgnored.push('officialReplies');
  if (publish && (officialCards || officialLines || officialReplies)) {
    official = store.setOfficialContent(officialCards, officialLines, officialReplies);
  }
  const before = { version: db.config.version, config: store.effectiveConfig() };
  const result = store.saveAdminConfig(body.config, publish, {
    publishedBy: ctx.admin.username, note: String(body.note || '').slice(0, 200),
  });
  if (publish) applyRuntimeConfig();
  adminAudit(req, ctx.admin, publish ? 'config.publish' : 'config.save', 'config', 'main', before,
    { version: result.version, published: publish });
  return ok(res, {
    config: result.config,
    official,
    officialIgnored,
    version: result.version,
    publishedVersion: Number(db.config.publishedVersion) || 0,
    effective: store.effectiveConfig(),
  });
}
function handleAdminConfigHistory(req, res) {
  return ok(res, { history: db.configHistory.slice().reverse() });
}
async function handleAdminRollback(req, res, ctx) {
  const body = await readBody(req);
  if (!body || body.version == null) return fail(res, 'PARAM_OUT_OF_RANGE', '请指定要回滚的版本。');
  if (body.note != null && filtered(body.note)) return failCode(res, 'CONTENT_FILTERED');
  const before = { version: db.config.version, config: store.effectiveConfig() };
  const result = store.rollbackConfig(body.version, {
    publishedBy: ctx.admin.username, note: String(body.note || '').slice(0, 200),
  });
  if (!result) return fail(res, 'TARGET_NOT_FOUND', '找不到该配置版本。');
  applyRuntimeConfig();
  adminAudit(req, ctx.admin, 'config.rollback', 'config', body.version, before,
    { version: result.version, config: result.config });
  return ok(res, {
    config: result.config,
    version: result.version,
    publishedVersion: Number(db.config.publishedVersion) || 0,
    effective: store.effectiveConfig(),
  });
}

/* ---------------- admin: admins */

function handleAdminListAdmins(req, res) { return ok(res, { admins: store.listAdmins() }); }
async function handleAdminCreateAdmin(req, res, ctx) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  if (!store.ADMIN_ROLES.includes(body.role)) return fail(res, 'PARAM_OUT_OF_RANGE', '角色不合法。');
  try {
    const admin = store.createAdmin({ username: body.username, password: body.password, role: body.role });
    adminAudit(req, ctx.admin, 'admin.create', 'admin', admin.id, null, admin);
    return ok(res, { admin });
  } catch (e) {
    if (e.message === 'ADMIN_USERNAME_EXISTS') return fail(res, 'ADMIN_USERNAME_EXISTS', '该管理员账号已存在。');
    return fail(res, 'PARAM_OUT_OF_RANGE', '账号至少 1 字、密码至少 6 位。');
  }
}
async function handleAdminAdminPassword(req, res, ctx, id) {
  const body = await readBody(req);
  if (!body || !body.password) return fail(res, 'PARAM_OUT_OF_RANGE', '请提供新密码。');
  const target = store.findAdminById(id);
  if (!target) return fail(res, 'TARGET_NOT_FOUND', '找不到该管理员。');
  try {
    store.updateAdminPassword(id, body.password);
  } catch (e) { return fail(res, 'PARAM_OUT_OF_RANGE', '密码至少 6 位。'); }
  adminAudit(req, ctx.admin, 'admin.password', 'admin', id, { username: target.username }, { username: target.username });
  return ok(res, { updated: true });
}
async function handleAdminAdminStatus(req, res, ctx, id) {
  const body = await readBody(req);
  let status = body && body.status;
  if (!['active', 'disabled'].includes(status) && body && typeof body.enabled === 'boolean') {
    status = body.enabled ? 'active' : 'disabled'; // UI alias
  }
  if (!['active', 'disabled'].includes(status)) return fail(res, 'PARAM_OUT_OF_RANGE', '状态不合法。');
  const target = store.findAdminById(id);
  if (!target) return fail(res, 'TARGET_NOT_FOUND', '找不到该管理员。');
  const before = { status: target.status };
  store.setAdminStatus(id, status);
  adminAudit(req, ctx.admin, 'admin.status', 'admin', id, before, { status });
  return ok(res, { updated: true });
}
function handleAdminDeleteAdmin(req, res, ctx, id) {
  const target = store.findAdminById(id);
  if (!target) return fail(res, 'TARGET_NOT_FOUND', '找不到该管理员。');
  if (id === ctx.admin.id) return fail(res, 'FORBIDDEN', '不能删除当前登录的账号。');
  const activeSupers = db.admins.filter((a) => a.role === 'super_admin' && a.status === 'active');
  if (target.role === 'super_admin' && activeSupers.length <= 1) return fail(res, 'FORBIDDEN', '不能删除最后一个超级管理员。');
  store.deleteAdmin(id);
  adminAudit(req, ctx.admin, 'admin.delete', 'admin', id, { username: target.username }, null);
  return ok(res, { deleted: true });
}

/* ---------------- admin: audit & stats */

function handleAdminAudit(req, res) {
  const limit = Math.min(1000, Math.max(1, Number(queryOf(req).get('limit') || 100) || 100));
  return ok(res, { logs: db.auditLogs.slice(-limit).reverse() });
}
function handleAdminStats(req, res) {
  const now = Date.now();
  const dayAgo = now - 86400000;
  const users = {
    total: db.guests.length,
    active: db.guests.filter((g) => now - g.lastSeenAt < 5 * 60000).length,
    banned: db.guests.filter((g) => store.isGuestBanned(g)).length,
    muted: db.guests.filter((g) => store.isGuestMuted(g)).length,
    newToday: db.guests.filter((g) => g.createdAt > dayAgo).length,
  };
  const rooms = {
    active: store.rooms.size,
    waiting: [...store.rooms.values()].filter((r) => r.phase === 'waiting').length,
    playing: [...store.rooms.values()].filter((r) => ['playing', 'stopped', 'sprinting'].includes(r.phase)).length,
    matchPool: store.matchPool.length,
  };
  const games = {
    total: db.games.length,
    today: db.games.filter((g) => g.endedAt > dayAgo).length,
  };
  const content = {
    decks: db.decks.length,
    published: db.decks.filter((d) => d.status === 'published').length,
    pendingReview: db.decks.filter((d) => d.reviewStatus === 'pending').length,
    voiceIntros: db.voiceIntros.length,
  };
  const reports = {
    total: db.reports.length,
    pending: db.reports.filter((r) => (r.status || 'pending') === 'pending').length,
    processing: db.reports.filter((r) => r.status === 'processing').length,
    resolved: db.reports.filter((r) => r.status === 'resolved').length,
    rejected: db.reports.filter((r) => r.status === 'rejected').length,
  };
  const feedback = {
    total: db.feedback.length,
    pending: db.feedback.filter((f) => (f.status || 'pending') === 'pending').length,
    resolved: db.feedback.filter((f) => f.status === 'resolved').length,
  };
  return ok(res, { users, rooms, games, content, reports, feedback });
}

/* ---------------- admin: users */

function handleAdminUsers(req, res) {
  const query = queryOf(req);
  const { page, pageSize } = paging(query, 20, 100);
  const q = String(query.get('q') || '').trim().toLowerCase();
  const status = String(query.get('status') || '');
  let list = db.guests.slice();
  if (q) list = list.filter((g) =>
    String(g.nickname || '').toLowerCase().includes(q) ||
    String(g.displayNo || '').toLowerCase().includes(q) ||
    String(g.id || '').toLowerCase().includes(q));
  if (status === 'banned') list = list.filter((g) => store.isGuestBanned(g));
  else if (status === 'muted') list = list.filter((g) => !store.isGuestBanned(g) && store.isGuestMuted(g));
  else if (status === 'active') list = list.filter((g) => !store.isGuestBanned(g) && !store.isGuestMuted(g));
  list.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  const total = list.length;
  const users = list.slice((page - 1) * pageSize, page * pageSize).map(adminUserView);
  return ok(res, { users, total });
}
function handleAdminUserDetail(req, res, id) {
  const g = store.guestById(id);
  if (!g) return fail(res, 'TARGET_NOT_FOUND', '找不到该用户。');
  const title = store.titleForExp(g.expTotal || 0);
  const stats = {
    expTotal: g.expTotal || 0, titleLevel: title.level, titleName: title.name,
    totalGames: g.totalGames || 0, totalSeconds: g.totalSeconds || 0,
    streakDays: g.streakDays || 0, reportCount: store.guestReportCount(id),
  };
  const games = db.games.filter((x) => x.controllerId === id || x.holderId === id).slice(-50).reverse();
  const reports = db.reports.filter((r) => r.reporterId === id || r.targetUserId === id).slice(-50).reverse();
  const content = {
    decks: db.decks.filter((d) => d.ownerId === id).map(adminDeckView),
    voiceIntros: db.voiceIntros.filter((v) => v.userId === id),
  };
  return ok(res, {
    user: adminUserView(g),
    profile: db.profiles[id] || store.defaultProfile(id),
    stats, games, reports, content,
  });
}
async function handleAdminUserSanction(req, res, ctx, id) {
  const body = await readBody(req);
  if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const g = store.guestById(id);
  if (!g) return fail(res, 'TARGET_NOT_FOUND', '找不到该用户。');
  if (body.sanctionReason != null && filtered(body.sanctionReason)) return failCode(res, 'CONTENT_FILTERED');
  const before = { status: g.status, banUntil: g.banUntil, muteUntil: g.muteUntil, sanctionReason: g.sanctionReason };
  store.setGuestSanction(g, {
    status: body.status, banUntil: body.banUntil, muteUntil: body.muteUntil,
    sanctionReason: body.sanctionReason,
  });
  adminAudit(req, ctx.admin, 'user.sanction', 'user', id, before,
    { status: g.status, banUntil: g.banUntil, muteUntil: g.muteUntil, sanctionReason: g.sanctionReason });
  return ok(res, { user: adminUserView(g) });
}

/* ---------------- admin: reports & feedback */

function handleAdminReports(req, res) {
  const query = queryOf(req);
  const { page, pageSize } = paging(query, 20, 100);
  const status = String(query.get('status') || '');
  let list = db.reports.slice();
  if (status) list = list.filter((r) => (r.status || 'pending') === status);
  list.sort((a, b) => b.createdAt - a.createdAt);
  const total = list.length;
  const reports = list.slice((page - 1) * pageSize, page * pageSize);
  return ok(res, { reports, total });
}
async function handleAdminReportHandle(req, res, ctx, id) {
  const body = await readBody(req);
  if (!body || !['pending', 'processing', 'resolved', 'rejected'].includes(body.status)) {
    return fail(res, 'PARAM_OUT_OF_RANGE', '处理状态不合法。');
  }
  const report = db.reports.find((r) => r.id === id);
  if (!report) return fail(res, 'TARGET_NOT_FOUND', '找不到该举报。');
  if (body.conclusion != null && filtered(body.conclusion)) return failCode(res, 'CONTENT_FILTERED');
  const before = { status: report.status, conclusion: report.conclusion };
  // contract: action:{withdrawDeck?,sanctionUserId?,banUntil?,muteUntil?}
  // UI alias: action:"none|withdraw_content|sanction_user"
  const action = body.action && typeof body.action === 'object' ? Object.assign({}, body.action) : {};
  if (body.action === 'withdraw_content') action.withdrawDeck = true;
  if (body.action === 'sanction_user') {
    action.sanctionUserId = action.sanctionUserId || report.targetUserId;
    if (body.banUntil != null) action.banUntil = body.banUntil;
    if (body.muteUntil != null) action.muteUntil = body.muteUntil;
  }
  if (action.withdrawDeck && report.deckId) {
    const deck = store.deckById(report.deckId);
    if (deck) store.withdrawDeck(report.deckId);
  }
  if (action.sanctionUserId) {
    const target = store.guestById(action.sanctionUserId);
    if (target) store.setGuestSanction(target, {
      banUntil: action.banUntil, muteUntil: action.muteUntil,
      sanctionReason: body.conclusion || '举报处理',
    });
  }
  store.updateReport(id, {
    status: body.status,
    conclusion: String(body.conclusion || '').slice(0, 500),
    handlerId: ctx.admin.id,
    handledAt: Date.now(),
  });
  adminAudit(req, ctx.admin, 'report.handle', 'report', id, before,
    { status: body.status, conclusion: body.conclusion, action });
  return ok(res, { report: db.reports.find((r) => r.id === id) });
}
function handleAdminFeedback(req, res) {
  const query = queryOf(req);
  const { page, pageSize } = paging(query, 20, 100);
  const status = String(query.get('status') || '');
  let list = db.feedback.slice();
  if (status) list = list.filter((f) => (f.status || 'pending') === status);
  list.sort((a, b) => b.createdAt - a.createdAt);
  const total = list.length;
  const feedback = list.slice((page - 1) * pageSize, page * pageSize);
  return ok(res, { feedback, total });
}
async function handleAdminFeedbackHandle(req, res, ctx, id) {
  const body = await readBody(req);
  if (!body || !['pending', 'processing', 'resolved', 'rejected'].includes(body.status)) {
    return fail(res, 'PARAM_OUT_OF_RANGE', '处理状态不合法。');
  }
  const row = db.feedback.find((f) => f.id === id);
  if (!row) return fail(res, 'TARGET_NOT_FOUND', '找不到该反馈。');
  if (body.reply != null && filtered(body.reply)) return failCode(res, 'CONTENT_FILTERED');
  const before = { status: row.status, reply: row.reply };
  store.updateFeedback(id, {
    status: body.status, reply: String(body.reply || '').slice(0, 1000),
    handlerId: ctx.admin.id, handledAt: Date.now(),
  });
  adminAudit(req, ctx.admin, 'feedback.handle', 'feedback', id, before,
    { status: body.status, reply: body.reply });
  return ok(res, { feedback: db.feedback.find((f) => f.id === id) });
}

/* ---------------- admin: decks */

function handleAdminDecks(req, res) {
  const query = queryOf(req);
  const { page, pageSize } = paging(query, 20, 100);
  const reviewStatus = String(query.get('reviewStatus') || '');
  const q = String(query.get('q') || '').trim().toLowerCase();
  const reported = query.get('reported') === '1';
  const empty = query.get('empty') === '1';
  const inUse = query.get('inUse') === '1';
  let list = db.decks.slice();
  if (reviewStatus) list = list.filter((d) => (d.reviewStatus || 'approved') === reviewStatus);
  if (reported) list = list.filter((d) => (d.reportCount || 0) > 0 || db.reports.some((r) => r.deckId === d.id));
  if (empty) list = list.filter((d) => !deckUsable(d));
  if (inUse) list = list.filter((d) => db.userDecks.some((r) => r.deckId === d.id && r.relation === 'in_use'));
  if (q) list = list.filter((d) =>
    String(d.name || '').toLowerCase().includes(q) ||
    String(d.ownerId || '').toLowerCase().includes(q));
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  const total = list.length;
  const decks = list.slice((page - 1) * pageSize, page * pageSize).map(adminDeckView);
  return ok(res, { decks, total });
}
async function handleAdminDeckReview(req, res, ctx, id) {
  const body = await readBody(req);
  // contract: { reviewStatus, reason }; admin UI alias: { status, conclusion }
  const reviewStatus = body && (body.reviewStatus || body.status);
  const reason = body && (body.reason || body.conclusion);
  if (!['approved', 'pending', 'rejected'].includes(reviewStatus)) {
    return fail(res, 'PARAM_OUT_OF_RANGE', '审核状态不合法。');
  }
  if (reason != null && filtered(reason)) return failCode(res, 'CONTENT_FILTERED');
  const deck = store.deckById(id);
  if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到该套组。');
  const before = { reviewStatus: deck.reviewStatus, status: deck.status };
  store.setDeckReview(id, reviewStatus, ctx.admin.id);
  adminAudit(req, ctx.admin, 'deck.review', 'deck', id, before,
    { reviewStatus, reason: reason || '' });
  return ok(res, { deck: adminDeckView(store.deckById(id)) });
}
function handleAdminDeckWithdraw(req, res, ctx, id) {
  const deck = store.deckById(id);
  if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到该套组。');
  const before = { status: deck.status };
  store.withdrawDeck(id);
  adminAudit(req, ctx.admin, 'deck.withdraw', 'deck', id, before, { status: 'withdrawn' });
  return ok(res, { deck: adminDeckView(store.deckById(id)) });
}
function handleAdminDeckDelete(req, res, ctx, id) {
  const deck = store.deckById(id);
  if (!deck) return fail(res, 'TARGET_NOT_FOUND', '找不到该套组。');
  store.deleteDeck(id);
  adminAudit(req, ctx.admin, 'deck.delete', 'deck', id, { name: deck.name, type: deck.type }, null);
  return ok(res, { deleted: true });
}
async function handleAdminDeckBulk(req, res, ctx) {
  const body = await readBody(req);
  if (!body || !Array.isArray(body.ids) || !body.action) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
  const reason = body.reason || body.conclusion;
  if (reason != null && filtered(reason)) return failCode(res, 'CONTENT_FILTERED');
  let ids = body.ids.slice(0, 200).map(String);
  // "clean up empty decks": no ids given -> every non-official deck that holds no content
  const sweepEmpty = body.scope === 'empty' && !ids.length;
  if (sweepEmpty) ids = db.decks.filter((d) => !deckUsable(d) && d.ownerId !== 'official').map((d) => d.id);
  // contract action: review|withdraw|delete (+reviewStatus); UI aliases: approve|reject
  const bulkReview = body.action === 'approve' ? 'approved'
    : body.action === 'reject' ? 'rejected'
    : body.action === 'review' ? (body.reviewStatus || body.status) : null;
  let updated = 0;
  for (const id of ids) {
    const deck = store.deckById(id);
    if (!deck) continue;
    // "clean up empty decks" can never touch a deck that holds content
    if (body.scope === 'empty' && deckUsable(deck)) continue;
    const before = { status: deck.status, reviewStatus: deck.reviewStatus };
    if (bulkReview && ['approved', 'pending', 'rejected'].includes(bulkReview)) {
      store.setDeckReview(id, bulkReview, ctx.admin.id);
    } else if (body.action === 'withdraw') store.withdrawDeck(id);
    else if (body.action === 'delete') store.deleteDeck(id);
    else continue;
    if (!sweepEmpty) adminAudit(req, ctx.admin, 'deck.bulk', 'deck', id, before,
      { action: body.action, reviewStatus: bulkReview, reason: reason || '' });
    updated += 1;
  }
  if (sweepEmpty) adminAudit(req, ctx.admin, 'deck.bulk', 'deck', 'empty', null,
    { action: 'delete', scope: 'empty', deleted: updated, reason: reason || '' });
  return ok(res, { updated, deleted: body.action === 'delete' ? updated : 0 });
}

/* ---------------- admin: export */

function handleAdminExport(req, res) {
  const query = queryOf(req);
  const type = String(query.get('type') || 'users');
  const format = String(query.get('format') || 'csv') === 'json' ? 'json' : 'csv';
  let rows = [];
  let fields = [];
  if (type === 'users') {
    fields = ['id', 'nickname', 'displayNo', 'status', 'banUntil', 'muteUntil', 'expTotal', 'totalGames', 'createdAt', 'lastSeenAt'];
    rows = db.guests.map(adminUserView);
  } else if (type === 'games') {
    fields = ['id', 'roomCode', 'controllerId', 'holderId', 'plannedSeconds', 'actualSeconds', 'ending', 'peakProgress', 'maxBpm', 'avgBpm', 'endedAt'];
    rows = db.games;
  } else if (type === 'reports') {
    fields = ['id', 'reporterId', 'targetUserId', 'deckId', 'reason', 'status', 'conclusion', 'handlerId', 'createdAt', 'handledAt'];
    rows = db.reports;
  } else if (type === 'feedback') {
    fields = ['id', 'userId', 'type', 'body', 'nicknameOpt', 'status', 'reply', 'handlerId', 'createdAt', 'handledAt'];
    rows = db.feedback;
  } else return fail(res, 'PARAM_OUT_OF_RANGE', '不支持的导出类型。');
  const text = format === 'json' ? JSON.stringify(rows, null, 2) : toCsv(rows, fields);
  res.writeHead(200, {
    'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="' + type + '.' + format + '"',
  });
  return res.end(text);
}

/* ---------------- effective public config (schedules + gray) */

function getEffectivePublicConfig(req) {
  const base = store.publicConfig();
  const now = Date.now();
  // Scheduled overrides merge into a copy; published data is never mutated.
  for (const s of (base.schedules || [])) {
    if (!s || s.enabled === false) continue;
    if (!(s.startsAt <= now && now <= s.endsAt)) continue;
    const ov = s.override || {};
    if (Array.isArray(ov.announcements)) base.announcements = ov.announcements;
    if (ov.texts && typeof ov.texts === 'object') base.texts = Object.assign({}, base.texts, ov.texts);
    for (const k of ['quick', 'emojis', 'cheers', 'style', 'edge']) {
      if (ov[k] != null) base[k] = ov[k];
    }
  }
  let gray = false;
  const grayFeature = base.features && base.features.gray;
  if (grayFeature && grayFeature.enabled) {
    const key = req.headers['x-guest-key'];
    const guest = store.guestByKey(key);
    if (guest) {
      const whitelist = Array.isArray(grayFeature.whitelist) ? grayFeature.whitelist : [];
      const pct = Math.min(100, Math.max(0, Number(grayFeature.percent) || 0));
      let hit = whitelist.includes(guest.id);
      if (!hit && pct > 0) {
        const hash = crypto.createHash('sha256').update(String(guest.id)).digest();
        hit = (hash.readUInt32BE(0) % 100) < pct;
      }
      if (hit) {
        const gc = base.grayConfig && typeof base.grayConfig === 'object' ? base.grayConfig : base;
        return { config: Object.assign({}, gc, { version: base.version }), gray: true };
      }
    }
  }
  return { config: base, gray: false };
}

/* ==================================================================== router */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const query = url.searchParams;
    const method = req.method;

    // health is always available (even during maintenance)
    if (pathname === '/api/health' && method === 'GET') {
      const f = (db.config && db.config.features) || {};
      return sendJson(res, {
        ok: true,
        maintenance: !!f.maintenance,
        registrationPaused: !!f.registrationPaused,
        matchingPaused: !!f.matchingPaused,
        configVersion: Number(db.config.version) || 0,
      });
    }
    // public configuration & announcements stay public (schedules / gray applied)
    if (pathname === '/api/public-config' && method === 'GET') {
      const eff = getEffectivePublicConfig(req);
      return ok(res, { config: eff.config, version: eff.config.version || 0, gray: eff.gray });
    }
    if (pathname === '/api/announcements' && method === 'GET') {
      const eff = getEffectivePublicConfig(req);
      return ok(res, { announcements: (eff.config.announcements || []), version: eff.config.version || 0 });
    }

    /* ------ admin API: independent auth, mounted before requireGuest ------ */
    if (pathname === '/api/admin/login' && method === 'POST') return await handleAdminLogin(req, res);
    if (pathname === '/api/admin/logout' && method === 'POST') return handleAdminLogout(req, res);
    if (pathname === '/api/admin/me' && method === 'GET') {
      const ctx = requireAdmin(req, res); if (!ctx) return;
      return handleAdminMe(req, res, ctx);
    }
    if (pathname === '/api/admin/config' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'config.view'); if (!ctx) return;
      return handleAdminGetConfig(req, res);
    }
    if (pathname === '/api/admin/config' && method === 'POST') {
      const ctx = requireAdmin(req, res, 'config.edit'); if (!ctx) return;
      return await handleAdminPostConfig(req, res, ctx);
    }
    if (pathname === '/api/admin/config/history' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'config.view'); if (!ctx) return;
      return handleAdminConfigHistory(req, res);
    }
    if (pathname === '/api/admin/config/rollback' && method === 'POST') {
      const ctx = requireAdmin(req, res, 'config.publish'); if (!ctx) return;
      return await handleAdminRollback(req, res, ctx);
    }
    if (pathname === '/api/admin/admins' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'system.settings'); if (!ctx) return;
      return handleAdminListAdmins(req, res);
    }
    if (pathname === '/api/admin/admins' && method === 'POST') {
      const ctx = requireAdmin(req, res, 'system.settings'); if (!ctx) return;
      return await handleAdminCreateAdmin(req, res, ctx);
    }
    const adminMatch = pathname.match(/^\/api\/admin\/admins\/([^/]+)\/(password|status)$/);
    if (adminMatch && method === 'POST') {
      const ctx = requireAdmin(req, res, 'system.settings'); if (!ctx) return;
      const id = decodeURIComponent(adminMatch[1]);
      return adminMatch[2] === 'password'
        ? await handleAdminAdminPassword(req, res, ctx, id)
        : await handleAdminAdminStatus(req, res, ctx, id);
    }
    const adminDelete = pathname.match(/^\/api\/admin\/admins\/([^/]+)$/);
    if (adminDelete && method === 'DELETE') {
      const ctx = requireAdmin(req, res, 'system.settings'); if (!ctx) return;
      return handleAdminDeleteAdmin(req, res, ctx, decodeURIComponent(adminDelete[1]));
    }
    if (pathname === '/api/admin/audit' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'audit.view'); if (!ctx) return;
      return handleAdminAudit(req, res);
    }
    if (pathname === '/api/admin/stats' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'stats.view'); if (!ctx) return;
      return handleAdminStats(req, res);
    }
    if (pathname === '/api/admin/users' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'users.view'); if (!ctx) return;
      return handleAdminUsers(req, res);
    }
    const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)(?:\/(sanction))?$/);
    if (adminUserMatch) {
      const ctx = requireAdmin(req, res, adminUserMatch[2] === 'sanction' ? 'users.sanction' : 'users.view');
      if (!ctx) return;
      const id = decodeURIComponent(adminUserMatch[1]);
      if (adminUserMatch[2] === 'sanction' && method === 'POST') return await handleAdminUserSanction(req, res, ctx, id);
      if (!adminUserMatch[2] && method === 'GET') return handleAdminUserDetail(req, res, id);
    }
    if (pathname === '/api/admin/reports' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return handleAdminReports(req, res);
    }
    const adminReportMatch = pathname.match(/^\/api\/admin\/reports\/([^/]+)\/handle$/);
    if (adminReportMatch && method === 'POST') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return await handleAdminReportHandle(req, res, ctx, decodeURIComponent(adminReportMatch[1]));
    }
    if (pathname === '/api/admin/feedback' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return handleAdminFeedback(req, res);
    }
    const adminFeedbackMatch = pathname.match(/^\/api\/admin\/feedback\/([^/]+)\/handle$/);
    if (adminFeedbackMatch && method === 'POST') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return await handleAdminFeedbackHandle(req, res, ctx, decodeURIComponent(adminFeedbackMatch[1]));
    }
    if (pathname === '/api/admin/decks' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return handleAdminDecks(req, res);
    }
    if (pathname === '/api/admin/decks/bulk' && method === 'POST') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      return await handleAdminDeckBulk(req, res, ctx);
    }
    const adminDeckMatch = pathname.match(/^\/api\/admin\/decks\/([^/]+)\/(review|withdraw|delete)$/);
    if (adminDeckMatch && method === 'POST') {
      const ctx = requireAdmin(req, res, 'content.review'); if (!ctx) return;
      const id = decodeURIComponent(adminDeckMatch[1]);
      const op = adminDeckMatch[2];
      return op === 'review' ? await handleAdminDeckReview(req, res, ctx, id)
        : op === 'withdraw' ? handleAdminDeckWithdraw(req, res, ctx, id)
        : handleAdminDeckDelete(req, res, ctx, id);
    }
    if (pathname === '/api/admin/export' && method === 'GET') {
      const ctx = requireAdmin(req, res, 'stats.view'); if (!ctx) return;
      return handleAdminExport(req, res);
    }
    if (pathname === '/api/admin/official' && method === 'POST') {
      const ctx = requireAdmin(req, res, 'config.edit'); if (!ctx) return;
      const body = await readBody(req);
      if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
      if (configFiltered({ announcements: body.cards, texts: body.lines })) return failCode(res, 'CONTENT_FILTERED');
      return ok(res, { official: store.setOfficialContent(body.cards, body.lines) });
    }

    if (pathname === '/api/traffic' && method === 'POST') { await readBody(req); return ok(res, {}); }

    // static files (the SPA) are public — no guest identity required
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

    // maintenance mode blocks all ordinary APIs (admin/health/public-config above are exempt)
    const features = (db.config && db.config.features) || {};
    if (features.maintenance) return failCode(res, 'MAINTENANCE');

    const pairMatch = pathname.match(/^\/api\/pair\/([^/]+)$/);
    if (pairMatch && method === 'GET') return handlePair(req, res, decodeURIComponent(pairMatch[1]));

    if (pathname === '/api/guest-keep' && method === 'POST') {
      if (features.registrationPaused && !store.guestByKey(req.headers['x-guest-key'])) {
        return failCode(res, 'REGISTRATION_PAUSED');
      }
      return await handleGuestKeep(req, res);
    }
    if (pathname === '/api/guest/recover' && method === 'POST') return await handleGuestRecover(req, res);
    if (pathname === '/api/room' && method === 'POST') return await handleRoomAction(req, res);
    /* 文案敏感词预检不要求游客身份：管理员只登后台/游客凭证失效时旧版前端
       会把 ADULT_REQUIRED 误报成「冲刺文案包含不合适内容」，免身份后旧缓存也能保存 */
    if (pathname === '/api/content/check' && method === 'POST') {
      const body = await readBody(req);
      if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
      return ok(res, { filtered: filtered(String(body.text || '').slice(0, 200)) });
    }

    // everything below requires a guest identity
    const guest = requireGuest(req, res);
    if (!guest) return;

    if ((pathname === '/api/active-rooms' || pathname === '/api/jianke-watch/rooms') && method === 'GET') return handleActiveRooms(req, res, query);
    if ((pathname === '/api/voice-sample' || pathname === '/api/voice-sample/') && method === 'GET') return handleVoiceSampleGet(req, res);
    if ((pathname === '/api/voice-sample' || pathname === '/api/voice-sample/') && method === 'POST') return await handleVoiceSamplePost(req, res, guest);
    if (pathname === '/api/friend-identity' && method === 'POST') return await handleFriendIdentity(req, res, guest);
    if (pathname === '/api/feedback' && method === 'POST') {
      const body = await readBody(req);
      if (!body) return fail(res, 'PARAM_OUT_OF_RANGE', '请求格式不对。');
      if (filtered(body.body || '')) return failCode(res, 'CONTENT_FILTERED');
      db.feedback.push({ id: uid('fb'), type: String(body.type || '其他'), body: String(body.body || ''), nicknameOpt: body.nicknameOpt || null, userId: guest.id, createdAt: Date.now() });
      store.save();
      return ok(res, { received: true });
    }
    if (pathname === '/api/profile' && method === 'GET') return ok(res, { profile: profileView(guest) });
    if (pathname === '/api/profile' && method === 'POST') return await handleProfileSave(req, res, guest);
    if (pathname === '/api/profile/preferences' && method === 'POST') return await handlePreferences(req, res, guest);
    if (pathname === '/api/profile/me' && method === 'GET') return handleProfileMe(req, res, guest);
    if (pathname === '/api/profile/boundary-review' && method === 'POST') return await handleBoundaryReview(req, res, guest);

    if (pathname === '/api/decks' && method === 'GET') return handleDecksList(req, res, guest, query);
    if (pathname === '/api/decks' && method === 'POST') return await handleDeckSave(req, res, guest);
    if (pathname === '/api/decks/import' && method === 'POST') return await handleDeckImport(req, res, guest);
    const deckMatch = pathname.match(/^\/api\/decks\/([^/]+)(?:\/(publish|withdraw|use|unuse|collect|like|report|delete))?$/);
    if (deckMatch) {
      const id = decodeURIComponent(deckMatch[1]);
      if (method === 'GET' && !deckMatch[2]) {
        const deck = db.decks.find((d) => d.id === id);
        // drafts, pending reviews and other people's private sets are not openable
        if (!deck || !deckAccessible(deck, guest.id)) return fail(res, 'TARGET_NOT_FOUND', '找不到这个套组。');
        return ok(res, { deck: deckDetail(deck, guest.id) });
      }
      if (method === 'POST' && deckMatch[2]) return await handleDeckAction(req, res, guest, id, deckMatch[2]);
    }

    if (pathname === '/api/dm/conversations' && method === 'GET') return handleDmConversations(req, res, guest);
    const dmMatch = pathname.match(/^\/api\/dm\/([^/]+)\/(messages|send)$/);
    if (dmMatch) {
      const pairKey = decodeURIComponent(dmMatch[1]);
      if (dmMatch[2] === 'messages' && method === 'GET') return handleDmMessages(req, res, guest, pairKey, query);
      if (dmMatch[2] === 'send' && method === 'POST') return await handleDmSend(req, res, guest, pairKey);
    }

    if (pathname === '/api/invites' && method === 'POST') return await handleInviteCreate(req, res, guest);
    if (pathname === '/api/invites' && method === 'GET') return handleInviteList(req, res, guest);
    const invMatch = pathname.match(/^\/api\/invites\/([^/]+)\/respond$/);
    if (invMatch && method === 'POST') return await handleInviteRespond(req, res, guest, decodeURIComponent(invMatch[1]));

    if (pathname === '/api/match/enter' && method === 'POST') {
      await readBody(req);
      if (features.matchingPaused) return failCode(res, 'MATCHING_PAUSED');
      return await handleMatchEnter(req, res, guest);
    }
    if (pathname === '/api/match/leave' && method === 'POST') { await readBody(req); return handleMatchLeave(req, res, guest); }
    if (pathname === '/api/match/status' && method === 'GET') return handleMatchStatus(req, res, guest);
    if (pathname === '/api/lobby/people' && method === 'GET') return handleLobbyPeople(req, res, guest, query);
    if (pathname === '/api/lobby/shout' && method === 'POST') return await handleLobbyShout(req, res, guest);

    if (pathname.startsWith('/api/')) return fail(res, 'PARAM_OUT_OF_RANGE', '未知的接口路径。');
    return serveStatic(req, res, pathname);
  } catch (e) {
    return fail(res, 'INTERNAL', '服务端出错了，请重试。');
  }
});

/* ==================================================================== boot */

if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });
const indexFile = path.join(PUBLIC_DIR, 'index.html');
if (!fs.existsSync(indexFile)) {
  fs.writeFileSync(indexFile, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>等我说停</title></head><body><p>等我说停 · 后端 API 已运行。前端页面由前端构建提供。</p></body></html>');
}
if (require.main === module) {
  // drop decks that hold no content: they can no longer be created, and are unusable
  const pruned = store.pruneEmptyDecks();
  if (pruned) console.log('pruned ' + pruned + ' empty deck(s)');
  server.listen(PORT, () => {
    console.log('lmt-replica backend listening on http://localhost:' + PORT);
  });
}
module.exports = { server };
