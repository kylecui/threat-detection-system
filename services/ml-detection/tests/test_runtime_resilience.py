import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app import main
from app.kafka import consumer as kafka
from app.serving import engine as serving


@pytest.mark.asyncio
async def test_consumer_continues_after_malformed_message_and_output_failures(monkeypatch, sample_attack_data, tmp_path):
    ready = asyncio.Event()
    disconnect = asyncio.Event()
    raw_message = sample_attack_data.model_dump_json().encode()
    transport = SimpleNamespace(start=AsyncMock(), stop=AsyncMock())

    class FakeConsumer:
        start = transport.start
        stop = transport.stop

        def __init__(self, *args, value_deserializer, **kwargs):
            self.deserialize = value_deserializer

        async def __aiter__(self):
            for offset, payload in enumerate((b"{", b"\xff", raw_message, raw_message, raw_message)):
                yield SimpleNamespace(value=self.deserialize(payload), topic="aggregates", offset=offset)
            ready.set()
            await disconnect.wait()
            raise RuntimeError("iterator disconnected")

    monkeypatch.setattr(kafka, "AIOKafkaConsumer", FakeConsumer)
    producer = SimpleNamespace(publish=AsyncMock(side_effect=[RuntimeError("publish failed"), None, None]))
    writer = SimpleNamespace(write=AsyncMock(side_effect=[RuntimeError("write failed"), None]))
    consumer = kafka.MlDetectionConsumer(
        "localhost:9092",
        "aggregates",
        "test",
        producer,
        main.state.extractor,
        serving.InferenceEngine(str(tmp_path)),
        db_writer=writer,
    )
    await consumer.start()
    task = consumer._running_task
    try:
        await asyncio.wait_for(ready.wait(), timeout=2)
        assert consumer.connected
        assert producer.publish.await_count == 3
        assert writer.write.await_count == 2

        disconnect.set()
        await asyncio.wait_for(task, timeout=2)
        assert not consumer.connected
    finally:
        await consumer.stop()
    transport.stop.assert_awaited_once()


@pytest.mark.asyncio
async def test_detect_runs_inference_off_the_event_loop(monkeypatch, sample_attack_data, tmp_path):
    engine = serving.InferenceEngine(str(tmp_path))
    inference_threads = []

    def predict(features, tier, customer_id):
        inference_threads.append(threading.get_ident())
        assert tier == sample_attack_data.tier
        assert customer_id == sample_attack_data.customerId
        return features + 1.0, 0.3

    monkeypatch.setattr(engine, "predict", predict)
    monkeypatch.setattr(engine, "is_model_loaded", lambda tier: tier == sample_attack_data.tier)
    monkeypatch.setattr(main.state, "engine", engine)
    loop_thread = threading.get_ident()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
        response = await client.post("/api/v1/ml/detect", json=sample_attack_data.model_dump(mode="json"))

    assert response.status_code == 200
    result = response.json()
    assert result["customerId"] == sample_attack_data.customerId
    assert result["modelVersion"] == f"autoencoder_v1_tier{sample_attack_data.tier}"
    assert result["reconstructionError"] == pytest.approx(1.0)
    assert len(inference_threads) == 1
    assert inference_threads[0] != loop_thread


@pytest.mark.parametrize(
    ("filename", "getter", "args", "metadata", "expected"),
    [
        ("autoencoder_v1_tier1.onnx", "get_ae_session", ("customer-a", 1, 0.3), {"threshold": "0.4"}, 0.4),
        ("bigru_v1_tier1.onnx", "get_bigru_session", ("customer-a", 1), {"optimal_alpha": "0.7"}, 0.7),
    ],
)
def test_invalidation_waits_for_concurrent_cold_load(monkeypatch, tmp_path, filename, getter, args, metadata, expected):
    directory = tmp_path / "customer-a"
    directory.mkdir()
    (directory / filename).touch()
    loading = threading.Event()
    release_load = threading.Event()
    invalidating = threading.Event()

    def load(*args, **kwargs):
        loading.set()
        assert release_load.wait(timeout=5)
        return SimpleNamespace(get_modelmeta=lambda: SimpleNamespace(custom_metadata_map=metadata))

    monkeypatch.setattr(serving.ort, "InferenceSession", load)
    cache = serving._CustomerModelCache(tmp_path)
    get_session = getattr(cache, getter)

    def invalidate():
        invalidating.set()
        cache.invalidate("customer-a")

    with ThreadPoolExecutor(max_workers=2) as executor:
        pending_load = executor.submit(get_session, *args)
        try:
            assert loading.wait(timeout=2)
            pending_invalidation = executor.submit(invalidate)
            assert invalidating.wait(timeout=2)
            with pytest.raises(TimeoutError):
                pending_invalidation.result(timeout=0.2)
        finally:
            release_load.set()

        old_session, score = pending_load.result(timeout=2)
        assert score == expected
        pending_invalidation.result(timeout=2)

    new_session, score = get_session(*args)
    assert new_session is not old_session
    assert score == expected
