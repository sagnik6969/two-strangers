"""Content-free JSON logs and operational metrics for collection from stdout."""

import json
import logging
import sys


class JsonFormatter(logging.Formatter):
    """Serialize operational events without exception text, request data, or identifiers."""

    def format(self, record: logging.LogRecord) -> str:
        """Return a JSON line containing the event and explicitly provided numeric metrics."""
        metrics = getattr(record, "metrics", {})
        event = {
            "timestamp": record.created,
            "level": record.levelname,
            "service": record.name,
            "event": record.getMessage(),
            **metrics,
        }
        return json.dumps(event)


def configure_logging() -> None:
    """Configure application-only logging; never log message payloads or session identifiers."""
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logger = logging.getLogger("strangers")
    logger.handlers = [handler]
    logger.setLevel(logging.INFO)
    logger.propagate = False
