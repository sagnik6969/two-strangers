"""Verify CloudWatch metric records and content-free diagnostics."""

import json
import logging

from strangers.telemetry import JsonFormatter


def test_cloudwatch_record() -> None:
    """Emit numeric samples with a service dimension and omit arbitrary log attributes."""
    record = logging.makeLogRecord(
        {
            "name": "strangers.chat",
            "msg": "worker_metrics",
            "metrics": {"connections": 4},
            "text": "private message",
        }
    )
    line = JsonFormatter().format(record)
    assert "private message" not in line
    event = json.loads(line)
    assert event["service"] == "strangers.chat"
    assert event["connections"] == 4
    assert event["_aws"]["Timestamp"] == int(record.created * 1000)
    assert event["_aws"]["CloudWatchMetrics"] == [
        {
            "Namespace": "2Strangers",
            "Dimensions": [["service"]],
            "Metrics": [{"Name": "connections", "Unit": "Count"}],
        }
    ]


def test_plain_operational_event() -> None:
    """A warning without a metric should remain a plain JSON log event."""
    record = logging.makeLogRecord({"name": "strangers.app", "msg": "redis_unavailable"})
    assert "_aws" not in json.loads(JsonFormatter().format(record))
