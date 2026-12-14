// lnv-token SDK（JS）快速示例：模拟客服 Agent（检索 + MCP 工具 + LLM），上报到观测平台
//   npm install ./sdk/js
//   AGENT_KEY=sk-lnv-... LNV_TOKEN_HOST=http://localhost:8080 node examples/js/quickstart.mjs
import { init, observe, tag, span, generation, flush } from '@lnv/token-sdk';

init({ agentKey: process.env.AGENT_KEY, host: process.env.LNV_TOKEN_HOST || 'http://localhost:8080' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function callLLM(name, prompt, model = 'deepseek-v3') {
  return generation({ name, model, input: [{ role: 'user', content: prompt }] }, async g => {
    await sleep(150); g.firstToken(); await sleep(250);
    const text = `[${name}] 您好，您的订单已出库，预计明天送达`;
    g.update({ output: text, usage: { input: 900 + Math.floor(Math.random() * 900), output: 120 + Math.floor(Math.random() * 300) } });
    return text;
  });
}

const handle = observe({ scenario: '售后咨询' }, async (sessionId, userId, question) => {
  tag({ userId, sessionId, caller: 'App 客服' });
  const intent = await callLLM('意图分类', question);
  await span({ name: 'FAQ 向量检索 · Milvus', kind: 'retriever', input: { q: question } }, async () => sleep(60));
  await span({ name: 'MCP · OMS.query_order', kind: 'mcp' }, async () => sleep(120));
  return callLLM('生成客服答复', `${intent}\n${question}`);
});

console.log(await handle('s_js_demo', 'u12018', '我的订单 SO20261208 还没发货，手机 137 0000 1234'));
console.log((await flush()) ? '上报完成' : '上报失败，事件已保留在本地缓冲');
