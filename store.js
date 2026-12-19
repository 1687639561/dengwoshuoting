'use strict';
/**
 * store.js — persistence + in-memory hot state for the 「等我说停」 replica backend.
 *
 * - Persistent data lives in ./db.json (single JSON file, debounced atomic writes):
 *   guests, profiles, decks (card decks + line sets, discriminated by `type`),
 *   userDecks, hearts (friends), blocks, direct messages, games (settlements),
 *   game events/samples archive, room messages archive, voice intros, reports,
 *   feedback, invites, match records.
 * - Hot state (rooms, games in progress, match pool) lives in process memory only,
 *   per 《数据库设计》 storage split.
 *
 * Credentials (guestKey / recoveryCode) are only ever stored as SHA-256 hashes.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_PATH = path.join(__dirname, 'db.json');

/* ------------------------------------------------------------------ utils */

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}
function uid(prefix) {
  return (prefix || 'id') + '_' + crypto.randomBytes(9).toString('hex');
}
function randomKey(bytes) {
  return crypto.randomBytes(bytes || 24).toString('hex');
}
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode(len) {
  const n = len || 6;
  let out = '';
  const buf = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return out;
}
function randomRecoveryCode() {
  // 12 chars in 3 groups of 4, e.g. K7QX-3M9A-Z2PD
  const g = () => randomCode(4);
  return g() + '-' + g() + '-' + g();
}
function randomDisplayNo() {
  return '#' + (1000 + Math.floor(Math.random() * 9000));
}
function pairKeyOf(a, b) {
  return [a, b].sort().join(':');
}

/* ------------------------------------------------------------------ titles */

/** 14 title levels, config-driven. Thresholds are cumulative exp. */
const TITLES = [
  { level: 1, name: '新手上路', exp: 0 },
  { level: 2, name: '练习生', exp: 40 },
  { level: 3, name: '心跳漏拍', exp: 100 },
  { level: 4, name: '渐入佳境', exp: 180 },
  { level: 5, name: '收放自如', exp: 300 },
  { level: 6, name: '恰到好处', exp: 450 },
  { level: 7, name: '游刃有余', exp: 650 },
  { level: 8, name: '心照不宣', exp: 900 },
  { level: 9, name: '欲罢不能', exp: 1200 },
  { level: 10, name: '寸止高手', exp: 1600 },
  { level: 11, name: '节奏大师', exp: 2100 },
  { level: 12, name: '千钧一发', exp: 2700 },
  { level: 13, name: '登峰造极', exp: 3400 },
  { level: 14, name: '传说之人', exp: 4500 },
];
function titleForExp(exp) {
  let t = TITLES[0];
  for (const row of TITLES) if (exp >= row.exp) t = row;
  return t;
}
/** Replace the active title table in place so every exported reference stays valid. */
function setTitles(list) {
  if (!Array.isArray(list) || !list.length) return false;
  const clean = list
    .filter((t) => t && typeof t === 'object' && Number.isFinite(Number(t.exp)))
    .map((t) => ({ level: Number(t.level) || 1, name: String(t.name || '').slice(0, 20), exp: Number(t.exp) }))
    .sort((a, b) => a.exp - b.exp)
    .filter((t) => t.name);
  if (!clean.length) return false;
  TITLES.length = 0;
  for (const t of clean) TITLES.push(t);
  return true;
}

/* ------------------------------------------------------------------ admin config */

const DEFAULT_CONTACT_RE = '1[3-9]\\d{9}|(wx|vx|v信|微\\s*信|扣扣|qq)\\s*[:：]?\\s*\\d{4,}|(https?:\\/\\/|www\\.)';
const DEFAULT_BANNED_WORDS = ['约炮', '嫖娼', '卖淫', '毒品', '赌博网站', '代开发票'];

function defaultFeatures() {
  return {
    maintenance: false,
    registrationPaused: false,
    matchingPaused: false,
    gray: { enabled: false, percent: 0, whitelist: [] },
  };
}
/** Rule defaults mirror the CFG subset that server.js is allowed to override. */
function defaultRules() {
  return {
    tickMs: 100, sampleMs: 1000, countdownMs: 3000, reconnectGraceMs: 300000,
    waitingTtlMs: 30 * 60000, settledRetentionMs: 10 * 60000,
    matchTimeoutMs: 60000, waitlistConfirmMs: 30000,
    kAnchorBpm: 55, kAnchor: 0.13, kExponent: 0.72, durationScaleCap: 3,
    drainRate: 3.3, ebbRate: 8, ebbDecay: 0.5, sprintRateBase: 3.0, sprintRateMax: 4.2,
    expBase: 8, expPerSecondDivisor: 9, expPerHold: 4, expPerSprint: 3,
    expAllowedBonus: 5, expCap: 80,
  };
}
function defaultSensitive() {
  return { contactRe: DEFAULT_CONTACT_RE, bannedWords: DEFAULT_BANNED_WORDS.slice() };
}

function defaultAdminConfig() {
  return {
    announcements: [
      {
        id: 'a1',
        title: '欢迎来到等我说停',
        body: '先看看大厅，找一个合拍的人。祝玩得开心，也请彼此尊重边界。',
        publishedAt: Date.now(),
      },
    ],
    texts: {},
    quick: null,
    emojis: null,
    cheers: null,
    style: { mode: 'fixed', styleId: 'N01' },
    stageFx: { preset: 'velvet', layers: { lights: true, kick: true, background: true, particles: false } },
    sprintFx: { preset: 'classic', layers: { rings: true, flow: true, particles: true, orbit: true, copy: true, shock: false, rays: false, vortex: false, bloom: false } },
    /* 舞台样式：original=原版大字舞台（默认），live2d=Live2D 舞台；live2d 为其效果开关 */
    stage: { mode: 'original', live2d: { fxMaster: true, frequencyFx: true, splash: true, bubbles: true } },
    /* 对局布局：original=原版布局（默认），live=直播布局；后台「布局设置」模块切换 */
    layout: 'original',
    sprint: null,
    edge: { width: 8, breath80: 2400, breath100: 900, enter80: 80, exit80: 76, enter100: 100, exit100: 96 },
    officialCards: null,
    officialLines: null,
    officialReplies: null,
    grayConfig: null,
    schedules: [],
    features: defaultFeatures(),
    rules: defaultRules(),
    titles: TITLES.map((t) => Object.assign({}, t)),
    sensitive: defaultSensitive(),
  };
}

