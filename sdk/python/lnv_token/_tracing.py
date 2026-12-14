"""开发者 API：init / observe / tag / trace / span / generation，基于 contextvars 做上下文传播。"""
import functools
import inspect
import logging
import os
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

from . import _privacy
from ._client import Client, now_iso

log = logging.getLogger("lnv_token")

_client: Optional[Client] = None
_trace: ContextVar[Optional["Trace"]] = ContextVar("lnv_token_trace", default=None)
_obs: ContextVar[Optional[str]] = ContextVar("lnv_token_obs", default=None)
_parent: ContextVar[Optional[Dict[str, str]]] = ContextVar("lnv_token_parent", default=None)


def init(agent_key: Optional[str] = None, host: Optional[str] = None, **kwargs: Any) -> Client:
    """初始化：用 Agent Key 换取平台身份并拉取远程配置。

    agent_key 默认读取环境变量 AGENT_KEY（兼容 LANGFUSE_SECRET_KEY）；
    host 默认读取 LNV_TOKEN_HOST（兼容 LANGFUSE_HOST / LANGFUSE_BASE_URL），缺省 http://localhost:8080。
    """
    global _client
    agent_key = agent_key or os.environ.get("AGENT_KEY") or os.environ.get("LANGFUSE_SECRET_KEY")
    host = host or os.environ.get("LNV_TOKEN_HOST") or os.environ.get("LANGFUSE_HOST") or os.environ.get("LANGFUSE_BASE_URL") or "http://localhost:8080"
    if _client is not None:
        _client.shutdown()
    _client = Client(agent_key, host, **kwargs)
    return _client


def get_client() -> Optional[Client]:
    return _client


def _c() -> Optional[Client]:
    if _client is None:
        log.debug("lnv_token: 未调用 init()，事件不会上报")
    return _client


def _cfg() -> dict:
    return _client.config if _client else {"prompt_capture": False}


def _content(trace_id: str, value: Any) -> Any:
    return _privacy.apply(_cfg(), trace_id, value)


def _iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def current_trace_id() -> Optional[str]:
    t = _trace.get()
    return t.id if t else None


# =====================================================================
# Trace
# =====================================================================
class Trace:
    """一次端到端调用。Agent / Owner / 组织由平台按 Key 注入，SDK 侧无法改写。"""

    def __init__(self, name: Optional[str] = None, *, scenario: Optional[str] = None, user_id: Optional[str] = None,
                 session_id: Optional[str] = None, metadata: Optional[dict] = None, tags: Optional[List[str]] = None,
                 input: Any = None, id: Optional[str] = None):
        self.id = id or uuid.uuid4().hex
        self.name = name
        self.scenario = scenario
        self.user_id = user_id
        self.session_id = session_id
        self.metadata = dict(metadata or {})
        self.tags = list(tags or [])
        self.input = input
        self.output = None
        self.start = _now()
        self._tokens: List[Any] = []
        parent = _parent.get()
        if parent:
            self.metadata.setdefault("parent_trace_id", parent.get("trace_id"))
            self.metadata.setdefault("parent_agent_id", parent.get("agent_id"))

    def _body(self, final: bool = False) -> dict:
        meta = dict(self.metadata)
        if self.scenario:
            meta["scenario"] = self.scenario
        tags = list(self.tags)
        if self.scenario and f"scenario:{self.scenario}" not in tags:
            tags.append(f"scenario:{self.scenario}")
        c = _client
        return {
            "id": self.id, "name": self.name, "timestamp": _iso(self.start), "userId": self.user_id, "sessionId": self.session_id,
            "metadata": meta or None, "tags": tags or None, "input": _content(self.id, self.input),
            "output": _content(self.id, self.output) if final else None, "endTime": now_iso() if final else None,
            "release": c.release if c else None, "environment": c.environment if c else None,
        }

    def update(self, *, name: Optional[str] = None, scenario: Optional[str] = None, user_id: Optional[str] = None,
               session_id: Optional[str] = None, metadata: Optional[dict] = None, tags: Optional[List[str]] = None,
               input: Any = None, output: Any = None) -> "Trace":
        if name is not None: self.name = name
        if scenario is not None: self.scenario = scenario
        if user_id is not None: self.user_id = str(user_id)
        if session_id is not None: self.session_id = str(session_id)
        if metadata: self.metadata.update(metadata)
        if tags: self.tags.extend(t for t in tags if t not in self.tags)
        if input is not None: self.input = input
        if output is not None: self.output = output
        c = _c()
        if c:
            c.enqueue("trace-create", self._body())
        return self

    def __enter__(self) -> "Trace":
        self._tokens = [_trace.set(self), _obs.set(None)]
        c = _c()
        if c:
            c.enqueue("trace-create", self._body())
        return self

    def __exit__(self, et, ev, tb) -> None:
        c = _c()
        if c:
            c.enqueue("trace-create", self._body(final=True))
            if et is not None:
                c.enqueue("event-create", {"id": uuid.uuid4().hex, "traceId": self.id, "name": "exception", "startTime": now_iso(),
                                           "level": "ERROR", "statusMessage": f"{et.__name__}: {ev}"[:500], "metadata": {"kind": "tool"}})
        _obs.reset(self._tokens[1])
        _trace.reset(self._tokens[0])

    async def __aenter__(self) -> "Trace":
        return self.__enter__()

    async def __aexit__(self, et, ev, tb) -> None:
        self.__exit__(et, ev, tb)


