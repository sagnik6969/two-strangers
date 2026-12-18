"""Worker-local sockets, isolated writers, receipt tracking, and Redis event routing."""

import asyncio
import json
import logging
import time
from collections import OrderedDict
from contextlib import suppress
from typing import Any
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect
from pydantic import ValidationError
from redis.exceptions import RedisError

from strangers.config import Settings
from strangers.protocol import (
    Control,
    KeyExchange,
    Message,
    Ready,
    Received,
    TokenBucket,
    client_command,
)
from strangers.state import StateStore

logger = logging.getLogger("strangers.chat")


class Connection:
    """A browser connection with bounded outbound work and conversation-local receipts."""

    def __init__(self, socket: WebSocket, settings: Settings) -> None:
        """Allocate queues and volatile metadata for a newly accepted socket."""
        self.id = uuid4().hex
        self.socket = socket
        self.settings = settings
        self.outbound: asyncio.Queue[dict[str, Any]] = asyncio.Queue(settings.outbound_queue_size)
        self.closed = asyncio.Event()
        self.lock = asyncio.Lock()
        self.status: str | None = None
        self.match: str | None = None
        self.key_sent = False
        self.ready_sent = False
        self.pending: dict[str, float] = {}
        self.received: OrderedDict[str, None] = OrderedDict()
        self.sent: OrderedDict[str, None] = OrderedDict()
        self.last_seen = time.monotonic()
        self.commands = TokenBucket(rate=30, capacity=60)
        self.messages = TokenBucket(rate=5, capacity=15)
        self.searches = TokenBucket(rate=0.5, capacity=3)

    def emit(self, event: dict[str, Any]) -> None:
        """Queue an event immediately; disconnect the consumer when its queue is full."""
        if self.closed.is_set():
            return
        try:
            self.outbound.put_nowait(event)
        except asyncio.QueueFull:
            logger.info("slow_consumer_disconnected")
            self.closed.set()

    def remember(self, cache: OrderedDict[str, None], message_id: str) -> None:
        """Remember at most 256 recent IDs in a connection-local deduplication cache."""
        cache[message_id] = None
        if len(cache) > 256:
            cache.popitem(last=False)

    async def write(self) -> None:
        """Serialize all socket writes with a finite send timeout; return on failure."""
        try:
            while True:
                event = await self.outbound.get()
                if "match_id" in event and event["match_id"] != self.match:
                    continue
                await asyncio.wait_for(self.socket.send_json(event), self.settings.send_timeout)
        except (TimeoutError, WebSocketDisconnect, RuntimeError, OSError):
            self.closed.set()

    def reset(self) -> None:
        """Forget all receipt and deduplication metadata at a conversation boundary."""
        self.pending.clear()
        self.received.clear()
        self.sent.clear()
        self.key_sent = False
        self.ready_sent = False


