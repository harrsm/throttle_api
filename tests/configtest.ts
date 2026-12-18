// Functional tests for POST /api/v1/configure against a running server.
//
// Usage:
//   node tests/configtest.ts [--url http://localhost:3000] [--conf throttle.conf]
//                            [--concurrency 50]
//
// --conf         Path to the server's throttle.conf, used to check that /configure
//                persists the config and to restore the original config afterwards.
//                Pass --conf "" when the server runs elsewhere (e.g. another machine
//                or working directory) to skip the file checks.
// --concurrency  Number of simultaneous /configure calls in the concurrency test.
//
// The server keeps rate-limit windows across config changes, so every test uses a
// fresh client_id ("configtest-<run>-<n>") to start from an empty window.
//
// The server's config is changed while this runs and restored at the end: to the
// contents of --conf if that file existed, otherwise to the server's default
// ({window_seconds: 1, requests_per_window: 1}) with the file removed again.

import { existsSync, readFileSync, unlinkSync } from "node:fs";

type Options = { url: string; conf: string; concurrency: number };
type LimitConfig = { window_seconds: number; requests_per_window: number };
type Reply = { status: number; body: Record<string, unknown> };

const DEFAULT_LIMIT: LimitConfig = { window_seconds: 1, requests_per_window: 1 };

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
    if (!Number.isInteger(opts.concurrency) || opts.concurrency <= 0) throw new Error("--concurrency must be a positive integer");
    return opts;
}

// ---- HTTP helpers ---------------------------------------------------------

let OPTS: Options;

// `body` is sent as-is when it's a string (to test malformed JSON), otherwise
// JSON-encoded.
async function post(path: string, body: unknown): Promise<Reply> {
    const res = await fetch(`${OPTS.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${path} returned non-JSON (status ${res.status}): ${text.slice(0, 200)}`);
    }
    return { status: res.status, body: parsed as Record<string, unknown> };
}

const configure = (body: unknown) => post("/api/v1/configure", body);
const ratelimit = (client_id: string) => post("/api/v1/ratelimit", { client_id, resource: "configtest-resource" });

