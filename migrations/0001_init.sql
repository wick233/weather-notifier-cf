-- D1 schema for weather-notifier-cf

CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_lower TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    api_token TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL,
    bark_url TEXT NOT NULL,
    location_id TEXT NOT NULL,
    location_name TEXT NOT NULL,
    lat TEXT NOT NULL,
    lon TEXT NOT NULL,
    enable_daily INTEGER NOT NULL DEFAULT 1,
    enable_watch INTEGER NOT NULL DEFAULT 1,
    watch_interval_minutes INTEGER NOT NULL DEFAULT 5,
    quiet_hours TEXT NOT NULL DEFAULT '23:30-05:50',
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_bark_url ON subscriptions(bark_url);

CREATE TABLE IF NOT EXISTS watch_state (
    sub_id TEXT PRIMARY KEY,
    last_checked_at REAL NOT NULL DEFAULT 0,
    active_level INTEGER NOT NULL DEFAULT 0,
    active_category TEXT NOT NULL DEFAULT '',
    last_notified_at REAL NOT NULL DEFAULT 0,
    seen_alert_ids TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS geo_cache (
    query TEXT PRIMARY KEY,
    payload TEXT NOT NULL
);
