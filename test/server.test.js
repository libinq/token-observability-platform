'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/index.js');

let server, B, creds;
const C = {};
const H = role => ({ cookie: C[role] });
const USERS = [
  { username: 'sys', name: '系统管理员', role: 'sysadmin', password: 'sys-pass-1' },
  { username: 'plat', name: '平台', role: 'admin', password: 'plat-pass-1' },
  { username: 'own1', name: '张三', role: 'owner', password: 'own1-pass-1' },
];
async function login(u, pw) {
  const r = await fetch(B + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: pw }) });
  return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
}

before(async () => {
  server = createApp({ pgliteDir: ':memory:', databaseUrl: '', users: USERS, demoOwner: 'plat' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  B = `http://127.0.0.1:${server.address().port}`;
  C.sysadmin = (await login('sys', 'sys-pass-1')).cookie;
  C.admin = (await login('plat', 'plat-pass-1')).cookie;
  C.owner = (await login('own1', 'own1-pass-1')).cookie;
  creds = await (await fetch(B + '/api/agents/codereview/credentials', { headers: H('admin') })).json();
});
after(() => new Promise(r => server.close(r)));

const basic = c => 'Basic ' + Buffer.from(`${c.publicKey}:${c.secretKey}`).toString('base64');
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
async function ingest(batch, auth = basic(creds)) {
  const r = await fetch(B + '/api/public/ingestion', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ batch }) });
  return { status: r.status, body: await r.json() };
}
const getTrace = async (id, role = 'admin') => (await fetch(B + '/api/traces/' + id, { headers: H(role) })).json();

test('health & seed', async () => {
  assert.equal((await (await fetch(B + '/api/public/health')).json()).status, 'OK');
  const d = await (await fetch(B + '/api/bootstrap', { headers: { ...H('admin') } })).json();
  assert.equal(d.agents.length, 6);
  assert.equal(d.dates.length, 30);
  assert.ok(d.traces.length > 100);
});

test('auth: rejects bad keys, accepts Basic and Bearer', async () => {
  assert.equal((await ingest([], 'Bearer nope')).status, 401);
  assert.equal((await ingest([], basic({ publicKey: creds.publicKey, secretKey: 'wrong' }))).status, 401);
  assert.equal((await ingest([], 'Bearer ' + creds.secretKey)).status, 207);
});

test('langfuse ingestion: create + update merge, tokens, tree, rollup', async () => {
  const before = await (await fetch(B + '/api/bootstrap', { headers: H('admin') })).json();
  const tokBefore = before.daily.codereview.at(-1).tok;
  let r = await ingest([
    { id: 'a', type: 'trace-create', timestamp: iso(), body: { id: 't1', name: 'review', userId: 'u1', sessionId: 's1', metadata: { scenario: 'code_review' } } },
    { id: 'b', type: 'span-create', timestamp: iso(), body: { id: 'o1', traceId: 't1', name: 'analyze', startTime: iso() } },
    { id: 'c', type: 'generation-create', timestamp: iso(5), body: { id: 'o2', traceId: 't1', parentObservationId: 'o1', name: 'chat', model: 'gpt-4o', startTime: iso(5), completionStartTime: iso(200) } },
  ]);
  assert.equal(r.status, 207); assert.equal(r.body.successes.length, 3); assert.equal(r.body.errors.length, 0);
  r = await ingest([{ id: 'd', type: 'generation-update', timestamp: iso(800), body: { id: 'o2', traceId: 't1', endTime: iso(800), usage: { input: 100, output: 40, total: 140, inputCost: 0.5 } } }]);
  // 再次更新同一条，不应重复计数
  r = await ingest([{ id: 'e', type: 'generation-update', timestamp: iso(800), body: { id: 'o2', traceId: 't1', usageDetails: { input: 120, output: 40 } } }]);
  const t = await getTrace('t1');
  assert.equal(t.inTok, 120); assert.equal(t.outTok, 40);
  assert.equal(t.scenario, 'code_review'); assert.equal(t.user, 'u1'); assert.equal(t.session, 's1'); assert.equal(t.model, 'gpt-4o');
  assert.deepEqual(t.spans.map(s => [s.kind, s.depth]), [['agent', 0], ['task', 1], ['llm', 2]]);
  const after = await (await fetch(B + '/api/bootstrap', { headers: H('admin') })).json();
  assert.equal(after.daily.codereview.at(-1).tok - tokBefore, 160);
});

