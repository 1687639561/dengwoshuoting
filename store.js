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
  // 6 位数字空间 + 与现有游客查重，避免百人量级碰撞
  for (let i = 0; i < 50; i++) {
    const no = '#' + (100000 + Math.floor(Math.random() * 900000));
    if (typeof db === 'undefined' || !db.guests.some((g) => g.displayNo === no)) return no;
  }
  return '#' + Date.now().toString().slice(-6);
}
function uniqueShareCode() {
  for (let i = 0; i < 50; i++) {
    const code = randomCode(6);
    if (typeof db === 'undefined' || !db.decks.some((d) => d.shareCode === code)) return code;
  }
  return randomCode(8);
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
const DEFAULT_TITLES = TITLES.map((t) => Object.assign({}, t));
function cleanTitles(list) {
  if (!Array.isArray(list)) return [];
  const byLevel = new Map();
  list.forEach((t, i) => {
    if (!t || typeof t !== 'object') return;
    const name = String(t.name || '').trim().slice(0, 20);
    if (!name) return;
    let level = Math.round(Number(t.level));
    if (!Number.isFinite(level) || level < 1) level = i + 1;
    // 后台格式「等级|称号|说明」没有 exp：按等级取默认阈值（超表则递增），带 exp 的以 exp 为准
    let exp = Number(t.exp);
    if (!Number.isFinite(exp) || exp < 0) {
      const d = DEFAULT_TITLES.find((x) => x.level === level);
      exp = d ? d.exp : DEFAULT_TITLES[DEFAULT_TITLES.length - 1].exp + (level - DEFAULT_TITLES.length) * 500;
    }
    byLevel.set(level, { level, name, desc: String(t.desc || '').slice(0, 60), exp: Math.round(exp) });
  });
  const clean = [...byLevel.values()].sort((a, b) => a.exp - b.exp || a.level - b.level);
  // 阈值必须严格递增，否则高等级永远够不着
  for (let i = 1; i < clean.length; i++) if (clean[i].exp <= clean[i - 1].exp) clean[i].exp = clean[i - 1].exp + 1;
  if (clean.length) clean[0].exp = Math.min(clean[0].exp, 0);
  return clean.slice(0, 50);
}
function setTitles(list) {
  const clean = cleanTitles(list);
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
    sprint: true,
    officialContent: true,
    report: true,
    feedback: true,
    danmaku: true,
    gray: { enabled: false, percent: 0, whitelist: [] },
  };
}
/** Rule defaults mirror the CFG subset that server.js is allowed to override. */
function defaultRules() {
  return {
    tickMs: 100, sampleMs: 1000, countdownMs: 3000, reconnectGraceMs: 300000,
    waitingTtlMs: 30 * 60000, settledRetentionMs: 10 * 60000,
    matchTimeoutMs: 60000, waitlistConfirmMs: 30000,
    drainRate: 3.3, ebbRate: 8, ebbDecay: 0.5,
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
    /* 舞台样式：live2d=Live2D 舞台（默认），original=原版大字舞台；live2d 为其效果开关 */
    stage: { mode: 'live2d', live2d: { fxMaster: true, frequencyFx: true, splash: true, bubbles: true } },
    /* 对局布局：live=直播布局（默认），original=原版布局；后台「布局设置」模块切换 */
    layout: 'live',
    /* 节拍声音：classic/muyu/drum/heartbeat/tick/drop，后台「声音设置」切换 */
    sound: { beatStyle: 'classic', realSfx: true },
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

/* 清洗官方卡/说一句/回应卡数组（null 元素安全，正文上限 200 字不再静默砍到 60） */
function cleanOfficialList(list, kind) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, 300).filter((x) => x && typeof x === 'object').map((x, i) => {
    const body = String(x.body || '').slice(0, 200);
    if (kind === 'card') return {
      id: String(x.id || 'card_' + i).slice(0, 40),
      category: String(x.category || '继续').slice(0, 24), body,
      opennessReq: String(x.opennessReq || '不用').slice(0, 24), sortOrder: i,
    };
    if (kind === 'line') return {
      id: String(x.id || 'line_' + i).slice(0, 40),
      zone: ['说停用', '忍住用'].includes(x.zone) ? x.zone : '说停用',
      category: String(x.category || '命令').slice(0, 24), body, sortOrder: i,
    };
    return {
      id: String(x.id || 'reply_' + i).slice(0, 40),
      category: String(x.category || '撒个娇').slice(0, 24), body,
      audience: 'holder', sortOrder: i,
    };
  }).filter((x) => x.body.trim());
}

/**
 * normalizeAdminConfig(input, opts)
 * opts.base   部分保存的底：缺失字段保留 base 现行值，不再打回默认（M21/B10）
 * opts.sparse 稀疏模式（灰度/定时 override）：只保留 input 实际给出的字段，
 *             合并时不会用默认值盖掉主配置（B3/P6）
 */
