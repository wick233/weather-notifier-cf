import { D1Repository } from "./db.ts";
import { sendNotifications } from "./notifier.ts";
import { locationQueryId, QWeatherClient } from "./qweather.ts";
import type { DeliveryResult, Env, LocationInfo, WatchBucket } from "./types.ts";

const HAZARD_RULES: ReadonlyArray<readonly [number, string, readonly string[]]> = [
  [4, "冰雹", ["冰雹"]],
  [4, "冻雨", ["冻雨"]],
  [4, "沙尘暴", ["强沙尘暴", "沙尘暴", "扬沙"]],
  [4, "暴雪", ["特大暴雪", "大暴雪", "暴雪"]],
  [4, "暴雨", ["特大暴雨", "大暴雨", "暴雨"]],
  [4, "强雷暴", ["雷暴", "强对流"]],
  [3, "雨夹雪", ["雨夹雪", "阵雨夹雪", "雨雪"]],
  [3, "下雪", ["大雪", "中雪", "小雪", "阵雪", "雪"]],
  [2, "雷阵雨/大雨", ["雷阵雨", "大雨", "中雨"]],
  [1, "下雨", ["小雨", "阵雨", "毛毛雨", "细雨", "雨"]],
];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const DAY_LABELS = ["今天", "明天", "后天"] as const;

export interface HazardEvent {
  level: number;
  category: string;
  weatherText: string;
  startTime: string;
  source: string;
  detail: string;
}

export function classifyWeatherText(text: string): [number, string] | null {
  if (!text) return null;
  for (const [level, category, keywords] of HAZARD_RULES) {
    if (keywords.some((kw) => text.includes(kw))) {
      return [level, category];
    }
  }
  return null;
}

