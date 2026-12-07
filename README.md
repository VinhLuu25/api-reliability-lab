# API Reliability Lab

A fault-injection lab for write APIs. It asks one question: **when a client gets no response, did the operation fail?** Not necessarily. A request can be saved and its response lost, and a blind retry then creates a duplicate.

The lab models this with an order API (Node.js, Express, TypeScript, PostgreSQL) and a fault proxy (Go) that can lose a response after the API has committed. A client that retries without an idempotency key can create duplicate orders; with the same key, the server replays the original result.

> **Status: in development.** The API, database, fault proxy and tests run locally, and saved scenarios run as experiments through the proxy. There is no web interface or public deployment yet. The roadmap below lists what is planned; none of it is a current capability.

## Why this exists

Timeouts, retries and lost responses are the everyday failure modes of distributed systems, and they are easy to get wrong. The goal is to reproduce them on demand, measure what they cost, and show which mechanisms (idempotency keys, bounded retries with backoff and jitter, deadlines) actually contain the damage.

## What works today

| Area | Available behavior |
| --- | --- |
| Health | `GET /api/health` |
| Scenarios | Create, list, and retrieve saved scenarios (including a validated execution configuration) in PostgreSQL |
| Orders | Create and retrieve PostgreSQL orders; look one up by idempotency key |
| Idempotency | Reuse `Idempotency-Key` to replay the same order, including after a server restart |
| Runs | Execute a saved scenario in the background: retries with per-attempt timeouts, a deadline and jittered backoff, a stored attempt timeline, and a verdict from the number of orders created |
| Fault proxy | Per-request faults chosen by header: drop or delay the response after commit, `503`, or a reset before forwarding ([details](proxy/README.md)) |
| Verification | Unit/API tests, PostgreSQL integration tests, end-to-end run tests, proxy tests, and a local order demo |

For `POST /api/orders`, requests without a key create separate orders (`201`). A new key creates an order (`201`); the same key and identical input returns that order (`200`) with `Idempotency-Replayed: true`. Reusing a key with different input returns `409 IDEMPOTENCY_CONFLICT`. PostgreSQL's unique constraint handles concurrent requests sharing a key.

The guarantee applies to this order creation operation while the key is stored. It does not make unrelated side effects, such as a payment or an email, idempotent. A lost response after saving an order is reproduced in integration tests through a controlled hook; it is not an API feature exposed to visitors.

## Run locally

Requirements: Node.js 24, npm, Docker with Compose. Commands below assume the repository root unless preceded by `cd server`.

```bash
docker compose up -d --wait db
cd server
npm ci
cp .env.example .env
cp .env.example .env.test
```

Edit `server/.env.test` so `DATABASE_URL` ends in `/reliability_lab_test` rather than `/reliability_lab`. Create that separate test database once from the repository root (or from `server/` using `../compose.yaml`):

```bash
cd ..
docker compose exec db createdb -U lab reliability_lab_test
cd server
npm run db:migrate
npm run db:migrate:test
npm run dev
```

The API listens on `http://127.0.0.1:3001` (override with `HOST` and `PORT`). If the test database already exists, skip its creation. Keep development and test connection strings separate: integration tests write to the test database.

In another terminal, try an order and then repeat the exact request:

```bash
curl -i -X POST http://127.0.0.1:3001/api/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: readme-order-1' \
  -d '{"productCode":"BOOK-01","quantity":2}'
```

The first response is `201`; the second is `200` and reports `Idempotency-Replayed: true`. Choose a new key if you already used this one in a previous run. Alternatively, from `server/` run `npm run demo:orders` while the API is running. The demo writes orders to the development database.

## Fault proxy

`proxy/` is a reverse proxy in front of the API. Each request can ask for one fault with the `X-Lab-Fault` header; the proxy strips the header before forwarding. With the API running and Go 1.27 installed:

```bash
cd proxy
go run .
```

It listens on `http://127.0.0.1:8080` and forwards to `http://127.0.0.1:3001` (override with `LISTEN_ADDR` and `UPSTREAM_URL`). This request creates an order, but the client sees a connection reset instead of the response:

```bash
curl -i -X POST http://127.0.0.1:8080/api/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: proxy-demo-1' \
  -H 'X-Lab-Fault: drop_response_after_commit' \
  -d '{"productCode":"BOOK-01","quantity":1}'
```

Send it again without the fault header and the API replays the stored order (`200`, `Idempotency-Replayed: true`). [proxy/README.md](proxy/README.md) lists every mode, the container image and the log format.

## Run an experiment

A run executes a saved scenario: the API posts the scenario's order to `RUNNER_TARGET_URL`, asks the proxy for the scenario's fault on the first attempts, retries the rest cleanly, and then counts the orders the run created. Start the API so its runs go through the proxy, and start the proxy as above:

