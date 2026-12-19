# 2Strangers — Technical design

**Draft for review** · Sagnik Jana · 19 December 2026

## 1. Product overview

2Strangers pairs you with a random stranger for a private text conversation. You don’t need an account or a profile. The search starts as soon as you open the site. If no one is available, you can wait or stop searching.

Only the two of you take part. The app shows when it can confirm that a message reached the other person’s device. It never shows whether they read it.

Either of you can leave at any time. Choose **Find another stranger** to end the chat and start a new search. Your former partner decides whether to search again.

If either of you leaves or loses the connection, the conversation ends for both of you. The app clears the messages on each device as soon as it detects that the chat has ended. Neither of you can reopen it.

```mermaid
flowchart TD
    Open["Open 2Strangers"] --> Search["Wait for a stranger"]
    Search -->|"A partner is ready"| Chat["Chat privately by text"]
    Search -->|"Stop searching"| Idle["No active chat"]
    Chat -->|"Either person leaves or disconnects"| Ended["Clear the chat for both people"]
    Ended --> Idle
    Idle -->|"Choose to search again"| Search
    Chat -->|"Find another stranger"| Next["Clear the chat and start a new search"]
    Next --> Search
```

**Out of scope**

- Location display, location filters, identity-based matching or blocking, and persistent moderation records.
- Group chat, attachments, read receipts, guaranteed or offline delivery, and conversation recovery.

## 2. Functional requirements

| ID | User action or event | Expected behavior |
| --- | --- | --- |
| F1 | Open the site | Start searching automatically. Show a waiting state for as long as no partner is available. |
| F2 | Stop a search | Return to idle. A delayed match from the cancelled search cannot start a conversation. Allow another search. |
| F3 | A partner becomes available | Randomly pair two distinct, available sessions. If one leaves before the pairing completes, let the other continue searching unless they cancelled. |
| F4 | A pair forms | Show **Setting up encryption** and keep sending disabled. Each browser enables sending only after verifying its partner's encrypted confirmation. A failed setup ends the connection without sending plaintext. |
| F5 | Both people are chatting | Support text in both directions. Display only messages verified for the current chat. Offer a verification code that participants can compare independently. |
| F6 | Send a message | Show **Delivered** only after verifying the recipient's encrypted receipt for that message. Show **Delivery unconfirmed** if confirmation fails or times out. Neither state establishes whether a person read the message. |
| F7 | Choose **Find another stranger** | End the old chat, clear its contents and keys, and start a fresh search for the requester. Notify the former partner and let them decide whether to search again. |
| F8 | Leave, close the tab or lose the connection | End the chat for both participants as soon as the departure is detected. Clear each client's conversation state. A new connection starts fresh and cannot recover the old chat. |

## 3. Non-functional requirements

### Correctness and resource limits

- **Isolation.** A session belongs to at most one active pair and cannot be both active and waiting. A late claim, receipt, message or disconnect cannot alter a later chat.
- **Confidentiality.** Only the participating browsers handle message plaintext and private or derived keys. The service retains no conversation history. Section 9 describes the trust assumptions.
- **Bounded resource use.** A slow reader cannot grow its queue indefinitely. Bound outstanding receipts, recent IDs, frame sizes and command rates. Measure the effect of a stalled client on other sessions.
- **Recovery.** Abandoned work must become eligible for cleanup. Only live sessions still seeking a match may rejoin the pool. Routing failures must stop new admissions on the affected worker.

### Proposed validation thresholds

**Proposed for staging only.** Production service-level objectives remain open. Run each workload in section 4 for 15 minutes after warm-up with clients in the same region. Evaluate each run separately. Count timeouts and errors as misses.

| Measure | Trial acceptance criterion |
| --- | --- |
| Time to usable chat | With a controlled supply of partners, at least 99% of scripted searches reach enabled chat within 2 s of starting the search. Include pairing and encryption setup. |
| Delivery confirmation | At least 99% of valid test sends between connected clients produce a verified receipt within 1 s of sending. Count unconfirmed sends in the denominator. |
| Worker loss | In a separate fault test, every surviving remote partner sees the chat end within 30 s of killing the worker while Redis remains healthy. |
| Isolation | Fail the run on any duplicate active pairing, cross-chat display or false **Delivered** status. |

