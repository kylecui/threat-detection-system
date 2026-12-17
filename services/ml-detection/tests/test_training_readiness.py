from datetime import timedelta
from unittest.mock import MagicMock

import httpx
import pytest

from app import main
from app.persistence import training_sample_counts


@pytest.mark.asyncio
async def test_customer_queries_are_isolated_and_customer_id_takes_precedence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counts = {
        (None, None): {1: 28, 2: 0, 3: 4},
        (None, 7): {1: 8, 2: 0, 3: 4},
        ("customer-a", None): {1: 5, 2: 0, 3: 3},
        ("customer-b", None): {1: 3, 2: 0, 3: 1},
        ("__global__", None): {1: 0, 2: 0, 3: 0},
    }
    lookup = MagicMock(side_effect=lambda _, customer, tenant, __: counts[customer, tenant])
    monkeypatch.setattr(main, "_data_readiness_cache", {})
    monkeypatch.setattr(main, "count_training_samples", lookup)
    url = "/api/v1/ml/train/data-readiness"

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test"
    ) as client:
        for params, scope in [
            ({}, (None, None)),
            ({"customer_id": "customer-a", "customerId": "customer-b"}, ("customer-a", None)),
            ({"customerId": "customer-b"}, ("customer-b", None)),
            ({"customerId": "customer-a"}, ("customer-a", None)),
            ({"tenant_id": "7"}, (None, 7)),
            ({"customer_id": "__global__"}, ("__global__", None)),
        ]:
            response = await client.get(url, params=params)
            assert response.status_code == 200
            result = response.json()
            assert result.get("customerId") == scope[0]
            assert result["sampleCounts"] == {str(k): v for k, v in counts[scope].items()}
            assert result["sampleWindowDays"] == 30
            assert result["ready"] is any(counts[scope].values())

        blank = await client.get(url, params={"customer_id": " ", "customerId": "customer-b"})
        assert blank.status_code == 422

    assert [call.args[1:3] for call in lookup.call_args_list] == [
        (None, None), ("customer-a", None), ("customer-b", None), (None, 7), ("__global__", None)
    ]


@pytest.mark.parametrize(
    ("customer", "tenant", "predicate", "bindings"),
    [
        ("customer-a", None, "customer_id = %s", ["customer-a"]),
        (None, 7, "customer_id IN (SELECT customer_id FROM customers WHERE tenant_id = %s)", [7]),
        (None, None, None, []),
    ],
)
def test_sample_count_uses_partition_key_and_bound_scope(
    monkeypatch: pytest.MonkeyPatch,
    customer: str | None,
    tenant: int | None,
    predicate: str | None,
    bindings: list[object],
) -> None:
    connect = MagicMock()
    monkeypatch.setattr(training_sample_counts.psycopg2, "connect", connect)
    connection = connect.return_value
    cursor = connection.cursor.return_value.__enter__.return_value
    cursor.fetchall.return_value = [(1, 5), (3, 3)]

    counts = training_sample_counts.count_training_samples("postgresql://fixture", customer, tenant, 1500)

    assert counts == {1: 5, 2: 0, 3: 3}
    sql, params = cursor.execute.call_args.args
    assert "assessment_time >= %s" in sql and "assessment_time < %s" in sql
    assert params[1] - params[0] == timedelta(days=30)
    assert params[2:] == bindings
    if predicate is None:
        assert "customer_id" not in sql
    else:
        assert predicate in sql
    connect.assert_called_once_with(
        "postgresql://fixture", connect_timeout=2, options="-c statement_timeout=1500"
    )
    connection.close.assert_called_once()
