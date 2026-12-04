import assert from "node:assert/strict";
import test from "node:test";
import { createSessionToken, hashPassword, verifyPassword, verifySessionToken } from "../src/auth.ts";
import { D1Repository, normalizeBarkUrl, normalizeWatchInterval } from "../src/db.ts";
import { createWorkerHandler } from "../src/index.ts";
import {
  buildDailyReport,
  classifyWeatherText,
  detectUpcomingHazard,
  isInQuietHours,
  parseQuietHours,
  runWatch,
} from "../src/monitor.ts";
import type { Env, LocationInfo } from "../src/types.ts";

class InMemoryD1Statement {
  private params: unknown[] = [];
  private readonly store: InMemoryD1Database;
  private readonly sql: string;

  constructor(store: InMemoryD1Database, sql: string) {
    this.store = store;
    this.sql = sql;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    this.params = values;
    return this as unknown as D1PreparedStatement;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const res = await this.all<T>();
    return res.results[0] ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.store.execSelect(this.sql, this.params);
    return { success: true, meta: {} as D1Result<T>["meta"], results: rows as T[] };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const changes = this.store.execWrite(this.sql, this.params);
    return {
      success: true,
      meta: { changes } as D1Result<T>["meta"],
      results: [] as T[],
    };
  }

  async raw(): Promise<unknown[]> {
    return [];
  }
}

class InMemoryD1Database {
  meta = new Map<string, string>();
  users = new Map<string, Record<string, unknown>>();
  subscriptions = new Map<string, Record<string, unknown>>();
  watchState = new Map<string, Record<string, unknown>>();
  geoCache = new Map<string, string>();

  prepare(sql: string): D1PreparedStatement {
    return new InMemoryD1Statement(this, sql.replace(/\s+/g, " ").trim()) as unknown as D1PreparedStatement;
  }

  execSelect(sql: string, params: unknown[]): Array<Record<string, unknown>> {
    if (sql.startsWith("SELECT value FROM app_meta WHERE key =")) {
      const val = this.meta.get(String(params[0]));
      return val !== undefined ? [{ value: val }] : [];
    }
    if (sql.includes("FROM users WHERE username_lower =")) {
      const lower = String(params[0]);
      for (const u of this.users.values()) {
        if (u.username_lower === lower) return [u];
      }
      return [];
    }
    if (sql.includes("FROM users WHERE id =")) {
      const u = this.users.get(String(params[0]));
      return u ? [u] : [];
    }
    if (sql.includes("FROM users WHERE api_token =")) {
      const tok = String(params[0]);
      for (const u of this.users.values()) {
        if (u.api_token === tok) return [u];
      }
      return [];
    }
    if (sql.startsWith("SELECT * FROM subscriptions ORDER BY")) {
      return [...this.subscriptions.values()];
    }
    if (sql.startsWith("SELECT * FROM subscriptions WHERE id =")) {
      const s = this.subscriptions.get(String(params[0]));
      return s ? [s] : [];
    }
    if (sql.startsWith("SELECT * FROM subscriptions WHERE user_id =")) {
      const uid = String(params[0]);
      for (const s of this.subscriptions.values()) {
        if (s.user_id === uid) return [s];
      }
      return [];
    }
    if (sql.startsWith("SELECT * FROM subscriptions WHERE bark_url =")) {
      const bark = String(params[0]);
      for (const s of this.subscriptions.values()) {
        if (s.bark_url === bark) return [s];
      }
      return [];
    }
    if (sql.startsWith("SELECT * FROM watch_state WHERE sub_id =")) {
      const w = this.watchState.get(String(params[0]));
      return w ? [w] : [];
    }
    if (sql.startsWith("SELECT payload FROM geo_cache WHERE query =")) {
      const p = this.geoCache.get(String(params[0]));
      return p !== undefined ? [{ payload: p }] : [];
    }
    throw new Error(`Unhandled SELECT in mock D1: ${sql}`);
  }

