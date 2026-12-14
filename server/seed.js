// 演示数据生成器：首次启动时写入数据库（从原纯前端版本的模拟数据层移植而来）
'use strict';
const crypto = require('node:crypto');

function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const pickW = (r, obj) => { const ks = Object.keys(obj); let x = r(), acc = 0; for (const k of ks) { acc += obj[k]; if (x <= acc) return k; } return ks[ks.length - 1]; };
const hex = (r, n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(r() * 16)]; return s; };

const ME = { owner: '陈思远', admin: '周敏' };

const SEED_AGENTS = [
  { id: 'vetra', name: 'Vetra 智能助手', org: '数字化平台部', owner: '陈思远', mode: 'A', base: 3.1e8, avgIn: 4200, avgOut: 900,
    mix: { 'gpt-4o': .42, 'claude-sonnet': .33, 'qwen-max': .25 }, scen: { '对话问答': .5, '文档总结': .3, '代码生成': .2 }, callers: { 'Web 端': .55, 'Teams 插件': .3, '移动端': .15 }, spike: { day: 17, x: 1.9 } },
  { id: 'codereview', name: '代码评审 Agent', org: '研发效能部', owner: '陈思远', mode: 'A', base: 6.2e7, avgIn: 9000, avgOut: 1400,
    mix: { 'claude-sonnet': .68, 'deepseek-v3': .32 }, scen: { 'code_review': .78, '单测生成': .22 }, callers: { 'GitLab MR Hook': .7, 'IDE 插件': .3 } },
  { id: 'procure', name: '采购助手', org: '供应链中心', owner: '刘佳', mode: 'A', base: 3.8e7, avgIn: 3000, avgOut: 700,
    mix: { 'qwen-max': .6, 'glm-4': .4 }, scen: { '询价比价': .55, '供应商分析': .45 }, callers: { 'SRM 系统': .8, 'Teams 插件': .2 } },
  { id: 'marketing', name: '营销文案 Agent', org: '市场部', owner: '王蕾', mode: 'B', base: 4.6e7, avgIn: 2200, avgOut: 1600,
    mix: { 'gpt-4o': .5, 'lnv-qwen-72b': .5 }, scen: { '文案生成': .7, '多语种翻译': .3 }, callers: { 'CMS': .6, 'Web 端': .4 }, spike: { day: 24, x: 3.2 } },
  { id: 'contract', name: '合同审核 Agent', org: '法务部', owner: '赵磊', mode: 'A', base: 2.4e7, avgIn: 12000, avgOut: 1100,
    mix: { 'claude-sonnet': .55, 'qwen-max': .45 }, scen: { '条款审查': .75, '风险摘要': .25 }, callers: { '合同系统': 1 } },
  { id: 'cs', name: '客服问答', org: '客户服务部', owner: '孙涛', mode: 'A', base: 7.9e7, avgIn: 1800, avgOut: 400,
    mix: { 'deepseek-v3': .7, 'glm-4': .3 }, scen: { '售后咨询': .6, '产品问答': .4 }, callers: { '官网客服': .6, 'App 客服': .4 } },
];

const PROMPTS = {
  '对话问答': '帮我查一下客户 138 1234 5678 的报修进度，邮箱 li.wei@example.com',
  '文档总结': '请把这份 Q4 渠道复盘文档总结成 5 条要点',
  '代码生成': '用 Python 写一个读取 Kafka 并写入 ClickHouse 的消费者',
  'code_review': '请审查 MR !4821：修改了 OrderService 的重试逻辑…',
  '单测生成': '为 PaymentGateway.charge() 生成边界测试用例',
  '询价比价': '比较三家供应商的 SSD 报价，身份证 110101199003074512 的联系人…',
  '供应商分析': '分析供应商 A 近 12 个月的交付准时率',
  '文案生成': '为新款笔记本写 3 条小红书风格的种草文案',
  '多语种翻译': '把发布会稿件翻译成西班牙语和葡萄牙语',
  '条款审查': '审查附件采购合同第 7 条违约责任条款',
  '风险摘要': '列出这份 NDA 的主要法律风险',
  '售后咨询': '我的订单 SO20261208 还没发货，手机 137 0000 1234',
  '产品问答': '这款笔记本支持几个 4K 显示器外接？',
};
const USERS = ['u10231', 'u10877', 'u11402', 'u12018', 'u12550', 'u13096', 'u13377', 'u14210', 'u15002', 'u15581'];

