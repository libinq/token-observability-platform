# @lnv/token-sdk（JavaScript / TypeScript）

Agent Token 观测平台的 JS/TS SDK。使用 **Langfuse Ingestion 协议**上报，零依赖，Node.js ≥ 18（ESM，自带 `index.d.ts`）。

```bash
npm install ./sdk/js
```

## 配置

| 选项 / 环境变量 | 说明 |
|---|---|
| `agentKey` / `AGENT_KEY`（兼容 `LANGFUSE_SECRET_KEY`） | 平台签发的 Key |
| `host` / `LNV_TOKEN_HOST`（兼容 `LANGFUSE_HOST`、`LANGFUSE_BASE_URL`） | 平台地址，默认 `http://localhost:8080` |
| `flushInterval=2000` · `batchSize=50` · `maxBuffer=10000` · `timeout=5000` | 导出参数（毫秒） |
| `spoolDir` · `release` · `environment` · `enabled` | 落盘目录、版本、环境、总开关 |

## API

```ts
import { init, observe, tag, trace, span, generation, flush, wrapOpenAI, wrapAnthropic, injectHeaders, continueTrace } from "@lnv/token-sdk";

init();   // 读取环境变量

const handle = observe({ scenario: "售后咨询" }, async (q: string, userId: string) => {
  tag({ userId, sessionId: "s1", caller: "App 客服" });
  await span({ name: "FAQ 检索", kind: "retriever" }, async () => search(q));
  return generation({ name: "生成答复", model: "deepseek-v3", input: q }, async g => {
    g.firstToken();
    g.update({ output: "…", usage: { input: 1200, output: 300 } });
    return "…";
  });
});

const openai = wrapOpenAI(new OpenAI());       // 自动埋点（含流式）
await flush();                                 // 短进程结束前调用；长驻进程会自动定时上报
```

上下文基于 `AsyncLocalStorage`，在 async 调用链中自动传播。跨 Agent：调用方 `injectHeaders()`，被调方 `continueTrace(req.headers, () => handler())`。
