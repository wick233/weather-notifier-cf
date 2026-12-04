import type { LocationInfo } from "./types.ts";

const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

export class QWeatherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QWeatherError";
  }
}

export function normalizeHost(rawHost: string): string {
  return rawHost
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

export function formatDisplayName(
  name: string,
  adm2: string,
  adm1: string,
  lon: string,
  lat: string,
): string {
  if (adm2 && adm2 !== name) return `${adm2} · ${name}`;
  if (adm1 && adm1 !== name) return `${adm1} · ${name}`;
  return name || `${lon},${lat}`;
}

export function locationQueryId(loc: LocationInfo): string {
  return loc.location_id || `${loc.lon},${loc.lat}`;
}

export class QWeatherClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(apiHost: string, apiKey: string) {
    const host = normalizeHost(apiHost);
    if (!host || !apiKey.trim()) {
      throw new QWeatherError("服务端未配置 QWEATHER_API_HOST 或 QWEATHER_API_KEY");
    }
    this.baseUrl = `https://${host}`;
    this.headers = {
      Accept: "application/json",
      "X-QW-Api-Key": apiKey.trim(),
    };
  }

  private async getJson<T = Record<string, unknown>>(
    path: string,
    params?: Record<string, string | number>,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, String(v));
      }
    }
    const resp = await fetch(url.toString(), { headers: this.headers });
    const text = await resp.text();
    if (!resp.ok) {
      throw new QWeatherError(`HTTP ${resp.status} from ${path}: ${text.slice(0, 240)}`);
    }
    try {
      return (text.trim() ? JSON.parse(text) : {}) as T;
    } catch {
      throw new QWeatherError(`Invalid JSON from ${path}`);
    }
  }

  private async getV7<T extends { code?: string }>(
    path: string,
    params?: Record<string, string | number>,
  ): Promise<T> {
    const data = await this.getJson<T>(path, params);
    if (String(data.code || "") !== "200") {
      throw new QWeatherError(`QWeather ${path} failed with code=${String(data.code)}`);
    }
    return data;
  }

  async searchCities(locationQuery: string, limit = 5): Promise<LocationInfo[]> {
    const params: Record<string, string | number> = {
      location: locationQuery,
      number: Math.max(1, Math.min(limit, 20)),
    };
    if (!COORD_RE.test(locationQuery)) {
      const parts = locationQuery
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        params.location = parts[0];
        params.adm = parts[1];
      }
    }

    const data = await this.getV7<{ code?: string; location?: Array<Record<string, unknown>> }>(
      "/geo/v2/city/lookup",
      params,
    );
    const locations = data.location || [];
    if (!locations.length) {
      throw new QWeatherError(`未找到匹配城市: ${locationQuery}`);
    }
    return locations.map((item) => {
      const name = String(item.name || locationQuery);
      const adm2 = String(item.adm2 || "");
      const adm1 = String(item.adm1 || "");
      const lat = String(item.lat || "");
      const lon = String(item.lon || "");
      return {
        name,
        adm2,
        adm1,
        location_id: String(item.id || ""),
        lat,
        lon,
        display_name: formatDisplayName(name, adm2, adm1, lon, lat),
      };
    });
  }

  async lookupCity(locationQuery: string): Promise<LocationInfo> {
    const matches = await this.searchCities(locationQuery, 1);
    return matches[0];
  }

  async getDaily3d(loc: LocationInfo): Promise<Array<Record<string, unknown>>> {
    const data = await this.getV7<{ code?: string; daily?: Array<Record<string, unknown>> }>(
      "/v7/weather/3d",
      { location: locationQueryId(loc) },
    );
    return data.daily || [];
  }

  async getHourly24h(loc: LocationInfo): Promise<Array<Record<string, unknown>>> {
    const data = await this.getV7<{ code?: string; hourly?: Array<Record<string, unknown>> }>(
      "/v7/weather/24h",
      { location: locationQueryId(loc) },
    );
    return data.hourly || [];
  }

  async getMinutely5m(loc: LocationInfo): Promise<Record<string, unknown>> {
    return this.getV7("/v7/minutely/5m", { location: `${loc.lon},${loc.lat}` });
  }

  async getAlerts(loc: LocationInfo): Promise<Array<Record<string, unknown>>> {
    const data = await this.getJson<{ alerts?: Array<Record<string, unknown>> }>(
      `/weatheralert/v1/current/${loc.lat}/${loc.lon}`,
    );
    return data.alerts || [];
  }
}
