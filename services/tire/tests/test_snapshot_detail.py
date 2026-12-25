import asyncio

import httpx

from app import api
from storage.result_store import result_store


def test_snapshot_detail_returns_full_json_for_owner_and_forbids_others(monkeypatch):
    snapshot = {
        "id": 18,
        "user_id": 7,
        "api_key_type": "personal",
        "verdict_json": {"risk_score": 0.4},
        "raw_sources": [{"source_name": "example"}],
    }
    monkeypatch.setattr(
        result_store, "get_snapshot_by_id", lambda snapshot_id: snapshot if snapshot_id == 18 else None
    )
    monkeypatch.setattr(
        api, "get_current_user", lambda request: {"id": int(request.headers["x-test-user"])}
    )

    async def fetch_responses():
        transport = httpx.ASGITransport(app=api.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            allowed = await client.get("/api/v1/results/snapshot/18", headers={"x-test-user": "7"})
            denied = await client.get("/api/v1/results/snapshot/18", headers={"x-test-user": "8"})
        return allowed, denied

    allowed, denied = asyncio.run(fetch_responses())
    assert allowed.status_code == 200
    assert allowed.json() == {
        "id": 18,
        "userId": 7,
        "apiKeyType": "personal",
        "verdictJson": {"riskScore": 0.4},
        "rawSources": [{"sourceName": "example"}],
    }
    assert denied.status_code == 403
    assert denied.json() == {"detail": "Access denied"}
