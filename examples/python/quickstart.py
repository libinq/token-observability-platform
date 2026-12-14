"""lnv-token SDK 快速示例：模拟一个带检索、工具调用与两次 LLM 调用的 Agent，并上报到观测平台。

运行：
    pip install ./sdk/python
    set AGENT_KEY=sk-lnv-...            (PowerShell: $env:AGENT_KEY="sk-lnv-...")
    set LNV_TOKEN_HOST=http://localhost:8080
    python examples/python/quickstart.py
"""
import os
import random
import time

from lnv_token import generation, init, observe, span, tag, flush

init(agent_key=os.environ["AGENT_KEY"], host=os.environ.get("LNV_TOKEN_HOST", "http://localhost:8080"))


@observe(kind="retriever")
def search_kb(query: str):
    time.sleep(0.05)
    return ["文档片段 A", "文档片段 B"]


def call_llm(name: str, prompt: str, model: str = "gpt-4o"):
    # 方式 B：手动上报 generation（自研调用 / 私有模型）
    with generation(name=name, model=model, input=[{"role": "user", "content": prompt}]) as g:
        time.sleep(0.2)
        g.first_token()                       # 首 token 到达（用于 TTFT）
        time.sleep(0.3)
        text = f"[{name}] 已完成：{prompt[:20]}…"
        g.update(output=text, usage={"input": random.randint(800, 3000), "output": random.randint(100, 600)})
        return text


@observe(scenario="meeting_summary")
def run(task_id: str, user_id: str, transcript: str):
    tag(user_id=user_id, session_id=task_id)
    plan = call_llm("任务规划", f"为以下会议生成纪要计划：{transcript}")
    docs = search_kb(transcript)
    with span("MCP · 日程系统.query_events", kind="mcp", input={"date": "today"}):
        time.sleep(0.08)
    return call_llm("生成纪要", f"{plan}\n参考：{docs}\n联系人手机 139 8765 4321")


if __name__ == "__main__":
    print(run("task-001", "u10231", "今天 10:00 项目周会，讨论 Q1 里程碑"))
    ok = flush()
    print("上报完成" if ok else "上报失败，事件已保留在本地缓冲")