function normalizeAdminConfig(input, opts) {
  opts = opts || {};
  const sparse = !!opts.sparse;
  const base = sparse ? {} : clone(opts.base && typeof opts.base === 'object' ? opts.base : defaultAdminConfig());
  if (!input || typeof input !== 'object' || Array.isArray(input)) return sparse ? {} : base;
  const out = base;
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  const has = (k) => input[k] !== undefined;
  if (Array.isArray(input.announcements)) {
    out.announcements = input.announcements.slice(0, 20)
      .filter((a) => a && typeof a === 'object')
      .map((a, i) => ({
        id: String(a.id || 'a' + (i + 1)),
        title: String(a.title || '').slice(0, 60),
        body: String(a.body || '').slice(0, 400),
        publishedAt: Number(a.publishedAt) || Date.now(),
      })).filter((a) => a.title || a.body);
  }
  if (input.texts && typeof input.texts === 'object' && !Array.isArray(input.texts)) {
    const texts = sparse ? {} : Object.assign({}, out.texts || {});
    for (const [k, v] of Object.entries(input.texts).slice(0, 200)) {
      texts[String(k).slice(0, 60)] = String(v == null ? '' : v).slice(0, 500);
    }
    out.texts = texts;
  }
  if (input.quick && typeof input.quick === 'object') {
    const clean = (arr) => Array.isArray(arr) ? arr.slice(0, 40).map((x) => String(x).slice(0, 64)).filter(Boolean) : [];
    out.quick = { run: clean(input.quick.run), stop: clean(input.quick.stop) };
  }
  if (Array.isArray(input.emojis)) {
    // 按码点截断，避免截坏 ZWJ 组合表情
    out.emojis = input.emojis.slice(0, 40).map((x) => [...String(x)].slice(0, 8).join('')).filter(Boolean);
  }
  if (input.cheers && typeof input.cheers === 'object') {
    const clean = (arr) => Array.isArray(arr) ? arr.slice(0, 40).map((x) => String(x).slice(0, 48)).filter(Boolean) : [];
    out.cheers = { praise: clean(input.cheers.praise), tease: clean(input.cheers.tease), watch: clean(input.cheers.watch) };
  }
  if (input.style && typeof input.style === 'object') {
    out.style = {
      mode: input.style.mode === 'bpm' ? 'bpm' : 'fixed',
      styleId: /^N(0[1-9]|1[0-2])$/.test(String(input.style.styleId || '')) ? String(input.style.styleId) : 'N01',
    };
  }
  if (input.sprint && typeof input.sprint === 'object') {
    const sp = input.sprint;
    const prev = (!sparse && out.sprint && typeof out.sprint === 'object') ? out.sprint : {};
    out.sprint = {
      durationSec: num(sp.durationSec, prev.durationSec != null ? prev.durationSec : 20, 10, 60),
      stepSec: num(sp.stepSec, prev.stepSec != null ? prev.stepSec : 5, 1, 30),
      minSec: num(sp.minSec, prev.minSec != null ? prev.minSec : 10, 5, 60),
      maxSec: num(sp.maxSec, prev.maxSec != null ? prev.maxSec : 60, 10, 180),
      dwellBeats: num(sp.dwellBeats, prev.dwellBeats != null ? prev.dwellBeats : 2, 1, 4),
      randomMode: sp.randomMode === 'uniform' || sp.randomMode === 'weighted' ? sp.randomMode : (prev.randomMode || 'weighted'),
      copies: Array.isArray(sp.copies) ? sp.copies.slice(0, 30)
        .filter((c) => c && typeof c === 'object')
        .map((c, i) => ({
          id: String(c.id || 's' + (i + 1)).slice(0, 40),
          text: String(c.text || '').slice(0, 24),
          weight: num(c.weight, 5, 1, 10),
          status: ['enabled', 'draft', 'disabled'].includes(c.status) ? c.status : 'draft',
          isFallback: !!c.isFallback,
        })).filter((c) => c.text) : (prev.copies || []),
    };
  }
  if (input.edge && typeof input.edge === 'object') {
    const prev = (!sparse && out.edge) || {};
    out.edge = {
      width: num(input.edge.width, prev.width != null ? prev.width : 8, 2, 24),
      breath80: num(input.edge.breath80, prev.breath80 != null ? prev.breath80 : 2400, 300, 10000),
      breath100: num(input.edge.breath100, prev.breath100 != null ? prev.breath100 : 900, 200, 10000),
      enter80: num(input.edge.enter80, prev.enter80 != null ? prev.enter80 : 80, 1, 100),
      exit80: num(input.edge.exit80, prev.exit80 != null ? prev.exit80 : 76, 0, 100),
      enter100: num(input.edge.enter100, prev.enter100 != null ? prev.enter100 : 100, 1, 100),
      exit100: num(input.edge.exit100, prev.exit100 != null ? prev.exit100 : 96, 0, 100),
    };
  }
  // 官方内容三字段必须保留：草稿/历史快照/回滚都靠它（H11/B2）
  if (has('officialCards')) out.officialCards = cleanOfficialList(input.officialCards, 'card');
  if (has('officialLines')) out.officialLines = cleanOfficialList(input.officialLines, 'line');
  if (has('officialReplies')) out.officialReplies = cleanOfficialList(input.officialReplies, 'reply');
  // 灰度：{enabled,percent,whitelist,config:{override}}，override 稀疏清洗，不再自毁（B3）
  const grayIn = (input.grayConfig && typeof input.grayConfig === 'object') ? input.grayConfig
    : (input.gray && typeof input.gray === 'object' && (input.gray.config || input.gray.enabled !== undefined)) ? input.gray : null;
  if (grayIn) {
    out.grayConfig = {
      enabled: !!grayIn.enabled,
      percent: num(grayIn.percent != null ? grayIn.percent : grayIn.ratio, 0, 0, 100),
      whitelist: Array.isArray(grayIn.whitelist) ? grayIn.whitelist.slice(0, 200).map(String)
        : Array.isArray(grayIn.users) ? grayIn.users.slice(0, 200).map(String) : [],
      config: normalizeAdminConfig(grayIn.config && typeof grayIn.config === 'object' ? grayIn.config : {}, { sparse: true }),
    };
  } else if (input.grayConfig === null && !sparse) out.grayConfig = null;
  // 定时 override 稀疏清洗，支持布局/舞台/声音/冲刺/功能开关等全部公开字段（P6）
  if (Array.isArray(input.schedules)) {
    out.schedules = input.schedules.slice(0, 50).filter((s) => s && typeof s === 'object').map((s, i) => ({
      id: String(s.id || 'sch' + (i + 1)).slice(0, 40),
      startsAt: Number(s.startsAt) || 0,
      endsAt: Number(s.endsAt) || 0,
      enabled: s.enabled !== false,
      override: normalizeAdminConfig(s.override && typeof s.override === 'object' ? s.override : {}, { sparse: true }),
    }));
  } else if (Array.isArray(input.schedule) && !has('schedules')) {
    out.schedules = normalizeAdminConfig({ schedules: input.schedule }, { sparse: true }).schedules;
  }
  if (input.features && typeof input.features === 'object') {
    const f = input.features;
    const prev = (!sparse && out.features) || defaultFeatures();
    const bool = (v, d) => typeof v === 'boolean' ? v : d;
    const graySrc = (f.gray && typeof f.gray === 'object') ? f.gray : null;
    out.features = {
      maintenance: bool(f.maintenance, !!prev.maintenance),
      registrationPaused: bool(f.registrationPaused, !!prev.registrationPaused),
      matchingPaused: bool(f.matchingPaused, !!prev.matchingPaused),
      sprint: bool(f.sprint, prev.sprint !== false),
      officialContent: bool(f.officialContent, prev.officialContent !== false),
      report: bool(f.report, prev.report !== false),
      feedback: bool(f.feedback, prev.feedback !== false),
      danmaku: bool(f.danmaku, prev.danmaku !== false),
      gray: graySrc ? {
        enabled: !!graySrc.enabled,
        percent: num(graySrc.percent, 0, 0, 100),
        whitelist: Array.isArray(graySrc.whitelist) ? graySrc.whitelist.slice(0, 200).map(String) : [],
      } : clone(prev.gray || { enabled: false, percent: 0, whitelist: [] }),
    };
  }
  // grayConfig 与 features.gray 保持一致（任一入口保存都不自毁）
  if (!sparse && out.grayConfig && typeof out.grayConfig === 'object') {
    out.features = Object.assign(defaultFeatures(), out.features || {});
    out.features.gray = {
      enabled: !!out.grayConfig.enabled,
      percent: Number(out.grayConfig.percent) || 0,
      whitelist: Array.isArray(out.grayConfig.whitelist) ? out.grayConfig.whitelist.slice() : [],
    };
  }
  if (input.rules && typeof input.rules === 'object' && !Array.isArray(input.rules)) {
    const defaults = defaultRules();
    const rules = sparse ? {} : Object.assign({}, defaults, out.rules || {});
    for (const k of Object.keys(defaults)) {
      if (input.rules[k] === undefined) continue;
      const n = Number(input.rules[k]);
      if (Number.isFinite(n)) rules[k] = n;
    }
    // 只保留白名单键，未接线的进度模型参数不再下发/保存
    for (const k of Object.keys(rules)) if (!(k in defaults)) delete rules[k];
    out.rules = rules;
  }
  if (Array.isArray(input.titles)) {
    const clean = cleanTitles(input.titles);
    if (clean.length) out.titles = clean;
    else if (sparse) delete out.titles;
  }
  if (input.sensitive && typeof input.sensitive === 'object') {
    out.sensitive = {
      // 空串 = 清空联系方式正则，必须原样保留（B4）
      contactRe: typeof input.sensitive.contactRe === 'string'
        ? input.sensitive.contactRe.slice(0, 500)
        : (!sparse && out.sensitive ? out.sensitive.contactRe : DEFAULT_CONTACT_RE),
      bannedWords: Array.isArray(input.sensitive.bannedWords)
        ? input.sensitive.bannedWords.slice(0, 200).map((w) => String(w).slice(0, 40)).filter(Boolean)
        : (!sparse && out.sensitive ? out.sensitive.bannedWords : DEFAULT_BANNED_WORDS.slice()),
    };
  }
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
    const prev = (!sparse && out.stageFx) || fxDef.stageFx;
    out.stageFx = {
      preset: STAGE_FX_PRESETS.includes(input.stageFx.preset) ? input.stageFx.preset : prev.preset,
      layers: boolLayerMap(input.stageFx.layers, STAGE_FX_LAYERS, prev.layers || fxDef.stageFx.layers),
    };
  }
  if (input.sprintFx && typeof input.sprintFx === 'object') {
    const prev = (!sparse && out.sprintFx) || fxDef.sprintFx;
    out.sprintFx = {
      preset: SPRINT_FX_PRESETS.includes(input.sprintFx.preset) ? input.sprintFx.preset : prev.preset,
      layers: boolLayerMap(input.sprintFx.layers, SPRINT_FX_LAYERS, prev.layers || fxDef.sprintFx.layers),
    };
  }
  // 冲刺效果单源 sprintFx.layers；旧客户端只带 sprint.effects 时一次性迁入 sprintFx，不再双写
  if (!input.sprintFx && input.sprint && input.sprint.effects && out.sprintFx && out.sprintFx.layers) {
    for (const k of ['rings', 'flow', 'particles', 'orbit', 'copy']) {
      if (typeof input.sprint.effects[k] === 'boolean') out.sprintFx.layers[k] = input.sprint.effects[k];
    }
  }
  if (out.sprint) delete out.sprint.effects;
  if (input.stage && typeof input.stage === 'object') {
    const l2 = (input.stage.live2d && typeof input.stage.live2d === 'object') ? input.stage.live2d : {};
    const prevL2 = (!sparse && out.stage && out.stage.live2d) || {};
    const on = (v, d) => typeof v === 'boolean' ? v : d !== false;
    out.stage = {
      mode: input.stage.mode === 'live2d' || input.stage.mode === 'original'
        ? input.stage.mode : (!sparse && out.stage ? out.stage.mode : 'live2d'),
      live2d: {
        fxMaster: on(l2.fxMaster, prevL2.fxMaster),
        frequencyFx: on(l2.frequencyFx, prevL2.frequencyFx),
        splash: on(l2.splash, prevL2.splash),
        bubbles: on(l2.bubbles, prevL2.bubbles),
      },
    };
  }
  if (has('layout')) {
    if (input.layout === 'live' || input.layout === 'original') out.layout = input.layout;
    else if (sparse) delete out.layout;
    else if (out.layout !== 'live' && out.layout !== 'original') out.layout = 'live';
  } else if (!sparse && out.layout !== 'live' && out.layout !== 'original') out.layout = 'live';
  const BEAT_STYLES = ['classic', 'muyu', 'drum', 'heartbeat', 'tick', 'drop'];
  if (input.sound && typeof input.sound === 'object') {
    out.sound = {
      beatStyle: BEAT_STYLES.includes(input.sound.beatStyle) ? input.sound.beatStyle
        : (!sparse && out.sound ? out.sound.beatStyle : 'classic'),
      /* 真实音效默认开（替换原节拍为默认）；后台关掉才回节拍声音 */
      realSfx: typeof input.sound.realSfx === 'boolean' ? input.sound.realSfx
        : (!sparse && out.sound ? out.sound.realSfx !== false : true),
    };
  } else if (!sparse && (!out.sound || !BEAT_STYLES.includes(out.sound.beatStyle))) {
    out.sound = { beatStyle: 'classic', realSfx: true };
  } else if (!sparse && out.sound && out.sound.realSfx === undefined) {
    out.sound.realSfx = true;
  }
  if (!sparse) {
    // 补齐旧库/旧快照缺失字段（M22），不覆盖已有值
    const def = defaultAdminConfig();
    for (const k of Object.keys(def)) if (out[k] === undefined) out[k] = clone(def[k]);
    out.features = Object.assign(defaultFeatures(), out.features || {});
    out.features.gray = Object.assign({ enabled: false, percent: 0, whitelist: [] }, out.features.gray || {});
    if (!out.rules || typeof out.rules !== 'object') out.rules = defaultRules();
    if (!Array.isArray(out.titles) || !out.titles.length) out.titles = def.titles;
    if (!out.sensitive || typeof out.sensitive !== 'object') out.sensitive = defaultSensitive();
    if (!Array.isArray(out.schedules)) out.schedules = [];
  }
  return out;
}

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Fields that form the effective (published) config view on db.config. */
const CONFIG_FIELDS = [
  'announcements', 'texts', 'quick', 'emojis', 'cheers', 'style', 'stageFx', 'sprintFx', 'stage', 'layout', 'sound', 'sprint', 'edge',
  'officialCards', 'officialLines', 'officialReplies', 'grayConfig', 'schedules', 'features', 'rules',
  'titles', 'sensitive',
];
function configView() {
  const out = {};
  for (const k of CONFIG_FIELDS) out[k] = clone(db.config[k]);
  // 官方内容未随配置保存过时，用当前官方池填充，后台/快照不再恒 null（H11）
  if (!Array.isArray(out.officialCards) || !Array.isArray(out.officialLines) || !Array.isArray(out.officialReplies)) {
    const off = officialContent();
    if (!Array.isArray(out.officialCards)) out.officialCards = off.cards;
    if (!Array.isArray(out.officialLines)) out.officialLines = off.lines;
    if (!Array.isArray(out.officialReplies)) out.officialReplies = off.replies;
  }
  out.version = Number(db.config.version) || 0;
  out.publishedVersion = Number(db.config.publishedVersion) || 0;
  return out;
}
function effectiveConfig() { return configView(); }
/** 前台真正需要的字段白名单：敏感词表/规则/灰度白名单/定时/官方池一律不下发（H4/S6/B6） */
const PUBLIC_CONFIG_FIELDS = [
  'announcements', 'texts', 'quick', 'emojis', 'cheers', 'style',
  'stageFx', 'sprintFx', 'stage', 'layout', 'sound', 'sprint', 'edge',
];
function publicConfigView(full) {
  const src = full || configView();
  const out = {};
  for (const k of PUBLIC_CONFIG_FIELDS) out[k] = clone(src[k]);
  const f = src.features || {};
  out.features = {
    maintenance: !!f.maintenance,
    registrationPaused: !!f.registrationPaused,
    matchingPaused: !!f.matchingPaused,
    sprint: f.sprint !== false,
    officialContent: f.officialContent !== false,
    report: f.report !== false,
    feedback: f.feedback !== false,
    danmaku: f.danmaku !== false,
  };
  out.version = Number(src.version) || 0;
  out.publishedVersion = Number(src.publishedVersion) || 0;
  return out;
}
function publicConfig() { return publicConfigView(); }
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
  // 快照必须带当时的官方内容，回滚才能真恢复卡组（B2）；缺失时以当前官方池为准
  const off = officialContent();
  if (!Array.isArray(clean.officialCards) || !clean.officialCards.length) clean.officialCards = off.cards;
  if (!Array.isArray(clean.officialLines) || !clean.officialLines.length) clean.officialLines = off.lines;
  if (!Array.isArray(clean.officialReplies) || !clean.officialReplies.length) clean.officialReplies = off.replies;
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
  // 官方池与配置同一次发布落盘，不再先改池后存配置的部分提交（M12/M27）
  setOfficialContent(clean.officialCards, clean.officialLines, clean.officialReplies, true);
  save(true);
  return db.config.version;
}
function rollbackConfig(version, meta) {
  const target = db.configHistory.find((h) => h.version === Number(version));
  if (!target) return null;
  const clean = normalizeAdminConfig(target.config, { base: target.config });
  const newVersion = publishConfig(clean, {
    publishedBy: (meta && meta.publishedBy) || '',
    note: '回滚到 v' + target.version + ((meta && meta.note) ? ' · ' + meta.note : ''),
  });
  return { version: newVersion, config: configView() };
}
/** Save draft config; optionally publish it immediately. Returns {config,version}. */
function saveAdminConfig(config, publish, meta) {
  // 部分保存以现行草稿/已发布为底，缺失字段保留现行值（M21/B10）
  const clean = normalizeAdminConfig(config, { base: db.config.draft || configView() });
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
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('db.json 不是对象');
      db = Object.assign(emptyDb(), parsed);
    }
  }
} catch (e) {
  // db 损坏：原文件隔离备份，绝不静默覆盖；日志留痕后才空库启动（H2/S2）
  try {
    const backup = DB_PATH + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(DB_PATH, backup);
    console.error('[store] db.json 损坏（' + e.message + '），原文件已隔离到 ' + backup + '，以空库启动');
  } catch (e2) {
    console.error('[store] db.json 损坏且隔离备份失败：' + e.message + ' / ' + e2.message);
  }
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
  // 旧库补齐新字段（stageFx/sprintFx/quick/emojis/cheers/style/sprint/edge/official* 等，M22）：
  // 以现行值为底 normalize 一遍，缺失填默认、已有值不覆盖；灰度旧结构一并修正
  const normalized = normalizeAdminConfig(cfg, { base: cfg });
  for (const k of CONFIG_FIELDS) cfg[k] = normalized[k];
  if (!cfg.rules || typeof cfg.rules !== 'object' || Array.isArray(cfg.rules) || !Object.keys(cfg.rules).length) cfg.rules = defaultRules();
  if (!Array.isArray(cfg.titles) || !cfg.titles.length) cfg.titles = def.titles;
  cfg.sensitive = Object.assign(defaultSensitive(), cfg.sensitive || {});
  if (!Array.isArray(cfg.sensitive.bannedWords)) cfg.sensitive.bannedWords = DEFAULT_BANNED_WORDS.slice();
  if (!Array.isArray(cfg.schedules)) cfg.schedules = [];
  if (!cfg.stage || typeof cfg.stage !== 'object') cfg.stage = clone(def.stage);
  if (cfg.layout !== 'live' && cfg.layout !== 'original') cfg.layout = def.layout;
  if (!cfg.sound || typeof cfg.sound !== 'object') cfg.sound = { beatStyle: 'classic', realSfx: true };
  if (cfg.sound.realSfx === undefined) cfg.sound.realSfx = true;
  /* 一次性迁移：掉线宽限 60s -> 5min。旧已发布配置里存的 60000 会覆盖新默认，
     首次启动时把各副本里的旧值改成 300000；之后后台再改多少都尊重（标记防重复）。 */
  if (!db._grace5mMigrated) {
    db._grace5mMigrated = true;
    const bump = (c) => { if (c && c.rules && Number(c.rules.reconnectGraceMs) === 60000) c.rules.reconnectGraceMs = 300000; };
    bump(cfg); bump(cfg.published); bump(cfg.draft); bump(cfg.grayConfig);
  }
  db.config = cfg;
  if (!db.config.published) db.config.published = clone(cfg);

  // 表结构修复：类型损坏重置、null 行剔除，启动不崩（M28 附带）
  for (const k of ['admins', 'auditLogs', 'configHistory', 'guests', 'decks', 'userDecks',
    'hearts', 'blocks', 'dms', 'games', 'gameEvents', 'messages', 'voiceIntros',
    'reports', 'feedback', 'invites', 'matchRecords']) {
    if (!Array.isArray(db[k])) db[k] = [];
    db[k] = db[k].filter((r) => r && typeof r === 'object');
  }
  if (!db.profiles || typeof db.profiles !== 'object' || Array.isArray(db.profiles)) db.profiles = {};
  for (const k of Object.keys(db.profiles)) {
    if (!db.profiles[k] || typeof db.profiles[k] !== 'object') delete db.profiles[k];
  }
  delete db.roomsArchive; // 只初始化从不写的死表

  for (const g of db.guests) {
    if (!g.status) g.status = 'active';
    if (g.banUntil == null) g.banUntil = 0;
    if (g.muteUntil == null) g.muteUntil = 0;
    if (g.sanctionReason == null) g.sanctionReason = '';
  }
  for (const d of db.decks) {
    if (!Array.isArray(d.items)) d.items = [];
    d.items = d.items.filter((x) => x && typeof x === 'object');
    if (!Array.isArray(d.tags)) d.tags = [];
    if (!Array.isArray(d.likedBy)) d.likedBy = [];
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

const TABLE_CAPS = {
  gameEvents: 20000, messages: 5000, dms: 20000, games: 5000,
  reports: 5000, feedback: 5000, invites: 2000, matchRecords: 2000, voiceIntros: 500,
};
function pruneTables() {
  for (const [k, cap] of Object.entries(TABLE_CAPS)) {
    if (Array.isArray(db[k]) && db[k].length > cap) db[k].splice(0, db[k].length - cap);
  }
}
let saveTimer = null;
function save(immediate) {
  const write = () => {
    saveTimer = null;
    try {
      pruneTables();
      const tmp = DB_PATH + '.tmp-' + process.pid;
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, JSON.stringify(db));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, DB_PATH);
    } catch (e) {
      console.error('[store] db 落盘失败：' + e.message);
    }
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
  if (!username || password.length < 6 || password.length > 128) throw new Error('INVALID_ADMIN_CREDENTIALS');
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
  if (pw.length < 6 || pw.length > 128) throw new Error('INVALID_ADMIN_CREDENTIALS');
  const { salt, passwordHash } = hashAdminPassword(pw);
  admin.salt = salt; admin.passwordHash = passwordHash;
  save(true);
  return adminView(admin);
}
function setAdminStatus(id, status) {
  const admin = findAdminById(id);
  if (!admin) return null;
  if (!['active', 'disabled'].includes(status)) throw new Error('INVALID_ADMIN_STATUS');
  if (status === 'disabled' && admin.role === 'super_admin') {
    const activeSupers = db.admins.filter((a) => a.role === 'super_admin' && a.status === 'active');
    if (activeSupers.length <= 1) throw new Error('LAST_SUPER_ADMIN');
  }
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
  const username = String(process.env.ADMIN_USER || 'admin').slice(0, 40);
  // 无 env 口令时随机生成并只在服务端日志打印一次，绝不写死默认口令（H3/S1）
  const fromEnv = typeof process.env.ADMIN_PASSWORD === 'string' && process.env.ADMIN_PASSWORD.length >= 6;
  const password = fromEnv ? process.env.ADMIN_PASSWORD : crypto.randomBytes(12).toString('base64url');
  if (!fromEnv) {
    console.warn('[store] 未设置 ADMIN_PASSWORD，已随机生成管理员口令（仅本次日志可见）：'
      + username + ' / ' + password + ' —— 请立即登录后台改密，或设置环境变量后重启。');
  }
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
  const hasBan = patch.banUntil != null && patch.banUntil !== '';
  const hasMute = patch.muteUntil != null && patch.muteUntil !== '';
  if (patch.banUntil != null) guest.banUntil = sanctionTime(patch.banUntil);
  if (patch.muteUntil != null) guest.muteUntil = sanctionTime(patch.muteUntil);
  if (patch.sanctionReason != null) guest.sanctionReason = String(patch.sanctionReason).slice(0, 200);
  const now = Date.now();
  if (patch.status && ['active', 'banned', 'muted'].includes(patch.status)) {
    guest.status = patch.status;
    // 选「正常」且没带到期时间 = 解除制裁，清掉残留 banUntil/muteUntil（M25）
    if (patch.status === 'active') {
      if (!hasBan) guest.banUntil = 0;
      if (!hasMute) guest.muteUntil = 0;
    }
    // 临时封禁/禁言：带未来到期时间时以到期为准，到期自动恢复
    if (patch.status === 'banned' && !hasBan) guest.banUntil = 0; // 0 = 永久（status 决定）
    if (patch.status === 'muted' && !hasMute) guest.muteUntil = 0;
  } else {
    guest.status = (guest.banUntil || 0) > now ? 'banned' : ((guest.muteUntil || 0) > now ? 'muted' : 'active');
  }
  save(true);
  return guest;
}
function isGuestBanned(guest) {
  if (!guest) return false;
  const until = Number(guest.banUntil) || 0;
  if (until > Date.now()) return true;
  return guest.status === 'banned' && !until; // 无到期时间的封禁才是永久
}
function isGuestMuted(guest) {
  if (!guest) return false;
  const until = Number(guest.muteUntil) || 0;
  if (until > Date.now()) return true;
  return guest.status === 'muted' && !until;
}
function guestReportCount(userId) {
  return db.reports.filter((r) => r.targetUserId === userId).length;
}

/* ------------------------------------------------------------------ moderation row updates */

function updateReport(id, patch) {
  const row = db.reports.find((r) => r.id === id);
  if (!row) return null;
  for (const k of ['status', 'conclusion', 'handlerId', 'handledAt']) {
    if (patch && patch[k] !== undefined) row[k] = patch[k];
  }
  save();
  return row;
}
function updateFeedback(id, patch) {
  const row = db.feedback.find((f) => f.id === id);
  if (!row) return null;
  for (const k of ['status', 'reply', 'handlerId', 'handledAt']) {
    if (patch && patch[k] !== undefined) row[k] = patch[k];
  }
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
      watchable: true,
      sameCityOnly: false,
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
      notifyHearts: true,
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
  // 容忍无连字符/空格输入：归一成 XXXX-XXXX-XXXX 再比对
  const compact = String(code).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const canonical = compact.length === 12
    ? compact.slice(0, 4) + '-' + compact.slice(4, 8) + '-' + compact.slice(8)
    : String(code).trim().toUpperCase();
  const h = sha256(canonical);
  return db.guests.find((g) => g.recoveryCodeHash === h) || null;
}
function rotateRecoveryCode(guest) {
  const recoveryCode = randomRecoveryCode();
  guest.recoveryCodeHash = sha256(recoveryCode);
  save(true);
  return recoveryCode;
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
  // 「今日/连续天数」按 Asia/Shanghai 计，不再用 UTC（凌晨 0-8 点错位）
  const shDate = (ts) => new Date(ts + 8 * 3600000).toISOString().slice(0, 10);
  const today = shDate(Date.now());
  if (guest.lastPlayDate !== today) {
    const yesterday = shDate(Date.now() - 86400000);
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

/* 种子版本：旧库首次升级时按正文 upsert 补齐扩容内容（官方162/说一句/回应/预置），
   不覆盖用户自建与管理员已改内容；标记落盘后管理员删卡不会被重启复活（H10） */
const SEED_VERSION = 2;
function seedUpsertItems(deck, seedItems) {
  if ((Number(db._seedVersion) || 0) >= SEED_VERSION) return false;
  // 种子升级：官方/预置池整体换成新种子（旧池是旧种子，叠加会重复膨胀到 194 张）；
  // 用户自建 deck 不在此列。标记落盘后管理员删改不再被复活。
  deck.items = seedItems;
  deck.items.forEach((x, i) => { x.sortOrder = i; });
  deck.updatedAt = Date.now();
  return true;
}
function seedDeck(deckFields, seedItems) {
  const existing = db.decks.find((d) => d.ownerId === 'official'
    && !!d.presetDeck === !!deckFields.presetDeck
    && d.type === deckFields.type
    && (!deckFields.presetDeck || d.name === deckFields.name));
  if (existing) { seedUpsertItems(existing, seedItems); return existing; }
  const deck = Object.assign({}, deckFields, { items: seedItems });
  db.decks.push(deck);
  return deck;
}
function seedOfficial() {
  const now = Date.now();
  const card = (category, body, opennessReq) => ({
    id: uid('card'), category, body, opennessReq: opennessReq || '不用', sortOrder: 0,
  });
  const cards = [
    card("继续", "在大腿内侧来回，就差一点，偏不碰小穴，母狗忍着"),
    card("继续", "指尖轻轻扫过奶头，跟着节拍揉"),
    card("继续", "围着阴蒂画小圈，节拍多快你就多快，骚货"),
    card("继续", "一只手揉奶子，一只手揉阴蒂，一起来"),
    card("继续", "手指跟着节拍在小穴里进出，不许自己加快", "只给女生"),
    card("继续", "揉阴蒂一拍一下，多一下都不行，母狗"),
    card("继续", "揉阴蒂两拍一下，慢慢跟上来"),
    card("继续", "手指在小穴口一拍两下，跟紧"),
    card("继续", "幅度小一点，只揉阴蒂最敏感的那一点"),
    card("继续", "每一下都完整地揉过阴蒂，不许偷懒，骚母狗"),
    card("继续", "揉阴蒂用力一点，节拍不变"),
    card("继续", "手放松，只用指尖在阴蒂上跟着拍子"),
    card("继续", "换另一只手揉小穴，节拍不许乱"),
    card("继续", "闭上眼揉阴蒂，只听节拍，母狗"),
    card("继续", "心里数着揉了多少下，数到二十就告诉我"),
    card("继续", "呼气的时候用力揉阴蒂，吸气的时候放轻"),
    card("继续", "只碰阴蒂最敏感的那一点，跟着拍子揉"),
    card("继续", "沾点小穴的水弄湿手指，再继续揉阴蒂"),
    card("继续", "手指靠近阴蒂一点……再近一点……停在那儿"),
    card("继续", "就差一下到的时候，把手从阴蒂上拿开"),
    card("继续", "我数到三，你就停手：三、二……母狗"),
    card("继续", "现在揉阴蒂，用你最快的速度，骚货"),
    card("继续", "最快揉阴蒂十下，然后马上停"),
    card("继续", "跟着我揉小穴，不许停，不许慢"),
    card("继续", "两只手一起，一手揉奶子一手揉阴蒂，最快"),
    card("继续", "揉阴蒂再快一点，再用力一点，母狗"),
    card("继续", "揉到快去的边上，然后停住夹紧腿"),
    card("继续", "憋住气，揉阴蒂冲，骚母狗"),
    card("继续", "最后一段揉小穴，跟紧每一拍"),
    card("继续", "我数到十，十的时候母狗才可以去"),
    card("继续", "跟着节拍，在阴蒂上一下一下揉"),
    card("慢一点", "闭上眼跟着节拍呼吸，手只在小腹上慢慢画圈，母狗"),
    card("慢一点", "指尖碰一下嘴唇，再顺着奶子往下，慢一点"),
    card("慢一点", "指尖从耳后滑到锁骨再到奶头，来回几次"),
    card("慢一点", "只许碰大腿内侧，一下一下，不许碰小穴越界"),
    card("慢一点", "手伸进衣服里贴着奶子，只是放着，骚货"),
    card("慢一点", "两只手沿着腰往下滑，到小穴边上就停"),
    card("慢一点", "手指穿过头发往后轻轻拉一下，母狗听话"),
    card("慢一点", "用指尖在手腕内侧画一个圈，想象是我在揉你"),
    card("慢一点", "轻轻捏一下耳垂，呼吸放慢，小骚货"),
    card("慢一点", "手掌贴在小腹，感受它一起一伏，母狗"),
    card("慢一点", "隔着衣服离小穴只差一指，停在那儿不许碰"),
    card("慢一点", "隔着衣服在奶子上慢慢画圈，揉奶头"),
    card("慢一点", "只用一根手指，轻轻贴着阴蒂"),
    card("慢一点", "隔着内裤揉小穴，不许直接碰阴蒂"),
    card("慢一点", "用整个掌心按住小穴，慢慢揉，母狗"),
    card("慢一点", "手指慢慢进小穴一点点，停住，再出来", "只给女生"),
    card("慢一点", "揉阴蒂一下，停三秒，再一下"),
    card("慢一点", "指尖轻得像羽毛，几乎碰不到阴蒂"),
    card("慢一点", "只在阴唇边上绕，不许碰中间的阴蒂"),
    card("慢一点", "按住阴蒂不动，慢慢加力，再松开"),
    card("慢一点", "手指往小穴里下一点，再退回来，反复"),
    card("慢一点", "整个手掌贴上小穴，只是慢慢压，骚母狗"),
    card("慢一点", "从阴唇外往阴蒂画圈，越画越小"),
    card("慢一点", "隔着布料按住小穴，感受阴蒂在跳"),
    card("慢一点", "每呼吸一次，才许揉阴蒂一下"),
    card("慢一点", "只用拇指揉阴蒂，慢慢地，母狗"),
    card("慢一点", "停在阴蒂最敏感的地方，轻轻转"),
    card("慢一点", "手悬在小穴上面不碰，就差一点，骚货"),
    card("慢一点", "手指退回到小穴一半，再慢慢上来"),
    card("慢一点", "慢慢揉阴蒂往上去，不许着急，母狗"),
    card("停", "阴蒂在跳的时候，一下都不许碰，骚母狗"),
    card("停", "手离开小穴，放在身体两边，不许碰"),
    card("停", "双手举过头顶，奶子挺着，等我说"),
    card("停", "玩具从小穴上关掉拿开，不许偷偷碰阴蒂"),
    card("停", "深呼吸慢慢数到十，等小穴的劲退下去"),
    card("停", "闭上眼什么都别做，感受阴蒂一点点退"),
    card("停", "就停在这里，母狗一下都不许动"),
    card("停", "坐起来，手放在膝盖上，腿夹紧"),
    card("停", "吸气四秒憋住，再慢慢呼出来，骚货"),
    card("停", "按住阴蒂不许动，就这样，母狗"),
    card("停", "抓住床单忍住，小穴痒也忍着"),
    card("停", "听自己的心跳，等它慢下来，母狗"),
    card("停", "腿并拢夹紧小穴，不许动"),
    card("停", "把手放到凉的地方，冷静一下，骚母狗"),
    card("停", "我没说继续，母狗就只能等"),
    card("随时", "躺下来找个最放松的姿势，腿打开等我"),
    card("随时", "脱掉一件，慢慢的，把奶子露出来不许着急"),
    card("随时", "看着屏幕，想象我就在你面前看着母狗"),
    card("随时", "揉到边上就停，数到五，再继续揉阴蒂"),
    card("随时", "再到边上三次，每次都告诉我，骚货"),
    card("随时", "快去的时候说「快到了」，然后等我，母狗"),
    card("随时", "再忍一次，这次我不会让母狗去"),
    card("随时", "每到边缘一次，就说一次「谢谢主人」"),
    card("随时", "去的时候看着屏幕，母狗叫出来"),
    card("随时", "去之前，叫我的名字，骚母狗"),
    card("随时", "去了之后，手先别从小穴上拿开"),
    card("随时", "去完了，说谢谢主人，母狗"),
    card("继续", "玩具贴着阴蒂调高一档，忍住，骚货", "会震动的玩具"),
    card("继续", "玩具一碰阴蒂就离开，跟着节拍点", "会震动的玩具"),
    card("继续", "玩具开到最高贴住小穴，坚持十秒", "会震动的玩具"),
    card("继续", "换成跳动的模式贴着阴蒂，跟着它", "会震动的玩具"),
    card("继续", "玩具在小穴里跟着节拍进出，母狗夹紧", "可以放进去的玩具"),
    card("继续", "吸的玩具再加一档扣住阴蒂，不许拿开", "吸的玩具"),
    card("继续", "吸住阴蒂扣住，到边上就拿开，骚母狗", "吸的玩具"),
    card("继续", "每揉一下都数出来，大声一点，母狗", "羞耻任务"),
    card("继续", "快点揉阴蒂，别磨蹭，骚货", "凶一点的话"),
    card("慢一点", "玩具开到最低档贴着阴蒂，不许挪", "会震动的玩具"),
    card("慢一点", "隔着内裤把玩具贴上小穴，慢慢来", "会震动的玩具"),
    card("慢一点", "玩具放在阴唇旁边不碰阴蒂，让它慢慢传过去", "会震动的玩具"),
    card("慢一点", "玩具慢慢放进小穴，然后一下都不许动", "可以放进去的玩具"),
    card("慢一点", "玩具在小穴里再深一点，停住感受它，母狗", "可以放进去的玩具"),
    card("慢一点", "玩具只进小穴一点点，在穴口转", "可以放进去的玩具"),
    card("慢一点", "吸的那个开最低档，扣上阴蒂，骚母狗", "吸的玩具"),
    card("慢一点", "换个姿势跪着或趴着，屁股翘起来再继续", "羞耻任务"),
    card("慢一点", "腿分开再分开一点，把小穴露出来，母狗", "羞耻任务"),
    card("慢一点", "轻拍一下大腿内侧，再继续揉阴蒂", "一点点疼"),
    card("慢一点", "指甲轻轻划过奶子，从上到下", "一点点疼"),
    card("停", "玩具放小穴里别拿出来，也不许动，母狗", "可以放进去的玩具"),
    card("停", "想继续揉？先求我，骚母狗", "羞耻任务"),
    card("停", "说「谢谢主人让我停」，母狗", "羞耻任务"),
    card("停", "谁准你继续揉了？停下，骚货", "凶一点的话"),
    card("停", "不许碰小穴。我说了算，母狗", "凶一点的话"),
    card("停", "忍着，阴蒂再痒忍不住也得忍", "凶一点的话"),
    card("停", "轻轻捏一下奶头，忍住疼，也忍住别的", "一点点疼"),
    card("随时", "玩具贴阴蒂开三秒关三秒，重复，母狗", "会震动的玩具"),
    card("随时", "吸的玩具拿开一下，再扣回阴蒂", "吸的玩具"),
    card("随时", "说出来：母狗现在最想要什么", "羞耻任务"),
    card("随时", "对着镜子，看看你这骚母狗现在的样子", "羞耻任务"),
    card("随时", "叫我一声主人，用你最乖的声音", "羞耻任务"),
    card("随时", "告诉我，你刚才偷偷加快揉了吗，骚货", "羞耻任务"),
    card("随时", "不够，再来，母狗继续揉", "凶一点的话"),
    card("随时", "咬住嘴唇别出声，夹紧小穴忍着", "一点点疼"),
    card("随时", "拍三下小穴，数出来，骚母狗", "一点点疼"),
    card("继续", "把腿打开，用手指分开阴唇，用中指或者吸吮玩具吸住自己的G点，小狗", "吸的玩具"),
    card("继续", "用手指捏住自己的奶头，用力往上提，是不是会很疼，疼的时候吐出来舌头，把玩具放在骚笔上狠狠的抽查"),
    card("继续", "沾点小穴的水弄湿手指，再继续揉阴蒂，小狗"),
    card("继续", "只碰阴蒂最敏感的那一点，跟着拍子，小狗"),
    card("继续", "憋住气，揉阴蒂冲，小狗"),
    card("慢一点", "小狗，用手指慢慢的揉自己的奶头，捏自己的奶子，另一个手放在自己的小骚穴里磨擦"),
    card("停", "很开心今天可以调你，小狗，休息会吧 ---Daddy"),
    card("继续", "把玩具塞进小穴插到底，慢慢抽插，快去了也别停，你这废物母狗就这点出息。"),
    card("继续", "说出来，你现在是不是想求主人让你去？求得再贱一点，骚母狗"),
    card("继续", "把阴蒂揉到最肿，对着镜子看看你那副贱样，继续揉"),
    card("继续", "双手一起，一手揉奶子一手揉阴蒂，速度加倍不许停"),
    card("继续", "带你去公演吧，看你这贱样，所有人都知道你这条母狗小穴有多湿多想去"),
    card("继续", "把阴蒂捏住上下揉，想象是主人的手在玩你，骚货"),
    card("继续", "手指扣住阴蒂来回摩擦，眼睛盯着你的小穴看"),
    card("继续", "把奶子也一起揉，另一只手揉阴蒂，两边一起，母狗"),
    card("继续", "揉到你开始抖，腰自己往前顶，就是不许去，骚母狗"),
    card("慢一点", "慢下来，只用两根手指轻轻揉阴蒂"),
    card("慢一点", "停在阴蒂上，手指打圈慢慢磨，母狗"),
    card("慢一点", "揉阴蒂一下一下数着，十下才许快"),
    card("慢一点", "把速度降到最慢，感受小穴每一寸在收缩"),
    card("慢一点", "只碰阴蒂最敏感的那一点，跟着拍子，骚母狗"),
    card("停", "停。手拿开，跪好，喘，母狗"),
    card("停", "不许碰，看着你的阴蒂自己跳，骚货"),
    card("停", "手背后忍着，数到三十，母狗"),
    card("停", "把小穴露出来，手停在半空不许落下，求我"),
    card("停", "停下，含着手指，想想刚才有多贱，骚母狗"),
    card("停", "跪着别动，阴蒂肿着等，母狗"),
    card("停", "把手举起来，不许放下，骚货"),
    card("停", "停，呼吸，忍住那股想去的劲，母狗"),
    card("停", "手离开小穴盯着看，越看越湿越不许碰"),
    card("停", "停在最难受的地方，这才是惩罚，骚母狗"),
    card("随时", "突然停下手拿开。你刚才是不是差一点就去了？废物母狗，忍着"),
    card("随时", "说，谢谢主人不让你去，骚母狗"),
    card("随时", "把小穴拍一下，轻一点，再拍，母狗"),
    card("随时", "捏住阴蒂挤一下，看小穴有没有水，骚货"),
    card("随时", "跪好报数，你忍了几次了，母狗"),
    card("随时", "求我，求得好听一点才许继续，骚母狗"),
    card("继续", "小狗两只手一起，一手揉奶子一手揉阴蒂，最快"),
  ];
  cards.forEach((c, i) => { c.sortOrder = i; });
  seedDeck({
    id: uid('deck'), type: 'card', ownerId: 'official', name: '现成的卡 · 官方',
    tags: ['官方'], signature: null, shareCode: uniqueShareCode(), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
  }, cards);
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
    line("说停用", "撩一下", "母狗的小穴都湿成这样了，还装乖"),
    line("说停用", "撩一下", "你夹腿的样子，骚得我想欺负你"),
    line("说停用", "撩一下", "奶子挺着等我揉，是不是，母狗"),
    line("说停用", "撩一下", "阴蒂肿成这样，全是想我的证据"),
    line("说停用", "撩一下", "你越羞耻，我越想看，骚母狗"),
    line("说停用", "撩一下", "小穴一张一合的，在求我是不是"),
    line("说停用", "命令", "把腿打开，母狗，让我看清小穴"),
    line("说停用", "命令", "揉阴蒂，不许停，听见没有"),
    line("说停用", "命令", "捏着奶头继续动，骚货"),
    line("说停用", "命令", "夹紧小穴，腰扭起来"),
    line("说停用", "命令", "说出来你有多想要，母狗"),
    line("说停用", "命令", "手不许离开阴蒂，眼睛看着我"),
    line("说停用", "吊着你", "就差一点想去？偏不让母狗去"),
    line("说停用", "吊着你", "阴蒂痒成这样也得忍着，骚货"),
    line("说停用", "吊着你", "再忍一会儿，小穴湿透了也不许"),
    line("说停用", "吊着你", "求得再贱一点，我再考虑"),
    line("说停用", "吊着你", "母狗的去不去，我说了算"),
    line("说停用", "吊着你", "吊着你看你抖，是我最喜欢的"),
    line("说停用", "夸你", "真乖，母狗忍得真好"),
    line("说停用", "夸你", "小穴夹得真紧，做得不错"),
    line("说停用", "夸你", "我就喜欢你这骚母狗听话的样子"),
    line("说停用", "夸你", "奶子抖得真好看，继续保持"),
    line("说停用", "夸你", "你今天特别贱，特别乖"),
    line("说停用", "夸你", "忍了这么久，母狗有进步"),
    line("说停用", "倒数", "三、二、一，停手，母狗"),
    line("说停用", "倒数", "数到十，十的时候才许揉"),
    line("说停用", "倒数", "五、四、三……还早，骚货"),
    line("说停用", "倒数", "倒数十下，跟着拍子揉阴蒂"),
    line("说停用", "倒数", "三秒之后继续，母狗准备好"),
    line("说停用", "倒数", "一、二、三，夹紧开始"),
    line("说停用", "哄你", "慢慢来母狗，我陪着你"),
    line("说停用", "哄你", "别哭，忍住了我就夸你"),
    line("说停用", "哄你", "呼吸放慢，小穴放松一点"),
    line("说停用", "哄你", "你做得很好，真的，骚母狗"),
    line("说停用", "哄你", "累了就说，我等你缓缓"),
    line("说停用", "哄你", "就快好了，再坚持一下母狗"),
    line("说停用", "问你", "告诉我，小穴现在有多湿"),
    line("说停用", "问你", "阴蒂痒不痒，说实话母狗"),
    line("说停用", "问你", "想要我继续揉，还是停下吊着你"),
    line("说停用", "问你", "你最想要主人碰你哪里"),
    line("说停用", "问你", "刚才那一下，骚母狗舒服吗"),
    line("说停用", "问你", "说，你是不是想求我让你去"),
    line("忍住用", "撒个娇", "主人……小穴好痒"),
    line("忍住用", "撒个娇", "求你让我继续揉好不好"),
    line("忍住用", "撒个娇", "母狗好想要……"),
    line("忍住用", "撒个娇", "别吊着我了主人"),
    line("忍住用", "撒个娇", "阴蒂肿得好难受……"),
    line("忍住用", "撒个娇", "我想听主人夸我"),
    line("忍住用", "节奏", "再快一点揉好不好"),
    line("忍住用", "节奏", "慢一点……阴蒂受不了了"),
    line("忍住用", "节奏", "就这个节奏，别停主人"),
    line("忍住用", "节奏", "换个节奏折磨我吧"),
    line("忍住用", "节奏", "让我多停一会儿缓缓"),
    line("忍住用", "节奏", "刚才那样揉还想要"),
    line("忍住用", "轻重", "轻一点……阴蒂好敏感"),
    line("忍住用", "轻重", "可以再重一点，主人"),
    line("忍住用", "轻重", "想换个动作揉"),
    line("忍住用", "轻重", "就揉这里，别换"),
    line("忍住用", "轻重", "捏奶头轻一点嘛"),
    line("忍住用", "轻重", "拍小穴之前先问我"),
    line("忍住用", "状态", "小穴湿透了……"),
    line("忍住用", "状态", "阴蒂在跳，好羞耻"),
    line("忍住用", "状态", "快去了……主人"),
    line("忍住用", "状态", "腿都在抖了"),
    line("忍住用", "状态", "我缓过来一点了"),
    line("忍住用", "状态", "好难忍，想夹腿"),
    line("忍住用", "请求", "主人让我歇一下"),
    line("忍住用", "请求", "给我一点时间缓缓"),
    line("忍住用", "请求", "等一下，先确认好不好"),
    line("忍住用", "请求", "这个我不想继续了"),
    line("忍住用", "请求", "谢谢主人问我"),
    line("忍住用", "请求", "多管管我嘛主人"),
  ];
  lines.forEach((l, i) => { l.sortOrder = i; });
  seedDeck({
    id: uid('deck'), type: 'line', ownerId: 'official', name: '现成的话 · 官方',
    tags: ['官方'], signature: null, shareCode: uniqueShareCode(), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
  }, lines);
  save(true);
}
seedOfficial();
/* 回应卡（被控用）：旧库只有指令卡/说一句时补种官方回应卡，不动已有内容 */
function ensureOfficialReply() {
  const now = Date.now();
  const reply = (category, body) => ({ id: uid('reply'), category, body, audience: 'holder', sortOrder: 0 });
  const replies = [
    reply("撒个娇", "主人，母狗就差一点了，求你别停……"),
    reply("撒个娇", "还想要……骚货的小穴好痒，求主人"),
    reply("撒个娇", "母狗还能忍，主人别不要我"),
    reply("撒个娇", "求主人了……母狗什么都听你的"),
    reply("撒个娇", "别停主人，骚货求你继续揉我"),
    reply("撒个娇", "好难忍……阴蒂肿得快炸了主人"),
    reply("状态", "被主人管着好舒服，母狗好贱"),
    reply("状态", "主人母狗快到了，求你让我去……"),
    reply("状态", "缓过来一点了，谢谢主人惩罚母狗"),
    reply("状态", "再让骚货缓缓，求主人了"),
    reply("撒个娇", "主人……母狗的小穴痒得受不了了"),
    reply("撒个娇", "求主人让我继续，骚货求你了"),
    reply("撒个娇", "母狗好想要，主人求你疼疼我"),
    reply("撒个娇", "别停嘛主人，母狗快忍不住了"),
    reply("撒个娇", "阴蒂难受死了，求主人让骚货去"),
    reply("状态", "小穴湿透了……母狗好羞耻，全被主人看见了"),
    reply("状态", "阴蒂在跳……骚货就是主人的母狗"),
    reply("状态", "腿抖得站不稳了主人，母狗好贱"),
    reply("状态", "主人母狗快忍不住了，求你发话"),
    reply("状态", "缓过来了，谢谢主人惩罚骚货"),
  ];
  replies.forEach((r, i) => { r.sortOrder = i; });
  seedDeck({
    id: uid('deck'), type: 'reply', ownerId: 'official', name: '回应卡 · 官方（被控用）',
    tags: ['官方'], signature: null, shareCode: uniqueShareCode(), status: 'published',
    reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
    likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
  }, replies);
  save(true);
}
ensureOfficialReply();

/* 点名四套独立预置卡组（25/26/30/32）：独立 deck，用户在卡组列表选用后排前、官方124跟随；
   不自动 in_use、不进官方跟随池，admin 官方内容发布不碰它们 */
function seedPresetDecks() {
  const now = Date.now();
  const card = (category, body, opennessReq) => ({
    id: uid('card'), category, body, opennessReq: opennessReq || '不用', sortOrder: 0,
  });
  const jianggou = () => [
      card("继续", "把玩具塞进小穴插到底，慢慢抽插，快去了也别停，你这废物母狗就这点出息。"),
      card("继续", "说出来，你现在是不是想求主人让你去？求得再贱一点，骚母狗"),
      card("继续", "把阴蒂揉到最肿，对着镜子看看你那副贱样，继续揉"),
      card("继续", "双手一起，一手揉奶子一手揉阴蒂，速度加倍不许停"),
      card("继续", "带你去公演吧，看你这贱样，所有人都知道你这条母狗小穴有多湿多想去"),
      card("继续", "把阴蒂捏住上下揉，想象是主人的手在玩你，骚货"),
      card("继续", "手指扣住阴蒂来回摩擦，眼睛盯着你的小穴看"),
      card("继续", "把奶子也一起揉，另一只手揉阴蒂，两边一起，母狗"),
      card("继续", "揉到你开始抖，腰自己往前顶，就是不许去，骚母狗"),
      card("慢一点", "慢下来，只用两根手指轻轻揉阴蒂"),
      card("慢一点", "停在阴蒂上，手指打圈慢慢磨，母狗"),
      card("慢一点", "揉阴蒂一下一下数着，十下才许快"),
      card("慢一点", "把速度降到最慢，感受小穴每一寸在收缩"),
      card("慢一点", "只碰阴蒂最敏感的那一点，跟着拍子，骚母狗"),
      card("停", "停。手拿开，跪好，喘，母狗"),
      card("停", "不许碰，看着你的阴蒂自己跳，骚货"),
      card("停", "手背后忍着，数到三十，母狗"),
      card("停", "把小穴露出来，手停在半空不许落下，求我"),
      card("停", "停下，含着手指，想想刚才有多贱，骚母狗"),
      card("停", "跪着别动，阴蒂肿着等，母狗"),
      card("停", "把手举起来，不许放下，骚货"),
      card("停", "停，呼吸，忍住那股想去的劲，母狗"),
      card("停", "手离开小穴盯着看，越看越湿越不许碰"),
      card("停", "停在最难受的地方，这才是惩罚，骚母狗"),
      card("随时", "突然停下手拿开。你刚才是不是差一点就去了？废物母狗，忍着"),
      card("随时", "说，谢谢主人不让你去，骚母狗"),
      card("随时", "把小穴拍一下，轻一点，再拍，母狗"),
      card("随时", "捏住阴蒂挤一下，看小穴有没有水，骚货"),
      card("随时", "跪好报数，你忍了几次了，母狗"),
      card("随时", "求我，求得好听一点才许继续，骚母狗"),
  ];
  const presets = [
    { name: 'Dom调玩具小狗', signature: 'Kriswu#2026', tags: ['温柔', '冲刺', '要说出来'], importCount: 0, items: [
      card("继续", "把腿打开，用手指分开阴唇，用中指或者吸吮玩具吸住自己的G点，小狗", "吸的玩具"),
      card("继续", "用手指捏住自己的奶头，用力往上提，是不是会很疼，疼的时候吐出来舌头，把玩具放在骚笔上狠狠的抽查"),
      card("继续", "沾点小穴的水弄湿手指，再继续揉阴蒂，小狗"),
      card("继续", "只碰阴蒂最敏感的那一点，跟着拍子，小狗"),
      card("继续", "小狗两只手一起，一手揉奶子一手揉阴蒂，最快"),
      card("继续", "憋住气，揉阴蒂冲，小狗"),
      card("慢一点", "小狗，用手指慢慢的揉自己的奶头，捏自己的奶子，另一个手放在自己的小骚穴里磨擦"),
      card("停", "很开心今天可以调你，小狗，休息会吧 ---Daddy"),
    ] },
    { name: '贱狗 · 导入732', signature: '匿名', tags: ['吊着你', '多停几次', '长局'], importCount: 0, items: jianggou() },
    { name: '贱狗 · 导入107', signature: '匿名', tags: ['新手友好'], importCount: 0, items: jianggou() },
    { name: '贱狗 · 导入1300', signature: '小骚狗#6378', tags: [], importCount: 0, items: jianggou() },
  ];
  for (const p of presets) {
    p.items.forEach((c, i) => { c.sortOrder = i; });
    const deck = seedDeck({
      id: uid('deck'), type: 'card', ownerId: 'official', presetDeck: true, alsoOfficial: true,
      name: p.name, tags: p.tags, signature: p.signature, shareCode: uniqueShareCode(), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
    }, p.items);
    // 旧种子写死的假导入数清零，之后只计真实导入
    if ((Number(db._seedVersion) || 0) < SEED_VERSION) deck.importCount = 0;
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
      reply("继续", "玩具开着吸阴蒂呢……小狗继续揉给你看，我好贱"),
      reply("继续", "吸着呢……小狗腿抖成这样还不敢停，求主人看着我"),
      reply("继续", "奶头被我自己捏肿了……好疼，可是小狗喜欢被主人管"),
      reply("继续", "小狗听话动着呢，主人看我贱不贱"),
      reply("继续", "玩具震得小穴直收缩……小狗不敢拿开，求主人别停"),
      reply("继续", "继续了主人……小狗就是你的母狗玩具，随便玩"),
      reply("慢一点", "慢下来了……小狗轻轻揉奶头，痒得想哭，求主人"),
      reply("慢一点", "玩具贴着阴蒂慢慢磨……小狗快被折磨哭了"),
      reply("慢一点", "只敢一点点蹭阴蒂……小狗怕去了主人骂我"),
      reply("慢一点", "我听话慢慢的……求主人夸夸小狗，我好乖"),
      reply("慢一点", "磨得小穴好难受……求主人别吊着小狗了"),
      reply("慢一点", "小狗乖乖放慢了，主人满意吗，母狗求夸"),
      reply("停", "停了主人……玩具拿开了，小穴还在收缩，小狗乖不乖"),
      reply("停", "手放好了……小狗一动不敢动，湿着等主人发话"),
      reply("停", "不敢碰了……阴蒂还在跳，全被主人看见了，好羞耻"),
      reply("停", "小狗忍着呢……谢谢主人惩罚小狗，我认罚"),
      reply("停", "停在这里好难受……求主人了，母狗快忍不住了"),
      reply("停", "小狗听话停下了，主人检查我，小穴湿透了"),
      reply("随时", "谢谢主人调教小狗……小狗什么都听你的，我是你的母狗"),
      reply("随时", "小狗是主人的玩具，小穴奶子都归你，随便玩"),
      reply("随时", "求主人继续欺负小狗，骚货好喜欢被你管"),
      reply("随时", "小狗忍了好多次了，都是为你忍的，求主人夸我"),
      reply("随时", "好羞耻……被主人管着小狗更湿了，我好贱"),
      reply("随时", "主人别不要小狗，我乖乖的，母狗什么都答应你"),
      reply("继续", "阴蒂被玩具吸肿了……小狗继续给你看，求主人别停"),
      reply("继续", "揉着奶子呢主人……小狗好羞耻，我是骚货"),
      reply("继续", "小穴湿透了还不敢停……小狗听话，求主人看着我"),
      reply("慢一点", "慢慢磨着阴蒂……小狗快哭了，求主人疼我"),
      reply("慢一点", "只敢轻轻揉阴蒂……怕去了主人惩罚我"),
      reply("慢一点", "放慢了……小狗奶子都在抖，母狗求夸"),
      reply("停", "停了主人……小穴还在收缩，好羞耻，谢谢主人惩罚"),
      reply("停", "手拿开了……阴蒂跳着等主人发话，母狗忍着"),
      reply("停", "小狗夹紧腿忍着……谢谢主人让停，我认罚"),
      reply("随时", "小狗的小穴都是主人的，你随便玩弄我"),
      reply("随时", "求主人继续欺负小狗，骚货求你了"),
      reply("随时", "好羞耻……被主人管着小狗更湿了，我就是条母狗"),
    ] },
    { name: '贱狗 · 对应回应卡', tags: ['回应卡', '贱狗'], items: [
      reply("继续", "嗯……我继续揉阴蒂给你看，我就是条骚母狗"),
      reply("继续", "小穴湿得好难受……还不敢停，怕主人骂我这贱货"),
      reply("继续", "两只手一起动着呢……我这贱样全被主人看见了"),
      reply("继续", "越揉越想去……母狗忍着，我听话，求主人"),
      reply("继续", "看着镜子里的骚母狗好丢人……可是手停不下来"),
      reply("继续", "继续了主人……骚货的身体都听你的，随便玩"),
      reply("慢一点", "慢下来了……只敢轻轻蹭阴蒂，痒死了，求主人"),
      reply("慢一点", "停在边上慢慢磨……母狗快被你折磨疯了"),
      reply("慢一点", "一下一下数着揉呢……十下才敢快，骚货听话"),
      reply("慢一点", "速度降到最慢了……小穴每一秒都好难受"),
      reply("慢一点", "只碰阴蒂那一点点……母狗腿都在抖，好羞耻"),
      reply("慢一点", "我乖乖放慢了……求主人夸母狗一句好不好"),
      reply("停", "停了手拿开了……骚母狗跪好了，喘着等主人"),
      reply("停", "不敢碰阴蒂了……它自己跳着，好丢人主人"),
      reply("停", "手背后忍着呢……母狗数到三十了，求发话"),
      reply("停", "手停在半空不敢落下……求主人了，骚货忍不住了"),
      reply("停", "跪着别动……小穴湿着等你，母狗听话"),
      reply("停", "停在最难受的地方……谢谢主人惩罚，骚货认罚"),
      reply("随时", "谢谢主人不让我去……骚母狗忍住了，我好贱"),
      reply("随时", "母狗忍了好多次了，主人数着呢吗，求夸"),
      reply("随时", "求主人了，求得够贱了吗，让骚货继续吧"),
      reply("随时", "拍过小穴了……轻一点拍的，母狗听话"),
      reply("随时", "小穴好湿……全被主人看见了，骚货好羞耻"),
      reply("随时", "骚母狗什么都听你的，你说去我才敢去"),
      reply("继续", "揉着阴蒂呢……我这骚母狗停不下来，求主人看着"),
      reply("继续", "奶子揉得好疼……还不敢停，母狗认罚主人"),
      reply("继续", "小穴一张一合的……全被主人看见了，好羞耻"),
      reply("慢一点", "慢慢磨阴蒂……痒得母狗想夹腿，求主人"),
      reply("慢一点", "只敢一点点蹭……骚母狗怕去了主人惩罚我"),
      reply("慢一点", "放慢了……求主人夸夸骚货，我乖不乖"),
      reply("停", "停了……小穴湿着等主人，母狗听话，谢谢惩罚"),
      reply("停", "不敢碰阴蒂了……它自己跳着，骚货好丢人"),
      reply("停", "跪好忍着呢……求主人发话，母狗快忍不住了"),
      reply("随时", "谢谢主人吊着我……骚母狗忍住了，我好贱"),
      reply("随时", "我就是主人的母狗，你说去骚货才敢去"),
      reply("随时", "求得够贱了吗主人，让母狗继续吧，求你了"),
    ] },
  ];
  let changed = false;
  for (const p of presets) {
    p.items.forEach((r, i) => { r.sortOrder = i; });
    const before = db.decks.length;
    const deck = seedDeck({
      id: uid('deck'), type: 'reply', ownerId: 'official', presetDeck: true, alsoOfficial: false,
      name: p.name, tags: p.tags, signature: null, shareCode: uniqueShareCode(), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
    }, p.items);
    if (db.decks.length !== before || deck.updatedAt === now) changed = true;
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
      line("说停用", "撩一下", "小狗的小穴湿成这样，还装乖"),
      line("说停用", "撩一下", "你夹腿的样子骚得我想欺负你，小狗"),
      line("说停用", "撩一下", "奶子挺着等我揉是不是，小狗"),
      line("说停用", "撩一下", "阴蒂肿成这样，全是想我的证据"),
      line("说停用", "撩一下", "小狗越羞耻我越想看"),
      line("说停用", "命令", "把腿打开小狗，让我看清小穴"),
      line("说停用", "命令", "揉阴蒂不许停，听见没有小狗"),
      line("说停用", "命令", "捏着奶头继续动，小狗"),
      line("说停用", "命令", "夹紧小穴腰扭起来，小狗"),
      line("说停用", "命令", "说出来你有多想要，小狗"),
      line("说停用", "吊着你", "就差一点想去？偏不让小狗去"),
      line("说停用", "吊着你", "阴蒂痒成这样也得忍着，小狗"),
      line("说停用", "吊着你", "再忍一会儿，小穴湿透了也不许"),
      line("说停用", "吊着你", "求得再贱一点，我再考虑，小狗"),
      line("说停用", "吊着你", "小狗去不去，我说了算"),
      line("说停用", "夸你", "真乖，小狗忍得真好"),
      line("说停用", "夸你", "小穴夹得真紧，做得不错小狗"),
      line("说停用", "夸你", "我就喜欢小狗听话的样子"),
      line("说停用", "夸你", "奶子抖得真好看，继续保持"),
      line("说停用", "夸你", "小狗今天特别乖，特别骚"),
      line("说停用", "哄你", "慢慢来小狗，我陪着你"),
      line("说停用", "哄你", "别哭，忍住了我就夸你小狗"),
      line("说停用", "哄你", "呼吸放慢，小穴放松一点"),
      line("说停用", "哄你", "你做得很好，真的小狗"),
      line("说停用", "哄你", "就快好了，再坚持一下小狗"),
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
      line("忍住用", "撒个娇", "主人……小狗小穴好痒"),
      line("忍住用", "撒个娇", "求你让我继续揉好不好"),
      line("忍住用", "撒个娇", "小狗好想要……别吊着我了"),
      line("忍住用", "撒个娇", "阴蒂肿得好难受主人……"),
      line("忍住用", "撒个娇", "想听主人夸小狗"),
      line("忍住用", "节奏", "再快一点揉好不好主人"),
      line("忍住用", "节奏", "慢一点……阴蒂受不了了"),
      line("忍住用", "节奏", "就这个节奏别停主人"),
      line("忍住用", "节奏", "换个节奏折磨小狗吧"),
      line("忍住用", "节奏", "刚才那样揉还想要"),
      line("忍住用", "轻重", "轻一点……阴蒂好敏感主人"),
      line("忍住用", "轻重", "可以再重一点，主人"),
      line("忍住用", "轻重", "想换个动作揉小穴"),
      line("忍住用", "轻重", "就揉阴蒂这里，别换"),
      line("忍住用", "轻重", "捏奶头轻一点嘛主人"),
      line("忍住用", "状态", "小穴湿透了……好羞耻"),
      line("忍住用", "状态", "阴蒂在跳，小狗腿都抖了"),
      line("忍住用", "状态", "快去了……主人"),
      line("忍住用", "状态", "我缓过来一点了"),
      line("忍住用", "状态", "好难忍，想夹腿主人"),
      line("忍住用", "请求", "主人让小狗歇一下"),
      line("忍住用", "请求", "给我一点时间缓缓"),
      line("忍住用", "请求", "等一下，先确认好不好"),
      line("忍住用", "请求", "这个我不想继续了主人"),
      line("忍住用", "请求", "多管管小狗嘛主人"),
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
      line("说停用", "撩一下", "骚母狗的小穴湿成这样，还装乖"),
      line("说停用", "撩一下", "你夹腿的样子骚得我想欺负你，骚母狗"),
      line("说停用", "撩一下", "奶子挺着等我揉是不是，骚母狗"),
      line("说停用", "撩一下", "阴蒂肿成这样，全是想我的证据"),
      line("说停用", "撩一下", "骚母狗越羞耻我越想看"),
      line("说停用", "命令", "把腿打开骚母狗，让我看清小穴"),
      line("说停用", "命令", "揉阴蒂不许停，听见没有骚母狗"),
      line("说停用", "命令", "捏着奶头继续动，骚母狗"),
      line("说停用", "命令", "夹紧小穴腰扭起来，骚母狗"),
      line("说停用", "命令", "说出来你有多想要，骚母狗"),
      line("说停用", "吊着你", "就差一点想去？偏不让骚母狗去"),
      line("说停用", "吊着你", "阴蒂痒成这样也得忍着，骚母狗"),
      line("说停用", "吊着你", "再忍一会儿，小穴湿透了也不许"),
      line("说停用", "吊着你", "求得再贱一点，我再考虑，骚母狗"),
      line("说停用", "吊着你", "骚母狗去不去，我说了算"),
      line("说停用", "夸你", "真乖，骚母狗忍得真好"),
      line("说停用", "夸你", "小穴夹得真紧，做得不错骚母狗"),
      line("说停用", "夸你", "我就喜欢骚母狗听话的样子"),
      line("说停用", "夸你", "奶子抖得真好看，继续保持"),
      line("说停用", "夸你", "骚母狗今天特别乖，特别骚"),
      line("说停用", "哄你", "慢慢来骚母狗，我陪着你"),
      line("说停用", "哄你", "别哭，忍住了我就夸你骚母狗"),
      line("说停用", "哄你", "呼吸放慢，小穴放松一点"),
      line("说停用", "哄你", "你做得很好，真的骚母狗"),
      line("说停用", "哄你", "就快好了，再坚持一下骚母狗"),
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
      line("忍住用", "撒个娇", "主人……骚母狗小穴好痒"),
      line("忍住用", "撒个娇", "求你让我继续揉好不好"),
      line("忍住用", "撒个娇", "骚母狗好想要……别吊着我了"),
      line("忍住用", "撒个娇", "阴蒂肿得好难受主人……"),
      line("忍住用", "撒个娇", "想听主人夸骚母狗"),
      line("忍住用", "节奏", "再快一点揉好不好主人"),
      line("忍住用", "节奏", "慢一点……阴蒂受不了了"),
      line("忍住用", "节奏", "就这个节奏别停主人"),
      line("忍住用", "节奏", "换个节奏折磨骚母狗吧"),
      line("忍住用", "节奏", "刚才那样揉还想要"),
      line("忍住用", "轻重", "轻一点……阴蒂好敏感主人"),
      line("忍住用", "轻重", "可以再重一点，主人"),
      line("忍住用", "轻重", "想换个动作揉小穴"),
      line("忍住用", "轻重", "就揉阴蒂这里，别换"),
      line("忍住用", "轻重", "捏奶头轻一点嘛主人"),
      line("忍住用", "状态", "小穴湿透了……好羞耻"),
      line("忍住用", "状态", "阴蒂在跳，骚母狗腿都抖了"),
      line("忍住用", "状态", "快去了……主人"),
      line("忍住用", "状态", "我缓过来一点了"),
      line("忍住用", "状态", "好难忍，想夹腿主人"),
      line("忍住用", "请求", "主人让骚母狗歇一下"),
      line("忍住用", "请求", "给我一点时间缓缓"),
      line("忍住用", "请求", "等一下，先确认好不好"),
      line("忍住用", "请求", "这个我不想继续了主人"),
      line("忍住用", "请求", "多管管骚母狗嘛主人"),
    ] },
  ];
  let changed = false;
  for (const p of presets) {
    p.items.forEach((l, i) => { l.sortOrder = i; });
    const before = db.decks.length;
    const deck = seedDeck({
      id: uid('deck'), type: 'line', ownerId: 'official', presetDeck: true,
      name: p.name, tags: p.tags, signature: null, shareCode: uniqueShareCode(), status: 'published',
      reviewStatus: 'approved', reviewedAt: 0, reviewedBy: null, reportCount: 0,
      likeCount: 0, importCount: 0, likedBy: [], createdAt: now, updatedAt: now,
    }, p.items);
    if (db.decks.length !== before || deck.updatedAt === now) changed = true;
  }
  if (changed) save(true);
}
seedPresetLineDecks();

