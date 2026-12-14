// Agent Token 观测平台 · 后端服务（B/S 架构）
// - 门户 API：/api/*
// - Langfuse 兼容采集 API：/api/public/ingestion、/api/public/otel/v1/traces（官方 Langfuse SDK 可直接接入）
// - SDK 远程配置：/api/public/lnv/config
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { open, createStore } = require('./store');
const { seed, makeTrace, rng, hex, genKeys, dayKey, ME, PROMPTS } = require('./seed');
const { createIngestor } = require('./ingest');
const { parseOtlp } = require('./otlp');

const VERSION = '1.0.0';
const DAYS = 30;
const BASE_MODELS = {
  'gpt-4o': { name: 'GPT-4o', c: 'var(--s1)' }, 'claude-sonnet': { name: 'Claude Sonnet', c: 'var(--s2)' }, 'qwen-max': { name: 'Qwen-Max', c: 'var(--s3)' },
  'deepseek-v3': { name: 'DeepSeek-V3', c: 'var(--s4)' }, 'glm-4': { name: 'GLM-4', c: 'var(--s5)' }, 'lnv-qwen-72b': { name: '私有 Qwen-72B', c: 'var(--s7)' },
};
const EXTRA_COLORS = ['var(--s6)', 'var(--s8)', '#8b5cf6', '#14b8a6', '#f59e0b', '#ec4899', '#22c55e', '#64748b'];

