// @lnv/token-sdk：Agent Token 观测平台 JS/TS SDK（Langfuse Ingestion 协议，零依赖，Node.js >= 18）
//
//   import { init, observe, tag } from "@lnv/token-sdk";
//   init({ agentKey: process.env.AGENT_KEY });
//   export const run = observe({ scenario: "code_review" }, async (task, user) => {
//     tag({ userId: user.id, sessionId: task.id });
//     return llm.chat(buildPrompt(task));
//   });
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const VERSION = '1.0.0';
const uid = () => randomUUID().replace(/-/g, '');
const iso = d => (d instanceof Date ? d : new Date(d ?? Date.now())).toISOString();
const log = { warn: (...a) => process.env.LNV_TOKEN_SILENT || console.warn('[lnv-token]', ...a), debug: (...a) => process.env.LNV_TOKEN_DEBUG && console.debug('[lnv-token]', ...a) };

/* ---------------- 隐私管线（与服务端一致，服务端会再复核） ---------------- */
const RULES = {
  phone: [/(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g, '[手机号]'],
  email: [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[邮箱]'],
  idcard: [/(?<!\d)\d{17}[\dXx](?!\d)/g, '[身份证]'],
  apikey: [/\b(sk|pk|ak)-[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}/g, '[API Key]'],
};
export function redact(v, rules = {}, depth = 0) {
  if (v == null || depth > 12) return v;
  if (typeof v === 'string') { let s = v; for (const k in RULES) if (rules[k]) s = s.replace(RULES[k][0], RULES[k][1]); return s; }
  if (Array.isArray(v)) return v.map(x => redact(x, rules, depth + 1));
  if (typeof v === 'object') { const o = {}; for (const k in v) o[k] = redact(v[k], rules, depth + 1); return o; }
  return v;
}
function policy(cfg, traceId) {
  if (!cfg.prompt_capture) return 'off';
  const h = createHash('md5').update(String(traceId)).digest().readUInt32BE(0) % 100;
  return h < (cfg.prompt_sample_rate ?? 100) ? 'keep' : 'sampled_out';
}
function jsonable(v, depth = 0) {
  if (v == null || ['string', 'number', 'boolean'].includes(typeof v)) return v;
  if (depth > 8) return String(v);
  if (Array.isArray(v)) return v.map(x => jsonable(x, depth + 1));
  if (typeof v === 'object') { try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); } }
  return String(v);
}

/* ---------------- Client：鉴权、远程配置、异步批量导出、重试、落盘 ---------------- */
const DEFAULT_CFG = { prompt_capture: false, prompt_sample_rate: 0, redact: { phone: true, email: true, idcard: true, apikey: true }, refresh_interval_s: 60 };