const T = (n, s, o = {}) => ({ n, s, ...o }), L = (w, label) => ({ k: 'llm', w, label }), X = (k, label) => ({ k, label });
const TASKS = {
  vetra: [T('意图识别与规划', [L(.14, '任务规划')]), T('知识检索', [X('retriever', '向量检索 · Milvus'), X('tool', '重排序 · bge-reranker')]),
    T('工具调用', [X('mcp', 'MCP · 工单系统.query_ticket')], { sub: 'codereview', subP: .22 }), T('答案生成', [L(.66, '生成回答')]), T('结果校验', [L(.2, '安全与事实校验')], { opt: .55 })],
  codereview: [T('拉取 Diff', [X('tool', 'GitLab API · get_mr_diff')]), T('代码分析', [L(.45, '逐文件分析')]), T('规则检查', [X('mcp', 'MCP · SonarQube.scan'), L(.2, '规则解读')]), T('生成评审意见', [L(.35, '汇总评审意见')])],
  procure: [T('需求解析', [L(.2, '解析采购需求')]), T('查询报价', [X('mcp', 'MCP · SRM.query_quotes')]), T('比价分析', [L(.6, '多维比价')]), T('生成建议', [L(.2, '输出采购建议')])],
  cs: [T('意图识别', [L(.2, '意图分类')]), T('FAQ 检索', [X('retriever', 'FAQ 向量检索 · Milvus')]), T('订单查询', [X('mcp', 'MCP · OMS.query_order')], { opt: .5 }), T('生成答复', [L(.65, '生成客服答复')]), T('情绪识别', [L(.15, '情绪识别')], { opt: .4 })],
  marketing: [T('创意构思', [L(.25, '头脑风暴')]), T('文案生成', [L(.55, '生成文案')]), T('合规检查', [X('tool', '敏感词库 · check'), L(.2, '广告法审查')])],
  contract: [T('条款抽取', [L(.3, '结构化抽取')]), T('法规检索', [X('retriever', '法规库检索 · Elasticsearch')]), T('风险研判', [L(.5, '风险研判')]), T('生成摘要', [L(.2, '风险摘要')])],
  _default: [T('读取输入', [X('tool', '读取会议转写')]), T('内容生成', [L(.7, '生成纪要')]), T('待办提取', [L(.3, '提取待办事项')])],
};
const ENGINE = m => m === 'lnv-qwen-72b' ? 'vLLM（私有部署）' : m === 'deepseek-v3' || m === 'glm-4' ? 'SGLang（私有部署）' : '外部 API';

function dayKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

function runTasks(r, a, AG, parent, t, depth, model, budget, add, opts) {
  const tasks = (TASKS[a.id] || TASKS._default).filter(tk => !tk.opt || r() < tk.opt);
  const wsum = tasks.reduce((s, tk) => s + tk.s.filter(x => x.k === 'llm').reduce((q, x) => q + x.w, 0), 0) || 1;
  const inR = a.avgIn / (a.avgIn + a.avgOut);
  for (const tk of tasks) {
    const task = add({ name: tk.n, kind: 'task', agent: a.id, parent: parent.id, start: t, dur: 0, depth });
    let tt = t + 4;
    for (const st of tk.s) {
      if (st.k === 'llm') {
        const tok = budget * st.w / wsum;
        const inTok = Math.max(60, Math.round(tok * inR * (0.85 + r() * 0.3))), outTok = Math.max(20, Math.round(tok * (1 - inR) * (0.85 + r() * 0.3)));
        const ttft = Math.round(160 + r() * 620 + inTok / 40), tpot = Math.round(6 + r() * 9);
        const dur = ttft + outTok * tpot;
        const g = add({ name: 'llm · ' + st.label, label: st.label, kind: 'llm', agent: a.id, model, engine: ENGINE(model), parent: task.id, start: tt, dur, inTok, outTok, ttft, tpot, depth: depth + 1 });
        if (model === 'lnv-qwen-72b') {
          add({ name: 'vLLM · prefill', kind: 'engine', agent: a.id, parent: g.id, start: tt + 8, dur: ttft - 12, depth: depth + 2 });
          add({ name: 'vLLM · decode', kind: 'engine', agent: a.id, parent: g.id, start: tt + ttft, dur: dur - ttft - 4, depth: depth + 2 });
        }
        tt += dur + 6;
      } else {
        const dur = Math.round((st.k === 'mcp' ? 140 : st.k === 'retriever' ? 60 : 40) + r() * (st.k === 'mcp' ? 800 : 320));
        add({ name: st.label, kind: st.k, agent: a.id, parent: task.id, start: tt, dur, depth: depth + 1 }); tt += dur + 6;
      }
    }
    if (tk.sub && AG[tk.sub] && (opts.cross || r() < tk.subP)) {
      const sub = AG[tk.sub];
      const sa = add({ name: sub.name, kind: 'agent', agent: sub.id, parent: task.id, start: tt, dur: 0, depth: depth + 1, cross: true });
      tt = runTasks(r, sub, AG, sa, tt + 10, depth + 2, pickW(r, sub.mix), (sub.avgIn + sub.avgOut) * (0.5 + r() * 0.6), add, {});
      sa.dur = tt - sa.start + 6; tt += 10;
    }
    task.dur = tt - task.start + 4; t = task.start + task.dur + 6;
  }
  return t;
}