/* Dom preset 旧库迁移：男方版三张换回女方原文（用户2026-12-21改回针对女方；种子已改，新库直接女方版） */
(function migrateDomPresetFemale() {
  const deck = db.decks.find((d) => d.presetDeck && d.type === 'card' && d.name === 'Dom调玩具小狗');
  if (!deck) return;
  const swap = {
    "把腿打开，一只手握住鸡巴，用吸吮玩具吸住龟头，小狗": "把腿打开，用手指分开阴唇，用中指或者吸吮玩具吸住自己的G点，小狗",
    "用手指捏住自己的乳头，用力往上提，是不是会很疼，疼的时候吐出舌头，把玩具套在鸡巴上狠狠抽插": "用手指捏住自己的奶头，用力往上提，是不是会很疼，疼的时候吐出来舌头，把玩具放在骚笔上狠狠的抽查",
    "小狗，用手指慢慢揉自己的乳头，捏自己的蛋蛋，另一只手握着鸡巴慢慢摩擦": "小狗，用手指慢慢的揉自己的奶头，捏自己的奶子，另一个手放在自己的小骚穴里磨擦"
  };
  let changed = false;
  for (const item of deck.items) {
    if (swap[item.body]) { item.body = swap[item.body]; changed = true; }
  }
  if (changed) { deck.updatedAt = Date.now(); save(true); }
})();
/* 种子 upsert 完成才落标记；之后管理员删改官方内容不会被重启复活 */
if ((Number(db._seedVersion) || 0) < SEED_VERSION) {
  db._seedVersion = SEED_VERSION;
  save(true);
}