function normalizeAdminConfig(input, depth) {
  depth = depth || 0;
  const base = defaultAdminConfig();
  if (!input || typeof input !== 'object') return base;
  const out = Object.assign(base, {});
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  if (Array.isArray(input.announcements)) {
    out.announcements = input.announcements.slice(0, 20).map((a, i) => ({
      id: String(a.id || 'a' + (i + 1)),
      title: String(a.title || '').slice(0, 40),
      body: String(a.body || '').slice(0, 160),
      publishedAt: Number(a.publishedAt) || Date.now(),
    })).filter((a) => a.title || a.body);
  }
  if (input.texts && typeof input.texts === 'object') {
    const texts = {};
    for (const [k, v] of Object.entries(input.texts)) texts[String(k).slice(0, 40)] = String(v == null ? '' : v).slice(0, 200);
    out.texts = texts;
  }
  if (input.quick && typeof input.quick === 'object') {
    const clean = (arr) => Array.isArray(arr) ? arr.slice(0, 40).map((x) => String(x).slice(0, 48)).filter(Boolean) : [];
    out.quick = { run: clean(input.quick.run), stop: clean(input.quick.stop) };
  }
  if (Array.isArray(input.emojis)) out.emojis = input.emojis.slice(0, 40).map((x) => String(x).slice(0, 8)).filter(Boolean);
  if (input.cheers && typeof input.cheers === 'object') {
    const clean = (arr) => Array.isArray(arr) ? arr.slice(0, 40).map((x) => String(x).slice(0, 32)).filter(Boolean) : [];
    out.cheers = { praise: clean(input.cheers.praise), tease: clean(input.cheers.tease), watch: clean(input.cheers.watch) };
  }
  if (input.style && typeof input.style === 'object') {
    out.style = {
      mode: input.style.mode === 'bpm' ? 'bpm' : 'fixed',
      styleId: /^N(0[1-9]|1[0-2])$/.test(String(input.style.styleId || '')) ? String(input.style.styleId) : 'N01',
    };
  }
  if (input.sprint && typeof input.sprint === 'object') {
    const s = input.sprint;
    const effects = {};
    for (const k of ['rings', 'flow', 'particles', 'orbit', 'copy']) effects[k] = s.effects && s.effects[k] !== false;
    out.sprint = {
      durationSec: num(s.durationSec, 20, 10, 60),
      stepSec: num(s.stepSec, 5, 1, 30),
      minSec: num(s.minSec, 10, 5, 60),
      maxSec: num(s.maxSec, 60, 10, 180),
      dwellBeats: num(s.dwellBeats, 2, 1, 4),
      randomMode: s.randomMode === 'uniform' ? 'uniform' : 'weighted',
      effects,
      copies: Array.isArray(s.copies) ? s.copies.slice(0, 30).map((c, i) => ({
        id: String(c.id || 's' + (i + 1)).slice(0, 40),
        text: String(c.text || '').slice(0, 16),
        weight: num(c.weight, 5, 1, 10),
        status: ['enabled', 'draft', 'disabled'].includes(c.status) ? c.status : 'draft',
        isFallback: !!c.isFallback,
      })).filter((c) => c.text) : [],
    };
  }
  if (input.edge && typeof input.edge === 'object') {
    out.edge = {
      width: num(input.edge.width, 8, 2, 24),
      breath80: num(input.edge.breath80, 2400, 300, 10000),
      breath100: num(input.edge.breath100, 900, 200, 10000),
      enter80: num(input.edge.enter80, 80, 1, 100),
      exit80: num(input.edge.exit80, 76, 0, 100),
      enter100: num(input.edge.enter100, 100, 1, 100),
      exit100: num(input.edge.exit100, 96, 0, 100),
    };
  }
  // gray release override config uses the same shape as the main config
  if (input.grayConfig && typeof input.grayConfig === 'object' && depth < 1) {
    out.grayConfig = normalizeAdminConfig(input.grayConfig, depth + 1);
  } else if (input.grayConfig === null) out.grayConfig = null;
  // scheduled overrides: { id, startsAt, endsAt, enabled, override:{announcements,texts,...} }
  if (Array.isArray(input.schedules)) {
    out.schedules = input.schedules.slice(0, 50).filter((s) => s && typeof s === 'object').map((s, i) => ({
      id: String(s.id || 'sch' + (i + 1)).slice(0, 40),
      startsAt: Number(s.startsAt) || 0,
      endsAt: Number(s.endsAt) || 0,
      enabled: s.enabled !== false,
      override: s.override && typeof s.override === 'object' ? JSON.parse(JSON.stringify(s.override)) : {},
    }));
  }
  if (input.features && typeof input.features === 'object') {
    const f = input.features;
    out.features = {
      maintenance: !!f.maintenance,
      registrationPaused: !!f.registrationPaused,
      matchingPaused: !!f.matchingPaused,
      gray: {
        enabled: !!(f.gray && f.gray.enabled),
        percent: num(f.gray && f.gray.percent, 0, 0, 100),
        whitelist: Array.isArray(f.gray && f.gray.whitelist) ? f.gray.whitelist.slice(0, 200).map(String) : [],
      },
    };
  }
  if (input.rules && typeof input.rules === 'object') {
    const defaults = defaultRules();
    const rules = {};
    for (const k of Object.keys(defaults)) {
      const n = Number(input.rules[k]);
      if (Number.isFinite(n)) rules[k] = n;
    }
    out.rules = rules;
  }
  if (Array.isArray(input.titles)) {
    const clean = input.titles.filter((t) => t && typeof t === 'object' && Number.isFinite(Number(t.exp)))
      .map((t) => ({ level: Number(t.level) || 1, name: String(t.name || '').slice(0, 20), exp: Number(t.exp) }))
      .sort((a, b) => a.exp - b.exp).filter((t) => t.name).slice(0, 50);
    if (clean.length) out.titles = clean;
  }
  if (input.sensitive && typeof input.sensitive === 'object') {
    out.sensitive = {
      contactRe: typeof input.sensitive.contactRe === 'string' ? input.sensitive.contactRe.slice(0, 500) : DEFAULT_CONTACT_RE,
      bannedWords: Array.isArray(input.sensitive.bannedWords)
        ? input.sensitive.bannedWords.slice(0, 100).map((w) => String(w).slice(0, 40)).filter(Boolean)
        : DEFAULT_BANNED_WORDS.slice(),
    };
  }
  /* stage / sprint effect presets and layers; every layer is beat-driven in the front end */
  const STAGE_FX_PRESETS = ['velvet', 'aurora', 'grid', 'rain', 'stars', 'halo', 'waves'];
  const STAGE_FX_LAYERS = ['lights', 'kick', 'background', 'particles'];
  const SPRINT_FX_PRESETS = ['classic', 'storm', 'vortex', 'bloom', 'flash'];
  const SPRINT_FX_LAYERS = ['rings', 'flow', 'particles', 'orbit', 'copy', 'shock', 'rays', 'vortex', 'bloom'];
  const fxDef = defaultAdminConfig();
  const boolLayerMap = (obj, keys, def) => {
    const o = {};
    for (const k of keys) { const v = obj ? obj[k] : undefined; o[k] = typeof v === 'boolean' ? v : def[k]; }
    return o;
  };
  if (input.stageFx && typeof input.stageFx === 'object') {
    out.stageFx = {
      preset: STAGE_FX_PRESETS.includes(input.stageFx.preset) ? input.stageFx.preset : fxDef.stageFx.preset,
      layers: boolLayerMap(input.stageFx.layers, STAGE_FX_LAYERS, fxDef.stageFx.layers),
    };
  }
  if (input.sprintFx && typeof input.sprintFx === 'object') {
    out.sprintFx = {
      preset: SPRINT_FX_PRESETS.includes(input.sprintFx.preset) ? input.sprintFx.preset : fxDef.sprintFx.preset,
      layers: boolLayerMap(input.sprintFx.layers, SPRINT_FX_LAYERS, fxDef.sprintFx.layers),
    };
    // the five legacy sprint effects follow the layer switches so both shapes always agree
    if (out.sprint && out.sprint.effects) {
      for (const k of ['rings', 'flow', 'particles', 'orbit', 'copy']) out.sprint.effects[k] = out.sprintFx.layers[k];
    }
  }
  /* 舞台样式与 Live2D 效果开关：mode 只接受 original/live2d，效果开关默认全开 */
  if (input.stage && typeof input.stage === 'object') {
    const l2 = (input.stage.live2d && typeof input.stage.live2d === 'object') ? input.stage.live2d : {};
    const on = (v) => v !== false;
    out.stage = {
      mode: input.stage.mode === 'live2d' ? 'live2d' : 'original',
      live2d: {
        fxMaster: on(l2.fxMaster),
        frequencyFx: on(l2.frequencyFx),
        splash: on(l2.splash),
        bubbles: on(l2.bubbles),
      },
    };
  }
  /* 对局布局只接受 original/live，默认原版 */
  out.layout = input.layout === 'live' ? 'live' : 'original';
  return out;
}

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Fields that form the effective (published) config view on db.config. */
const CONFIG_FIELDS = [
  'announcements', 'texts', 'quick', 'emojis', 'cheers', 'style', 'stageFx', 'sprintFx', 'stage', 'layout', 'sprint', 'edge',
  'officialCards', 'officialLines', 'officialReplies', 'grayConfig', 'schedules', 'features', 'rules',
  'titles', 'sensitive',
];
function configView() {
  const out = {};
  for (const k of CONFIG_FIELDS) out[k] = clone(db.config[k]);
  out.version = Number(db.config.version) || 0;
  out.publishedVersion = Number(db.config.publishedVersion) || 0;
  return out;
}
function effectiveConfig() { return configView(); }
function publicConfig() { return configView(); }
function adminConfig() {
  return db.config.draft ? clone(db.config.draft) : configView();
}
function officialContent() {
  const pick = (type) => {
    const d = db.decks.find((x) => x.ownerId === 'official' && x.type === type);
    return d ? clone(d.items || []) : [];
  };
  return { cards: pick('card'), lines: pick('line'), replies: pick('reply') };
}

