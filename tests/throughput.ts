// Fires N requests at POST /api/v1/ratelimit and reports how many were allowed/denied.
//
// Usage:
//   node tests/throughput.ts [--count 1000] [--concurrency 50] [--url http://localhost:3000]
//                    [--client test-client] [--resource test-resource]
//                    [--warmup 200] [--processes 1]
//
// --warmup     Requests each process sends before measuring, to open connections
//              and let the JIT settle. They use a separate client_id
//              ("<client>-warmup") so they don't consume the measured client's limit,
//              and they are excluded from the results.
// --processes  Number of OS processes generating load. A single Node process
//              saturates its own CPU at a few thousand req/s, which shows up as
//              client-side queueing latency; spreading the load avoids that.
//              --count and --concurrency are totals, split across processes.

import { fork, type ChildProcess } from "node:child_process";

type Options = {
    count: number;
    concurrency: number;
    url: string;
    client: string;
    resource: string;
    warmup: number;
    processes: number;
};

// `invalid` is set when the server answered but the body broke the response
// contract (see checkBody); the request still counts as allowed/denied.
type Result = { status: number; allow: boolean | null; ms: number; error?: string; invalid?: string };

// Share of the total work assigned to one process.
type Share = { count: number; concurrency: number };

// Measured run from one process. Times are wall-clock ms (performance.timeOrigin
// + performance.now()) so they can be compared across processes.
type RunOutput = { results: Result[]; startedAt: number; endedAt: number };

// Parent <-> child IPC messages.
type ToChild = { type: "init"; opts: Options; share: Share } | { type: "go" };
type ToParent = { type: "ready" } | ({ type: "done" } & RunOutput);

const CHILD_ENV = "tests/throughput_CHILD";

function parseArgs(argv: string[]): Options {
    const opts: Options = {
        count: 1000,
        concurrency: 50,
        url: `http://localhost:${Number(process.env.PORT) || 3000}`,
        client: "test-client",
        resource: "test-resource",
        warmup: 200,
        processes: 1,
    };
    for (let i = 0; i < argv.length; i += 2) {
        const key = argv[i]?.replace(/^--/, "");
        const value = argv[i + 1];
        if (value === undefined) throw new Error(`Missing value for ${argv[i]}`);
        switch (key) {
            case "count": opts.count = Number(value); break;
            case "concurrency": opts.concurrency = Number(value); break;
            case "url": opts.url = value.replace(/\/$/, ""); break;
            case "client": opts.client = value; break;
            case "resource": opts.resource = value; break;
            case "warmup": opts.warmup = Number(value); break;
            case "processes": opts.processes = Number(value); break;
            default: throw new Error(`Unknown option ${argv[i]}`);
        }
    }
    if (!Number.isInteger(opts.count) || opts.count <= 0) throw new Error("--count must be a positive integer");
    if (!Number.isInteger(opts.concurrency) || opts.concurrency <= 0) throw new Error("--concurrency must be a positive integer");
    if (!Number.isInteger(opts.warmup) || opts.warmup < 0) throw new Error("--warmup must be a non-negative integer");
    if (!Number.isInteger(opts.processes) || opts.processes <= 0) throw new Error("--processes must be a positive integer");
    if (opts.processes > opts.count) throw new Error("--processes cannot exceed --count");
    if (opts.processes > opts.concurrency) throw new Error("--processes cannot exceed --concurrency");
    return opts;
}

function wallNow(): number {
    return performance.timeOrigin + performance.now();
}

