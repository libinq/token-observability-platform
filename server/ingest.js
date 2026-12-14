// 数据回收管线：接收 Langfuse 事件 → 隐私策略（Prompt 开关 / 采样 / 脱敏）→ 存储 → 构建 Trace 视图 → 增量聚合
'use strict';
const crypto = require('node:crypto');
const { finalizeSpans, dayKey, ENGINE } = require('./seed');

const KINDS = new Set(['client', 'gateway', 'agent', 'task', 'llm', 'tool', 'mcp', 'retriever', 'engine']);

/* ---------------- 隐私：脱敏 / Prompt 采集 / 采样 ---------------- */
const RULES = {
  phone: [/(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g, '[手机号]'],
  email: [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[邮箱]'],
  idcard: [/(?<!\d)\d{17}[\dXx](?!\d)/g, '[身份证]'],
  apikey: [/\b(sk|pk|ak)-[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}/g, '[API Key]'],
};
function redactText(s, redact) {
  let o = String(s);
  for (const k of Object.keys(RULES)) if (redact && redact[k]) o = o.replace(RULES[k][0], RULES[k][1]);
  return o;
}
function redactDeep(v, redact, depth = 0) {
  if (v == null || depth > 12) return v;
  if (typeof v === 'string') return redactText(v, redact);
  if (Array.isArray(v)) return v.map(x => redactDeep(x, redact, depth + 1));
  if (typeof v === 'object') { const o = {}; for (const k in v) o[k] = redactDeep(v[k], redact, depth + 1); return o; }
  return v;
}
/** 同一 Trace 的采样结果是确定的（按 trace id 哈希），保证 trace 内一致 */
function contentPolicy(cfg, agentId, traceId) {
  if (!cfg.promptOn || !cfg.promptOn[agentId]) return 'off';
  const h = crypto.createHash('md5').update(String(traceId)).digest().readUInt32BE(0) % 100;
  return h < (cfg.sampleRate ?? 100) ? 'keep' : 'sampled_out';
}
function applyPolicy(body, policy, cfg) {
  for (const f of ['input', 'output']) {
    if (body[f] === undefined) continue;
    body[f] = policy === 'keep' ? redactDeep(body[f], cfg.redact) : null;
  }
  // metadata 也做脱敏（可能夹带手机号等）
  if (body.metadata) body.metadata = redactDeep(body.metadata, cfg.redact);
  if (body.statusMessage) body.statusMessage = redactText(body.statusMessage, cfg.redact);
  body.__policy = policy;
  return body;
}

/* ---------------- 工具 ---------------- */
function mergeBody(old, nb) {
  const o = old ? { ...old } : {};
  for (const k in nb) {
    const v = nb[k];
    if (v === undefined || v === null) continue;
    if (k === 'metadata' && typeof v === 'object' && !Array.isArray(v) && o.metadata && typeof o.metadata === 'object') o.metadata = { ...o.metadata, ...v };
    else o[k] = v;
  }
  return o;
}
const ms = t => { if (t == null) return null; const n = typeof t === 'number' ? t : Date.parse(t); return Number.isFinite(n) ? n : null; };
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function usageOf(b) {
  const parts = [b.usageDetails, b.usage_details, b.usage].filter(x => x && typeof x === 'object');
  let inp = 0, out = 0;
  for (const u of parts) {
    let i = 0, o = 0;
    for (const [k, v] of Object.entries(u)) {
      if (typeof v !== 'number') continue;
      if (/^(input|prompt)(_tokens|tokens)?$/i.test(k) || /^(input|prompt)/i.test(k) && !/details|cost/i.test(k)) i += v;
      else if (/^(output|completion)/i.test(k) && !/details|cost/i.test(k)) o += v;
    }
    if (i || o) { inp = i; out = o; break; } // 优先 usageDetails
  }
  return { inp: Math.round(inp), out: Math.round(out) };
}
function textOf(v, max = 600) {
  if (v == null) return '';
  if (typeof v === 'string') return v.slice(0, max);
  if (Array.isArray(v)) { // OpenAI messages
    const u = [...v].reverse().find(m => m && (m.role === 'user' || m.role === 'human'));
    if (u) return textOf(u.content, max);
  }
  if (typeof v === 'object') {
    if (v.messages) return textOf(v.messages, max);
    if (typeof v.content === 'string') return v.content.slice(0, max);
    if (typeof v.prompt === 'string') return v.prompt.slice(0, max);
    if (typeof v.input === 'string') return v.input.slice(0, max);
    if (v.args) return textOf(v.args, max);
  }
  try { return JSON.stringify(v).slice(0, max); } catch { return String(v).slice(0, max); }
}

/* ---------------- 接收 Langfuse 事件 ---------------- */
function createIngestor(store, { onTrace } = {}) {
  const Q = c => ({
    getT: id => c.one('SELECT * FROM lf_traces WHERE id=?', [id]),
    putT: (id, agentId, body, sdk, now) => c.query(`INSERT INTO lf_traces(id,agent_id,body,sdk,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body, sdk=COALESCE(excluded.sdk, lf_traces.sdk), updated_at=excluded.updated_at`, [id, agentId, body, sdk, now]),
    getO: id => c.one('SELECT * FROM lf_obs WHERE id=?', [id]),
    putO: (id, traceId, agentId, type, body, ts) => c.query(`INSERT INTO lf_obs(id,trace_id,agent_id,type,body,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET trace_id=excluded.trace_id, type=excluded.type, body=excluded.body, updated_at=excluded.updated_at`, [id, traceId, agentId, type, body, ts]),
    obsOf: traceId => c.query('SELECT * FROM lf_obs WHERE trace_id=? ORDER BY updated_at, id', [traceId]),
    putScore: (id, traceId, agentId, body, now) => c.query(`INSERT INTO lf_scores(id,trace_id,agent_id,body,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET trace_id=excluded.trace_id, body=excluded.body, created_at=excluded.created_at`, [id, traceId, agentId, body, now]),
    round: async (session, ts, id) => (await c.one('SELECT COUNT(*)::int n FROM traces WHERE session=? AND ts<? AND id<>?', [session, ts, id])).n,
    log: (agentId, now, protocol, sdk, ok, err) => c.query('INSERT INTO ingest_log(agent_id,ts,protocol,sdk,events,errors) VALUES(?,?,?,?,?,?)', [agentId, now, protocol, sdk, ok, err]),
  });

  /**
   * @param agent   由 Key 鉴权得到的 Agent（归属不可被上报方改写）
   * @param events  Langfuse ingestion 事件数组 [{id,type,timestamp,body}]
   */
  async function ingest(agent, events, { sdk = null, protocol = 'langfuse-ingestion' } = {}) {
    const cfg = await store.getKV('cfg');
    const successes = [], errors = [], touched = new Set();
    const now = Date.now();
    const list = Array.isArray(events) ? events : [];
    await store.tx(async c => {
      const q = Q(c);
      // 按 trace 加事务级锁（排序后加锁，避免死锁），防止并发上报同一 trace 时重复计数
      const lockIds = [...new Set(list.map(ev => ev && ev.body && (ev.type === 'trace-create' ? ev.body.id : ev.body.traceId)).filter(Boolean).map(String))].sort();
      for (const id of lockIds) await c.query('SELECT pg_advisory_xact_lock(hashtext(?))', [id]);
      for (const ev of list) {
        const evId = ev && ev.id || crypto.randomUUID();
        try {
          if (!ev || typeof ev.type !== 'string' || !ev.body || typeof ev.body !== 'object') throw new Error('invalid event');
          const type = ev.type, body = { ...ev.body };
          if (type === 'trace-create') {
            if (!body.id) body.id = crypto.randomUUID();
            if (!body.timestamp) body.timestamp = ev.timestamp || new Date().toISOString();
            const old = await q.getT(body.id);
            if (old && old.agent_id !== agent.id) throw new Error('trace belongs to another agent');
            applyPolicy(body, contentPolicy(cfg, agent.id, body.id), cfg);
            const merged = mergeBody(old && JSON.parse(old.body), body);
            await q.putT(body.id, agent.id, JSON.stringify(merged), sdk, now);
            touched.add(body.id);
          } else if (type === 'score-create') {
            await q.putScore(body.id || evId, body.traceId || null, agent.id, JSON.stringify(body), now);
          } else if (type === 'sdk-log') {
            // 忽略 SDK 日志
          } else {
            const m = /^([a-z]+)-(create|update)$/.exec(type);
            if (!m) throw new Error('unsupported event type: ' + type);
            let obsType = m[1] === 'observation' ? String(body.type || 'span').toLowerCase() : m[1];
            if (!body.id) body.id = crypto.randomUUID();
            const old = await q.getO(body.id);
            if (old && old.agent_id !== agent.id) throw new Error('observation belongs to another agent');
            const traceId = body.traceId || (old && old.trace_id) || body.id;
            if (old && m[2] === 'update' && obsType === 'span' && old.type && old.type !== 'span') obsType = old.type; // span-update 不覆盖类型
            if (!body.startTime && !old) body.startTime = ev.timestamp || new Date().toISOString();
            applyPolicy(body, contentPolicy(cfg, agent.id, traceId), cfg);
            const merged = mergeBody(old && JSON.parse(old.body), body);
            merged.traceId = traceId;
            await q.putO(body.id, traceId, agent.id, obsType, JSON.stringify(merged), old ? old.updated_at : now);
            // 观察到的 trace 不存在时，自动建一个（与 Langfuse 行为一致）
            const t = await q.getT(traceId);
            if (!t) await q.putT(traceId, agent.id, JSON.stringify({ id: traceId, timestamp: merged.startTime, __policy: contentPolicy(cfg, agent.id, traceId) }), sdk, now);
            else if (t.agent_id !== agent.id) throw new Error('trace belongs to another agent');
            touched.add(traceId);
          }
          successes.push({ id: evId, status: 201 });
        } catch (e) {
          errors.push({ id: evId, status: 400, message: e.message });
        }
      }
      for (const id of touched) await rebuild(agent, id, c);
      await q.log(agent.id, now, protocol, sdk, successes.length, errors.length);
    });
    if (onTrace) for (const id of touched) onTrace(id, agent.id);
    return { successes, errors, traceIds: [...touched] };
  }

  /** 将 Langfuse trace + observations 转成门户使用的 Trace（含 span 树），并增量更新日汇总 */
  async function rebuild(agent, traceId, c) {
    const q = Q(c);
    const tr = await q.getT(traceId); if (!tr) return null;
    const tb = JSON.parse(tr.body);
    const obs = (await q.obsOf(traceId)).map(r => ({ type: r.type, ...JSON.parse(r.body) }));
    const meta = tb.metadata && typeof tb.metadata === 'object' ? tb.metadata : {};
    const tags = Array.isArray(tb.tags) ? tb.tags : [];
    const tagVal = p => { const t = tags.find(x => typeof x === 'string' && x.startsWith(p + ':')); return t ? t.slice(p.length + 1) : null; };

    const starts = obs.map(o => ms(o.startTime)).filter(x => x != null);
    const t0 = Math.min(ms(tb.timestamp) ?? Infinity, ...starts, Infinity);
    const base = Number.isFinite(t0) ? t0 : Date.now();

    obs.sort((a, b) => (ms(a.startTime) ?? 0) - (ms(b.startTime) ?? 0));
    // 官方 Langfuse SDK（@observe）会产生一个包裹整个调用的根 observation：与合成的 Agent 根节点合并，避免重复层级
    const ids = new Set(obs.map(o => o.id));
    const tops = obs.filter(o => !o.parentObservationId || !ids.has(o.parentObservationId));
    let rootObs = null;
    if (tops.length === 1 && (!tb.name || tops[0].name === tb.name) && !/^(generation|embedding|event)$/i.test(String(tops[0].type || ''))) {
      rootObs = tops[0];
      obs.splice(obs.indexOf(rootObs), 1);
      for (const o of obs) if (o.parentObservationId === rootObs.id) o.parentObservationId = null;
      if (String(rootObs.level || '').toUpperCase() === 'ERROR') obs.push({ id: rootObs.id + ':err', type: 'event', name: 'exception', startTime: rootObs.endTime || rootObs.startTime, level: 'ERROR', statusMessage: rootObs.statusMessage, metadata: { kind: 'tool' } });
    }
    const idx = new Map(); obs.forEach((o, i) => idx.set(o.id, i + 1));
    const hasChild = new Set(obs.map(o => o.parentObservationId).filter(Boolean));
    const crossIds = [...new Set(obs.map(o => o.metadata && typeof o.metadata === 'object' && o.metadata.agent_id).filter(x => x && x !== agent.id).map(String))];
    const known = new Set(crossIds.length ? (await c.query('SELECT id FROM agents WHERE id = ANY(?)', [crossIds])).map(r => r.id) : []);
    const spans = [{ id: 0, name: tb.name || (rootObs && rootObs.name) || agent.name, kind: 'agent', agent: agent.id, parent: null, start: 0, dur: 0, depth: 0 }];
    obs.forEach((o, i) => {
      const st = ms(o.startTime) ?? base, en = ms(o.endTime) ?? st;
      const om = o.metadata && typeof o.metadata === 'object' ? o.metadata : {};
      const T = String(o.type || 'span').toLowerCase();
      let kind;
      if (T === 'generation' || (T === 'embedding' && (o.usage || o.usageDetails))) kind = 'llm';
      else if (KINDS.has(om.kind) && om.kind !== 'llm') kind = om.kind;
      else kind = ({ agent: 'agent', tool: 'tool', retriever: 'retriever', embedding: 'retriever', chain: 'task', event: 'tool', guardrail: 'tool', evaluator: 'tool' })[T] || (hasChild.has(o.id) ? 'task' : 'tool');
      const s = { id: i + 1, name: o.name || T, kind, agent: agent.id, parent: idx.get(o.parentObservationId) ?? 0, start: Math.max(0, st - base), dur: Math.max(0, en - st), depth: 0, obsId: o.id };
      if (kind === 'agent' && om.agent_id && known.has(String(om.agent_id)) && om.agent_id !== agent.id) { s.agent = om.agent_id; s.cross = true; }
      if (kind === 'llm') {
        const { inp, out } = usageOf(o);
        s.label = o.name || 'generation'; s.name = /^llm\b/i.test(s.name) ? s.name : 'llm · ' + s.name;
        s.model = o.model || om.model || 'unknown'; s.engine = om.engine || ENGINE(s.model);
        s.inTok = inp; s.outTok = out;
        const cs = ms(o.completionStartTime);
        s.ttft = cs != null ? Math.max(0, cs - st) : null;
        s.tpot = out > 0 ? Math.max(1, Math.round((s.dur - (s.ttft || 0)) / out)) : 1;
      }
      if (String(o.level || '').toUpperCase() === 'ERROR') s.err = o.statusMessage || 'ERROR';
      spans.push(s);
    });
    // 修正父子（防止父节点缺失或成环）与深度
    for (const s of spans) if (s.parent !== null && (s.parent === s.id || !spans[s.parent])) s.parent = 0;
    const depthOf = (s, guard = 0) => s.parent === null || guard > 64 ? 0 : depthOf(spans[s.parent], guard + 1) + 1;
    spans.forEach(s => { s.depth = depthOf(s); });
    // 子节点顺序：保证父在前（finalizeSpans 逆序累计）
    const order = []; const kids = new Map(); spans.forEach(s => { if (s.parent !== null) { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(s); } });
    (function walk(s) { order.push(s); (kids.get(s.id) || []).forEach(walk); })(spans[0]);
    const remap = new Map(order.map((s, i) => [s.id, i]));
    order.forEach(s => { s.id = remap.get(s.id); if (s.parent !== null) s.parent = remap.get(s.parent); });
    const sp = order;
    const end = Math.max(0, ...sp.map(s => s.start + s.dur), ms(tb.endTime) != null ? ms(tb.endTime) - base : 0, rootObs && ms(rootObs.endTime) != null ? ms(rootObs.endTime) - base : 0);
    sp[0].dur = Math.max(1, end);
    finalizeSpans(sp);

    const gens = sp.filter(s => s.kind === 'llm');
    const main = gens.filter(g => !g.err).sort((a, b) => b.outTok - a.outTok)[0] || gens[0];
    const scenario = String(meta.scenario || tagVal('scenario') || tb.name || 'default');
    const session = String(tb.sessionId || meta.session_id || 's_' + String(traceId).replace(/[^\w]/g, '').slice(0, 8));
    const policy = tb.__policy || 'off';
    let prompt = textOf(tb.input);
    if (!prompt && rootObs && rootObs.input != null) prompt = textOf(rootObs.input);
    if (!prompt) { const g0 = obs.find(o => o.input != null); if (g0) prompt = textOf(g0.input); }
    if (policy === 'off') prompt = '[未采集] Prompt 采集关闭，仅保留用量';
    else if (policy === 'sampled_out') prompt = '[采样丢弃] 本条未命中 Prompt 采样，Token 用量已全量保留';
    else if (!prompt) prompt = '(无 Prompt 内容)';
    const sdk = tr.sdk || 'langfuse-compatible';
    const ts = new Date(base).toISOString();
    const t = {
      id: traceId, ts, agent: agent.id, scenario, user: String(tb.userId || meta.user_id || 'anonymous'), session,
      round: Number(meta.round) || ((await q.round(session, base, traceId)) + 1),
      caller: String(meta.caller || tagVal('caller') || (/lnv/i.test(sdk) ? 'SDK' : 'Langfuse SDK')),
      model: main ? main.model : 'unknown', status: sp.some(s => s.err) ? 'error' : 'ok',
      inTok: sp[0].totIn, outTok: sp[0].totOut, latency: sp[0].dur, spans: sp, ttft: main ? main.ttft : null,
      tasks: sp.filter(s => s.kind === 'task').length, prompt, sdk, release: tb.release || null, version: tb.version || null, tags,
      output: policy === 'keep' ? textOf(tb.output) : null,
    };
    // 增量聚合：先扣减旧贡献，再加上新贡献（同一 trace 多次上报不重复计数）
    const byModel = {}; gens.forEach(g => { byModel[g.model] = (byModel[g.model] || 0) + g.inTok + g.outTok; });
    const contrib = { day: dayKey(new Date(base)), inp: t.inTok, out: t.outTok, scen: scenario, caller: t.caller, byModel };
    const oldRow = await store.getTraceRow(traceId, c);
    const oldC = oldRow && oldRow.contrib ? JSON.parse(oldRow.contrib) : null;
    if (oldC) await applyContrib(agent.id, oldC, -1, c);
    await applyContrib(agent.id, contrib, 1, c);
    await store.putTrace(t, { contrib }, c);
    return t;
  }
  async function applyContrib(agentId, x, sign, ex) {
    const tok = x.inp + x.out;
    await store.addDaily(agentId, x.day, 'all', '', sign * tok, sign * x.inp, sign * x.out, sign, ex);
    await store.addDaily(agentId, x.day, 'scen', x.scen, sign * tok, 0, 0, 0, ex);
    await store.addDaily(agentId, x.day, 'caller', x.caller, sign * tok, 0, 0, 0, ex);
    for (const m in x.byModel) await store.addDaily(agentId, x.day, 'model', m, sign * x.byModel[m], 0, 0, 0, ex);
  }

  return { ingest, rebuild };
}

module.exports = { createIngestor, redactText, contentPolicy };
