"""FastAPI entry point exposing anonymous WebSockets and deployment health probes."""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, WebSocket
from fastapi.responses import JSONResponse
from redis.exceptions import RedisError

from strangers.chat import ChatWorker
from strangers.config import Settings
from strangers.state import StateStore, create_redis
from strangers.telemetry import configure_logging

logger = logging.getLogger("strangers.app")


async def supervise_routing(app: FastAPI, store: StateStore) -> None:
    """Replace failed workers on this app using the shared store until shutdown."""
    while True:
        worker = ChatWorker(store, store.settings)
        app.state.worker = worker
        try:
            await worker.start()
            await asyncio.wait(worker.tasks, return_when=asyncio.FIRST_COMPLETED)
        except (RedisError, TimeoutError):
            logger.warning("redis_unavailable")
        finally:
            await worker.stop()
        # A fresh identity prevents an expired lease from reviving a previous chat.
        await asyncio.sleep(1)


def create_app(settings: Settings | None = None) -> FastAPI:
    """Build a configured application; each process gets its own worker and subscriber."""
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        """Start Redis routing before traffic and clean up all process-owned resources."""
        configure_logging()
        redis = create_redis(settings)
        app.state.worker = None
        routing = asyncio.create_task(supervise_routing(app, StateStore(redis, settings)))
        try:
            yield
        finally:
            routing.cancel()
            with suppress(asyncio.CancelledError):
                await routing
            await redis.aclose()

    app = FastAPI(title="2Strangers", lifespan=lifespan, docs_url=None, redoc_url=None)

    @app.get("/health/live")
    async def live() -> dict[str, str]:
        """Return process liveness without contacting an external dependency."""
        return {"status": "alive"}

    @app.get("/health/ready")
    async def ready() -> JSONResponse:
        """Return readiness only while the worker tasks and Redis connection are healthy."""
        worker: ChatWorker | None = app.state.worker
        healthy = False
        try:
            if worker and worker.ready:
                await worker.store.redis.ping()
                healthy = worker.ready
        except RedisError:
            healthy = False
        return JSONResponse(
            {"status": "ready" if healthy else "unavailable"}, 200 if healthy else 503
        )

    @app.websocket("/ws")
    async def chat(socket: WebSocket) -> None:
        """Admit allowed browser origins into the worker without creating an identity."""
        worker: ChatWorker | None = app.state.worker
        if socket.headers.get("origin") not in settings.allowed_origins:
            await socket.close(code=1008)
            return
        if not worker or not worker.ready or len(worker.connections) >= settings.max_connections:
            await socket.close(code=1013)
            return
        await worker.serve(socket)

    return app


app = create_app()