def trace(name: Optional[str] = None, **kwargs: Any) -> Trace:
    """显式创建 Trace（上下文管理器）：with trace("run", scenario="x", user_id="u1"): ..."""
    return Trace(name, **kwargs)


def tag(user_id: Optional[str] = None, session_id: Optional[str] = None, *, scenario: Optional[str] = None,
        tags: Optional[List[str]] = None, **metadata: Any) -> None:
    """为当前 Trace 补充调用方维度（用户、会话、场景、自定义标签）。"""
    t = _trace.get()
    if t is None:
        log.warning("lnv_token.tag() 需要在 @observe / trace() 内调用")
        return
    t.update(user_id=user_id, session_id=session_id, scenario=scenario, tags=tags, metadata=metadata or None)


# =====================================================================
# Observation：span / generation
# =====================================================================
def _norm_usage(u: Any) -> Optional[dict]:
    if u is None:
        return None
    if not isinstance(u, dict):
        u = _privacy.to_jsonable(u)
        if not isinstance(u, dict):
            return None
    inp = u.get("input", u.get("prompt_tokens", u.get("input_tokens", u.get("promptTokens"))))
    out = u.get("output", u.get("completion_tokens", u.get("output_tokens", u.get("completionTokens"))))
    res = {}
    if inp is not None: res["input"] = int(inp)
    if out is not None: res["output"] = int(out)
    for k in ("cache_read_input_tokens", "cache_creation_input_tokens"):
        if isinstance(u.get(k), int):
            res["input_" + k.replace("_input_tokens", "")] = u[k]
    return res or None


class Observation:
    _type = "span"

    def __init__(self, name: str, *, kind: Optional[str] = None, input: Any = None, metadata: Optional[dict] = None,
                 model: Optional[str] = None, model_parameters: Optional[dict] = None):
        self.id = uuid.uuid4().hex
        self.name = name
        self.kind = kind
        self.input = input
        self.output = None
        self.metadata = dict(metadata or {})
        self.model = model
        self.model_parameters = model_parameters
        self.usage: Optional[dict] = None
        self.level: Optional[str] = None
        self.status_message: Optional[str] = None
        self.completion_start: Optional[datetime] = None
        self.start: Optional[datetime] = None
        self._auto_trace: Optional[Trace] = None
        self._tok = None
        self._ended = False

    # -- 生命周期 --
    def begin(self) -> "Observation":
        if _trace.get() is None:  # 无活动 Trace 时自动建一个
            self._auto_trace = Trace(self.name, scenario=self.metadata.get("scenario"))
            self._auto_trace.__enter__()
        self.trace_id = _trace.get().id
        self.parent_id = _obs.get()
        self.start = _now()
        self._tok = _obs.set(self.id)
        return self

    def end(self, error: Optional[BaseException] = None) -> None:
        if self._ended:
            return
        self._ended = True
        if error is not None:
            self.level = "ERROR"
            self.status_message = f"{type(error).__name__}: {error}"[:500]
        meta = dict(self.metadata)
        if self.kind:
            meta["kind"] = self.kind
        body = {
            "id": self.id, "traceId": self.trace_id, "parentObservationId": self.parent_id, "name": self.name,
            "startTime": _iso(self.start), "endTime": now_iso(), "metadata": meta or None,
            "input": _content(self.trace_id, self.input), "output": _content(self.trace_id, self.output),
            "level": self.level, "statusMessage": self.status_message,
        }
        if self._type == "generation":
            body.update({"model": self.model, "modelParameters": self.model_parameters, "usageDetails": self.usage,
                         "completionStartTime": _iso(self.completion_start)})
        c = _c()
        if c:
            c.enqueue(f"{self._type}-create", body)
        try:
            if self._tok is not None:
                _obs.reset(self._tok)
        except ValueError:  # 在其他上下文结束（如流式输出），忽略
            pass
        if self._auto_trace is not None:
            if self.output is not None and self._auto_trace.output is None:
                self._auto_trace.output = self.output
            self._auto_trace.__exit__(None, None, None)

    def update(self, *, output: Any = None, usage: Any = None, model: Optional[str] = None, metadata: Optional[dict] = None,
               level: Optional[str] = None, status_message: Optional[str] = None, input: Any = None,
               completion_start_time: Optional[datetime] = None) -> "Observation":
        if output is not None: self.output = output
        if input is not None: self.input = input
        if usage is not None: self.usage = _norm_usage(usage)
        if model is not None: self.model = model
        if metadata: self.metadata.update(metadata)
        if level is not None: self.level = level
        if status_message is not None: self.status_message = status_message
        if completion_start_time is not None: self.completion_start = completion_start_time
        return self

    def first_token(self) -> None:
        """流式输出时在收到首个 token 时调用，用于计算 TTFT。"""
        if self.completion_start is None:
            self.completion_start = _now()

    def __enter__(self):
        return self.begin()

    def __exit__(self, et, ev, tb):
        self.end(ev if et is not None else None)

    async def __aenter__(self):
        return self.begin()

    async def __aexit__(self, et, ev, tb):
        self.end(ev if et is not None else None)


