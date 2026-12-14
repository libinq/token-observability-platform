"""Client：Key 鉴权 + 远程配置 + 异步批量导出（Langfuse Ingestion 协议）+ 失败重试 + 本地缓冲落盘。"""
import atexit
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from . import __version__

log = logging.getLogger("lnv_token")

DEFAULT_CONFIG = {
    "prompt_capture": False,  # 拉不到远程配置时最保守：不采 Prompt
    "prompt_sample_rate": 0,
    "redact": {"phone": True, "email": True, "idcard": True, "apikey": True},
    "refresh_interval_s": 60,
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Client:
    def __init__(
        self,
        agent_key: str,
        host: str = "http://localhost:8080",
        *,
        public_key: Optional[str] = None,
        flush_interval: float = 2.0,
        batch_size: int = 50,
        max_buffer: int = 10000,
        timeout: float = 5.0,
        enabled: bool = True,
        spool_dir: Optional[str] = None,
        release: Optional[str] = None,
        environment: Optional[str] = None,
    ):
        if not agent_key:
            raise ValueError("agent_key 不能为空：请设置环境变量 AGENT_KEY 或调用 init(agent_key=...)")
        self.agent_key = agent_key
        self.public_key = public_key
        self.host = host.rstrip("/")
        self.flush_interval = flush_interval
        self.batch_size = batch_size
        self.timeout = timeout
        self.enabled = enabled
        self.release = release
        self.environment = environment
        self.config: Dict[str, Any] = dict(DEFAULT_CONFIG)
        self.identity: Dict[str, Any] = {}
        self._buf: deque = deque(maxlen=max_buffer)
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._last_cfg = 0.0
        self.stats = {"sent": 0, "failed_attempts": 0, "dropped": 0}
        self.spool_file = os.path.join(spool_dir or os.path.join(os.path.expanduser("~"), ".lnv_token", "spool"),
                                       f"{(agent_key[-12:] or 'default')}.jsonl")
        if not enabled:
            return
        self.refresh_config()
        self._load_spool()
        self._thread = threading.Thread(target=self._run, name="lnv-token-exporter", daemon=True)
        self._thread.start()
        atexit.register(self.shutdown)

    # ---------------- HTTP ----------------
    def _request(self, method: str, path: str, body: Any = None) -> Any:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        req = urllib.request.Request(self.host + path, data=data, method=method)
        req.add_header("Authorization", "Bearer " + self.agent_key)
        req.add_header("Content-Type", "application/json")
        req.add_header("X-Lnv-Sdk", f"lnv-token-sdk-python/{__version__}")
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}

    def refresh_config(self) -> bool:
        """用 Key 换取平台身份，并拉取远程配置（采样率、脱敏规则、Prompt 开关）。"""
        try:
            cfg = self._request("GET", "/api/public/lnv/config")
            self.identity = {k: cfg.get(k) for k in ("agent_id", "agent_name", "owner", "org")}
            self.public_key = cfg.get("public_key") or self.public_key
            self.config = {**DEFAULT_CONFIG, **cfg}
            self._last_cfg = time.time()
            log.debug("lnv_token: remote config %s", self.config)
            return True
        except urllib.error.HTTPError as e:
            if e.code == 401:
                log.error("lnv_token: AGENT_KEY 鉴权失败（401），请检查 Key 与 host=%s", self.host)
            else:
                log.warning("lnv_token: 拉取远程配置失败 HTTP %s，使用保守默认配置", e.code)
        except Exception as e:  # 平台不可达不影响业务
            log.warning("lnv_token: 平台不可达（%s），使用保守默认配置，事件将缓冲后补传", e)
        self._last_cfg = time.time()
        return False

    # ---------------- 事件队列 ----------------
    def enqueue(self, type_: str, body: Dict[str, Any]) -> None:
        if not self.enabled:
            return
        body = {k: v for k, v in body.items() if v is not None}
        ev = {"id": uuid.uuid4().hex, "type": type_, "timestamp": now_iso(), "body": body}
        with self._lock:
            if len(self._buf) == self._buf.maxlen:
                self.stats["dropped"] += 1
            self._buf.append(ev)
            n = len(self._buf)
        if n >= self.batch_size:
            self._wake.set()

    def _take(self, n: int) -> List[dict]:
        with self._lock:
            return [self._buf.popleft() for _ in range(min(n, len(self._buf)))]

    def _put_back(self, events: List[dict]) -> None:
        with self._lock:
            for ev in reversed(events):
                self._buf.appendleft(ev)

    def _send(self, events: List[dict]) -> bool:
        payload = {"batch": events, "metadata": {"sdk_name": "lnv-token-sdk-python", "sdk_version": __version__,
                                                 "public_key": self.public_key}}
        try:
            res = self._request("POST", "/api/public/ingestion", payload)
            errs = res.get("errors") or []
            if errs:
                log.warning("lnv_token: %d 个事件被拒绝：%s", len(errs), errs[:3])
            self.stats["sent"] += len(events) - len(errs)
            return True
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 413):  # 不可重试
                log.error("lnv_token: 上报被拒绝 HTTP %s，丢弃 %d 个事件", e.code, len(events))
                self.stats["dropped"] += len(events)
                return True
            log.warning("lnv_token: 上报失败 HTTP %s，稍后重试", e.code)
        except Exception as e:
            log.warning("lnv_token: 上报失败（%s），事件保留在本地缓冲，稍后重试", e)
        self.stats["failed_attempts"] += 1
        return False

    def flush(self, timeout: Optional[float] = None) -> bool:
        """同步发送缓冲区中的全部事件。返回是否全部发送成功。"""
        deadline = time.time() + (timeout if timeout is not None else 30)
        while time.time() < deadline:
            batch = self._take(self.batch_size)
            if not batch:
                return True
            if not self._send(batch):
                self._put_back(batch)
                return False
        return not self._buf

    def _run(self) -> None:
        backoff = 0.0
        while not self._stop.is_set():
            self._wake.wait(self.flush_interval + backoff)
            self._wake.clear()
            if self._stop.is_set():
                break
            if time.time() - self._last_cfg > float(self.config.get("refresh_interval_s") or 60):
                self.refresh_config()
            ok = self.flush(timeout=10)
            backoff = 0.0 if ok else min(60.0, (backoff or 1.0) * 2)

    # ---------------- 本地落盘（进程退出时平台不可达） ----------------
    def _load_spool(self) -> None:
        try:
            if os.path.exists(self.spool_file):
                with open(self.spool_file, encoding="utf-8") as f:
                    events = [json.loads(line) for line in f if line.strip()]
                os.remove(self.spool_file)
                with self._lock:
                    self._buf.extendleft(reversed(events))
                if events:
                    log.info("lnv_token: 从本地缓冲恢复 %d 个事件待补传", len(events))
        except Exception as e:
            log.warning("lnv_token: 读取本地缓冲失败：%s", e)

    def _spill(self) -> None:
        with self._lock:
            events = list(self._buf)
            self._buf.clear()
        if not events:
            return
        try:
            os.makedirs(os.path.dirname(self.spool_file), exist_ok=True)
            with open(self.spool_file, "a", encoding="utf-8") as f:
                for ev in events:
                    f.write(json.dumps(ev, ensure_ascii=False) + "\n")
            log.warning("lnv_token: 平台不可达，%d 个事件已落盘 %s，下次启动补传", len(events), self.spool_file)
        except Exception as e:
            log.error("lnv_token: 落盘失败，丢弃 %d 个事件：%s", len(events), e)

    def shutdown(self) -> None:
        if self._stop.is_set() or not self.enabled:
            return
        self._stop.set()
        self._wake.set()
        t = getattr(self, "_thread", None)
        if t and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=5)
        if not self.flush(timeout=5):
            self._spill()
