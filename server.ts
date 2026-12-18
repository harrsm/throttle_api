import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

// One limit that applies to every client_id + resource pair. Also the JSON
// shape of throttle.conf and of the /configure request and response.
type LimitConfig = { window_seconds: number; requests_per_window: number };
type Window = { start: number; count: number };

const CONFIG_PATH = "throttle.conf";

const DEFAULT_LIMIT: LimitConfig = { window_seconds: 1, requests_per_window: 1 };
const LIMIT_CONFIG_KEYS: ReadonlySet<string> = new Set(["window_seconds", "requests_per_window"]);

// Replaced as a whole (never mutated) by /configure once the new config is saved.
let CONFIG: LimitConfig = loadConfigFile();

// Organized as WINDOWS.get(client_id).get(resource) instead of a dictionary with
// concatenated client_id/resource keys so that 1) all client_id + resource pairs
// are unique and 2) this data design is much more efficient than using
// JSON.stringify({client_id,resource}) to guarantee unique key-pairs
const WINDOWS = new Map<string, Map<string, Window>>();

const PORT = Number(process.env.PORT) || 3000;

const app = express();

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Returns an error message if value is not a valid LimitConfig, otherwise null.
function validateLimitConfig(value: unknown): string | null {
    if (!isPlainObject(value)) {
        return "config must be a JSON object";
    }
    const extraKey = Object.keys(value).find((key) => !LIMIT_CONFIG_KEYS.has(key));
    if (extraKey !== undefined) {
        return `unexpected key "${extraKey}"; only window_seconds and requests_per_window are allowed`;
    }
    const v = value as Partial<LimitConfig>;
    if (!Number.isInteger(v.window_seconds) || (v.window_seconds as number) <= 0) {
        return "window_seconds must be a positive integer";
    }
    if (!Number.isInteger(v.requests_per_window) || (v.requests_per_window as number) <= 0) {
        return "requests_per_window must be a positive integer";
    }
    return null;
}

// Load ./throttle.conf (JSON) if it exists and is valid, otherwise use DEFAULT_LIMIT.
function loadConfigFile(path = CONFIG_PATH): LimitConfig {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        const error = validateLimitConfig(parsed);
        if (error === null) {
            const { window_seconds, requests_per_window } = parsed as LimitConfig;
            return { window_seconds, requests_per_window };
        }
        console.warn(`${path} is invalid (${error}); using defaults`);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            console.warn(`Could not read ${path}; using defaults:`, (err as Error).message);
        }
    }
    return DEFAULT_LIMIT;
}

// Write the config to ./throttle.conf as JSON. Writes to a temp file and renames
// it so a crash mid-write can't leave a truncated config behind. Throws on
// failure so the caller can decide how to respond.
function saveConfigFile(config: LimitConfig, path = CONFIG_PATH): void {
    const tmpPath = `${path}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", "utf8");
    renameSync(tmpPath, path);
}

// Replaces the limit with the {window_seconds, requests_per_window} body, saves
// it, and returns it.
function handleConfigure(req: Request, res: Response): void {
    const error = validateLimitConfig(req.body);
    if (error !== null) {
        res.status(400).json({ error });
        return;
    }

    const { window_seconds, requests_per_window } = req.body as LimitConfig;
    const updatedConfig: LimitConfig = { window_seconds, requests_per_window };

    try {
        saveConfigFile(updatedConfig);
    } catch (err) {
        console.error("Failed to save config:", (err as Error).message);
        res.status(500).json({ error: "Failed to save config" });
        return;
    }

    // Only apply the new config once it is safely on disk.
    CONFIG = updatedConfig;
    res.status(200).json(CONFIG);
}

// Accepts client_token and resource from a JSON body (POST)
function handleRateLimit(req: Request, res: Response): void {
    const { client_id, resource } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof client_id !== "string" || client_id === "" ||
        typeof resource !== "string" || resource === "") {
        res.status(400).json({ error: "client_token and resource must be non-empty strings" });
        return;
    }

    // wihtout having the known lists of resources and client_ids, implicitly
    // assuming each is reasonably finite
    // fetch the matching window for this resource+client_id, and make a new one if
    // 1) window object doesn't already exist, or if
    // 2) current window is longer than window_seconds
    const limit = CONFIG;

    let clientIdMap = WINDOWS.get(client_id);
    if (clientIdMap === undefined) {
        clientIdMap = new Map<string, Window>();
        WINDOWS.set(client_id, clientIdMap);
    }

    const now = Date.now();
    const windowMS = limit.window_seconds * 1000;
    let window = clientIdMap.get(resource);
    if (window === undefined || now - window.start >= windowMS) {
        window = { start: now, count: 0 };
        clientIdMap.set(resource, window);
    }

    // Denied requests are not counted, so a client that keeps retrying is
    // allowed again as soon as the window resets.
    if (window.count >= limit.requests_per_window) {
        const retryAfterSeconds = Math.ceil((windowMS - (now - window.start)) / 1000); // calculate remaining shutout window
        res.status(200).json({ allowed: false, remaining: 0, retry_after: retryAfterSeconds});
        return;
    }

    window.count++;
    res.status(200).json({ allowed: true, remaining: limit.requests_per_window - window.count});
}

app.use(express.json());

app.post("/api/v1/configure", handleConfigure);
app.post("/api/v1/ratelimit", handleRateLimit);

app.use((req, res) => {
    res.status(404).json({ error: "Not Found" });
});

const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) {
        next(err);
        return;
    }
    if ((err as { type?: string }).type === "entity.parse.failed") {
        res.status(400).json({ error: "Invalid JSON body" });
        return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal Server Error" });
};
app.use(errorHandler);

app.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
});
