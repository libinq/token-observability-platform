// 删除本地数据库，下次启动重新写入演示数据：npm run reset
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const f = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'token-observability.db');
for (const x of [f, f + '-wal', f + '-shm']) { try { fs.unlinkSync(x); console.log('已删除', x); } catch { } }