async function sendOne(url: string, client: string, resource: string): Promise<Result> {
    const start = performance.now();
    try {
        const res = await fetch(`${url}/api/v1/ratelimit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_id: client, resource: resource }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        const allow = typeof body.allowed === "boolean" ? body.allowed : null;
        const ms = performance.now() - start;
        const invalid = allow === null ? undefined : checkBody(body);
        return invalid === undefined ? { status: res.status, allow, ms } : { status: res.status, allow, ms, invalid };
    } catch (err) {
        return { status: 0, allow: null, ms: performance.now() - start, error: (err as Error).message };
    }
}

function isNonNegativeInteger(v: unknown): v is number {
    return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

// Returns a description of what's wrong with a /api/v1/ratelimit body, or undefined
// if it matches the contract:
//   allowed: { allowed: true,  remaining: <integer >= 0> }
//   denied:  { allowed: false, remaining: 0, retry_after: <integer >= 1> }
function checkBody(body: Record<string, unknown>): string | undefined {
    const shown = JSON.stringify(body);
    if (!isNonNegativeInteger(body.remaining)) {
        return `remaining must be a non-negative integer: ${shown}`;
    }
    if (body.allowed === true) {
        if (body.retry_after !== undefined) return `retry_after must be absent when allowed: ${shown}`;
        return undefined;
    }
    if (body.remaining !== 0) return `remaining must be 0 when denied: ${shown}`;
    if (!isNonNegativeInteger(body.retry_after) || body.retry_after < 1) {
        return `retry_after must be a positive integer when denied: ${shown}`;
    }
    return undefined;
}

// Simple worker pool: each worker pulls the next request index until done.
async function runPool(count: number, concurrency: number, send: () => Promise<Result>): Promise<Result[]> {
    const results: Result[] = [];
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
        while (next < count) {
            next++;
            results.push(await send());
        }
    });
    await Promise.all(workers);
    return results;
}

async function warmUp(opts: Options, share: Share): Promise<void> {
    if (opts.warmup === 0) return;
    const client = `${opts.client}-warmup`;
    await runPool(opts.warmup, share.concurrency, () => sendOne(opts.url, client, opts.resource));
}

async function measure(opts: Options, share: Share): Promise<RunOutput> {
    const startedAt = wallNow();
    const results = await runPool(share.count, share.concurrency, () => sendOne(opts.url, opts.client, opts.resource));
    return { results, startedAt, endedAt: wallNow() };
}

// Split `total` into `parts` integers that differ by at most 1.
function split(total: number, parts: number): number[] {
    return Array.from({ length: parts }, (_, i) => Math.floor(total / parts) + (i < total % parts ? 1 : 0));
}

function send(child: ChildProcess, msg: ToChild): void {
    child.send(msg);
}

function waitFor<T extends ToParent["type"]>(child: ChildProcess, type: T): Promise<Extract<ToParent, { type: T }>> {
    return new Promise((resolve, reject) => {
        const onMessage = (msg: ToParent) => {
            if (msg.type !== type) return;
            cleanup();
            resolve(msg as Extract<ToParent, { type: T }>);
        };
        const onExit = (code: number | null) => {
            cleanup();
            reject(new Error(`Load process ${child.pid} exited with code ${code} before sending "${type}"`));
        };
        const cleanup = () => {
            child.off("message", onMessage);
            child.off("exit", onExit);
        };
        child.on("message", onMessage);
        child.on("exit", onExit);
    });
}

// Fork one child per share. All children warm up first; measurement starts in
// every child at the same time once all of them are ready.
async function runMultiProcess(opts: Options): Promise<RunOutput> {
    const counts = split(opts.count, opts.processes);
    const concurrencies = split(opts.concurrency, opts.processes);
    const children = counts.map(() =>
        fork(import.meta.filename, [], { env: { ...process.env, [CHILD_ENV]: "1" } }),
    );
    try {
        const ready = children.map((child) => waitFor(child, "ready"));
        children.forEach((child, i) =>
            send(child, { type: "init", opts, share: { count: counts[i]!, concurrency: concurrencies[i]! } }),
        );
        await Promise.all(ready);

        const done = children.map((child) => waitFor(child, "done"));
        children.forEach((child) => send(child, { type: "go" }));
        const outputs = await Promise.all(done);

        return {
            results: outputs.flatMap((o) => o.results),
            startedAt: Math.min(...outputs.map((o) => o.startedAt)),
            endedAt: Math.max(...outputs.map((o) => o.endedAt)),
        };
    } finally {
        for (const child of children) if (child.connected) child.disconnect();
    }
}

function runChild(): void {
    let share: { opts: Options; share: Share } | undefined;
    process.on("message", async (msg: ToChild) => {
        try {
            if (msg.type === "init") {
                share = { opts: msg.opts, share: msg.share };
                await warmUp(msg.opts, msg.share);
                process.send!({ type: "ready" } satisfies ToParent);
            } else if (msg.type === "go" && share) {
                const output = await measure(share.opts, share.share);
                process.send!({ type: "done", ...output } satisfies ToParent);
            }
        } catch (err) {
            console.error((err as Error).message);
            process.exit(1);
        }
    });
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)]!;
}

function report({ results, startedAt, endedAt }: RunOutput): void {
    const elapsedMs = endedAt - startedAt;
    const allowed = results.filter((r) => r.allow === true).length;
    const denied = results.filter((r) => r.allow === false).length;
    const failed = results.filter((r) => r.allow === null);
    const invalid = results.filter((r) => r.invalid !== undefined);

    const statusCounts = new Map<number, number>();
    for (const r of results) statusCounts.set(r.status, (statusCounts.get(r.status) ?? 0) + 1);

    const latencies = results.map((r) => r.ms).sort((a, b) => a - b);

    console.log("");
    console.log(`Total:      ${results.length}`);
    console.log(`Allowed:    ${allowed}`);
    console.log(`Denied:     ${denied}`);
    console.log(`Failed:     ${failed.length}`);
    console.log(`Invalid:    ${invalid.length}`);
    console.log(`Statuses:   ${[...statusCounts].map(([s, n]) => `${s === 0 ? "network error" : s}=${n}`).join(", ")}`);
    console.log(`Duration:   ${(elapsedMs / 1000).toFixed(2)}s (${(results.length / (elapsedMs / 1000)).toFixed(0)} req/s)`);
    console.log(
        `Latency ms: p50=${percentile(latencies, 50).toFixed(1)} ` +
        `p95=${percentile(latencies, 95).toFixed(1)} ` +
        `p99=${percentile(latencies, 99).toFixed(1)} ` +
        `max=${(latencies.at(-1) ?? 0).toFixed(1)}`,
    );

    if (failed.length > 0) {
        const sample = failed.find((r) => r.error)?.error;
        if (sample) console.log(`First error: ${sample}`);
        process.exitCode = 1;
    }
    if (invalid.length > 0) {
        console.log(`First invalid response: ${invalid[0]!.invalid}`);
        process.exitCode = 1;
    }
}

async function main(): Promise<void> {
    const opts = parseArgs(process.argv.slice(2));
    console.log(
        `Sending ${opts.count} requests to ${opts.url}/api/v1/ratelimit ` +
        `(concurrency ${opts.concurrency}, processes ${opts.processes}, warmup ${opts.warmup}/process, ` +
        `client_id="${opts.client}", resource="${opts.resource}")`,
    );

    let output: RunOutput;
    if (opts.processes === 1) {
        const share = { count: opts.count, concurrency: opts.concurrency };
        await warmUp(opts, share);
        output = await measure(opts, share);
    } else {
        output = await runMultiProcess(opts);
    }
    report(output);
}

if (process.env[CHILD_ENV] === "1" && process.send) {
    runChild();
} else {
    main().catch((err) => {
        console.error((err as Error).message);
        process.exit(1);
    });
}
