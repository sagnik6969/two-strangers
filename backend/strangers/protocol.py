"""Strict browser protocol and small, infrastructure-independent traffic controls."""

import time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter

Identifier = Annotated[str, StringConstraints(pattern=r"^[a-f0-9-]{32,36}$")]


class Command(BaseModel):
    """Reject unexpected fields instead of silently accepting ambiguous commands."""

    model_config = ConfigDict(extra="forbid", strict=True)


class Message(Command):
    """A text message scoped to one conversation and a browser-generated unique ID."""

    type: Literal["message"]
    match_id: Identifier
    id: Identifier
    text: str = Field(min_length=1, max_length=2000)


class Received(Command):
    """Receipt sent only after the receiving browser handles a message event."""

    type: Literal["received"]
    match_id: Identifier
    id: Identifier


class Control(Command):
    """Session control: search again, stop searching/chatting, or answer a heartbeat."""

    type: Literal["next", "stop", "pong"]


client_command = TypeAdapter(Annotated[Message | Received | Control, Field(discriminator="type")])


class TokenBucket:
    """In-memory per-connection rate limiter using monotonic time and a bounded burst."""

    def __init__(self, rate: float, capacity: int) -> None:
        """Initialize replenishment rate per second and maximum immediately allowed events."""
        self.rate = rate
        self.capacity = capacity
        self.tokens = float(capacity)
        self.updated = time.monotonic()

    def allow(self) -> bool:
        """Consume one token and return true, or return false when the bucket is empty."""
        now = time.monotonic()
        self.tokens = min(self.capacity, self.tokens + (now - self.updated) * self.rate)
        self.updated = now
        if self.tokens < 1:
            return False
        self.tokens -= 1
        return True
