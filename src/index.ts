import {
  constantTimeEqualText,
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  verifySessionToken,
} from "./auth.ts";
import { D1Repository, normalizeBarkUrl, normalizeWatchInterval } from "./db.ts";
import { parseQuietHours, runDaily, runWatch, sendTestForLocation } from "./monitor.ts";
import { QWeatherClient, QWeatherError } from "./qweather.ts";
import type { Env, LocationInfo, User } from "./types.ts";

interface AuthContext {
  user: User | null;
  legacyAccess: boolean;
}

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
  isHead = false,
): Response {
  const body = isHead ? null : JSON.stringify(payload);
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(extraHeaders || {}),
    },
  });
}

function extractCookie(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return "";
}

function buildSessionCookie(token: string, isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function clearSessionCookie(isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function validateCoords(latRaw: unknown, lonRaw: unknown): [string, string] {
  const latStr = String(latRaw ?? "").trim();
  const lonStr = String(lonRaw ?? "").trim();
  const lat = Number(latStr);
  const lon = Number(lonStr);
  if (!latStr || !lonStr || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new ApiError(400, "经纬度格式无效");
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new ApiError(400, "经纬度超出有效范围");
  }
  return [lat.toFixed(5), lon.toFixed(5)];
}

async function resolveCoordsInfo(
  api: QWeatherClient,
  lat: string,
  lon: string,
  fallbackName = "",
): Promise<LocationInfo> {
  try {
    return await api.lookupCity(`${lon},${lat}`);
  } catch {
    const label = fallbackName || `${lon},${lat}`;
    return {
      name: label,
      adm2: "",
      adm1: "",
      location_id: "",
      lat,
      lon,
      display_name: label,
    };
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (raw.length > 32 * 1024) {
    throw new ApiError(413, "请求体过大");
  }
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "JSON 格式错误");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

async function authenticateRequest(
  request: Request,
  url: URL,
  env: Env,
  repo: D1Repository,
  sessionSecret: string,
  body?: Record<string, unknown>,
): Promise<AuthContext | null> {
  const sessionToken = extractCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (sessionToken) {
    const userId = await verifySessionToken(sessionToken, sessionSecret);
    if (userId) {
      const user = await repo.getUserById(userId);
      if (user) return { user, legacyAccess: false };
    }
  }

  const apiToken =
    request.headers.get("X-Api-Token")?.trim() ||
    url.searchParams.get("token")?.trim() ||
    String(body?.token ?? "").trim();
  if (apiToken) {
    const user = await repo.getUserByApiToken(apiToken);
    if (user) return { user, legacyAccess: false };
  }

  const expectedCode = env.WEB_ACCESS_CODE?.trim() || "";
  if (expectedCode) {
    const candidate =
      request.headers.get("X-Access-Code")?.trim() ||
      String(body?.access_code ?? "").trim();
    if (candidate && constantTimeEqualText(candidate, expectedCode)) {
      return { user: null, legacyAccess: true };
    }
  }

  return null;
}

export interface HandlerDeps {
  qweatherFactory?: (env: Env) => QWeatherClient;
}

async function runScheduledTick(
  env: Env,
  api: QWeatherClient,
  repo: D1Repository,
  scheduledTimeMs: number,
  cron = "*/5 * * * *",
): Promise<{ dailyRan: boolean; watchCount: number }> {
  if (cron === "0 22 * * *") {
    const dailyRes = await runDaily(env, api, repo);
    return { dailyRan: true, watchCount: dailyRes.length };
  }
  let dailyRan = false;
  const bj = new Date(scheduledTimeMs + 8 * 3600 * 1000);
  if (bj.getUTCHours() === 6 && bj.getUTCMinutes() < 5) {
    const bjDate = bj.toISOString().slice(0, 10);
    if (await repo.claimDailyRun(bjDate)) {
      await runDaily(env, api, repo);
      dailyRan = true;
    }
  }
  const watchRes = await runWatch(env, api, repo, scheduledTimeMs);
  return { dailyRan, watchCount: watchRes.length };
}

export function createWorkerHandler(deps: HandlerDeps = {}): ExportedHandler<Env> {
  const getClient = (env: Env) =>
    deps.qweatherFactory
      ? deps.qweatherFactory(env)
      : new QWeatherClient(env.QWEATHER_API_HOST, env.QWEATHER_API_KEY);

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();
      const isHead = method === "HEAD";
      const isHttps = url.protocol === "https:" || request.headers.get("X-Forwarded-Proto") === "https";

      try {
        if ((method === "GET" || isHead) && path === "/healthz") {
          return jsonResponse(200, { ok: true }, undefined, isHead);
        }

        if (!path.startsWith("/api/")) {
          if (env.ASSETS) {
            return env.ASSETS.fetch(request);
          }
          return new Response("Not Found", { status: 404 });
        }

        const repo = new D1Repository(env.DB);
        const sessionSecret = await repo.getOrCreateSessionSecret();

        if ((method === "GET" || isHead) && path === "/api/meta") {
          const auth = await authenticateRequest(request, url, env, repo, sessionSecret);
          return jsonResponse(
            200,
            {
              ok: true,
              requires_invite_code: Boolean(env.WEB_ACCESS_CODE?.trim()),
              user: auth?.user || null,
            },
            undefined,
            isHead,
          );
        }

        if (method === "POST" && path === "/api/auth/register") {
          const body = await readJsonBody(request);
          const expected = env.WEB_ACCESS_CODE?.trim() || "";
          if (expected) {
            const candidate = String(body.invite_code ?? body.access_code ?? "").trim();
            if (!candidate || !constantTimeEqualText(candidate, expected)) {
              return jsonResponse(401, { ok: false, error: "邀请口令不正确" });
            }
          }
          const user = await repo.createUser(String(body.username || ""), String(body.password || ""));
          const token = await createSessionToken(user.id, sessionSecret);
          return jsonResponse(
            200,
            { ok: true, user, subscriber: null },
            { "Set-Cookie": buildSessionCookie(token, isHttps) },
          );
        }

        if (method === "POST" && path === "/api/auth/login") {
          const body = await readJsonBody(request);
          const user = await repo.authenticateUser(
            String(body.username || ""),
            String(body.password || ""),
          );
          if (!user) {
            return jsonResponse(401, { ok: false, error: "用户名或密码错误" });
          }
          const sub = await repo.getSubscriberByUserId(user.id);
          const token = await createSessionToken(user.id, sessionSecret);
          return jsonResponse(
            200,
            { ok: true, user, subscriber: sub },
            { "Set-Cookie": buildSessionCookie(token, isHttps) },
          );
        }

        if (method === "POST" && path === "/api/auth/logout") {
          return jsonResponse(
            200,
            { ok: true },
            { "Set-Cookie": clearSessionCookie(isHttps) },
          );
        }

        if (method === "POST" && path === "/api/cron/tick") {
          const cronSecret = env.CRON_SECRET?.trim() || env.WEB_ACCESS_CODE?.trim() || "";
          if (!cronSecret) {
            return jsonResponse(403, { ok: false, error: "未配置 CRON_SECRET 或 WEB_ACCESS_CODE" });
          }
          const bearer = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
          const provided =
            request.headers.get("X-Cron-Secret")?.trim() ||
            request.headers.get("X-Access-Code")?.trim() ||
            bearer ||
            url.searchParams.get("secret")?.trim() ||
            "";
          if (!provided || !constantTimeEqualText(provided, cronSecret)) {
            return jsonResponse(401, { ok: false, error: "定时任务密钥不正确" });
          }
          const summary = await runScheduledTick(env, getClient(env), repo, Date.now());
          return jsonResponse(200, { ok: true, ...summary });
        }

        const body = method === "POST" ? await readJsonBody(request) : undefined;
        const auth = await authenticateRequest(request, url, env, repo, sessionSecret, body);
        if (!auth) {
          return jsonResponse(401, { ok: false, error: "请先登录后再操作" });
        }

        if (method === "POST" && path === "/api/auth/rotate-token") {
          if (!auth.user) {
            return jsonResponse(401, { ok: false, error: "需要账号登录" });
          }
          const updated = await repo.rotateApiToken(auth.user.id);
          if (!updated) {
            return jsonResponse(404, { ok: false, error: "账号不存在" });
          }
          return jsonResponse(200, { ok: true, user: updated });
        }

        if (method === "GET" && path === "/api/geo") {
          const api = getClient(env);
          const latRaw = url.searchParams.get("lat")?.trim() || "";
          const lonRaw = url.searchParams.get("lon")?.trim() || "";
          const qRaw = url.searchParams.get("q")?.trim() || "";
          if (latRaw && lonRaw) {
            const [lat, lon] = validateCoords(latRaw, lonRaw);
            const info = await resolveCoordsInfo(api, lat, lon);
            return jsonResponse(200, { ok: true, locations: [info] });
          }
          if (!qRaw) {
            throw new ApiError(400, "请提供城市关键词 q 或经纬度 lat/lon");
          }
          const locations = await api.searchCities(qRaw, 5);
          return jsonResponse(200, { ok: true, locations });
        }

        if (method === "GET" && path === "/api/subscriber") {
          if (auth.user) {
            const sub = await repo.getSubscriberByUserId(auth.user.id);
            return jsonResponse(200, { ok: true, subscriber: sub });
          }
          const subId = url.searchParams.get("id")?.trim() || "";
          const barkUrl = url.searchParams.get("bark_url")?.trim() || "";
          const sub = subId
            ? await repo.getSubscriberById(subId)
            : barkUrl
              ? await repo.findSubscriberByBarkUrl(barkUrl)
              : null;
          if (!subId && !barkUrl) {
            throw new ApiError(400, "缺少 id 或 bark_url 参数");
          }
          return jsonResponse(200, { ok: true, subscriber: sub });
        }

        if (method === "POST" && path === "/api/subscriber" && body) {
          const api = getClient(env);
          const quietHours = String(body.quiet_hours ?? "23:30-05:50").trim();
          parseQuietHours(quietHours);
          const watchIntervalMinutes = normalizeWatchInterval(body.watch_interval_minutes);

          let lat = "";
          let lon = "";
          let locationId = String(body.location_id || "").trim();
          let locationName = String(body.location_name || "").trim();

          if (String(body.lat ?? "").trim() && String(body.lon ?? "").trim()) {
            [lat, lon] = validateCoords(body.lat, body.lon);
            if (!locationName || !locationId) {
              const resolved = await resolveCoordsInfo(api, lat, lon, locationName);
              locationId = locationId || resolved.location_id;
              locationName = locationName || resolved.display_name;
            }
          } else {
            const cityQuery = locationName || String(body.location_query || "").trim();
            if (!cityQuery) {
              throw new ApiError(400, "请先获取定位或选择城市");
            }
            const resolved = await api.lookupCity(cityQuery);
            lat = resolved.lat;
            lon = resolved.lon;
            locationId = resolved.location_id;
            locationName = resolved.display_name;
          }

          const saved = await repo.upsertSubscriber({
            userId: auth.user?.id || "",
            subId: auth.user ? null : String(body.id || "").trim() || null,
            label: String(body.label || "我的设备"),
            barkUrl: String(body.bark_url || ""),
            locationId,
            locationName,
            lat,
            lon,
            enableDaily: body.enable_daily !== false,
            enableWatch: body.enable_watch !== false,
            watchIntervalMinutes,
            quietHours,
          });
          return jsonResponse(200, { ok: true, subscriber: saved });
        }

        if (method === "POST" && path === "/api/location" && body) {
          const api = getClient(env);
          let existing = auth.user ? await repo.getSubscriberByUserId(auth.user.id) : null;
          if (!existing) {
            const subId = String(body.id || "").trim();
            const barkUrl = String(body.bark_url || "").trim();
            if (subId) existing = await repo.getSubscriberById(subId);
            else if (barkUrl) existing = await repo.findSubscriberByBarkUrl(barkUrl);
          }
          if (!existing) {
            return jsonResponse(404, { ok: false, error: "未找到对应的订阅配置，请先在设置页保存一次" });
          }
          if (auth.user && existing.user_id && existing.user_id !== auth.user.id) {
            return jsonResponse(403, { ok: false, error: "无权修改该订阅配置" });
          }
          const [lat, lon] = validateCoords(body.lat, body.lon);
          const resolved = await resolveCoordsInfo(api, lat, lon);
          const saved = await repo.upsertSubscriber({
            userId: existing.user_id || auth.user?.id || "",
            subId: existing.id,
            label: existing.label,
            barkUrl: existing.bark_url,
            locationId: resolved.location_id,
            locationName: resolved.display_name,
            lat,
            lon,
            enableDaily: existing.enable_daily,
            enableWatch: existing.enable_watch,
            watchIntervalMinutes: existing.watch_interval_minutes,
            quietHours: existing.quiet_hours,
          });
          return jsonResponse(200, { ok: true, subscriber: saved });
        }

        if (method === "POST" && path === "/api/test" && body) {
          const api = getClient(env);
          const barkUrl = normalizeBarkUrl(String(body.bark_url || ""));
          let info: LocationInfo;
          if (String(body.lat ?? "").trim() && String(body.lon ?? "").trim()) {
            const [lat, lon] = validateCoords(body.lat, body.lon);
            const locName = String(body.location_name || "").trim();
            const locId = String(body.location_id || "").trim();
            info = locName
              ? {
                  name: locName,
                  adm2: "",
                  adm1: "",
                  location_id: locId,
                  lat,
                  lon,
                  display_name: locName,
                }
              : await resolveCoordsInfo(api, lat, lon);
          } else {
            const cityQuery =
              String(body.location_name || "").trim() || String(body.location_query || "").trim();
            if (!cityQuery) {
              throw new ApiError(400, "请先获取定位或选择城市再发送测试");
            }
            info = await api.lookupCity(cityQuery);
          }
          const results = await sendTestForLocation(info, barkUrl, api);
          if (!results.length || results.some((r) => !r.ok)) {
            const detail = results
              .filter((r) => !r.ok)
              .map((r) => r.detail)
              .join("; ");
            return jsonResponse(502, { ok: false, error: detail || "Bark 推送失败" });
          }
          return jsonResponse(200, { ok: true, location_name: info.display_name });
        }

        return jsonResponse(404, { ok: false, error: "Not found" });
      } catch (err) {
        if (err instanceof ApiError) {
          return jsonResponse(err.status, { ok: false, error: err.message });
        }
        if (err instanceof QWeatherError) {
          return jsonResponse(502, { ok: false, error: err.message });
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes("必须") ||
          msg.includes("仅支持") ||
          msg.includes("不能") ||
          msg.includes("格式") ||
          msg.includes("至少") ||
          msg.includes("需在") ||
          msg.includes("缺少") ||
          msg.includes("已被注册") ||
          msg.includes("Time out of range") ||
          msg.includes("Invalid ")
        ) {
          return jsonResponse(400, { ok: false, error: msg });
        }
        console.error("Unhandled Worker error:", err);
        return jsonResponse(500, { ok: false, error: `服务器内部错误: ${msg}` });
      }
    },

    async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
      const api = getClient(env);
      const repo = new D1Repository(env.DB);
      ctx.waitUntil(runScheduledTick(env, api, repo, controller.scheduledTime, controller.cron));
    },
  };
}

export default createWorkerHandler();
