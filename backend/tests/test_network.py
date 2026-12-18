"""Opt-in real-network test using two Uvicorn processes and two matchmaking processes."""

import asyncio
import base64
import json
import os
import socket
import sys
from contextlib import AsyncExitStack

import httpx
import pytest
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from strangers.state import StateStore

pytestmark = pytest.mark.skipif(not os.getenv("TEST_REDIS_URL"), reason="requires TEST_REDIS_URL")


def unused_port() -> int:
    """Ask the OS for an available loopback port for a short-lived test subprocess."""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


async def expect_event(websocket, event_type: str) -> dict:
    """Wait up to ten seconds for an event while replying to application heartbeats."""
    async with asyncio.timeout(10):
        while True:
            event = json.loads(await websocket.recv())
            if event["type"] == "ping":
                await websocket.send(json.dumps({"type": "pong"}))
            elif event["type"] == event_type:
                return event


async def test_real_workers_match_receipt_rematch_and_crash(store: StateStore) -> None:
    """Validate real TCP traffic, two competing matchmakers, origin checks, and worker death."""
    environment = {
        **os.environ,
        "REDIS_URL": os.environ["TEST_REDIS_URL"],
        "REDIS_PREFIX": store.settings.redis_prefix,
        "ALLOWED_ORIGINS": '["http://localhost:5173"]',
        "HEARTBEAT_INTERVAL": "0.2",
        "WORKER_TTL": "2",
        "SESSION_TTL": "4",
        "RESERVATION_SECONDS": "1",
    }
    ports = [unused_port(), unused_port()]
    processes = []
    try:
        for port in ports:
            processes.append(
                await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-m",
                    "uvicorn",
                    "strangers.app:app",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--no-access-log",
                    "--log-level",
                    "error",
                    env=environment,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                )
            )
        for _ in range(2):
            processes.append(
                await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-m",
                    "strangers.matchmaker",
                    env=environment,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                )
            )
        async with httpx.AsyncClient() as client:
            for port in ports:
                async with asyncio.timeout(15):
                    while True:
                        try:
                            response = await client.get(f"http://127.0.0.1:{port}/health/ready")
                            if response.status_code == 200:
                                break
                        except httpx.TransportError:
                            pass
                        await asyncio.sleep(0.05)

        with pytest.raises(InvalidStatus):
            async with connect(f"ws://127.0.0.1:{ports[0]}/ws", origin="https://untrusted.test"):
                pass

        async with AsyncExitStack() as stack:
            a, b = [
                await stack.enter_async_context(
                    connect(
                        f"ws://127.0.0.1:{port}/ws",
                        origin="http://localhost:5173",
                    )
                )
                for port in ports
            ]
            first, second = await asyncio.gather(
                expect_event(a, "matched"), expect_event(b, "matched")
            )
            assert first["match_id"] == second["match_id"]
            public_key = base64.b64encode(b"\x04" + bytes(64)).decode()
            envelope = {
                "nonce": base64.b64encode(bytes(12)).decode(),
                "ciphertext": base64.b64encode(b"opaque-network-payload" + bytes(16)).decode(),
            }
            for sender, receiver in [(a, b), (b, a)]:
                await sender.send(
                    json.dumps(
                        {"type": "key", "match_id": first["match_id"], "public_key": public_key}
                    )
                )
                assert (await expect_event(receiver, "key"))["public_key"] == public_key
                await sender.send(
                    json.dumps(
                        {"type": "ready", "match_id": first["match_id"], "id": "b" * 32, **envelope}
                    )
                )
                await expect_event(receiver, "ready")
            message_id = "a" * 32
            await a.send(
                json.dumps(
                    {
                        "type": "message",
                        "match_id": first["match_id"],
                        "id": message_id,
                        **envelope,
                    }
                )
            )
            received = await expect_event(b, "message")
            assert received["ciphertext"] == envelope["ciphertext"]
            assert "text" not in received
            await b.send(
                json.dumps(
                    {
                        "type": "received",
                        "match_id": first["match_id"],
                        "id": message_id,
                        **envelope,
                    }
                )
            )
            assert (await expect_event(a, "delivered"))["id"] == message_id
            await a.send('{"type":"next"}')
            await expect_event(a, "waiting")
            await expect_event(b, "disconnected")
            await b.send('{"type":"next"}')
            new_a, new_b = await asyncio.gather(
                expect_event(a, "matched"), expect_event(b, "matched")
            )
            assert new_a["match_id"] == new_b["match_id"] != first["match_id"]
            processes[0].kill()
            await processes[0].wait()
            assert (await expect_event(b, "disconnected"))["reason"] == "stranger_left"

            # Simulate the remaining worker losing its lease while the process lives.
            keys = [
                key async for key in store.redis.scan_iter(f"{store.settings.redis_prefix}worker:*")
            ]
            assert len(keys) == 1
            await store.redis.delete(*keys)
            await asyncio.wait_for(b.wait_closed(), timeout=5)
            async with asyncio.timeout(8), httpx.AsyncClient() as client:
                url = f"http://127.0.0.1:{ports[1]}/health/ready"
                while True:
                    if (await client.get(url)).status_code == 200:
                        break
                    await asyncio.sleep(0.1)
            clients = [
                await stack.enter_async_context(
                    connect(f"ws://127.0.0.1:{ports[1]}/ws", origin="http://localhost:5173")
                )
                for _ in range(2)
            ]
            fresh = await asyncio.gather(*(expect_event(ws, "matched") for ws in clients))
            assert fresh[0]["match_id"] == fresh[1]["match_id"] != new_a["match_id"]
    finally:
        for process in processes:
            if process.returncode is None:
                process.terminate()
        for process in processes:
            try:
                await asyncio.wait_for(process.wait(), timeout=5)
            except TimeoutError:
                process.kill()
                await process.wait()
