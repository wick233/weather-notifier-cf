export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;

  QWEATHER_API_HOST: string;
  QWEATHER_API_KEY: string;
  WEB_ACCESS_CODE?: string;
  CRON_SECRET?: string;
  WEATHER_LOCATION?: string;

  WATCH_LOOKAHEAD_HOURS?: string;
  ALERT_COOLDOWN_MINUTES?: string;
  QUIET_HOURS?: string;
  ENABLE_MINUTELY?: string;

  BARK_URL?: string;
  WECOM_WEBHOOK?: string;
  FEISHU_WEBHOOK?: string;
  FEISHU_SECRET?: string;
  DINGTALK_WEBHOOK?: string;
  DINGTALK_SECRET?: string;
  SERVERCHAN_KEY?: string;
  PUSHPLUS_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export interface User {
  id: string;
  username: string;
  api_token: string;
  created_at: string;
}

export interface Subscriber {
  id: string;
  user_id: string;
  label: string;
  bark_url: string;
  location_id: string;
  location_name: string;
  lat: string;
  lon: string;
  enable_daily: boolean;
  enable_watch: boolean;
  watch_interval_minutes: number;
  quiet_hours: string;
  updated_at: string;
}

export interface LocationInfo {
  name: string;
  adm2: string;
  adm1: string;
  location_id: string;
  lat: string;
  lon: string;
  display_name: string;
}

export interface WatchBucket {
  seen_alert_ids: string[];
  watch: {
    last_checked_at: number;
    active_level: number;
    active_category: string;
    last_notified_at: number;
  };
}

export interface DeliveryResult {
  channel: string;
  ok: boolean;
  detail?: string;
}
