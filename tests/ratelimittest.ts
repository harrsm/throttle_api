// Functional tests for POST /api/v1/ratelimit against a running server.
//
// Usage:
//   node tests/ratelimittest.ts [--url http://localhost:3000] [--conf throttle.conf]
//                               [--concurrency 50]
//
// --conf         Path to the server's throttle.conf, used to restore the original
//                config afterwards. Pass --conf "" when the server runs elsewhere
//                (e.g. another machine or working directory).
// --concurrency  Number of simultaneous /ratelimit calls in the concurrency tests.
//
// Each test sets the limit it needs through /api/v1/configure, and uses fresh
// client_ids ("ratelimittest-<run>-<n>") so it starts from an empty window.
//
// The server's config is changed while this runs and restored at the end: to the
// contents of --conf if that file existed, otherwise to the server's default
// ({window_seconds: 1, requests_per_window: 1}) with the file removed again.

import { existsSync, readFileSync, unlinkSync } from "node:fs";

type Options = { url: string; conf: string; concurrency: number };
type LimitConfig = { window_seconds: number; requests_per_window: number };
type Reply = { status: number; body: Record<string, unknown> };

const DEFAULT_LIMIT: LimitConfig = { window_seconds: 1, requests_per_window: 1 };
const RESOURCE = "ratelimittest-resource";

function parseArgs(argv: string[]): Options {
    const opts: Options = {
        url: `http://localhost:${Number(process.env.PORT) || 3000}`,
        conf: "throttle.conf",
        concurrency: 50,
    };
    for (let i = 0; i < argv.length; i += 2) {
        const key = argv[i]?.replace(/^--/, "");
        const value = argv[i + 1];
        if (value === undefined) throw new Error(`Missing value for ${argv[i]}`);
        switch (key) {
            case "url": opts.url = value.replace(/\/$/, ""); break;
            case "conf": opts.conf = value; break;
            case "concurrency": opts.concurrency = Number(value); break;
            default: throw new Error(`Unknown option ${argv[i]}`);
        }
    }
    if (!Number.isInteger(opts.concurrency) || opts.concurrency < 2) throw new Error("--concurrency must be an integer >= 2");
    return opts;
}

// ---- HTTP helpers ---------------------------------------------------------

let OPTS: Options;

