# 2Strangers

Anonymous, real-time, end-to-end encrypted text chat. Opening the page automatically joins a shared waiting pool. Two strangers are randomly paired, can exchange messages, and can disconnect or search again. Leaving clears the conversation on both clients. There are no accounts, profiles, cookies, persistent identifiers, saved messages, or recovery.

![2Strangers desktop UI showing a connected chat, a sample conversation, and a delivery receipt](docs/chat-screenshot.png)

## Run with Docker

```sh
docker compose up --build
```

Open **http://localhost:8080** in two tabs or browsers. The Compose stack runs Redis, two independently routed FastAPI workers, two matchmakers, and a static frontend gateway. Chat works across workers; sticky sessions are unnecessary. Stop with `docker compose down`.

The gateway binds to the loopback interface. It accepts `http://localhost:8080` and `http://127.0.0.1:8080` by default. Redis runs on the private Compose network with disk persistence disabled.

To customize Compose, put `MATCHMAKING_INSTANCES` (default 2), `MATCHMAKING_INTERVAL` (0.02 seconds), `MATCHMAKING_BATCH_SIZE` (500), or `ALLOWED_ORIGINS` (JSON array) in a root `.env` file. Other settings in `.env.example` apply to processes launched directly. For deployments, configure the exact HTTPS frontend origin.

## Run locally

Requires Python 3.12+, Node 22.12+ (or 20.19+), and Redis 7+ running locally. Use a maintained, patched Redis release.

```sh
python3.13 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
.venv/bin/pip install -e './backend[test]'
cp .env.example .env
```

Start these commands in separate terminals from the project root:

```sh
# Terminal 1: a local, non-persistent Redis instance
redis-server --save '' --appendonly no --slowlog-log-slower-than -1

# Terminal 2: chat workers
.venv/bin/uvicorn strangers.app:app --workers 2 --no-access-log --log-level warning --ws-max-size 16384 --ws-max-queue 16 --ws-per-message-deflate false

# Terminals 3 and 4: run one instance in each terminal
.venv/bin/python -m strangers.matchmaker

# Terminal 5: frontend (proxies /ws to port 8000)
cd frontend
npm ci
npm run dev
```

Open **http://localhost:5173** twice. There are deliberately no demo strangers or automated replies: one browser waits until another real connection is available.

## Verify

```sh
cd backend
../.venv/bin/pytest -q

# Optional: exercise the exact same state/worker suite against real Redis.
TEST_REDIS_URL=redis://localhost:6379/0 ../.venv/bin/pytest -q

cd ../frontend
npm test
npm run build

# With the Compose stack running and no other clients connected
VITE_TEST_STACK=1 npm test
```

Tests use a unique Redis namespace and remove only their own keys. The default suite executes the production Lua state machine using fakeredis with Lua enabled. The real Redis suite starts two workers and two matchmakers, checks receipts, terminates a worker, and verifies recovery after lease loss. The optional frontend stack test uses two independent React clients in jsdom and real WebSockets through the local gateway. Run it on an isolated local stack because it joins the same random pool as any open tab.

## Design

- **Frontend:** React, TypeScript, Vite. Conversation contents exist only in component memory, with a 500-message visible buffer. There are no analytics, external fonts, storage APIs, or third-party page requests. Text renders as text, never HTML.
- **Chat service:** FastAPI and asyncio. Each process owns one Redis subscriber/channel, local sockets, per-socket bounded outbound queues, and dedicated writers. Slow consumers are disconnected. A heartbeat reconciles missed match notifications and detects failed workers.
- **Matchmaking:** each instance atomically leases an even-sized batch from a Redis Set, shuffles it, reserves pairs, and lets the two owning workers confirm availability. Defaults are 20 ms, 500 users maximum, and two processes. Random matching may pair the same people again; no identity/history is retained to prevent that.
- **Encryption:** fresh browser-generated ECDH P-256 keys per match, HKDF-SHA-256, and directional AES-256-GCM keys. Messages and delivery receipts are encrypted before transmission. Typing is enabled only after encrypted key confirmation. A verification code supports comparison through another trusted channel. See [the encryption walkthrough](docs/encryption.md).
- **State:** Lua makes state transitions atomic. Batch and reservation leases are recoverable and fenced by unique IDs. Session/worker leases expire; recovery removes abandoned metadata. Only encrypted message envelopes enter transient Pub/Sub and server/socket memory, never Redis values or application logs. Plaintext exists in the participating browsers.
- **Delivery:** the receiver's browser acknowledges each message ID; the sender displays `Delivered` only after that receipt returns. A timeout displays `Delivery unconfirmed`. No automatic retry occurs, avoiding accidental duplicate messages. Receipts authenticate successful decryption by the peer browser, not human reading.

Redis Pub/Sub is [at-most-once](https://redis.io/docs/latest/develop/pubsub/): it can lose events during failures. Redis metadata and periodic reconciliation repair match state; receipts expose uncertainty for messages. This is an intentional fit for disposable conversations, not a durable messaging guarantee.

Services emit structured JSON logs and operational metrics to stdout for collection by your preferred monitoring tools.

See [architecture and protocol](docs/architecture.md) for state transitions and failure behavior, and [end-to-end encryption](docs/encryption.md) for a step-by-step explanation and security boundaries.

## Configuration

Settings are environment variables (also loaded from `.env` in the working directory). Defaults and timing validation live in `backend/strangers/config.py`; a complete starter is in `.env.example`. `VITE_WS_URL` is an optional build-time frontend override for split hosting; same-origin `/ws` is the default. The backend origin allowlist must match the frontend origin. Production needs HTTPS/WSS for Web Crypto and secure delivery of the app. Localhost HTTP works for development; an HTTP LAN address generally does not.

This design horizontally scales chat and matchmaking processes against **one Redis primary**. The atomic scripts span a global waiting pool and session keys; Redis Cluster sharding is not supported. At larger scale, partition the entire matchmaking pool and route users into independent shards. Increasing matchmaker replicas alone does not remove the Redis bottleneck.

## Privacy boundaries

Leaving discards conversation state in this application; it cannot erase screenshots, text copied by a participant, or copies retained by a modified client. Connections reveal network addresses to the hosting infrastructure. Text and receipts are end-to-end encrypted, while traffic metadata remains visible to infrastructure. Anonymous peers must compare verification codes through another trusted channel to detect active key substitution during setup. The served app code and participant devices must be trusted. There is no per-message ratchet or independent security audit. See [encryption boundaries](docs/encryption.md#boundaries). Application logs contain operational counts only. Configure infrastructure access logs and retention according to your privacy requirements.
