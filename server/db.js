// 数据库适配层：统一的异步 query / tx 接口
// - 设置了 DATABASE_URL（如 Vercel 上的 Neon Postgres）→ 使用 pg 连接池
// - 未设置 → 使用嵌入式 PGlite（本地开发 / 测试，数据保存在 PGLITE_DIR 或内存）
'use strict';
const path = require('node:path');
const fs = require('node:fs');

const NUMERIC_OIDS = { int8: 20, numeric: 1700 };

/** 将 `?` 占位符改写为 Postgres 的 `$1..$n`（忽略字符串字面量中的问号） */
function pgParams(sql) {
  let i = 0, out = '', inStr = false;
  for (const ch of sql) {
    if (ch === "'") inStr = !inStr;
    out += !inStr && ch === '?' ? '$' + (++i) : ch;
  }
  return out;
}

function wrap(exec) {
  return {
    async query(sql, params = []) { return (await exec(pgParams(sql), params)).rows; },
    async one(sql, params = []) { return (await exec(pgParams(sql), params)).rows[0] || null; },
    async run(sql, params = []) { const r = await exec(pgParams(sql), params); return r.rowCount ?? r.affectedRows ?? 0; },
  };
}

function fromPool(pool) {
  const db = wrap((sql, p) => pool.query(sql, p));
  db.kind = 'postgres';
  db.tx = async fn => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await fn(wrap((sql, p) => client.query(sql, p)));
      await client.query('COMMIT');
      return r;
    } catch (e) { try { await client.query('ROLLBACK'); } catch { } throw e; }
    finally { client.release(); }
  };
  db.close = () => pool.end();
  return db;
}

function fromPglite(pg) {
  const db = wrap((sql, p) => pg.query(sql, p));
  db.kind = 'pglite';
  // PGlite 是单连接：用队列串行化事务，避免交错
  let chain = Promise.resolve();
  db.tx = fn => {
    const run = chain.then(() => pg.transaction(t => fn(wrap((sql, p) => t.query(sql, p)))));
    chain = run.catch(() => { });
    return run;
  };
  db.close = () => pg.close();
  return db;
}

/**
 * @param {object} opts
 * @param {string} [opts.url]      Postgres 连接串（默认取 DATABASE_URL / POSTGRES_URL）
 * @param {string} [opts.dataDir]  PGlite 数据目录；':memory:' 表示内存库
 */
async function connect({ url = process.env.DATABASE_URL || process.env.POSTGRES_URL, dataDir = process.env.PGLITE_DIR } = {}) {
  if (url) {
    const pg = require('pg');
    pg.types.setTypeParser(NUMERIC_OIDS.int8, v => Number(v));
    pg.types.setTypeParser(NUMERIC_OIDS.numeric, v => Number(v));
    const local = /localhost|127\.0\.0\.1/.test(url);
    // 显式使用完整证书校验（与 pg 当前 sslmode=require 行为一致，同时消除弃用告警）
    if (!local) url = url.replace(/([?&])sslmode=(require|prefer|verify-ca)/, '$1sslmode=verify-full');
    const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX || 5), idleTimeoutMillis: 10000, ssl: local ? undefined : true });
    return fromPool(pool);
  }
  const { PGlite } = require('@electric-sql/pglite');
  const dir = dataDir || path.join(__dirname, '..', 'data', 'pglite');
  if (dir !== ':memory:') fs.mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir === ':memory:' ? undefined : dir, { parsers: { [NUMERIC_OIDS.numeric]: v => Number(v), [NUMERIC_OIDS.int8]: v => Number(v) } });
  await pg.waitReady;
  return fromPglite(pg);
}

module.exports = { connect, pgParams };
