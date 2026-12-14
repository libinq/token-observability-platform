"""客户端隐私管线：Prompt 采集开关、采样、脱敏（与服务端规则一致，服务端还会再复核一次）。"""
import hashlib
import re
from typing import Any

RULES = {
    "phone": (re.compile(r"(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)"), "[手机号]"),
    "email": (re.compile(r"[\w.+-]+@[\w-]+(\.[\w-]+)+"), "[邮箱]"),
    "idcard": (re.compile(r"(?<!\d)\d{17}[\dXx](?!\d)"), "[身份证]"),
    "apikey": (re.compile(r"\b(sk|pk|ak)-[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}"), "[API Key]"),
}


def redact_text(s: str, redact: dict) -> str:
    for k, (rx, rep) in RULES.items():
        if redact.get(k):
            s = rx.sub(rep, s)
    return s


def redact_deep(v: Any, redact: dict, depth: int = 0) -> Any:
    if v is None or depth > 12:
        return v
    if isinstance(v, str):
        return redact_text(v, redact)
    if isinstance(v, (list, tuple)):
        return [redact_deep(x, redact, depth + 1) for x in v]
    if isinstance(v, dict):
        return {k: redact_deep(x, redact, depth + 1) for k, x in v.items()}
    return v


def content_policy(cfg: dict, trace_id: str) -> str:
    """返回 keep / sampled_out / off。按 trace id 哈希采样，与服务端算法一致，保证同一 trace 结果稳定。"""
    if not cfg.get("prompt_capture"):
        return "off"
    h = int.from_bytes(hashlib.md5(str(trace_id).encode()).digest()[:4], "big") % 100
    return "keep" if h < cfg.get("prompt_sample_rate", 100) else "sampled_out"


def apply(cfg: dict, trace_id: str, value: Any) -> Any:
    if value is None:
        return None
    if content_policy(cfg, trace_id) != "keep":
        return None
    return redact_deep(to_jsonable(value), cfg.get("redact") or {})


def to_jsonable(v: Any, depth: int = 0) -> Any:
    if depth > 8:
        return str(v)
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    if isinstance(v, dict):
        return {str(k): to_jsonable(x, depth + 1) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [to_jsonable(x, depth + 1) for x in v]
    for attr in ("model_dump", "dict", "to_dict"):
        fn = getattr(v, attr, None)
        if callable(fn):
            try:
                return to_jsonable(fn(), depth + 1)
            except Exception:
                pass
    if hasattr(v, "__dict__"):
        return {k: to_jsonable(x, depth + 1) for k, x in vars(v).items() if not k.startswith("_")}
    return str(v)