/** 计算父节点的累计 Token 等派生字段（与前端渲染约定一致） */
function finalizeSpans(spans) {
  spans.forEach(s => { s.selfIn = s.kind === 'llm' ? (s.inTok || 0) : 0; s.selfOut = s.kind === 'llm' ? (s.outTok || 0) : 0; s.totIn = s.selfIn; s.totOut = s.selfOut; s.llmN = s.kind === 'llm' ? 1 : 0; s.errIn = !!s.err; });
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]; if (s.parent === null || s.skipped) continue;
    const p = spans[s.parent]; p.totIn += s.totIn; p.totOut += s.totOut; p.llmN += s.llmN; p.errIn = p.errIn || s.errIn;
  }
}

function makeTrace(r, a, AG, ts, opts = {}) {
  const scenario = opts.scenario || pickW(r, a.scen), model = opts.model || pickW(r, a.mix);
  const spans = []; const add = o => { o.id = spans.length; spans.push(o); return o; };
  const budget = (a.avgIn + a.avgOut) * (0.6 + r() * 1.0);
  const caller = opts.caller || pickW(r, a.callers);
  const client = add({ name: caller + ' · 用户请求', kind: 'client', agent: a.id, parent: null, start: 0, dur: 0, depth: 0 });
  const gw = add({ name: 'API 网关 · POST /v1/agent/invoke', kind: 'gateway', agent: a.id, parent: client.id, start: 12, dur: 0, depth: 1 });
  const root = add({ name: a.name, kind: 'agent', agent: a.id, parent: gw.id, start: 24, dur: 0, depth: 2 });
  const end = runTasks(r, a, AG, root, 34, 3, model, budget, add, opts);
  root.dur = end - root.start + 8; gw.dur = root.start + root.dur - gw.start + 6; client.dur = gw.start + gw.dur + 14;
  const status = opts.status || (r() < 0.035 ? 'error' : 'ok');
  const gens = spans.filter(s => s.kind === 'llm');
  if (status === 'error' && gens.length) {
    const last = gens[gens.length - 1]; last.outTok = 0; last.err = r() < 0.5 ? '429 Too Many Requests' : '504 Upstream Timeout';
    last.dur = last.err.startsWith('504') ? 30000 : last.ttft; last.ttft = null;
    let p = last; while (p.parent !== null) { const par = spans[p.parent]; par.dur = Math.max(par.dur, p.start + p.dur - par.start + 4); p = par; }
    for (let i = spans.indexOf(last) + 1; i < spans.length; i++) { if (spans[i].parent !== last.id) spans[i].skipped = true; }
  }
  finalizeSpans(spans);
  const user = opts.user || USERS[Math.floor(r() * USERS.length)];
  const main = gens.filter(g => !g.skipped).sort((x, y) => y.outTok - x.outTok)[0] || gens[0];
  return {
    id: 'tr_' + hex(r, 12), ts: ts.toISOString(), agent: a.id, scenario, user, session: opts.session || 's_' + hex(r, 6), round: opts.round || 1, caller, model, status,
    inTok: client.totIn, outTok: client.totOut, latency: client.dur, spans, ttft: main ? main.ttft : null, tasks: spans.filter(s => s.kind === 'task' && !s.skipped).length,
    prompt: opts.prompt || PROMPTS[scenario] || '(自定义 Prompt)', sdk: a.mode === 'B' ? 'manual · lnv-token-sdk 1.0.3' : 'auto · lnv-token-sdk 1.0.3',
  };
}

function genKeys() {
  return { publicKey: 'pk-lnv-' + crypto.randomBytes(8).toString('hex'), secretKey: 'sk-lnv-' + crypto.randomBytes(20).toString('hex') };
}

