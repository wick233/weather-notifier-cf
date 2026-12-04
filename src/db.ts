import { hashPassword, randomHex, verifyPassword } from "./auth.ts";
import type { Subscriber, User, WatchBucket } from "./types.ts";

export const DEFAULT_WATCH_INTERVAL_MINUTES = 5;
export const ALLOWED_WATCH_INTERVALS = [5, 10, 15, 30, 60] as const;

export function normalizeWatchInterval(rawValue: unknown): number {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return DEFAULT_WATCH_INTERVAL_MINUTES;
  }
  const minutes = Number(String(rawValue).trim());
  if (!Number.isInteger(minutes) || !(ALLOWED_WATCH_INTERVALS as readonly number[]).includes(minutes)) {
    throw new Error(`监控频率仅支持 ${ALLOWED_WATCH_INTERVALS.join("、")} 分钟`);
  }
  return minutes;
}

export function normalizeBarkUrl(rawValue: string): string {
  const value = rawValue.trim();
  if (!value) {
    throw new Error("Bark 推送地址或 Key 不能为空");
  }
  if (!value.includes("://")) {
    const key = value.replace(/^\/+|\/+$/g, "");
    if (!key || key.includes("/") || /\s/.test(key)) {
      throw new Error("Bark Key 格式不正确，请填写 Bark Key 或完整 URL");
    }
    return `https://api.day.app/${key}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Bark 地址格式无效");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
    throw new Error("Bark 地址必须以 http:// 或 https:// 开头");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    throw new Error("Bark URL 缺少设备 Key 路径，例如 https://api.day.app/你的Key");
  }
  return value.replace(/\/+$/, "");
}

function validateUsername(rawUsername: string): string {
  const username = rawUsername.trim();
  if (username.length < 2 || username.length > 32) {
    throw new Error("用户名长度需在 2 到 32 个字符之间");
  }
  if (/\s/.test(username)) {
    throw new Error("用户名不能包含空格");
  }
  return username;
}

function nowBeijingIso(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return `${d.toISOString().slice(0, 19)}+08:00`;
}

interface SubRow {
  id: string;
  user_id: string;
  label: string;
  bark_url: string;
  location_id: string;
  location_name: string;
  lat: string;
  lon: string;
  enable_daily: number;
  enable_watch: number;
  watch_interval_minutes: number;
  quiet_hours: string;
  updated_at: string;
}

function rowToSubscriber(row: SubRow): Subscriber {
  return {
    id: row.id,
    user_id: row.user_id || "",
    label: row.label,
    bark_url: row.bark_url,
    location_id: row.location_id,
    location_name: row.location_name,
    lat: row.lat,
    lon: row.lon,
    enable_daily: Boolean(row.enable_daily),
    enable_watch: Boolean(row.enable_watch),
    watch_interval_minutes: Number(row.watch_interval_minutes) || DEFAULT_WATCH_INTERVAL_MINUTES,
    quiet_hours: row.quiet_hours,
    updated_at: row.updated_at,
  };
}

export class D1Repository {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async getOrCreateSessionSecret(): Promise<string> {
    const existing = await this.db
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .bind("session_secret")
      .first<{ value: string }>();
    if (existing?.value) {
      return existing.value;
    }
    const secret = randomHex(32);
    await this.db
      .prepare("INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)")
      .bind("session_secret", secret)
      .run();
    const reread = await this.db
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .bind("session_secret")
      .first<{ value: string }>();
    return reread?.value || secret;
  }

  async createUser(username: string, password: string): Promise<User> {
    const cleanName = validateUsername(username);
    const pwdHash = await hashPassword(password);
    const userId = randomHex(6);
    const apiToken = randomHex(16);
    const createdAt = nowBeijingIso();

    try {
      await this.db
        .prepare(
          `INSERT INTO users (id, username, username_lower, password_hash, api_token, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(userId, cleanName, cleanName.toLowerCase(), pwdHash, apiToken, createdAt)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("unique")) {
        throw new Error("该用户名已被注册");
      }
      throw err;
    }

    return { id: userId, username: cleanName, api_token: apiToken, created_at: createdAt };
  }

  async authenticateUser(username: string, password: string): Promise<User | null> {
    const cleanLower = username.trim().toLowerCase();
    if (!cleanLower || !password) return null;
    const row = await this.db
      .prepare(
        "SELECT id, username, password_hash, api_token, created_at FROM users WHERE username_lower = ?",
      )
      .bind(cleanLower)
      .first<{ id: string; username: string; password_hash: string; api_token: string; created_at: string }>();
    if (!row) return null;
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) return null;
    return {
      id: row.id,
      username: row.username,
      api_token: row.api_token,
      created_at: row.created_at,
    };
  }

  async getUserById(userId: string): Promise<User | null> {
    const row = await this.db
      .prepare("SELECT id, username, api_token, created_at FROM users WHERE id = ?")
      .bind(userId.trim())
      .first<User>();
    return row || null;
  }

  async getUserByApiToken(apiToken: string): Promise<User | null> {
    const token = apiToken.trim();
    if (!token) return null;
    const row = await this.db
      .prepare("SELECT id, username, api_token, created_at FROM users WHERE api_token = ?")
      .bind(token)
      .first<User>();
    return row || null;
  }

  async rotateApiToken(userId: string): Promise<User | null> {
    const newToken = randomHex(16);
    const res = await this.db
      .prepare("UPDATE users SET api_token = ? WHERE id = ?")
      .bind(newToken, userId.trim())
      .run();
    if ((res.meta?.changes ?? 0) === 0) {
      return null;
    }
    return this.getUserById(userId);
  }

  async listSubscribers(): Promise<Subscriber[]> {
    const res = await this.db
      .prepare("SELECT * FROM subscriptions ORDER BY updated_at ASC")
      .all<SubRow>();
    return (res.results || []).map(rowToSubscriber);
  }

  async getSubscriberById(subId: string): Promise<Subscriber | null> {
    const row = await this.db
      .prepare("SELECT * FROM subscriptions WHERE id = ?")
      .bind(subId.trim())
      .first<SubRow>();
    return row ? rowToSubscriber(row) : null;
  }

  async getSubscriberByUserId(userId: string): Promise<Subscriber | null> {
    const row = await this.db
      .prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1")
      .bind(userId.trim())
      .first<SubRow>();
    return row ? rowToSubscriber(row) : null;
  }

  async findSubscriberByBarkUrl(rawBarkUrl: string): Promise<Subscriber | null> {
    const normalized = normalizeBarkUrl(rawBarkUrl);
    const row = await this.db
      .prepare("SELECT * FROM subscriptions WHERE bark_url = ? ORDER BY updated_at DESC LIMIT 1")
      .bind(normalized)
      .first<SubRow>();
    return row ? rowToSubscriber(row) : null;
  }

  async upsertSubscriber(input: {
    userId?: string;
    subId?: string | null;
    label: string;
    barkUrl: string;
    locationId: string;
    locationName: string;
    lat: string;
    lon: string;
    enableDaily: boolean;
    enableWatch: boolean;
    watchIntervalMinutes?: number;
    quietHours: string;
  }): Promise<Subscriber> {
    const normalizedBark = normalizeBarkUrl(input.barkUrl);
    const normalizedInterval = normalizeWatchInterval(input.watchIntervalMinutes);
    const userId = (input.userId || "").trim();
    const updatedAt = nowBeijingIso();

    let existing: SubRow | null = null;
    if (userId) {
      existing = await this.db
        .prepare("SELECT * FROM subscriptions WHERE user_id = ? LIMIT 1")
        .bind(userId)
        .first<SubRow>();
    }
    if (!existing && input.subId?.trim()) {
      existing = await this.db
        .prepare("SELECT * FROM subscriptions WHERE id = ?")
        .bind(input.subId.trim())
        .first<SubRow>();
    }
    if (!existing) {
      existing = await this.db
        .prepare(
          "SELECT * FROM subscriptions WHERE bark_url = ? AND (user_id = '' OR user_id = ?) LIMIT 1",
        )
        .bind(normalizedBark, userId)
        .first<SubRow>();
    }

    const assignedId = existing?.id || input.subId?.trim() || randomHex(6);
    const ownerId = userId || existing?.user_id || "";

    const record: Subscriber = {
      id: assignedId,
      user_id: ownerId,
      label: input.label.trim() || "我的设备",
      bark_url: normalizedBark,
      location_id: input.locationId.trim(),
      location_name: input.locationName.trim() || `${input.lon},${input.lat}`,
      lat: input.lat.trim(),
      lon: input.lon.trim(),
      enable_daily: Boolean(input.enableDaily),
      enable_watch: Boolean(input.enableWatch),
      watch_interval_minutes: normalizedInterval,
      quiet_hours: input.quietHours.trim(),
      updated_at: updatedAt,
    };

    await this.db
      .prepare(
        `INSERT INTO subscriptions (
          id, user_id, label, bark_url, location_id, location_name,
          lat, lon, enable_daily, enable_watch, watch_interval_minutes, quiet_hours, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          user_id = excluded.user_id,
          label = excluded.label,
          bark_url = excluded.bark_url,
          location_id = excluded.location_id,
          location_name = excluded.location_name,
          lat = excluded.lat,
          lon = excluded.lon,
          enable_daily = excluded.enable_daily,
          enable_watch = excluded.enable_watch,
          watch_interval_minutes = excluded.watch_interval_minutes,
          quiet_hours = excluded.quiet_hours,
          updated_at = excluded.updated_at`,
      )
      .bind(
        record.id,
        record.user_id,
        record.label,
        record.bark_url,
        record.location_id,
        record.location_name,
        record.lat,
        record.lon,
        record.enable_daily ? 1 : 0,
        record.enable_watch ? 1 : 0,
        record.watch_interval_minutes,
        record.quiet_hours,
        record.updated_at,
      )
      .run();

    return record;
  }

  async getWatchBucket(subId: string): Promise<WatchBucket> {
    const row = await this.db
      .prepare("SELECT * FROM watch_state WHERE sub_id = ?")
      .bind(subId)
      .first<{
        last_checked_at: number;
        active_level: number;
        active_category: string;
        last_notified_at: number;
        seen_alert_ids: string;
      }>();
    if (!row) {
      return {
        seen_alert_ids: [],
        watch: { last_checked_at: 0, active_level: 0, active_category: "", last_notified_at: 0 },
      };
    }
    let seen: string[] = [];
    try {
      const parsed = JSON.parse(row.seen_alert_ids);
      if (Array.isArray(parsed)) seen = parsed.map(String);
    } catch {
      seen = [];
    }
    return {
      seen_alert_ids: seen,
      watch: {
        last_checked_at: Number(row.last_checked_at || 0),
        active_level: Number(row.active_level || 0),
        active_category: String(row.active_category || ""),
        last_notified_at: Number(row.last_notified_at || 0),
      },
    };
  }

  async saveWatchBucket(subId: string, bucket: WatchBucket): Promise<void> {
    const seenJson = JSON.stringify(bucket.seen_alert_ids.slice(-200));
    await this.db
      .prepare(
        `INSERT INTO watch_state (
          sub_id, last_checked_at, active_level, active_category, last_notified_at, seen_alert_ids
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(sub_id) DO UPDATE SET
          last_checked_at = excluded.last_checked_at,
          active_level = excluded.active_level,
          active_category = excluded.active_category,
          last_notified_at = excluded.last_notified_at,
          seen_alert_ids = excluded.seen_alert_ids`,
      )
      .bind(
        subId,
        bucket.watch.last_checked_at || 0,
        bucket.watch.active_level || 0,
        bucket.watch.active_category || "",
        bucket.watch.last_notified_at || 0,
        seenJson,
      )
      .run();
  }

  async getGeoCache(query: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT payload FROM geo_cache WHERE query = ?")
      .bind(query)
      .first<{ payload: string }>();
    return row?.payload || null;
  }

  async setGeoCache(query: string, payload: string): Promise<void> {
    await this.db
      .prepare("INSERT OR REPLACE INTO geo_cache (query, payload) VALUES (?, ?)")
      .bind(query, payload)
      .run();
  }

  async claimDailyRun(bjDate: string): Promise<boolean> {
    const existing = await this.db
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .bind("last_daily_date")
      .first<{ value: string }>();
    if (existing?.value === bjDate) {
      return false;
    }
    await this.db
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)")
      .bind("last_daily_date", bjDate)
      .run();
    return true;
  }
}
