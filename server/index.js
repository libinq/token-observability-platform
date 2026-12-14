// Agent Token 观测平台 · 后端服务（B/S 架构）
// - 门户 API：/api/*
// - Langfuse 兼容采集 API：/api/public/ingestion、/api/public/otel/v1/traces（官方 Langfuse SDK 可直接接入）
// - SDK 远程配置：/api/public/lnv/config
// 运行方式：本地 `npm start`（http.Server）或 Vercel Serverless（api/index.js 复用 handle）
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { connect } = require('./db');
const { migrate, createStore } = require('./store');
const { seed, makeTrace, rng, hex, genKeys, dayKey, DEMO_OWNER, PROMPTS } = require('./seed');
const { createAuth, userDto, validateUsername, validateRole, validatePassword, ROLES } = require('./auth');
const { createIngestor } = require('./ingest');
const { parseOtlp } = require('./otlp');

const VERSION = '1.0.0';
const DAYS = 30;
const BASE_MODELS = {
  'gpt-4o': { name: 'GPT-4o', c: 'var(--s1)' }, 'claude-sonnet': { name: 'Claude Sonnet', c: 'var(--s2)' }, 'qwen-max': { name: 'Qwen-Max', c: 'var(--s3)' },
  'deepseek-v3': { name: 'DeepSeek-V3', c: 'var(--s4)' }, 'glm-4': { name: 'GLM-4', c: 'var(--s5)' }, 'lnv-qwen-72b': { name: '私有 Qwen-72B', c: 'var(--s7)' },
};
const EXTRA_COLORS = ['var(--s6)', 'var(--s8)', '#8b5cf6', '#14b8a6', '#f59e0b', '#ec4899', '#22c55e', '#64748b'];

/** 账号表为空时的初始账号：密码只从环境变量读取，不写入代码 */
function initUsersFromEnv(env = process.env) {
  const out = [];
  if (env.INIT_ADMIN_PASSWORD) out.push({ username: env.INIT_ADMIN_USER || 'admin', name: env.INIT_ADMIN_USER || 'admin', role: 'sysadmin', password: env.INIT_ADMIN_PASSWORD });
  if (env.INIT_DEMO_PASSWORD) out.push({ username: env.DEMO_OWNER || DEMO_OWNER, name: env.DEMO_OWNER || DEMO_OWNER, role: 'admin', password: env.INIT_DEMO_PASSWORD });
  return out;
}

/**
 * 创建请求处理器（与运行环境无关）。首次请求时惰性连接数据库、建表、写入演示数据。
 * @param {object} o
 * @param {string} [o.databaseUrl]  Postgres 连接串；为空时使用嵌入式 PGlite
 * @param {string} [o.pgliteDir]    PGlite 数据目录（':memory:' 为内存库）
 * @param {boolean} [o.doSeed]      空库时写入演示数据
 * @param {string} [o.demoOwner]    演示数据归属的账号
 * @param {Array}  [o.users]        账号表为空时创建的初始账号 [{username,name,role,password}]；
 *                                  默认取环境变量 INIT_ADMIN_PASSWORD（admin，系统管理员）与 INIT_DEMO_PASSWORD（演示账号，平台管理者）
 */