class Span(Observation):
    _type = "span"


class Generation(Observation):
    _type = "generation"


def span(name: str, *, kind: str = "tool", input: Any = None, metadata: Optional[dict] = None) -> Span:
    """工具 / MCP / 检索等非 LLM 步骤：kind ∈ task | tool | mcp | retriever | agent"""
    return Span(name, kind=kind, input=input, metadata=metadata)


def generation(name: str = "generation", *, model: Optional[str] = None, input: Any = None, metadata: Optional[dict] = None,
               model_parameters: Optional[dict] = None) -> Generation:
    """LLM 调用（手动上报）：with generation(name=..., model=...) as g: g.update(usage={"input":..,"output":..})"""
    return Generation(name, model=model, input=input, metadata=metadata, model_parameters=model_parameters)


# =====================================================================
# @observe
# =====================================================================
def observe(func: Optional[Callable] = None, *, name: Optional[str] = None, scenario: Optional[str] = None,
            kind: Optional[str] = None, capture_input: bool = True, capture_output: bool = True):
    """装饰器：最外层调用创建 Trace，嵌套调用创建 Span（task/tool…）。支持同步与 async 函数。"""

    def deco(fn: Callable):
        obs_name = name or fn.__name__

        def _input(args, kwargs):
            if not capture_input:
                return None
            return {"args": list(args), "kwargs": kwargs} if (args or kwargs) else None

        def _enter(args, kwargs):
            if _trace.get() is None:
                t = Trace(obs_name, scenario=scenario, input=_input(args, kwargs))
                t.__enter__()
                return t
            if scenario:
                _trace.get().update(scenario=scenario)
            s = Span(obs_name, kind=kind or "task", input=_input(args, kwargs))
            s.begin()
            return s

        def _exit(h, result, err):
            if capture_output and err is None:
                h.output = result
            if isinstance(h, Trace):
                h.__exit__(type(err) if err else None, err, None)
            else:
                h.end(err)

        if inspect.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def awrapper(*args, **kwargs):
                h = _enter(args, kwargs)
                try:
                    r = await fn(*args, **kwargs)
                except BaseException as e:
                    _exit(h, None, e)
                    raise
                _exit(h, r, None)
                return r
            return awrapper

        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            h = _enter(args, kwargs)
            try:
                r = fn(*args, **kwargs)
            except BaseException as e:
                _exit(h, None, e)
                raise
            _exit(h, r, None)
            return r
        return wrapper

    return deco(func) if callable(func) else deco


# =====================================================================
# 跨 Agent 上下文传播
# =====================================================================
def inject_headers(headers: Optional[dict] = None) -> dict:
    """调用下游 Agent 时注入 W3C traceparent 与平台扩展头。"""
    h = dict(headers or {})
    t = _trace.get()
    if t:
        span_id = (_obs.get() or uuid.uuid4().hex)[:16]
        h["traceparent"] = f"00-{t.id[:32].ljust(32, '0')}-{span_id}-01"
        h["x-lnv-parent-trace"] = t.id
        if _client and _client.identity.get("agent_id"):
            h["x-lnv-parent-agent"] = _client.identity["agent_id"]
    return h


class continue_trace:
    """下游 Agent 收到请求后：with continue_trace(request.headers): ... 新 Trace 会记录 parent_trace_id。"""

    def __init__(self, headers: Any):
        get = (lambda k: headers.get(k) or headers.get(k.title())) if hasattr(headers, "get") else (lambda k: None)
        tid = get("x-lnv-parent-trace")
        tp = get("traceparent")
        if not tid and tp and len(tp.split("-")) >= 3:
            tid = tp.split("-")[1]
        self.parent = {"trace_id": tid, "agent_id": get("x-lnv-parent-agent")} if tid else None
        self._tok = None

    def __enter__(self):
        self._tok = _parent.set(self.parent)
        return self

    def __exit__(self, *a):
        _parent.reset(self._tok)


def flush(timeout: Optional[float] = None) -> bool:
    return _client.flush(timeout) if _client else True


def shutdown() -> None:
    if _client:
        _client.shutdown()