```bash
cd server
RUNNER_TARGET_URL=http://127.0.0.1:8080 npm run dev
```

Save a scenario whose first response is lost after the order is committed, with a client that sends no idempotency key:

```bash
curl -s -X POST http://127.0.0.1:3001/api/scenarios \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Lost response, no key",
    "attemptTimeoutMs": 1000,
    "maxAttempts": 3,
    "execution": {
      "order": {"productCode": "BOOK-01", "quantity": 1},
      "idempotencyMode": "unkeyed",
      "fault": {"kind": "drop_response_after_commit", "firstAttempts": 1},
      "deadlineMs": 5000,
      "retry": {"baseDelayMs": 100, "maxDelayMs": 500},
      "expectedOrderCount": 1
    }
  }'
```

Start a run with the scenario `id` from the response. The API answers `202 Accepted` with a `Location` to poll:

```bash
curl -i -X POST http://127.0.0.1:3001/api/scenarios/<scenario-id>/runs
curl -s http://127.0.0.1:3001/api/runs/<run-id>
```

The finished run shows the first attempt as `{"kind":"network_error","code":"ECONNRESET"}`, the retry as `201`, `"actualOrderCount": 2` and `"verdict": "failed"` with `"Expected 1 order, found 2."`. Save the same scenario with `"idempotencyMode": "keyed"` and the retry reuses the run's key (`run-<run-id>`): the API replays the order (`200`), one order exists and the verdict is `passed`.

`status` describes the runner, not the experiment: `queued`, `running`, `completed`, or `failed` when the run could not finish (for example, the API shut down mid-run). `stopReason` says why retrying stopped: `succeeded`, `non_retryable`, `attempts_exhausted`, `deadline_exceeded` or `cancelled`. Without a proxy, `RUNNER_TARGET_URL` defaults to the API itself and no faults are injected.

Runs execute inside the API process. On shutdown, unfinished runs are cancelled and recorded as `failed`. If the process dies instead, its unfinished runs are marked `failed` once their lease (the scenario deadline plus 30 seconds) expires, at the next startup or by the periodic check of any running instance.

## API reference

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Health check |
| `POST` | `/api/scenarios` | Save a validated scenario |
| `GET` | `/api/scenarios` | List scenarios |
| `GET` | `/api/scenarios/:id` | Retrieve one scenario |
| `POST` | `/api/scenarios/:id/runs` | Start a run of a scenario (`202`, poll the `Location`) |
| `GET` | `/api/scenarios/:id/runs` | List a scenario's runs, newest first (at most 50) |
| `GET` | `/api/runs/:id` | Retrieve a run with its attempts and verdict |
| `POST` | `/api/orders` | Create or replay an order |
| `GET` | `/api/orders?idempotencyKey=<key>` | Find the order created with a key (`data` is a list of zero or one) |
| `GET` | `/api/orders/:id` | Retrieve one order |

Successful API responses wrap their payload in `data`; errors use `error` with a `code` and `message`. See the request and response cases in `server/test/` for executable examples.

`POST /api/orders` also accepts `X-Lab-Run-Id: <uuid>`, which the runner sends so a run can count its orders. An invalid value returns `400 INVALID_RUN_ID`; the header is not part of the idempotent payload.

## Configuration

The API reads these variables (see `server/.env.example`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none (required) | PostgreSQL connection string |
| `PORT` | `3001` | Port to listen on |
| `HOST` | `127.0.0.1` | Interface to bind; use `0.0.0.0` in a container |
| `RUNNER_TARGET_URL` | `http://127.0.0.1:<PORT>` | Where runs send orders: the API itself, or the fault proxy (`http://127.0.0.1:8080`) |
| `CORS_ALLOWED_ORIGINS` | empty | Comma-separated origins allowed to call the API from a browser, such as `http://localhost:5173` |

## Checks

From `server/`, after the test database is migrated:

```bash
npm run lint
npm run format:check
npm run typecheck
npm test
npm run test:db
npm run build
```

From `proxy/`: `gofmt -l .`, `go vet ./...` and `go test -race ./...`.

`npm run test:orders` runs only the order integration tests. Database integration tests start their own application instances, including an end-to-end suite that runs experiments through an in-test fault proxy; `npm run dev` is not required. To run compiled output, stop the dev server and use `npm start` after building.

## Roadmap

1. Stronger idempotency (stored responses, request fingerprints, expiry, in-flight handling) and a transactional outbox with a deduplicating consumer.
2. Metrics, logs and traces, plus reproducible load benchmarks that compare naive and keyed clients.
3. A web interface and a public deployment so visitors can run the experiments.

These are planned features, not current API capabilities.

## License

[MIT](LICENSE)