In live traffic, measure total time spent waiting as well as time from pairing to encryption readiness. A person waiting alone has no available partner. Report those waits and cancelled searches separately so a supply shortage is visible.

## 4. Capacity and scaling

### Demand model

The two scenarios below are planning examples pending traffic data. They assume steady arrivals, a five-minute mean socket lifetime and 80% of open sockets in active chats. Idle and searching visitors still occupy sockets. Searching again on an existing socket creates matching work without opening another connection.

| Input or derived load | Calculation | Baseline | Busy period |
| --- | --- | ---: | ---: |
| New sockets per second | Assumption | 8 | 12 |
| Repeat searches per second | Assumption | 4 | 8 |
| Sending frequency per paired user | Assumption | 1 per 10 s | 1 per 5 s |
| Open sockets | New sockets/s × 300 s | 2,400 | 3,600 |
| Simultaneous conversations | Sockets × 80% ÷ 2 | 960 | 1,440 |
| Search attempts/s | New sockets/s + repeat searches/s | 12 | 20 |
| New pairs/s | Attempts/s ÷ 2 if all pair | 6 | 10 |
| Text messages/s | Paired users × sends/user/s | 192 | 576 |
| Encrypted receipts/s | One per successful message | 192 | 576 |
| Setup events/s | Two public keys and two confirmations per new pair | 24 | 40 |
| Application events relayed/s | Messages + receipts + setup events | 408 | 1,192 |
| Session inspections/s | Sockets ÷ 5 s if scans keep pace | 480 | 720 |

**Network.** Assume an average encoded text frame of 1 KiB and receipt of 0.5 KiB, including the encrypted envelope, Base64 and JSON. Busy-period text and receipts total 576 × 1.5 = **864 KiB/s into the chat fleet** and roughly the same out to browsers. Baseline is 288 KiB/s in each direction. Measure frame sizes on the encrypted build. Budget separately for setup, heartbeats, routing metadata, Redis traffic and transport overhead. Each relay can involve several Redis operations.

**Memory.** Measure worker memory first with idle sockets, then with the same sockets exchanging encrypted frames. Estimate the per-socket cost from the change in resident memory across two connection counts under the same mix. A worker at its cap has 2,000 × 64 = **128,000 possible queued events**. This is a limit on event count. Actual memory depends on queue occupancy and event size. Measure the extra memory when slow readers fill queues, including runtime and socket buffers.

**Connections and headroom.** The configured cap is 2,000 sockets per worker process. Two evenly loaded workers can admit up to 4,000 sockets. At 3,600 sockets they are at 90% of that cap. A single remaining worker would fall 1,600 sockets short of serving the same demand. Existing sockets on the lost worker close.

For an illustrative 75% operating limit and spare capacity for one lost worker, the lower bound is `ceil(open sockets / 1,500) + 1`. That gives **three workers at baseline and four during the busy period**. This assumes balanced traffic. Replace 1,500 with the lower of that budget and the sustainable per-worker count measured under the intended traffic mix. Check CPU, memory and Redis limits before choosing a fleet size.

**Sensitivity to growth.** Sustaining 1,000 new sockets/s for a mean lifetime of 300 s implies 300,000 open sockets. A short burst of 1,000 searches/s on existing sockets does not imply that footprint. Test arrivals and rematches independently.

### Where scaling can fail

| Resource | What to measure before scaling |
| --- | --- |
| Chat worker | Track the busiest worker, event-loop delay, resident memory per socket, queue occupancy and rejected connections. Adding a replica affects new connections. Open sockets stay where they are. |
| Maintenance | At 2,000 sockets, a five-second scan budget permits an average of 2.5 ms per sequential inspection before other work. Measure actual heartbeat gaps against the 20 s worker lease. |
| Matchmakers | Both replicas share the pool. Each waits 20 ms **after** completing a pass. Include pass duration, eligible batch size and recovery work when estimating throughput. Monitor the oldest waiting session. |
| Redis | Track primary CPU, memory, network and command latency. All matches and relays share this primary. The current Lua state machine assumes one primary and does not support Redis Cluster sharding. |

