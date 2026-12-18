"""Redis boundary for atomic matchmaking, session leases, and ephemeral routing."""

import json
from pathlib import Path
from typing import Any

from redis.asyncio import BlockingConnectionPool, Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff

from strangers.config import Settings


class StateStore:
    """Execute the shared state machine against Redis using one registered Lua script."""

    def __init__(self, redis: Redis, settings: Settings) -> None:
        """Bind a Redis client and settings; load the packaged transition script."""
        self.redis = redis
        self.settings = settings
        self.script = redis.register_script(Path(__file__).with_suffix(".lua").read_text())

    def channel(self, worker_id: str) -> str:
        """Return the single Pub/Sub channel assigned to a worker ID."""
        return f"{self.settings.redis_prefix}events:{worker_id}"

    async def execute(self, action: str, **payload: Any) -> Any:
        """Run an atomic transition with JSON arguments and return its Redis result."""
        return await self.script(
            args=[
                action,
                self.settings.redis_prefix,
                self.settings.session_ttl,
                self.settings.worker_ttl,
                self.settings.reservation_seconds,
                json.dumps(payload),
            ]
        )

    async def inspect(self, session_id: str) -> dict[str, str]:
        """Return live session metadata, repairing a dead or mismatched partner first."""
        return json.loads(await self.execute("inspect", id=session_id))

    async def claim(self, claim_id: str) -> list[str]:
        """Atomically lease an even batch from the waiting set; return session IDs."""
        result = json.loads(
            await self.execute(
                "claim",
                claim=claim_id,
                limit=self.settings.matchmaking_batch_size,
            )
        )
        # Redis Lua encodes an empty table as {}, so normalize it to an empty list.
        return list(result)


def create_redis(settings: Settings) -> Redis:
    """Return a bounded, decoded Redis pool with finite command/connect timeouts."""
    pool = BlockingConnectionPool.from_url(
        settings.redis_url,
        password=settings.redis_password.get_secret_value() if settings.redis_password else None,
        decode_responses=True,
        max_connections=64,
        timeout=3,
        # Retrying a timed-out mutation can replay it after a later transition.
        retry=Retry(NoBackoff(), 0),
        socket_connect_timeout=3,
        socket_timeout=3,
        health_check_interval=15,
    )
    return Redis.from_pool(pool)
