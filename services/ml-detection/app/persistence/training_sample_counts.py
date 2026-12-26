from contextlib import closing
from datetime import datetime, timedelta, timezone

import psycopg2


SAMPLE_WINDOW_DAYS = 30


def customer_belongs_to_tenant(database_url: str, customer_id: str, tenant_id: int, timeout_ms: int) -> bool:
    with closing(psycopg2.connect(
        database_url,
        connect_timeout=2,
        options=f"-c statement_timeout={timeout_ms}",
    )) as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT EXISTS (SELECT 1 FROM customers WHERE customer_id = %s AND tenant_id = %s)",
                (customer_id, tenant_id),
            )
            return bool(cursor.fetchone()[0])


def count_training_samples(
    database_url: str,
    customer_id: str | None,
    tenant_id: int | None,
    statement_timeout_ms: int,
) -> dict[int, int]:
    """Count recent samples by tier without reading feature vectors."""
    window_end = datetime.now(timezone.utc)
    predicates = [
        "assessment_time >= %s",
        "assessment_time < %s",
        "detection_tier IN (1, 2, 3)",
    ]
    params: list[object] = [window_end - timedelta(days=SAMPLE_WINDOW_DAYS), window_end]
    if customer_id is not None:
        predicates.append("customer_id = %s")
        params.append(customer_id)
    elif tenant_id is not None:
        predicates.append("customer_id IN (SELECT customer_id FROM customers WHERE tenant_id = %s)")
        params.append(tenant_id)

    with closing(psycopg2.connect(
        database_url,
        connect_timeout=2,
        options=f"-c statement_timeout={statement_timeout_ms}",
    )) as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                SELECT detection_tier, COUNT(*)::bigint
                FROM threat_assessments
                WHERE {" AND ".join(predicates)}
                GROUP BY detection_tier
                """,
                params,
            )
            counts = {1: 0, 2: 0, 3: 0}
            counts.update(cursor.fetchall())
            return counts
