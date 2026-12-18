"""Behavioral tests for distributed race prevention, recovery, and ephemeral routing."""

import asyncio
import json

from strangers.matchmaker import match_once
from strangers.state import StateStore


async def join(store: StateStore, *ids: str, worker: str = "worker") -> None:
    """Make a live worker and register the supplied test session IDs in its waiting pool."""
    await store.execute("heartbeat", worker=worker, ids=[], initial=True)
    for session_id in ids:
        await store.execute("join", id=session_id, worker=worker)


async def activate(store: StateStore, a: str = "a", b: str = "b") -> str:
    """Reserve and confirm a waiting pair, returning the active match identifier."""
    await store.claim("claim")
    assert await store.execute("reserve", claim="claim", a=a, b=b, match="match") == 1
    assert await store.execute("confirm", id=a, match="match") == 0
    assert await store.execute("confirm", id=b, match="match") == 1
    return "match"


async def test_two_matchmakers_never_pair_a_user_twice(store: StateStore) -> None:
    """Concurrent batch claims partition the pool and leave an odd user waiting."""
    await join(store, *[str(i) for i in range(101)])
    counts = await asyncio.gather(*(match_once(store) for _ in range(4)))
    assert sum(counts) == 50
    states = {str(i): await store.inspect(str(i)) for i in range(101)}
    assert sum(state["status"] == "waiting" for state in states.values()) == 1
    for session_id, state in states.items():
        if state["status"] == "reserved":
            peer = states[state["peer"]]
            assert state["peer"] != session_id
            assert peer["peer"] == session_id
            assert peer["match"] == state["match"]


async def test_activation_requires_both_live_confirmations(store: StateStore) -> None:
    """A reservation is not an active chat until both owning workers confirm it."""
    await join(store, "a", "b")
    await store.claim("claim")
    await store.execute("reserve", claim="claim", a="a", b="b", match="match")
    await store.execute("confirm", id="a", match="match")
    assert (await store.inspect("a"))["status"] == "reserved"
    await store.execute("confirm", id="b", match="match")
    assert (await store.inspect("a"))["status"] == "active"
    assert (await store.inspect("b"))["status"] == "active"


async def test_finished_claim_releases_unpaired_survivors(store: StateStore) -> None:
    """If a claimed user leaves, release the other immediately and preserve reserved pairs."""
    await join(store, "a", "b", "c", "d")
    await store.claim("batch")
    await store.execute("leave", id="a", status="deleted")
    assert not await store.execute("reserve", claim="batch", a="a", b="b", match="gone")
    assert await store.execute("reserve", claim="batch", a="c", b="d", match="live")
    await store.execute("finish_claim", claim="batch")
    assert (await store.inspect("b"))["status"] == "waiting"
    for member in ("c", "d"):
        assert (await store.inspect(member))["match"] == "live"
    assert not await store.redis.exists(f"{store.settings.redis_prefix}claim:batch")


async def test_abandoned_claim_recovers_without_duplicate_reservations(store: StateStore) -> None:
    """An expired batch lease requeues users and fences out the old matchmaker."""
    await join(store, "a", "b")
    assert len(await store.claim("abandoned")) == 2
    await store.redis.zadd(f"{store.settings.redis_prefix}leases", {"claim:abandoned": 0})
    assert await store.execute("reserve", claim="abandoned", a="a", b="b", match="old") == 0
    await store.execute("recover", limit=500)
    assert (await store.inspect("a"))["status"] == "waiting"
    assert await match_once(store) == 1


async def test_expired_reservation_requeues_both_and_rejects_late_confirmation(
    store: StateStore,
) -> None:
    """A timed-out two-phase match cannot be revived by a delayed acknowledgement."""
    await join(store, "a", "b")
    await store.claim("claim")
    await store.execute("reserve", claim="claim", a="a", b="b", match="expired")
    await store.execute("confirm", id="a", match="expired")
    await store.redis.zadd(f"{store.settings.redis_prefix}leases", {"match:expired": 0})
    assert await store.execute("confirm", id="b", match="expired") == 0
    await asyncio.gather(*(store.execute("recover", limit=500) for _ in range(2)))
    assert (await store.inspect("a"))["status"] == "waiting"
    assert (await store.inspect("b"))["status"] == "waiting"


async def test_disconnect_ends_pair_and_fences_old_messages(store: StateStore) -> None:
    """Once one user leaves, neither participant can route the previous conversation."""
    await join(store, "a", "b")
    match = await activate(store)
    await store.execute("leave", id="a", status="waiting")
    assert (await store.inspect("a"))["status"] == "waiting"
    assert (await store.inspect("b"))["status"] == "idle"
    assert not await store.execute(
        "relay",
        id="b",
        match=match,
        event={"type": "message", "id": "old", "ciphertext": "late-encrypted-envelope"},
    )


async def test_worker_death_is_detected_without_a_disconnect_event(store: StateStore) -> None:
    """A missing worker heartbeat terminates its partner's chat on reconciliation."""
    await join(store, "a", worker="one")
    await join(store, "b", worker="two")
    await activate(store)
    await store.redis.delete(f"{store.settings.redis_prefix}worker:one")
    assert (await store.inspect("b"))["status"] == "idle"
    assert not await store.execute("heartbeat", worker="one", ids=["a"])


async def test_leaving_during_reservation_requeues_partner(store: StateStore) -> None:
    """Leaving before activation does not strand the other user in an idle state."""
    await join(store, "a", "b")
    await store.claim("claim")
    await store.execute("reserve", claim="claim", a="a", b="b", match="match")
    await store.execute("leave", id="a", status="deleted")
    assert await store.inspect("a") == {}
    assert (await store.inspect("b"))["status"] == "waiting"
    assert not await store.execute("confirm", id="b", match="match")


async def test_session_reaper_notifies_surviving_partner(store: StateStore) -> None:
    """Dead session cleanup removes its metadata and resets the still-live peer."""
    await join(store, "a", "b")
    await activate(store)
    await store.redis.zadd(f"{store.settings.redis_prefix}sessions", {"a": 0})
    await store.execute("recover", limit=500)
    assert await store.inspect("a") == {}
    assert (await store.inspect("b"))["status"] == "idle"


async def test_chat_content_is_published_but_never_stored(store: StateStore) -> None:
    """Cross-worker delivery uses Pub/Sub, and Redis keys contain no message contents."""
    await join(store, "a", worker="one")
    await join(store, "b", worker="two")
    await activate(store)
    async with store.redis.pubsub() as subscriber:
        await subscriber.subscribe(store.channel("two"))
        await subscriber.get_message(timeout=1)
        assert (
            await store.execute(
                "relay",
                id="a",
                match="match",
                event={"type": "message", "id": "message-id", "ciphertext": "opaque-ciphertext"},
            )
            == 1
        )
        event = await subscriber.get_message(ignore_subscribe_messages=True, timeout=1)
        assert json.loads(event["data"])["ciphertext"] == "opaque-ciphertext"
    async for key in store.redis.scan_iter(f"{store.settings.redis_prefix}*"):
        assert b"opaque-ciphertext" not in (await store.redis.dump(key))


async def test_expired_session_cannot_be_renewed(store: StateStore) -> None:
    """A late worker heartbeat cannot resurrect an expired browser session."""
    await join(store, "a")
    await store.redis.zadd(f"{store.settings.redis_prefix}sessions", {"a": 0})
    await store.execute("heartbeat", worker="worker", ids=["a"])
    assert await store.inspect("a") == {}