function createApp({ dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'token-observability.db'), doSeed = process.env.SEED !== 'false', publicDir = path.join(__dirname, '..', 'public') } = {}) {
  const db = open(dbPath);
  const store = createStore(db);
  if (doSeed && store.agents().length === 0) { store.tx(() => seed(db, store)); console.log('[seed] 已写入演示数据'); }
  if (!store.getKV('cfg')) store.setKV('cfg', { sampleRate: 10, promptOn: {}, redact: { phone: true, email: true, idcard: true, apikey: true } });
  if (!store.getKV('alerts')) store.setKV('alerts', { spike: true, single: true, p99: true, err: false });

  /* ---------- 实时推送（SSE） ---------- */
  const clients = new Set(); let pending = new Map(); let timer = null;
  function broadcast(traceId, agentId) {
    pending.set(traceId, agentId);
    if (timer) return;
    timer = setTimeout(() => {
      const payload = JSON.stringify({ type: 'traces', items: [...pending].map(([id, agent]) => ({ id, agent })) });
      pending = new Map(); timer = null;
      for (const c of clients) c.write(`event: traces\ndata: ${payload}\n\n`);
    }, 400);
  }
  const ingestor = createIngestor(store, { onTrace: broadcast });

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
  function authAgent(req) {
    const h = req.headers.authorization || '';
    const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
    if (/^basic /i.test(h)) {
      const [pk, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':'); const sk = rest.join(':');
      const a = store.agentByPublicKey(pk); return a && safeEq(a.secret_key, sk) ? a : null;
    }
    if (/^bearer /i.test(h)) return store.agentBySecretKey(h.slice(7).trim()) || null;
    const pk = req.headers['x-langfuse-public-key'], sk = req.headers['x-langfuse-secret-key'];
    if (pk && sk) { const a = store.agentByPublicKey(pk); return a && safeEq(a.secret_key, sk) ? a : null; }
    return null;
  }
  /** 门户身份（演示：X-Role 头模拟 AIOS-IAM；生产环境替换为 SSO / ADFS） */
  function viewer(req, url) {
    const role = (req.headers['x-role'] || url.searchParams.get('role')) === 'admin' ? 'admin' : 'owner';
    return { role, user: ME[role] };
  }
  const canSee = (v, a) => v.role === 'admin' || a.owner === v.user;
  const sdkOf = req => { const ua = req.headers['x-lnv-sdk'] || req.headers['x-langfuse-sdk-name'] && `${req.headers['x-langfuse-sdk-name']}/${req.headers['x-langfuse-sdk-version'] || ''}` || req.headers['user-agent'] || 'unknown'; return String(ua).slice(0, 80); };
  const mask = sk => sk.slice(0, 13) + '••••';
  const agentDto = (a, v) => ({
    id: a.id, name: a.name, org: a.org, owner: a.owner, mode: a.mode, avgIn: a.avg_in, avgOut: a.avg_out,
    mix: JSON.parse(a.mix), scen: JSON.parse(a.scen), callers: JSON.parse(a.callers),
    key: mask(a.secret_key), publicKey: canSee(v, a) ? a.public_key : null, isNew: !a.seeded && Date.now() - a.created_at < 7 * 864e5, createdAt: a.created_at,
  });
  const remoteConfig = a => { const cfg = store.getKV('cfg'); return { agent_id: a.id, agent_name: a.name, owner: a.owner, org: a.org, public_key: a.public_key, prompt_capture: !!(cfg.promptOn || {})[a.id], prompt_sample_rate: cfg.sampleRate, redact: cfg.redact, refresh_interval_s: 60, server_version: VERSION }; };

  function dates() { const out = []; const now = new Date(); for (let i = DAYS - 1; i >= 0; i--) { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i); out.push(dayKey(d)); } return out; }

  /* ---------- 门户：一次性拉取视图数据 ---------- */
  function bootstrap(v, limit = 2000) {
    const all = store.agents();
    const visible = all.filter(a => canSee(v, a)).map(a => a.id);
    const ds = dates(); const dIdx = new Map(ds.map((d, i) => [d, i]));
    const ph = visible.map(() => '?').join(',') || "''";
    const daily = {}; visible.forEach(id => { daily[id] = ds.map(() => ({ tok: 0, in: 0, out: 0, calls: 0, byModel: {}, byScen: {}, byCaller: {} })); });
    const rows = db.prepare(`SELECT * FROM daily WHERE day>=? AND agent_id IN (${ph})`).all(ds[0], ...visible);
    const modelsSeen = new Set(); const mixCalc = {};
    for (const r of rows) {
      const i = dIdx.get(r.day); if (i === undefined) continue; const d = daily[r.agent_id][i];
      if (r.kind === 'all') { d.tok += r.tok; d.in += r.inp; d.out += r.out; d.calls += r.calls; }
      else if (r.kind === 'model') { d.byModel[r.key] = (d.byModel[r.key] || 0) + r.tok; modelsSeen.add(r.key); (mixCalc[r.agent_id] ||= {})[r.key] = (mixCalc[r.agent_id][r.key] || 0) + r.tok; }
      else if (r.kind === 'scen') d.byScen[r.key] = (d.byScen[r.key] || 0) + r.tok;
      else if (r.kind === 'caller') d.byCaller[r.key] = (d.byCaller[r.key] || 0) + r.tok;
    }
    const now = Date.now();
    const traces = db.prepare(`SELECT data, created_at, seeded FROM traces WHERE agent_id IN (${ph}) ORDER BY ts DESC LIMIT ?`).all(...visible, limit)
      .map(r => { const t = JSON.parse(r.data); t.isNew = !r.seeded && now - r.created_at < 30 * 60e3; t.spans.forEach(s => s.model && modelsSeen.add(s.model)); modelsSeen.add(t.model); return t; });
    const agents = all.map(a => {
      const d = agentDto(a, v);
      const m = mixCalc[a.id]; if (m) { const tot = Object.values(m).reduce((s, x) => s + x, 0); if (tot > 0) d.mix = Object.fromEntries(Object.entries(m).filter(([, x]) => x > 0).map(([k, x]) => [k, x / tot])); }
      Object.keys(d.mix).forEach(k => modelsSeen.add(k));
      return d;
    });
    const models = { ...BASE_MODELS }; let ci = 0;
    for (const m of modelsSeen) if (m && !models[m]) models[m] = { name: m, c: EXTRA_COLORS[ci++ % EXTRA_COLORS.length] };
    // 接入健康度
    const since = now - 7 * 864e5;
    const health = {};
    for (const r of db.prepare(`SELECT agent_id, SUM(events) ok, SUM(errors) err, MAX(ts) last FROM ingest_log WHERE ts>? GROUP BY agent_id`).all(since)) health[r.agent_id] = { ok: r.ok, err: r.err, last: r.last };
    for (const r of db.prepare(`SELECT agent_id, sdk FROM ingest_log WHERE id IN (SELECT MAX(id) FROM ingest_log GROUP BY agent_id)`).all()) (health[r.agent_id] ||= {}).sdk = r.sdk;
    for (const r of db.prepare(`SELECT agent_id, COUNT(*) n, SUM(json_extract(data,'$.user')<>'anonymous' AND json_extract(data,'$.scenario')<>'default') good FROM traces WHERE ts>? GROUP BY agent_id`).all(since)) Object.assign(health[r.agent_id] ||= {}, { traces: r.n, tagged: r.good });
    return { version: VERSION, now: new Date().toISOString(), dates: ds, me: { ...v, owner: ME.owner, admin: ME.admin }, models, agents, daily, traces, cfg: store.getKV('cfg'), alerts: store.getKV('alerts'), health: v.role === 'admin' ? health : {} };
  }

  /* ---------- 门户：示例调用（模拟业务 Agent 通过 SDK 上报，走真实采集管线） ---------- */
  function demoRun(a) {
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
    const result = ingestor.ingest(a, events, { sdk: 'lnv-token-sdk/1.0.0 (portal-demo)', protocol: 'demo' });
    const row = store.getTraceRow(traceId);
    return { trace: { ...JSON.parse(row.data), isNew: true }, rawPrompt: tr.prompt, events: events.length, result: { successes: result.successes.length, errors: result.errors }, config: remoteConfig(a) };
  }

  /* ---------- 路由 ---------- */
  const STATIC = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Content-Encoding, X-Role, X-Lnv-Sdk, X-Langfuse-Sdk-Name, X-Langfuse-Sdk-Version, X-Langfuse-Public-Key, X-Langfuse-Secret-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    /* ===== Langfuse 兼容 Public API ===== */
    if (p === '/api/public/health') return send(res, 200, { status: 'OK', version: VERSION });
    if (p === '/api/public/ready') return send(res, 200, { status: 'OK' });
    if (p.startsWith('/api/public/')) {
      const a = authAgent(req);
      if (!a) return send(res, 401, { message: 'Invalid credentials. Confirm that you\'ve configured the correct host / public key / secret key (or AGENT_KEY).' });
      if (p === '/api/public/ingestion' && req.method === 'POST') {
        const body = await readJson(req);
        const r = ingestor.ingest(a, body.batch || [], { sdk: (body.metadata && (body.metadata.sdk_name ? `${body.metadata.sdk_name}/${body.metadata.sdk_version || ''}` : null)) || sdkOf(req), protocol: 'langfuse-ingestion' });
        return send(res, 207, { successes: r.successes, errors: r.errors });
      }
      if (p === '/api/public/otel/v1/traces' && req.method === 'POST') {
        const buf = await readBody(req);
        let parsed; try { parsed = parseOtlp(buf, req.headers['content-type']); } catch (e) { return fail(res, 400, 'invalid OTLP payload: ' + e.message); }
        const r = ingestor.ingest(a, parsed.events, { sdk: parsed.sdk || sdkOf(req), protocol: 'otlp' });
        if (r.errors.length) console.warn('[otlp] rejected events:', r.errors.slice(0, 3));
        if (/json/i.test(req.headers['content-type'] || '')) return send(res, 200, { partialSuccess: r.errors.length ? { rejectedSpans: r.errors.length, errorMessage: r.errors[0].message } : {} });
        res.writeHead(200, { 'Content-Type': 'application/x-protobuf' }); return res.end(); // 空 ExportTraceServiceResponse
      }
      if (p === '/api/public/lnv/config' && req.method === 'GET') return send(res, 200, remoteConfig(a));
      if (p === '/api/public/projects' && req.method === 'GET') return send(res, 200, { data: [{ id: a.id, name: a.name, metadata: { owner: a.owner, org: a.org } }] });
      if (p.startsWith('/api/public/traces/') && req.method === 'GET') {
        const row = store.getTraceRow(decodeURIComponent(p.slice('/api/public/traces/'.length)));
        if (!row || row.agent_id !== a.id) return fail(res, 404, 'trace not found');
        return send(res, 200, JSON.parse(row.data));
      }
      return fail(res, 404, 'not supported by this Langfuse-compatible server: ' + p);
    }

    /* ===== 门户 API ===== */
    if (p.startsWith('/api/')) {
      const v = viewer(req, url);
      if (p === '/api/bootstrap' && req.method === 'GET') return send(res, 200, bootstrap(v, Math.min(5000, +url.searchParams.get('limit') || 2000)));
      if (p === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`event: hello\ndata: {"version":"${VERSION}"}\n\n`);
        clients.add(res); const ka = setInterval(() => res.write(': ka\n\n'), 25000);
        req.on('close', () => { clearInterval(ka); clients.delete(res); }); return;
      }
      if (p.startsWith('/api/traces/') && req.method === 'GET') {
        const row = store.getTraceRow(decodeURIComponent(p.slice('/api/traces/'.length)));
        if (!row) return fail(res, 404, 'trace not found');
        const a = store.agent(row.agent_id); if (!a || !canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, JSON.parse(row.data));
      }
      if (p === '/api/agents' && req.method === 'GET') return send(res, 200, store.agents().map(a => agentDto(a, v)));
      if (p === '/api/agents' && req.method === 'POST') {
        const b = await readJson(req);
        const name = String(b.name || '').trim().slice(0, 60) || '未命名 Agent';
        const id = 'agt_' + crypto.randomBytes(4).toString('hex');
        const k = genKeys(); const model = String(b.model || 'gpt-4o'); const scen = String(b.scenario || 'default').slice(0, 60);
        db.prepare(`INSERT INTO agents(id,name,org,owner,mode,avg_in,avg_out,mix,scen,callers,public_key,secret_key,created_at,seeded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)`)
          .run(id, name, String(b.org || '未分配').slice(0, 60), v.user, b.mode === 'B' ? 'B' : 'A', 2600, 800, JSON.stringify({ [model]: 1 }), JSON.stringify({ [scen]: 1 }), JSON.stringify({ 'SDK 示例脚本': 1 }), k.publicKey, k.secretKey, Date.now());
        const cfg = store.getKV('cfg'); cfg.promptOn = { ...(cfg.promptOn || {}), [id]: false }; store.setKV('cfg', cfg);
        return send(res, 201, { agent: agentDto(store.agent(id), v), project: 'proj-' + id.slice(4, 8), agentKey: k.secretKey, publicKey: k.publicKey, secretKey: k.secretKey });
      }
      let m;
      if ((m = /^\/api\/agents\/([^/]+)\/credentials$/.exec(p)) && req.method === 'GET') {
        const a = store.agent(decodeURIComponent(m[1])); if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, { agentId: a.id, agentKey: a.secret_key, publicKey: a.public_key, secretKey: a.secret_key });
      }
      if ((m = /^\/api\/agents\/([^/]+)\/rotate-key$/.exec(p)) && req.method === 'POST') {
        const a = store.agent(decodeURIComponent(m[1])); if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        const k = genKeys(); db.prepare('UPDATE agents SET public_key=?, secret_key=? WHERE id=?').run(k.publicKey, k.secretKey, a.id);
        return send(res, 200, { agentId: a.id, agentKey: k.secretKey, publicKey: k.publicKey, secretKey: k.secretKey });
      }
      if (p === '/api/config' && req.method === 'PUT') {
        if (v.role !== 'admin') return fail(res, 403, '需要平台管理者角色');
        const b = await readJson(req); const cfg = store.getKV('cfg');
        if (b.sampleRate != null) cfg.sampleRate = Math.max(0, Math.min(100, Number(b.sampleRate) || 0));
        if (b.redact) cfg.redact = { ...cfg.redact, ...b.redact };
        if (b.promptOn) cfg.promptOn = { ...cfg.promptOn, ...b.promptOn };
        store.setKV('cfg', cfg); return send(res, 200, cfg);
      }
      if (p === '/api/alerts' && req.method === 'PUT') {
        if (v.role !== 'admin') return fail(res, 403, '需要平台管理者角色');
        const b = await readJson(req); const al = { ...store.getKV('alerts'), ...b }; store.setKV('alerts', al); return send(res, 200, al);
      }
      if (p === '/api/demo/run' && req.method === 'POST') {
        const b = await readJson(req); const a = store.agent(String(b.agentId || ''));
        if (!a) return fail(res, 404, 'agent not found'); if (!canSee(v, a)) return fail(res, 403, 'forbidden');
        return send(res, 200, demoRun(a));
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

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => { console.error('[error]', req.method, req.url, e); if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'internal error'); else res.end(); });
  });
  server.store = store; server.ingestor = ingestor;
  server.on('close', () => { for (const c of clients) c.end(); try { db.close(); } catch { } });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8080), host = process.env.HOST || '0.0.0.0';
  createApp().listen(port, host, () => {
    console.log(`\n  Agent Token 观测平台 v${VERSION}`);
    console.log(`  门户:            http://localhost:${port}/`);
    console.log(`  Langfuse Host:   http://localhost:${port}   (LANGFUSE_HOST / LANGFUSE_BASE_URL)`);
    console.log(`  OTLP Endpoint:   http://localhost:${port}/api/public/otel/v1/traces\n`);
  });
}

module.exports = { createApp };
