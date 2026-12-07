# Fault proxy

A reverse proxy that sits between a client and the order API and injects one fault per request. The client picks the fault with a request header, so a single run can fail its first attempt and let the retry through.

Its main job is to reproduce the hardest failure for a client to reason about: **the API commits the order, and the response never arrives.**

Written in Go with the standard library only.

## Header protocol

| Header | Values |
| --- | --- |
| `X-Lab-Fault` | `none` (default when absent), `drop_response_after_commit`, `delay_response_after_commit`, `temporary_unavailable`, `reset_before_forward` |
| `X-Lab-Fault-Delay-Ms` | integer 1–10000, required with `delay_response_after_commit` and rejected with any other mode |

The proxy removes both headers before forwarding, so the API never sees them.

| Mode | Reaches the API? | What the client gets |
| --- | --- | --- |
| `none` | yes | the API's response |
| `drop_response_after_commit` | yes | a TCP reset after the API has sent its **complete** response; no HTTP reply |
| `delay_response_after_commit` | yes | the API's complete response, held back for the given delay |
| `temporary_unavailable` | no | `503`, `Retry-After: 1`, `{"error":{"code":"TEMPORARILY_UNAVAILABLE",…}}` |
| `reset_before_forward` | no | a TCP reset; the request was lost before the API saw it |
| invalid value or delay | no | `400 {"error":{"code":"INVALID_FAULT",…}}` |

If the API cannot be reached, the proxy answers `502 {"error":{"code":"UPSTREAM_UNAVAILABLE",…}}`. `GET /healthz` is answered by the proxy itself with `200 {"status":"ok"}`.

## Run

With the API running on its default port (see the root README):

```bash
cd proxy
go run .
```

Then send an order whose response is lost:

```bash
curl -i -X POST http://127.0.0.1:8080/api/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: proxy-demo-1' \
  -H 'X-Lab-Fault: drop_response_after_commit' \
  -d '{"productCode":"BOOK-01","quantity":1}'
```

curl reports `Connection reset by peer`, yet the order exists: repeat the request without the fault header and the API replays it with `200` and `Idempotency-Replayed: true`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LISTEN_ADDR` | `127.0.0.1:8080` | address to listen on; use `0.0.0.0:8080` in a container |
| `UPSTREAM_URL` | `http://127.0.0.1:3001` | base URL of the API |

On `SIGINT` or `SIGTERM` the proxy stops accepting connections and waits up to 15 seconds for requests in flight.

### Container

```bash
docker build -t faultproxy proxy
docker run --rm -p 8080:8080 -e UPSTREAM_URL=http://host.docker.internal:3001 faultproxy
```

The image holds a single static binary on a distroless base and runs as a non-root user. It defaults to `LISTEN_ADDR=0.0.0.0:8080` and `UPSTREAM_URL=http://api:3001`.

## Logs

One JSON line per proxied request on stdout:

```json
{"time":"…","level":"INFO","msg":"request","method":"POST","path":"/api/orders","fault":"drop_response_after_commit","upstream_status":201,"status":0,"outcome":"reset","duration_ms":19.2}
```

`upstream_status` is `0` when the request was not forwarded; `status` is `0` when the client got no HTTP response. `outcome` is one of `responded`, `reset`, `client_disconnected` and `upstream_error`. Health checks are not logged.

## Design notes

- **"After commit" means the whole response.** The API writes its response only after the database transaction commits, so the proxy reads the upstream body to the end before dropping or delaying it. Acting on the first byte could race a response that is still being produced.
- **A real reset, not a clean close.** The proxy hijacks the client connection, sets `SO_LINGER` to zero and closes it, which sends a TCP RST. Clients see `ECONNRESET`, the same error a crashed load balancer or a dropped NAT entry produces.
- **The proxy never retries.** Retries belong to the client under test. Go's HTTP client replays some failed requests on its own (requests with no body, or with an `Idempotency-Key` header and a rewindable body); forwarded order requests carry a body that cannot be rewound, so they are never replayed. Upstream connections idle for more than 4 seconds are closed, below Node's 5-second keep-alive timeout, so the proxy does not send a request on a socket the API is closing.

## Checks

```bash
cd proxy
gofmt -l .
go vet ./...
go test -race ./...
```

The tests run the proxy against an in-process fake API (`httptest`) and cover every mode, including that a dropped response follows a completed upstream handler, that the reset is a real `ECONNRESET`, and that fault headers never reach the API.
