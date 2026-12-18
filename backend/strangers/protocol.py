"""Strict browser protocol and small, infrastructure-independent traffic controls."""

import base64
import time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, field_validator

Identifier = Annotated[str, StringConstraints(pattern=r"^[a-f0-9-]{32,36}$")]


class Command(BaseModel):
    """Reject unexpected fields instead of silently accepting ambiguous commands."""

    model_config = ConfigDict(extra="forbid", strict=True)


class KeyExchange(Command):
    """A public, uncompressed P-256 key scoped to one conversation."""

    type: Literal["key"]
    match_id: Identifier
    public_key: str = Field(min_length=88, max_length=88)

    @field_validator("public_key")
    @classmethod
    def validate_public_key(cls, value: str) -> str:
        """Return canonical base64 for a 65-byte point; browsers validate curve membership."""
        raw = base64.b64decode(value, validate=True)
        if len(raw) != 65 or raw[0] != 4 or base64.b64encode(raw).decode() != value:
            raise ValueError("invalid public key")
        return value


class Encrypted(Command):
    """A bounded opaque AES-GCM envelope; the service never receives a decryption key."""

    match_id: Identifier
    id: Identifier
    nonce: str = Field(pattern=r"^[A-Za-z0-9+/]{16}$")
    ciphertext: str = Field(min_length=24, max_length=10688)

    @field_validator("ciphertext")
    @classmethod
    def validate_ciphertext(cls, value: str) -> str:
        """Return canonical base64 containing up to 8,000 UTF-8 bytes plus a GCM tag."""
        raw = base64.b64decode(value, validate=True)
        if not 17 <= len(raw) <= 8016 or base64.b64encode(raw).decode() != value:
            raise ValueError("invalid ciphertext")
        return value


class Ready(Encrypted):
    """Encrypted key confirmation sent once before enabling the composer."""

    type: Literal["ready"]


class Message(Encrypted):
    """An encrypted message scoped to one match and browser-generated unique ID."""

    type: Literal["message"]


class Received(Encrypted):
    """Encrypted receipt sent only after the receiving browser authenticates a message."""

    type: Literal["received"]


class Control(Command):
    """Session control: search again, stop searching/chatting, or answer a heartbeat."""

    type: Literal["next", "stop", "pong"]


client_command = TypeAdapter(
    Annotated[KeyExchange | Ready | Message | Received | Control, Field(discriminator="type")]
)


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
