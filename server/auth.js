// 门户账号体系：用户表、scrypt 密码哈希、HMAC 签名的会话 Cookie、登录失败节流
'use strict';
const crypto = require('node:crypto');

/** 角色：sysadmin 系统管理员（账号管理 + 全部数据）/ admin 平台管理者（全部数据 + 平台配置）/ owner Agent Owner（仅本人名下 Agent） */
const ROLES = { sysadmin: '系统管理员', admin: '平台管理者', owner: 'Agent Owner' };
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const MIN_PASSWORD = 6;
const SESSION_DAYS = 7;

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  const [alg, n, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: SCRYPT.r, p: SCRYPT.p });
  return crypto.timingSafeEqual(want, got);
}
// 用户不存在时也做一次哈希计算，避免通过响应时间探测用户名
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

function validateUsername(u) {
  const s = String(u || '').trim().toLowerCase();
  if (!USERNAME_RE.test(s)) throw Object.assign(new Error('用户名需为 2–32 位小写字母、数字或 . _ -'), { status: 400 });
  return s;
}
function validatePassword(pw) {
  const s = String(pw || '');
  if (s.length < MIN_PASSWORD) throw Object.assign(new Error(`密码至少 ${MIN_PASSWORD} 位`), { status: 400 });
  if (s.length > 128) throw Object.assign(new Error('密码过长'), { status: 400 });
  return s;
}
function validateRole(r) {
  if (!ROLES[r]) throw Object.assign(new Error('无效的角色'), { status: 400 });
  return r;
}

const userDto = u => ({ username: u.username, name: u.display_name || u.username, role: u.role, roleName: ROLES[u.role], disabled: !!u.disabled, createdAt: u.created_at, lastLogin: u.last_login || null });

function createAuth(db, store, { secret } = {}) {
  let keyP = null;
  // 会话签名密钥：优先 SESSION_SECRET；否则在数据库中生成并持久化一个随机密钥
  function key() {
    if (!keyP) keyP = (async () => {
      if (secret) return crypto.createHash('sha256').update('tkobs-session:' + secret).digest();
      let s = await store.getKV('session_secret');
      if (!s) {
        await db.query('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO NOTHING', ['session_secret', JSON.stringify(crypto.randomBytes(32).toString('base64'))]);
        s = await store.getKV('session_secret');
      }
      return Buffer.from(s, 'base64');
    })().catch(e => { keyP = null; throw e; });
    return keyP;
  }
  const b64 = s => Buffer.from(s).toString('base64url');
  async function issue(user) {
    const exp = Date.now() + SESSION_DAYS * 864e5;
    const payload = `${b64(user.username)}.${exp}.${user.token_ver}`;
    const sig = crypto.createHmac('sha256', await key()).update(payload).digest('base64url');
    return { value: `${payload}.${sig}`, maxAge: SESSION_DAYS * 86400 };
  }
  /** 校验 Cookie 并返回当前用户（禁用、改密后旧会话失效） */
  async function current(token) {
    if (!token) return null;
    const parts = String(token).split('.'); if (parts.length !== 4) return null;
    const [u, exp, ver, sig] = parts;
    if (!(Number(exp) > Date.now())) return null;
    const want = crypto.createHmac('sha256', await key()).update(`${u}.${exp}.${ver}`).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const user = await db.one('SELECT * FROM users WHERE username=?', [Buffer.from(u, 'base64url').toString()]);
    if (!user || user.disabled || String(user.token_ver) !== ver) return null;
    return user;
  }

  // 登录失败节流：同一 IP + 用户名连续失败 5 次锁定 60 秒（按实例内存计数）
  const fails = new Map();
  async function login(username, password, ip) {
    const k = ip + '|' + String(username || '').toLowerCase();
    const f = fails.get(k) || { n: 0, until: 0 };
    if (f.until > Date.now()) throw Object.assign(new Error('尝试次数过多，请 1 分钟后再试'), { status: 429 });
    const user = await db.one('SELECT * FROM users WHERE username=?', [String(username || '').trim().toLowerCase()]);
    const ok = verifyPassword(password, user ? user.pw_hash : DUMMY_HASH) && user && !user.disabled;
    if (!ok) {
      f.n++; if (f.n >= 5) { f.until = Date.now() + 60e3; f.n = 0; } fails.set(k, f);
      if (fails.size > 5000) fails.clear();
      throw Object.assign(new Error(user && user.disabled ? '账号已停用，请联系管理员' : '用户名或密码不正确'), { status: 401 });
    }
    fails.delete(k);
    await db.query('UPDATE users SET last_login=? WHERE username=?', [Date.now(), user.username]);
    return user;
  }

  async function createUser({ username, name, role, password }, ex = db) {
    const u = validateUsername(username); validateRole(role); validatePassword(password);
    const exists = await ex.one('SELECT 1 FROM users WHERE username=?', [u]);
    if (exists) throw Object.assign(new Error('用户名已存在'), { status: 409 });
    await ex.query('INSERT INTO users(username,display_name,role,pw_hash,token_ver,disabled,created_at) VALUES(?,?,?,?,0,0,?)',
      [u, String(name || u).trim().slice(0, 40) || u, role, hashPassword(password), Date.now()]);
    return ex.one('SELECT * FROM users WHERE username=?', [u]);
  }
  async function setPassword(username, password, ex = db) {
    validatePassword(password);
    // token_ver +1：使该用户所有旧会话失效
    await ex.query('UPDATE users SET pw_hash=?, token_ver=token_ver+1 WHERE username=?', [hashPassword(password), username]);
  }

  return { issue, current, login, createUser, setPassword, verifyPassword };
}

module.exports = { createAuth, hashPassword, verifyPassword, validateUsername, validatePassword, validateRole, userDto, ROLES, SESSION_DAYS };
