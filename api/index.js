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
  return handler(req, res);
};
