// 存储层：Node.js 内置 SQLite（node:sqlite），零外部依赖
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, org TEXT, owner TEXT, mode TEXT DEFAULT 'A',
  avg_in INTEGER DEFAULT 2600, avg_out INTEGER DEFAULT 800,
  mix TEXT DEFAULT '{}', scen TEXT DEFAULT '{}', callers TEXT DEFAULT '{}',
  public_key TEXT UNIQUE NOT NULL, secret_key TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL, seeded INTEGER DEFAULT 0
);
-- 门户使用的 Trace 视图（含完整 span 树 JSON）
CREATE TABLE IF NOT EXISTS traces(
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, ts INTEGER NOT NULL, session TEXT,
  data TEXT NOT NULL, contrib TEXT, created_at INTEGER NOT NULL, seeded INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_traces_agent_ts ON traces(agent_id, ts DESC);
CREATE INDEX IF NOT EXISTS ix_traces_ts ON traces(ts DESC);
CREATE INDEX IF NOT EXISTS ix_traces_session ON traces(session);
-- Langfuse 原始事件（合并后的 trace / observation body）
CREATE TABLE IF NOT EXISTS lf_traces(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, body TEXT NOT NULL, sdk TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS lf_obs(id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, agent_id TEXT NOT NULL, type TEXT, body TEXT NOT NULL, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_lf_obs_trace ON lf_obs(trace_id);
CREATE TABLE IF NOT EXISTS lf_scores(id TEXT PRIMARY KEY, trace_id TEXT, agent_id TEXT, body TEXT, created_at INTEGER);
-- 日汇总（聚合层）：kind = all / model / scen / caller
CREATE TABLE IF NOT EXISTS daily(
  agent_id TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  tok INTEGER DEFAULT 0, inp INTEGER DEFAULT 0, out INTEGER DEFAULT 0, calls INTEGER DEFAULT 0,
  PRIMARY KEY(agent_id, day, kind, key)
);
-- 上报日志（接入健康度）
CREATE TABLE IF NOT EXISTS ingest_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, ts INTEGER, protocol TEXT, sdk TEXT, events INTEGER, errors INTEGER
);
CREATE INDEX IF NOT EXISTS ix_ingest_agent ON ingest_log(agent_id, ts DESC);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
`;

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  return db;
}

function createStore(db) {
  const q = {
    addDaily: db.prepare(`INSERT INTO daily(agent_id,day,kind,key,tok,inp,out,calls) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(agent_id,day,kind,key) DO UPDATE SET tok=tok+excluded.tok, inp=inp+excluded.inp, out=out+excluded.out, calls=calls+excluded.calls`),
    putTrace: db.prepare(`INSERT INTO traces(id,agent_id,ts,session,data,contrib,created_at,seeded) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET agent_id=excluded.agent_id, ts=excluded.ts, session=excluded.session, data=excluded.data, contrib=excluded.contrib`),
    getTrace: db.prepare('SELECT * FROM traces WHERE id=?'),
    getKV: db.prepare('SELECT v FROM kv WHERE k=?'),
    setKV: db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v'),
    agentByPk: db.prepare('SELECT * FROM agents WHERE public_key=?'),
    agentBySk: db.prepare('SELECT * FROM agents WHERE secret_key=?'),
    agentById: db.prepare('SELECT * FROM agents WHERE id=?'),
    agents: db.prepare('SELECT * FROM agents ORDER BY seeded DESC, created_at ASC'),
  };
  const store = {
    db,
    tx(fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    addDaily(agent, day, kind, key, tok, inp, out, calls) { q.addDaily.run(agent, day, kind, String(key), Math.round(tok), Math.round(inp), Math.round(out), Math.round(calls)); },
    putTrace(t, { seeded = false, contrib = null } = {}) {
      const old = q.getTrace.get(t.id);
      q.putTrace.run(t.id, t.agent, Date.parse(t.ts), t.session || null, JSON.stringify(t), contrib ? JSON.stringify(contrib) : null, old ? old.created_at : Date.now(), seeded ? 1 : 0);
    },
    getTraceRow(id) { return q.getTrace.get(id); },
    getKV(k, def = null) { const r = q.getKV.get(k); return r ? JSON.parse(r.v) : def; },
    setKV(k, v) { q.setKV.run(k, JSON.stringify(v)); },
    agentByPublicKey(pk) { return q.agentByPk.get(pk); },
    agentBySecretKey(sk) { return q.agentBySk.get(sk); },
    agent(id) { return q.agentById.get(id); },
    agents() { return q.agents.all(); },
  };
  return store;
}

module.exports = { open, createStore };