class ChatWorker:
    """Coordinate local sockets with one Pub/Sub subscriber and expiring Redis leases."""

    def __init__(self, store: StateStore, settings: Settings) -> None:
        """Create a unique process identity and an initially unready worker."""
        self.store = store
        self.settings = settings
        self.id = uuid4().hex
        self.connections: dict[str, Connection] = {}
        self.ready = False
        self.tasks: list[asyncio.Task] = []
        self.pubsub = store.redis.pubsub()

    async def start(self) -> None:
        """Subscribe before admitting sockets, then start heartbeat and event consumers."""
        await self.pubsub.subscribe(self.store.channel(self.id))
        # Wait for the subscription acknowledgement before becoming ready.
        async with asyncio.timeout(5):
            while True:
                event = await self.pubsub.get_message(timeout=1)
                if event and event["type"] == "subscribe":
                    break
        await self.store.execute("heartbeat", worker=self.id, ids=[], initial=True)
        self.ready = True
        self.tasks = [
            asyncio.create_task(self.guard(self.listen())),
            asyncio.create_task(self.guard(self.maintain())),
        ]

    async def guard(self, operation: Any) -> None:
        """Fail closed if a background task fails; never silently accept unroutable chats."""
        try:
            await operation
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.error("worker_background_failed")
            self.ready = False
            for connection in list(self.connections.values()):
                connection.closed.set()

    async def stop(self) -> None:
        """Stop background jobs, signal sockets, remove leases, and close the subscriber."""
        self.ready = False
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        # Each serve() task owns its session cleanup, including during outages.
        for connection in self.connections.values():
            connection.closed.set()
        with suppress(RedisError):
            await self.store.redis.delete(f"{self.settings.redis_prefix}worker:{self.id}")
        await self.pubsub.aclose()

    async def synchronize(self, connection: Connection) -> None:
        """Reconcile authoritative match state while holding the connection's lock."""
        if connection.closed.is_set():
            return
        state = await self.store.inspect(connection.id)
        if not state:
            connection.closed.set()
            return
        if state["status"] == "reserved":
            await self.store.execute("confirm", id=connection.id, match=state["match"])
            state = await self.store.inspect(connection.id)
            if not state:
                connection.closed.set()
                return
        status = state["status"]
        public_status = "waiting" if status in {"claimed", "reserved", "waiting"} else status
        match = state.get("match") if status == "active" else None
        if public_status == connection.status and match == connection.match:
            return
        previous_status = connection.status
        connection.reset()
        connection.status, connection.match = public_status, match
        if public_status == "active":
            connection.emit({"type": "matched", "match_id": match})
        elif public_status == "waiting":
            connection.emit({"type": "waiting"})
        else:
            connection.emit(
                {
                    "type": "disconnected",
                    "reason": "stranger_left" if previous_status == "active" else "stopped",
                }
            )

    async def listen(self) -> None:
        """Read the worker's sole subscription and deliver fenced events to local sockets."""
        while True:
            event = await self.pubsub.get_message(ignore_subscribe_messages=True, timeout=1)
            if event is None:
                continue
            data = json.loads(event["data"])
            connection = self.connections.get(data.get("target"))
            if connection is None or connection.closed.is_set():
                continue
            async with connection.lock:
                await self.synchronize(connection)
                if data["type"] == "sync" or connection.closed.is_set():
                    continue
                if connection.match is None or data.get("match_id") != connection.match:
                    continue
                message_id = data.get("id")
                if data["type"] == "message":
                    if message_id not in connection.received:
                        connection.remember(connection.received, message_id)
                        connection.emit(
                            {
                                "type": "message",
                                "match_id": connection.match,
                                "id": message_id,
                                "nonce": data["nonce"],
                                "ciphertext": data["ciphertext"],
                            }
                        )
                elif data["type"] == "delivered" and message_id in connection.pending:
                    del connection.pending[message_id]
                    connection.emit(
                        {
                            "type": "delivered",
                            "match_id": connection.match,
                            "id": message_id,
                            "nonce": data["nonce"],
                            "ciphertext": data["ciphertext"],
                        }
                    )
                elif data["type"] in {"key", "ready"}:
                    fields = (
                        ("public_key",) if data["type"] == "key" else ("id", "nonce", "ciphertext")
                    )
                    connection.emit(
                        {
                            "type": data["type"],
                            "match_id": connection.match,
                            **{field: data[field] for field in fields},
                        }
                    )

    async def maintain(self) -> None:
        """Renew leases, reconcile missed notifications, expire receipts, and ping browsers."""
        next_metrics = 0.0
        while True:
            await asyncio.sleep(self.settings.heartbeat_interval)
            connections = list(self.connections.values())
            live = [item.id for item in connections if not item.closed.is_set()]
            if not await self.store.execute("heartbeat", worker=self.id, ids=live):
                raise RuntimeError("worker lease expired")
            now = time.monotonic()
            for connection in connections:
                if now - connection.last_seen > self.settings.client_timeout:
                    connection.closed.set()
                    continue
                async with connection.lock:
                    await self.synchronize(connection)
                    for message_id, deadline in list(connection.pending.items()):
                        if deadline <= now:
                            del connection.pending[message_id]
                            connection.emit(
                                {
                                    "type": "delivery_failed",
                                    "id": message_id,
                                    "match_id": connection.match,
                                }
                            )
                    connection.emit({"type": "ping"})
            if now >= next_metrics:
                logger.info("worker_metrics", extra={"metrics": {"connections": len(live)}})
                next_metrics = now + 30

    async def handle(self, connection: Connection, command: Any) -> None:
        """Apply a validated client command under its socket lock, returning no payload."""
        if isinstance(command, Control):
            if command.type == "pong":
                return
            if command.type == "next" and not connection.searches.allow():
                connection.emit({"type": "error", "code": "search_rate_limited"})
                return
            status = "waiting" if command.type == "next" else "idle"
            await self.store.execute("leave", id=connection.id, status=status)
            # Emit a fresh boundary even if a previous search was already waiting.
            connection.status = None
            await self.synchronize(connection)
            return

        await self.synchronize(connection)
        if connection.match is None or command.match_id != connection.match:
            connection.emit({"type": "error", "code": "stale_match"})
            return

        if isinstance(command, Received):
            if command.id in connection.received:
                await self.store.execute(
                    "relay",
                    id=connection.id,
                    match=connection.match,
                    event={
                        "type": "delivered",
                        "id": command.id,
                        "nonce": command.nonce,
                        "ciphertext": command.ciphertext,
                    },
                )
                del connection.received[command.id]
            return

        if isinstance(command, KeyExchange | Ready):
            flag = "key_sent" if isinstance(command, KeyExchange) else "ready_sent"
            if getattr(connection, flag) or (
                isinstance(command, Ready) and not connection.key_sent
            ):
                connection.emit({"type": "error", "code": "invalid_handshake"})
                return
            setattr(connection, flag, True)
            event = command.model_dump(exclude={"match_id"})
            await self.store.execute("relay", id=connection.id, match=connection.match, event=event)
            return

        if not isinstance(command, Message):
            return
        if command.id in connection.sent:
            connection.emit({"type": "error", "code": "duplicate_message"})
            return
        if (
            not connection.ready_sent
            or not connection.messages.allow()
            or len(connection.pending) >= 64
        ):
            connection.emit(
                {"type": "delivery_failed", "id": command.id, "match_id": connection.match}
            )
            return
        connection.remember(connection.sent, command.id)
        connection.pending[command.id] = time.monotonic() + self.settings.acknowledgement_timeout
        published = await self.store.execute(
            "relay",
            id=connection.id,
            match=connection.match,
            event={
                "type": "message",
                "id": command.id,
                "nonce": command.nonce,
                "ciphertext": command.ciphertext,
            },
        )
        if not published:
            connection.pending.pop(command.id, None)
            connection.emit(
                {"type": "delivery_failed", "id": command.id, "match_id": connection.match}
            )

    async def read(self, connection: Connection) -> None:
        """Validate bounded text frames, rate-limit commands, and dispatch until closure."""
        while True:
            frame = await connection.socket.receive()
            if frame["type"] == "websocket.disconnect":
                return
            raw = frame.get("text")
            if raw is None or len(raw.encode("utf-8")) > 16384 or not connection.commands.allow():
                connection.closed.set()
                return
            try:
                command = client_command.validate_json(raw)
            except ValidationError:
                connection.emit({"type": "error", "code": "invalid_command"})
                continue
            connection.last_seen = time.monotonic()
            async with connection.lock:
                await self.handle(connection, command)

    async def serve(self, socket: WebSocket) -> None:
        """Own one accepted socket's reader/writer lifecycle and always remove its session."""
        connection = Connection(socket, self.settings)
        # Register before the first await so concurrent accepts cannot exceed the cap.
        self.connections[connection.id] = connection
        tasks: list[asyncio.Task] = []
        try:
            async with connection.lock:
                await socket.accept()
                await self.store.execute("join", id=connection.id, worker=self.id)
                await self.synchronize(connection)
            tasks = [
                asyncio.create_task(connection.write()),
                asyncio.create_task(self.read(connection)),
                asyncio.create_task(connection.closed.wait()),
            ]
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        except (WebSocketDisconnect, RuntimeError, RedisError, OSError):
            logger.info("connection_ended")
        finally:
            connection.closed.set()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.connections.pop(connection.id, None)
            connection.reset()
            with suppress(RedisError):
                await self.store.execute("leave", id=connection.id, status="deleted")
            with suppress(WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
                await asyncio.wait_for(socket.close(code=1012), self.settings.send_timeout)
