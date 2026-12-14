"""用【官方 Langfuse Python SDK】直接上报到本平台（无需改代码，只改环境变量）。

    pip install langfuse
    LANGFUSE_HOST=http://localhost:8080          # 或 LANGFUSE_BASE_URL
    LANGFUSE_PUBLIC_KEY=pk-lnv-...               # 平台签发（门户「平台管理」或注册时获取）
    LANGFUSE_SECRET_KEY=sk-lnv-...               # = AGENT_KEY
    python examples/python/official_langfuse_sdk.py

Langfuse Python SDK v3+ 走 OTLP（/api/public/otel/v1/traces），v2 走 /api/public/ingestion，本平台均已兼容。
"""
import time

from langfuse import get_client, observe, propagate_attributes

langfuse = get_client()


@observe(as_type="retriever")
def retrieve(q: str):
    time.sleep(0.05)
    return ["条款 7.2", "条款 7.3"]


@observe()
def review(contract: str):
    with propagate_attributes(user_id="u13377", session_id="s_official_demo", metadata={"scenario": "条款审查"}):
        docs = retrieve(contract)
        with langfuse.start_as_current_observation(name="风险研判", as_type="generation", model="claude-sonnet",
                                                   input=[{"role": "user", "content": contract}]) as g:
            time.sleep(0.3)
            g.update(output="风险等级：中。违约金上限缺失…", usage_details={"input": 3200, "output": 410})
        return docs


if __name__ == "__main__":
    print(review("审查附件采购合同第 7 条违约责任条款"))
    langfuse.flush()
    print("已上报，打开门户「调用明细」查看")