/** Persist a published config snapshot, bump version, append history. */
function publishConfig(clean, meta) {
  const now = Date.now();
  db.config.version = (Number(db.config.version) || 0) + 1;
  for (const k of CONFIG_FIELDS) db.config[k] = clone(clean[k]);
  db.config.publishedVersion = db.config.version;
  db.config.published = clone(clean); // backward-compatible mirror
  db.config.draft = null;
  db.config.updatedAt = now;
  db.configHistory.push({
    version: db.config.version, publishedAt: now,
    publishedBy: (meta && meta.publishedBy) || '',
    note: (meta && meta.note) || '',
    config: clone(clean),
  });
  if (db.configHistory.length > 200) db.configHistory.splice(0, db.configHistory.length - 200);
  save(true);
  return db.config.version;
}
function rollbackConfig(version, meta) {
  const target = db.configHistory.find((h) => h.version === Number(version));
  if (!target) return null;
  const clean = normalizeAdminConfig(target.config);
  const newVersion = publishConfig(clean, {
    publishedBy: (meta && meta.publishedBy) || '',
    note: '回滚到 v' + target.version + ((meta && meta.note) ? ' · ' + meta.note : ''),
  });
  return { version: newVersion, config: configView() };
}
/** Save draft config; optionally publish it immediately. Returns {config,version}. */
function saveAdminConfig(config, publish, meta) {
  const clean = normalizeAdminConfig(config);
  let version = Number(db.config.version) || 0;
  if (publish) {
    version = publishConfig(clean, meta);
  } else {
    db.config.draft = clean;
    db.config.updatedAt = Date.now();
    save(true);
  }
  return { config: adminConfig(), version };
}