  execWrite(sql: string, params: unknown[]): number {
    if (sql.startsWith("INSERT OR IGNORE INTO app_meta")) {
      const key = String(params[0]);
      if (!this.meta.has(key)) {
        this.meta.set(key, String(params[1]));
        return 1;
      }
      return 0;
    }
    if (sql.startsWith("INSERT OR REPLACE INTO app_meta")) {
      this.meta.set(String(params[0]), String(params[1]));
      return 1;
    }
    if (sql.startsWith("INSERT INTO users")) {
      const [id, username, username_lower, password_hash, api_token, created_at] = params;
      for (const u of this.users.values()) {
        if (u.username_lower === username_lower) {
          throw new Error("UNIQUE constraint failed: users.username_lower");
        }
      }
      this.users.set(String(id), { id, username, username_lower, password_hash, api_token, created_at });
      return 1;
    }
    if (sql.startsWith("UPDATE users SET api_token = ? WHERE id = ?")) {
      const u = this.users.get(String(params[1]));
      if (!u) return 0;
      u.api_token = String(params[0]);
      return 1;
    }
    if (sql.startsWith("INSERT INTO subscriptions")) {
      const [
        id,
        user_id,
        label,
        bark_url,
        location_id,
        location_name,
        lat,
        lon,
        enable_daily,
        enable_watch,
        watch_interval_minutes,
        quiet_hours,
        updated_at,
      ] = params;
      this.subscriptions.set(String(id), {
        id,
        user_id,
        label,
        bark_url,
        location_id,
        location_name,
        lat,
        lon,
        enable_daily,
        enable_watch,
        watch_interval_minutes,
        quiet_hours,
        updated_at,
      });
      return 1;
    }
    if (sql.startsWith("INSERT INTO watch_state")) {
      const [sub_id, last_checked_at, active_level, active_category, last_notified_at, seen_alert_ids] = params;
      this.watchState.set(String(sub_id), {
        sub_id,
        last_checked_at,
        active_level,
        active_category,
        last_notified_at,
        seen_alert_ids,
      });
      return 1;
    }
    if (sql.startsWith("INSERT OR REPLACE INTO geo_cache")) {
      this.geoCache.set(String(params[0]), String(params[1]));
      return 1;
    }
    throw new Error(`Unhandled WRITE in mock D1: ${sql}`);
  }
}

class FakeQWeather {
  hourlyCalls = 0;
  location: LocationInfo = {
    name: "东城",
    adm2: "北京",
    adm1: "北京市",
    location_id: "101011600",
    lat: "39.91755",
    lon: "116.41876",
    display_name: "北京 · 东城",
  };

  daily: Array<Record<string, unknown>>;
  hourly: Array<Record<string, unknown>>;
  minutely: Record<string, unknown>;
  alerts: Array<Record<string, unknown>>;

  constructor(
    daily: Array<Record<string, unknown>> = [
      { fxDate: "2026-12-04", textDay: "晴", textNight: "多云", tempMin: "-2", tempMax: "8", windDirDay: "北风", windScaleDay: "3", humidity: "40", precip: "0.0" },
    ],
    hourly: Array<Record<string, unknown>> = [],
    minutely: Record<string, unknown> = { code: "200", summary: "未来两小时无降水", minutely: [] },
    alerts: Array<Record<string, unknown>> = [],
  ) {
    this.daily = daily;
    this.hourly = hourly;
    this.minutely = minutely;
    this.alerts = alerts;
  }

  async searchCities(): Promise<LocationInfo[]> {
    return [this.location];
  }
  async lookupCity(): Promise<LocationInfo> {
    return this.location;
  }
  async getDaily3d(): Promise<Array<Record<string, unknown>>> {
    return this.daily;
  }
  async getHourly24h(): Promise<Array<Record<string, unknown>>> {
    this.hourlyCalls += 1;
    return this.hourly;
  }
  async getMinutely5m(): Promise<Record<string, unknown>> {
    return this.minutely;
  }
  async getAlerts(): Promise<Array<Record<string, unknown>>> {
    return this.alerts;
  }
}

