## 1. Application Overview

Build a web application called **2Strangers**, which allows two random strangers to have an anonymous, real-time, text-only conversation.

- When a user opens the website, automatically search for a random stranger.
- If nobody is available, the user waits.
- Once matched, both users can exchange messages in real time.
- Either user can disconnect and search for another stranger.
- Once disconnected, the conversation is permanently lost.

There should be no authentication, user profiles, persistent user data, chat history or conversation recovery.

## 2. Technology Stack

| Component | Technology |
|---|---|
| Frontend | React, TypeScript, Vite |
| Backend | Python, FastAPI, asyncio |
| Matchmaking service | Python, asyncio |
| Real-time communication | WebSockets |
| Distributed communication | Redis Pub/Sub |
| Temporary state management | Redis |
| Redis client | redis-py (async) |
| Containerization | Docker |
| Monitoring and logging | Structured JSON logs and operational metrics |

Keep the frontend lightweight and simple.

## 3. High-Level Design

### Chat Service

- Multiple independently scalable FastAPI workers behind a load balancer.
- Any worker can accept a WebSocket connection.
- Matched users can reside on different workers.
- Each worker maintains its locally connected WebSockets and routing information.
- Use one Redis Pub/Sub channel and one subscriber connection per worker.
- Use bounded per-WebSocket outbound queues with dedicated writers to isolate slow consumers.

### Matchmaking Service

- A dedicated, independently scalable matchmaking service.
- Maintain a shared waiting pool using a Redis Set.
- Periodically claim an even-sized batch of waiting users atomically.
- Shuffle the batch, create random pairs and reserve matches temporarily.
- Notify the respective FastAPI workers through Redis Pub/Sub.
- Activate each match after confirming both users are still available.
- Recover failed or expired reservations without creating duplicate matches.

Initial configurable parameters:

- Matchmaking interval — 20 milliseconds.
- Maximum batch size — 500 users.
- Initial matchmaking instances — 2.

### Reliability and Scalability

- Use lightweight application-level message acknowledgements.
- Use expiring worker heartbeats to detect worker failures.
- Keep Redis state temporary and clean up stale sessions.
- Support horizontal scaling without requiring session affinity.
- Temporary network disconnection recovery is outside the current scope.

Deploy the containers behind a WebSocket-capable load balancer. Keep the application portable across hosting platforms.

**Infrastructure code is not required.**

## 4. Engineering Principles

**Understandability should be the highest priority, even when it comes at the expense of absolute performance optimization.**

- Write clean, modular and maintainable code.
- Follow established low-level design principles, including SOLID, DRY, KISS and YAGNI.
- Maintain clear separation of responsibilities.
- Prefer mature, well-maintained libraries over custom implementations.
- Avoid unnecessary abstractions, premature optimization and overengineering.
- Keep business logic independent of infrastructure wherever practical.


## 6. Execution Instructions

- Implement the application incrementally, following the steps above.
- Use your engineering judgment to determine implementation details.
- Ask for clarification only when a decision materially affects the architecture or product requirements.
- Throughout implementation, prioritize simplicity, readability and maintainability.
