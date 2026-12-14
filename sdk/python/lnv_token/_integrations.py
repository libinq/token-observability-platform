"""自动埋点：包装 OpenAI / Anthropic 客户端（同步、异步、流式），自动上报模型、Token 用量、TTFT。

    from openai import OpenAI
    from lnv_token import wrap_openai
    client = wrap_openai(OpenAI())

兼容所有 OpenAI 协议的服务（vLLM、SGLang、DeepSeek、Qwen 等），只需设置 base_url。
"""
import inspect
from typing import Any

from ._tracing import generation


def _get(o: Any, *path: str, default: Any = None) -> Any:
    for p in path:
        if o is None:
            return default
        o = o.get(p) if isinstance(o, dict) else getattr(o, p, None)
    return default if o is None else o


def _params(kw: dict, keys=("temperature", "top_p", "max_tokens", "max_completion_tokens", "stream")) -> dict:
    return {k: kw[k] for k in keys if k in kw and isinstance(kw[k], (int, float, str, bool))}


# ---------------------------------------------------------------- OpenAI
def _openai_finish(g, resp):
    choices = _get(resp, "choices") or []
    out = _get(choices[0], "message", "content") if choices else None
    g.update(model=_get(resp, "model") or g.model, output=out, usage=_get(resp, "usage"))


class _OpenAIStream:
    """包装流式响应：首个 chunk 记录 TTFT，结束时汇总输出与 usage（需 stream_options={"include_usage": True}）。"""

    def __init__(self, stream, g):
        self._s, self._g, self._parts, self._usage = stream, g, [], None

    def _on(self, chunk):
        self._g.first_token()
        ch = _get(chunk, "choices") or []
        if ch:
            d = _get(ch[0], "delta", "content")
            if d:
                self._parts.append(d)
        if _get(chunk, "usage"):
            self._usage = _get(chunk, "usage")
        if _get(chunk, "model"):
            self._g.model = _get(chunk, "model")

    def _done(self, err=None):
        self._g.update(output="".join(self._parts), usage=self._usage)
        self._g.end(err)

    def __iter__(self):
        try:
            for c in self._s:
                self._on(c)
                yield c
        except BaseException as e:
            self._done(e)
            raise
        self._done()

    async def __aiter__(self):
        try:
            async for c in self._s:
                self._on(c)
                yield c
        except BaseException as e:
            self._done(e)
            raise
        self._done()

    def __getattr__(self, k):
        return getattr(self._s, k)


def wrap_openai(client: Any, name: str = "openai.chat") -> Any:
    """包装 openai.OpenAI / AsyncOpenAI 客户端的 chat.completions.create。"""
    comp = client.chat.completions
    orig = comp.create

    def _gen(kw):
        return generation(name=name, model=kw.get("model"), input=kw.get("messages"),
                          model_parameters=_params(kw), metadata={"provider": "openai"}).begin()

    if inspect.iscoroutinefunction(orig):
        async def create(*args, **kw):
            g = _gen(kw)
            try:
                resp = await orig(*args, **kw)
            except BaseException as e:
                g.end(e)
                raise
            if kw.get("stream"):
                return _OpenAIStream(resp, g)
            _openai_finish(g, resp)
            g.end()
            return resp
    else:
        def create(*args, **kw):
            g = _gen(kw)
            try:
                resp = orig(*args, **kw)
            except BaseException as e:
                g.end(e)
                raise
            if kw.get("stream"):
                return _OpenAIStream(resp, g)
            _openai_finish(g, resp)
            g.end()
            return resp

    comp.create = create
    return client


# ---------------------------------------------------------------- Anthropic
def wrap_anthropic(client: Any, name: str = "anthropic.messages") -> Any:
    """包装 anthropic.Anthropic / AsyncAnthropic 客户端的 messages.create（非流式）。"""
    msgs = client.messages
    orig = msgs.create

    def _finish(g, resp):
        blocks = _get(resp, "content") or []
        text = "".join(_get(b, "text") or "" for b in blocks)
        g.update(model=_get(resp, "model") or g.model, output=text, usage=_get(resp, "usage"))

    def _gen(kw):
        return generation(name=name, model=kw.get("model"), input=kw.get("messages"),
                          model_parameters=_params(kw), metadata={"provider": "anthropic"}).begin()

    if inspect.iscoroutinefunction(orig):
        async def create(*args, **kw):
            g = _gen(kw)
            try:
                resp = await orig(*args, **kw)
            except BaseException as e:
                g.end(e)
                raise
            _finish(g, resp)
            g.end()
            return resp
    else:
        def create(*args, **kw):
            g = _gen(kw)
            try:
                resp = orig(*args, **kw)
            except BaseException as e:
                g.end(e)
                raise
            _finish(g, resp)
            g.end()
            return resp

    msgs.create = create
    return client
