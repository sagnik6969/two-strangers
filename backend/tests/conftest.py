"""Isolated Redis fixtures; optionally execute the same tests against a real Redis server."""

import os
from collections.abc import AsyncIterator
from uuid import uuid4

import fakeredis.aioredis
import pytest_asyncio
from redis.asyncio import Redis

from strangers.config import Settings
from strangers.state import StateStore


@pytest_asyncio.fixture
async def store() -> AsyncIterator[StateStore]:
    """Yield a unique namespace backed by fakeredis Lua or TEST_REDIS_URL, then clean it."""
    url = os.getenv("TEST_REDIS_URL")
    redis = (
        Redis.from_url(url, decode_responses=True)
        if url
        else fakeredis.aioredis.FakeRedis(
            decode_responses=True,
        )
    )
    settings = Settings(redis_prefix=f"test:{uuid4().hex}:")
    yield StateStore(redis, settings)
    keys = [key async for key in redis.scan_iter(f"{settings.redis_prefix}*")]
    if keys:
        await redis.delete(*keys)
    await redis.aclose()
