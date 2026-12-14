// Vercel Serverless 入口：所有 /api/* 请求经 vercel.json 重写到这里，复用 server/index.js 的处理逻辑
'use strict';
const { createHandler } = require('../server/index.js');

const hasDb = !!(process.env.DATABASE_URL || process.env.POSTGRES_URL);
const handler = hasDb ? createHandler() : null;

module.exports = async (req, res) => {
  if (!handler) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'DATABASE_NOT_CONFIGURED', message: '未配置数据库：请在 Vercel 项目中连接 Neon Postgres（会自动注入 DATABASE_URL）后重新部署。' }));
  }
  // 线上未设置访问密码时门户保持锁定（fail-closed）；SDK 上报接口 /api/public/* 不受影响
  const p = (req.url || '').split('?')[0];
  if (!process.env.PORTAL_PASSWORD && !p.startsWith('/api/public/')) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'PASSWORD_NOT_CONFIGURED', message: '门户尚未设置访问密码：请在 Vercel 项目中添加环境变量 PORTAL_PASSWORD 后重新部署。' }));
  }
  return handler(req, res);
};
