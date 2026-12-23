/**
 * status.enterworlds.space: checks every Worlds address every five minutes,
 * keeps 90 days of checks in D1, and draws the status page and its JSON.
 *
 * The site at the apex runs on a route, and a Worker cannot reach a route
 * Worker on its own zone through fetch, so the site is checked through the
 * SITE service binding. Every other address is a Custom Domain and is
 * fetched the way a visitor reaches it.
 */
import { bars, type Check, dayOf, DAYS, type DayRow, incidents, overall, probe, SERVICES, stateOf, uptime } from "./checks";
import { type Lang, type PageData, render } from "./page";

export interface Env {
  DB: D1Database;
  /** The identity service's GET /config, for an incident declared from the dashboard. */
  CONFIG_URL?: string;
  SITE?: Fetcher;
  ASSETS: Fetcher;
}

const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'none'; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export async function runChecks(env: Env, now = Math.floor(Date.now() / 1000)): Promise<Check[]> {
  const at = now - (now % 60);
  const results = await Promise.all(
    SERVICES.map(async (svc) => {
      const fetcher = svc.id === "site" && env.SITE ? (req: Request) => env.SITE!.fetch(req) : (req: Request) => fetch(req);
      return { service: svc.id, at, ...(await probe(svc, fetcher)) };
    }),
  );
  const stmt = env.DB.prepare("INSERT INTO checks (service, at, ok, ms, code) VALUES (?, ?, ?, ?, ?)");
  const day = env.DB.prepare(
    "INSERT INTO days (service, day, n, up) VALUES (?, ?, 1, ?) ON CONFLICT (service, day) DO UPDATE SET n = n + 1, up = up + excluded.up",
  );
  const writes = results.flatMap((r) => [stmt.bind(r.service, r.at, r.ok, r.ms, r.code), day.bind(r.service, dayOf(r.at), r.ok)]);
  // Keep 91 days; trim once an hour.
  if (new Date(now * 1000).getUTCMinutes() < 5) {
    writes.push(env.DB.prepare("DELETE FROM checks WHERE at < ?").bind(now - (DAYS + 1) * 86400));
    writes.push(env.DB.prepare("DELETE FROM days WHERE day < ?").bind(dayOf(now) - DAYS - 1));
  }
  await env.DB.batch(writes);
  return results;
}

export async function load(env: Env, now = Math.floor(Date.now() / 1000)): Promise<PageData> {
  // Every query reads only what it shows: two checks per address through the
  // (service, at) index, the daily totals, and the failed checks through their own index.
  const since = (dayOf(now) - DAYS + 1) * 86400 - 3 * 3600;
  const latestQ = env.DB.prepare("SELECT service, at, ok, ms, code FROM checks WHERE service = ? ORDER BY at DESC LIMIT 2");
  const results = await env.DB.batch([
    ...SERVICES.map((svc) => latestQ.bind(svc.id)),
    env.DB.prepare("SELECT service, day, n, up FROM days WHERE day >= ?").bind(dayOf(now) - DAYS + 1),
    env.DB.prepare("SELECT service, at FROM checks INDEXED BY checks_failed WHERE ok = 0 AND at >= ?").bind(since),
  ]);
  const failed = results[SERVICES.length + 1];
  const days = results[SERVICES.length];
  const latest = { results: results.slice(0, SERVICES.length).flatMap((r) => r.results.filter((c) => (c as unknown as Check).at >= now - 3 * 86400)) };
  const latestRows = latest.results as unknown as Check[];
  const dayRows = days.results as unknown as DayRow[];
  const lastAt: Record<string, number> = {};
  for (const r of latestRows) lastAt[r.service] = Math.max(lastAt[r.service] ?? 0, r.at);
  const today = dayOf(now);
  const services = SERVICES.map((svc) => {
    const mine = latestRows.filter((r) => r.service === svc.id);
    return { svc, state: stateOf(mine), ms: mine[0]?.ms ?? null, uptime: uptime(dayRows, svc.id), bars: bars(dayRows, svc.id, today) };
  });
  const times = Object.values(lastAt);
  let notice: PageData["notice"] = null;
  try {
    const r = await fetch(env.CONFIG_URL || "https://login.enterworlds.space/config", { signal: AbortSignal.timeout(3000) });
    const c = r.ok ? ((await r.json()) as { incident?: { on?: boolean } & PageData["notice"] }) : null;
    if (c?.incident?.on) notice = { title: c.incident.title, body: c.incident.body, startedAt: c.incident.startedAt, updates: c.incident.updates ?? [] };
  } catch {
    // The page still shows the checks without it.
  }
  return {
    notice,
    overall: overall(services.map((s) => s.state)),
    lastAt: times.length ? Math.max(...times) : null,
    services,
    incidents: incidents(failed.results as unknown as { service: string; at: number }[], lastAt),
  };
}

/** The page, its JSON and the static files, without the cache. */
async function serve(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/api/status.json") {
    const data = await load(env);
    const body = {
      overall: data.overall,
      checkedAt: data.lastAt ? new Date(data.lastAt * 1000).toISOString() : null,
      services: data.services.map((s) => ({
        id: s.svc.id,
        name: { ar: s.svc.ar, en: s.svc.en },
        host: s.svc.host,
        state: s.state,
        ms: s.ms,
        uptime90: s.uptime,
        days: s.bars.map((b) => ({ day: new Date((b.day * 86400 - 10800 + 3600) * 1000).toISOString().slice(0, 10), checks: b.n, passed: b.up })),
      })),
      incidents: data.incidents.map((i) => ({ service: i.service, from: new Date(i.from * 1000).toISOString(), to: new Date(i.to * 1000).toISOString(), ongoing: i.ongoing })),
    };
    return Response.json(body, { headers: { ...SECURITY, "cache-control": "public, max-age=30", "access-control-allow-origin": "*" } });
  }
  const lang: Lang | null = url.pathname === "/" ? "ar" : url.pathname === "/en/" ? "en" : null;
  if (url.pathname === "/en") return Response.redirect(new URL("/en/", url).toString(), 301);
  if (!lang) return env.ASSETS.fetch(request);
  const html = render(await load(env), lang);
  return new Response(html, { headers: { ...SECURITY, "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=30" } });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (url.pathname !== "/" && url.pathname !== "/en/" && url.pathname !== "/api/status.json") return serve(request, env);
    // The page and its JSON change every five minutes at most: one answer per
    // minute and data center is enough, whatever the query string says.
    const cache = (globalThis as unknown as { caches?: { default: Cache } }).caches?.default;
    const key = new Request(url.origin + url.pathname, { method: "GET" });
    const hit = cache ? await cache.match(key) : undefined;
    if (hit) return hit;
    const res = await serve(request, env);
    if (cache && res.status === 200) {
      const copy = new Response(res.clone().body, res);
      copy.headers.set("cache-control", "public, max-age=30, s-maxage=60");
      ctx.waitUntil(cache.put(key, copy));
    }
    return res;
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runChecks(env));
  },
} satisfies ExportedHandler<Env>;
