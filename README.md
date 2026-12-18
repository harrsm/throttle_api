# throttle_api

A small HTTP rate limiter service written in TypeScript with Express. It uses fixed windows, keeps state in memory, and counts requests per client ID and resource against one configurable limit.

## Requirements

- Node.js 22.18 or newer (or 23.6+). Both run `.ts` files directly through built-in type stripping, so there is no build step.
- npm

## Install

```sh
npm install
```

## Run the server

```sh
npm start
```

The server listens on `http://localhost:3000` by default. To use another port, set `PORT`:

```sh
PORT=8080 npm start
```

To type-check the project without running it:

```sh
npm run typecheck
```

### Configuration

One limit applies to every client ID and resource pair, and each pair is counted separately against it. At startup the server reads the limit from `throttle.conf` (JSON) in the working directory:

```json
{ "window_seconds": 1, "requests_per_window": 1 }
```

If the file is missing or invalid, the limit is **1 request per 1 second**. `POST /api/v1/configure` changes the limit at runtime and writes it back to `throttle.conf`.

## API

### `POST /api/v1/ratelimit`

Checks whether a request is allowed under the limit for its client ID and resource pair. If it is, the request counts against that pair's window. Denied requests are not counted.

Request:

```json
{ "client_id": "client_1", "resource": "resource_1" }
```

Response when allowed:

```json
{ "allowed": true, "remaining": 4 }
```

Response when denied:

```json
{ "allowed": false, "remaining": 0, "retry_after": 37 }
```

`retry_after` is the number of whole seconds until the current window resets. Both responses use status `200`. A missing or empty field returns `400`.

### `POST /api/v1/configure`

Sets the limit. The body uses the same format as `throttle.conf`:

```json
{ "window_seconds": 10, "requests_per_window": 5 }
```

The response is the new limit, in the same format.

The body must have exactly `window_seconds` and `requests_per_window`, both positive integers. Invalid input returns `400`, and nothing is changed. If the config can't be saved to `throttle.conf`, the server returns `500` and keeps the old limit.

### Examples with curl

```sh
curl -X POST http://localhost:3000/api/v1/configure \
  -H "Content-Type: application/json" \
  -d '{"window_seconds": 10, "requests_per_window": 5}'

curl -X POST http://localhost:3000/api/v1/ratelimit \
  -H "Content-Type: application/json" \
  -d '{"client_id": "client_1", "resource": "resource_1"}'
```

## Functional tests

`tests/configtest.ts` and `tests/ratelimittest.ts` test the two endpoints against a running server. Start the server in one terminal, then run either test from the project root in another:

```sh
npm run tests/configtest
npm run ratelimittest
# or directly, with options:
node tests/configtest.ts --url http://localhost:8080
node tests/ratelimittest.ts --concurrency 100
```

As with the load test, options passed through npm need a `--` before them: `npm run ratelimittest -- --concurrency 100`.

### What they cover

- **`tests/configtest.ts`** tests `POST /api/v1/configure`: valid configs are accepted and echoed back, take effect on `/ratelimit`, and are saved to `throttle.conf`. It also checks that windows reset, that a lower limit applies to an existing window, that invalid bodies are rejected with `400` and change nothing, that concurrent `/configure` calls leave a consistent config, and that unknown routes return a `404` JSON response.
- **`tests/ratelimittest.ts`** tests `POST /api/v1/ratelimit`: `remaining` counts down and requests are then denied, `retry_after` stays within the window and counts down, and windows reset. It also checks that denied and rejected requests don't use up the limit, that each client ID and resource has its own window, that unicode and long identifiers work, that extra fields are ignored, that concurrent requests are counted exactly, and that invalid bodies return `400`.

Each test uses a new `client_id`, so it starts from an empty window. Some tests wait for windows to reset, so a full run takes a few seconds.

### Options

Both scripts take the same options:

| Option | Default | Description |
|---|---|---|
| `--url` | `http://localhost:$PORT` (port 3000 if unset) | Server base URL. |
| `--conf` | `throttle.conf` | Path to the server's `throttle.conf`, relative to where you run the test. It is used to restore the original config afterwards, and `configtest.ts` also checks that `/configure` writes to it. When the server runs on another machine or in another working directory, pass `--conf ""`. The file checks are then skipped and reported as `SKIP`. |
| `--concurrency` | `50` | Number of simultaneous requests in the concurrency tests. `ratelimittest.ts` needs at least `2`. |

### The tests change the server's config

The tests change the limit through `/api/v1/configure` while they run, so don't run them against a server that other clients are using. At the end they restore the original config: the contents of `throttle.conf` if the file existed, or the default (1 request per 1 second) otherwise, in which case the `throttle.conf` the tests created is deleted.

### Reading the output

Each test prints `PASS`, `FAIL` (with the reason), or `SKIP`, followed by a summary such as `17 passed, 0 failed`. The scripts exit with code `1` when any test fails or the config can't be restored. If the server isn't reachable, they stop at the first failed request.

## Load testing with `tests/throughput.ts`

`tests/throughput.ts` sends many requests to `POST /api/v1/ratelimit` and reports how many were allowed and denied, the throughput, and the latency percentiles. It also checks every response body against the API contract.

Start the server in one terminal, then run the load test in another:

```sh
npm run tests/throughput
# or, with options:
node tests/throughput.ts --count 10000 --concurrency 100 --processes 4
```

Because of `npm run`, options passed through npm need a `--` before them: `npm run tests/throughput -- --count 10000`.

### Options

| Option | Default | Description |
|---|---|---|
| `--count` | `1000` | Total requests to measure, split across all processes. |
| `--concurrency` | `50` | Total requests in flight at once, split across all processes. |
| `--processes` | `1` | Number of OS processes that generate load. One Node process tops out at a few thousand req/s, and past that the client's own queueing inflates the latency numbers. Use more processes for high-throughput runs. Can't be larger than `--count` or `--concurrency`. |
| `--warmup` | `200` | Requests each process sends before measuring starts, to open connections and let the JIT warm up. They use a separate client ID (`<client>-warmup`), so they don't use up the measured client's limit, and they are left out of the results. |
| `--url` | `http://localhost:$PORT` (port 3000 if unset) | Server base URL. |
| `--client` | `test-client` | `client_id` to send. |
| `--resource` | `test-resource` | `resource` to send. |

With more than one process, every process finishes its warmup first and then all of them start measuring together, so throughput is measured over a single shared time span.

### Reading the output

Example output (the numbers are illustrative):

```
Total:      10000
Allowed:    100
Denied:     9900
Failed:     0
Invalid:    0
Statuses:   200=10000
Duration:   2.31s (4329 req/s)
Latency ms: p50=8.1 p95=14.2 p99=19.0 max=31.4
```

- **Allowed / Denied:** every request uses the same client and resource, so the allowed count should match the configured limit for each window the run spans. With the default limit of 1 per second, almost every request is denied. To test a different limit, call `/api/v1/configure` first.
- **Failed:** network errors, or responses without a boolean `allowed`.
- **Invalid:** responses that break the contract. For example, `retry_after` is present when allowed, or is missing or below 1 when denied.
- **Latency:** the full HTTP round trip as measured by the client, not just the server's decision time.

The script exits with code `1` when any request fails or returns an invalid response, so you can use it as a smoke test in CI.
