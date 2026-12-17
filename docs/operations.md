# Running on ECS, ALB, and CloudWatch

The repository includes portable container images and local Compose orchestration, not AWS infrastructure. Deploy the backend image as separate **chat** and **matchmaker** ECS services. Use the default backend command for chat and `python -m strangers.matchmaker` for matchmaking. Start with two matchmaker tasks, 20 ms intervals, and batches of 500. Scale chat tasks according to measured concurrent connections and memory use.

## Traffic and lifecycle

- Terminate HTTPS at the ALB. Forward `/ws` and `/health/*` to chat tasks on port 8000. Serve the Vite build from a static host or a frontend container. The supplied Nginx configuration is for Compose service names; replace its upstreams or let the ALB route `/ws` directly in production.
- No sticky sessions are required. A live upgraded WebSocket naturally remains on one target; Redis connects participants on different targets.
- Set `ALLOWED_ORIGINS` to exact production HTTPS origins. Use same-origin `/ws` or build the frontend with `VITE_WS_URL=wss://.../ws`.
- Use `/health/ready` for target health and `/health/live` for process liveness. Allow finite connection draining and a termination grace period; conversations are intentionally ended on redeployments and crashes.
- Keep ALB idle timeout above the 5 s application heartbeat interval (60 s is suitable). Set container memory/CPU and connection limits from load testing; the configured 2,000 sockets per process is a protective cap, not a capacity guarantee.
- Use one private Redis primary, ideally with TLS and credentials (`rediss://`). Do not expose Redis publicly. Disable snapshots, AOF, and backups for this deployment. Use `noeviction`: unexpected memory exhaustion should reject work rather than silently evict coordination records.
- All workers must use the same Redis namespace and timing settings. Set a different namespace for each environment.

## CloudWatch logging

Applications emit JSON operational logs to stdout. The ECS `awslogs` driver delivers them to CloudWatch without an AWS SDK dependency in the application, as described in the [ECS logging documentation](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/using_awslogs.html). Set the task definition's `logConfiguration` for both services to the following shape, substituting your values:

```json
{
  "logDriver": "awslogs",
  "options": {
    "awslogs-group": "/ecs/two-strangers",
    "awslogs-region": "<region>",
    "awslogs-stream-prefix": "chat-or-matchmaker"
  }
}
```

Create the log group with an explicit retention period. Grant the ECS task execution role permission to create streams and put log events for that group. Application logs contain event names and counts, never chat text, session/match identifiers, IP addresses, or validation-error payloads. Uvicorn HTTP access logs and Nginx access logs are disabled by the supplied launch configuration; Uvicorn's warning level also suppresses WebSocket connection notices. Review ALB/CDN/Redis diagnostics independently; do not enable request-body or Pub/Sub payload capture. Disable Redis command slow logging (`slowlog-log-slower-than -1`, as in Compose), because command arguments can include transient chat payloads. Do not enable `MONITOR` or command auditing on the chat Redis instance.

Every 30 seconds, workers and matchmakers emit counts in [CloudWatch Embedded Metric Format](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html). The namespace is `2Strangers` and the only dimension is `service`. Deliver each line unchanged to CloudWatch Logs for extraction. Custom metric charges can apply.

| Event | Service | Metric | Meaning |
| --- | --- | --- | --- |
| `worker_metrics` | `strangers.chat` | `connections` | Open connections on the reporting worker at sampling time |
| `matchmaker_metrics` | `strangers.matchmaker` | `reserved_pairs` | Pairs reserved since the previous report, including reservations that later expired |

Use this CloudWatch Logs Insights query to review recent events.

```text
fields @timestamp, service, event, connections, reserved_pairs
| filter service like /strangers/
| sort @timestamp desc
| limit 100
```

Configure alarms for unhealthy ALB targets, repeated `worker_background_failed`/`redis_unavailable` events, ECS task exits, Redis memory/evictions and CPU, and sustained increases in slow-consumer disconnects. For connection gauges across workers, aggregate the latest value per task log stream rather than summing repeated samples. Infrastructure metrics, alarms, and retention are deployment configuration, not provisioned by this repository.

## Operational checks

Before public launch, run load tests with real Redis and WebSockets across multiple tasks. Include abrupt worker termination, Redis interruption, slow clients, and simultaneous next/disconnect commands. Rate limits in this application are per connection; add connection/IP limits and abuse controls at your edge according to the deployment's needs. This version has no persistent reporting or user identity system.

The design remains portable: replace ALB with any WebSocket-capable reverse proxy and collect JSON stdout with another logging service.