/** 写入演示数据：6 个 Agent、30 天日汇总、近 48 小时约 260 条 Trace（在调用方事务内执行，ex 为事务客户端） */
async function seed(store, ex, now = new Date(), days = 30) {
  const AG = Object.fromEntries(SEED_AGENTS.map(a => [a.id, a]));
  await store.insertMany('agents', ['id', 'name', 'org', 'owner', 'mode', 'avg_in', 'avg_out', 'mix', 'scen', 'callers', 'public_key', 'secret_key', 'created_at', 'seeded'],
    SEED_AGENTS.map(a => { const k = genKeys(); return [a.id, a.name, a.org, a.owner, a.mode, a.avgIn, a.avgOut, JSON.stringify(a.mix), JSON.stringify(a.scen), JSON.stringify(a.callers), k.publicKey, k.secretKey, now.getTime() - 90 * 864e5, 1]; }),
    'ON CONFLICT DO NOTHING', ex);
  // 日汇总：先在内存累加，再批量写入
  const acc = new Map();
  const add = (agent, day, kind, key, tok, inp, out, calls) => {
    const k = [agent, day, kind, key].join('\u0001'); const r = acc.get(k) || [agent, day, kind, String(key), 0, 0, 0, 0];
    r[4] += Math.round(tok); r[5] += Math.round(inp); r[6] += Math.round(out); r[7] += Math.round(calls); acc.set(k, r);
  };
  const dates = [...Array(days)].map((_, i) => { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (days - 1 - i)); return d; });
  SEED_AGENTS.forEach((a, ai) => {
    const r = rng(ai * 97 + 13);
    dates.forEach((d, i) => {
      let f = (d.getDay() % 6 === 0 ? 0.52 : 1) * (1 + i * 0.006) * (0.88 + r() * 0.24);
      if (a.spike && a.spike.day === i) f *= a.spike.x;
      if (i === days - 1) f *= Math.min(1, (now.getHours() * 60 + now.getMinutes()) / 1440 + 0.05); // 今天只累计到当前时刻
      const tok = Math.round(a.base * f);
      const inR = a.avgIn / (a.avgIn + a.avgOut); const inp = Math.round(tok * inR);
      const calls = Math.round(tok / (a.avgIn + a.avgOut));
      const day = dayKey(d);
      add(a.id, day, 'all', '', tok, inp, tok - inp, calls);
      for (const [kind, mix] of [['model', a.mix], ['scen', a.scen], ['caller', a.callers]])
        for (const k in mix) add(a.id, day, kind, k, Math.round(tok * mix[k]), 0, 0, 0);
    });
  });
  await store.insertMany('daily', ['agent_id', 'day', 'kind', 'key', 'tok', 'inp', 'outp', 'calls'], [...acc.values()],
    'ON CONFLICT(agent_id,day,kind,key) DO UPDATE SET tok=daily.tok+excluded.tok, inp=daily.inp+excluded.inp, outp=daily.outp+excluded.outp, calls=daily.calls+excluded.calls', ex);
  // Trace 明细
  const R = rng(20261211);
  const w = {}; SEED_AGENTS.forEach(a => w[a.id] = a.base); const tot = Object.values(w).reduce((s, x) => s + x, 0); for (const k in w) w[k] /= tot;
  const traces = [];
  for (let i = 0; i < 130; i++) {
    const a = AG[pickW(R, w)]; const user = USERS[Math.floor(R() * USERS.length)]; const scenario = pickW(R, a.scen); const session = 's_' + hex(R, 8);
    const caller = pickW(R, a.callers);
    let ts = now.getTime() - Math.floor(R() * 47 * 3600e3); const rounds = 1 + Math.floor(R() * R() * 6);
    for (let k = 1; k <= rounds; k++) { traces.push(makeTrace(R, a, AG, new Date(ts), { user, scenario, session, round: k, caller })); ts += Math.floor(40e3 + R() * 240e3); }
  }
  const t0 = Date.now();
  await store.insertMany('traces', ['id', 'agent_id', 'ts', 'session', 'data', 'contrib', 'created_at', 'updated_at', 'seeded'],
    traces.filter(t => new Date(t.ts) <= now).map(t => [t.id, t.agent, Date.parse(t.ts), t.session, JSON.stringify(t), null, t0, 0, 1]), 'ON CONFLICT DO NOTHING', ex);
  // 默认配置
  await store.setKV('cfg', { sampleRate: 10, promptOn: { vetra: false, codereview: true, procure: false, marketing: false, contract: false, cs: false }, redact: { phone: true, email: true, idcard: true, apikey: true } }, ex);
  await store.setKV('alerts', { spike: true, single: true, p99: true, err: false }, ex);
}

module.exports = { seed, makeTrace, finalizeSpans, rng, hex, pickW, genKeys, dayKey, ENGINE, ME, PROMPTS, TASKS };