function createHandler({ databaseUrl, pgliteDir, doSeed = process.env.SEED !== 'false', demoOwner = DEMO_OWNER, users = initUsersFromEnv(), sessionSecret = process.env.SESSION_SECRET || '', publicDir = path.join(__dirname, '..', 'public') } = {}) {
  let db, store, ingestor, auth, readyP;
  function ready() {
    if (!readyP) readyP = (async () => {
      db = await connect({ url: databaseUrl, dataDir: pgliteDir });
      await migrate(db);
      store = createStore(db);
      auth = createAuth(db, store, { secret: sessionSecret });
      await store.tx(async c => {
        await c.query('SELECT pg_advisory_xact_lock(724002)'); // 防止多个实例同时写入演示数据
        const n = (await c.one('SELECT COUNT(*)::int n FROM agents')).n;
        if (doSeed && n === 0) { await seed(store, c, new Date(), DAYS, demoOwner); console.log('[seed] 已写入演示数据，归属账号', demoOwner); }
        if ((await c.one('SELECT COUNT(*)::int n FROM users')).n === 0) {
          for (const u of users) { await auth.createUser(u, c); console.log('[seed] 已创建账号', u.username, ROLES[u.role]); }
          if (!users.length) console.warn('[auth] 尚无门户账号：设置 INIT_ADMIN_PASSWORD 后重启，或运行 npm run user -- add <用户名> <角色>');
        }
        if (!(await store.getKV('cfg', null, c))) await store.setKV('cfg', { sampleRate: 10, promptOn: {}, redact: { phone: true, email: true, idcard: true, apikey: true } }, c);
        if (!(await store.getKV('alerts', null, c))) await store.setKV('alerts', { spike: true, single: true, p99: true, err: false }, c);
      });
      ingestor = createIngestor(store);
    })().catch(e => { readyP = null; throw e; });
    return readyP;
  }

  /* ---------- 门户会话 ---------- */
  function cookieOf(req, name) { const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(req.headers.cookie || ''); return m ? decodeURIComponent(m[1]) : null; }
  const secureCookie = req => (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  const sessionCookie = (req, value, maxAge) => `tk_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie(req)}`;
  const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();

  /* ---------- 工具 ---------- */
  const send = (res, code, obj, headers = {}) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b); };
  const fail = (res, code, message) => send(res, code, { error: message, message });
  function readBody(req, limit = 20 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('payload too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          const enc = (req.headers['content-encoding'] || '').toLowerCase();
          if (enc === 'gzip') buf = zlib.gunzipSync(buf); else if (enc === 'deflate') buf = zlib.inflateSync(buf); else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch (e) { return reject(Object.assign(new Error('bad content-encoding'), { status: 400 })); }
        resolve(buf);
      });
      req.on('error', reject);
    });
  }
  async function readJson(req) { const b = await readBody(req); if (!b.length) return {}; try { return JSON.parse(b.toString('utf8')); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); } }

  /** Langfuse 兼容鉴权：Basic base64(publicKey:secretKey)，或 Bearer <secretKey>（lnv-token SDK 的 AGENT_KEY） */
  async function authAgent(req) {
    const h = req.headers.authorization || '';
    const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
    if (/^basic /i.test(h)) {
      const [pk, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':'); const sk = rest.join(':');
      const a = await store.agentByPublicKey(pk); return a && safeEq(a.secret_key, sk) ? a : null;
    }
    if (/^bearer /i.test(h)) return (await store.agentBySecretKey(h.slice(7).trim())) || null;
    const pk = req.headers['x-langfuse-public-key'], sk = req.headers['x-langfuse-secret-key'];
    if (pk && sk) { const a = await store.agentByPublicKey(pk); return a && safeEq(a.secret_key, sk) ? a : null; }
    return null;
  }
  /** 门户身份：来自登录会话。系统管理员与平台管理者可见全部 Agent，Agent Owner 只见本人名下 */
  const viewerOf = u => ({ username: u.username, name: u.display_name || u.username, role: u.role, platform: u.role === 'admin' || u.role === 'sysadmin' });
  const canSee = (v, a) => v.platform || a.owner === v.username;
  async function userNames() { const m = {}; for (const r of await db.query('SELECT username, display_name FROM users')) m[r.username] = r.display_name || r.username; return m; }
  const sdkOf = req => { const ua = req.headers['x-lnv-sdk'] || req.headers['x-langfuse-sdk-name'] && `${req.headers['x-langfuse-sdk-name']}/${req.headers['x-langfuse-sdk-version'] || ''}` || req.headers['user-agent'] || 'unknown'; return String(ua).slice(0, 80); };
  const mask = sk => sk.slice(0, 13) + '••••';
  const agentDto = (a, v, names = {}) => ({
    id: a.id, name: a.name, org: a.org, owner: names[a.owner] || a.owner, ownerId: a.owner, mode: a.mode, avgIn: a.avg_in, avgOut: a.avg_out,
    mix: JSON.parse(a.mix), scen: JSON.parse(a.scen), callers: JSON.parse(a.callers),
    key: mask(a.secret_key), publicKey: canSee(v, a) ? a.public_key : null, isNew: !a.seeded && Date.now() - a.created_at < 7 * 864e5, createdAt: a.created_at,
  });
  const remoteConfig = async a => { const cfg = await store.getKV('cfg'); return { agent_id: a.id, agent_name: a.name, owner: a.owner, org: a.org, public_key: a.public_key, prompt_capture: !!(cfg.promptOn || {})[a.id], prompt_sample_rate: cfg.sampleRate, redact: cfg.redact, refresh_interval_s: 60, server_version: VERSION }; };

  function dates() { const out = []; const now = new Date(); for (let i = DAYS - 1; i >= 0; i--) { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i); out.push(dayKey(d)); } return out; }

  /* ---------- 门户：一次性拉取视图数据 ---------- */
  async function bootstrap(v, limit = 2000) {
    const all = await store.agents();
    const visible = all.filter(a => canSee(v, a)).map(a => a.id);
    const ds = dates(); const dIdx = new Map(ds.map((d, i) => [d, i]));
    const daily = {}; visible.forEach(id => { daily[id] = ds.map(() => ({ tok: 0, in: 0, out: 0, calls: 0, byModel: {}, byScen: {}, byCaller: {} })); });
    const rows = await db.query('SELECT * FROM daily WHERE day>=? AND agent_id = ANY(?)', [ds[0], visible]);
    const modelsSeen = new Set(); const mixCalc = {};
    for (const r of rows) {
      const i = dIdx.get(r.day); if (i === undefined) continue; const d = daily[r.agent_id][i];
      if (r.kind === 'all') { d.tok += r.tok; d.in += r.inp; d.out += r.outp; d.calls += r.calls; }
      else if (r.kind === 'model') { d.byModel[r.key] = (d.byModel[r.key] || 0) + r.tok; modelsSeen.add(r.key); (mixCalc[r.agent_id] ||= {})[r.key] = (mixCalc[r.agent_id][r.key] || 0) + r.tok; }
      else if (r.kind === 'scen') d.byScen[r.key] = (d.byScen[r.key] || 0) + r.tok;
      else if (r.kind === 'caller') d.byCaller[r.key] = (d.byCaller[r.key] || 0) + r.tok;
    }
    const now = Date.now();
    const traces = (await db.query('SELECT data, created_at, seeded FROM traces WHERE agent_id = ANY(?) ORDER BY ts DESC LIMIT ?', [visible, limit]))
      .map(r => { const t = JSON.parse(r.data); t.isNew = !r.seeded && now - r.created_at < 30 * 60e3; t.spans.forEach(s => s.model && modelsSeen.add(s.model)); modelsSeen.add(t.model); return t; });
    const names = await userNames();
    const agents = all.map(a => {
      const d = agentDto(a, v, names);
      const m = mixCalc[a.id]; if (m) { const tot = Object.values(m).reduce((s, x) => s + x, 0); if (tot > 0) d.mix = Object.fromEntries(Object.entries(m).filter(([, x]) => x > 0).map(([k, x]) => [k, x / tot])); }
      Object.keys(d.mix).forEach(k => modelsSeen.add(k));
      return d;
    });
    const models = { ...BASE_MODELS }; let ci = 0;
    for (const m of modelsSeen) if (m && !models[m]) models[m] = { name: m, c: EXTRA_COLORS[ci++ % EXTRA_COLORS.length] };
    // 接入健康度
    const since = now - 7 * 864e5;
    const health = {};
    if (v.platform) {
      for (const r of await db.query('SELECT agent_id, SUM(events)::float8 ok, SUM(errors)::float8 err, MAX(ts) last FROM ingest_log WHERE ts>? GROUP BY agent_id', [since])) health[r.agent_id] = { ok: r.ok, err: r.err, last: r.last };
      for (const r of await db.query('SELECT agent_id, sdk FROM ingest_log WHERE id IN (SELECT MAX(id) FROM ingest_log GROUP BY agent_id)')) (health[r.agent_id] ||= {}).sdk = r.sdk;
      for (const r of await db.query(`SELECT agent_id, COUNT(*)::int n, SUM(CASE WHEN (data::jsonb->>'user')<>'anonymous' AND (data::jsonb->>'scenario')<>'default' THEN 1 ELSE 0 END)::int good FROM traces WHERE ts>? GROUP BY agent_id`, [since])) Object.assign(health[r.agent_id] ||= {}, { traces: r.n, tagged: r.good });
    }
    return { version: VERSION, now: new Date().toISOString(), dates: ds, me: v, models, agents, daily, traces, cfg: await store.getKV('cfg'), alerts: await store.getKV('alerts'), health: v.platform ? health : {}, sync: Date.now() };
  }

  /* ---------- 门户：示例调用（模拟业务 Agent 通过 SDK 上报，走真实采集管线） ---------- */
  async function demoRun(a) {
    const prof = { id: a.id, name: a.name, avgIn: a.avg_in, avgOut: a.avg_out, mix: JSON.parse(a.mix), scen: JSON.parse(a.scen), callers: JSON.parse(a.callers), mode: a.mode };
    const AG = { [a.id]: prof };
    const r = rng(Date.now() % 1e9);
    const scen = Object.keys(prof.scen)[0] || 'default', model = Object.keys(prof.mix)[0] || 'gpt-4o';
    const tr = makeTrace(r, prof, AG, new Date(), { scenario: scen, model, user: 'u10231', status: 'ok', caller: 'SDK 示例脚本',
      prompt: PROMPTS[scen] || '请总结今天 10:00 项目周会的纪要，联系人手机 139 8765 4321' });
    const traceId = 'tr_' + hex(r, 12);
    const base = Date.now() - tr.latency;
    const iso = x => new Date(base + x).toISOString();
    const events = [{ id: crypto.randomUUID(), type: 'trace-create', timestamp: iso(0), body: {
      id: traceId, name: a.name, timestamp: iso(0), userId: tr.user, sessionId: 's_' + hex(r, 8), input: tr.prompt, output: '（模型回复）已为您处理完成。',
      metadata: { scenario: scen, caller: 'SDK 示例脚本', round: 1, agent_id: a.id }, tags: ['scenario:' + scen] } }];
    const oid = new Map();
    for (const s of tr.spans) {
      if (s.kind === 'client' || s.kind === 'gateway' || (s.kind === 'agent' && !s.cross)) continue;
      const id = crypto.randomUUID(); oid.set(s.id, id);
      const parent = oid.get(s.parent) || null;
      const b = { id, traceId, parentObservationId: parent, name: s.kind === 'llm' ? s.label : s.name, startTime: iso(s.start), endTime: iso(s.start + s.dur), metadata: { kind: s.kind } };
      if (s.cross) b.metadata.agent_id = s.agent;
      if (s.kind === 'llm') {
        Object.assign(b, { model: s.model, usageDetails: { input: s.inTok, output: s.outTok }, completionStartTime: s.ttft != null ? iso(s.start + s.ttft) : undefined, input: [{ role: 'user', content: tr.prompt }], output: '（模型回复）' });
        b.metadata.engine = s.engine;
      }
      if (s.err) { b.level = 'ERROR'; b.statusMessage = s.err; }
      events.push({ id: crypto.randomUUID(), type: s.kind === 'llm' ? 'generation-create' : 'span-create', timestamp: b.startTime, body: b });
    }
    const result = await ingestor.ingest(a, events, { sdk: 'lnv-token-sdk/1.0.0 (portal-demo)', protocol: 'demo' });
    const row = await store.getTraceRow(traceId);
    return { trace: { ...JSON.parse(row.data), isNew: true }, rawPrompt: tr.prompt, events: events.length, result: { successes: result.successes.length, errors: result.errors }, config: await remoteConfig(a) };
  }

  /* ---------- 路由 ---------- */
  const STATIC = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Content-Encoding, X-Lnv-Sdk, X-Langfuse-Sdk-Name, X-Langfuse-Sdk-Version, X-Langfuse-Public-Key, X-Langfuse-Secret-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (p.startsWith('/api/')) await ready();

    /* ===== Langfuse 兼容 Public API ===== */
    if (p === '/api/public/health') return send(res, 200, { status: 'OK', version: VERSION });
    if (p === '/api/public/ready') return send(res, 200, { status: 'OK' });
    if (p.startsWith('/api/public/')) {
      const a = await authAgent(req);
      if (!a) return send(res, 401, { message: 'Invalid credentials. Confirm that you\'ve configured the correct host / public key / secret key (or AGENT_KEY).' });
      if (p === '/api/public/ingestion' && req.method === 'POST') {
        const body = await readJson(req);
        const r = await ingestor.ingest(a, body.batch || [], { sdk: (body.metadata && (body.metadata.sdk_name ? `${body.metadata.sdk_name}/${body.metadata.sdk_version || ''}` : null)) || sdkOf(req), protocol: 'langfuse-ingestion' });
        return send(res, 207, { successes: r.successes, errors: r.errors });
      }
      if (p === '/api/public/otel/v1/traces' && req.method === 'POST') {
        const buf = await readBody(req);
        let parsed; try { parsed = parseOtlp(buf, req.headers['content-type']); } catch (e) { return fail(res, 400, 'invalid OTLP payload: ' + e.message); }
        const r = await ingestor.ingest(a, parsed.events, { sdk: parsed.sdk || sdkOf(req), protocol: 'otlp' });
        if (r.errors.length) console.warn('[otlp] rejected events:', r.errors.slice(0, 3));
        if (/json/i.test(req.headers['content-type'] || '')) return send(res, 200, { partialSuccess: r.errors.length ? { rejectedSpans: r.errors.length, errorMessage: r.errors[0].message } : {} });
        res.writeHead(200, { 'Content-Type': 'application/x-protobuf' }); return res.end(); // 空 ExportTraceServiceResponse
      }
      if (p === '/api/public/lnv/config' && req.method === 'GET') return send(res, 200, await remoteConfig(a));
      if (p === '/api/public/projects' && req.method === 'GET') return send(res, 200, { data: [{ id: a.id, name: a.name, metadata: { owner: a.owner, org: a.org } }] });
      if (p.startsWith('/api/public/traces/') && req.method === 'GET') {
        const row = await store.getTraceRow(decodeURIComponent(p.slice('/api/public/traces/'.length)));
        if (!row || row.agent_id !== a.id) return fail(res, 404, 'trace not found');
        return send(res, 200, JSON.parse(row.data));
      }
      return fail(res, 404, 'not supported by this Langfuse-compatible server: ' + p);
    }

    /* ===== 门户 API ===== */
    if (p.startsWith('/api/')) {
      /* ----- 登录 / 会话 ----- */
      if (p === '/api/login' && req.method === 'POST') {
        const b = await readJson(req);
        const u = await auth.login(b.username, b.password, clientIp(req));
        const c = await auth.issue(u);
        return send(res, 200, { user: { ...userDto(u), platform: viewerOf(u).platform } }, { 'Set-Cookie': sessionCookie(req, c.value, c.maxAge) });
      }
      if (p === '/api/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
      const me = await auth.current(cookieOf(req, 'tk_session'));
      if (p === '/api/session' && req.method === 'GET') return send(res, 200, { authenticated: !!me, user: me ? { ...userDto(me), platform: viewerOf(me).platform } : null });
      if (!me) return fail(res, 401, 'AUTH_REQUIRED');
      const v = viewerOf(me);

      /* ----- 本人：修改密码 ----- */
      if (p === '/api/me/password' && req.method === 'POST') {
        const b = await readJson(req);
        if (!auth.verifyPassword(b.oldPassword, me.pw_hash)) return fail(res, 400, '当前密码不正确');
        await auth.setPassword(me.username, b.newPassword);
        const c = await auth.issue(await db.one('SELECT * FROM users WHERE username=?', [me.username]));
        return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, c.value, c.maxAge) });
      }

      /* ----- 账号管理（仅系统管理员） ----- */
      if (p === '/api/users' || p.startsWith('/api/users/')) {
        if (me.role !== 'sysadmin') return fail(res, 403, '需要系统管理员角色');
        if (p === '/api/users' && req.method === 'GET') {
          const counts = {}; for (const r of await db.query('SELECT owner, COUNT(*)::int n FROM agents GROUP BY owner')) counts[r.owner] = r.n;
          return send(res, 200, (await db.query('SELECT * FROM users ORDER BY created_at')).map(u => ({ ...userDto(u), agents: counts[u.username] || 0 })));
        }
        if (p === '/api/users' && req.method === 'POST') {
          const b = await readJson(req);
          const u = await auth.createUser({ username: b.username, name: b.name, role: b.role, password: b.password });
          return send(res, 201, userDto(u));
        }
        const um = /^\/api\/users\/([^/]+)$/.exec(p); if (!um) return fail(res, 404, 'not found');
        const target = await db.one('SELECT * FROM users WHERE username=?', [decodeURIComponent(um[1]).toLowerCase()]);
        if (!target) return fail(res, 404, '账号不存在');
        const self = target.username === me.username;
        const otherSysadmins = async () => (await db.one("SELECT COUNT(*)::int n FROM users WHERE role='sysadmin' AND disabled=0 AND username<>?", [target.username])).n;
        if (req.method === 'PATCH') {
          const b = await readJson(req);
          if (b.role != null) {
            validateRole(b.role);
            if (self && b.role !== target.role) return fail(res, 400, '不能修改自己的角色');
            if (target.role === 'sysadmin' && b.role !== 'sysadmin' && !(await otherSysadmins())) return fail(res, 400, '至少保留一个系统管理员');
            await db.query('UPDATE users SET role=? WHERE username=?', [b.role, target.username]);
          }
          if (b.name != null) await db.query('UPDATE users SET display_name=? WHERE username=?', [String(b.name).trim().slice(0, 40) || target.username, target.username]);
          if (b.disabled != null) {
            if (self) return fail(res, 400, '不能停用自己');
            if (b.disabled && target.role === 'sysadmin' && !(await otherSysadmins())) return fail(res, 400, '至少保留一个系统管理员');
            await db.query('UPDATE users SET disabled=?, token_ver=token_ver+1 WHERE username=?', [b.disabled ? 1 : 0, target.username]);
          }
          if (b.password != null) await auth.setPassword(target.username, validatePassword(b.password));
          return send(res, 200, userDto(await db.one('SELECT * FROM users WHERE username=?', [target.username])));
        }
        if (req.method === 'DELETE') {
          if (self) return fail(res, 400, '不能删除自己');
          if (target.role === 'sysadmin' && !(await otherSysadmins())) return fail(res, 400, '至少保留一个系统管理员');
          const n = (await db.one('SELECT COUNT(*)::int n FROM agents WHERE owner=?', [target.username])).n;
          if (n) return fail(res, 409, `该账号名下还有 ${n} 个 Agent，请先转移`);
          await db.query('DELETE FROM users WHERE username=?', [target.username]);
          return send(res, 200, { ok: true });
        }
        return fail(res, 405, 'method not allowed');
      }

      if (p === '/api/bootstrap' && req.method === 'GET') return send(res, 200, await bootstrap(v, Math.min(5000, +url.searchParams.get('limit') || 2000)));
      // 轮询：自 since 以来新到达 / 更新的 Trace（替代 SSE，兼容 Serverless）
      if (p === '/api/changes' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since')) || Date.now();
        const all = await store.agents(); const visible = all.filter(a => canSee(v, a)).map(a => a.id);
        const rows = await db.query('SELECT id, agent_id, updated_at FROM traces WHERE updated_at>? AND agent_id = ANY(?) ORDER BY updated_at DESC LIMIT 200', [since, visible]);
        return send(res, 200, { now: Date.now(), items: rows.map(r => ({ id: r.id, agent: r.agent_id })) });
      }
      if (p.startsWith('/api/traces/') && req.method === 'GET') {
        const row = await store.getTraceRow(decodeURIComponent(p.slice('/api/traces/'.length)));
        if (!row) return fail(res, 404, 'trace not found');
        const a = await store.agent(row.agent_id); if (!a || !canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, JSON.parse(row.data));
      }
      if (p === '/api/agents' && req.method === 'GET') { const names = await userNames(); return send(res, 200, (await store.agents()).map(a => agentDto(a, v, names))); }
      if (p === '/api/agents' && req.method === 'POST') {
        const b = await readJson(req);
        const name = String(b.name || '').trim().slice(0, 60) || '未命名 Agent';
        const id = 'agt_' + crypto.randomBytes(4).toString('hex');
        const k = genKeys(); const model = String(b.model || 'gpt-4o'); const scen = String(b.scenario || 'default').slice(0, 60);
        await db.query(`INSERT INTO agents(id,name,org,owner,mode,avg_in,avg_out,mix,scen,callers,public_key,secret_key,created_at,seeded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
          [id, name, String(b.org || '未分配').slice(0, 60), v.username, b.mode === 'B' ? 'B' : 'A', 2600, 800, JSON.stringify({ [model]: 1 }), JSON.stringify({ [scen]: 1 }), JSON.stringify({ 'SDK 示例脚本': 1 }), k.publicKey, k.secretKey, Date.now()]);
        const cfg = await store.getKV('cfg'); cfg.promptOn = { ...(cfg.promptOn || {}), [id]: false }; await store.setKV('cfg', cfg);
        return send(res, 201, { agent: agentDto(await store.agent(id), v, await userNames()), project: 'proj-' + id.slice(4, 8), agentKey: k.secretKey, publicKey: k.publicKey, secretKey: k.secretKey });
      }
      let m;
      if ((m = /^\/api\/agents\/([^/]+)\/credentials$/.exec(p)) && req.method === 'GET') {
        const a = await store.agent(decodeURIComponent(m[1])); if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, { agentId: a.id, agentKey: a.secret_key, publicKey: a.public_key, secretKey: a.secret_key });
      }
      if ((m = /^\/api\/agents\/([^/]+)\/rotate-key$/.exec(p)) && req.method === 'POST') {
        const a = await store.agent(decodeURIComponent(m[1])); if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        const k = genKeys(); await db.query('UPDATE agents SET public_key=?, secret_key=? WHERE id=?', [k.publicKey, k.secretKey, a.id]);
        return send(res, 200, { agentId: a.id, agentKey: k.secretKey, publicKey: k.publicKey, secretKey: k.secretKey });
      }
      if (p === '/api/config' && req.method === 'PUT') {
        if (!v.platform) return fail(res, 403, '需要平台管理者角色');
        const b = await readJson(req); const cfg = await store.getKV('cfg');
        if (b.sampleRate != null) cfg.sampleRate = Math.max(0, Math.min(100, Number(b.sampleRate) || 0));
        if (b.redact) cfg.redact = { ...cfg.redact, ...b.redact };
        if (b.promptOn) cfg.promptOn = { ...cfg.promptOn, ...b.promptOn };
        await store.setKV('cfg', cfg); return send(res, 200, cfg);
      }
      if (p === '/api/alerts' && req.method === 'PUT') {
        if (!v.platform) return fail(res, 403, '需要平台管理者角色');
        const b = await readJson(req); const al = { ...(await store.getKV('alerts')), ...b }; await store.setKV('alerts', al); return send(res, 200, al);
      }
      if (p === '/api/demo/run' && req.method === 'POST') {
        const b = await readJson(req); const a = await store.agent(String(b.agentId || ''));
        if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, await demoRun(a));
      }
      return fail(res, 404, 'not found');
    }

    /* ===== 静态资源 ===== */
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(path.resolve(publicDir))) return fail(res, 403, 'forbidden');
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': STATIC[path.extname(file)] || 'application/octet-stream' }); res.end(data);
    });
  }

  async function handler(req, res) {
    try { await handle(req, res); }
    catch (e) { if (!e.status || e.status >= 500) console.error('[error]', req.method, req.url, e); if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'internal error'); else res.end(); }
  }
  handler.ready = async () => { await ready(); return { db, store, ingestor }; };
  handler.close = async () => { if (readyP) { try { await readyP; await db.close(); } catch { } } };
  return handler;
}

/** 本地运行：包装成 http.Server */
function createApp(opts) {
  const handler = createHandler(opts);
  const server = http.createServer(handler);
  server.handler = handler;
  server.on('close', () => { handler.close(); });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8080), host = process.env.HOST || '0.0.0.0';
  const server = createApp();
  server.handler.ready().then(({ db }) => {
    server.listen(port, host, () => {
      console.log(`\n  Agent Token 观测平台 v${VERSION}（数据库：${db.kind === 'postgres' ? 'Postgres' : 'PGlite 本地'}）`);
      console.log(`  门户:            http://localhost:${port}/`);
      console.log(`  Langfuse Host:   http://localhost:${port}   (LANGFUSE_HOST / LANGFUSE_BASE_URL)`);
      console.log(`  OTLP Endpoint:   http://localhost:${port}/api/public/otel/v1/traces\n`);
    });
  }).catch(e => { console.error('数据库初始化失败：', e); process.exit(1); });
}

module.exports = { createApp, createHandler };