// `body` is sent as-is when it's a string (to test malformed JSON), otherwise
// JSON-encoded. `body === undefined` sends no body and no Content-Type.
async function request(path: string, body: unknown, method = "POST"): Promise<Reply> {
    const init: RequestInit = { method };
    if (body !== undefined) {
        init.headers = { "Content-Type": "application/json" };
        init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(`${OPTS.url}${path}`, init);
    const text = await res.text();
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${path} returned non-JSON (status ${res.status}): ${text.slice(0, 200)}`);
    }
    return { status: res.status, body: parsed as Record<string, unknown> };
}

const configure = (body: unknown) => request("/api/v1/configure", body);
const ratelimitRaw = (body: unknown) => request("/api/v1/ratelimit", body);

// A /ratelimit call that must succeed; returns the validated body.
async function check(client_id: string, resource = RESOURCE): Promise<Record<string, unknown>> {
    const r = await ratelimitRaw({ client_id, resource });
    assertEqual(r.status, 200, "ratelimit status");
    assertContract(r.body);
    return r.body;
}

async function setLimit(config: LimitConfig): Promise<void> {
    const r = await configure(config);
    assertEqual(r.status, 200, `configure ${JSON.stringify(config)} status`);
}

const RUN_ID = Date.now().toString(36);
let clientSeq = 0;
function freshClient(): string {
    return `ratelimittest-${RUN_ID}-${++clientSeq}`;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Assertions -----------------------------------------------------------

class AssertionError extends Error {}

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new AssertionError(message);
}

function assertEqual(actual: unknown, expected: unknown, what: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    assert(a === e, `${what}: expected ${e}, got ${a}`);
}

function isNonNegativeInteger(v: unknown): v is number {
    return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

// Response contract:
//   allowed: exactly { allowed: true,  remaining: <integer >= 0> }
//   denied:  exactly { allowed: false, remaining: 0, retry_after: <integer >= 1> }
function assertContract(body: Record<string, unknown>): void {
    const shown = JSON.stringify(body);
    const keys = Object.keys(body).sort().join(",");
    if (body.allowed === true) {
        assertEqual(keys, "allowed,remaining", `allowed body keys in ${shown}`);
        assert(isNonNegativeInteger(body.remaining), `remaining must be a non-negative integer: ${shown}`);
    } else if (body.allowed === false) {
        assertEqual(keys, "allowed,remaining,retry_after", `denied body keys in ${shown}`);
        assertEqual(body.remaining, 0, `remaining when denied in ${shown}`);
        assert(isNonNegativeInteger(body.retry_after) && body.retry_after >= 1, `retry_after must be an integer >= 1: ${shown}`);
    } else {
        assert(false, `allowed must be a boolean: ${shown}`);
    }
}

// Sends `n` ratelimit requests sequentially and returns the bodies.
async function burst(client: string, n: number, resource = RESOURCE): Promise<Record<string, unknown>[]> {
    const bodies: Record<string, unknown>[] = [];
    for (let i = 0; i < n; i++) bodies.push(await check(client, resource));
    return bodies;
}

// ---- Tests ----------------------------------------------------------------

type Test = { name: string; run: () => Promise<void> };
const tests: Test[] = [];
const test = (name: string, run: () => Promise<void>) => tests.push({ name, run });

test("first request is allowed with remaining = limit - 1", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 5 });
    assertEqual(await check(freshClient()), { allowed: true, remaining: 4 }, "body");
});

test("remaining counts down, then requests are denied", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 3 });
    const bodies = await burst(freshClient(), 5);
    assertEqual(bodies.map((b) => b.allowed), [true, true, true, false, false], "allowed sequence");
    assertEqual(bodies.slice(0, 3).map((b) => b.remaining), [2, 1, 0], "remaining sequence");
});

test("limit of 1 allows exactly one request", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const bodies = await burst(freshClient(), 2);
    assertEqual(bodies[0], { allowed: true, remaining: 0 }, "first");
    assertEqual(bodies[1]!.allowed, false, "second allowed");
});

test("retry_after is within the window and counts down", async () => {
    await setLimit({ window_seconds: 3, requests_per_window: 1 });
    const client = freshClient();
    const [, denied] = await burst(client, 2);
    assertEqual(denied!.retry_after, 3, "retry_after right after the window opened");
    await sleep(1100);
    const [later] = await burst(client, 1);
    assertEqual(later!.allowed, false, "still denied after 1.1s");
    assertEqual(later!.retry_after, 2, "retry_after after 1.1s");
});

test("window resets after window_seconds", async () => {
    await setLimit({ window_seconds: 1, requests_per_window: 2 });
    const client = freshClient();
    const first = await burst(client, 3);
    assertEqual(first.map((b) => b.allowed), [true, true, false], "first window");
    await sleep(1100);
    const second = await burst(client, 3);
    assertEqual(second.map((b) => b.allowed), [true, true, false], "second window");
    assertEqual(second[0]!.remaining, 1, "remaining after reset");
});

test("denied requests don't count against the next window", async () => {
    await setLimit({ window_seconds: 1, requests_per_window: 2 });
    const client = freshClient();
    await burst(client, 2);
    const denied = await burst(client, 20);
    assert(denied.every((b) => b.allowed === false), "extra requests in the first window should all be denied");
    await sleep(1100);
    const next = await burst(client, 2);
    assertEqual(next.map((b) => b.remaining), [1, 0], "full quota in the next window");
});

test("each client_id has its own window", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const a = freshClient();
    const b = freshClient();
    await burst(a, 2);
    assertEqual(await check(b), { allowed: true, remaining: 0 }, "other client");
});

test("each resource has its own window", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const client = freshClient();
    await burst(client, 2, "resource-a");
    assertEqual(await check(client, "resource-b"), { allowed: true, remaining: 0 }, "other resource");
});

test("client_id/resource pairs don't collide when concatenated", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const base = freshClient();
    // "<base>:x" + "y"  vs  "<base>" + "x:y" — and the same with other separators.
    for (const sep of [":", "/", "|", "\u0000", ""]) {
        assertEqual((await check(`${base}${sep}x`, "y")).allowed, true, `first pair (sep ${JSON.stringify(sep)})`);
        assertEqual((await check(base, `x${sep}y`)).allowed, true, `second pair (sep ${JSON.stringify(sep)})`);
    }
});

test("unicode and long identifiers work", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const client = `${freshClient()}-ünïcødé-🚦`;
    const resource = "r".repeat(5000);
    assertEqual((await check(client, resource)).allowed, true, "first");
    assertEqual((await check(client, resource)).allowed, false, "second");
});

test("extra body fields are ignored", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 2 });
    const r = await ratelimitRaw({ client_id: freshClient(), resource: RESOURCE, extra: 1 });
    assertEqual(r.status, 200, "status");
    assertEqual(r.body, { allowed: true, remaining: 1 }, "body");
});

test("concurrent requests from one client allow exactly the limit", async () => {
    const limit = Math.max(1, Math.floor(OPTS.concurrency / 2));
    await setLimit({ window_seconds: 30, requests_per_window: limit });
    const client = freshClient();
    const bodies = await Promise.all(Array.from({ length: OPTS.concurrency }, () => check(client)));
    const allowed = bodies.filter((b) => b.allowed === true);
    assertEqual(allowed.length, limit, "allowed count");
    const remaining = allowed.map((b) => b.remaining as number).sort((x, y) => x - y);
    assertEqual(remaining, Array.from({ length: limit }, (_, i) => i), "remaining values (each seen once)");
});

test("concurrent requests from many clients are counted separately", async () => {
    await setLimit({ window_seconds: 30, requests_per_window: 2 });
    const clients = Array.from({ length: OPTS.concurrency }, () => freshClient());
    // 3 requests per client, all in flight at once: 2 allowed + 1 denied each.
    const results = await Promise.all(
        clients.flatMap((c) => [check(c), check(c), check(c)].map((p) => p.then((b) => ({ c, b })))),
    );
    for (const c of clients) {
        const allowed = results.filter((r) => r.c === c && r.b.allowed === true).length;
        assertEqual(allowed, 2, `allowed count for ${c}`);
    }
});

const INVALID_BODIES: [string, unknown][] = [
    ["empty object", {}],
    ["missing client_id", { resource: RESOURCE }],
    ["missing resource", { client_id: "c" }],
    ["empty client_id", { client_id: "", resource: RESOURCE }],
    ["empty resource", { client_id: "c", resource: "" }],
    ["numeric client_id", { client_id: 1, resource: RESOURCE }],
    ["numeric resource", { client_id: "c", resource: 1 }],
    ["null client_id", { client_id: null, resource: RESOURCE }],
    ["object resource", { client_id: "c", resource: { name: "r" } }],
    ["array client_id", { client_id: ["c"], resource: RESOURCE }],
    ["boolean resource", { client_id: "c", resource: true }],
    ["array body", ["c", RESOURCE]],
    ["JSON null body", "null"],
    ["JSON string body", '"c"'],
    ["malformed JSON", '{"client_id": "c"'],
    ["no body", undefined],
];

for (const [label, body] of INVALID_BODIES) {
    test(`rejects ${label} with 400`, async () => {
        const r = await ratelimitRaw(body);
        assertEqual(r.status, 400, "status");
        assert(typeof r.body.error === "string" && r.body.error !== "", `expected an error message, got ${JSON.stringify(r.body)}`);
    });
}

test("rejected requests don't consume the limit", async () => {
    await setLimit({ window_seconds: 10, requests_per_window: 1 });
    const client = freshClient();
    await ratelimitRaw({ client_id: client, resource: "" });
    await ratelimitRaw({ client_id: client, resource: 1 });
    assertEqual(await check(client), { allowed: true, remaining: 0 }, "first valid request");
});

test("GET /api/v1/ratelimit returns 404 JSON", async () => {
    const r = await request("/api/v1/ratelimit", undefined, "GET");
    assertEqual(r.status, 404, "status");
});

// ---- Runner ---------------------------------------------------------------

// Captures what to restore after the run: the original throttle.conf contents
// if it existed, otherwise the server default (and delete the file afterwards).
function snapshotConfig(): { config: LimitConfig; hadFile: boolean } {
    if (OPTS.conf !== "" && existsSync(OPTS.conf)) {
        try {
            return { config: JSON.parse(readFileSync(OPTS.conf, "utf8")) as LimitConfig, hadFile: true };
        } catch {
            // Invalid file: the server is running on defaults.
        }
    }
    return { config: DEFAULT_LIMIT, hadFile: OPTS.conf === "" };
}

async function restore(snapshot: { config: LimitConfig; hadFile: boolean }): Promise<void> {
    const r = await configure(snapshot.config);
    if (r.status !== 200) {
        console.error(`Failed to restore config ${JSON.stringify(snapshot.config)}: ${JSON.stringify(r.body)}`);
        process.exitCode = 1;
        return;
    }
    if (!snapshot.hadFile && OPTS.conf !== "" && existsSync(OPTS.conf)) unlinkSync(OPTS.conf);
    console.log(`Restored config ${JSON.stringify(snapshot.config)}${snapshot.hadFile ? "" : ` (removed ${OPTS.conf})`}`);
}

async function main(): Promise<void> {
    OPTS = parseArgs(process.argv.slice(2));
    console.log(`Testing ${OPTS.url}/api/v1/ratelimit\n`);

    const snapshot = snapshotConfig();
    let passed = 0;
    let failed = 0;

    try {
        for (const t of tests) {
            const start = performance.now();
            try {
                await t.run();
                passed++;
                console.log(`  PASS  ${t.name} (${(performance.now() - start).toFixed(0)}ms)`);
            } catch (err) {
                failed++;
                console.log(`  FAIL  ${t.name}`);
                console.log(`        ${(err as Error).message}`);
                // A network error means the server is down; no point continuing.
                if (!(err instanceof AssertionError) && (err as Error).message === "fetch failed") throw err;
            }
        }
    } finally {
        console.log("");
        await restore(snapshot).catch((err) => {
            console.error(`Failed to restore config: ${(err as Error).message}`);
            process.exitCode = 1;
        });
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
});
