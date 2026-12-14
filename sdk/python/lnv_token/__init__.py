"""lnv-token-sdk：Agent Token 观测平台 Python SDK（Langfuse Ingestion 协议，零第三方依赖）

核心三行::

    from lnv_token import init, observe, tag
    init(agent_key=os.environ["AGENT_KEY"])          # host 读取 LNV_TOKEN_HOST

    @observe(scenario="code_review")
    def run(task, user):
        tag(user_id=user.id, session_id=task.id)
        ...

手动上报（自研调用 / 私有模型）::

    with generation(name="private-llm", model="lnv-qwen-72b", input=prompt) as g:
        resp = my_llm.call(prompt)
        g.update(output=resp.text, usage={"input": resp.in_tok, "output": resp.out_tok})
"""
__version__ = "1.0.0"

from ._tracing import (  # noqa: E402
    init,
    get_client,
    observe,
    tag,
    trace,
    span,
    generation,
    flush,
    shutdown,
    current_trace_id,
    inject_headers,
    continue_trace,
)
from ._integrations import wrap_openai, wrap_anthropic  # noqa: E402

__all__ = [
    "init", "get_client", "observe", "tag", "trace", "span", "generation", "flush", "shutdown",
    "current_trace_id", "inject_headers", "continue_trace", "wrap_openai", "wrap_anthropic", "__version__",
]