test("PBKDF2 password hashing and HMAC session tokens", async () => {
  const hash = await hashPassword("secret123");
  assert.equal(await verifyPassword("secret123", hash), true);
  assert.equal(await verifyPassword("wrong", hash), false);

  const now = 1_700_000_000;
  const token = await createSessionToken("u1", "signing-secret", 60, now);
  assert.equal(await verifySessionToken(token, "signing-secret", now + 10), "u1");
  assert.equal(await verifySessionToken(token, "bad-secret", now + 10), null);
  assert.equal(await verifySessionToken(token, "signing-secret", now + 61), null);
});

test("hazard classification and Beijing-time quiet hours", () => {
  assert.deepEqual(classifyWeatherText("雷阵雨伴有冰雹"), [4, "冰雹"]);
  assert.deepEqual(classifyWeatherText("雨夹雪"), [3, "雨夹雪"]);
  assert.deepEqual(classifyWeatherText("小雨"), [1, "下雨"]);
  assert.equal(classifyWeatherText("晴"), null);

  const qh = parseQuietHours("23:30-05:50");
  // 2026-12-04T18:00:00Z == 2026-12-05T02:00:00+08:00 (inside quiet hours)
  assert.equal(isInQuietHours(qh, Date.UTC(2026, 11, 4, 18, 0, 0)), true);
  // 2026-12-04T22:00:00Z == 2026-12-05T06:00:00+08:00 (outside quiet hours)
  assert.equal(isInQuietHours(qh, Date.UTC(2026, 11, 4, 22, 0, 0)), false);

  const hazard = detectUpcomingHazard(
    [{ fxTime: "2026-12-04T14:00+08:00", text: "多云" }],
    { summary: "20分钟后下小雨", minutely: [{ fxTime: "2026-12-04T13:30+08:00", precip: "0.2", type: "rain" }] },
    3,
  );
  assert.equal(hazard?.category, "下雨");
});

