# FreeCron — Comprehensive Notes

Operational and engineering notes for the FreeCron repo. This file is the
high-level map; the more detailed references live alongside it:

- [`README.md`](README.md) — project overview and API surface
- [`client/README.md`](client/README.md) — frontend routes, screens, and design system
- [`docs/decisions.md`](docs/decisions.md) — architecture decision record (D-1 … D-17)
- [`docs/testing.md`](docs/testing.md) — test prerequisites and fixture contract
- [`app/modules/Scheduler/README.md`](app/modules/Scheduler/README.md) — scheduler internals
- [`app/modules/Notification/README.md`](app/modules/Notification/README.md) — notification internals
- [`app/modules/Users/README.md`](app/modules/Users/README.md) — auth/session flow

Some older prose in the module/decision docs describes earlier behavior. Where
that differs from the current code, this file follows the code and calls out the
difference under [Known gaps and sharp edges](#known-gaps-and-sharp-edges).

---

## 1. What FreeCron is

FreeCron is a **cron-based HTTP job monitoring platform**. A user creates a job
with a cron schedule and an HTTP request (method, URL, headers, body). FreeCron
runs that request on schedule, stores every execution outcome, and sends email
or Slack alerts according to per-job rules.

The user-facing loop is:

```
sign in
  → create/edit/pause/delete an HTTP job
  → job is scheduled from its cron expression
  → worker executes the HTTP request and retries failures
  → result is stored as an execution row
  → rule matches (success / terminal failure) enqueue a notification
  → dashboard/report/logs show the real result
  → metrics and logs are available in Prometheus/Grafana/Loki
```

---

## 2. Feature summary

### Backend

- Email/password authentication via **better-auth** (`/api/auth/*`), session
  cookie based, caller-owned data scoped by `req.userId`.
- Job CRUD with cron validation, HTTP method/URL/header/body config, pause and
  resume, delete (cascades executions and notification rules), and **Run now**.
- Cron scheduling with **BullMQ**; due jobs are claimed atomically and in bounded
  batches, so a large backlog cannot load the whole table into memory.
- HTTP execution with timeout, retries, response capture, failure classification,
  and terminal-failure detection (including unrecoverable DNS `ENOTFOUND`).
- Execution history and stats (counts, success/failure, uptime, latency
  min/avg/max, last failure, last status).
- Notification rules (`email` or `slack`, event `success`/`failure`/`start`)
  delivered by a separate BullMQ queue/worker.
- Structured logging to rotating files, Prometheus metrics at `GET /metrics`,
  and Grafana/Loki/Prometheus stack in `docker-compose.yml`.

### Client (React SPA)

Routes in `client/src/App.tsx`:

| Route | Screen |
| --- | --- |
| `/sign-in` | Sign in / sign up |
| `/` | Dashboard: fleet health, KPIs, job list, detail panel |
| `/jobs` | Searchable/filterable jobs table with windowed pagination |
| `/jobs/new` | Create job (`?from=<id>` duplicates/prefills) |
| `/jobs/:jobId` | Job report: Overview / Logs / Scheduled tabs |
| `/jobs/:jobId/edit` | Edit job |
| `/scheduled` | Week calendar and up-next runs |
| `/notifications` | Per-job alert rules |

The client follows an **honest-data rule**: render a real API value or `—`/an
explicit static label, never an invented placeholder or fake range control.
Design tokens are in `client/src/index.css`; keep components on those tokens.

Recent client behavior worth knowing:

- Pagination uses the shared `pageList(page, totalPages)` helper in
  `client/src/shared/lib/pagination.ts`. It renders a windowed list of page
  numbers with ellipses instead of every page, so large totals do not overflow
  the table footer. The jobs table also has first/previous/next/last controls.
- The executions table reuses the same helper.
- CSV export exports the rows currently loaded on the page (filename includes the
  page number); there is no bulk export endpoint.

---

## 3. Stack and layout

**Backend:** TypeScript (ESM, `.js` import specifiers, `verbatimModuleSyntax`),
Express 5, Drizzle ORM, Postgres, BullMQ + ioredis, better-auth, pino +
pino-roll, Jest 30/ts-jest, Zod.

**Frontend:** React 19, Vite 8, React Router 8, TanStack Query 5, Tailwind CSS 4,
lucide-react, cron-parser.

Repo map:

```
app/
├── index.ts                 # Express app, boot sequence, shutdown, metrics interval
├── infra.ts                 # composition root + checkInfra() + closeInfra()
├── database/
│   ├── db.config.ts         # postgres client + drizzle
│   └── db.schema.ts         # users/job/execution/notification + auth tables
├── e2e/                     # real app + real Postgres/Redis integration suites
├── modules/
│   ├── Jobs/                # routes → controller (Zod) → service → repository
│   ├── Scheduler/           # watchman, queue, worker
│   ├── Execution/           # execution records, stats, stale-run cleanup
│   ├── Notification/        # rules CRUD + notification queue/worker
│   └── Users/               # /api/users/me endpoints
└── shared/
    ├── errors/              # DomainError hierarchy + Express errorHandler
    ├── helpers/             # email/slack templates, test fixtures
    ├── lib/                 # auth, cron, logger, metrics, redis, mail, slack
    ├── middleware/          # requestLogger, authMiddleware
    ├── repositories/        # shared Redis JSON cache
    └── types/               # entities, pagination types
client/                      # React + Vite SPA
docs/                        # decisions + testing reference
k6/                          # load-test.ts + stress-test.ts
metrics/prometheus.yml       # Prometheus scrape config
grafana/provisioning/...     # Loki datasource provisioning
alloy-config.alloy           # Alloy Docker + app-log ingestion
docker-compose.yml           # Postgres/Redis/Prometheus/Grafana/Loki/Alloy
```

---

## 4. Runtime architecture

### Single Node process

`app/infra.ts` is the composition root. Importing it constructs:

- Redis connections: cache, schedule queue, notification queue, schedule worker,
  notification worker (one `ioredis` connection per owner; D-4).
- Repositories/services/controllers.
- `ScheduleWorker` and `NotificationWorker` start as soon as the module is
  imported — there is no separate worker process to launch.

`app/index.ts` exports `app` and, unless `NODE_ENV === "test"`, calls `boot()`.

### Boot sequence (`app/index.ts`)

1. `checkInfra()` pings Redis and Postgres. On failure, logs `fatal` and exits 1.
2. One stale-running sweep: `executionRepo.markStaleRunning` marks executions
   still `running` with `startedAt` older than 15 minutes as `failed` with
   `statusCode: 0` and `error = "stale running — worker died before terminal write"`.
   A sweep failure logs and boot continues (D-15).
3. Starts HTTP listener on `PORT` (dev `.env` uses `5002`).
4. Starts the scheduler watchman.
5. Starts a 15-second interval that reads BullMQ `getJobCounts()` for both queues
   and updates the `freecron_queue_depth` gauge.
6. Registers SIGTERM/SIGINT/uncaughtException/unhandledRejection handlers.

### Shutdown

`shutDown()` is single-lane (`shuttingDown` flag), logs `fatal` on the
`infra-journey` channel, closes HTTP connections, awaits `closeInfra()` (watchman,
workers, queues, cache Redis), then exits (1 for uncaught errors, 0 for signals;
unref'd 5s force-exit timer in case close wedges).

### Test mode

When `NODE_ENV=test`:

- `boot()` is skipped (no infra ping, no stale sweep, no `listen`, no 15s gauge
  loop, no signal handlers). Supertest talks to the exported `app` directly.
- Retry profiles change (see below).
- Secure cookies are disabled (D-3), Slack `auth.test()` is skipped (D-17), and
  the watchman is not started.

---

## 5. Data model

Schema: `app/database/db.schema.ts`.

### Tables

| Table | Key fields | Notes |
| --- | --- | --- |
| `users` | `id` uuid PK, `name`, `email` unique, `image`, `emailVerified`, timestamps | Better-auth user model |
| `job` | `id` serial PK, `userId` FK → users cascade, `name`, `description` varchar(300), `cronExpression`, `httpCommand` varchar(150), `httpMethod`, `httpHeader` jsonb, `httpBody` jsonb, `isActive`, `maxRetries`, `retryDelay`, `timeout`, `nextRunAt`, `lastRunAt`, timestamps | Index `job_due_idx` on `(isActive, nextRunAt)` |
| `execution` | `id` serial PK, `status` (`success`/`failed`/`timeout`/`running`), `startedAt`, `completedAt`, `duration` (ms), `error`, `response` jsonb, `statusCode`, `jobId` FK → job cascade, timestamps | One **execution row per job run** reused across retries |
| `notification` | `id` serial PK, `type` (`email`/`slack`), `event` (`start`/`failure`/`success`), `enabled` default true, `channelId`, `target` varchar(150), `jobId` FK → job cascade, timestamps | Rule definitions |
| `session`, `account`, `verification` | Better Auth tables | UUID ids, indexed by user/identifier |

`timestamps` adds `createdAt`, `updatedAt`, and an unused `deletedAt`; deletes in
the code are hard deletes. Deleting a user cascades to jobs, which cascades to
executions and notification rules.

### Job defaults (`app/modules/Jobs/job.defaults.ts`)

```ts
httpBody: {}, httpHeader: {}, httpMethod: "GET", description: null,
timeout: 30000, maxRetries: 3, retryDelay: 60, isActive: true
```

`httpMethod` accepts `GET | POST | PUT | PATCH | DELETE`. `GET` with a non-empty
body is rejected at creation validation.

`timeout` is used as `AbortSignal.timeout(fetchedjob.timeout)` in the worker.
`maxRetries`/`retryDelay` are stored on the row and shown in alerts, but the
BullMQ retry policy is currently configured in the queue wrapper (see below).

---

## 6. Scheduling, execution, and retries

### Queue topology

| Queue | Wrapper | Job name | Job id / dedupe key | Payload |
| --- | --- | --- | --- | --- |
| `schedular` | `ScheduleQueue` (`schedular.queue.ts`) | `execute-job` | `cron-<jobId>` for scheduled; `cron-<jobId>-runnow-<ts>` for run-now | `{jobId, userId, executionId: null, statusCode: null, response}` |
| `notification` | `NotificationQueue` (`notification.queue.ts`) | `notification-queue` | `notif-<notificationId>-exec-<executionId>` | `{notificationId: "notif-<id>", userId, executionId, event}` |

The `schedular` queue wrapper also has `addMany(items)` which uses BullMQ
`addBulk` — the watchman uses it to enqueue a whole claimed batch in one Redis
round trip.

Retry profiles:

| Surface | `NODE_ENV=test` | Otherwise |
| --- | --- | --- |
| Scheduler queue | attempts 2, exponential backoff 100ms | attempts 5, exponential backoff 3000ms |
| Notification queue | attempts 2, exponential backoff 100ms | attempts 3, exponential backoff 3000ms |

Both queues set `removeOnComplete: true` and `removeOnFail: true`.

### Job create / update / pause / delete / run-now

- **Create** (`JobService.create`): calculates `nextRunAt` with
  `cronManager.findNextRun`, inserts the row, then awaits
  `schedular.scheduleJob(id, userId, findDelayMs(cron))` in a try/catch. If queue
  admission fails, the job is still persisted, the failure is logged, and the
  watchman reconciles it later. Cache entries are invalidated.
- **Pause/resume** (`PATCH /api/jobs/:jobId` → `toggleActive`): toggles
  `isActive`; pause calls `unscheduleJob` (removes `cron-<id>`); resume
  recalculates delay and calls `scheduleJob`.
- **Update** (`PUT /api/jobs/:jobId`): updates allowed fields; if
  `cronExpression` changed it validates and computes a `nextRunAt` in memory.
  (See [Known gaps](#known-gaps-and-sharp-edges) for what is and is not
  persisted.)
- **Delete** (`DELETE /api/jobs/:jobId`): invalidates cache, hard-deletes the
  row (cascade removes executions/notifications), and removes `cron-<id>` from
  the queue.
- **Run now** (`POST /api/jobs/:jobId`): enqueues with priority `1`, delay `0`,
  and a unique `triggerId` (`cron-<jobId>-runnow-<Date.now()>`). A unique BullMQ
  id is required because BullMQ dedupes adds on the job id; reusing the scheduled
  `cron-<jobId>` would be silently swallowed into the delayed job (D-10). Works
  regardless of `isActive` because `runJobNow` does not check it.

### Watchman (`SchedularService.startWatchman`)

Current code in `app/modules/Scheduler/schedular.service.ts`:

- Cron schedule is `* * * * *` → **every minute at second 0**. (Older README and
  D-8 text says every second; current code is minute-based.)
- Guarded by `this.watchman` so `startWatchman()` is idempotent.
- Single-flight `ticking` flag: if a tick is still running when the next fires,
  logs `scheduler tick skipped: previous tick still running` and returns.
- On each tick, loops claiming batches until:
  - claim returns 0 rows, or
  - last batch size `< SCHEDULER_BATCH_SIZE` (partial), or
  - `SCHEDULER_TICK_BUDGET_MS` elapsed.

Env knobs (read at module load):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCHEDULER_BATCH_SIZE` | `500` | Max rows per `claimDueJobs` batch |
| `SCHEDULER_TICK_BUDGET_MS` | `10000` | Max work time for one tick |

Each batch calls `jobRepo.claimDueJobs(limit, now, nextRunFor)`:

1. Opens a DB transaction.
2. `SELECT ... FROM job WHERE isActive = true AND nextRunAt <= now ORDER BY nextRunAt LIMIT limit FOR UPDATE SKIP LOCKED`.
3. Computes each claimed row’s next run from its cron expression.
4. Updates `lastRunAt = now` and `nextRunAt = nextRun` for each row **inside the
   same transaction**.
5. Commits and returns `{id, userId}[]`.

Because `nextRunAt` advances in the claiming transaction, the same due row cannot
be claimed twice by overlapping ticks or by another scheduler process. `SKIP
LOCKED` also lets concurrent claimants skip rows another holds instead of
blocking. This is the fix for the previous unbounded OOM path: no unbounded
`findDueJobs` query, no duplicate enqueueing, and memory is bounded by the batch
size.

The claimed batch is enqueued through `queue.addMany(...)`. Ticks catch errors
and log `scheduler tick failed` so a rejected tick cannot become an
`unhandledRejection` that shuts down the process. Successful ticks with work log
`scheduler tick complete` with `scheduled`, `batches`, and `durationMs`.

### Worker (`ScheduleWorker.Processor`)

`app/modules/Scheduler/schedular.worker.ts`:

- BullMQ worker on queue `schedular`, **concurrency 50**.
- Parses `jobId` from queue data (`cron-<id>` → numeric id).
- On first attempt creates a `running` execution row and writes `executionId`
  into the BullMQ job data via `updateData`; retries reuse that execution id.
- Fetches the job from DB (`jobService.findJobSystem`).
- Sends `fetch(httpCommand, { method, body, headers, signal: AbortSignal.timeout(timeout) })`.
  `GET` sends `body: null`; other methods JSON-stringify `httpBody`.
- On HTTP 2xx (`response.ok`):
  - observes `freecron_http_fetch_duration_seconds{outcome="success"}`,
  - increments `freecron_executions_total{status="success"}`,
  - parses body (`text()` if content-type includes `text`, else `json()`),
  - calls `executionService.complete` with status `success`, response, statusCode,
    duration,
  - updates job `lastRunAt`,
  - observes `freecron_execution_duration_seconds{status="success"}`.
- On HTTP non-2xx:
  - observes fetch histogram `outcome="http_error"`,
  - parses error body and builds `HTTP error , <statusCode>`,
  - only on the **last attempt** writes execution as `failed` with the real
    failure status, updates `lastRunAt`, observes execution histogram
    `status="failed"`; intermediate attempts log and throw so BullMQ retries,
  - throws so BullMQ applies the retry policy.
- On fetch/timeout/parse errors:
  - observes fetch histogram `outcome="fetch_error"`,
  - increments `freecron_executions_total{status="failed"}`,
  - terminal when last attempt **or** error cause is `ENOTFOUND`
    (`EAI_AGAIN` remains transient),
  - terminal path writes execution `failed` with `statusCode: 0`, response body
    carrying error text, updates `lastRunAt`, observes execution histogram
    `status="failed"`; then throws (and wraps `ENOTFOUND` as BullMQ
    `UnrecoverableError`).
  - On a failed row `statusCode` is a failure status or `0`, never a 2xx (D-12).
    `0` means network/timeout/unreadable-body sentinel — inspect `error`.

`freecron_execution_duration_seconds` is observed only at terminal outcomes; fetch
duration is observed per attempt. Both histograms have bounded labels only (no
per-job labels, D-14).

### Stale runs

At boot only (not a recurring cron), executions in `running` older than 15
minutes are marked `failed`, `statusCode: 0`, with a self-describing error;
`duration` is left null. This heals worker deaths/restarts in a single-process
deployment (D-15).

---

## 7. API reference

All routes return JSON unless noted. Successful endpoints use the envelope:

```json
{ "status": "success", "data": ..., "meta": { ... } }
```

List endpoints add `meta` from the shared pagination helper:

```json
{ "page": 1, "limit": 20, "total": 120, "totalPages": 6,
  "hasNext": true, "hasPrev": false }
```

Limits default to 20, max 100. `resolvePagination` computes offset as
`(page - 1) * limit`.

### Auth and middleware

- `/api/auth/*` is handled by better-auth via `toNodeHandler(auth)` behind
  `requestLogger`. Client endpoints: `/sign-in/email`, `/sign-up/email`,
  `/sign-out`, `/get-session`.
- All `/api/jobs`, `/api/executions`, `/api/notifications`, `/api/users`
  routes sit behind `requestLogger` + `authMiddleware`. `authMiddleware` calls
  `auth.api.getSession` and sets `req.userId`; no session throws
  `UnauthenticatedError` (401).
- Better-auth config (`auth.service.ts`): Drizzle/pg adapter, email + password,
  `secret: BETTER_AUTH_SECRET`, `baseURL: BETTER_AUTH_URL`, trusted origins
  `CLIENT_URL`, `http://localhost:5173`, `http://localhost:5174`, cookie prefix
  `freecron`, `useSecureCookies: NODE_ENV !== "test"`. Cookie name is
  `freecron.session_token` in tests, `__Secure-freecron.session_token` otherwise
  (D-3).

### Routes

| Area | Method + path | Handler/behavior |
| --- | --- | --- |
| Health | `GET /metrics` | Unauthenticated Prometheus text; registered before JSON body middleware |
| Jobs | `POST /api/jobs` | Zod validate; 201 with created job |
| | `GET /api/jobs` | `page`, `limit`, `isActive`, `httpMethod`, `name` filters; caller-scoped; returns `data` + `meta` |
| | `GET /api/jobs/stats` | Caller-scoped aggregates: total/active/paused jobs, created last 7 days, failed runs, avg runtime |
| | `GET /api/jobs/:jobId` | Caller-owned job; 404/403 semantics |
| | `PATCH /api/jobs/:jobId` | Toggle `isActive` (pause/resume queues) |
| | `PUT /api/jobs/:jobId` | Partial update (`name`, `description`, `cronExpression`, `httpMethod`, `httpCommand`, `httpBody`, `httpHeader`, `timeout`) |
| | `POST /api/jobs/:jobId` | Run now; 202 `{status:"success", data:true}` |
| | `DELETE /api/jobs/:jobId` | Delete job + cascade + queue removal; 200 |
| Executions | `GET /api/executions?jobId=&page=&limit=` | Execution list for a job, ordered newest first |
| | `GET /api/executions/stats?jobId=` | Stats for owned job: totals, success/failed, uptime %, avg/min/max ms, lastFailureAt, lastStatus |
| Notifications | `POST /api/notifications` | Body `{jobId, type, event, target, channelId?, enabled?}`; validates email/URL by type; 201 |
| | `GET /api/notifications?jobId=&page=&limit=` | Rules for owned job; returns `data` + `meta` |
| | `GET /api/notifications/:notificationId` | Single owned rule |
| | `PATCH /api/notifications/:notificationId` | Toggle `enabled` |
| | `PUT /api/notifications/:notificationId` | Partial update; changing type requires target together |
| | `DELETE /api/notifications/:notificationId` | Delete rule; 200 `{data:true}` |
| Users | `GET /api/users/me` | Session user record |
| | `PUT /api/users/me` | Update `name`/`image` |
| | `DELETE /api/users/me` | Delete account (cascades jobs etc.) |

### Error model

`DomainError` subclasses in `app/shared/errors/business.errors.ts` render through
`errorHandler` (`app/shared/errors/http.errors.ts`) as
`{status: "fail", error, message}`:

| Error | HTTP |
| --- | --- |
| `ValidationError` | 400 |
| `UnauthenticatedError` | 401 |
| `PermissionError` (ownership mismatch, D-2) | 403 |
| `NotFoundError` | 404 |
| `BusinessError` | 422 |
| `InternalError` / unknown | 500 `{status: "error", message: "Something went wrong on the server"}` |

Unknown errors are logged via `req.log.error` before the 500. Jobs and
notifications are caller-scoped; cross-user access returns **403, not 404**
(settled decision D-2, tested by `app/e2e/job-ownership.test.ts`).

Pagination constants live in `app/shared/types/pagination.ts`:
`DEFAULT_PAGE=1`, `DEFAULT_LIMIT=20`, `MAX_LIMIT=100`,
`FIRST_PAGE_CACHE_LIMIT=20`, `FIRST_PAGE_CACHE_TTL=60s`.

Caching: `findJobUser` caches `job:<id>` (TTL 300s), and the unfiltered first
page of jobs is cached per user (`jobs:user:<userId>:p1:l20`, 60s). Mutations
invalidate the relevant keys.

---

## 8. Notifications

`app/modules/Notification/`:

- Rules are stored per `(jobId, event)` with `type` `email` or `slack`.
  `start` is accepted by validation, but the worker has no `start` branch today;
  only `success` and `failure` actually deliver.
- `NotificationService.notify(jobId, executionId, event, userId, log)` finds
  rules for the job+event, skips disabled rules with a warn log, and enqueues one
  `notification` job per matching rule (`add` is awaited here).
- Schedule worker event hooks:
  - `completed` → `notify(..., "success", ...)` if `executionId` is present.
  - `failed` → only notify `"failure"` when terminal: last attempt
    (`attemptsStarted >= opts.attempts`) or `UnrecoverableError` (D-11). This
    prevents a failure alert for a run that later recovers on retry.
- Notification worker (`NotificationWorker`):
  - Resolves rule, job+user, and execution.
  - `email`: uses Resend (`RESEND_API_KEY`), `from: Freecron <alerts@${EMAIL_FROM}>`,
    `to: [target]`. Success and failure templates live in
    `app/shared/helpers/email.ts`. Resend returns `{data, error}` rather than
    throwing; `sent.error` logs `email rejected by resend` and returns without
    retry.
  - `slack`: uses `@slack/web-api` `chat.postMessage` to `notification.channelId`
    (needs a bot token in `SLACK_TOKEN` with `chat:write`). `target` is not used
    for Slack delivery even though validation requires a URL-shaped target.
    Slack errors log, increment the failure metric, and re-throw for retries.
  - Success/failure Slack/email templates are in `app/shared/helpers/slack.ts`
    and `email.ts`; email formats relative timestamps via `fmt()`.
- Metrics: `freecron_notifications_total{type,event,outcome}` (`sent`/`failed`) —
  Slack counts sent/failed, email counts `sent`; Resend rejection currently logs
  but does not increment `failed` (D-16 notes the gap).
- At import time outside tests, Slack `auth.test()` runs; an invalid/placeholder
  token logs `slack auth test failed` as a warning and does **not** stop boot
  (D-17). Seeing this warning in local boot logs is expected with a dummy token.

---

## 9. Observability

### Logging

`app/shared/lib/logger.service.ts`:

- One shared root `pino` logger with **one local `pino-roll` transport** writing
  `./logs/freecron.log` (`size: "10m"`, `limit.count: 5`). Sharing one transport
  avoids multiple `pino-roll` instances racing on rotation and stalling writes.
- Child service loggers:
  - `reqLogger` → `service: "request-journey"`
  - `workerLogger` → `service: "worker-journey"`
  - `watchManLogger` → `service: "schedule-watchman"`
  - `infraLogger` → `service: "infra-journey"`
- `base: null`; redaction paths cover authorization/cookie headers, `password`,
  `token`, `apiKey`, `creditCard` → `[REDACTED]`.
- Level is `info` when `NODE_ENV === "development"`, otherwise `debug`.
- Every log call site passes explicit `filename` (bare basename) and
  `functionname` fields (D-1).
- Request logger attaches a `requestId` (from `x-request-id` or a random UUID),
  logs `request started` and `request finished` with method, path, status, and
  durationMs.
- Rotation produces numbered files (`freecron.1.log`, etc. — pino-roll creates
  the next numbered file on roll). `logs/` is gitignored.

### Loki + Alloy + Grafana

Docker stack (`docker-compose.yml`):

| Service | Container | Host port | Notes |
| --- | --- | --- | --- |
| Loki | `freecron-loki-1` | 3100 | `grafana/loki:latest`, data volume |
| Alloy | `freecron-alloy-1` | none published | Docker socket + `./logs` read-only mount; UI listens on 12345 inside container |
| Grafana | `freecron-grafana` | 3000 | Admin creds from `GRAFANA_ADMIN_USER`/`GRAFANA_ADMIN_PASSWORD` |
| Prometheus | `freecron-prometheus` | 9090 | Scrapes `host.docker.internal:5002/metrics` every 5s |

Alloy (`alloy-config.alloy`):

1. Discovers all Docker containers and reads their logs via
   `loki.source.docker` (container logs include recent Docker chatter; old
   backlog lines can log `timestamp too old` and are unrelated to app logs).
2. Reads FreeCron's own host log files from `/var/log/freecron/freecron*.log`
   (the bind-mounted `./logs`) with labels:
   - `container="freecron-app"`
   - `service_name="freecron-app"`
   - `job="freecron"`
     The glob only matches active/recent `freecron*.log`; old rotated logs were
     moved to `logs/archive/2026-12-10/` so Alloy does not replay the old
     load-test backlog.
3. Writes everything to `http://loki:3100/loki/api/v1/push`.

Grafana datasource provisioning (`grafana/provisioning/datasources/loki.yml`)
adds **Loki** at `http://loki:3100` (not default, editable). There is no
Prometheus datasource file in the repo; add a Prometheus datasource in Grafana
(`http://prometheus:9090`) if it is not already present.

Useful Loki queries:

```logql
{container="freecron-app"}
{container="freecron-app"} |= "request finished"
{container="freecron-app"} | json | service="worker-journey"
{container="freecron-app"} | json | service="infra-journey"
{container="freecron-app"} |= "scheduler tick complete"
```

Example direct query with curl (replace times):

```sh
now=$(($(date +%s) * 1000000000))
start=$((($(date +%s) - 3600) * 1000000000))
curl -sG http://localhost:3100/loki/api/v1/query_range \
  --data-urlencode 'query={container="freecron-app"}' \
  --data-urlencode "start=$start" \
  --data-urlencode "end=$now" \
  --data-urlencode 'limit=20' \
  --data-urlencode 'direction=backward'
```

### Metrics (`app/shared/lib/metrics.service.ts`)

`GET /metrics` serves the default Prometheus registry plus:

| Metric | Type | Labels / notes |
| --- | --- | --- |
| `freecron_executions_total` | counter | `status` (`success`/`failed`). Incremented on success path and non-HTTP fetch-error catch path; HTTP-status failures currently do not increment it |
| `freecron_http_fetch_duration_seconds` | histogram | `outcome` (`success`/`http_error`/`fetch_error`), buckets 0.05–10s, per attempt |
| `freecron_execution_duration_seconds` | histogram | `status` (`success`/`failed`), buckets 0.05–30s, terminal outcomes only |
| `freecron_notifications_total` | counter | `type`, `event`, `outcome` (`sent`/`failed`) |
| `freecron_queue_depth` | gauge | `queue` label is `execution` for the `schedular` queue and `notification` for the notification queue; `state` from BullMQ `getJobCounts()`; updated every 15s |
| process defaults | various | `collectDefaultMetrics` |

The Prometheus scrape interval is 5s (`metrics/prometheus.yml`). Start the
backend before Prometheus; verify target `UP` at
`http://localhost:9090/targets`.

Useful PromQL:

```promql
rate(freecron_executions_total[5m])
histogram_quantile(0.95, sum by (le) (rate(freecron_execution_duration_seconds_bucket[5m])))
histogram_quantile(0.95, sum by (le) (rate(freecron_http_fetch_duration_seconds_bucket[5m])))
freecron_queue_depth
rate(freecron_notifications_total{outcome="sent"}[5m])
```

---

## 10. Local development

### Prerequisites

- Node ≥ 26 (per README; top-level cron-parser/better-auth behavior validated
  there), pnpm.
- Docker (for the compose stack).
- `.env` for dev/prod and `.env.test` for tests (both gitignored). Secrets are
  never committed.

### Service / port map

| Service | Host port | Purpose |
| --- | --- | --- |
| Backend Express | 5002 (`PORT`) | API + `/metrics` |
| Client Vite | 5173 | React dev server; proxies `/api` to backend |
| Prometheus | 9090 | Scrapes backend `/metrics` |
| Grafana | 3000 | Dashboards/Explore |
| Loki | 3100 | Log store/query API |
| Postgres prod | 5432 | `freecron-prod-db` |
| PostgreSQL test | 5431 → container 5432 | `freecron-test-db` |
| Redis prod | 6379 | `freecron-prod-redis` |
| Redis test | 6378 → container 6379 | `freecron-test-redis` |
| Mock target server (external, not in repo) | 6001 | Used by k6 scripts |

### Environment variables

| Variable | Used by / meaning |
| --- | --- |
| `NODE_ENV` | `development` (logger level info, secure cookies on), `test` (skips boot/watchman/secure cookies/Slack probe, faster retries), otherwise prod-ish |
| `PORT` | Backend listen port (5002) |
| `DATABASE_URL` | Runtime Postgres connection (Drizzle + postgres client) and `drizzle.config.ts` |
| `REDIS_PORT` | Runtime Redis connection port (`RedisConnection` + test setup); `REDIS_URL` exists in env files but is currently unused by code |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | Compose substitution for Postgres containers (runtime app uses `DATABASE_URL`) |
| `BETTER_AUTH_SECRET` | better-auth signing secret |
| `BETTER_AUTH_URL` | better-auth base URL |
| `CLIENT_URL` | Trusted client origin |
| `RESEND_API_KEY` | Resend SDK key |
| `EMAIL_FROM` | Domain used in `alerts@${EMAIL_FROM}` sender |
| `SLACK_TOKEN` | Slack bot token (`chat:write`) |
| `FRONTEND_URL` | Base URL used in email notification report links |
| `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD` | Grafana container admin login |
| `SCHEDULER_BATCH_SIZE` | Optional scheduler env knob (default 500) |
| `SCHEDULER_TICK_BUDGET_MS` | Optional scheduler env knob (default 10000) |

### Commands

```sh
# root
pnpm install
pnpm dev                    # tsx watch + pino-pretty, reads .env, backend :5002
pnpm prod                   # tsc && node ./dist/app/index.js
pnpm test                   # sources .env.test and runs jest serially

# client
cd client
pnpm install
pnpm dev                    # Vite :5173
pnpm build                  # tsc -b && vite build -> client/dist
pnpm lint                   # oxlint
pnpm preview
```

Vite dev proxy: requests to `/api` go to `http://localhost:5002` and the proxy
rewrites `Origin` to the backend's own origin so better-auth cookies and CSRF
checks work like production.

> Note: the Express backend does **not** currently mount `client/dist` with
> `express.static`; production deployment needs to serve the built client
> separately (or add static serving). The client code assumes same-origin
> `/api/*`.

### Docker compose

```sh
docker compose up -d prod-redis prod-database prometheus grafana loki alloy
docker compose up -d test-redis test-database   # tests
docker compose ps
```

Compose service names: `prod-redis`, `test-redis`, `prod-database`,
`test-database`, `prometheus`, `grafana`, `loki`, `alloy`. Volumes persist
Postgres/Redis/Prometheus/Grafana/Loki data.

---

## 11. Testing

The backend suite is integration-first: e2e runs the real Express app, real
Postgres schema, real Redis, and real BullMQ workers. Outbound HTTP `fetch` is
mocked globally via `jest-fetch-mock`; unit tests spy on Resend/Slack.

### Prerequisites

- Test services up: test Postgres on 5431, test Redis on 6378.
- Populated `.env.test` (dummy Resend key, placeholder Slack token,
  `NODE_ENV=test`).
- Test DB schema must already be applied: `SetupTestInfra` opens the client but
  the `migrate(...)` call is commented out.
- No dev server pointed at the **test** stack (`.env.test`) during a run — its
  watchman would process jobs underneath fixtures. The default `pnpm dev` uses
  `.env`/prod stack (:5432/:6379), which is separate.

### Commands

```sh
set -a; source .env.test; set +a
NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --runInBand

# one file
NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --runInBand app/e2e/job-execution.test.ts

# by name
NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --runInBand -t "should notify on the final failure"
```

Do **not** use `dotenv-cli` / `dotenv -e .env.test`; it swallows CLI arguments
before Jest sees them.

### Why serial

`jest.config.cjs` sets `maxWorkers: 1` and commands pass `--runInBand`. Every
suite shares one Postgres/Redis and truncates/flushes in `beforeEach`
(`TRUNCATE users, job, execution, notification, session, account, verification
RESTART IDENTITY CASCADE` + `FLUSHDB`). Parallel workers would destroy each
other’s fixtures (D-5).

### Test helpers (`app/shared/helpers/test-setup.ts`)

- `SetupTestInfra()` — opens test Postgres + Redis (migrations commented out).
- `CleanTestInfra()` — truncate/restart identities + flush Redis.
- `TeardownTestInfra()` — quit Redis, end Postgres client, close Drizzle.
- `createUserTest(name)` — inserts a user with random email.
- `createJobTest(userId, data)` — inserts a job using `JOB_DEFUALTS` for
  defaults.

BullMQ wrappers are handed `redis.duplicate()` in tests, never the shared
fixture Redis, so wrapper `close()` cannot break fixture teardown (D-4).

### What is covered (summary)

| File | Focus |
| --- | --- |
| `app/e2e/auth.test.ts` | sign-up/in/out, failed logins, session cookie |
| `app/e2e/job-ownership.test.ts` | 403 cross-user read/update/delete; notification create rejects |
| `app/e2e/job-lifecycle.test.ts` | create/update/delete, cascade cleanup, scheduling polling |
| `app/e2e/job-execution.test.ts` | run-now, worker execution, retries, `/metrics` histograms |
| `app/e2e/job-failure.test.ts` | failure notifications only on terminal attempt |
| `app/e2e/job-validation.test.ts` | DTO validation and route 400s |
| `app/modules/*/_tests_/*.test.ts` | controllers, services, repositories (including `claimDueJobs` batching/atomicity), queues, workers |
| `app/shared/helpers/_tests_/*` | email/slack templates and cron service |

---

## 12. Load testing and mock server

Scripts:

- `k6/load-test.ts` — ramp 1 → 10 VUs over ~1m40s; threshold p95 < 3000ms,
  `http_req_failed < 1%`.
- `k6/stress-test.ts` — stages 20 → 50 → 100 → 200 → 0 over ~11m with the same
  thresholds.

Both:

- Authenticate once in `setup()` against
  `POST http://localhost:5002/api/auth/sign-in/email` using the hardcoded k6
  user in the script (seed that user first).
- Each iteration creates a job named `load-test-<uuid-prefix>` with cron
  `* * * * *`, target `http://localhost:6001`, then calls `POST /api/jobs/:id`
  (run now) and sleeps ~1s.

Mock server:

- Lives outside this repo on the dev machine (`../workplace/test-server.js`;
  not tracked/committed here). It listens on `process.env.PORT || 6001` and has
  `/health`.
- **Port 6001, not 6000**: Node/undici `fetch` (used by the job worker) rejects
  port `6000` as a bad port (X11), so both k6 scripts target `6001`.
- Start it on `PORT=6001` and verify from Node with
  `fetch("http://localhost:6001/health")` (curl alone is not enough to catch the
  undici bad-port restriction).

Run and clean up:

```sh
k6 run k6/load-test.ts
# After a run, remove only the load-test data:
docker exec freecron-prod-db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "delete from job where name like '\''load-test-%'\'';"'
```

Deleting jobs cascades to `execution` and `notification`. For a very large load
run, delete can be slow in a single transaction; on a purely test/dev database
`TRUNCATE TABLE execution, job RESTART IDENTITY CASCADE` clears everything
instantly, but it also deletes non-test jobs. Clear BullMQ keys when resetting a
runaway queue:

```sh
docker exec freecron-prod-redis sh -c \
  "redis-cli --scan --pattern 'bull:schedular:*' | xargs -r -n 1 redis-cli del"
docker exec freecron-prod-redis sh -c \
  "redis-cli --scan --pattern 'bull:notification:*' | xargs -r -n 1 redis-cli del"
```

The earlier load-test incident produced ~54k jobs and ~1.75M executions because
the load test ran repeatedly without cleanup. Always remove `load-test-*` data
after testing, and watch DB counts/queue depth while a test is running.

---

## 13. Operational runbook

### Health checks

```sh
lsof -nP -iTCP:5002 -sTCP:LISTEN        # backend
lsof -nP -iTCP:5173 -sTCP:LISTEN        # client
curl -s -o /dev/null -w 'backend=%{http_code}\n' http://localhost:5002/metrics
curl -s -o /dev/null -w 'loki=%{http_code}\n' http://localhost:3100/ready
curl -s -o /dev/null -w 'grafana=%{http_code}\n' http://localhost:3000/api/health
docker ps --format '{{.Names}}\t{{.Status}}'
```

### DB and queue state

```sh
docker exec freecron-prod-db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
   "select (select count(*) from job) as jobs, (select count(*) from execution) as executions;"'

for k in wait active delayed prioritized completed failed; do
  printf '%s=' "$k"
  docker exec freecron-prod-redis redis-cli zcard "bull:schedular:$k"
done
```

A healthy idle app has `0` waiting/active/delayed scheduler jobs and flat memory.
If the scheduler is backing up, check:
- `scheduler tick complete` logs for `scheduled`/`batches`/`durationMs`;
- `freecron_queue_depth{queue="execution"}` by state;
- DB due-job count:
  `select count(*) from job where "isActive" = true and "nextRunAt" <= now();`.

### Restarting the backend

Stop any watcher tree cleanly (SIGTERM), then:

```sh
cd /path/to/freecron
nohup pnpm dev > logs/dev.out 2>&1 & disown
sleep 5
lsof -nP -iTCP:5002 -sTCP:LISTEN
tail -n 5 logs/dev.out
```

Trigger a request, then verify both the local log files and Loki:

```sh
ls -lt logs/freecron*.log | head
curl -s http://localhost:5002/metrics >/dev/null
# Query Loki for recent app lines (see section above)
```

Remember pino-roll may write to a numbered file such as `logs/freecron.1.log`
rather than the zero-byte `logs/freecron.log` base until rotation; Alloy’s
`freecron*.log` glob covers both.

### Observability verification checklist

1. `curl http://localhost:3100/ready` → 200.
2. Grafana health → 200; Loki datasource health in Grafana → connected.
3. `{container="freecron-app"}` returns recent app lines after a request or boot.
4. Prometheus target `http://localhost:9090/targets` shows `freecron` UP.
5. Metrics include `freecron_executions_total`, histograms, `freecron_queue_depth`.

### Resetting a runaway/test state

Only on a dev/test database where all jobs are disposable:

```sh
# 1) stop the dev server so it doesn't race the cleanup
# 2) clear tables (cascades to execution + notification)
docker exec freecron-prod-db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "truncate table execution, job restart identity cascade;"'
# 3) remove BullMQ queue keys
docker exec freecron-prod-redis sh -c \
  "redis-cli --scan --pattern 'bull:schedular:*' | xargs -r -n 1 redis-cli del"
docker exec freecron-prod-redis sh -c \
  "redis-cli --scan --pattern 'bull:notification:*' | xargs -r -n 1 redis-cli del"
# 4) restart backend and verify counts/logs
```

`users` is not truncated by the command above; keep the login account (k6 user
or your own) unless you intend to reset accounts too.

---

## 14. Known gaps and sharp edges

Verified against the current code; useful before deploying to production or
inviting other users.

1. **Watchman cadence and fire-and-forget docs are stale.** Current
   `SchedularService.startWatchman` uses `* * * * *` (every minute), not
   `* * * * * *`; README/Scheduler README/D-8 still say every second. The queue
   calls in `SchedularService` are now `await`ed, and `JobService.create` catches
   scheduling failures rather than letting them reject the request (D-7 is
   historical).
2. **Cron edits via `PUT /api/jobs/:jobId` may not persist `nextRunAt`/queue.**
   `JobService.update` computes a new `nextRunAt` on the local object when
   `cronExpression` changes, but `jobRepo.update(jobId, updateDTO)` does not
   include `nextRunAt` (it is not in `updateJobDTO`), and `update` does not call
   `scheduleJob`/`unscheduleJob`. Verify/fix before relying on schedule edits;
   pause+resume re-schedules using the stored cron.
3. **Execution list does not verify job ownership.** `GET
   /api/executions?jobId=…` validates `jobId` but `ExecutionController`
   passes it to `ExecutionService.findAll`, which does not check that the job
   belongs to `req.userId`. `GET /api/executions/stats` does check ownership via
   `jobService.findJobUser`. Add an ownership check to the list route for
   multi-tenant hardening.
4. **Notification delivery gaps.** `start` is accepted by validation but no
   worker branch sends it. Email Resend rejections (`sent.error`) log but do not
   increment `freecron_notifications_total{outcome="failed"}`. Slack rules are
   validated with a URL-shaped `target`, but Slack delivery actually posts to
   `channelId` and ignores `target`; both need to be aligned if Slack is used.
5. **Alert links are incomplete/mismatched.** Email success sets
   `reportUrl` to `${FRONTEND_URL}/jobs/<id>/report`, while the client route is
   `/jobs/:jobId` (no `/report`); failure emails and Slack templates pass empty
   `reportUrl`/`fixUrl` (TODO comments in `notification.worker.ts`).
6. **Retry knobs in DB are not wired to BullMQ.** `maxRetries` and `retryDelay`
   are stored/shown, but retries/backoff come from the fixed queue options by
   `NODE_ENV` (5 attempts/3s prod, 2/100ms test for scheduler). `timeout` is used
   by the worker. The edit form also does not expose timeout/retry editing.
7. **Production client serving is not wired in Express.** There is no
   `express.static` mount for `client/dist`; serve the built SPA separately or
   add it before treating `pnpm prod` as a single-server deployment.
8. **`REDIS_URL` is present in env files but unused.** `RedisConnection` and the
   test setup read `REDIS_PORT` (localhost); use `REDIS_PORT` when configuring
   connections, and note `DB_*` variables are for compose containers while the
   app itself uses `DATABASE_URL`.
9. **Logger level in non-development environments.** `logger.service.ts` picks
   `info` only for `NODE_ENV === "development"` and `debug` otherwise (including
   production), which may be noisier than expected in prod. Also all tests run
   with `NODE_ENV=test` and the logger transport still resolves (check log files
   if test output surprises).
10. **`freecron_executions_total` accounting caveat.** HTTP-status failures do
    not increment the counter today, and non-HTTP fetch errors increment
    `failed` on every failed attempt (per-attempt), while
    `freecron_execution_duration_seconds` is terminal-only. Read the counter as
    a rough signal, not an exact terminal-run count, until tightened.
11. **Large delete transactions can be slow.** A bulk `DELETE FROM job WHERE ...`
    cascades through millions of execution rows in one transaction and can run
    for tens of minutes under load. On a disposable dev DB, truncate; in real
    data, delete in batches/with operational care and stop the dev server to
    avoid lock contention.

---

## 15. Quick reference

### Log/queue/metrics commands

```sh
# local app log tail (numbered rotation files may be active)
ls -lt logs/freecron*.log | head
tail -f logs/freecron.1.log

# Loki direct query (last hour)
now=$(($(date +%s) * 1000000000))
start=$((($(date +%s) - 3600) * 1000000000))
curl -sG http://localhost:3100/loki/api/v1/query_range \
  --data-urlencode 'query={container="freecron-app"}' \
  --data-urlencode "start=$start" --data-urlencode "end=$now" \
  --data-urlencode 'limit=20' --data-urlencode 'direction=backward'

# BullMQ queue lengths (scheduler)
for k in wait active delayed prioritized; do
  printf 'schedular %s=' "$k"
  docker exec freecron-prod-redis redis-cli zcard "bull:schedular:$k"
done

# Prometheus metric smoke
curl -s http://localhost:5002/metrics | grep -E '^freecron_' | head -20
```

### Useful SQL

```sql
-- counts
select count(*) as jobs from job;
select count(*) as executions from execution;
select count(*) as notifications from notification;

-- due backlog
select count(*) from job where "isActive" = true and "nextRunAt" <= now();

-- load-test rows only
select count(*) from job where name like 'load-test-%';

-- recent failures
select id, "jobId", "statusCode", error, "startedAt", duration
from execution
where status in ('failed', 'timeout')
order by "startedAt" desc
limit 20;
```

### Docs index

- `README.md` — quick overview, API surface, commands
- `NOTES.md` — this comprehensive reference
- `client/README.md` — UI screens, routes, design tokens, honest-data rules
- `docs/decisions.md` — D-1…D-17 architecture decisions
- `docs/testing.md` — test setup and fixture details
- `app/modules/Scheduler/README.md` — scheduler components and data flow
- `app/modules/Notification/README.md` — notification rules, delivery, metrics
- `app/modules/Users/README.md` — auth/session and user endpoints