**Sizing evidence.** The [configuration](../backend/strangers/config.py) defines admission and timeout defaults. Earlier [load and recovery results](../loadtest/RESULTS.md) predate end-to-end encryption. Supported capacity for the encrypted build remains unverified.

## 5. System architecture

The diagram shows a WebSocket deployment with two replicas of each service. Each chat replica is drawn with one worker for clarity. Connection limits, subscriptions and heartbeat ownership apply per worker process. The frontend is served over HTTPS. The diagram follows the live chat path.

```mermaid
flowchart TD
    A["Browser A"] <-->|WSS| LB["WebSocket-capable L7 Load Balancer"]
    B["Browser B"] <-->|WSS| LB
    subgraph Chat["Chat Service"]
        CA["Chat Service Replica A"]
        CB["Chat Service Replica B"]
    end
    LB <--> CA
    LB <--> CB
    CA <--> R[("Redis primary")]
    CB <--> R
    subgraph Match["Matchmaking Service"]
        M1["Replica 1"]
        M2["Replica 2"]
    end
    R <--> M1
    R <--> M2
```

| Component | Responsibility |
| --- | --- |
| React client and Web Crypto | Own the conversation, create keys, verify the peer's confirmation, encrypt text and authenticate receipts. |
| Layer 7 load balancer | Route each WebSocket upgrade to a healthy chat worker. The socket remains attached to that worker until it closes. A new connection can reach any healthy worker. |
| FastAPI chat service | Check origin and admission, manage local sockets, relay events, reconcile match state and renew leases. Partners can share a worker or use different workers. |
| Python matchmaking service | Claim eligible sessions, shuffle them into pairs, reserve each pair and recover abandoned work. |
| Redis primary | Store temporary coordination state, execute atomic transitions and publish live events to worker channels. |

## 6. How a conversation works

### 6.1 Pairing and cancellation

Each search enters a shared Redis Set. A matchmaker atomically claims an even batch of up to 500 eligible sessions, leaving any odd session waiting. A claim gives it temporary ownership. It shuffles the batch and reserves each pair under a fresh match ID. Redis supplies the expiry clock. Claim tokens and match IDs let Redis reject stale operations.

| Server state | Next transition |
| --- | --- |
| Waiting | A matchmaker claims the session, or the user stops and becomes idle. |
| Claimed | The current claim reserves a pair. Expiry or release returns an eligible session to waiting. |
| Reserved | The worker holding each socket confirms its session. The second valid confirmation activates both sessions atomically, even when one worker owns both. On expiry or departure, the remaining eligible session can wait again. |
| Active | The browsers start encryption setup. Leaving ends the pair. A new search moves only its requester back to waiting. |
| Idle | The socket remains open until the user searches again or disconnects. |

Stopping during a claim or reservation cancels that session's participation. Closing a socket ends its session in any state. [State machine](architecture.md#state-machine)

### 6.2 Establishing a private chat

An active server match identifies the two endpoints. Each browser still has to verify its peer's encrypted confirmation before enabling input. Either browser can send its public key first.

```mermaid
sequenceDiagram
    participant A as Browser A
    participant S as Relay
    participant B as Browser B
    A->>S: Public key A
    S->>B: Public key A
    B->>S: Public key B
    S->>A: Public key B
    Note over A,B: Each browser derives keys locally
    A->>S: Encrypted ready
    S->>B: Encrypted ready
    B->>S: Encrypted ready
    S->>A: Encrypted ready
    Note over A,B: Each verifies the confirmation before enabling chat
```