/* ------------------------------------------------------------------ db */

function emptyDb() {
  const config = defaultAdminConfig();
  return {
    config: {
      version: 0, publishedVersion: 0,
      published: config, draft: null, updatedAt: 0,
    },
    admins: [],          // Admin accounts (scrypt password hash + salt, never plaintext)
    auditLogs: [],       // Admin audit trail (capped at 5000)
    configHistory: [],   // Published config snapshots for rollback
    guests: [],        // Guest rows (see 数据结构 §1)
    profiles: {},      // userId -> Profile (数据结构 §2)
    decks: [],         // CardDeck + LineSet rows, `type`: 'card' | 'line'
    userDecks: [],     // { userId, deckId, relation, source, zone }
    hearts: [],        // Friend rows
    blocks: [],        // Block rows
    dms: [],           // DirectMessage rows
    games: [],         // SettlementRecord rows
    gameEvents: [],    // archived per-game events + samples for settlement curves
    messages: [],      // archived room public-screen messages (scope=room)
    voiceIntros: [],   // voice-sample rows
    reports: [],
    feedback: [],
    invites: [],       // stranger game invites
    matchRecords: [],  // 「配上了，没开始」 records
  };
}

let db = emptyDb();
try {
  if (fs.existsSync(DB_PATH)) {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    if (raw.trim()) db = Object.assign(emptyDb(), JSON.parse(raw));
  }
} catch (e) {
  // Corrupt db file: start fresh rather than crash the server.
  db = emptyDb();
}
/* migrate legacy configs / rows so old db.json keeps working */
(function migrate() {
  const def = defaultAdminConfig();
  const cfg = Object.assign({
    version: 0, publishedVersion: 0, published: def, draft: null, updatedAt: 0,
    grayConfig: null, schedules: [], features: defaultFeatures(),
    rules: defaultRules(), titles: def.titles, sensitive: defaultSensitive(),
  }, db.config || {});
  // legacy db.json only had `published` (content config); promote it to the
  // effective top-level fields so existing announcements/texts are preserved.
  if (!cfg.version && cfg.published && typeof cfg.published === 'object') {
    for (const k of CONFIG_FIELDS) {
      if (cfg.published[k] !== undefined) cfg[k] = clone(cfg.published[k]);
    }
  }
  cfg.features = Object.assign(defaultFeatures(), cfg.features || {});
  cfg.features.gray = Object.assign({ enabled: false, percent: 0, whitelist: [] }, cfg.features.gray || {});
  if (!cfg.rules || typeof cfg.rules !== 'object' || Array.isArray(cfg.rules) || !Object.keys(cfg.rules).length) cfg.rules = defaultRules();
  if (!Array.isArray(cfg.titles) || !cfg.titles.length) cfg.titles = def.titles;
  cfg.sensitive = Object.assign(defaultSensitive(), cfg.sensitive || {});
  if (!Array.isArray(cfg.sensitive.bannedWords)) cfg.sensitive.bannedWords = DEFAULT_BANNED_WORDS.slice();
  if (!Array.isArray(cfg.schedules)) cfg.schedules = [];
  if (!cfg.stage || typeof cfg.stage !== 'object') cfg.stage = clone(def.stage);
  if (cfg.layout !== 'live') cfg.layout = 'original';
  /* 一次性迁移：掉线宽限 60s -> 5min。旧已发布配置里存的 60000 会覆盖新默认，
     首次启动时把各副本里的旧值改成 300000；之后后台再改多少都尊重（标记防重复）。 */
  if (!db._grace5mMigrated) {
    db._grace5mMigrated = true;
    const bump = (c) => { if (c && c.rules && Number(c.rules.reconnectGraceMs) === 60000) c.rules.reconnectGraceMs = 300000; };
    bump(cfg); bump(cfg.published); bump(cfg.draft); bump(cfg.grayConfig);
  }
  db.config = cfg;
  if (!db.config.published) db.config.published = clone(cfg);

  if (!Array.isArray(db.admins)) db.admins = [];
  if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
  if (!Array.isArray(db.configHistory)) db.configHistory = [];
  if (!Array.isArray(db.guests)) db.guests = [];
  if (!Array.isArray(db.decks)) db.decks = [];
  if (!Array.isArray(db.reports)) db.reports = [];
  if (!Array.isArray(db.feedback)) db.feedback = [];

  for (const g of db.guests) {
    if (!g.status) g.status = 'active';
    if (g.banUntil == null) g.banUntil = 0;
    if (g.muteUntil == null) g.muteUntil = 0;
    if (g.sanctionReason == null) g.sanctionReason = '';
  }
  for (const d of db.decks) {
    if (!d.reviewStatus) d.reviewStatus = 'approved'; // legacy content is pre-approved
    if (d.reviewedAt == null) d.reviewedAt = 0;
    if (d.reviewedBy == null) d.reviewedBy = null;
    if (d.reportCount == null) d.reportCount = 0;
  }
  for (const r of db.reports) {
    if (!r.status) r.status = 'pending';
    if (r.handlerId == null) r.handlerId = null;
    if (r.conclusion == null) r.conclusion = '';
    if (r.handledAt == null) r.handledAt = 0;
  }
  for (const f of db.feedback) {
    if (!f.status) f.status = 'pending';
    if (f.handlerId == null) f.handlerId = null;
    if (f.reply == null) f.reply = '';
    if (f.handledAt == null) f.handledAt = 0;
  }
})();

