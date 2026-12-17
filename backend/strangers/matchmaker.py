"""Independently scalable matchmaking process; run with python -m strangers.matchmaker."""

import asyncio
import logging
import random
import signal
from uuid import uuid4

from redis.exceptions import RedisError

from strangers.config import Settings
from strangers.state import StateStore, create_redis
from strangers.telemetry import configure_logging

logger = logging.getLogger("strangers.matchmaker")


async def match_once(store: StateStore) -> int:
    """Claim and shuffle a recoverable batch, reserve random pairs, and return their count."""
    claim = uuid4().hex
    users = await store.claim(claim)
    random.SystemRandom().shuffle(users)
    count = 0
    for index in range(0, len(users), 2):
        count += await store.execute(
            "reserve",
            claim=claim,
            a=users[index],
            b=users[index + 1],
            match=uuid4().hex,
        )
    if users:
        # A peer may have left between claiming and reserving. Requeue survivors now.
        await store.execute("finish_claim", claim=claim)
    return count


async def run(settings: Settings | None = None) -> None:
    """Run matchmaking and bounded recovery until SIGINT/SIGTERM; close Redis on exit."""
    settings = settings or Settings()
    configure_logging()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    redis = create_redis(settings)
    store = StateStore(redis, settings)
    next_recovery = next_metrics = 0.0
    pairs = 0
    logger.info("matchmaker_started")
    try:
        while not stop.is_set():
            delay = settings.matchmaking_interval
            try:
                pairs += await match_once(store)
                if loop.time() >= next_recovery:
                    await store.execute("recover", limit=500)
                    next_recovery = loop.time() + 1
                if loop.time() >= next_metrics:
                    logger.info("matchmaker_metrics", extra={"metrics": {"reserved_pairs": pairs}})
                    pairs = 0
                    next_metrics = loop.time() + 30
            except RedisError:
                logger.warning("redis_unavailable")
                delay = 1
            try:
                await asyncio.wait_for(stop.wait(), timeout=delay)
            except TimeoutError:
                pass
    finally:
        await redis.aclose()
        logger.info("matchmaker_stopped")


if __name__ == "__main__":
    asyncio.run(run())
