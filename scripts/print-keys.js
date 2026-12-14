// 打印所有 Agent 的接入凭据（本地调试用）：npm run keys
'use strict';
const path = require('node:path');
const { open } = require('../server/store');
const db = open(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'token-observability.db'));
const rows = db.prepare('SELECT id, name, owner, public_key, secret_key FROM agents ORDER BY seeded DESC, created_at').all();
if (!rows.length) console.log('暂无 Agent：请先启动服务（npm start）以写入演示数据，或在门户注册 Agent。');
for (const r of rows) {
  console.log(`\n# ${r.name}（${r.id}，Owner ${r.owner}）`);
  console.log(`AGENT_KEY=${r.secret_key}`);
  console.log(`LANGFUSE_PUBLIC_KEY=${r.public_key}`);
  console.log(`LANGFUSE_SECRET_KEY=${r.secret_key}`);
}
