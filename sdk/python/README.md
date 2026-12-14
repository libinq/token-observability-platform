# lnv-token-sdk（Python）

Agent Token 观测平台的 Python SDK。使用 **Langfuse Ingestion 协议**上报，零第三方依赖（仅标准库），Python ≥ 3.8。

```bash
pip install ./sdk/python
# 或
pip install "git+https://github.com/libinq/token-observability-platform.git#subdirectory=sdk/python"
```

## 配置

| 参数 / 环境变量 | 说明 |
|---|---|
| `agent_key` / `AGENT_KEY`（兼容 `LANGFUSE_SECRET_KEY`） | 平台签发的 Key |
| `host` / `LNV_TOKEN_HOST`（兼容 `LANGFUSE_HOST`、`LANGFUSE_BASE_URL`） | 平台地址，默认 `http://localhost:8080` |
| `flush_interval=2.0` · `batch_size=50` · `max_buffer=10000` · `timeout=5.0` | 导出参数 |
| `spool_dir` | 平台不可达时的落盘目录，默认 `~/.lnv_token/spool` |
| `release` · `environment` · `enabled` | 版本、环境、总开关 |

`init()` 会用 Key 换取平台身份，并拉取远程配置（Prompt 采集开关、采样率、脱敏规则），之后每 60 秒刷新。拉不到配置时采用最保守的默认值（不采 Prompt）。

## API

```python
from lnv_token import init, observe, tag, trace, span, generation, flush, wrap_openai, wrap_anthropic

init()                                    # 读取环境变量

@observe(scenario="售后咨询")              # 最外层 → Trace；嵌套 → Span（kind 默认 task）
def handle(q, user):
    tag(user_id=user, session_id="s1", caller="App 客服")   # 额外关键字参数写入 metadata
    docs = search(q)
    ...

@observe(kind="retriever")
def search(q): ...

with span("MCP · OMS.query_order", kind="mcp", input={"order": "SO1"}):
    ...

with generation(name="生成答复", model="deepseek-v3", input=messages) as g:
    g.first_token()                       # 流式：首 token 到达（计算 TTFT）
    g.update(output=text, usage={"input": 1200, "output": 300})

with trace("batch-job", scenario="文档总结", user_id="u1"):   # 显式 Trace
    ...

client = wrap_openai(OpenAI())            # 同步 / 异步 / 流式（流式需 stream_options={"include_usage": True} 才有用量）
client = wrap_anthropic(Anthropic())

flush()                                   # 进程退出时会自动 flush
```

跨 Agent 串联：

```python
headers = inject_headers()                # 调用下游 Agent 时附带
with continue_trace(request.headers):     # 下游 Agent：新 Trace 记录 parent_trace_id
    handle(...)
```

usage 兼容 `{"input","output"}`、OpenAI `{"prompt_tokens","completion_tokens"}`、Anthropic `{"input_tokens","output_tokens"}`。