function hhmmToMinutes(value: string): number {
  const parts = value.split(":");
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
    throw new Error(`Invalid time ${JSON.stringify(value)}, expected HH:MM`);
  }
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Time out of range: ${JSON.stringify(value)}`);
  }
  return hour * 60 + minute;
}

export function parseQuietHours(raw: string): [number, number] | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const idx = cleaned.indexOf("-");
  if (idx === -1) {
    throw new Error(`Invalid QUIET_HOURS format ${JSON.stringify(raw)}, expected HH:MM-HH:MM`);
  }
  return [
    hhmmToMinutes(cleaned.slice(0, idx).trim()),
    hhmmToMinutes(cleaned.slice(idx + 1).trim()),
  ];
}

export function isInQuietHours(
  quietHours: [number, number] | null,
  nowMs = Date.now(),
): boolean {
  if (!quietHours) return false;
  // Evaluate in Asia/Shanghai (UTC+8) since Cloudflare Workers run in UTC.
  const bj = new Date(nowMs + 8 * 3600 * 1000);
  const currentMinute = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  const [startMin, endMin] = quietHours;
  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return currentMinute >= startMin && currentMinute < endMin;
  }
  return currentMinute >= startMin || currentMinute < endMin;
}

function formatDayHeader(fxDate: string, index: number): string {
  const label = index < DAY_LABELS.length ? DAY_LABELS[index] : fxDate;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fxDate);
  if (!m) return `${label} (${fxDate})`;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const weekday = WEEKDAYS[dt.getUTCDay()];
  return `${label} (${m[2]}-${m[3]} ${weekday})`;
}

function formatHhmm(isoTime: string): string {
  const idx = isoTime.indexOf("T");
  if (idx !== -1) return isoTime.slice(idx + 1, idx + 6);
  return isoTime;
}

function safeFloat(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

export function buildDailyReport(
  loc: LocationInfo,
  daily: Array<Record<string, unknown>>,
  alerts: Array<Record<string, unknown>>,
): { title: string; body: string } {
  const title = `🌤 ${loc.display_name} 未来三天天气预报`;
  const lines: string[] = [];
  const hazardDays: string[] = [];

  for (let idx = 0; idx < Math.min(3, daily.length); idx++) {
    const day = daily[idx];
    const fxDate = String(day.fxDate || "");
    const header = formatDayHeader(fxDate, idx);
    const textDay = String(day.textDay || "-");
    const textNight = String(day.textNight || "-");
    const weatherDesc = textDay === textNight ? textDay : `${textDay}转${textNight}`;

    const tempMin = String(day.tempMin ?? "?");
    const tempMax = String(day.tempMax ?? "?");
    const windDir = String(day.windDirDay || "");
    const windScale = String(day.windScaleDay || "");
    const humidity = day.humidity ?? "";
    const precip = safeFloat(day.precip);

    const dayHazard = classifyWeatherText(textDay) || classifyWeatherText(textNight);
    if (dayHazard) {
      hazardDays.push(`${idx < 3 ? DAY_LABELS[idx] : fxDate}${dayHazard[1]}`);
    }

    const extra: string[] = [];
    const wind = `${windDir}${windScale}级`.trim();
    if (wind && wind !== "级") extra.push(wind);
    if (humidity !== "") extra.push(`湿度${humidity}%`);
    if (precip > 0) extra.push(`降水${precip.toFixed(1)}mm`);

    lines.push(`• ${header}：${weatherDesc}，${tempMin}℃ ~ ${tempMax}℃`);
    if (extra.length) {
      lines.push(`  ${extra.join(" · ")}`);
    }
  }

  if (hazardDays.length) {
    lines.push("");
    lines.push(`☂️ 提醒：${hazardDays.join("、")}，请注意携带雨具及出行安全。`);
  }

  if (alerts.length) {
    lines.push("");
    lines.push(`⚠️ 当前生效预警（${alerts.length}条）：`);
    for (const alert of alerts.slice(0, 3)) {
      const headline = String(alert.headline || alert.description || "气象预警");
      lines.push(`- ${headline}`);
    }
  }

  return { title, body: lines.join("\n") };
}

export function detectUpcomingHazard(
  hourly: Array<Record<string, unknown>>,
  minutelyData: Record<string, unknown> | null,
  lookaheadHours: number,
): HazardEvent | null {
  let bestEvent: HazardEvent | null = null;

  for (const item of hourly.slice(0, lookaheadHours)) {
    const text = String(item.text || "");
    const precip = safeFloat(item.precip);
    let classified = classifyWeatherText(text);
    if (!classified && precip > 0) {
      classified = [1, "降水"];
    }
    if (!classified) continue;

    const [level, category] = classified;
    const fxTime = formatHhmm(String(item.fxTime || ""));
    const pop = item.pop ?? "";
    const temp = item.temp ?? "";
    const detailParts = [`预计 ${fxTime} 起出现 ${text}`];
    if (temp !== "") detailParts.push(`气温 ${temp}℃`);
    if (pop !== "") detailParts.push(`降水概率 ${pop}%`);
    if (precip > 0) detailParts.push(`预计降水量 ${precip.toFixed(1)}mm`);

    const candidate: HazardEvent = {
      level,
      category,
      weatherText: text,
      startTime: fxTime,
      source: "hourly",
      detail: detailParts.join("，"),
    };
    if (!bestEvent || candidate.level > bestEvent.level) {
      bestEvent = candidate;
    }
  }

  if (minutelyData) {
    const summary = String(minutelyData.summary || "").trim();
    const minutelyList = Array.isArray(minutelyData.minutely)
      ? (minutelyData.minutely as Array<Record<string, unknown>>)
      : [];
    const firstPrecip = minutelyList.find((m) => safeFloat(m.precip) > 0);
    if (firstPrecip) {
      const mType = String(firstPrecip.type || "rain").toLowerCase();
      const isSnow = mType === "snow";
      const category = isSnow ? "下雪" : "下雨";
      const level = isSnow ? 3 : 1;
      const startHhmm = formatHhmm(String(firstPrecip.fxTime || ""));
      const detail = summary || `预计 ${startHhmm} 前后开始${category}`;

      if (!bestEvent || level > bestEvent.level) {
        bestEvent = {
          level,
          category,
          weatherText: category,
          startTime: startHhmm,
          source: "minutely",
          detail,
        };
      } else if (bestEvent.source === "hourly" && summary && !summary.includes("无降水")) {
        bestEvent = {
          ...bestEvent,
          startTime: startHhmm || bestEvent.startTime,
          source: "minutely+hourly",
          detail: `${summary}；${bestEvent.detail}`,
        };
      }
    }
  }

  return bestEvent;
}

function formatAlertMessage(
  loc: LocationInfo,
  alerts: Array<Record<string, unknown>>,
): { title: string; body: string } {
  const eventNames: string[] = [];
  for (const alert of alerts) {
    const ev = alert.eventType as Record<string, unknown> | undefined;
    const name = ev && typeof ev === "object" ? String(ev.name || "") : "";
    if (name && !eventNames.includes(name)) {
      eventNames.push(name);
    }
  }
  const tag = eventNames.length ? eventNames.join("、") : "气象预警";
  const title = `🚨 ${loc.display_name} 发布${tag}预警`;
  const blocks: string[] = [];

  for (const alert of alerts) {
    const headline = String(alert.headline || "气象灾害预警");
    const desc = String(alert.description || "").trim();
    const instruction = String(alert.instruction || "").trim();
    const expire = formatHhmm(String(alert.expireTime || ""));

    const lines = [`【${headline}】`];
    if (desc) lines.push(desc);
    if (expire) lines.push(`有效至：${expire}`);
    if (instruction) {
      const shortInst = instruction.length > 160 ? `${instruction.slice(0, 160)}...` : instruction;
      lines.push(`防御建议：${shortInst}`);
    }
    blocks.push(lines.join("\n"));
  }

  return { title, body: blocks.join("\n\n") };
}

function isHighSeverityAlert(alert: Record<string, unknown>): boolean {
  const severity = String(alert.severity || "").toLowerCase();
  if (severity === "severe" || severity === "extreme") return true;
  const ev = alert.eventType as Record<string, unknown> | undefined;
  const evName = ev && typeof ev === "object" ? String(ev.name || "") : "";
  const headline = String(alert.headline || "");
  return classifyWeatherText(`${evName} ${headline}`) !== null;
}

interface NotificationTarget {
  name: string;
  stateKey: string;
  notifyEnv: Partial<Env>;
  location: LocationInfo;
  enableDaily: boolean;
  enableWatch: boolean;
  watchIntervalMinutes: number;
  quietHours: [number, number] | null;
  bucket: WatchBucket;
}

function parseIntEnv(raw: string | undefined, fallback: number): number {
  const n = Number((raw || "").trim());
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const cleaned = (raw || "").trim().toLowerCase();
  if (!cleaned) return fallback;
  return cleaned === "1" || cleaned === "true" || cleaned === "yes" || cleaned === "on";
}

function hasAnyEnvNotifier(env: Env): boolean {
  return Boolean(
    env.BARK_URL?.trim() ||
      env.WECOM_WEBHOOK?.trim() ||
      env.FEISHU_WEBHOOK?.trim() ||
      env.DINGTALK_WEBHOOK?.trim() ||
      env.SERVERCHAN_KEY?.trim() ||
      env.PUSHPLUS_TOKEN?.trim() ||
      (env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim()),
  );
}

async function collectTargets(
  env: Env,
  api: QWeatherClient,
  repo: D1Repository,
): Promise<NotificationTarget[]> {
  const targets: NotificationTarget[] = [];
  const subBarks = new Set<string>();
  const defaultQuiet = parseQuietHours(env.QUIET_HOURS ?? "23:30-05:50");

  for (const sub of await repo.listSubscribers()) {
    if (!sub.bark_url || !sub.lat || !sub.lon) continue;
    subBarks.add(sub.bark_url.replace(/\/+$/, ""));
    const bucket = await repo.getWatchBucket(sub.id);
    let qh = defaultQuiet;
    try {
      qh = parseQuietHours(sub.quiet_hours);
    } catch {
      qh = defaultQuiet;
    }
    targets.push({
      name: `subscriber:${sub.id}`,
      stateKey: sub.id,
      notifyEnv: { BARK_URL: sub.bark_url },
      location: {
        name: sub.location_name || `${sub.lon},${sub.lat}`,
        adm2: "",
        adm1: "",
        location_id: sub.location_id,
        lat: sub.lat,
        lon: sub.lon,
        display_name: sub.location_name || `${sub.lon},${sub.lat}`,
      },
      enableDaily: sub.enable_daily,
      enableWatch: sub.enable_watch,
      watchIntervalMinutes: sub.watch_interval_minutes,
      quietHours: qh,
      bucket,
    });
  }

  const envBarkOnly =
    Boolean(env.BARK_URL?.trim()) &&
    !env.WECOM_WEBHOOK?.trim() &&
    !env.FEISHU_WEBHOOK?.trim() &&
    !env.DINGTALK_WEBHOOK?.trim() &&
    !env.SERVERCHAN_KEY?.trim() &&
    !env.PUSHPLUS_TOKEN?.trim() &&
    !(env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim());

  const skipEnvDup = envBarkOnly && subBarks.has((env.BARK_URL || "").trim().replace(/\/+$/, ""));

  if (env.WEATHER_LOCATION?.trim() && hasAnyEnvNotifier(env) && !skipEnvDup) {
    const query = env.WEATHER_LOCATION.trim();
    const cachedRaw = await repo.getGeoCache(query);
    let loc: LocationInfo | null = null;
    if (cachedRaw) {
      try {
        loc = JSON.parse(cachedRaw) as LocationInfo;
      } catch {
        loc = null;
      }
    }
    if (!loc) {
      loc = await api.lookupCity(query);
      await repo.setGeoCache(query, JSON.stringify(loc));
    }
    targets.unshift({
      name: "env",
      stateKey: "__env__",
      notifyEnv: env,
      location: loc,
      enableDaily: true,
      enableWatch: true,
      watchIntervalMinutes: 0,
      quietHours: defaultQuiet,
      bucket: await repo.getWatchBucket("__env__"),
    });
  }

  return targets;
}

async function fetchAlertsSafe(
  api: QWeatherClient,
  loc: LocationInfo,
): Promise<Array<Record<string, unknown>>> {
  try {
    return await api.getAlerts(loc);
  } catch (err) {
    console.warn("Failed to fetch alerts:", err);
    return [];
  }
}

async function fetchMinutelySafe(
  api: QWeatherClient,
  loc: LocationInfo,
  enabled: boolean,
): Promise<Record<string, unknown> | null> {
  if (!enabled) return null;
  try {
    return await api.getMinutely5m(loc);
  } catch (err) {
    console.warn("Failed to fetch minutely:", err);
    return null;
  }
}

async function cachedFetch<T>(
  cache: Map<string, Promise<T>>,
  kind: string,
  loc: LocationInfo,
  fetcher: () => Promise<T>,
): Promise<T> {
  const key = `${kind}|${locationQueryId(loc)}|${loc.lat},${loc.lon}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = fetcher();
    cache.set(key, pending);
  }
  return pending;
}