test("D1 watch throttling, jitter tolerance, and escalation", async () => {
  assert.equal(normalizeBarkUrl("KeyABC"), "https://api.day.app/KeyABC");
  assert.equal(normalizeWatchInterval("15"), 15);
  assert.throws(() => normalizeWatchInterval("7"));

  const d1 = new InMemoryD1Database();
  const repo = new D1Repository(d1 as unknown as D1Database);
  await repo.upsertSubscriber({
    userId: "u1",
    label: "MyPhone",
    barkUrl: "KeyABC",
    locationId: "101011600",
    locationName: "北京 · 东城",
    lat: "39.91",
    lon: "116.41",
    enableDaily: true,
    enableWatch: true,
    watchIntervalMinutes: 15,
    quietHours: "",
  });

  const env: Env = {
    DB: d1 as unknown as D1Database,
    QWEATHER_API_HOST: "example.qweatherapi.com",
    QWEATHER_API_KEY: "test-key",
  };
  const fake = new FakeQWeather(undefined, [
    { fxTime: "2026-12-04T15:00+08:00", text: "小雨", pop: "80", precip: "1.0" },
  ]);

  const pushed: Array<{ url: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("api.day.app")) {
      pushed.push({ url, body: JSON.parse(String(init?.body || "{}")) });
      return new Response(JSON.stringify({ code: 200 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const t0 = Date.UTC(2026, 11, 4, 6, 0, 0); // 14:00 Beijing
    await runWatch(env, fake as never, repo, t0);
    assert.equal(fake.hourlyCalls, 1);
    assert.equal(pushed.length, 1);
    assert.match(String(pushed[0].body.title), /下雨/);

    // +5m skipped (interval=15m)
    await runWatch(env, fake as never, repo, t0 + 5 * 60 * 1000);
    assert.equal(fake.hourlyCalls, 1);

    // +14m40s runs (30s jitter tolerance) with escalation to Hail -> pushes immediately
    fake.hourly = [{ fxTime: "2026-12-04T15:00+08:00", text: "雷阵雨伴有冰雹", pop: "95", precip: "8.0" }];
    await runWatch(env, fake as never, repo, t0 + (14 * 60 + 40) * 1000);
    assert.equal(fake.hourlyCalls, 2);
    assert.equal(pushed.length, 2);
    assert.match(String(pushed[1].body.title), /冰雹/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Worker fetch auth, subscriber persistence, token location update, and scheduled cron", async () => {
  const d1 = new InMemoryD1Database();
  const fake = new FakeQWeather();
  const worker = createWorkerHandler({ qweatherFactory: () => fake as never });
  const env: Env = {
    DB: d1 as unknown as D1Database,
    QWEATHER_API_HOST: "example.qweatherapi.com",
    QWEATHER_API_KEY: "test-key",
    WEB_ACCESS_CODE: "invite99",
  };

  // 1. Healthz
  const health = await worker.fetch!(new Request("https://weather.131133.xyz/healthz"), env, {} as ExecutionContext);
  assert.equal(health.status, 200);

  // 2. Register fails with bad invite code
  const badReg = await worker.fetch!(
    new Request("https://weather.131133.xyz/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password1", invite_code: "nope" }),
    }),
    env,
    {} as ExecutionContext,
  );
  assert.equal(badReg.status, 401);

  // 3. Register succeeds and sets HttpOnly Secure cookie
  const okReg = await worker.fetch!(
    new Request("https://weather.131133.xyz/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password1", invite_code: "invite99" }),
    }),
    env,
    {} as ExecutionContext,
  );
  assert.equal(okReg.status, 200);
  const setCookie = okReg.headers.get("Set-Cookie") || "";
  assert.match(setCookie, /wn_session=.*HttpOnly.*Secure/);
  const cookiePair = setCookie.split(";")[0];
  const regBody = (await okReg.json()) as { user: { api_token: string } };

  // 4. Save subscriber with cookie
  const saveRes = await worker.fetch!(
    new Request("https://weather.131133.xyz/api/subscriber", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookiePair },
      body: JSON.stringify({
        bark_url: "AliceBark",
        label: "AlicePhone",
        lat: "39.91",
        lon: "116.41",
        location_id: "101011600",
        location_name: "北京 · 东城",
        watch_interval_minutes: 10,
      }),
    }),
    env,
    {} as ExecutionContext,
  );
  assert.equal(saveRes.status, 200);

  // 5. Shortcuts update via ?token=... without cookie
  const locRes = await worker.fetch!(
    new Request(`https://weather.131133.xyz/api/location?token=${regBody.user.api_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lat: 31.2304, lon: 121.4737 }),
    }),
    env,
    {} as ExecutionContext,
  );
  assert.equal(locRes.status, 200);
  const locJson = (await locRes.json()) as { subscriber: { lat: string } };
  assert.equal(locJson.subscriber.lat, "31.23040");

  // 6. Scheduled daily cron at 22:00 UTC sends Bark message
  const pushedTitles: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || "{}"));
    pushedTitles.push(String(parsed.title));
    return new Response(JSON.stringify({ code: 200 }), { status: 200 });
  }) as typeof fetch;

  try {
    // Single */5 cron at 06:00 Beijing (22:00 UTC) sends daily report once per day
    const bj6amUtcMs = Date.UTC(2026, 11, 4, 22, 0, 0);
    const waits: Promise<unknown>[] = [];
    await worker.scheduled!(
      { cron: "*/5 * * * *", scheduledTime: bj6amUtcMs, noRetry() {} },
      env,
      { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    );
    await Promise.all(waits);
    assert.equal(pushedTitles.length, 1);
    assert.match(pushedTitles[0], /未来三天天气预报/);

    // Second trigger inside 06:00-06:04 window on same day does not duplicate daily report
    const waits2: Promise<unknown>[] = [];
    await worker.scheduled!(
      { cron: "*/5 * * * *", scheduledTime: bj6amUtcMs + 3 * 60 * 1000, noRetry() {} },
      env,
      { waitUntil: (p: Promise<unknown>) => waits2.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    );
    await Promise.all(waits2);
    assert.equal(pushedTitles.length, 1);

    // HTTP /api/cron/tick requires secret and triggers watch check
    const badTick = await worker.fetch!(
      new Request("https://weather.131133.xyz/api/cron/tick", { method: "POST" }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(badTick.status, 401);

    const okTick = await worker.fetch!(
      new Request("https://weather.131133.xyz/api/cron/tick", {
        method: "POST",
        headers: { "X-Cron-Secret": "invite99" },
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(okTick.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Silence unused import lint
  assert.ok(buildDailyReport);
});