test('privacy: prompt capture off drops content; on + 100% keeps redacted', async () => {
  await ingest([{ id: 'p1', type: 'trace-create', body: { id: 'tp1', input: '手机 13812345678 邮箱 a.b@example.com' } }]);
  assert.match((await getTrace('tp1')).prompt, /^\[(未采集|采样丢弃)\]/);
  await fetch(B + '/api/config', { method: 'PUT', headers: { ...H('admin'), 'Content-Type': 'application/json' }, body: JSON.stringify({ sampleRate: 100, promptOn: { codereview: true } }) });
  await ingest([{ id: 'p2', type: 'trace-create', body: { id: 'tp2', input: '手机 13812345678 邮箱 a.b@example.com key sk-lnv-abcdefabcdefabcdef' } }]);
  const p = (await getTrace('tp2')).prompt;
  assert.ok(p.includes('[手机号]') && p.includes('[邮箱]') && p.includes('[API Key]'), p);
  assert.ok(!p.includes('13812345678'));
});

test('config endpoint requires admin; remote config reflects it', async () => {
  const r = await fetch(B + '/api/config', { method: 'PUT', headers: { ...H('owner') }, body: '{}' });
  assert.equal(r.status, 403);
  const c = await (await fetch(B + '/api/public/lnv/config', { headers: { Authorization: 'Bearer ' + creds.secretKey } })).json();
  assert.equal(c.agent_id, 'codereview'); assert.equal(c.prompt_capture, true); assert.equal(c.prompt_sample_rate, 100);
});

