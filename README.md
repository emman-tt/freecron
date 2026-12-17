# freecron

Cron-job monitoring platform: users define HTTP jobs on cron schedules, a worker executes them on time, records every run (execution log/retries/durations/failures), and alerts through email or Slack by rules.

**Stack:** TypeScript (ESM, `verbatimModuleSyntax`-style `.js` import specifiers), Express 5, better-auth + Drizzle ORM + Postgres, BullMQ + ioredis, pino, Jest 30 (ts-jest ESM). Node ≥ 26 (top-level cron-parser/better-auth behavior validated there). Client: React 19 + Vite 8 + TanStack Query 5 + Tailwind 4 — see `client/README.md`.

**New here?** Read [NOTES.md](NOTES.md) for the comprehensive architecture, scheduling, API, observability, load-testing, operations, and known-gaps handover notes.

## Layout

```
app/
├── index.ts            # boot: dotenv, middleware, routers, conditional listen
├── infra.ts            # object composition root + closeInfra() teardown
├── e2e/                # end-to-end suites (auth, job ownership, lifecycle)
├── modules/
│   ├── Jobs/           # user jobs CRUD: routes, controller (zod), service, repository
│   ├── Scheduler/      # watchman, queue, worker — see modules/Scheduler/README.md
│   ├── Execution/      # per-run records: status, attempts, durations, response
│   ├── Notification/   # alert rules + delivery — see modules/Notification/README.md
│   └── Users/          # account endpoints — see modules/Users/README.md
├── shared/
│   ├── lib/            # logger.service (pino roots), auth.service, cron.service, infra clients
│   ├── middleware/     # requestLogger, authMiddleware
│   ├── errors/         # DomainError hierarchy (business) + errorHandler (http)
│   ├── repositories/   # shared cache repository
│   └── helpers/        # test-setup.ts (SetupTestInfra / CleanTestInfra / TeardownTestInfra)
└── database/           # db.schema.ts (drizzle), db.config.ts (client + closeDb)
client/                 # React + Vite SPA — see client/README.md
docs/                   # decision record (docs/decisions.md) + testing reference (docs/testing.md)
NOTES.md                # comprehensive handover/operations notes
```

## Logging

pino everywhere, zero `console.*` in `app/`. One shared root logger writes to `./logs/freecron.log` through a single `pino-roll` transport (`10m` rotation, 5 files), with four child service loggers: `reqLogger` (`request-journey`), `workerLogger` (`worker-journey`), `watchManLogger` (`schedule-watchman`), `infraLogger` (`infra-journey`). Every call site carries explicit `filename` (bare basename) and `functionname` fields — D-1 in `docs/decisions.md`. Alloy tails the active log files into Loki (`{container="freecron-app"}`); see [NOTES.md](NOTES.md) for the full Loki/Grafana/Alloy setup.

## Metrics

`GET /metrics` — unauthenticated Prometheus scrape (0.0.4 text), on the `@prometheus-io/client` registry: process defaults, `freecron_executions_total`, duration histograms `freecron_http_fetch_duration_seconds` (per attempt, by `outcome`) and `freecron_execution_duration_seconds` (terminal runs only) — D-14 — plus `freecron_notifications_total` (`type`/`event`/`outcome`) — D-16 — and `freecron_queue_depth` per `(queue, state)`.

The scrape pipeline (D-14) ships with the compose stack: `docker compose up -d prometheus` starts Prometheus on `localhost:9090` using `metrics/prometheus.yml`, which scrapes the dev server's `/metrics` every 5s via `host.docker.internal:5002`. The app must be running locally first (`pnpm run dev`). Queue depth (`queueDepth`, set every 15s from `app/index.ts`) is exposed as `freecron_queue_depth` per `(queue, state)`. Check the target is `UP` at `http://localhost:9090/targets`, then query e.g. `rate(freecron_executions_total[5m])`.

## Error model

All domain errors extend `DomainError` (`app/shared/errors/business.errors.ts`) and render through one `errorHandler` (`http.errors.ts`): `audit`-style body `{status, error, message}`. Known mapping: validation → 400, unauthenticated → 401, permission/ownership → **403** (D-2), missing → 404, business rules → 422, internal → 500.

## API surface

All `/api/*` routes except `/api/auth/*` sit behind `requestLogger` + `authMiddleware`. Responses use the `{status, data, meta?}` envelope; errors use the model above.

| Area | Routes |
| --- | --- |
| Auth | better-auth at `/api/auth/*` |
| Jobs | `POST /api/jobs`, `GET /api/jobs`, `GET /api/jobs/stats`, `GET/PUT/PATCH/DELETE /api/jobs/:jobId`, `POST /api/jobs/:jobId` (run now) |
| Executions | `GET /api/executions?jobId=…`, `GET /api/executions/stats?jobId=…` |
| Notifications | `POST /api/notifications`, `GET /api/notifications?jobId=…`, `GET/PATCH/PUT/DELETE /api/notifications/:notificationId` |
| Users | `GET/PUT/DELETE /api/users/me` |
| Metrics | `GET /metrics` (unauthenticated) |

## Running

```sh
pnpm run dev    # tsx watch + pino-pretty (local dev; reads .env)
pnpm run prod   # tsc && node ./dist/app/index.js
pnpm run test   # full jest suite (see testing section)
```

Environment comes from `.env` (dev/prod) and `.env.test` (tests: test Postgres :5431, test Redis :6378, dummy Resend key, `NODE_ENV=test`). Secrets (`BETTER_AUTH_SECRET`, `RESEND_API_KEY`, `SLACK_TOKEN`, `BETTER_AUTH_URL`, `CLIENT_URL`) are never committed.

## Testing

`docs/testing.md` at the repo root is the authoritative reference: the exact runnable command (jest must be invoked *without* `dotenv-cli`, which swallows CLI arguments), the infra contract, connection-ownership rules, and every pitfall that shaped it. `docs/decisions.md` enumerates the architecture decisions (403 ownership, `useSecureCookies` conditional, BullMQ connection ownership, serial execution, fire-and-forget scheduling, and others).

```sh
set -a; source .env.test; set +a
NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --runInBand
```

Suite-shaped constraints worth restating in one line: tests run **serially** because all suites share one Postgres/Redis as their fixture surface. A dev server pointed at `.env.test` must be shut down before a test run — its watchman would process jobs underneath the workers. The default `pnpm run dev` uses `.env` (prod stack) and is separate from the test stack.
