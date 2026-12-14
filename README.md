# Agent Token 观测平台（B/S 架构）

面向企业内多 Agent 的 **Token 用量与调用链路观测平台**：浏览器门户 + Node.js 后端 + **Langfuse 兼容的采集 API** + 配套 SDK（Python / TypeScript）。

任何 Agent 都可以用两种方式把数据上报进来：

| 方式 | 适用 | 说明 |
|---|---|---|
| **lnv-token SDK**（本仓库 `sdk/`） | 新接入的 Agent | 三行代码接入；内置 Key 鉴权、远程配置、脱敏、采样、异步批量、失败重试、本地落盘补传；OpenAI / Anthropic 自动埋点 |
| **官方 Langfuse SDK** | 已经接了 Langfuse 的 Agent | **不改代码**，只把 `LANGFUSE_HOST` 指向本平台、换成平台签发的 Key。已验证 Python `langfuse` 5.x（OTLP）、JS `langfuse` 3.x（Ingestion API） |
| OTLP 直连 | 其他语言 / 已有 OTel 埋点 | `POST /api/public/otel/v1/traces`，支持 protobuf 与 JSON，识别 Langfuse 与 GenAI 语义约定属性 |

![arch](https://img.shields.io/badge/stack-Node.js%2022%2B%20%7C%20Postgres%20%7C%20Vanilla%20JS-blue) ![deploy](https://img.shields.io/badge/deploy-Vercel%20%2B%20Neon-black)

线上演示：https://token-observability-blue.vercel.app （需平台账号登录）

---

## 快速开始

```bash
# 需要 Node.js >= 20
npm install
npm start          # 本地未设置 DATABASE_URL 时使用嵌入式 PGlite（data/pglite）
# 浏览器打开 http://localhost:8080
```

首次启动会写入演示数据（6 个 Agent、30 天日汇总、约 260 条 Trace），设置 `SEED=false` 可关闭。

```bash
npm test          # 服务端测试（Langfuse ingestion、OTLP protobuf/JSON、隐私、鉴权、权限隔离）
npm run keys      # 打印各 Agent 的 AGENT_KEY / LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY
npm run reset     # 清空本地 PGlite 数据库（不影响线上 Postgres）
```

Docker：

```bash
docker compose up -d --build     # 数据持久化在 ./data
```

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | 监听地址 |
| `DATABASE_URL` | 空 | Postgres 连接串（也识别 `POSTGRES_URL`）；为空时使用嵌入式 PGlite |
| `PGLITE_DIR` | `./data/pglite` | PGlite 数据目录（`:memory:` 为内存库） |
| `SEED` | `true` | 空库时写入演示数据 |
| `SESSION_SECRET` | 数据库中随机生成 | 登录会话 Cookie 的签名密钥 |
| `INIT_ADMIN_PASSWORD` | 空 | 账号表为空时创建系统管理员 `admin` 的初始密码 |
| `INIT_DEMO_PASSWORD` | 空 | 账号表为空时创建演示数据账号（`DEMO_OWNER`）的初始密码，角色为平台管理者 |
| `DEMO_OWNER` | `libinq` | 演示 Agent 归属的账号 |

### 账号与角色

门户必须登录。账号存在 `users` 表中，密码以 scrypt 哈希保存；会话为 HMAC 签名的 HttpOnly Cookie（7 天），改密、停用会让旧会话立即失效；同一 IP + 用户名连续输错 5 次锁定 1 分钟。

| 角色 | 可见范围 | 额外权限 |
|---|---|---|
| 系统管理员 `sysadmin` | 全部 Agent | 账号管理（新建、改角色、重置密码、停用、删除） |
| 平台管理者 `admin` | 全部 Agent | 全局视图、平台管理（远程配置、告警规则） |
| Agent Owner `owner` | 仅本人名下 Agent | — |

命令行管理账号（默认操作本地库；设置 `DATABASE_URL` 时操作对应的 Postgres）：

```bash
npm run user -- list
npm run user -- add <用户名> <sysadmin|admin|owner> [显示名]   # 密码从标准输入读取
npm run user -- passwd <用户名>
npm run user -- assign-demo <用户名>                           # 把演示 Agent 归到该账号名下
```

### 部署到 Vercel + Neon

```bash
npx vercel link                                    # 关联 Vercel 项目
npx vercel integration add neon                    # 开通 Neon Postgres，自动注入 DATABASE_URL
npx vercel env add SESSION_SECRET production --sensitive
npm run user -- add admin sysadmin                 # 在 Neon 中创建系统管理员（需先 vercel env pull 拿到 DATABASE_URL）
npx vercel deploy --prod
```

- 静态门户由 Vercel 托管（`public/`），所有 `/api/*` 由 `api/index.js` 这一个 Serverless 函数处理（复用 `server/index.js`）
- 首次请求时自动建表并写入演示数据
- 门户与门户 API 需要账号登录；SDK 上报接口 `/api/public/*` 仍只用各 Agent 的 Key 鉴权
- 项目已关联本 GitHub 仓库：推送到 `main` 自动部署到生产环境，推送到其他分支生成预览部署

---

## 门户功能

- **SDK 接入向导**：在门户注册 Agent → 平台签发 Key → 运行示例调用，事件真实地经过采集管线并出现在调用明细里
- **我的用量**（Agent Owner）：按 Agent 汇总消耗、趋势、模型 / 场景 / 调用方分布
- **调用明细 & 链路分析**：Trace 列表筛选排序，Task 节点耗时与 Token、火焰图、拓扑图、导出 CSV
- **会话分析**：按 session 追踪多轮对话
- **全局视图 / 平台管理**（平台管理者）：组织 / Agent / 模型排行、突增雷达、Agent 注册表与 Key、**SDK 远程配置**（Prompt 采集开关、采样率、脱敏规则，实时下发并由服务端强制执行）、接入健康度、告警规则
- **实时刷新**：门户每 8 秒轮询 `/api/changes`，有新 Trace 时自动更新（兼容 Serverless）

> 身份：来自平台账号登录（见上文「账号与角色」）。Owner 只能看到自己名下 Agent 的数据（服务端过滤）。如需对接企业 SSO / ADFS，可在 `server/index.js` 的登录流程中替换。

---

## 方式一：lnv-token SDK

### Python

```bash
pip install ./sdk/python
# 或直接从 GitHub 安装
pip install "git+https://github.com/libinq/token-observability-platform.git#subdirectory=sdk/python"
```

```python
import os
from lnv_token import init, observe, tag, generation, span, wrap_openai

init(agent_key=os.environ["AGENT_KEY"], host="http://localhost:8080")   # 或环境变量 LNV_TOKEN_HOST

client = wrap_openai(OpenAI())          # 自动埋点：模型、Token、TTFT（支持流式与 async）

@observe(scenario="code_review")        # 最外层创建 Trace，嵌套调用创建 Span
def run(task, user):
    tag(user_id=user.id, session_id=task.id)
    with span("MCP · SonarQube.scan", kind="mcp"):
        ...
    return client.chat.completions.create(model="gpt-4o", messages=[...])

# 方式 B：自研调用 / 私有模型，手动上报
with generation(name="private-llm", model="lnv-qwen-72b", input=prompt) as g:
    resp = my_llm.call(prompt)
    g.update(output=resp.text, usage={"input": resp.in_tok, "output": resp.out_tok})
```

### TypeScript / JavaScript

```bash
npm install ./sdk/js
```

```ts
import { init, observe, tag, generation, span, wrapOpenAI } from "@lnv/token-sdk";

init({ agentKey: process.env.AGENT_KEY!, host: "http://localhost:8080" });

export const run = observe({ scenario: "code_review" }, async (task, user) => {
  tag({ userId: user.id, sessionId: task.id });
  return generation({ name: "review", model: "claude-sonnet" }, async g => {
    const resp = await llm.call(prompt);
    g.update({ output: resp.text, usage: { input: resp.inTok, output: resp.outTok } });
    return resp.text;
  });
});
```

完整示例：[`examples/python/quickstart.py`](examples/python/quickstart.py)、[`examples/js/quickstart.mjs`](examples/js/quickstart.mjs)。SDK 文档：[`sdk/python/README.md`](sdk/python/README.md)、[`sdk/js/README.md`](sdk/js/README.md)。

### SDK 设计要点

- **归属可信**：Agent / Owner / 组织由平台按 Key 注入，上报方无法改写；跨 Agent 写入他人 Trace 会被拒绝
- **用量不丢**：Prompt 采集默认关闭；采样只影响 Prompt / 输出内容，Token 用量 100% 上报
- **脱敏双保险**：SDK 本地按远程配置脱敏（手机号 / 邮箱 / 身份证 / API Key），服务端入库前再执行一次
- **不拖业务**：后台线程异步批量上报；平台故障时指数退避重试，进程退出仍未送达则落盘，下次启动补传
- **跨 Agent 串联**：`inject_headers()` / `continue_trace()` 传播 W3C `traceparent`

---

## 方式二：官方 Langfuse SDK（零改造）

```bash
LANGFUSE_HOST=http://localhost:8080        # Python v3+ 也可用 LANGFUSE_BASE_URL；JS v3 用 LANGFUSE_BASEURL
LANGFUSE_PUBLIC_KEY=pk-lnv-...             # 门户「平台管理 → Agent 注册表 → 查看」或 npm run keys
LANGFUSE_SECRET_KEY=sk-lnv-...
```

示例：[`examples/python/official_langfuse_sdk.py`](examples/python/official_langfuse_sdk.py)、[`examples/js/official_langfuse_sdk.mjs`](examples/js/official_langfuse_sdk.mjs)。

建议的维度约定（平台据此聚合）：`metadata.scenario`（场景，必填）、`userId`、`sessionId`、`metadata.caller`（调用方）。非 LLM 的 span 可用 `metadata.kind` ∈ `task | tool | mcp | retriever | agent` 指定在链路图中的类型。

---

## API

### 采集 API（Langfuse 兼容，需 Agent Key）

鉴权：`Authorization: Basic base64(publicKey:secretKey)`（Langfuse 标准）或 `Authorization: Bearer <AGENT_KEY>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/public/ingestion` | Langfuse 批量事件：`trace-create`、`span-*`、`generation-*`、`event-create`、`agent/tool/chain/retriever/...-create`、`score-create`；返回 207 |
| POST | `/api/public/otel/v1/traces` | OTLP/HTTP，`application/x-protobuf` 或 `application/json`，支持 gzip |
| GET | `/api/public/lnv/config` | SDK 远程配置（Prompt 开关、采样率、脱敏规则）与 Agent 身份 |
| GET | `/api/public/traces/{id}` | 读取本 Agent 的 Trace |
| GET | `/api/public/projects` · `/api/public/health` | Langfuse SDK 鉴权检查 / 健康检查 |

### 门户 API（需登录会话 Cookie）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/bootstrap` | 视图数据：Agent、30 天日汇总、Trace 明细、远程配置、健康度 |
| GET | `/api/changes?since=` | 轮询：since 之后新到达 / 更新的 Trace |
| GET / POST | `/api/session` · `/api/login` · `/api/logout` | 账号登录 / 会话 |
| POST | `/api/me/password` | 修改本人密码 |
| GET / POST / PATCH / DELETE | `/api/users[/:username]` | 账号管理（系统管理员） |
| GET | `/api/traces/{id}` | Trace 详情（含 span 树） |
| GET/POST | `/api/agents` | Agent 列表 / 注册并签发 Key |
| GET | `/api/agents/{id}/credentials` | 查看 Key（Owner 本人或管理者） |
| POST | `/api/agents/{id}/rotate-key` | 轮换 Key |
| PUT | `/api/config` · `/api/alerts` | 远程配置 / 告警规则（管理者） |
| POST | `/api/demo/run` | 门户示例调用（经真实采集管线） |

---

## 架构

```
 业务 Agent ──(lnv-token SDK / 官方 Langfuse SDK / OTLP)──▶  采集 API（Key 鉴权 · 归属注入）
                                                              │
                                                    隐私管线：Prompt 开关 · 采样 · 脱敏
                                                              │
                                     Postgres：lf_traces / lf_obs（原始事件）──▶ traces（链路视图）
                                                              │                    │
                                                         daily 日汇总（增量、幂等）   │
                                                              └──────┬─────────────┘
                                                        门户 API + 轮询 ──▶ 浏览器门户
```

```
server/            后端（零依赖）：index.js 路由 · ingest.js 采集管线 · otlp.js OTLP 解码 · store.js 存储 · seed.js 演示数据
public/index.html  门户前端
sdk/python         lnv-token-sdk（Python）
sdk/js             @lnv/token-sdk（JS/TS）
examples/          lnv-token SDK 与官方 Langfuse SDK 接入示例
test/              服务端测试（node --test）
docs/              原纯前端原型
```

数据量较大时可将存储层替换为 PostgreSQL / ClickHouse（`server/store.js` 与 `server/ingest.js` 的 SQL 集中在少数语句中）。

## License

MIT
