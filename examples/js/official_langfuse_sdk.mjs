// 用【官方 Langfuse JS SDK（langfuse v3，Ingestion API）】直接上报到本平台
//   npm i langfuse@3
//   LANGFUSE_BASEURL=http://localhost:8080 LANGFUSE_PUBLIC_KEY=pk-lnv-... LANGFUSE_SECRET_KEY=sk-lnv-... node examples/js/official_langfuse_sdk.mjs
import { Langfuse } from 'langfuse';

const langfuse = new Langfuse({
  baseUrl: process.env.LANGFUSE_BASEURL || process.env.LANGFUSE_HOST || 'http://localhost:8080',
  publicKey: process.env.LANGFUSE_PUBLIC_KEY,
  secretKey: process.env.LANGFUSE_SECRET_KEY,
});

const trace = langfuse.trace({ name: '询价比价', userId: 'u14210', sessionId: 's_js_official', metadata: { scenario: '询价比价', caller: 'SRM 系统' }, input: '比较三家供应商的 SSD 报价' });
const tool = trace.span({ name: 'MCP · SRM.query_quotes', metadata: { kind: 'mcp' } });
await new Promise(r => setTimeout(r, 120));
tool.end({ output: { quotes: 3 } });
const gen = trace.generation({ name: '多维比价', model: 'qwen-max', input: [{ role: 'user', content: '比较报价' }] });
await new Promise(r => setTimeout(r, 300));
gen.end({ output: 'B 供应商综合最优', usage: { input: 2100, output: 380 } });
trace.update({ output: '建议向 B 供应商下单' });
await langfuse.shutdownAsync();
console.log('已上报，trace id =', trace.id);