If setup stalls for about 15 seconds or authentication fails, the browser closes the connection. A subsequent match starts with fresh keys. [Key exchange walkthrough](encryption.md#how-a-conversation-starts)

### 6.3 Sending text and confirming delivery

```mermaid
sequenceDiagram
    participant A as Browser A
    participant X as Worker A
    participant R as Redis
    participant Y as Worker B
    participant B as Browser B
    A->>X: Encrypted message
    X->>R: Check current pair and publish
    R-->>Y: Ciphertext for B
    Y->>B: Recheck match and forward
    B->>B: Verify, decrypt and display
    B->>Y: Encrypted receipt
    Y->>R: Check current pair and publish
    R-->>X: Receipt for A
    X->>A: Forward delivered event
    A->>A: Verify receipt before showing Delivered
```

Redis checks both sessions are live, point to each other and share the supplied match ID. A single subscriber per worker routes events by destination session ID. The worker checks the match again before forwarding queued events through a dedicated socket writer. Browsers recheck the conversation after asynchronous encryption or decryption. If B switches to C while a message from A is still in flight, that message must never appear in B's conversation with C.

A receipt can be lost after B has seen the text. **Delivery unconfirmed** therefore describes what A knows. The service has no message replay log.

## 7. State and interfaces

### State ownership and expiry

| Owner | State | Lifetime or cleanup |
| --- | --- | --- |
| Browser | Draft, up to 500 displayed entries, keys, counters and receipt status | Current conversation. Discard on chat change or termination. |
| Chat worker | Socket, local session and match IDs, outbound queue and receipt metadata | Socket lifetime. Reset conversation state on a match change. |
| Redis session hash | Owner, state, peer, match and temporary assignment fields | Renewed 45 s logical lease, 90 s key expiry. Remove on clean disconnect. |
| Redis worker marker | Worker liveness | 20 s expiry, renewed during maintenance. |
| Redis waiting set and deadline indexes | Waiting sessions and work due for recovery | Remove on transitions or bounded recovery passes. Index cleanup can lag. |
| Redis claims and reservations | Temporary ownership and proposed pairs | 5 s logical lease and 90 s defensive key expiry. Finish or release earlier where possible. |

The logical deadline determines when work is eligible for recovery. Key expiry limits how long abandoned records can remain. A cleanup pass must still reconcile indexes and live sessions. Redis uses a namespace per deployment. [Local Compose](../compose.yaml) disables Redis disk persistence and keeps it on a private network. [Redis records](architecture.md#redis-records) · [State transitions](../backend/strangers/state.lua)

### WebSocket and health contracts

The client opens `/ws` and sends JSON text frames. Public keys, nonces and ciphertext use Base64. Handshake and chat events carry `match_id`. A browser-generated message `id` correlates the text with its receipt.

| Direction | Event | Meaning |
| --- | --- | --- |
| Client → service | `next`, `stop`, `pong` | Search again, stop waiting or chatting, answer a heartbeat. |
| Service → client | `waiting`, `matched`, `disconnected`, `ping`, `error` | Session updates, heartbeat requests and errors. |
| Relayed between clients | `key`, `ready`, `message` | Public key, encrypted confirmation and encrypted text. |
| Recipient → service → sender | `received` → `delivered` | Carry the encrypted receipt to the sender for verification. |
| Service → sender | `delivery_failed` | The service could not route or confirm a send. |

`GET /health/live` reports process liveness. `GET /health/ready` determines whether the worker and Redis can accept traffic. Workers and matchmakers invoke the common Lua state machine through `StateStore`. [Protocol examples](architecture.md#browser-protocol) · [Command schemas](../backend/strangers/protocol.py)

### Configured limits

| Resource | Default |
| --- | --- |
| Browser text | 2,000 UTF-16 code units per message |
| Transport | 16 KiB per frame, 8,016 bytes of decoded ciphertext |
| Per connection | 64 queued outbound events, 64 pending receipts |
| Message and command rates | 5 messages/s with burst 15, 30 commands/s with burst 60 |
| Repeated search | Burst of 3, refilling at 0.5/s |

The browser checks plaintext length. The relay enforces envelope size, rate and session membership without reading the message.

## 8. Design decisions and trade-offs

| Choice | Benefit | Cost and alternative |
| --- | --- | --- |
| WebSockets over polling | Both participants can send and receive promptly over one connection. | Workers hold resources for idle users. Deployments must drain live sockets. |
| Shared waiting pool over worker-local matching | Visitors can meet across workers without moving sockets or relying on load-balancer affinity. | Cross-worker communication and shared Redis availability become necessary. |
| Dedicated batch matching over pairing on arrival | Shuffling gives several arrivals a chance to meet. Matchmakers scale separately from socket owners. | Immediate pairing is simpler and usually faster. Batching adds waiting time, polling and recovery work. At low traffic there may be only one possible pair. |
| Redis Set and shuffle over first-in, first-out matching | Efficient membership changes and mixing within each claim. | No strict oldest-first guarantee or uniform selection across the entire population. Consider age-based selection if the oldest wait grows. |
| Short Lua transitions over separate client calls | Each conditional update executes atomically on the primary. | Other commands wait during a script. Bound batch sizes and measure script latency. |
| One Pub/Sub channel per worker over per-chat or per-user subscriptions | Stable subscriptions through rematches. One subscriber connection per worker avoids a dedicated Redis connection for every user. | Per-chat subscriptions can share a connection too and simplify addressing. Worker channels require local routing by session ID and expose other sockets to subscriber delays. |
| Pub/Sub with browser receipts over a retained stream | Live delivery fits disposable chats. Recipients confirm decryption without creating a server inbox. | Pub/Sub can lose events. A receipt can resolve uncertainty only if it arrives and verifies. Reliable offline replay would require a different retention policy. |
| Browser encryption plus TLS over TLS alone | The relay can route conversations without processing plaintext. | Extra setup, larger frames, browser key handling and limits on content moderation. Participants still need a trusted way to compare codes. |

## 9. Security and privacy

Each match uses fresh browser-generated ECDH P-256 keys. HKDF-SHA-256 derives a separate AES-256-GCM key for each direction. Envelopes bind their purpose and applicable identifiers to the conversation. Increasing message sequence numbers support replay rejection. Authentication failure ends the connection. See the [encryption design](encryption.md).

**Trust boundary.** Encrypted confirmation demonstrates possession of the corresponding keys. The stranger’s identity remains unknown. Comparing verification codes over an independent trusted channel can help detect key substitution. Two anonymous visitors may have no such channel. Both rely on the delivered JavaScript and their devices.

**Visible data.** The service handles public keys, routing identifiers, timing and ciphertext sizes. Network infrastructure can observe addresses. No location is collected for matching. The service cannot prevent a participant from copying messages.

**Deployment controls.** Use HTTPS and WSS, an exact origin allowlist and private Redis networking. Application logs exclude payloads and session identifiers. Check proxy, infrastructure and telemetry retention separately. Per-socket limits alone cannot control abuse across many connections.

## 10. Failure handling

| Failure | Expected response and remaining risk |
| --- | --- |
| Matchmaker dies after taking a batch | Another pass releases expired ownership. Requeue only still-eligible sessions. A stale claim cannot commit. |
| Match notification is missed | Recheck Redis during maintenance. An incomplete reservation can expire. An already-active pair must not be matched again. |
| Key, text or receipt event is lost | Setup can time out. A missing receipt produces an unconfirmed result. The relay cannot replay the event. |
| Browser goes silent | A worker checks the 35 s inactivity timeout during maintenance. Detection time includes scheduling and scan delays. |
| Worker dies | Its marker expires. The surviving partner's worker reconciles the match on a subsequent pass. Existing sockets cannot move to a replacement. |
| Subscription or worker lease fails | Stop admitting traffic and signal local sockets to close. The supervisor attempts to restart with a fresh worker ID. Cleanup exceptions can prevent recovery. |
| Redis restarts | Waiting and active state can be lost. End unverifiable sessions. Users can start new conversations once routing recovers. |
| Browser stops reading | Close the affected socket when its queue fills or a write exceeds 5 s. A blocked write stays local to the socket. Delays inside the shared subscriber can still affect other sockets. |

## 11. Verification and operations

### Evidence and release checks

The [test commands](../README.md#verify), [backend network tests](../backend/tests/test_network.py) and [frontend stack tests](../frontend/src/stack.test.tsx) describe the small-stack checks. Run them against the release revision. Record results separately from the capacity model.

| Test | Acceptance evidence |
| --- | --- |
| Search, cancellation and recovery (F1–F3) | Race two matchmakers over an odd pool. Stop a search mid-claim and kill a replica after claiming. Check for duplicate matches, stranded eligible users and cancelled users reappearing. |
| Encrypted setup and messaging (F4–F6) | Exercise same-worker and cross-worker pairs. Verify no early sends, no plaintext in relay frames, rejection of invalid or replayed envelopes, and unconfirmed delivery on lost receipts. |
| Rematching and closure (F7–F8) | Switch partners during delivery and delayed decryption. Check fresh keys, cleared history and rejection of stale events. Stop one browser and one worker independently. |
| Capacity and isolation | Run section 4 workloads with real encrypted clients. Vary frame sizes, bursts, idle fraction and slow readers. Repeat with a worker removed. Interrupt Redis separately and verify safe termination. |

For each run, record the revision, hardware, network conditions, process counts, workload and duration. Report offered and accepted load, error counts, p50/p95/p99 timings and the section 3 success fractions. Keep failed attempts in the totals.

### Operational visibility

Current [structured logs](../backend/strangers/telemetry.py) report open connections, pairs reserved per window, Redis outages, background failures and slow-consumer disconnects. A reserved pair can still fail to reach encrypted chat.

For AWS, collect these logs in CloudWatch. Add aggregate counts for searches, activations, successful setups, verified receipts and timeouts. Use synthetic clients for browser timings. Correlate queue pressure, heartbeat gaps, subscriber delay, Redis latency and readiness to distinguish an overloaded worker from a shared outage. Avoid identifiers and message contents in metric labels.

### Deployment and rollback

For a compatible release, verify an encrypted exchange across two workers in staging. Admit new sockets to ready replacements, stop sending upgrades to old workers and allow existing sockets to drain. Any conversation left when a worker stops will end.

For a protocol or state change that breaks compatibility, release the frontend, workers and matchmakers together. Isolate incompatible Redis namespaces or primaries. Verify the new stack with two clients before switching traffic. Roll back new connections and the frontend to the previous compatible stack if isolation, readiness or delivery checks fail. Clients with incompatible loaded code must reload. Separate pools temporarily reduce partner choice.

## 12. Decisions still open

| Decision | Evidence needed |
| --- | --- |
| Which workload and service levels should production support? | Agree on expected traffic, availability, latency and recovery goals after testing the encrypted build. Decide what loss of a live session means for users. |
| Can one slow session delay others? | Measure subscriber wait on connection locks and Redis reconciliation. If tail latency grows, isolate slow work while preserving event order per socket. |
| Is lease renewal independent enough of traffic? | Measure worst heartbeat gaps during scans. If the lease is at risk, renew separately and bound work per pass. |
| Can a cleanup error leave a live worker permanently unready? | Simulate a subscriber close failure. Verify restart or process replacement and alert on sustained unready status. |
| When should the pool be partitioned? | Establish that Redis limits throughput first. Independent pools reduce contention but shrink partner choice and can increase waiting time. |
| What protection is feasible between strangers? | Decide on gateway abuse controls, reporting and verification guidance within the no-history policy. |

## References

- [Project brief](../plan.md) · [Architecture and protocol](architecture.md) · [Encryption walkthrough](encryption.md)
- [Redis script execution](https://redis.io/docs/latest/develop/programmability/) · [Pub/Sub delivery guarantees](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics) · [Set sampling](https://redis.io/docs/latest/commands/spop/)
- [Web Cryptography API](https://www.w3.org/TR/webcrypto/) · [OWASP WebSocket guidance](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html) · [AWS load balancer listeners](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-listeners.html)
