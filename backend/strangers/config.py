"""Environment-based configuration shared by chat and matchmaking processes."""

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Validated service settings, loaded from environment variables or explicit arguments."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    redis_url: str = "redis://localhost:6379/0"
    redis_password: SecretStr | None = None
    redis_prefix: str = "strangers:"
    allowed_origins: list[str] = [
        "http://localhost:5173",
        "http://localhost:8080",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:8080",
    ]
    matchmaking_interval: float = Field(default=0.02, ge=0.005)
    matchmaking_batch_size: int = Field(default=500, ge=2, le=500)
    reservation_seconds: float = Field(default=5, ge=1)
    heartbeat_interval: float = Field(default=5, ge=0.1)
    worker_ttl: int = Field(default=20, ge=2)
    session_ttl: int = Field(default=45, ge=4)
    client_timeout: float = Field(default=35, ge=1)
    acknowledgement_timeout: float = Field(default=10, ge=1)
    outbound_queue_size: int = Field(default=64, ge=4, le=1024)
    max_connections: int = Field(default=2000, ge=1)
    send_timeout: float = Field(default=5, ge=0.1)

    @model_validator(mode="after")
    def validate_timing(self) -> "Settings":
        """Reject lease timings that cannot survive two normal heartbeat intervals."""
        if self.worker_ttl <= self.heartbeat_interval * 2:
            raise ValueError("worker_ttl must exceed twice heartbeat_interval")
        if self.session_ttl <= self.worker_ttl:
            raise ValueError("session_ttl must exceed worker_ttl")
        if self.client_timeout <= self.heartbeat_interval * 2:
            raise ValueError("client_timeout must exceed twice heartbeat_interval")
        if self.matchmaking_batch_size % 2:
            raise ValueError("matchmaking_batch_size must be even")
        return self