test('ownership: agent cannot write into another agent trace; owner scoping', async () => {
  const other = await (await fetch(B + '/api/agents/cs/credentials', { headers: H('admin') })).json();
  const r = await ingest([{ id: 'x', type: 'span-create', body: { id: 'ox', traceId: 't1', name: 'evil' } }], basic(other));
  assert.equal(r.body.errors.length, 1);
  // 演示 Agent 全部归属 plat；Owner own1 只能看到自己注册的 Agent
  const plat = await (await fetch(B + '/api/bootstrap', { headers: H('admin') })).json();
  assert.ok(plat.agents.filter(a => a.ownerId === 'plat').length === 6);
  const reg = await (await fetch(B + '/api/agents', { method: 'POST', headers: { ...H('owner'), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Own Agent' }) })).json();
  assert.equal(reg.agent.ownerId, 'own1'); assert.equal(reg.agent.owner, '张三');
  const own = await (await fetch(B + '/api/bootstrap', { headers: H('owner') })).json();
  assert.deepEqual(Object.keys(own.daily), [reg.agent.id]);
  assert.ok(own.traces.every(t => t.agent === reg.agent.id));
  assert.equal(own.me.username, 'own1'); assert.equal(own.me.platform, false);
  assert.equal((await fetch(B + '/api/agents/cs/credentials', { headers: H('owner') })).status, 403);
});

/* ---- OTLP ---- */
function pb() {
  const parts = [];
  const varint = n => { n = BigInt(n); const out = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
  const api = {
    str(f, s) { const b = Buffer.from(s); parts.push(varint((f << 3) | 2), varint(b.length), b); return api; },
    bytes(f, b) { parts.push(varint((f << 3) | 2), varint(b.length), b); return api; },
    msg(f, m) { return api.bytes(f, m.buf()); },
    fixed64(f, n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(varint((f << 3) | 1), b); return api; },
    int(f, n) { parts.push(varint((f << 3) | 0), varint(n)); return api; },
    buf: () => Buffer.concat(parts),
  };
  return api;
}
const kv = (k, v) => pb().str(1, k).msg(2, typeof v === 'number' ? pb().int(3, v) : pb().str(1, v));

test('OTLP protobuf (Langfuse v3+ SDK wire format)', async () => {
  const tid = Buffer.from('0af7651916cd43dd8448eb211c80319c', 'hex');
  const root = Buffer.from('b7ad6b7169203331', 'hex'), child = Buffer.from('00f067aa0ba902b7', 'hex');
  const ns = BigInt(Date.now()) * 1000000n;
  const span1 = pb().bytes(1, tid).bytes(2, root).str(5, 'agent-run').fixed64(7, ns).fixed64(8, ns + 900000000n)
    .msg(9, kv('langfuse.trace.name', 'agent-run')).msg(9, kv('user.id', 'u-otel')).msg(9, kv('session.id', 's-otel')).msg(9, kv('langfuse.trace.metadata.scenario', '"otel_scen"'));
  const span2 = pb().bytes(1, tid).bytes(2, child).bytes(4, root).str(5, 'llm-call').fixed64(7, ns + 10000000n).fixed64(8, ns + 800000000n)
    .msg(9, kv('langfuse.observation.type', 'generation')).msg(9, kv('gen_ai.request.model', 'qwen-max'))
    .msg(9, kv('langfuse.observation.usage_details', '{"input":321,"output":54}'));
  const req = pb().msg(1, pb().msg(1, pb().msg(1, kv('service.name', 'svc'))).msg(2, pb().msg(1, pb().str(1, 'langfuse-sdk').str(2, '5.0.0')).msg(2, span1).msg(2, span2))).buf();
  const r = await fetch(B + '/api/public/otel/v1/traces', { method: 'POST', headers: { 'Content-Type': 'application/x-protobuf', Authorization: basic(creds) }, body: req });
  assert.equal(r.status, 200);
  const t = await getTrace('0af7651916cd43dd8448eb211c80319c');
  assert.equal(t.inTok, 321); assert.equal(t.outTok, 54); assert.equal(t.model, 'qwen-max');
  assert.equal(t.user, 'u-otel'); assert.equal(t.session, 's-otel'); assert.equal(t.scenario, 'otel_scen');
  assert.deepEqual(t.spans.map(s => s.kind), ['agent', 'llm']); // 根 observation 已合并
  assert.equal(t.sdk, 'langfuse-sdk/5.0.0');
});

test('OTLP JSON with GenAI semantic conventions', async () => {
  const now = BigInt(Date.now()) * 1000000n;
  const body = { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: 'my-otel' }, spans: [
    { traceId: '11111111111111111111111111111111', spanId: '2222222222222222', name: 'chat gpt-4o', startTimeUnixNano: String(now), endTimeUnixNano: String(now + 500000000n), status: { code: 2, message: 'boom' },
      attributes: [{ key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o' } }, { key: 'gen_ai.usage.input_tokens', value: { intValue: '10' } }, { key: 'gen_ai.usage.output_tokens', value: { intValue: '5' } }] },
  ] }] }] };
  const r = await fetch(B + '/api/public/otel/v1/traces', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: basic(creds) }, body: JSON.stringify(body) });
  assert.equal(r.status, 200);
  const t = await getTrace('11111111111111111111111111111111');
  assert.equal(t.inTok, 10); assert.equal(t.outTok, 5); assert.equal(t.status, 'error');
});

test('register agent then demo run goes through the pipeline', async () => {
  const reg = await (await fetch(B + '/api/agents', { method: 'POST', headers: { ...H('owner'), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'T Agent', scenario: 'meeting_summary', model: 'gpt-4o' }) })).json();
  assert.match(reg.agentKey, /^sk-lnv-/); assert.match(reg.publicKey, /^pk-lnv-/);
  const demo = await (await fetch(B + '/api/demo/run', { method: 'POST', headers: { ...H('owner'), 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: reg.agent.id }) })).json();
  assert.equal(demo.result.errors.length, 0);
  assert.equal(demo.trace.agent, reg.agent.id);
  assert.ok(demo.trace.inTok > 0);
});

