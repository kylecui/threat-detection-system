import threading

import httpx
import pytest
from pydantic import ValidationError

from app import main
from app.models.schemas import AggregatedAttackData, TrainRequest
from app.serving.engine import _CustomerModelCache
from app.training.pipeline import TrainingPipeline


@pytest.mark.parametrize("customer_id", ["../etc", "/tmp/x", "..", "customer\\other"])
def test_invalid_customer_id_is_rejected_at_every_model_entry(customer_id, tmp_path, sample_attack_data):
    with pytest.raises(ValidationError):
        TrainRequest(customerId=customer_id)
    payload = sample_attack_data.model_dump()
    payload["customerId"] = customer_id
    with pytest.raises(ValidationError):
        AggregatedAttackData.model_validate(payload)
    with pytest.raises(ValueError):
        TrainingPipeline(tier=1, model_dir=str(tmp_path), customer_id=customer_id)
    cache = _CustomerModelCache(tmp_path)
    with pytest.raises(ValueError):
        cache.get_ae_session(customer_id, 1, 0.3)
    with pytest.raises(ValueError):
        cache.get_bigru_session(customer_id, 1)


@pytest.mark.parametrize("customer_id", [None, "", "global", "GLOBAL"])
@pytest.mark.asyncio
async def test_non_super_admin_cannot_train_globally(customer_id):
    transport = httpx.ASGITransport(app=main.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        reply = await client.post("/api/v1/ml/train", json={"customerId": customer_id},
                                 headers={"X-Auth-Roles": "TENANT_ADMIN", "X-Tenant-Id": "42"})
    assert reply.status_code == 403


@pytest.mark.asyncio
async def test_cross_tenant_training_and_inference_check_ownership_off_loop(monkeypatch, sample_attack_data):
    event_loop_thread = threading.get_ident()
    lookups = []

    def owns(_database, customer, tenant, _timeout):
        lookups.append((customer, tenant, threading.get_ident()))
        return False

    monkeypatch.setattr(main, "customer_belongs_to_tenant", owns)
    transport = httpx.ASGITransport(app=main.app)
    headers = {"X-Auth-Roles": "TENANT_ADMIN", "X-Tenant-Id": "42"}
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        train = await client.post("/api/v1/ml/train", headers=headers, json={"customerId": sample_attack_data.customerId})
        detect = await client.post("/api/v1/ml/detect", headers=headers, json=sample_attack_data.model_dump(mode="json"))

    assert train.status_code == detect.status_code == 403
    assert [(customer, tenant) for customer, tenant, _thread in lookups] == [(sample_attack_data.customerId, 42)] * 2
    assert all(thread != event_loop_thread for _customer, _tenant, thread in lookups)


@pytest.mark.asyncio
async def test_customer_cannot_infer_for_a_different_customer(sample_attack_data):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
        reply = await client.post("/api/v1/ml/detect", json=sample_attack_data.model_dump(mode="json"),
                                 headers={"X-Auth-Roles": "CUSTOMER_USER", "X-Customer-Id": "other"})
    assert reply.status_code == 403
