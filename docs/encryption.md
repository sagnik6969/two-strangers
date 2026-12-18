# End-to-end encryption

Each conversation gets fresh keys, generated inside its two browsers. Text and delivery receipts are encrypted before they leave a browser and decrypted only by the other browser. FastAPI and Redis relay public keys and ciphertext. Neither service receives the private keys or the shared secret.

The implementation uses the browser's [Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API), with no additional cryptography dependency. The cryptographic operations live in [`frontend/src/encryption.ts`](../frontend/src/encryption.ts). The connection lifecycle and handshake live in [`frontend/src/useChat.ts`](../frontend/src/useChat.ts).

## How a conversation starts

1. The backend matches two browsers and gives them a new match ID.
2. Each browser creates a fresh **ECDH P-256 key pair**. Its private key is non-exportable. Only its public key travels through the backend to the other browser.
3. Each browser combines its private key with the other browser's public key using ECDH. Both obtain the same shared secret without sending that secret.
4. **HKDF-SHA-256** derives two **AES-256-GCM** keys from the secret. One key handles messages from A to B, the other B to A. Derivation includes the protocol version, match ID, and both public keys, so keys belong to this conversation and direction.
5. Each browser sends an encrypted `ready` confirmation. The composer stays disabled until the peer's confirmation decrypts and authenticates successfully. Setup times out after 15 seconds. Missing Web Crypto support, invalid keys, or failed authentication end the connection. There is no plaintext fallback.

```mermaid
sequenceDiagram
    participant A as Browser A
    participant S as FastAPI / Redis
    participant B as Browser B
    S->>A: Matched: new match ID
    S->>B: Matched: same match ID
    A->>S: Public key A
    S->>B: Public key A
    B->>S: Public key B
    S->>A: Public key B
    Note over A,B: Independently derive the same directional keys
    A->>S: Encrypted ready
    S->>B: Encrypted ready
    B->>S: Encrypted ready
    S->>A: Encrypted ready
    A->>S: Encrypted message
    S->>B: Encrypted message
    B->>S: Encrypted receipt
    S->>A: Encrypted receipt
```

## How a message travels

The sender wraps text with an increasing message sequence number, then encrypts the JSON as UTF-8 with AES-GCM, a fresh random 12-byte nonce, and a 128-bit authentication tag. JSON carries the nonce and ciphertext as base64. Authenticated additional data binds the ciphertext to the protocol version, match ID, message ID, and purpose (`message`, `ready`, or `received`). Changing any of those values invalidates authentication. Directional keys also prevent reflecting a sender's own ciphertext back as a message from the peer.

The recipient authenticates and decrypts before displaying text. It rejects previously processed or decreasing message sequence numbers, even after recent message IDs leave the bounded deduplication cache. Gaps are allowed because Pub/Sub can lose messages. Outgoing encryption is serialized to preserve send order; unexpected reordering ends the connection. It then encrypts the fixed receipt text `received`, bound to the original message ID. The backend renames this envelope's routing type to `delivered`; the sender still authenticates it with the `received` purpose. Only a valid receipt displays **Delivered**. The backend can report a delivery failure or suppress a receipt, but cannot manufacture a successful encrypted receipt for an uncompromised exchange.

Messages remain limited to 2,000 UTF-16 code units in the UI and recipient. The backend cannot inspect plaintext length or content; it accepts bounded ciphertext of at most 8,016 bytes, including the encrypted sequence wrapper and authentication tag, within the existing 16 KiB frame limit. Command rates, bounded queues, stale-match checks and recent-message deduplication still apply. Encryption does not change Redis Pub/Sub's at-most-once delivery behavior.

The browser processes incoming cryptographic work in order, with a 64-event bound. Every asynchronous operation checks that its original conversation is still current before sending, displaying, or acknowledging anything. Leaving, stopping, rematching, losing the connection, or navigating away discards the conversation's key references and visible text. A rematch creates entirely new keys. JavaScript memory is garbage collected; this is not a promise of immediate physical memory erasure.

## Verify the keys

Both browsers show the same 128-bit verification code under **End-to-end encrypted · Verify connection**. It is the first 16 bytes of SHA-256 over the versioned transcript containing the match ID and the sorted public keys, displayed as eight groups of hexadecimal digits.

Compare the entire code through another trusted channel, such as a voice call where you recognize the other participant. Matching codes authenticate the same key exchange, assuming trusted clients. Comparing codes inside this chat does not protect against an intermediary that can replace keys and messages.

Anonymous strangers have no pre-established identity keys. Without that independent comparison, encryption protects against passive inspection of backend/Redis traffic, but an actively malicious relay could substitute public keys and establish separate encrypted sessions with each participant. Key confirmation alone does not prevent this. A server that serves modified JavaScript can also capture text in the browser; code comparison cannot fix a compromised client.

## Boundaries

- Production requires HTTPS and WSS. Web Crypto also works on trustworthy local development origins such as `http://localhost`. Plain HTTP on a LAN address is generally insufficient. TLS still protects the app code and transport.
- Infrastructure can see IP addresses, match and message IDs, public keys, timing, ciphertext sizes and control events. There is no traffic padding or metadata anonymity.
- The other participant can copy messages or take screenshots. A compromised device or browser extension can read displayed text.
- Keys remain in browser memory only. There are no accounts, long-term identity keys, stored keys, backups, reconnect recovery, or per-message ratchet. Compromising a current conversation's keys can expose recorded messages from that conversation; fresh rematches use independent keys.
- The protocol is deliberately small and has automated cryptographic and integration tests. It has not had an independent security audit.

## Try it locally

Run `docker compose up --build` and open `http://localhost:8080` in two tabs. Both should move through **Setting up encryption** to **You’re connected**, then show identical verification codes. Exchange messages in both directions and check delivery receipts. WebSocket message frames in browser developer tools should contain `nonce` and `ciphertext`, with no `text` field. Choose **Next stranger**, start the other tab searching again, and verify the new conversation has a new code.

The optional `VITE_TEST_STACK=1 npm test` test performs this exchange through the running Compose gateway, captures outgoing frames to check that text is absent, and checks receipts and fresh rematch codes. It uses two independent React clients and real WebSockets in jsdom; it is not a full browser automation test.
