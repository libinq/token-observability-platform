// 打印所有 Agent 的接入凭据：npm run keys
// 默认读取本地 PGlite（data/pglite）；设置 DATABASE_URL 时读取线上 Postgres
'use strict';
const { connect } = require('../server/db');
(async () => {
  const db = await connect();
  let rows = [];
  try { rows = await db.query('SELECT id, name, owner, public_key, secret_key FROM agents ORDER BY seeded DESC, created_at'); } catch { }
  if (!rows.length) console.log('暂无 Agent：请先启动服务（npm start）以写入演示数据，或在门户注册 Agent。');
  for (const r of rows) {
    console.log(`\n# ${r.name}（${r.id}，Owner ${r.owner}）`);
    console.log(`AGENT_KEY=${r.secret_key}`);
    console.log(`LANGFUSE_PUBLIC_KEY=${r.public_key}`);
    console.log(`LANGFUSE_SECRET_KEY=${r.secret_key}`);
  }
  await db.close();
})();
