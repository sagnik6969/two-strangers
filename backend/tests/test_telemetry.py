"""Verify structured metric records and content-free diagnostics."""

import json
import logging

from strangers.telemetry import JsonFormatter


def test_metric_record() -> None:
    """Preserve numeric samples and event metadata while omitting arbitrary attributes."""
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
    assert event == {
        "timestamp": record.created,
        "level": record.levelname,
        "service": "strangers.chat",
        "event": "worker_metrics",
        "connections": 4,
    }


def test_plain_operational_event() -> None:
    """A warning without a metric should remain a plain JSON log event."""
    record = logging.makeLogRecord({"name": "strangers.app", "msg": "redis_unavailable"})
    assert json.loads(JsonFormatter().format(record)) == {
        "timestamp": record.created,
        "level": record.levelname,
        "service": "strangers.app",
        "event": "redis_unavailable",
    }
