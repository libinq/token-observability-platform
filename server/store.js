// 存储层：Postgres（线上 Neon / 本地 PGlite），全部异步
'use strict';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS agents(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, org TEXT, owner TEXT, mode TEXT DEFAULT 'A',
    avg_in INTEGER DEFAULT 2600, avg_out INTEGER DEFAULT 800,
    mix TEXT DEFAULT '{}', scen TEXT DEFAULT '{}', callers TEXT DEFAULT '{}',
    public_key TEXT UNIQUE NOT NULL, secret_key TEXT UNIQUE NOT NULL,
    created_at BIGINT NOT NULL, seeded INTEGER DEFAULT 0)`,
  // 门户使用的 Trace 视图（含完整 span 树 JSON）
  `CREATE TABLE IF NOT EXISTS traces(
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, ts BIGINT NOT NULL, session TEXT,
    data TEXT NOT NULL, contrib TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0, seeded INTEGER DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS ix_traces_agent_ts ON traces(agent_id, ts DESC)',
  'CREATE INDEX IF NOT EXISTS ix_traces_ts ON traces(ts DESC)',
  'CREATE INDEX IF NOT EXISTS ix_traces_session ON traces(session)',
  'CREATE INDEX IF NOT EXISTS ix_traces_updated ON traces(updated_at)',
  // Langfuse 原始事件（合并后的 trace / observation body）
  'CREATE TABLE IF NOT EXISTS lf_traces(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, body TEXT NOT NULL, sdk TEXT, updated_at BIGINT)',
  'CREATE TABLE IF NOT EXISTS lf_obs(id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, agent_id TEXT NOT NULL, type TEXT, body TEXT NOT NULL, updated_at BIGINT)',
  'CREATE INDEX IF NOT EXISTS ix_lf_obs_trace ON lf_obs(trace_id)',
  'CREATE TABLE IF NOT EXISTS lf_scores(id TEXT PRIMARY KEY, trace_id TEXT, agent_id TEXT, body TEXT, created_at BIGINT)',
  // 日汇总（聚合层）：kind = all / model / scen / caller
  `CREATE TABLE IF NOT EXISTS daily(
    agent_id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
    tok BIGINT DEFAULT 0, inp BIGINT DEFAULT 0, outp BIGINT DEFAULT 0, calls BIGINT DEFAULT 0,
    PRIMARY KEY(agent_id, day, kind, key))`,
  // 上报日志（接入健康度）
  `CREATE TABLE IF NOT EXISTS ingest_log(
    id BIGSERIAL PRIMARY KEY, agent_id TEXT, ts BIGINT, protocol TEXT, sdk TEXT, events INTEGER, errors INTEGER)`,
  'CREATE INDEX IF NOT EXISTS ix_ingest_agent ON ingest_log(agent_id, ts DESC)',
  'CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)',
  // 门户账号
  `CREATE TABLE IF NOT EXISTS users(
    username TEXT PRIMARY KEY, display_name TEXT, role TEXT NOT NULL, pw_hash TEXT NOT NULL,
    token_ver INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, last_login BIGINT)`,
  'CREATE INDEX IF NOT EXISTS ix_agents_owner ON agents(owner)',
];

async function migrate(db) {
  // 多个 Serverless 实例同时冷启动时，用 advisory lock 串行化建表
  await db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(724001)');
    for (const s of SCHEMA) await c.query(s);
  });
}

/** 批量插入（按 chunk 拼多行 VALUES） */
async function insertMany(ex, table, cols, rows, suffix = '', chunk = 400) {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk); const params = []; let n = 0;
    const values = part.map(r => '(' + r.map(v => { params.push(v); return '$' + (++n); }).join(',') + ')').join(',');
    await ex.query(`INSERT INTO ${table}(${cols.join(',')}) VALUES ${values} ${suffix}`, params);
  }
}

const DAILY_UPSERT = `INSERT INTO daily(agent_id,day,kind,key,tok,inp,outp,calls) VALUES(?,?,?,?,?,?,?,?)
  ON CONFLICT(agent_id,day,kind,key) DO UPDATE SET tok=daily.tok+excluded.tok, inp=daily.inp+excluded.inp, outp=daily.outp+excluded.outp, calls=daily.calls+excluded.calls`;

function createStore(db) {
  const store = {
    db,
    tx: fn => db.tx(fn),
    /** 每个方法都接受可选的执行器 ex（事务内传入事务客户端） */
    async addDaily(agent, day, kind, key, tok, inp, out, calls, ex = db) {
      await ex.query(DAILY_UPSERT, [agent, day, kind, String(key), Math.round(tok), Math.round(inp), Math.round(out), Math.round(calls)]);
    },
    async putTrace(t, { seeded = false, contrib = null } = {}, ex = db) {
      const now = Date.now();
      await ex.query(`INSERT INTO traces(id,agent_id,ts,session,data,contrib,created_at,updated_at,seeded) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET agent_id=excluded.agent_id, ts=excluded.ts, session=excluded.session, data=excluded.data, contrib=excluded.contrib, updated_at=excluded.updated_at`,
      [t.id, t.agent, Date.parse(t.ts), t.session || null, JSON.stringify(t), contrib ? JSON.stringify(contrib) : null, now, seeded ? 0 : now, seeded ? 1 : 0]);
    },
    getTraceRow: (id, ex = db) => ex.one('SELECT * FROM traces WHERE id=?', [id]),
    async getKV(k, def = null, ex = db) { const r = await ex.one('SELECT v FROM kv WHERE k=?', [k]); return r ? JSON.parse(r.v) : def; },
    async setKV(k, v, ex = db) { await ex.query('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, JSON.stringify(v)]); },
    agentByPublicKey: (pk, ex = db) => ex.one('SELECT * FROM agents WHERE public_key=?', [pk]),
    agentBySecretKey: (sk, ex = db) => ex.one('SELECT * FROM agents WHERE secret_key=?', [sk]),
    agent: (id, ex = db) => ex.one('SELECT * FROM agents WHERE id=?', [id]),
    agents: (ex = db) => ex.query('SELECT * FROM agents ORDER BY seeded DESC, created_at ASC'),
    insertMany: (table, cols, rows, suffix, ex = db) => insertMany(ex, table, cols, rows, suffix),
  };
  return store;
}

module.exports = { migrate, createStore, insertMany };
