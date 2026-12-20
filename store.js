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
    const d = db.decks.find((x) => x.ownerId === 'official' && !x.presetDeck && x.type === type);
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
    durationMin: 60,
    durationMax: 120,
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
    card("继续", "在大腿内侧来回，就差一点，偏不碰那里"),
    card("继续", "指尖轻轻扫过胸口，跟着节拍"),
    card("继续", "在那里画小圈，节拍多快你就多快"),
    card("继续", "一只手在胸口，一只手在那里，一起来"),
    card("继续", "跟着节拍进出，不许自己加快", "只给女生"),
    card("继续", "一拍一下，多一下都不行"),
    card("继续", "两拍一下，慢慢跟上来"),
    card("继续", "一拍两下，跟紧"),
    card("继续", "幅度小一点，只在最敏感的地方"),
    card("继续", "每一下都完整地来，不许偷懒"),
    card("继续", "用力一点，节拍不变"),
    card("继续", "手放松，只用指尖跟着拍子"),
    card("继续", "换另一只手，节拍不许乱"),
    card("继续", "闭上眼，只听节拍"),
    card("继续", "心里数着，数到二十就告诉我"),
    card("继续", "呼气的时候用力，吸气的时候放轻"),
    card("继续", "只碰最敏感的那一点，跟着拍子"),
    card("继续", "弄湿手指再继续"),
    card("继续", "靠近一点……再近一点……停在那儿"),
    card("继续", "就差一下的时候，把手拿开"),
    card("继续", "我数到三，你就停：三、二……"),
    card("继续", "现在，用你最快的速度"),
    card("继续", "最快十下，然后马上停"),
    card("继续", "跟着我，不许停，不许慢"),
    card("继续", "两只手一起，最快"),
    card("继续", "再快一点，再用力一点"),
    card("继续", "冲到边上，然后停住"),
    card("继续", "憋住气，冲"),
    card("继续", "最后一段，跟紧每一拍"),
    card("继续", "我数到十，十的时候才可以"),
    card("继续", "跟着节拍，在那里一下一下"),
    card("慢一点", "闭上眼，跟着节拍呼吸，手只在小腹上慢慢画圈"),
    card("慢一点", "指尖碰一下嘴唇，再顺着往下，慢一点"),
    card("慢一点", "指尖从耳后滑到锁骨，来回几次"),
    card("慢一点", "只许碰大腿内侧，一下一下，不许越界"),
    card("慢一点", "手伸进衣服里，贴着皮肤，只是放着"),
    card("慢一点", "两只手沿着腰往下滑，到这里就停"),
    card("慢一点", "手指穿过头发，往后轻轻拉一下"),
    card("慢一点", "用指尖在手腕内侧画一个圈，想象是我"),
    card("慢一点", "轻轻捏一下耳垂，呼吸放慢"),
    card("慢一点", "手掌贴在小腹，感受它一起一伏"),
    card("慢一点", "隔着衣服，离那里只差一指，停在那儿"),
    card("慢一点", "隔着衣服，在胸口慢慢画圈"),
    card("慢一点", "只用一根手指，轻轻贴着那里"),
    card("慢一点", "隔着内裤，不许直接碰"),
    card("慢一点", "用整个掌心按住，慢慢揉"),
    card("慢一点", "慢慢进去一点点，停住，再出来", "只给女生"),
    card("慢一点", "一下，停三秒，再一下"),
    card("慢一点", "轻得像羽毛，几乎碰不到"),
    card("慢一点", "只在边上绕，不许碰中间"),
    card("慢一点", "按住，不动，慢慢加力，再松开"),
    card("慢一点", "往下一点，再退回来，反复"),
    card("慢一点", "整个手掌贴上去，只是慢慢压"),
    card("慢一点", "从外往里画圈，越画越小"),
    card("慢一点", "隔着布料按住，感受那里在跳"),
    card("慢一点", "每呼吸一次，才许动一下"),
    card("慢一点", "只用拇指，慢慢地"),
    card("慢一点", "停在最敏感的地方，轻轻转"),
    card("慢一点", "手悬在那里，不碰，就差一点"),
    card("慢一点", "退回到一半，再慢慢上来"),
    card("慢一点", "慢慢地去，不许着急"),
    card("停", "那里在跳的时候，一下都不许碰"),
    card("停", "手离开，放在身体两边，不许碰"),
    card("停", "双手举过头顶，等我说"),
    card("停", "玩具关掉，拿开，不许偷偷碰"),
    card("停", "深呼吸，慢慢数到十，等它退下去"),
    card("停", "闭上眼，什么都别做，感受它一点点退"),
    card("停", "就停在这里，一下都不许动"),
    card("停", "坐起来，手放在膝盖上"),
    card("停", "吸气四秒，憋住，再慢慢呼出来"),
    card("停", "按住，不许动，就这样"),
    card("停", "抓住床单，忍住"),
    card("停", "听自己的心跳，等它慢下来"),
    card("停", "腿并拢，夹紧，不许动"),
    card("停", "把手放到凉的地方，冷静一下"),
    card("停", "我没说继续，你就只能等"),
    card("随时", "躺下来，找一个最放松的姿势，然后等我"),
    card("随时", "脱掉一件，慢慢的，不许着急"),
    card("随时", "看着屏幕，想象我就在你面前"),
    card("随时", "到边上就停，数到五，再继续"),
    card("随时", "再到边上三次，每次都告诉我"),
    card("随时", "快到的时候说「快到了」，然后等我"),
    card("随时", "再忍一次，这次我不会让你去"),
    card("随时", "每到边缘一次，就说一次「谢谢」"),
    card("随时", "去的时候，看着屏幕"),
    card("随时", "去之前，叫我的名字"),
    card("随时", "去了之后，手先别拿开"),
    card("随时", "去完了，说谢谢"),
    card("继续", "玩具调高一档，忍住", "会震动的玩具"),
    card("继续", "玩具一碰就离开，跟着节拍点", "会震动的玩具"),
    card("继续", "开到最高，坚持十秒", "会震动的玩具"),
    card("继续", "换成跳动的模式，跟着它", "会震动的玩具"),
    card("继续", "玩具跟着节拍进出", "可以放进去的玩具"),
    card("继续", "再加一档，不许拿开", "吸的玩具"),
    card("继续", "扣住，到边上就拿开", "吸的玩具"),
    card("继续", "每一下都数出来，大声一点", "羞耻任务"),
    card("继续", "快点，别磨蹭", "凶一点的话"),
    card("慢一点", "玩具开到最低档，贴着那里，不许挪", "会震动的玩具"),
    card("慢一点", "隔着内裤贴上去，慢慢来", "会震动的玩具"),
    card("慢一点", "放在旁边，不碰中间，让它慢慢传过去", "会震动的玩具"),
    card("慢一点", "玩具慢慢放进去，然后一下都不许动", "可以放进去的玩具"),
    card("慢一点", "再深一点，停住，感受它", "可以放进去的玩具"),
    card("慢一点", "只进去一点点，在入口转", "可以放进去的玩具"),
    card("慢一点", "吸的那个开最低档，扣上去", "吸的玩具"),
    card("慢一点", "换个姿势，跪着或趴着，再继续", "羞耻任务"),
    card("慢一点", "腿分开，再分开一点", "羞耻任务"),
    card("慢一点", "轻拍一下大腿内侧，再继续", "一点点疼"),
    card("慢一点", "指甲轻轻划过，从上到下", "一点点疼"),
    card("停", "放着别拿出来，也不许动", "可以放进去的玩具"),
    card("停", "想继续？先求我", "羞耻任务"),
    card("停", "说「谢谢你让我停」", "羞耻任务"),
    card("停", "谁准你继续了？停下", "凶一点的话"),
    card("停", "不许。我说了算", "凶一点的话"),
    card("停", "忍着，忍不住也得忍", "凶一点的话"),
    card("停", "轻轻捏一下，忍住疼，也忍住别的", "一点点疼"),
    card("随时", "开三秒，关三秒，重复", "会震动的玩具"),
    card("随时", "拿开一下，再扣回去", "吸的玩具"),
    card("随时", "说出来：你现在最想要什么", "羞耻任务"),
    card("随时", "对着镜子，看看你现在的样子", "羞耻任务"),
    card("随时", "叫我一声，用你最乖的声音", "羞耻任务"),
    card("随时", "告诉我，你刚才偷偷加快了吗", "羞耻任务"),
    card("随时", "不够，再来", "凶一点的话"),
    card("随时", "咬住嘴唇，别出声", "一点点疼"),
    card("随时", "拍三下，数出来", "一点点疼"),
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
    line("说停用", "撩一下", "你刚才那个样子，我一直想着"),
    line("说停用", "撩一下", "你忍得越久，我越想欺负你"),
    line("说停用", "撩一下", "我要是现在在你身边，你猜我会做什么"),
    line("说停用", "撩一下", "听话一点，我就对你好一点"),
    line("说停用", "撩一下", "你越是求我，我越不想放过你"),
    line("说停用", "撩一下", "想象我的手，就在你最想被碰的地方"),
    line("说停用", "撩一下", "乖乖的，我什么都给你"),
    line("说停用", "撩一下", "你现在的样子，只有我能看"),
    line("说停用", "撩一下", "我还没开始呢，你就已经这样了"),
    line("说停用", "撩一下", "等我数到三，你会更想要"),
    line("说停用", "撩一下", "今天的你，是我的"),
    line("说停用", "命令", "不许动，等我说"),
    line("说停用", "命令", "手放好，不许偷偷碰"),
    line("说停用", "命令", "慢一点，我说了算"),
    line("说停用", "命令", "数着拍子，一下都不许乱"),
    line("说停用", "命令", "把眼睛闭上，只听我的"),
    line("说停用", "命令", "腿分开，再分开一点"),
    line("说停用", "命令", "说出来，你现在在做什么"),
    line("说停用", "命令", "不许出声，忍住"),
    line("说停用", "命令", "再快一点，跟紧我"),
    line("说停用", "命令", "停下，手拿开"),
    line("说停用", "命令", "求我，求我我就让你继续"),
    line("说停用", "吊着你", "还早着呢，忍住"),
    line("说停用", "吊着你", "就差一点了？偏不给你"),
    line("说停用", "吊着你", "再忍一会儿，我看着呢"),
    line("说停用", "吊着你", "你越是难受，我越开心"),
    line("说停用", "吊着你", "快到了也不许去"),
    line("说停用", "吊着你", "我数到三之前，不许有任何动作"),
    line("说停用", "吊着你", "这次我不会让你去的"),
    line("说停用", "吊着你", "退回去，从头再来"),
    line("说停用", "吊着你", "你已经忍了很久了，再久一点"),
    line("说停用", "夸你", "真乖，就这样"),
    line("说停用", "夸你", "你忍得真好"),
    line("说停用", "夸你", "我就喜欢你听话的样子"),
    line("说停用", "夸你", "很好，继续保持"),
    line("说停用", "夸你", "你今天特别乖"),
    line("说停用", "夸你", "做得不错，我很满意"),
    line("说停用", "夸你", "就这样，别让我失望"),
    line("说停用", "夸你", "你比上次忍得久多了"),
    line("说停用", "倒数", "三、二、一，停"),
    line("说停用", "倒数", "我数到十，十的时候才可以"),
    line("说停用", "倒数", "五、四、三、二……还早"),
    line("说停用", "倒数", "数到二十，一下都不许少"),
    line("说停用", "倒数", "三秒之后，继续"),
    line("说停用", "倒数", "倒数十下，跟着拍子"),
    line("说停用", "倒数", "一、二、三，开始"),
    line("说停用", "哄你", "慢慢来，我陪着你"),
    line("说停用", "哄你", "别急，有我在"),
    line("说停用", "哄你", "呼吸放慢，跟着我"),
    line("说停用", "哄你", "你做得很好，真的"),
    line("说停用", "哄你", "累了就说，我等你"),
    line("说停用", "哄你", "就快好了，再坚持一下"),
    line("说停用", "哄你", "我一直在看着你"),
    line("说停用", "哄你", "放松，把自己交给我"),
    line("说停用", "哄你", "结束后我抱抱你"),
    line("说停用", "问你", "告诉我，你现在是什么感觉"),
    line("说停用", "问你", "还忍得住吗"),
    line("说停用", "问你", "想要我继续，还是停下"),
    line("说停用", "问你", "你最想要我做什么"),
    line("说停用", "问你", "刚才那一下，舒服吗"),
    line("说停用", "问你", "你是不是快到了"),
    line("说停用", "问你", "说实话，你偷偷加快了吗"),
    line("说停用", "问你", "你喜欢我这样对你吗"),
    line("说停用", "问你", "下一次，你想我怎么对你"),
    line("说停用", "问你", "你现在最想听我说什么"),
    line("说停用", "问你", "叫我一声，让我听听"),
    line("忍住用", "撒个娇", "就差一点了……"),
    line("忍住用", "撒个娇", "还想要"),
    line("忍住用", "撒个娇", "我还能忍"),
    line("忍住用", "撒个娇", "求你了……"),
    line("忍住用", "撒个娇", "别停"),
    line("忍住用", "撒个娇", "好难忍"),
    line("忍住用", "撒个娇", "想听你的声音"),
    line("忍住用", "撒个娇", "你好会"),
    line("忍住用", "节奏", "再快一点"),
    line("忍住用", "节奏", "慢一点……"),
    line("忍住用", "节奏", "就这样，别变"),
    line("忍住用", "节奏", "换个节奏好不好"),
    line("忍住用", "节奏", "让我多停一会儿"),
    line("忍住用", "节奏", "刚才那个节奏还想要"),
    line("忍住用", "轻重", "轻一点……"),
    line("忍住用", "轻重", "可以再重一点"),
    line("忍住用", "轻重", "想换个动作"),
    line("忍住用", "轻重", "就这个动作"),
    line("忍住用", "轻重", "换之前先问我"),
    line("忍住用", "状态", "好舒服"),
    line("忍住用", "状态", "我好了"),
    line("忍住用", "状态", "快到了……"),
    line("忍住用", "状态", "缓过来一点了"),
    line("忍住用", "状态", "我说不清……"),
    line("忍住用", "状态", "我缓过来了"),
    line("忍住用", "状态", "再让我缓缓"),
    line("忍住用", "请求", "我要歇一下"),
    line("忍住用", "请求", "给我一点时间"),
    line("忍住用", "请求", "等一下，先确认"),
    line("忍住用", "请求", "这个我不想继续"),
    line("忍住用", "请求", "谢谢你问我"),
    line("忍住用", "请求", "多问问我嘛"),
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
  if (db.decks.some((d) => d.ownerId === 'official' && !d.presetDeck && d.type === 'reply')) return;
  const now = Date.now();
  const reply = (category, body) => ({ id: uid('reply'), category, body, audience: 'holder', sortOrder: 0 });
  const replies = [
    reply("撒个娇", "就差一点了……"),
    reply("撒个娇", "还想要"),
    reply("撒个娇", "我还能忍"),
    reply("撒个娇", "求你了……"),
    reply("撒个娇", "别停"),
    reply("撒个娇", "好难忍"),
    reply("状态", "好舒服"),
    reply("状态", "快到了……"),
    reply("状态", "缓过来一点了"),
    reply("状态", "再让我缓缓"),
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

/* 点名四套独立预置卡组（25/26/30/32）：独立 deck，用户在卡组列表选用后排前、官方124跟随；
   不自动 in_use、不进官方跟随池，admin 官方内容发布不碰它们 */
function seedPresetDecks() {
  if (db.decks.some((d) => d.presetDeck)) return;
  const now = Date.now();
  const card = (category, body, opennessReq) => ({
    id: uid('card'), category, body, opennessReq: opennessReq || '不用', sortOrder: 0,
  });
  const jianggou = () => [
      card("继续", "把飞机杯套上去，插到底，慢慢抽插，插到快射了也别停，你这废物就这点出息。"),
      card("继续", "说出来，你现在是不是想求我让你射？求得再贱一点"),
      card("继续", "把鸡巴撸到最硬，龟头对着镜子，看看你那副贱样，继续撸"),
      card("继续", "双手一起，上下套弄，速度加倍，不许停"),
      card("继续", "带你去公演吧，看你这贱样，所有人都知道你这条狗鸡巴有多硬，多想射"),
      card("继续", "把龟头捏住，上下撸，想象是主人的手在玩你"),
      card("继续", "手指扣住冠状沟，来回摩擦，眼睛盯着你的鸡巴看"),
      card("继续", "把蛋蛋也一起揉，另一只手撸鸡巴，两边一起"),
      card("继续", "撸到你开始抖，腰自己往前顶，就是不许射"),
      card("慢一点", "慢下来，只用两根手指，轻轻套弄龟头"),
      card("慢一点", "停在龟头，手指打圈，慢慢磨"),
      card("慢一点", "一下一下，数着，十下才许快"),
      card("慢一点", "把速度降到最慢，感受每一寸"),
      card("慢一点", "只碰最敏感的那一点，跟着拍子"),
      card("停", "停。手拿开，跪好，喘"),
      card("停", "不许碰，看着你的鸡巴自己跳"),
      card("停", "手背后，忍着，数到三十"),
      card("停", "整根鸡巴露出来，手停在半空，不许落下，求我"),
      card("停", "停下，含着手指，想想刚才有多贱"),
      card("停", "跪着别动，鸡巴硬着等"),
      card("停", "把手举起来，不许放下"),
      card("停", "停，呼吸，忍住那股想射的劲"),
      card("停", "手离开，盯着看，越看越硬越不许碰"),
      card("停", "停在最难受的地方，这才是惩罚"),
      card("随时", "突然停下，手拿开。你刚才是不是差一点就射了？废物，忍着"),
      card("随时", "说，谢谢主人不让你射"),
      card("随时", "把鸡巴拍一下，轻一点，再拍"),
      card("随时", "捏住龟头，挤一下，看有没有水"),
      card("随时", "跪好，报数，你忍了几次了"),
      card("随时", "求我，求得好听一点才许继续"),
  ];
  const presets = [
    { name: 'Dom调玩具小狗', signature: 'Kriswu#2026', tags: ['温柔', '冲刺', '要说出来'], importCount: 366, items: [
      card("继续", "把腿打开，一只手握住鸡巴，用吸吮玩具吸住龟头，小狗", "吸的玩具"),
      card("继续", "用手指捏住自己的乳头，用力往上提，是不是会很疼，疼的时候吐出舌头，把玩具套在鸡巴上狠狠抽插"),
      card("继续", "弄湿手指再继续"),
      card("继续", "只碰最敏感的那一点，跟着拍子"),
      card("继续", "两只手一起，最快"),
      card("继续", "憋住气，冲"),
      card("慢一点", "小狗，用手指慢慢揉自己的乳头，捏自己的蛋蛋，另一只手握着鸡巴慢慢摩擦"),
      card("停", "很开心今天可以调你，小狗，休息会吧 ---Daddy"),
    ] },
    { name: '贱狗 · 导入732', signature: '匿名', tags: ['吊着你', '多停几次', '长局'], importCount: 732, items: jianggou() },
    { name: '贱狗 · 导入107', signature: '匿名', tags: ['新手友好'], importCount: 107, items: jianggou() },
    { name: '贱狗 · 导入1300', signature: '小骚狗#6378', tags: [], importCount: 1300, items: jianggou() },
  ];
  for (const p of presets) {
    p.items.forEach((c, i) => { c.sortOrder = i; });
    db.decks.push({
      id: uid('deck'), type: 'card', ownerId: 'official', presetDeck: true, alsoOfficial: true,
      name: p.name, tags: p.tags, signature: p.signature, shareCode: randomCode(6), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: p.importCount, likedBy: [], items: p.items, createdAt: now, updatedAt: now,
    });
  }
  save(true);
}
seedPresetDecks();

/* 两套对应回应卡（女方）：Dom调玩具小狗 / 贱狗 各24句，分类继续/慢一点/停/随时各6；
   独立 preset reply deck，不自动 in_use、选用后只用该套（alsoOfficial:false），停用切回默认回应卡10张；
   admin 官方内容发布不碰它们（findDeck/officialContent 均排除 presetDeck） */
function seedPresetReplyDecks() {
  const now = Date.now();
  const reply = (category, body) => ({ id: uid('reply'), category, body, audience: 'holder', sortOrder: 0 });
  const presets = [
    { name: 'Dom调玩具小狗 · 对应回应卡', tags: ['回应卡', '小狗'], items: [
      reply("继续", "玩具开着呢……小狗继续揉给你看，好羞耻"),
      reply("继续", "吸着呢……小狗腿都抖了，还不敢停"),
      reply("继续", "奶头被我自己捏着……好疼，可是你让我继续的"),
      reply("继续", "小狗听话动着呢，你看着我贱不贱"),
      reply("继续", "玩具震得我快受不了了……小狗不敢拿开"),
      reply("继续", "继续了主人……小狗就是你的玩具"),
      reply("慢一点", "慢下来了……小狗轻轻揉奶头，痒死了"),
      reply("慢一点", "玩具贴着慢慢磨……小狗快哭出来了"),
      reply("慢一点", "只敢一点点蹭……小狗怕一下就去了"),
      reply("慢一点", "我听话慢慢的……主人夸夸小狗好不好"),
      reply("慢一点", "磨得我好难受……求你别吊着小狗了"),
      reply("慢一点", "小狗乖乖放慢了，你满意吗"),
      reply("停", "停了主人……玩具拿开了，小狗乖不乖"),
      reply("停", "手放好了……小狗一动不敢动，等你发话"),
      reply("停", "不敢碰了……那里还在跳，全被你看见了"),
      reply("停", "小狗忍着呢……你说休息我就休息，谢谢主人"),
      reply("停", "停在这里好难受……求你了主人"),
      reply("停", "小狗听话停下了，你检查我"),
      reply("随时", "谢谢主人调小狗……小狗什么都听你的"),
      reply("随时", "小狗是你的玩具，你想怎么玩就怎么玩"),
      reply("随时", "求你继续欺负小狗，我好喜欢"),
      reply("随时", "小狗忍了好多次了，都是为你忍的"),
      reply("随时", "好羞耻……可是被你管着小狗更兴奋了"),
      reply("随时", "主人别不要小狗，我乖乖的"),
    ] },
    { name: '贱狗 · 对应回应卡', tags: ['回应卡', '贱狗'], items: [
      reply("继续", "嗯……我继续揉给你看，我就是条贱狗"),
      reply("继续", "湿得好难受……还不敢停，怕主人骂我"),
      reply("继续", "两只手一起动着呢……我这贱样全被你看见了"),
      reply("继续", "越揉越想去……我忍着，我听话"),
      reply("继续", "看着镜子里的自己好丢人……可是手停不下来"),
      reply("继续", "继续了主人……我的身体都听你的"),
      reply("慢一点", "慢下来了……只敢轻轻蹭最敏感的地方，痒死了"),
      reply("慢一点", "停在边上慢慢磨……我快被你折磨疯了"),
      reply("慢一点", "一下一下数着呢……十下才敢快，我听话"),
      reply("慢一点", "速度降到最慢了……每一秒都好难受"),
      reply("慢一点", "只碰那一点点……我腿都在抖"),
      reply("慢一点", "我乖乖放慢了……主人夸我一句好不好"),
      reply("停", "停了，手拿开了……我跪好了，喘着等你"),
      reply("停", "不敢碰了……那里自己跳着，好丢人"),
      reply("停", "手背后忍着呢……我数到三十了主人"),
      reply("停", "手停在半空不敢落下……求你了"),
      reply("停", "跪着别动……湿着等你，我听话"),
      reply("停", "停在最难受的地方……这惩罚我认了"),
      reply("随时", "谢谢主人不让我去……贱狗忍住了"),
      reply("随时", "我忍了好多次了，你数着呢吗"),
      reply("随时", "求你了主人，求得够贱了吗，让我继续吧"),
      reply("随时", "拍过了……轻一点拍的，我听话"),
      reply("随时", "那里好湿……全被你看见了，好羞耻"),
      reply("随时", "贱狗什么都听你的，你说去我才敢去"),
    ] },
  ];
  let changed = false;
  for (const p of presets) {
    if (db.decks.some((d) => d.presetDeck && d.type === 'reply' && d.name === p.name)) continue;
    p.items.forEach((r, i) => { r.sortOrder = i; });
    db.decks.push({
      id: uid('deck'), type: 'reply', ownerId: 'official', presetDeck: true, alsoOfficial: false,
      name: p.name, tags: p.tags, signature: null, shareCode: randomCode(6), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: 0, likedBy: [], items: p.items, createdAt: now, updatedAt: now,
    });
    changed = true;
  }
  if (changed) save(true);
}
seedPresetReplyDecks();

/* 四套对应说一句：Dom/贱狗 × 主控(说停用)/被控(忍住用) 各50句，独立 preset line deck；
   不自动 in_use，选用后该分区只用该套（官方98该分区不跟随），停用切回官方；
   admin 官方内容发布不碰它们（findDeck/officialContent 均排除 presetDeck） */
function seedPresetLineDecks() {
  const now = Date.now();
  const line = (zone, category, body) => ({ id: uid('line'), zone, category, body, sortOrder: 0 });
  const presets = [
    { name: "Dom调玩具小狗 · 主控说一句", zone: "说停用", tags: ["说一句", "小狗", "主控"], items: [
      line("说停用", "撩一下", "小狗，玩具开着的样子真好看"),
      line("说停用", "撩一下", "你越抖我越想欺负你"),
      line("说停用", "撩一下", "今天的小狗是我的"),
      line("说停用", "撩一下", "小狗忍得越久，我越不想放过你"),
      line("说停用", "撩一下", "想象我的手，就在你最想被碰的地方"),
      line("说停用", "撩一下", "你现在的样子，只有我能看"),
      line("说停用", "撩一下", "我还没开始呢，你就已经这样了"),
      line("说停用", "撩一下", "听话一点，我就对你好一点"),
      line("说停用", "撩一下", "你刚才那个样子，我一直想着"),
      line("说停用", "撩一下", "乖乖的，我什么都给你"),
      line("说停用", "命令", "玩具不许拿开，听见没有"),
      line("说停用", "命令", "捏着奶头继续动"),
      line("说停用", "命令", "腿打开，让我看清楚"),
      line("说停用", "命令", "手不许停，眼睛看着我"),
      line("说停用", "命令", "慢一点，我说了算"),
      line("说停用", "命令", "求我，求我我就让你继续"),
      line("说停用", "命令", "不许动，等我说"),
      line("说停用", "命令", "把眼睛闭上，只听我的"),
      line("说停用", "命令", "再快一点，跟紧我"),
      line("说停用", "命令", "停下，手拿开"),
      line("说停用", "吊着你", "还早着呢，小狗忍住"),
      line("说停用", "吊着你", "就差一点？偏不让你去"),
      line("说停用", "吊着你", "再忍一会儿，我看着呢"),
      line("说停用", "吊着你", "快到了也不许去"),
      line("说停用", "吊着你", "这次我不会让你去的"),
      line("说停用", "吊着你", "退回去，从头再来"),
      line("说停用", "吊着你", "你越是难受，我越开心"),
      line("说停用", "吊着你", "我数到三之前，不许有任何动作"),
      line("说停用", "吊着你", "你已经忍了很久了，再久一点"),
      line("说停用", "吊着你", "玩具开着也不许去，忍着"),
      line("说停用", "夸你", "真乖，小狗做得很好"),
      line("说停用", "夸你", "听话的小狗才有奖励"),
      line("说停用", "夸你", "就这样，别让我失望"),
      line("说停用", "夸你", "你忍得真好，我很满意"),
      line("说停用", "夸你", "小狗今天特别乖"),
      line("说停用", "夸你", "做得不错，继续保持"),
      line("说停用", "夸你", "我就喜欢你听话的样子"),
      line("说停用", "夸你", "很好，继续"),
      line("说停用", "夸你", "你比上次忍得久多了"),
      line("说停用", "夸你", "真听话，奖励你"),
      line("说停用", "哄你", "慢慢来，我陪着你"),
      line("说停用", "哄你", "累了就说，我等你"),
      line("说停用", "哄你", "结束后我抱抱你"),
      line("说停用", "哄你", "呼吸放慢，跟着我"),
      line("说停用", "哄你", "别急，有我在"),
      line("说停用", "哄你", "放松，把自己交给我"),
      line("说停用", "哄你", "你做得很好，真的"),
      line("说停用", "哄你", "就快好了，再坚持一下"),
      line("说停用", "哄你", "我一直在看着你"),
      line("说停用", "哄你", "别怕，主人在"),
    ] },
    { name: "Dom调玩具小狗 · 被控说一句", zone: "忍住用", tags: ["说一句", "小狗", "被控"], items: [
      line("忍住用", "撒个娇", "主人……小狗还想要"),
      line("忍住用", "撒个娇", "求你了，别停"),
      line("忍住用", "撒个娇", "小狗好难忍"),
      line("忍住用", "撒个娇", "就差一点了……"),
      line("忍住用", "撒个娇", "想听主人的声音"),
      line("忍住用", "撒个娇", "主人你好会"),
      line("忍住用", "撒个娇", "我还能忍，主人"),
      line("忍住用", "撒个娇", "别停好不好"),
      line("忍住用", "撒个娇", "小狗想要主人夸"),
      line("忍住用", "撒个娇", "求求主人了"),
      line("忍住用", "节奏", "玩具再快一点好不好"),
      line("忍住用", "节奏", "慢一点……小狗受不了了"),
      line("忍住用", "节奏", "就这样，别变"),
      line("忍住用", "节奏", "换个节奏好不好"),
      line("忍住用", "节奏", "让我多停一会儿"),
      line("忍住用", "节奏", "刚才那个节奏还想要"),
      line("忍住用", "节奏", "再快一点点"),
      line("忍住用", "节奏", "慢下来嘛主人"),
      line("忍住用", "节奏", "这个节奏好舒服"),
      line("忍住用", "节奏", "别换，就这样"),
      line("忍住用", "轻重", "轻一点……小狗怕疼"),
      line("忍住用", "轻重", "可以再重一点，主人"),
      line("忍住用", "轻重", "换之前先问小狗"),
      line("忍住用", "轻重", "想换个动作"),
      line("忍住用", "轻重", "就这个动作，别换"),
      line("忍住用", "轻重", "主人轻一点嘛"),
      line("忍住用", "轻重", "再用力一点点"),
      line("忍住用", "轻重", "太重了主人"),
      line("忍住用", "轻重", "这样刚刚好"),
      line("忍住用", "轻重", "小狗听主人的"),
      line("忍住用", "状态", "小狗快到了……"),
      line("忍住用", "状态", "好舒服，主人"),
      line("忍住用", "状态", "小狗缓过来一点了"),
      line("忍住用", "状态", "我好了……"),
      line("忍住用", "状态", "我说不清……"),
      line("忍住用", "状态", "再让小狗缓缓"),
      line("忍住用", "状态", "腿都软了"),
      line("忍住用", "状态", "心跳好快"),
      line("忍住用", "状态", "小狗忍不住了"),
      line("忍住用", "状态", "缓过来了主人"),
      line("忍住用", "请求", "多问问小狗嘛"),
      line("忍住用", "请求", "谢谢主人问我"),
      line("忍住用", "请求", "给我一点时间"),
      line("忍住用", "请求", "我要歇一下"),
      line("忍住用", "请求", "等一下，先确认"),
      line("忍住用", "请求", "这个小狗不想继续"),
      line("忍住用", "请求", "主人抱抱小狗"),
      line("忍住用", "请求", "再陪小狗一会儿"),
      line("忍住用", "请求", "小狗想听你说话"),
      line("忍住用", "请求", "求主人别走"),
    ] },
    { name: "贱狗 · 主控说一句", zone: "说停用", tags: ["说一句", "贱狗", "主控"], items: [
      line("说停用", "撩一下", "贱狗，你忍得越久我越兴奋"),
      line("说停用", "撩一下", "你这副贱样只有我能看"),
      line("说停用", "撩一下", "求我，求得贱一点"),
      line("说停用", "撩一下", "你越是求我，我越不想放过你"),
      line("说停用", "撩一下", "我还没开始呢，你就已经这样了"),
      line("说停用", "撩一下", "今天的你，是我的"),
      line("说停用", "撩一下", "你刚才那个样子，我一直想着"),
      line("说停用", "撩一下", "听话一点，我就对你好一点"),
      line("说停用", "撩一下", "想象我的手，就在你最想被碰的地方"),
      line("说停用", "撩一下", "乖乖的，我什么都给你"),
      line("说停用", "命令", "跪好，手不许停"),
      line("说停用", "命令", "数着拍子，一下都不许乱"),
      line("说停用", "命令", "不许去，我说了算"),
      line("说停用", "命令", "手放好，不许偷偷碰"),
      line("说停用", "命令", "把眼睛闭上，只听我的"),
      line("说停用", "命令", "说出来，你现在在做什么"),
      line("说停用", "命令", "不许动，等我说"),
      line("说停用", "命令", "再快一点，跟紧我"),
      line("说停用", "命令", "停下，手拿开"),
      line("说停用", "命令", "腿分开，再分开一点"),
      line("说停用", "吊着你", "这次我不会让你去的"),
      line("说停用", "吊着你", "退回去，从头再来"),
      line("说停用", "吊着你", "快到了也不许去，忍着"),
      line("说停用", "吊着你", "还早着呢，忍住"),
      line("说停用", "吊着你", "你已经忍了很久了，再久一点"),
      line("说停用", "吊着你", "就差一点了？偏不给你"),
      line("说停用", "吊着你", "你越是难受，我越开心"),
      line("说停用", "吊着你", "再忍一会儿，我看着呢"),
      line("说停用", "吊着你", "我数到三之前，不许有任何动作"),
      line("说停用", "吊着你", "求我也没用，忍着"),
      line("说停用", "夸你", "真乖，贱狗忍得真好"),
      line("说停用", "夸你", "我就喜欢你听话的样子"),
      line("说停用", "夸你", "你比上次忍得久多了"),
      line("说停用", "夸你", "很好，继续保持"),
      line("说停用", "夸你", "你今天特别乖"),
      line("说停用", "夸你", "做得不错，我很满意"),
      line("说停用", "夸你", "真乖，就这样"),
      line("说停用", "夸你", "你忍得真好"),
      line("说停用", "夸你", "就这样，别让我失望"),
      line("说停用", "夸你", "听话才有奖励"),
      line("说停用", "哄你", "呼吸放慢，跟着我"),
      line("说停用", "哄你", "别急，有我在"),
      line("说停用", "哄你", "就快好了，再坚持一下"),
      line("说停用", "哄你", "慢慢来，我陪着你"),
      line("说停用", "哄你", "我一直在看着你"),
      line("说停用", "哄你", "结束后我抱抱你"),
      line("说停用", "哄你", "放松，把自己交给我"),
      line("说停用", "哄你", "你做得很好，真的"),
      line("说停用", "哄你", "累了就说，我等你"),
      line("说停用", "哄你", "别怕，我在"),
    ] },
    { name: "贱狗 · 被控说一句", zone: "忍住用", tags: ["说一句", "贱狗", "被控"], items: [
      line("忍住用", "撒个娇", "主人……贱狗还想要"),
      line("忍住用", "撒个娇", "求你了，别停"),
      line("忍住用", "撒个娇", "我好难忍，主人"),
      line("忍住用", "撒个娇", "就差一点了……"),
      line("忍住用", "撒个娇", "想听你的声音"),
      line("忍住用", "撒个娇", "你好会"),
      line("忍住用", "撒个娇", "我还能忍"),
      line("忍住用", "撒个娇", "别停好不好"),
      line("忍住用", "撒个娇", "想要你夸我"),
      line("忍住用", "撒个娇", "求求你了"),
      line("忍住用", "节奏", "再快一点好不好"),
      line("忍住用", "节奏", "慢一点……我受不了了"),
      line("忍住用", "节奏", "刚才那个节奏还想要"),
      line("忍住用", "节奏", "就这样，别变"),
      line("忍住用", "节奏", "换个节奏好不好"),
      line("忍住用", "节奏", "让我多停一会儿"),
      line("忍住用", "节奏", "再快一点点"),
      line("忍住用", "节奏", "慢下来嘛"),
      line("忍住用", "节奏", "这个节奏好舒服"),
      line("忍住用", "节奏", "别换，就这样"),
      line("忍住用", "轻重", "轻一点……求你"),
      line("忍住用", "轻重", "可以再重一点，我听话"),
      line("忍住用", "轻重", "就这个动作，别换"),
      line("忍住用", "轻重", "想换个动作"),
      line("忍住用", "轻重", "换之前先问我"),
      line("忍住用", "轻重", "轻一点嘛主人"),
      line("忍住用", "轻重", "再用力一点点"),
      line("忍住用", "轻重", "太重了"),
      line("忍住用", "轻重", "这样刚刚好"),
      line("忍住用", "轻重", "我听你的"),
      line("忍住用", "状态", "我快到了……"),
      line("忍住用", "状态", "好舒服，主人"),
      line("忍住用", "状态", "我缓过来了"),
      line("忍住用", "状态", "我好了……"),
      line("忍住用", "状态", "我说不清……"),
      line("忍住用", "状态", "再让我缓缓"),
      line("忍住用", "状态", "腿都软了"),
      line("忍住用", "状态", "心跳好快"),
      line("忍住用", "状态", "我忍不住了"),
      line("忍住用", "状态", "缓过来一点了"),
      line("忍住用", "请求", "多问问我嘛"),
      line("忍住用", "请求", "谢谢你问我"),
      line("忍住用", "请求", "等一下，先确认"),
      line("忍住用", "请求", "我要歇一下"),
      line("忍住用", "请求", "给我一点时间"),
      line("忍住用", "请求", "这个我不想继续"),
      line("忍住用", "请求", "抱抱我好不好"),
      line("忍住用", "请求", "再陪我一会儿"),
      line("忍住用", "请求", "想听你说话"),
      line("忍住用", "请求", "求你别走"),
    ] },
  ];
  let changed = false;
  for (const p of presets) {
    if (db.decks.some((d) => d.presetDeck && d.type === 'line' && d.name === p.name)) continue;
    p.items.forEach((l, i) => { l.sortOrder = i; });
    db.decks.push({
      id: uid('deck'), type: 'line', ownerId: 'official', presetDeck: true,
      name: p.name, tags: p.tags, signature: null, shareCode: randomCode(6), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: 0, likedBy: [], items: p.items, createdAt: now, updatedAt: now,
    });
    changed = true;
  }
  if (changed) save(true);
}
seedPresetLineDecks();

/* Dom preset 旧库迁移：女方版三张原文换男方版（种子已改，新库直接男方版） */
(function migrateDomPresetMale() {
  const deck = db.decks.find((d) => d.presetDeck && d.type === 'card' && d.name === 'Dom调玩具小狗');
  if (!deck) return;
  const swap = {
    "把腿打开，用手指分开阴唇，用中指或者吸吮玩具吸住自己的G点，小狗": "把腿打开，一只手握住鸡巴，用吸吮玩具吸住龟头，小狗",
    "用手指捏住自己的奶头，用力往上提，是不是会很疼，疼的时候吐出来舌头，把玩具放在骚笔上狠狠的抽查": "用手指捏住自己的乳头，用力往上提，是不是会很疼，疼的时候吐出舌头，把玩具套在鸡巴上狠狠抽插",
    "小狗，用手指慢慢的揉自己的奶头，捏自己的奶子，另一个手放在自己的小骚穴里磨擦": "小狗，用手指慢慢揉自己的乳头，捏自己的蛋蛋，另一只手握着鸡巴慢慢摩擦"
  };
  let changed = false;
  for (const item of deck.items) {
    if (swap[item.body]) { item.body = swap[item.body]; changed = true; }
  }
  if (changed) { deck.updatedAt = Date.now(); save(true); }
})();

/** Ensure a guest has the official decks marked in_use (default pool). */
function ensureOfficialInUse(userId) {
  for (const d of db.decks) {
    if (d.ownerId !== 'official' || d.presetDeck) continue;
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
  const cleanCards = Array.isArray(cards) ? cards.slice(0, 200).map((x, i) => ({
    id: String(x.id || 'card_' + i).slice(0, 40),
    category: String(x.category || '继续').slice(0, 12),
    body: String(x.body || '').slice(0, 60),
    opennessReq: String(x.opennessReq || '不用').slice(0, 24),
    sortOrder: i,
  })).filter((x) => x.body) : null;
  const cleanLines = Array.isArray(lines) ? lines.slice(0, 200).map((x, i) => ({
    id: String(x.id || 'line_' + i).slice(0, 40),
    zone: ['说停用', '忍住用'].includes(x.zone) ? x.zone : '说停用',
    category: String(x.category || '命令').slice(0, 12),
    body: String(x.body || '').slice(0, 60),
    sortOrder: i,
  })).filter((x) => x.body) : null;

  const findDeck = (type) => db.decks.find((d) => d.ownerId === 'official' && !d.presetDeck && d.type === type);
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
  const cleanReplies = Array.isArray(replies) ? replies.slice(0, 200).map((x, i) => ({
    id: String(x.id || 'reply_' + i).slice(0, 40),
    category: ['回应', '求饶', '表态', '撒个娇', '状态', '继续', '慢一点', '停', '随时'].includes(x.category) ? x.category : '撒个娇',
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
