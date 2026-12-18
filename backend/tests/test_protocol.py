"""Protocol validation ensures that only bounded encrypted envelopes reach routing."""

import base64
import json
from uuid import uuid4

import pytest
from pydantic import ValidationError

from strangers.protocol import client_command


def message(**changes: object) -> str:
    """Return a valid encrypted command with optional malformed field overrides."""
    return json.dumps(
        {
            "type": "message",
            "match_id": uuid4().hex,
            "id": uuid4().hex,
            "nonce": base64.b64encode(bytes(12)).decode(),
            "ciphertext": base64.b64encode(bytes(8016)).decode(),
            **changes,
        }
    )


def test_maximum_envelope_fits_the_frame_budget() -> None:
    """A full-size encrypted message and its metadata fit the existing 16 KiB limit."""
    raw = message()
    assert len(raw.encode()) < 16384
    assert client_command.validate_json(raw).type == "message"


@pytest.mark.parametrize(
    "changes",
    [
        {"text": "plaintext is forbidden"},
        {"nonce": "short"},
        {"nonce": "!" * 16},
        {"ciphertext": "invalid"},
        {"ciphertext": base64.b64encode(bytes(16)).decode()},
        {"ciphertext": base64.b64encode(bytes(8017)).decode()},
        {"ciphertext": base64.b64encode(bytes(17)).decode() + "\n"},
    ],
)
def test_invalid_envelopes_are_rejected(changes: dict) -> None:
    """Reject plaintext, malformed base64, undersized tags, and oversized payloads."""
    with pytest.raises(ValidationError):
        client_command.validate_json(message(**changes))


@pytest.mark.parametrize("public_key", ["invalid", base64.b64encode(bytes(65)).decode()])
def test_invalid_public_key_encoding_is_rejected(public_key: str) -> None:
    """Reject public keys that do not encode an uncompressed P-256 point."""
    with pytest.raises(ValidationError):
        client_command.validate_json(
            json.dumps(
                {
                    "type": "key",
                    "match_id": uuid4().hex,
                    "public_key": public_key,
                }
            )
        )
