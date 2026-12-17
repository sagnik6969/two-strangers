"""Worker integration tests exercise real reader/writer tasks with in-memory sockets."""

import asyncio
import json
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest

from strangers.chat import ChatWorker, Connection
from strangers.config import Settings
from strangers.matchmaker import match_once
from strangers.state import StateStore


class MemorySocket:
    """A minimal asynchronous socket whose queues represent browser traffic."""

    def __init__(self) -> None:
        """Allocate incoming/outgoing frames and an observable close flag."""
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.closed = False

    async def accept(self) -> None:
        """Accept the simulated browser handshake without additional work."""

    async def receive(self) -> dict:
        """Return the next browser frame, waiting if the browser has not sent one."""
        return await self.incoming.get()

    async def send_json(self, data: dict) -> None:
        """Deliver a server event to the simulated browser's event queue."""
        self.outgoing.put_nowait(data)

    async def close(self, code: int = 1000) -> None:
        """Record transport closure; the caller may inspect the closed flag."""
        self.closed = True

    async def send(self, **event) -> None:
        """Encode a browser command as a WebSocket text frame."""
        await self.incoming.put({"type": "websocket.receive", "text": json.dumps(event)})

    async def expect(self, event_type: str) -> dict:
        """Return the next requested server event within two seconds, ignoring heartbeats."""
        async with asyncio.timeout(2):
            while True:
                event = await self.outgoing.get()
                if event["type"] == event_type:
                    return event


@asynccontextmanager
async def running_pair(store: StateStore):
    """Yield two live worker/socket pairs and always stop their background tasks."""
    workers = [ChatWorker(store, store.settings) for _ in range(2)]
    sockets = [MemorySocket(), MemorySocket()]
    tasks = []
    try:
        for worker in workers:
            await worker.start()
        tasks = [
            asyncio.create_task(worker.serve(socket))
            for worker, socket in zip(workers, sockets, strict=True)
        ]
        for socket in sockets:
            await socket.expect("waiting")
        await match_once(store)
        matches = [await socket.expect("matched") for socket in sockets]
        assert matches[0]["match_id"] == matches[1]["match_id"]
        yield workers, sockets, matches[0]["match_id"]
    finally:
        for worker in workers:
            await worker.stop()
        await asyncio.gather(*tasks)


async def test_cross_worker_message_receipt_and_disconnect(store: StateStore) -> None:
    """A delivered acknowledgement requires the receiving browser, and leave clears both."""
    async with running_pair(store) as (workers, sockets, match):
        a, b = sockets
        message_id = uuid4().hex
        await a.send(type="message", id=message_id, match_id=match, text="Hello stranger")
        message = await b.expect("message")
        assert message["text"] == "Hello stranger"
        sender = next(iter(workers[0].connections.values()))
        assert message_id in sender.pending
        await b.send(type="received", id=message_id, match_id=match)
        assert (await a.expect("delivered"))["id"] == message_id
        assert not sender.pending
        await a.send(type="next")
        await a.expect("waiting")
        await b.expect("disconnected")
        assert sender.match is None
        assert not sender.sent


async def test_wrong_match_and_unsolicited_receipts_are_not_forwarded(store: StateStore) -> None:
    """A client cannot send into a different match or acknowledge an unseen message."""
    async with running_pair(store) as (_, sockets, match):
        await sockets[0].send(type="message", id=uuid4().hex, match_id=uuid4().hex, text="stale")
        assert (await sockets[0].expect("error"))["code"] == "stale_match"
        await sockets[1].send(type="received", id=uuid4().hex, match_id=match)
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.05):
                await sockets[0].outgoing.get()


async def test_slow_consumer_queue_is_bounded() -> None:
    """One non-consuming socket is closed instead of allocating an unbounded queue."""
    connection = Connection(MemorySocket(), Settings(outbound_queue_size=4))
    for _ in range(5):
        connection.emit({"type": "ping"})
    assert connection.closed.is_set()
    assert connection.outbound.qsize() == 4


async def test_slow_writer_times_out() -> None:
    """A blocked network write cannot hold a connection writer indefinitely."""

    class SlowSocket(MemorySocket):
        """Represent a peer whose network never accepts a server write."""

        async def send_json(self, data: dict) -> None:
            """Wait forever until the writer's timeout cancels the operation."""
            await asyncio.Event().wait()

    connection = Connection(SlowSocket(), Settings(send_timeout=0.1))
    connection.emit({"type": "ping"})
    await asyncio.wait_for(connection.write(), timeout=1)
    assert connection.closed.is_set()
