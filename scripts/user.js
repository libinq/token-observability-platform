// 门户账号管理（命令行）。默认操作本地 PGlite；设置 DATABASE_URL 时操作对应 Postgres。
//   npm run user -- list
//   npm run user -- add <用户名> <sysadmin|admin|owner> [显示名]     （密码从标准输入或 USER_PASSWORD 读取）
//   npm run user -- passwd <用户名>                                 （同上）
//   npm run user -- assign-demo <用户名>                            （把演示 Agent 归到该账号名下）
'use strict';
const { connect } = require('../server/db');
const { migrate, createStore } = require('../server/store');
const { createAuth, userDto, validateRole } = require('../server/auth');

async function readPassword() {
  if (process.env.USER_PASSWORD) return process.env.USER_PASSWORD;
  if (process.stdin.isTTY) process.stderr.write('密码：');
  let s = ''; for await (const c of process.stdin) s += c;
  return s.replace(/\r?\n$/, '');
}

(async () => {
  const [cmd, user, a3, a4] = process.argv.slice(2);
  const db = await connect();
  try {
    await migrate(db);
    const store = createStore(db); const auth = createAuth(db, store);
    if (cmd === 'list') {
      for (const u of await db.query('SELECT * FROM users ORDER BY created_at')) { const d = userDto(u); console.log(`${d.username}\t${d.roleName}\t${d.name}${d.disabled ? '\t(已停用)' : ''}`); }
    } else if (cmd === 'add') {
      validateRole(a3);
      await auth.createUser({ username: user, role: a3, name: a4 || user, password: await readPassword() });
      console.log('已创建账号', user);
    } else if (cmd === 'passwd') {
      if (!(await db.one('SELECT 1 FROM users WHERE username=?', [String(user).toLowerCase()]))) throw new Error('账号不存在');
      await auth.setPassword(String(user).toLowerCase(), await readPassword());
      console.log('已重置密码', user);
    } else if (cmd === 'assign-demo') {
      if (!(await db.one('SELECT 1 FROM users WHERE username=?', [String(user).toLowerCase()]))) throw new Error('账号不存在');
      const n = await db.run('UPDATE agents SET owner=? WHERE seeded=1', [String(user).toLowerCase()]);
      console.log(`已将 ${n} 个演示 Agent 归属到 ${user}`);
    } else {
      console.log('用法：npm run user -- list | add <用户名> <sysadmin|admin|owner> [显示名] | passwd <用户名> | assign-demo <用户名>');
    }
  } catch (e) { console.error('失败：', e.message); process.exitCode = 1; }
  finally { await db.close(); }
})();