export class Client {
  constructor({ agentKey, host, flushInterval = 2000, batchSize = 50, maxBuffer = 10000, timeout = 5000, enabled = true, spoolDir, release, environment } = {}) {
    if (!agentKey) throw new Error('agentKey 不能为空：请设置环境变量 AGENT_KEY 或 init({ agentKey })');
    Object.assign(this, { agentKey, host: String(host).replace(/\/+$/, ''), flushInterval, batchSize, maxBuffer, timeout, enabled, release, environment });
    this.config = { ...DEFAULT_CFG }; this.identity = {}; this.publicKey = null;
    this.buf = []; this.stats = { sent: 0, failedAttempts: 0, dropped: 0 };
    this.spoolFile = join(spoolDir || join(homedir(), '.lnv_token', 'spool'), `${agentKey.slice(-12)}.jsonl`);
    this.lastCfg = 0; this.backoff = 0; this.flushing = null;
    if (!enabled) return;
    this.ready = this.refreshConfig();
    this.loadSpool();
    this.timer = setInterval(() => this.tick(), flushInterval); this.timer.unref?.();
    this.onExit = () => { this.shutdown().catch(() => { }); };
    process.once('beforeExit', this.onExit);
  }
  async request(method, path, body) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.timeout);
    try {
      const r = await fetch(this.host + path, { method, signal: ctl.signal, headers: { Authorization: 'Bearer ' + this.agentKey, 'Content-Type': 'application/json', 'X-Lnv-Sdk': `lnv-token-sdk-js/${VERSION}` }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text(); const j = text ? JSON.parse(text) : {};
      if (!r.ok && r.status !== 207) { const e = new Error(`HTTP ${r.status}: ${j.message || text}`); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(t); }
  }
  /** 用 Key 换取平台身份，并拉取远程配置（采样率、脱敏规则、Prompt 开关） */
  async refreshConfig() {
    this.lastCfg = Date.now();
    try {
      const c = await this.request('GET', '/api/public/lnv/config');
      this.config = { ...DEFAULT_CFG, ...c }; this.publicKey = c.public_key;
      this.identity = { agentId: c.agent_id, agentName: c.agent_name, owner: c.owner, org: c.org };
      return true;
    } catch (e) { log.warn(e.status === 401 ? `AGENT_KEY 鉴权失败（401），请检查 Key 与 host=${this.host}` : `平台不可达（${e.message}），使用保守默认配置，事件将缓冲后补传`); return false; }
  }
  enqueue(type, body) {
    if (!this.enabled) return;
    const b = {}; for (const k in body) if (body[k] !== undefined && body[k] !== null) b[k] = body[k];
    if (this.buf.length >= this.maxBuffer) { this.buf.shift(); this.stats.dropped++; }
    this.buf.push({ id: uid(), type, timestamp: iso(), body: b });
    if (this.buf.length >= this.batchSize) this.flush().catch(() => { });
  }
  async send(batch) {
    try {
      const r = await this.request('POST', '/api/public/ingestion', { batch, metadata: { sdk_name: 'lnv-token-sdk-js', sdk_version: VERSION, public_key: this.publicKey } });
      const errs = r.errors || []; if (errs.length) log.warn(`${errs.length} 个事件被拒绝`, errs.slice(0, 3));
      this.stats.sent += batch.length - errs.length; return true;
    } catch (e) {
      if ([400, 401, 403, 413].includes(e.status)) { log.warn(`上报被拒绝 ${e.message}，丢弃 ${batch.length} 个事件`); this.stats.dropped += batch.length; return true; }
      log.warn(`上报失败（${e.message}），事件保留在本地缓冲，稍后重试`); this.stats.failedAttempts++; return false;
    }
  }
  /** 发送缓冲区中的全部事件，返回是否全部成功 */
  flush() {
    if (this.flushing) return this.flushing.then(() => this.buf.length ? this.flush() : true);
    this.flushing = (async () => {
      while (this.buf.length) {
        const batch = this.buf.splice(0, this.batchSize);
        if (!(await this.send(batch))) { this.buf.unshift(...batch); return false; }
      }
      return true;
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }
  async tick() {
    if (Date.now() - this.lastCfg > (this.config.refresh_interval_s || 60) * 1000) this.refreshConfig();
    if (this.backoff > 0) { this.backoff -= this.flushInterval; return; }
    const ok = await this.flush();
    this.backoff = ok ? 0 : Math.min(60000, Math.max(1000, this.backoff * 2 || 1000));
  }
  loadSpool() {
    try {
      if (!existsSync(this.spoolFile)) return;
      const evs = readFileSync(this.spoolFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      unlinkSync(this.spoolFile); this.buf.unshift(...evs);
      if (evs.length) log.warn(`从本地缓冲恢复 ${evs.length} 个事件待补传`);
    } catch (e) { log.warn('读取本地缓冲失败', e.message); }
  }
  spill() {
    if (!this.buf.length) return;
    try { mkdirSync(join(this.spoolFile, '..'), { recursive: true }); appendFileSync(this.spoolFile, this.buf.map(e => JSON.stringify(e)).join('\n') + '\n'); log.warn(`平台不可达，${this.buf.length} 个事件已落盘 ${this.spoolFile}，下次启动补传`); this.buf = []; }
    catch (e) { log.warn('落盘失败', e.message); }
  }
  async shutdown() {
    if (this.closed) return; this.closed = true;
    clearInterval(this.timer); process.removeListener('beforeExit', this.onExit);
    if (!(await this.flush())) this.spill();
  }
}

/* ---------------- 上下文与开发者 API ---------------- */
let client = null;
const als = new AsyncLocalStorage(); // { trace, obsId, parent }
const ctx = () => als.getStore() || {};
const cfg = () => client ? client.config : { prompt_capture: false };
const content = (traceId, v) => v == null ? undefined : policy(cfg(), traceId) === 'keep' ? redact(jsonable(v), cfg().redact) : undefined;

/** 初始化：agentKey 默认读 AGENT_KEY，host 默认读 LNV_TOKEN_HOST / LANGFUSE_HOST / LANGFUSE_BASE_URL */
export function init(opts = {}) {
  const agentKey = opts.agentKey || process.env.AGENT_KEY || process.env.LANGFUSE_SECRET_KEY;
  const host = opts.host || process.env.LNV_TOKEN_HOST || process.env.LANGFUSE_HOST || process.env.LANGFUSE_BASE_URL || 'http://localhost:8080';
  if (client) client.shutdown();
  client = new Client({ ...opts, agentKey, host });
  return client;
}
export const getClient = () => client;

export class Trace {
  constructor({ name, scenario, userId, sessionId, metadata, tags, input, id } = {}) {
    Object.assign(this, { id: id || uid(), name, scenario, userId, sessionId, metadata: { ...(metadata || {}) }, tags: [...(tags || [])], input, output: undefined, start: new Date() });
    const p = ctx().parent; if (p) { this.metadata.parent_trace_id ??= p.traceId; this.metadata.parent_agent_id ??= p.agentId; }
  }
  body(final = false) {
    const metadata = { ...this.metadata }; if (this.scenario) metadata.scenario = this.scenario;
    const tags = [...this.tags]; if (this.scenario && !tags.includes('scenario:' + this.scenario)) tags.push('scenario:' + this.scenario);
    return { id: this.id, name: this.name, timestamp: iso(this.start), userId: this.userId, sessionId: this.sessionId, metadata: Object.keys(metadata).length ? metadata : undefined,
      tags: tags.length ? tags : undefined, input: content(this.id, this.input), output: final ? content(this.id, this.output) : undefined, endTime: final ? iso() : undefined,
      release: client?.release, environment: client?.environment };
  }
  update({ name, scenario, userId, sessionId, metadata, tags, input, output } = {}) {
    if (name != null) this.name = name; if (scenario != null) this.scenario = scenario;
    if (userId != null) this.userId = String(userId); if (sessionId != null) this.sessionId = String(sessionId);
    if (metadata) Object.assign(this.metadata, metadata); if (tags) for (const t of tags) if (!this.tags.includes(t)) this.tags.push(t);
    if (input !== undefined) this.input = input; if (output !== undefined) this.output = output;
    client?.enqueue('trace-create', this.body()); return this;
  }
  _begin() { client?.enqueue('trace-create', this.body()); }
  _end(err) {
    client?.enqueue('trace-create', this.body(true));
    if (err) client?.enqueue('event-create', { id: uid(), traceId: this.id, name: 'exception', startTime: iso(), level: 'ERROR', statusMessage: String(err && err.message || err).slice(0, 500), metadata: { kind: 'tool' } });
  }
}

export class Observation {
  constructor(type, { name, kind, input, metadata, model, modelParameters } = {}) {
    Object.assign(this, { type, id: uid(), name: name || type, kind, input, output: undefined, metadata: { ...(metadata || {}) }, model, modelParameters, usage: undefined, level: undefined, statusMessage: undefined, completionStart: undefined });
  }
  update({ output, input, usage, model, metadata, level, statusMessage, completionStartTime } = {}) {
    if (output !== undefined) this.output = output; if (input !== undefined) this.input = input;
    if (usage) this.usage = normUsage(usage); if (model) this.model = model; if (metadata) Object.assign(this.metadata, metadata);
    if (level) this.level = level; if (statusMessage) this.statusMessage = statusMessage; if (completionStartTime) this.completionStart = new Date(completionStartTime);
    return this;
  }
  /** 流式输出收到首个 token 时调用（计算 TTFT） */
  firstToken() { this.completionStart ??= new Date(); }
  _end(err) {
    if (this.ended) return; this.ended = true;
    if (err) { this.level = 'ERROR'; this.statusMessage = String(err && err.message || err).slice(0, 500); }
    const metadata = { ...this.metadata }; if (this.kind) metadata.kind = this.kind;
    const body = { id: this.id, traceId: this.traceId, parentObservationId: this.parentId, name: this.name, startTime: iso(this.start), endTime: iso(),
      metadata: Object.keys(metadata).length ? metadata : undefined, input: content(this.traceId, this.input), output: content(this.traceId, this.output), level: this.level, statusMessage: this.statusMessage };
    if (this.type === 'generation') Object.assign(body, { model: this.model, modelParameters: this.modelParameters, usageDetails: this.usage, completionStartTime: this.completionStart && iso(this.completionStart) });
    client?.enqueue(`${this.type}-create`, body);
  }
}
function normUsage(u) {
  const inp = u.input ?? u.prompt_tokens ?? u.input_tokens ?? u.promptTokens ?? u.inputTokens;
  const out = u.output ?? u.completion_tokens ?? u.output_tokens ?? u.completionTokens ?? u.outputTokens;
  const r = {}; if (inp != null) r.input = Number(inp); if (out != null) r.output = Number(out);
  return Object.keys(r).length ? r : undefined;
}

/** 在一个新 Trace 中运行 fn（显式创建 Trace） */
export async function trace(opts, fn) {
  const t = new Trace(typeof opts === 'string' ? { name: opts } : opts);
  t._begin();
  return als.run({ ...ctx(), trace: t, obsId: undefined }, async () => {
    try { const r = await fn(t); if (t.output === undefined) t.output = r; t._end(); return r; } catch (e) { t._end(e); throw e; }
  });
}

async function runObservation(type, opts, fn) {
  const o = new Observation(type, opts);
  const c = ctx();
  if (!c.trace) return trace({ name: o.name, scenario: opts.scenario }, () => runObservation(type, opts, fn));
  Object.assign(o, { traceId: c.trace.id, parentId: c.obsId, start: new Date() });
  return als.run({ ...c, obsId: o.id }, async () => {
    try { const r = await fn(o); if (o.output === undefined && type !== 'generation') o.output = r; o._end(); return r; } catch (e) { o._end(e); throw e; }
  });
}
/** 工具 / MCP / 检索等步骤：kind ∈ task | tool | mcp | retriever | agent */
export const span = (opts, fn) => runObservation('span', { kind: 'tool', ...(typeof opts === 'string' ? { name: opts } : opts) }, fn);
/** LLM 调用（手动上报）：await generation({ name, model }, async g => { g.update({ usage: { input, output } }) }) */
export const generation = (opts, fn) => runObservation('generation', typeof opts === 'string' ? { name: opts } : opts, fn);

/** 为当前 Trace 补充用户、会话、场景、自定义标签 */
export function tag({ userId, sessionId, scenario, tags, ...metadata } = {}) {
  const t = ctx().trace; if (!t) { log.warn('tag() 需要在 observe() / trace() 内调用'); return; }
  t.update({ userId, sessionId, scenario, tags, metadata: Object.keys(metadata).length ? metadata : undefined });
}

/** 包装函数：最外层调用创建 Trace，嵌套调用创建 Span */
export function observe(opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {}; }
  const { scenario, kind = 'task', captureInput = true, captureOutput = true } = opts || {};
  const name = (opts && opts.name) || fn.name || scenario || 'anonymous';
  return async function observed(...args) {
    const input = captureInput && args.length ? { args } : undefined;
    const c = ctx();
    if (!c.trace) return trace({ name, scenario, input }, async t => { const r = await fn.apply(this, args); if (captureOutput) t.output = r; return r; });
    if (scenario) c.trace.update({ scenario });
    return runObservation('span', { name, kind, input }, async o => { const r = await fn.apply(this, args); if (captureOutput) o.output = r; return r; });
  };
}

export const currentTraceId = () => ctx().trace?.id;
/** 调用下游 Agent 时注入 traceparent 与平台扩展头 */
export function injectHeaders(headers = {}) {
  const c = ctx(); if (!c.trace) return { ...headers };
  return { ...headers, traceparent: `00-${c.trace.id.slice(0, 32).padEnd(32, '0')}-${(c.obsId || uid()).slice(0, 16)}-01`, 'x-lnv-parent-trace': c.trace.id, ...(client?.identity.agentId ? { 'x-lnv-parent-agent': client.identity.agentId } : {}) };
}
/** 下游 Agent：在 fn 内新建的 Trace 会记录 parent_trace_id */
export function continueTrace(headers, fn) {
  const get = k => typeof headers?.get === 'function' ? headers.get(k) : headers?.[k];
  let traceId = get('x-lnv-parent-trace'); const tp = get('traceparent');
  if (!traceId && tp) traceId = tp.split('-')[1];
  return als.run({ ...ctx(), parent: traceId ? { traceId, agentId: get('x-lnv-parent-agent') } : undefined, trace: undefined, obsId: undefined }, fn);
}

export const flush = () => client ? client.flush() : Promise.resolve(true);
export const shutdown = () => client ? client.shutdown() : Promise.resolve();

/* ---------------- 自动埋点：OpenAI（含兼容协议的 vLLM / SGLang / DeepSeek / Qwen） ---------------- */
export function wrapOpenAI(openai, { name = 'openai.chat' } = {}) {
  const comp = openai.chat.completions; const orig = comp.create.bind(comp);
  comp.create = (body, ...rest) => {
    const params = {}; for (const k of ['temperature', 'top_p', 'max_tokens', 'stream']) if (body?.[k] !== undefined) params[k] = body[k];
    return generation({ name, model: body?.model, input: body?.messages, modelParameters: params, metadata: { provider: 'openai' } }, async g => {
      const resp = await orig(body, ...rest);
      if (body?.stream) return wrapStream(resp, g);
      g.update({ model: resp.model, output: resp.choices?.[0]?.message?.content, usage: resp.usage || {} });
      return resp;
    });
  };
  return openai;
}
function wrapStream(stream, g) {
  // 注意：流式场景 generation 在流结束后才结束，因此这里返回一个新的 async iterable
  const parts = []; let usage;
  const it = (async function* () {
    for await (const ch of stream) { g.firstToken(); const d = ch.choices?.[0]?.delta?.content; if (d) parts.push(d); if (ch.usage) usage = ch.usage; if (ch.model) g.model = ch.model; yield ch; }
    g.update({ output: parts.join(''), usage: usage || {} }); g.ended = false; g._end();
  })();
  g.ended = true; // 阻止 runObservation 提前结束，由流结束时上报
  return Object.assign(it, { controller: stream.controller });
}
/* ---------------- 自动埋点：Anthropic ---------------- */
export function wrapAnthropic(anthropic, { name = 'anthropic.messages' } = {}) {
  const m = anthropic.messages; const orig = m.create.bind(m);
  m.create = (body, ...rest) => generation({ name, model: body?.model, input: body?.messages, metadata: { provider: 'anthropic' } }, async g => {
    const resp = await orig(body, ...rest);
    g.update({ model: resp.model, output: (resp.content || []).map(b => b.text || '').join(''), usage: resp.usage || {} });
    return resp;
  });
  return anthropic;
}
