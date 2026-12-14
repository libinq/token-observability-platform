// 删除本地 PGlite 数据库，下次启动重新写入演示数据：npm run reset
// （只作用于本地；线上 Postgres 不会被修改）
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite');
fs.rmSync(dir, { recursive: true, force: true });
console.log('已删除本地数据库', dir);
