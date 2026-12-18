# Architecture and protocol

## Components

```mermaid
flowchart LR
  A[Browser A] <-->|WebSocket| W1[Chat worker 1]
  B[Browser B] <-->|WebSocket| W2[Chat worker 2]
  W1 <-->|Atomic state / one subscription| R[(Redis primary)]
  W2 <-->|Atomic state / one subscription| R
  M1[Matchmaker 1] <--> R
  M2[Matchmaker 2] <--> R
```

Each WebSocket is owned by its accepting worker for the life of that connection. New connections can land anywhere. No API accepts an existing session identifier and a disconnected transport never resumes a conversation.

## State machine

```mermaid
stateDiagram-v2
  [*] --> waiting: accept socket
  waiting --> claimed: atomic batch lease
  claimed --> reserved: shuffled pair
  claimed --> waiting: expired claim
  reserved --> active: both workers confirm
  reserved --> waiting: timeout / partner leaves
  active --> idle: stop / partner leaves or dies
  active --> waiting: next
  idle --> waiting: next
  waiting --> idle: stop
  claimed --> idle: stop
  reserved --> idle: stop
  waiting --> [*]: transport closes
  active --> [*]: transport closes
  idle --> [*]: transport closes
```

All transitions are in `backend/strangers/state.lua`, called through `StateStore`. Redis `TIME` is the authority for leases, avoiding cross-machine clock skew. The matchmaker atomically removes up to 500 random members, drops stale entries, puts back an odd final member, and assigns a batch token. Python shuffles the batch and reserves pairs using that token. Once the batch finishes, any unpaired survivors immediately rejoin the pool. If the matchmaker crashes, the claim expires and the old token cannot reserve a recovered user.

The worker only confirms a reservation while it still owns a live local socket. The second valid confirmation atomically activates both sessions. Both worker leases, session deadlines, peer links, reservation deadline, and match IDs are checked. Only then are `matched` notifications sent. Recovery processes bounded batches, so it does not monopolize Redis.

Active pairs are held in reciprocal session hashes; no separate active-conversation record or message list exists. A next/stop/disconnect action invalidates both sides atomically. Every relay and every local delivery is fenced by the current match ID. Delayed events cannot enter a later conversation.

## Redis records

| Key suffix | Content | Lifetime |
| --- | --- | --- |
| `worker:<id>` | Liveness marker | 20 s; refreshed every 5 s |
| `session:<id>` | Worker, status, temporary peer/match/claim fields | 45 s logical lease, 90 s metadata TTL |
| `waiting` | Set of waiting session IDs | Members removed on claim/leave/cleanup |
| `sessions` | Sorted set of session lease deadlines | Removed on leave or bounded reaping |
| `claim:<token>` | Claimed IDs, never text | 5 s lease; 90 s defensive TTL |
| `reservation:<match>` | Two session IDs | 5 s lease; removed on activation, 90 s defensive TTL |
| `leases` | Sorted claim/reservation deadlines | Bounded recovery removes expired entries |
| `events:<worker>` | Pub/Sub channel | Transient notifications, public keys, ciphertext and encrypted receipts |

If every service is stopped, indexes may remain until matchmakers restart; Redis itself must have persistence/backups disabled for this ephemeral deployment. Individual records expire independently. Recovery never needs conversation contents. A worker that misses its own heartbeat deadline fails closed rather than reviving its old sockets.

## Browser protocol

All frames are JSON text. The maximum incoming frame is 16 KiB; decrypted text is limited to 2,000 UTF-16 code units by the browsers. The backend accepts only bounded encrypted envelopes, with up to 8,016 decoded ciphertext bytes (including the authentication tag). IDs are UUID-style strings. Session IDs and worker IDs are not exposed to browsers.

Client commands:

```json
{"type":"key","match_id":"<match>","public_key":"<base64 P-256 public key>"}
{"type":"ready","match_id":"<match>","id":"<UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"message","match_id":"<match>","id":"<unique UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"received","match_id":"<match>","id":"<message UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"next"}
{"type":"stop"}
{"type":"pong"}
```

Server events:

```json
{"type":"waiting"}
{"type":"matched","match_id":"<match>"}
{"type":"key","match_id":"<match>","public_key":"<base64 P-256 public key>"}
{"type":"ready","match_id":"<match>","id":"<UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"message","match_id":"<match>","id":"<UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"delivered","match_id":"<match>","id":"<UUID>","nonce":"<base64>","ciphertext":"<base64>"}
{"type":"delivery_failed","match_id":"<match>","id":"<UUID>"}
{"type":"disconnected","reason":"stranger_left"}
{"type":"error","code":"search_rate_limited"}
{"type":"ping"}
```

`disconnected.reason` is `stranger_left` or `stopped`. Errors include `invalid_command`, `stale_match`, `duplicate_message`, `invalid_handshake`, and `search_rate_limited`. A lost receipt yields `delivery_failed`, even if the recipient saw the message. The UI therefore calls it **Delivery unconfirmed**. The server timeout is 10 s plus up to one heartbeat tick; the browser has an independent 15 s deadline. No retransmission or read receipts are implemented.

The backend relays at most one `key` and one `ready` command per sender per match. It rejects plaintext messages. A browser remains in `securing` after `matched` until the peer's encrypted confirmation authenticates. Public keys and all encrypted relays use the same atomic match fencing as messages. A new match discards all browser key references and creates fresh keys. Legacy plaintext clients are incompatible and must reload when upgrading.

The sender encrypts receipts with purpose `received`, even though the backend forwards them with routing type `delivered`. The backend never verifies GCM tags; the recipient browser does. See [the encryption walkthrough](encryption.md) for derivation, authentication context, verification codes and limitations.

## Failure behavior

- A failed key exchange, invalid encrypted event, or setup taking over 15 seconds closes the browser connection. There is no plaintext fallback. A lost key exchange event requires a new conversation.
- A dead matchmaker's batch and incomplete reservations are requeued after their leases expire. Multiple reapers are safe.
- Lost match notifications are repaired by worker reconciliation every 5 s. A missed reservation can expire and be retried.
- A dead worker's heartbeat expires after 20 s. The surviving partner detects it on the next reconciliation; its conversation is cleared. Dead session metadata is reaped separately.
- If a worker loses its Redis subscription or heartbeat, readiness fails and local sockets close. The process retries after one second with a fresh worker ID and subscription. Readiness returns once Redis acknowledges the subscription and heartbeat. Clients must start a new chat. The matchmaker also retries after one second.
- Closing a browser removes its Redis session and ends the partner's conversation. Abrupt network loss is detected by protocol/transport heartbeats. A new connection starts a fresh anonymous session.
- A full 64-event outbound queue or a write taking more than 5 s disconnects that browser. The Redis subscriber never waits for a network write.
- Per-connection limits allow 5 messages/s with a burst of 15, 30 commands/s with a burst of 60, and a new-search burst of 3 replenished at 0.5/s. These are memory-local controls; edge protection is still needed against clients opening many connections.

Temporary network recovery, persistent moderation/reporting, file uploads, typing indicators, and identity-based blocking are deliberately outside this implementation.