const RUN_ID = Date.now().toString(36);
let clientSeq = 0;
function freshClient(): string {
    return `configtest-${RUN_ID}-${++clientSeq}`;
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

function readConfFile(): unknown {
    return JSON.parse(readFileSync(OPTS.conf, "utf8"));
}

// Sends `n` ratelimit requests sequentially and returns the bodies.
async function burst(client: string, n: number): Promise<Record<string, unknown>[]> {
    const bodies: Record<string, unknown>[] = [];
    for (let i = 0; i < n; i++) {
        const r = await ratelimit(client);
        assertEqual(r.status, 200, "ratelimit status");
        bodies.push(r.body);
    }
    return bodies;
}

// Asserts that a fresh client gets exactly `requests_per_window` allowed
// requests (with remaining counting down to 0) and is then denied.
async function assertLimitInEffect(config: LimitConfig): Promise<void> {
    const bodies = await burst(freshClient(), config.requests_per_window + 1);
    for (let i = 0; i < config.requests_per_window; i++) {
        assertEqual(bodies[i], { allowed: true, remaining: config.requests_per_window - i - 1 }, `request ${i + 1}`);
    }
    const denied = bodies.at(-1)!;
    assertEqual(denied.allowed, false, `request ${config.requests_per_window + 1} allowed`);
    assert(
        typeof denied.retry_after === "number" && denied.retry_after >= 1 && denied.retry_after <= config.window_seconds,
        `retry_after should be between 1 and ${config.window_seconds}, got ${JSON.stringify(denied)}`,
    );
}

// ---- Tests ----------------------------------------------------------------

type Test = { name: string; run: () => Promise<void> };
const tests: Test[] = [];
const test = (name: string, run: () => Promise<void>) => tests.push({ name, run });

test("valid config returns 200 and echoes the config", async () => {
    const config = { window_seconds: 5, requests_per_window: 3 };
    const r = await configure(config);
    assertEqual(r.status, 200, "status");
    assertEqual(r.body, config, "body");
});

test("new config takes effect on /ratelimit", async () => {
    const config = { window_seconds: 10, requests_per_window: 4 };
    assertEqual((await configure(config)).status, 200, "configure status");
    await assertLimitInEffect(config);
});

test("config is saved to throttle.conf", async () => {
    if (OPTS.conf === "") return skip("--conf is empty");
    const config = { window_seconds: 7, requests_per_window: 11 };
    assertEqual((await configure(config)).status, 200, "configure status");
    assertEqual(readConfFile(), config, `${OPTS.conf} contents`);
});

test("window resets after window_seconds", async () => {
    const config = { window_seconds: 1, requests_per_window: 2 };
    assertEqual((await configure(config)).status, 200, "configure status");
    const client = freshClient();
    const first = await burst(client, 3);
    assertEqual(first.map((b) => b.allowed), [true, true, false], "first window");
    await sleep(1100);
    const second = await burst(client, 1);
    assertEqual(second[0], { allowed: true, remaining: 1 }, "after reset");
});

test("lowering the limit applies to an existing window", async () => {
    assertEqual((await configure({ window_seconds: 10, requests_per_window: 5 })).status, 200, "configure status");
    const client = freshClient();
    await burst(client, 2);
    assertEqual((await configure({ window_seconds: 10, requests_per_window: 2 })).status, 200, "configure status");
    const [next] = await burst(client, 1);
    assertEqual(next!.allowed, false, "request after lowering limit allowed");
});

const INVALID_BODIES: [string, unknown][] = [
    ["empty object", {}],
    ["missing requests_per_window", { window_seconds: 1 }],
    ["missing window_seconds", { requests_per_window: 1 }],
    ["zero window_seconds", { window_seconds: 0, requests_per_window: 1 }],
    ["zero requests_per_window", { window_seconds: 1, requests_per_window: 0 }],
    ["negative window_seconds", { window_seconds: -5, requests_per_window: 1 }],
    ["negative requests_per_window", { window_seconds: 1, requests_per_window: -5 }],
    ["fractional window_seconds", { window_seconds: 1.5, requests_per_window: 1 }],
    ["fractional requests_per_window", { window_seconds: 1, requests_per_window: 2.5 }],
    ["string window_seconds", { window_seconds: "1", requests_per_window: 1 }],
    ["string requests_per_window", { window_seconds: 1, requests_per_window: "1" }],
    ["null values", { window_seconds: null, requests_per_window: null }],
    ["boolean value", { window_seconds: true, requests_per_window: 1 }],
    ["extra key", { window_seconds: 1, requests_per_window: 1, burst: 10 }],
    ["array body", [1, 1]],
    ["JSON null body", "null"],
    ["JSON number body", "42"],
    ["malformed JSON", "{window_seconds: 1"],
];

for (const [label, body] of INVALID_BODIES) {
    test(`rejects ${label} with 400`, async () => {
        const r = await configure(body);
        assertEqual(r.status, 400, "status");
        assert(typeof r.body.error === "string" && r.body.error !== "", `expected an error message, got ${JSON.stringify(r.body)}`);
    });
}

test("rejected config leaves the current config unchanged", async () => {
    const config = { window_seconds: 10, requests_per_window: 3 };
    assertEqual((await configure(config)).status, 200, "configure status");
    for (const [, body] of INVALID_BODIES) await configure(body);
    await assertLimitInEffect(config);
    if (OPTS.conf !== "") assertEqual(readConfFile(), config, `${OPTS.conf} contents`);
});

test("concurrent /configure calls all succeed and leave a consistent config", async () => {
    const configs = Array.from({ length: OPTS.concurrency }, (_, i) => ({
        window_seconds: 10 + i,
        requests_per_window: 100 + i,
    }));
    const replies = await Promise.all(configs.map((c) => configure(c)));
    replies.forEach((r, i) => {
        assertEqual(r.status, 200, `call ${i} status`);
        assertEqual(r.body, configs[i], `call ${i} body`);
    });

    // Whichever call the server applied last must be what's on disk and in effect.
    // Probe the in-memory limit via remaining on a fresh client.
    const [probe] = await burst(freshClient(), 1);
    const remaining = probe!.remaining as number;
    const applied = configs.find((c) => c.requests_per_window - 1 === remaining);
    assert(applied !== undefined, `in-memory config isn't one of the posted configs (remaining=${remaining})`);
    if (OPTS.conf !== "") assertEqual(readConfFile(), applied, `${OPTS.conf} contents (should match in-memory config)`);
});

test("unknown route returns 404 JSON", async () => {
    const r = await post("/api/v1/configur", { window_seconds: 1, requests_per_window: 1 });
    assertEqual(r.status, 404, "status");
});

// ---- Runner ---------------------------------------------------------------

class SkipError extends Error {}
function skip(reason: string): never {
    throw new SkipError(reason);
}

// Captures what to restore after the run: the original throttle.conf contents
// if it existed, otherwise the server default (and delete the file afterwards).
function snapshotConfig(): { config: LimitConfig; hadFile: boolean } {
    if (OPTS.conf !== "" && existsSync(OPTS.conf)) {
        try {
            return { config: readConfFile() as LimitConfig, hadFile: true };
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
    console.log(`Testing ${OPTS.url}/api/v1/configure (conf file: ${OPTS.conf === "" ? "not checked" : OPTS.conf})\n`);

    const snapshot = snapshotConfig();
    let passed = 0;
    let failed = 0;
    let skipped = 0;

    try {
        for (const t of tests) {
            const start = performance.now();
            try {
                await t.run();
                passed++;
                console.log(`  PASS  ${t.name} (${(performance.now() - start).toFixed(0)}ms)`);
            } catch (err) {
                if (err instanceof SkipError) {
                    skipped++;
                    console.log(`  SKIP  ${t.name} (${err.message})`);
                    continue;
                }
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

    console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
});