export async function runDaily(
  env: Env,
  client?: QWeatherClient,
  repo?: D1Repository,
): Promise<DeliveryResult[]> {
  const api = client || new QWeatherClient(env.QWEATHER_API_HOST, env.QWEATHER_API_KEY);
  const database = repo || new D1Repository(env.DB);
  const targets = await collectTargets(env, api, database);
  if (!targets.length) {
    return [];
  }

  const dailyCache = new Map<string, Promise<Array<Record<string, unknown>>>>();
  const alertCache = new Map<string, Promise<Array<Record<string, unknown>>>>();
  const results: DeliveryResult[] = [];

  for (const target of targets) {
    if (!target.enableDaily) continue;
    const daily = await cachedFetch(dailyCache, "daily", target.location, () =>
      api.getDaily3d(target.location),
    );
    const alerts = await cachedFetch(alertCache, "alerts", target.location, () =>
      fetchAlertsSafe(api, target.location),
    );
    const { title, body } = buildDailyReport(target.location, daily, alerts);
    results.push(...(await sendNotifications(target.notifyEnv, title, body, false)));
  }

  return results;
}

export async function runWatch(
  env: Env,
  client?: QWeatherClient,
  repo?: D1Repository,
  nowMs = Date.now(),
): Promise<DeliveryResult[]> {
  const api = client || new QWeatherClient(env.QWEATHER_API_HOST, env.QWEATHER_API_KEY);
  const database = repo || new D1Repository(env.DB);
  const targets = await collectTargets(env, api, database);
  if (!targets.length) {
    return [];
  }

  const lookaheadHours = parseIntEnv(env.WATCH_LOOKAHEAD_HOURS, 3);
  const cooldownSeconds = parseIntEnv(env.ALERT_COOLDOWN_MINUTES, 180) * 60;
  const enableMinutely = parseBoolEnv(env.ENABLE_MINUTELY, true);
  const nowSec = nowMs / 1000;

  const alertCache = new Map<string, Promise<Array<Record<string, unknown>>>>();
  const hourlyCache = new Map<string, Promise<Array<Record<string, unknown>>>>();
  const minutelyCache = new Map<string, Promise<Record<string, unknown> | null>>();
  const results: DeliveryResult[] = [];

  for (const target of targets) {
    if (!target.enableWatch) continue;

    if (target.watchIntervalMinutes > 0) {
      const lastChecked = target.bucket.watch.last_checked_at || 0;
      const minGap = Math.max(0, target.watchIntervalMinutes * 60 - 30);
      if (lastChecked > 0 && nowSec - lastChecked < minGap) {
        continue;
      }
    }

    const quiet = isInQuietHours(target.quietHours, nowMs);
    const alerts = await cachedFetch(alertCache, "alerts", target.location, () =>
      fetchAlertsSafe(api, target.location),
    );

    const seenSet = new Set(target.bucket.seen_alert_ids);
    const newAlerts: Array<Record<string, unknown>> = [];
    for (const alert of alerts) {
      const alertId = String(alert.id || "");
      if (!alertId || seenSet.has(alertId)) continue;
      if (quiet && !isHighSeverityAlert(alert)) continue;
      newAlerts.push(alert);
    }

    if (newAlerts.length) {
      const { title, body } = formatAlertMessage(target.location, newAlerts);
      results.push(...(await sendNotifications(target.notifyEnv, title, body, true)));
      for (const alert of newAlerts) {
        const aid = String(alert.id || "");
        if (aid && !seenSet.has(aid)) {
          target.bucket.seen_alert_ids.push(aid);
          seenSet.add(aid);
        }
        const msgType = alert.messageType as Record<string, unknown> | undefined;
        if (msgType && Array.isArray(msgType.supersedes)) {
          for (const oldId of msgType.supersedes) {
            const oldStr = String(oldId);
            if (oldStr && !seenSet.has(oldStr)) {
              target.bucket.seen_alert_ids.push(oldStr);
              seenSet.add(oldStr);
            }
          }
        }
      }
      target.bucket.seen_alert_ids = target.bucket.seen_alert_ids.slice(-200);
    }

    const hourly = await cachedFetch(hourlyCache, "hourly", target.location, () =>
      api.getHourly24h(target.location),
    );
    const minutely = await cachedFetch(minutelyCache, "minutely", target.location, () =>
      fetchMinutelySafe(api, target.location, enableMinutely),
    );
    const hazard = detectUpcomingHazard(hourly, minutely, lookaheadHours);

    const prevLevel = target.bucket.watch.active_level || 0;
    const prevCategory = target.bucket.watch.active_category || "";
    const lastNotifiedAt = target.bucket.watch.last_notified_at || 0;

    if (!hazard) {
      target.bucket.watch.active_level = 0;
      target.bucket.watch.active_category = "";
    } else {
      const escalated = hazard.level > prevLevel && prevLevel > 0;
      const newlyStarted = prevLevel === 0;
      const categoryChanged = hazard.category !== prevCategory;
      const cooldownReady = nowSec - lastNotifiedAt >= cooldownSeconds;

      let shouldNotify = escalated || ((newlyStarted || categoryChanged) && cooldownReady);
      if (shouldNotify && quiet && hazard.level < 4) {
        shouldNotify = false;
      }

      if (shouldNotify) {
        const title = `☔ ${target.location.display_name} 天气突变提醒：${hazard.category}`;
        const body = `${hazard.detail}\n当前监测窗口：未来 ${lookaheadHours} 小时\n请及时关注天气变化并做好防护。`;
        results.push(...(await sendNotifications(target.notifyEnv, title, body, true)));
        target.bucket.watch.active_level = hazard.level;
        target.bucket.watch.active_category = hazard.category;
        target.bucket.watch.last_notified_at = nowSec;
      } else if (!quiet || hazard.level >= 4) {
        target.bucket.watch.active_level = hazard.level;
        target.bucket.watch.active_category = hazard.category;
      }
    }

    target.bucket.watch.last_checked_at = nowSec;
    await database.saveWatchBucket(target.stateKey, target.bucket);
  }

  return results;
}

export async function sendTestForLocation(
  loc: LocationInfo,
  barkUrl: string,
  api: QWeatherClient,
): Promise<DeliveryResult[]> {
  const daily = await api.getDaily3d(loc);
  const alerts = await fetchAlertsSafe(api, loc);
  const { body: forecastBody } = buildDailyReport(loc, daily, alerts);
  const title = `✅ 天气通知测试成功（${loc.display_name}）`;
  const body = `和风天气接口连通正常，位置 ${loc.display_name} (${loc.lon}, ${loc.lat})。\n\n${forecastBody}`;
  return sendNotifications({ BARK_URL: barkUrl }, title, body, false);
}