test('accounts: login required, bad password rejected, X-Role ignored', async () => {
  assert.equal((await fetch(B + '/api/bootstrap')).status, 401);
  assert.equal((await fetch(B + '/api/bootstrap', { headers: { 'X-Role': 'admin' } })).status, 401);
  assert.equal((await login('plat', 'wrong-pass')).status, 401);
  assert.equal((await login('nobody', 'whatever1')).status, 401);
  const s = await (await fetch(B + '/api/session', { headers: H('admin') })).json();
  assert.equal(s.user.username, 'plat'); assert.equal(s.user.role, 'admin');
  assert.equal((await fetch(B + '/api/bootstrap', { headers: { cookie: C.admin.slice(0, -3) + 'xyz' } })).status, 401);
  // SDK 上报只认 Agent Key
  assert.equal((await fetch(B + '/api/public/ingestion', { method: 'POST', headers: H('admin'), body: '{"batch":[]}' })).status, 401);
});

test('accounts: only sysadmin manages users; password change invalidates old sessions', async () => {
  const J = { 'Content-Type': 'application/json' };
  assert.equal((await fetch(B + '/api/users', { headers: H('admin') })).status, 403);
  const list = await (await fetch(B + '/api/users', { headers: H('sysadmin') })).json();
  assert.deepEqual(list.map(u => u.username).sort(), ['own1', 'plat', 'sys']);
  assert.equal(list.find(u => u.username === 'plat').agents, 6);
  let r = await fetch(B + '/api/users', { method: 'POST', headers: { ...H('sysadmin'), ...J }, body: JSON.stringify({ username: 'newbie', name: '新人', role: 'owner', password: 'abc' }) });
  assert.equal(r.status, 400); // 密码太短
  r = await fetch(B + '/api/users', { method: 'POST', headers: { ...H('sysadmin'), ...J }, body: JSON.stringify({ username: 'Newbie', name: '新人', role: 'owner', password: 'newbie-1' }) });
  assert.equal(r.status, 201);
  const nb = await login('newbie', 'newbie-1'); assert.equal(nb.status, 200);
  // 停用后旧会话失效、无法登录
  await fetch(B + '/api/users/newbie', { method: 'PATCH', headers: { ...H('sysadmin'), ...J }, body: JSON.stringify({ disabled: true }) });
  assert.equal((await fetch(B + '/api/bootstrap', { headers: { cookie: nb.cookie } })).status, 401);
  assert.equal((await login('newbie', 'newbie-1')).status, 401);
  // 不能删除自己 / 不能删除最后一个系统管理员 / 名下有 Agent 不能删
  assert.equal((await fetch(B + '/api/users/sys', { method: 'DELETE', headers: H('sysadmin') })).status, 400);
  assert.equal((await fetch(B + '/api/users/plat', { method: 'DELETE', headers: H('sysadmin') })).status, 409);
  assert.equal((await fetch(B + '/api/users/newbie', { method: 'DELETE', headers: H('sysadmin') })).status, 200);
  // 本人改密：旧密码错误被拒；成功后旧 Cookie 失效、新 Cookie 有效
  const o = await login('own1', 'own1-pass-1');
  assert.equal((await fetch(B + '/api/me/password', { method: 'POST', headers: { cookie: o.cookie, ...J }, body: JSON.stringify({ oldPassword: 'x', newPassword: 'own1-pass-2' }) })).status, 400);
  r = await fetch(B + '/api/me/password', { method: 'POST', headers: { cookie: o.cookie, ...J }, body: JSON.stringify({ oldPassword: 'own1-pass-1', newPassword: 'own1-pass-2' }) });
  assert.equal(r.status, 200);
  assert.equal((await fetch(B + '/api/bootstrap', { headers: { cookie: o.cookie } })).status, 401);
  assert.equal((await fetch(B + '/api/bootstrap', { headers: { cookie: r.headers.get('set-cookie').split(';')[0] } })).status, 200);
  C.owner = (await login('own1', 'own1-pass-2')).cookie;
});

test('changes endpoint returns traces updated after a timestamp', async () => {
  const since = Date.now() - 1;
  await ingest([{ id: 'ch1', type: 'trace-create', body: { id: 'tchg', name: 'x' } }]);
  const r = await (await fetch(B + '/api/changes?since=' + since, { headers: H('admin') })).json();
  assert.ok(r.items.some(x => x.id === 'tchg'));
  const own = await (await fetch(B + '/api/changes?since=' + since, { headers: H('owner') })).json();
  assert.ok(!own.items.some(x => x.id === 'tchg')); // Owner 看不到别人名下 Agent 的 Trace
});
