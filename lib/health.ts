// Health checks for GET /health, polled daily by the project monitor.
//
// The response is public. Only a HealthError's message reaches it, and every
// HealthError message is a literal written in this file (plus numbers we compute
// or names of missing env vars). Anything else a check throws is logged
// server-side and reported with a fixed "failed unexpectedly" sentence.
//
// Each error string is shown as a bullet in a phone push notification, so it is
// one plain-English sentence (no "component:" prefix) a non-engineer can read at
// a glance, under about 100 characters.
//
// Kept free of Next.js and local imports so it can be tested with plain `node --test`.

export class HealthError extends Error {}

export type Check = [name: string, run: () => Promise<void>];
export type HealthResult = { status: number; body: { errors: string[] } };

export const TIMEOUT_MS = 3000;

// Human-readable names for the checks, used in the generic failure and timeout
// sentences. The code identifier (the Check's name) is still what gets logged.
const CHECK_LABELS: Record<string, string> = {
  env: "Railway settings",
  listmonk: "Listmonk newsletter",
};

// Returned by app/health/route.ts if getHealth itself throws.
export const ENDPOINT_FAILED = "The health check failed unexpectedly. Details are in the Railway logs.";

class TimeoutError extends Error {}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function timeoutMessage(name: string, ms: number): string {
  const s = ms / 1000;
  const label = CHECK_LABELS[name];
  const after = `after ${s} ${plural(s, "second", "seconds")}.`;
  return label ? `The ${label} check timed out ${after}` : `One of the health checks timed out ${after}`;
}

function failedMessage(name: string): string {
  const label = CHECK_LABELS[name];
  return label
    ? `The ${label} check failed unexpectedly. Details are in the Railway logs.`
    : "One of the health checks failed unexpectedly. Details are in the Railway logs.";
}

// "A", "A and B", "A, B and C"
function listNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// The newsletter signup (app/actions.ts addSubscriber) can't work without these.
export const REQUIRED_ENV = [
  "LISTMONK_URL",
  "LISTMONK_USERNAME",
  "LISTMONK_PASSWORD",
  "NEWSLETTER_LIST_ID",
];

type Env = Record<string, string | undefined>;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export async function runChecks(checks: Check[], timeoutMs = TIMEOUT_MS): Promise<HealthResult> {
  const results = await Promise.allSettled(
    checks.map(([, run]) => withTimeout(Promise.resolve().then(run), timeoutMs)),
  );
  const errors = results.flatMap((r, i) => {
    if (r.status === "fulfilled") return [];
    const name = checks[i][0];
    if (r.reason instanceof TimeoutError) return [timeoutMessage(name, timeoutMs)];
    if (r.reason instanceof HealthError) return [r.reason.message];
    console.error(`health check "${name}" failed`, r.reason); // Railway logs only
    return [failedMessage(name)];
  });
  return { status: errors.length ? 503 : 200, body: { errors } };
}

export function envCheck(env: Env = process.env): Check {
  return ["env", async () => {
    const missing = REQUIRED_ENV.filter((k) => !env[k]);
    if (missing.length > 1 && missing.length === REQUIRED_ENV.length) {
      // Listing every name would run well past 100 characters.
      throw new HealthError(`All ${missing.length} newsletter settings are missing on Railway, so signups will fail.`);
    }
    if (missing.length) {
      const what = plural(missing.length, "setting is", "settings are");
      throw new HealthError(`The ${listNames(missing)} ${what} missing on Railway.`);
    }
  }];
}

// Read-only Listmonk calls that mirror what addSubscriber needs:
//   1. GET /api/health: Listmonk is up, can reach its database, and accepts our credentials.
//   2. GET /api/lists/:id: the newsletter list exists and the API user can see it.
//   3. GET /api/subscribers?per_page=1: the API user has subscriber access. Only the
//      status is used; the subscriber data is never read or returned.
// 2 and 3 only run once 1 passes, so bad credentials are reported once.
//
// Problems from 2 and 3 are combined into one sentence from this table, keyed by
// the sorted problem ids joined with "+".
const LISTMONK_PROBLEMS: Record<string, string> = {
  "list-missing": "Listmonk can't find the newsletter list, so newsletter signups will fail.",
  "list-denied": "Listmonk won't let the site see the newsletter list, so newsletter signups will fail.",
  "subscribers-denied": "Listmonk won't let the site access subscribers, so newsletter signups will fail.",
  unhealthy: "Listmonk is responding with errors, so newsletter signups may fail.",
  "list-missing+subscribers-denied":
    "Listmonk can't find the newsletter list and won't allow subscriber access, so signups will fail.",
  "list-missing+unhealthy": "Listmonk can't find the newsletter list and is responding with errors, so signups will fail.",
  "list-denied+subscribers-denied": "Listmonk won't let the site see the newsletter list or subscribers, so signups will fail.",
  "list-denied+unhealthy": "Listmonk is having errors and won't let the site see the newsletter list, so signups will fail.",
  "subscribers-denied+unhealthy": "Listmonk is having errors and won't let the site access subscribers, so signups will fail.",
};
export function listmonkCheck(env: Env = process.env, fetchImpl: typeof fetch = fetch): Check {
  return ["listmonk", async () => {
    const { LISTMONK_URL, LISTMONK_USERNAME, LISTMONK_PASSWORD, NEWSLETTER_LIST_ID } = env;
    // Missing config is already reported by the env check.
    if (!LISTMONK_URL || !LISTMONK_USERNAME || !LISTMONK_PASSWORD) return;

    const get = async (path: string) => {
      try {
        return await fetchImpl(`${LISTMONK_URL}${path}`, {
          headers: {
            Authorization: `Basic ${Buffer.from(`${LISTMONK_USERNAME}:${LISTMONK_PASSWORD}`).toString("base64")}`,
          },
          cache: "no-store",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        console.error('health check "listmonk" request failed', err);
        throw new HealthError("Listmonk can't be reached, so newsletter signups will fail.");
      }
    };
    const unhealthy = (res: Response) => {
      console.error(`health check "listmonk" got unhealthy response, status ${res.status}`);
      return "unhealthy";
    };

    const health = await get("/api/health");
    if (health.status === 401 || health.status === 403) throw new HealthError("Listmonk rejected the login, so newsletter signups will fail.");
    const data = health.ok ? await health.json().catch(() => null) : null;
    if (data?.data !== true) throw new HealthError(LISTMONK_PROBLEMS[unhealthy(health)]);

    const [list, subscribers] = await Promise.all([
      NEWSLETTER_LIST_ID ? get(`/api/lists/${encodeURIComponent(NEWSLETTER_LIST_ID)}`) : null,
      get("/api/subscribers?per_page=1"),
    ]);
    const problems: string[] = [];
    if (list && !list.ok) {
      if (list.status === 400 || list.status === 404) problems.push("list-missing");
      else if (list.status === 403) problems.push("list-denied");
      else problems.push(unhealthy(list));
    }
    if (!subscribers.ok) {
      if (subscribers.status === 403) problems.push("subscribers-denied");
      else problems.push(unhealthy(subscribers));
    }
    if (problems.length) {
      const key = [...new Set(problems)].sort().join("+");
      throw new HealthError(LISTMONK_PROBLEMS[key] ?? LISTMONK_PROBLEMS.unhealthy);
    }
  }];
}

export function getHealth(): Promise<HealthResult> {
  return runChecks([envCheck(), listmonkCheck()]);
}