let saveTimer = null;
function save(immediate) {
  const write = () => {
    saveTimer = null;
    try {
      const tmp = DB_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_PATH);
    } catch (e) { /* persistence is best-effort; hot state is authoritative */ }
  };
  if (immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    write();
  } else if (!saveTimer) {
    saveTimer = setTimeout(write, 200);
  }
}

/* ------------------------------------------------------------------ admins */

const ADMIN_ROLES = ['super_admin', 'content_operator', 'reviewer'];

function hashAdminPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, passwordHash: crypto.scryptSync(String(password), salt, 64).toString('hex') };
}
function verifyAdminPassword(admin, password) {
  if (!admin || !admin.passwordHash || !admin.salt || password == null) return false;
  try {
    const h = crypto.scryptSync(String(password), admin.salt, 64).toString('hex');
    const a = Buffer.from(h, 'hex'), b = Buffer.from(admin.passwordHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
function adminView(admin) {
  if (!admin) return null;
  return {
    id: admin.id, username: admin.username, role: admin.role, status: admin.status,
    createdAt: admin.createdAt, lastLoginAt: admin.lastLoginAt || 0,
  };
}
function findAdminByUsername(username) {
  const u = String(username || '').trim().toLowerCase();
  return db.admins.find((a) => String(a.username || '').toLowerCase() === u) || null;
}
function findAdminById(id) { return db.admins.find((a) => a.id === id) || null; }
function createAdmin(input) {
  const username = String((input && input.username) || '').trim().slice(0, 40);
  const password = String((input && input.password) || '');
  const role = ADMIN_ROLES.includes(input && input.role) ? input.role : 'reviewer';
  if (!username || password.length < 6) throw new Error('INVALID_ADMIN_CREDENTIALS');
  if (findAdminByUsername(username)) throw new Error('ADMIN_USERNAME_EXISTS');
  const { salt, passwordHash } = hashAdminPassword(password);
  const admin = {
    id: uid('adm'), username, passwordHash, salt, role, status: 'active',
    createdAt: Date.now(), lastLoginAt: 0,
  };
  db.admins.push(admin);
  save(true);
  return adminView(admin);
}
function updateAdminPassword(id, password) {
  const admin = findAdminById(id);
  if (!admin) return null;
  const pw = String(password || '');
  if (pw.length < 6) throw new Error('INVALID_ADMIN_CREDENTIALS');
  const { salt, passwordHash } = hashAdminPassword(pw);
  admin.salt = salt; admin.passwordHash = passwordHash;
  save(true);
  return adminView(admin);
}
function setAdminStatus(id, status) {
  const admin = findAdminById(id);
  if (!admin) return null;
  if (!['active', 'disabled'].includes(status)) throw new Error('INVALID_ADMIN_STATUS');
  admin.status = status;
  save(true);
  return adminView(admin);
}
function deleteAdmin(id) {
  const i = db.admins.findIndex((a) => a.id === id);
  if (i < 0) return false;
  db.admins.splice(i, 1);
  save(true);
  return true;
}
function listAdmins() { return db.admins.map(adminView); }
function touchAdminLogin(admin) { admin.lastLoginAt = Date.now(); save(); }
(function ensureBootstrapAdmin() {
  if (db.admins.length) return;
  const username = process.env.ADMIN_USER || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'lmt-admin-2026';
  const { salt, passwordHash } = hashAdminPassword(password);
  db.admins.push({
    id: uid('adm'), username, passwordHash, salt, role: 'super_admin',
    status: 'active', createdAt: Date.now(), lastLoginAt: 0,
  });
  save(true);
})();

/* ------------------------------------------------------------------ audit */

function audit(entry) {
  const log = {
    id: uid('al'),
    adminId: entry.adminId || null,
    adminUsername: entry.adminUsername || '',
    action: String(entry.action || ''),
    targetType: entry.targetType || null,
    targetId: entry.targetId != null ? String(entry.targetId) : null,
    before: entry.before || null,
    after: entry.after || null,
    ip: entry.ip || '',
    userAgent: entry.userAgent || '',
    createdAt: Date.now(),
  };
  db.auditLogs.push(log);
  if (db.auditLogs.length > 5000) db.auditLogs.splice(0, db.auditLogs.length - 5000);
  save();
  return log;
}

/* ------------------------------------------------------------------ guest sanctions */

function sanctionTime(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const parsed = Date.parse(v); // ISO strings from the admin UI
    if (Number.isFinite(parsed)) return parsed;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}
function setGuestSanction(guest, patch) {
  if (!guest) return null;
  patch = patch || {};
  if (patch.banUntil != null) guest.banUntil = sanctionTime(patch.banUntil);
  if (patch.muteUntil != null) guest.muteUntil = sanctionTime(patch.muteUntil);
  if (patch.sanctionReason != null) guest.sanctionReason = String(patch.sanctionReason).slice(0, 200);
  const now = Date.now();
  if (patch.status && ['active', 'banned', 'muted'].includes(patch.status)) {
    guest.status = patch.status;
  } else {
    guest.status = (guest.banUntil || 0) > now ? 'banned' : ((guest.muteUntil || 0) > now ? 'muted' : 'active');
  }
  save(true);
  return guest;
}
function isGuestBanned(guest) {
  return !!(guest && (guest.status === 'banned' || (Number(guest.banUntil) || 0) > Date.now()));
}
function isGuestMuted(guest) {
  return !!(guest && (guest.status === 'muted' || (Number(guest.muteUntil) || 0) > Date.now()));
}
function guestReportCount(userId) {
  return db.reports.filter((r) => r.targetUserId === userId || r.reporterId === userId).length;
}

/* ------------------------------------------------------------------ moderation row updates */

function updateReport(id, patch) {
  const row = db.reports.find((r) => r.id === id);
  if (!row) return null;
  Object.assign(row, patch || {});
  save();
  return row;
}
function updateFeedback(id, patch) {
  const row = db.feedback.find((f) => f.id === id);
  if (!row) return null;
  Object.assign(row, patch || {});
  save();
  return row;
}

/* ------------------------------------------------------------------ guests */

function createGuest(nickname) {
  const guestKey = randomKey(24);
  const recoveryCode = randomRecoveryCode();
  const g = {
    id: uid('u'),
    guestKeyHash: sha256(guestKey),
    recoveryCodeHash: sha256(recoveryCode),
    nickname,
    displayNo: randomDisplayNo(),
    adultConfirmedAt: Date.now(),
    status: 'active',
    banUntil: 0,
    muteUntil: 0,
    sanctionReason: '',
    syncEnabled: false,
    expTotal: 0,
    titleLevel: 1,
    totalGames: 0,
    totalSeconds: 0,
    streakDays: 0,
    lastPlayDate: null,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  db.guests.push(g);
  db.profiles[g.id] = defaultProfile(g.id);
  save(true);
  return { guest: g, guestKey, recoveryCode };
}

function defaultProfile(userId) {
  return {
    userId,
    genderSelf: '不限',
    genderSeek: '不限',
    genderLockedUntil: 0,
    genderChangedAt: 0,
    rolePref: '都可以',
    micPref: '都可以',
    cardAcceptance: [],
    controllerStyle: null,
    durationMin: 10,
    durationMax: 30,
    intensityCap: 5,
    tags: [],
    rhythmPref: '都可以',
    waitingRoomEnabled: false,
    preferredAddress: '',
    saved: false,
    visibility: {
      onlineVisible: true,
      hideLevel: false,
      watchGenderVisible: true,
      sameCityOnly: false,
      roomSpectatable: true,
      lobbyVisible: true,
    },
    preferences: {
      beatSound: true,
      hintSound: true,
      vibration: true,
      heartbeatOnStop: true,
      ttsLines: false,
      cheerFloat: true,
      danmakuFloat: true,
      simpleMode: false,
    },
  };
}

function guestByKey(key) {
  if (!key) return null;
  const h = sha256(key);
  return db.guests.find((g) => g.guestKeyHash === h) || null;
}
function guestByRecovery(code) {
  if (!code) return null;
  const h = sha256(String(code).trim().toUpperCase());
  return db.guests.find((g) => g.recoveryCodeHash === h) || null;
}
function guestById(id) {
  return db.guests.find((g) => g.id === id) || null;
}
function rotateGuestKey(guest) {
  const guestKey = randomKey(24);
  guest.guestKeyHash = sha256(guestKey);
  save(true);
  return guestKey;
}

/** Apply exp + stats after a settled game. Returns the (possibly new) title row. */
function grantGrowth(guest, exp, seconds) {
  guest.expTotal += exp;
  guest.totalGames += 1;
  guest.totalSeconds += Math.round(seconds);
  const today = new Date().toISOString().slice(0, 10);
  if (guest.lastPlayDate !== today) {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    guest.streakDays = guest.lastPlayDate === yesterday ? guest.streakDays + 1 : 1;
    guest.lastPlayDate = today;
  }
  const t = titleForExp(guest.expTotal);
  guest.titleLevel = t.level;
  save();
  return t;
}

/* ------------------------------------------------------------------ social helpers */

function areFriends(a, b) {
  return db.hearts.some(
    (h) => h.state === 'accepted' &&
      ((h.fromUserId === a && h.toUserId === b) || (h.fromUserId === b && h.toUserId === a))
  );
}
function isBlockedEitherWay(a, b) {
  return db.blocks.some(
    (x) => (x.userId === a && x.blockedUserId === b) || (x.userId === b && x.blockedUserId === a)
  );
}
function unreadDmCount(userId) {
  return db.dms.filter((m) => m.readAt == null && m.senderId !== userId &&
    m.pairKey.split(':').includes(userId)).length;
}

/* ------------------------------------------------------------------ official seed content */

function seedOfficial() {
  if (db.decks.some((d) => d.ownerId === 'official')) return;
  const now = Date.now();
  const card = (category, body, opennessReq) => ({
    id: uid('card'), category, body, opennessReq: opennessReq || '不用', sortOrder: 0,
  });
  const cards = [
    // 继续
    card('继续', '就这个节奏，跟着我，不许停。'),
    card('继续', '保持住，一下一下来。'),
    card('继续', '别想别的，只听拍子。'),
    card('继续', '很好，继续保持这个速度。'),
    card('继续', '跟着数，一、二、一、二。', '凶一点的话'),
    card('继续', '不许慢下来，听见没有。', '凶一点的话'),
    card('继续', '保持这个姿势，继续。', '羞耻任务'),
    card('继续', '嘴里数出来给我听。', '羞耻任务'),
    // 慢一点
    card('慢一点', '慢一点，缓一缓。'),
    card('慢一点', '放慢，呼吸跟上。'),
    card('慢一点', '不着急，我们慢慢来。'),
    card('慢一点', '慢下来，感受每一拍。'),
    card('慢一点', '手放轻一点，慢慢的。', '凶一点的话'),
    card('慢一点', '慢一点，不许偷偷加速。', '凶一点的话'),
    card('慢一点', '保持这个慢速度，直到我满意。', '羞耻任务'),
    card('慢一点', '慢慢磨，不许停也不许快。', '一点点疼'),
    // 停
    card('停', '停，手离开。'),
    card('停', '现在停下，不许动。'),
    card('停', '停住，看着我。'),
    card('停', '手举起来，让我看见。'),
    card('停', '停，谁让你动的。', '凶一点的话'),
    card('停', '罚你停着，不许碰。', '凶一点的话'),
    card('停', '停着，把刚才的感觉说出来。', '羞耻任务'),
    card('停', '停，不许碰，直到我说可以。', '一点点疼'),
    // 随时
    card('随时', '做得好，夸你一下。'),
    card('随时', '深呼吸，放松肩膀。'),
    card('随时', '喝口水，休息十秒。'),
    card('随时', '告诉我，现在什么感觉。'),
    card('随时', '乖，这样才对。', '凶一点的话'),
    card('随时', '把手放在我能看见的地方。', '羞耻任务'),
    card('随时', '用那个会震动的，换上。', '会震动的玩具'),
    card('随时', '把可以放进去的那个拿出来，先放旁边。', '可以放进去的玩具'),
  ];
  cards.forEach((c, i) => { c.sortOrder = i; });
  db.decks.push({
    id: uid('deck'), type: 'card', ownerId: 'official', name: '现成的卡 · 官方',
    tags: ['官方'], signature: null, shareCode: randomCode(6), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], items: cards, createdAt: now, updatedAt: now,
  });
  const line = (zone, category, body) => ({ id: uid('line'), zone, category, body, sortOrder: 0 });
  const lines = [
    line('说停用', '命令', '跟着我的拍子，一下都别乱。'),
    line('说停用', '命令', '停，手离开，现在。'),
    line('说停用', '撩一下', '这么听话呀。'),
    line('说停用', '吊着你', '想要？再等等。'),
    line('说停用', '夸你', '刚才那下，做得很好。'),
    line('说停用', '倒数', '十、九、八……我还没数完呢。'),
    line('说停用', '问你', '你现在到哪了？'),
    line('说停用', '哄你', '乖，马上就好。'),
    line('忍住用', '撩一下', '我有点忍不住了……'),
    line('忍住用', '命令', '再快一点，求你了。'),
    line('忍住用', '吊着你', '你再这样，我真的要不行了。'),
    line('忍住用', '夸你', '你好会控制节奏。'),
    line('忍住用', '羞你', '被你这样看着，好羞耻。'),
    line('忍住用', '倒数', '我数到十就……不行了。'),
    line('忍住用', '哄你', '让我去嘛，就这一次。'),
    line('忍住用', '问你', '还要多久才可以？'),
  ];
  lines.forEach((l, i) => { l.sortOrder = i; });
  db.decks.push({
    id: uid('deck'), type: 'line', ownerId: 'official', name: '现成的话 · 官方',
    tags: ['官方'], signature: null, shareCode: randomCode(6), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], items: lines, createdAt: now, updatedAt: now,
  });
  save(true);
}
seedOfficial();
/* 回应卡（被控用）：旧库只有指令卡/说一句时补种官方回应卡，不动已有内容 */
function ensureOfficialReply() {
  if (db.decks.some((d) => d.ownerId === 'official' && d.type === 'reply')) return;
  const now = Date.now();
  const reply = (category, body) => ({ id: uid('reply'), category, body, audience: 'holder', sortOrder: 0 });
  const replies = [
    reply('回应', '听到了，我跟着你的节奏。'),
    reply('回应', '好，我不动，等你说。'),
    reply('回应', '嗯，我在忍，你看着我。'),
    reply('回应', '知道了，就这个速度。'),
    reply('求饶', '求你了，让我动一下……'),
    reply('求饶', '我真的快忍不住了。'),
    reply('求饶', '慢一点好不好，我受不了了。'),
    reply('求饶', '让我去嘛，就这一次。'),
    reply('表态', '我忍住了，你夸夸我。'),
    reply('表态', '我乖不乖？'),
    reply('表态', '我听你的，你说了算。'),
    reply('表态', '再忍一会儿，我可以的。'),
  ];
  replies.forEach((r, i) => { r.sortOrder = i; });
  db.decks.push({
    id: uid('deck'), type: 'reply', ownerId: 'official', name: '回应卡 · 官方（被控用）',
    tags: ['官方'], signature: null, shareCode: randomCode(6), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], items: replies, createdAt: now, updatedAt: now,
  });
  save(true);
}
ensureOfficialReply();

/** Ensure a guest has the official decks marked in_use (default pool). */
function ensureOfficialInUse(userId) {
  for (const d of db.decks) {
    if (d.ownerId !== 'official') continue;
    if (d.type === 'card' || d.type === 'reply') {
      if (!db.userDecks.some((r) => r.userId === userId && r.deckId === d.id)) {
        db.userDecks.push({ userId, deckId: d.id, relation: 'in_use', source: 'official', zone: null });
      }
    } else {
      for (const zone of ['说停用', '忍住用']) {
        if (!db.userDecks.some((r) => r.userId === userId && r.deckId === d.id && r.zone === zone)) {
          db.userDecks.push({ userId, deckId: d.id, relation: 'in_use', source: 'official', zone });
        }
      }
    }
  }
}

function setOfficialContent(cards, lines, replies) {
  const now = Date.now();
  const cleanCards = Array.isArray(cards) ? cards.slice(0, 80).map((x, i) => ({
    id: String(x.id || 'card_' + i).slice(0, 40),
    category: String(x.category || '继续').slice(0, 12),
    body: String(x.body || '').slice(0, 60),
    opennessReq: String(x.opennessReq || '不用').slice(0, 24),
    sortOrder: i,
  })).filter((x) => x.body) : null;
  const cleanLines = Array.isArray(lines) ? lines.slice(0, 80).map((x, i) => ({
    id: String(x.id || 'line_' + i).slice(0, 40),
    zone: ['说停用', '忍住用'].includes(x.zone) ? x.zone : '说停用',
    category: String(x.category || '命令').slice(0, 12),
    body: String(x.body || '').slice(0, 60),
    sortOrder: i,
  })).filter((x) => x.body) : null;

  const findDeck = (type) => db.decks.find((d) => d.ownerId === 'official' && d.type === type);
  if (!findDeck('card') || !findDeck('line')) seedOfficial();
  // an empty list would blank the official pool and leave the game without any content: ignore it
  const hasContent = (list) => Array.isArray(list) && list.some((x) => x && String(x.body || '').trim());
  const withCards = hasContent(cards) ? cards : null, withLines = hasContent(lines) ? lines : null;
  if (withCards) {
    const d = findDeck('card');
    if (d) { d.items = cleanCards; d.updatedAt = now; }
  }
  if (withLines) {
    const d = findDeck('line');
    if (d) { d.items = cleanLines; d.updatedAt = now; }
  }
  const cleanReplies = Array.isArray(replies) ? replies.slice(0, 80).map((x, i) => ({
    id: String(x.id || 'reply_' + i).slice(0, 40),
    category: ['回应', '求饶', '表态'].includes(x.category) ? x.category : '回应',
    body: String(x.body || '').slice(0, 60),
    audience: 'holder',
    sortOrder: i,
  })).filter((x) => x.body) : null;
  if (hasContent(replies)) {
    ensureOfficialReply();
    const d = findDeck('reply');
    if (d) { d.items = cleanReplies; d.updatedAt = now; }
  }
  save(true);
  return officialContent();
}

/* ------------------------------------------------------------------ deck moderation */

function deckById(id) { return db.decks.find((d) => d.id === id) || null; }
function setDeckReview(id, reviewStatus, reviewedBy) {
  const deck = deckById(id);
  if (!deck) return null;
  if (!['approved', 'pending', 'rejected'].includes(reviewStatus)) throw new Error('INVALID_REVIEW_STATUS');
  deck.reviewStatus = reviewStatus;
  deck.reviewedAt = Date.now();
  deck.reviewedBy = reviewedBy || null;
  if (reviewStatus === 'rejected') deck.status = 'withdrawn';
  if (reviewStatus === 'approved' && deck.status === 'withdrawn') deck.status = 'published';
  deck.updatedAt = Date.now();
  save();
  return deck;
}
function withdrawDeck(id) {
  const deck = deckById(id);
  if (!deck) return null;
  deck.status = 'withdrawn';
  deck.updatedAt = Date.now();
  save();
  return deck;
}
function deleteDeck(id) {
  const i = db.decks.findIndex((d) => d.id === id);
  if (i < 0) return false;
  db.decks.splice(i, 1);
  db.userDecks = db.userDecks.filter((r) => r.deckId !== id);
  save(true);
  return true;
}
/** Remove user decks that hold no content (official decks are never pruned). Returns the count removed. */
function pruneEmptyDecks() {
  const dead = new Set(db.decks.filter((d) => d.ownerId !== 'official' && !(Array.isArray(d.items) && d.items.length)).map((d) => d.id));
  if (!dead.size) return 0;
  db.decks = db.decks.filter((d) => !dead.has(d.id));
  db.userDecks = db.userDecks.filter((r) => !dead.has(r.deckId));
  save(true);
  return dead.size;
}

/* ------------------------------------------------------------------ hot state (memory only) */

/** code -> room object (shape owned by server.js). */
const rooms = new Map();
/** Codes that were issued at some point (for pair pre-check semantics). */
const issuedCodes = new Set();
/** Match pool entries: { guestId, enteredAt, profile } */
const matchPool = [];
/** Global idempotency for room.create: `${guestId}:${clientActionId}` -> room code */
const createIdem = new Map();

module.exports = {
  db, save,
  defaultAdminConfig, adminConfig, publicConfig, effectiveConfig, officialContent,
  saveAdminConfig, publishConfig, rollbackConfig, setOfficialContent, configView,
  sha256, uid, randomKey, randomCode, randomRecoveryCode, randomDisplayNo, pairKeyOf,
  TITLES, titleForExp, setTitles,
  // admins & audit
  ADMIN_ROLES, hashAdminPassword, verifyAdminPassword, adminView,
  createAdmin, updateAdminPassword, setAdminStatus, deleteAdmin, listAdmins,
  findAdminById, findAdminByUsername, touchAdminLogin, audit,
  // guest sanctions
  setGuestSanction, isGuestBanned, isGuestMuted, guestReportCount,
  // moderation rows
  updateReport, updateFeedback,
  // decks
  deckById, setDeckReview, withdrawDeck, deleteDeck, pruneEmptyDecks,
  createGuest, guestByKey, guestByRecovery, guestById, rotateGuestKey, grantGrowth,
  defaultProfile, areFriends, isBlockedEitherWay, unreadDmCount, ensureOfficialInUse,
  rooms, issuedCodes, matchPool, createIdem,
  DB_PATH,
};