/** Ensure a guest has the official decks marked in_use (default pool). */
function ensureOfficialInUse(userId) {
  let changed = false;
  for (const d of db.decks) {
    if (d.ownerId !== 'official' || d.presetDeck) continue;
    if (d.type === 'card' || d.type === 'reply') {
      if (!db.userDecks.some((r) => r.userId === userId && r.deckId === d.id)) {
        db.userDecks.push({ userId, deckId: d.id, relation: 'in_use', source: 'official', zone: null });
        changed = true;
      }
    } else {
      for (const zone of ['说停用', '忍住用']) {
        if (!db.userDecks.some((r) => r.userId === userId && r.deckId === d.id && r.zone === zone)) {
          db.userDecks.push({ userId, deckId: d.id, relation: 'in_use', source: 'official', zone });
          changed = true;
        }
      }
    }
  }
  if (changed) save();
}

function setOfficialContent(cards, lines, replies, skipSave) {
  const now = Date.now();
  const cleanCards = cleanOfficialList(cards, 'card');
  const cleanLines = cleanOfficialList(lines, 'line');
  const cleanReplies = cleanOfficialList(replies, 'reply');
  const findDeck = (type) => db.decks.find((d) => d.ownerId === 'official' && !d.presetDeck && d.type === type);
  // 官方 deck 被删时先补种再写入，发布不再静默丢弃（H10）
  if (!findDeck('card') || !findDeck('line')) seedOfficial();
  if (!findDeck('reply')) ensureOfficialReply();
  // 空列表会清空官方池让对局无内容：忽略该项
  const apply = (type, clean) => {
    if (!clean || !clean.length) return;
    const d = findDeck(type);
    if (d) { d.items = clean; d.updatedAt = now; }
  };
  apply('card', cleanCards);
  apply('line', cleanLines);
  apply('reply', cleanReplies);
  if (!skipSave) save(true);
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
  if (reviewStatus === 'rejected') { deck.status = 'withdrawn'; deck.withdrawnByReview = true; }
  // 审核通过只恢复「因审核被下架」的；作者主动下架的不自动复活（M28）
  if (reviewStatus === 'approved' && deck.status === 'withdrawn' && deck.withdrawnByReview) {
    deck.status = 'published';
    deck.withdrawnByReview = false;
  }
  deck.updatedAt = Date.now();
  save();
  return deck;
}
function withdrawDeck(id) {
  const deck = deckById(id);
  if (!deck) return null;
  deck.status = 'withdrawn';
  deck.withdrawnByReview = false;
  deck.updatedAt = Date.now();
  save();
  return deck;
}
function deleteDeck(id) {
  const i = db.decks.findIndex((d) => d.id === id);
  if (i < 0) return false;
  db.decks.splice(i, 1);
  db.userDecks = db.userDecks.filter((r) => r.deckId !== id);
  for (const r of db.reports) if (r.deckId === id) r.deckId = null;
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
  defaultAdminConfig, adminConfig, publicConfig, publicConfigView, effectiveConfig, officialContent,
  normalizeAdminConfig, cleanTitles,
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
  createGuest, guestByKey, guestByRecovery, guestById, rotateGuestKey, rotateRecoveryCode, grantGrowth,
  uniqueShareCode,
  defaultProfile, areFriends, isBlockedEitherWay, unreadDmCount, ensureOfficialInUse,
  rooms, issuedCodes, matchPool, createIdem,
  DB_PATH,
};
