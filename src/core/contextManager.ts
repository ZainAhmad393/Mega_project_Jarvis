import { logger } from "./logger.js";
import {
  formatUtcOffset,
  getTimeZoneAbbrev,
  getUtcOffsetMinutes,
  getZonedParts,
  isValidTimeZone,
  setActiveTimezoneProvider,
  toUtcIsoSeconds,
} from "./time.js";
import { memory } from "../memory.js";

export type LocationSource = "manual" | "gps" | "ip" | "memory" | "default" | "unknown";
export type GeoPermissionState = "unknown" | "granted" | "denied" | "prompt";

export interface GeoCoordinates {
  lat: number;
  lon: number;
  accuracy?: number | null;
}

export interface WeatherSnapshot {
  status: string;
  city: string;
  temperature_c?: number;
  feels_like_c?: number;
  humidity?: number;
  condition?: string;
  high_c?: number;
  low_c?: number;
  message: string;
  cached?: boolean;
  fetchedAt: number;
}

export interface ClientContextInput {
  timezone?: string | null;
  lat?: number | null;
  lon?: number | null;
  accuracy?: number | null;
  city?: string | null;
  country?: string | null;
  utcOffsetMinutes?: number | null;
  locale?: string | null;
  permissionDenied?: boolean;
  permissionState?: GeoPermissionState;
  geoError?: string | null;
  clientIp?: string | null;
}

export interface ResolvedLocationContext {
  city: string;
  country: string;
  lat: number | null;
  lon: number | null;
  timezone: string;
  tzAbbrev: string;
  utcOffsetMinutes: number;
  utcOffsetLabel: string;
  locale: string;
  source: LocationSource;
  manualCity: string | null;
  permissionDenied: boolean;
  permissionState: GeoPermissionState;
  lastError: string | null;
  weatherSummary: string | null;
  temperatureC: number | null;
  condition: string | null;
  updatedAt: string;
}

export interface TimeLocationDebugInfo {
  clientTimezone: string;
  clientUtcOffsetMinutes: number | null;
  activeTimezone: string;
  activeTzAbbrev: string;
  activeUtcOffsetLabel: string;
  serverTime: string;
  utcTime: string;
  resolvedCity: string;
  resolvedCountry: string;
  lat: number | null;
  lon: number | null;
  source: LocationSource;
  manualCity: string | null;
  permissionState: GeoPermissionState;
  lastError: string | null;
  locale: string;
}

const WMO_WEATHER: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "foggy",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "freezing drizzle",
  57: "heavy freezing drizzle",
  61: "light rain",
  63: "moderate rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "heavy freezing rain",
  71: "light snow",
  73: "moderate snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light rain showers",
  81: "rain showers",
  82: "violent rain showers",
  85: "snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with hail",
  99: "severe thunderstorm with hail",
};

interface CachedGeoPlace {
  city: string;
  country: string;
  lat: number;
  lon: number;
  timezone?: string | null;
  cachedAt: number;
}

const GEO_CACHE_TTL_MS = 45 * 60_000;
const WEATHER_CACHE_TTL_MS = 10 * 60_000;

function parseFiniteCoordValue(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "string" && !val.trim()) return null;
  if (typeof val !== "number" && typeof val !== "string") return null;
  const num = typeof val === "number" ? val : Number(val.trim());
  return Number.isFinite(num) ? num : null;
}

export function parseValidCoords(lat: unknown, lon: unknown): { lat: number; lon: number } | null {
  const latNum = parseFiniteCoordValue(lat);
  const lonNum = parseFiniteCoordValue(lon);
  if (latNum === null || lonNum === null) return null;
  if (Math.abs(latNum) > 90 || Math.abs(lonNum) > 180) return null;
  // Reject Null Island (0, 0) / default zeroed coordinates
  if (Math.abs(latNum) < 0.0001 && Math.abs(lonNum) < 0.0001) return null;
  return { lat: latNum, lon: lonNum };
}

export function isValidCoordinates(lat: unknown, lon: unknown): boolean {
  return parseValidCoords(lat, lon) !== null;
}

export function isKnownLocationCity(city?: string | null): boolean {
  const clean = String(city || "").trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (
    lower === "unknown" ||
    lower === "location unavailable" ||
    lower === "unavailable" ||
    lower === "n/a" ||
    lower === "null" ||
    lower === "undefined"
  ) {
    return false;
  }
  // Reject bare coordinate placeholders such as "0.00, 0.00"
  if (/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(clean)) return false;
  return true;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isPrivateOrLocalIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "").trim().toLowerCase();
  if (!clean || clean === "127.0.0.1" || clean === "::1" || clean === "localhost") return true;
  if (clean.startsWith("10.") || clean.startsWith("192.168.") || clean.startsWith("fc") || clean.startsWith("fd")) {
    return true;
  }
  const m = clean.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

class ContextManager {
  private clientTimezone: string | null = null;
  private clientUtcOffsetMinutes: number | null = null;
  private clientLocale = "en-US";
  private permissionDenied = false;
  private permissionState: GeoPermissionState = "unknown";
  private lastLocationError: string | null = null;

  private gpsLocation: (GeoCoordinates & { city: string; country: string; updatedAt: number }) | null = null;
  private ipLocation: (CachedGeoPlace & { ipKey: string }) | null = null;
  private manualLocation: { city: string; country: string; lat: number | null; lon: number | null; timezone: string | null; updatedAt: number } | null = null;
  private memoryLocation: { city: string; country: string; lat: number | null; lon: number | null; timezone: string | null } | null = null;

  private reverseGeoCache = new Map<string, CachedGeoPlace>();
  private forwardGeoCache = new Map<string, CachedGeoPlace>();
  private ipGeoCache = new Map<string, CachedGeoPlace>();
  private weatherCache = new Map<string, WeatherSnapshot>();
  private lastIpLookupAt = 0;

  private listeners = new Set<(loc: ResolvedLocationContext, debug: TimeLocationDebugInfo) => void>();

  constructor() {
    setActiveTimezoneProvider(() => this.getActiveTimezone());
  }

  hydrateFromMemory(): void {
    try {
      const manualFact = memory.recall("manual_location");
      if (manualFact && !Array.isArray(manualFact) && manualFact.value) {
        const parsed = JSON.parse(manualFact.value);
        const coords = parseValidCoords(parsed?.lat, parsed?.lon);
        if (isKnownLocationCity(parsed?.city)) {
          this.manualLocation = {
            city: String(parsed.city).trim(),
            country: String(parsed.country || ""),
            lat: coords?.lat ?? null,
            lon: coords?.lon ?? null,
            timezone: isValidTimeZone(parsed.timezone) ? String(parsed.timezone) : null,
            updatedAt: Number(parsed.updatedAt || Date.now()),
          };
        } else {
          memory.forgetMemory("manual_location");
        }
      }
      const lastFact = memory.recall("last_known_location");
      if (lastFact && !Array.isArray(lastFact) && lastFact.value) {
        const parsed = JSON.parse(lastFact.value);
        const coords = parseValidCoords(parsed?.lat, parsed?.lon);
        if (isKnownLocationCity(parsed?.city)) {
          this.memoryLocation = {
            city: String(parsed.city).trim(),
            country: String(parsed.country || ""),
            lat: coords?.lat ?? null,
            lon: coords?.lon ?? null,
            timezone: isValidTimeZone(parsed.timezone) ? String(parsed.timezone) : null,
          };
        } else {
          // Purge poisoned (0,0) / "0.00, 0.00" entries from older runs
          memory.forgetMemory("last_known_location");
        }
      }
      const tzFact = memory.recall("client_timezone");
      if (tzFact && !Array.isArray(tzFact) && tzFact.value && isValidTimeZone(tzFact.value)) {
        this.clientTimezone = tzFact.value;
      }
    } catch {
      // ignore hydration errors cleanly
    }
  }

  onChange(fn: (loc: ResolvedLocationContext, debug: TimeLocationDebugInfo) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emitChange(): void {
    memory.invalidatePromptCache();
    const loc = this.getResolvedLocation();
    const dbg = this.getDebugInfo();
    for (const fn of this.listeners) {
      try {
        fn(loc, dbg);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  getActiveTimezone(): string {
    if (this.manualLocation?.timezone && isValidTimeZone(this.manualLocation.timezone)) {
      return this.manualLocation.timezone;
    }
    if (this.clientTimezone && isValidTimeZone(this.clientTimezone)) {
      return this.clientTimezone;
    }
    if (this.ipLocation?.timezone && isValidTimeZone(this.ipLocation.timezone)) {
      return this.ipLocation.timezone;
    }
    if (this.memoryLocation?.timezone && isValidTimeZone(this.memoryLocation.timezone)) {
      return this.memoryLocation.timezone;
    }
    const envTz = (process.env.APP_TIMEZONE || "").trim();
    if (isValidTimeZone(envTz)) return envTz;
    return "UTC";
  }

  private persistLastKnownLocation(place: {
    city: string;
    country: string;
    lat: number | null;
    lon: number | null;
    timezone?: string | null;
  }): void {
    if (!isKnownLocationCity(place.city)) return;
    const coords = parseValidCoords(place.lat, place.lon);
    this.memoryLocation = {
      city: place.city.trim(),
      country: place.country || "",
      lat: coords?.lat ?? null,
      lon: coords?.lon ?? null,
      timezone: isValidTimeZone(place.timezone) ? String(place.timezone) : this.getActiveTimezone(),
    };
    try {
      memory.remember("last_known_location", JSON.stringify(this.memoryLocation), "location");
    } catch {
      // non-fatal
    }
  }

  async reverseGeocode(lat: number, lon: number): Promise<CachedGeoPlace | null> {
    const valid = parseValidCoords(lat, lon);
    if (!valid) return null;
    const key = `${valid.lat.toFixed(2)},${valid.lon.toFixed(2)}`;
    const cached = this.reverseGeoCache.get(key);
    if (cached && Date.now() - cached.cachedAt < GEO_CACHE_TTL_MS) {
      return cached;
    }

    const cleanCityLabel = (rawCity: string, rawCounty = ""): string => {
      let c = rawCity.trim();
      const countyBase = rawCounty.replace(/\s+(District|County|Division|Emirate)$/i, "").trim();
      if (c && countyBase && c.toLowerCase().startsWith(`${countyBase.toLowerCase()} cant`)) {
        c = countyBase;
      }
      return c;
    };

    // 1. Free no-key reverse geocoder: Komoot Photon (returns clean English city names)
    try {
      const photonUrl = `https://photon.komoot.io/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lon))}&lang=en`;
      const res = await fetch(photonUrl, {
        headers: { "User-Agent": "JarvisPersonalAssistant/1.0" },
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const props = data?.features?.[0]?.properties || {};
        const rawCity = String(props.city || props.town || props.county || props.state || "").trim();
        const city = cleanCityLabel(rawCity, String(props.county || ""));
        const country = String(props.country || "").trim();
        if (city) {
          const item: CachedGeoPlace = { city, country, lat, lon, cachedAt: Date.now() };
          this.reverseGeoCache.set(key, item);
          return item;
        }
      }
    } catch {
      // try fallback
    }

    // 2. Free no-key reverse geocoder: BigDataCloud
    try {
      const bdcUrl =
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(String(lat))}` +
        `&longitude=${encodeURIComponent(String(lon))}&localityLanguage=en`;
      const res = await fetch(bdcUrl, { signal: AbortSignal.timeout(4500) });
      if (res.ok) {
        const data = (await res.json()) as any;
        const city = String(
          data.city ||
            data.locality ||
            data.principalSubdivision ||
            ""
        ).trim();
        const country = String(data.countryName || "").trim();
        if (city) {
          const item: CachedGeoPlace = { city, country, lat, lon, cachedAt: Date.now() };
          this.reverseGeoCache.set(key, item);
          return item;
        }
      }
    } catch {
      // try fallback
    }

    // 3. Free no-key reverse geocoder: OpenStreetMap Nominatim (forced English)
    try {
      const nomUrl =
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(String(lat))}` +
        `&lon=${encodeURIComponent(String(lon))}&zoom=10&addressdetails=1&accept-language=en`;
      const res = await fetch(nomUrl, {
        headers: { "User-Agent": "JarvisPersonalAssistant/1.0" },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const addr = data.address || {};
        const countyClean = String(addr.county || "").replace(/\s+(District|County|Division|Emirate)$/i, "").trim();
        const rawCity = String(
          addr.city || addr.town || countyClean || addr.municipality || addr.village || addr.state_district || addr.state || ""
        ).trim();
        const city = cleanCityLabel(rawCity, String(addr.county || ""));
        const country = String(addr.country || "").trim();
        if (city) {
          const item: CachedGeoPlace = { city, country, lat, lon, cachedAt: Date.now() };
          this.reverseGeoCache.set(key, item);
          return item;
        }
      }
    } catch {
      // ignore
    }
    this.lastLocationError = "Reverse geocoding failed for coordinates";
    return null;
  }

  async forwardGeocodeCity(cityQuery: string): Promise<CachedGeoPlace | null> {
    const clean = cityQuery.trim();
    if (!isKnownLocationCity(clean)) return null;
    const key = clean.toLowerCase();
    const cached = this.forwardGeoCache.get(key);
    if (cached && Date.now() - cached.cachedAt < GEO_CACHE_TTL_MS) {
      return cached;
    }

    try {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clean)}&count=1&language=en`;
      const res = await fetch(geoUrl, { signal: AbortSignal.timeout(4500) });
      if (res.ok) {
        const geo = (await res.json()) as any;
        const first = geo?.results?.[0];
        const coords = parseValidCoords(first?.latitude, first?.longitude);
        if (first && coords && isKnownLocationCity(first.name || clean)) {
          const item: CachedGeoPlace = {
            city: String(first.name || clean),
            country: String(first.country || ""),
            lat: coords.lat,
            lon: coords.lon,
            timezone: isValidTimeZone(first.timezone) ? String(first.timezone) : null,
            cachedAt: Date.now(),
          };
          this.forwardGeoCache.set(key, item);
          return item;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  async resolveIpLocation(clientIp?: string | null): Promise<CachedGeoPlace | null> {
    const rawIp = String(clientIp || "").split(",")[0].trim();
    const isLocal = isPrivateOrLocalIp(rawIp);
    const cacheKey = isLocal ? "auto-egress" : rawIp;

    const cached = this.ipGeoCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < GEO_CACHE_TTL_MS) {
      this.ipLocation = { ...cached, ipKey: cacheKey };
      return cached;
    }
    if (Date.now() - this.lastIpLookupAt < 15_000) {
      return this.ipLocation;
    }
    this.lastIpLookupAt = Date.now();

    const ipPath = isLocal ? "" : encodeURIComponent(rawIp);

    // Primary free no-key IP geo service: ipwho.is
    try {
      const url = `https://ipwho.is/${ipPath}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
      if (res.ok) {
        const data = (await res.json()) as any;
        const coords = parseValidCoords(data?.latitude, data?.longitude);
        if (data?.success !== false && isKnownLocationCity(data?.city) && coords) {
          const place: CachedGeoPlace = {
            city: String(data.city).trim(),
            country: String(data.country || ""),
            lat: coords.lat,
            lon: coords.lon,
            timezone: isValidTimeZone(data.timezone?.id) ? String(data.timezone.id) : null,
            cachedAt: Date.now(),
          };
          this.ipGeoCache.set(cacheKey, place);
          this.ipLocation = { ...place, ipKey: cacheKey };
          this.persistLastKnownLocation(place);
          return place;
        }
      }
    } catch {
      // fallback
    }

    // Secondary free no-key IP geo service: ipapi.co
    try {
      const url = isLocal ? "https://ipapi.co/json/" : `https://ipapi.co/${encodeURIComponent(rawIp)}/json/`;
      const res = await fetch(url, {
        headers: { "User-Agent": "JarvisPersonalAssistant/1.0" },
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const coords = parseValidCoords(data?.latitude, data?.longitude);
        if (!data?.error && isKnownLocationCity(data?.city) && coords) {
          const place: CachedGeoPlace = {
            city: String(data.city).trim(),
            country: String(data.country_name || ""),
            lat: coords.lat,
            lon: coords.lon,
            timezone: isValidTimeZone(data.timezone) ? String(data.timezone) : null,
            cachedAt: Date.now(),
          };
          this.ipGeoCache.set(cacheKey, place);
          this.ipLocation = { ...place, ipKey: cacheKey };
          this.persistLastKnownLocation(place);
          return place;
        }
      }
    } catch {
      // ignore
    }

    if (!this.lastLocationError) {
      this.lastLocationError = "IP geolocation lookup unavailable";
    }
    return null;
  }

  async updateClientContext(input: ClientContextInput): Promise<ResolvedLocationContext> {
    let changed = false;

    if (input.timezone && isValidTimeZone(input.timezone) && input.timezone !== this.clientTimezone) {
      this.clientTimezone = input.timezone;
      changed = true;
      try {
        memory.remember("client_timezone", input.timezone, "location");
      } catch {
        // non-fatal
      }
    }

    if (typeof input.utcOffsetMinutes === "number" && Number.isFinite(input.utcOffsetMinutes)) {
      this.clientUtcOffsetMinutes = Math.round(input.utcOffsetMinutes);
    }

    if (typeof input.locale === "string" && input.locale.trim()) {
      this.clientLocale = input.locale.trim();
    }

    if (typeof input.permissionDenied === "boolean") {
      if (this.permissionDenied !== input.permissionDenied) changed = true;
      this.permissionDenied = input.permissionDenied;
      if (input.permissionDenied) {
        this.permissionState = "denied";
        this.gpsLocation = null;
      }
    }
    if (input.permissionState && input.permissionState !== this.permissionState) {
      this.permissionState = input.permissionState;
      this.permissionDenied = input.permissionState === "denied";
      if (this.permissionDenied) {
        this.gpsLocation = null;
      }
      changed = true;
    }
    if (typeof input.geoError === "string" && input.geoError.trim()) {
      const nextErr = input.geoError.trim();
      if (this.lastLocationError !== nextErr) {
        this.lastLocationError = nextErr;
        changed = true;
      }
    }

    const validCoords = parseValidCoords(input.lat, input.lon);
    if (validCoords) {
      const { lat: latNum, lon: lonNum } = validCoords;
      const prev = this.gpsLocation;
      const movedKm = prev ? haversineKm(prev.lat, prev.lon, latNum, lonNum) : 999;
      if (!prev || movedKm >= 1.5 || !isKnownLocationCity(prev.city) || Date.now() - prev.updatedAt > 15 * 60_000) {
        let city = isKnownLocationCity(input.city) ? String(input.city).trim() : "";
        let country = typeof input.country === "string" ? input.country.trim() : "";
        if (!city || movedKm >= 1.5) {
          const rev = await this.reverseGeocode(latNum, lonNum);
          if (rev && isKnownLocationCity(rev.city)) {
            city = rev.city;
            country = rev.country || country;
          }
        }
        const safePrevCity = isKnownLocationCity(prev?.city) ? prev!.city : "";
        this.gpsLocation = {
          lat: latNum,
          lon: lonNum,
          accuracy: typeof input.accuracy === "number" && Number.isFinite(input.accuracy) ? input.accuracy : null,
          city: city || safePrevCity,
          country: country || prev?.country || "",
          updatedAt: Date.now(),
        };
        this.permissionDenied = false;
        this.permissionState = "granted";
        if (this.gpsLocation.city) {
          this.lastLocationError = null;
          this.persistLastKnownLocation({
            city: this.gpsLocation.city,
            country: this.gpsLocation.country,
            lat: this.gpsLocation.lat,
            lon: this.gpsLocation.lon,
            timezone: this.clientTimezone,
          });
        }
        changed = true;
      }
    } else if (!this.gpsLocation) {
      const ipPlace = await this.resolveIpLocation(input.clientIp);
      if (ipPlace) changed = true;
    }

    if (changed) {
      this.emitChange();
    }
    return this.getResolvedLocation();
  }

  async setManualLocation(cityName: string): Promise<ResolvedLocationContext> {
    const clean = cityName.trim();
    if (!clean) {
      throw new Error("City name is required.");
    }
    const geo = await this.forwardGeocodeCity(clean);
    this.manualLocation = {
      city: geo?.city || clean,
      country: geo?.country || "",
      lat: geo?.lat ?? null,
      lon: geo?.lon ?? null,
      timezone: geo?.timezone || null,
      updatedAt: Date.now(),
    };
    try {
      memory.remember("manual_location", JSON.stringify(this.manualLocation), "location");
    } catch {
      // non-fatal
    }
    this.persistLastKnownLocation({
      city: this.manualLocation.city,
      country: this.manualLocation.country,
      lat: this.manualLocation.lat,
      lon: this.manualLocation.lon,
      timezone: this.manualLocation.timezone,
    });
    logger.info("context", "Manual location override set", {
      city: this.manualLocation.city,
      timezone: this.manualLocation.timezone,
    });
    this.emitChange();
    return this.getResolvedLocation();
  }

  clearManualLocation(): ResolvedLocationContext {
    this.manualLocation = null;
    try {
      memory.forgetMemory("manual_location");
    } catch {
      // non-fatal
    }
    logger.info("context", "Manual location override cleared; returned to auto");
    this.emitChange();
    return this.getResolvedLocation();
  }

  getResolvedLocation(): ResolvedLocationContext {
    const activeTz = this.getActiveTimezone();
    const now = new Date();
    const tzAbbrev = getTimeZoneAbbrev(activeTz, now);
    const utcOffsetMinutes = getUtcOffsetMinutes(activeTz, now);
    const utcOffsetLabel = formatUtcOffset(utcOffsetMinutes);

    let city = "Location unavailable";
    let country = "";
    let lat: number | null = null;
    let lon: number | null = null;
    let source: LocationSource = "unknown";

    const gpsValid = this.gpsLocation ? parseValidCoords(this.gpsLocation.lat, this.gpsLocation.lon) : null;
    const ipCoords = this.ipLocation ? parseValidCoords(this.ipLocation.lat, this.ipLocation.lon) : null;
    const memCoords = this.memoryLocation ? parseValidCoords(this.memoryLocation.lat, this.memoryLocation.lon) : null;
    const manualCoords = this.manualLocation ? parseValidCoords(this.manualLocation.lat, this.manualLocation.lon) : null;

    if (this.manualLocation && isKnownLocationCity(this.manualLocation.city)) {
      city = this.manualLocation.city;
      country = this.manualLocation.country;
      lat = manualCoords?.lat ?? null;
      lon = manualCoords?.lon ?? null;
      source = "manual";
    } else if (this.gpsLocation && gpsValid && (isKnownLocationCity(this.gpsLocation.city) || gpsValid)) {
      city = isKnownLocationCity(this.gpsLocation.city)
        ? this.gpsLocation.city
        : `${gpsValid.lat.toFixed(2)}, ${gpsValid.lon.toFixed(2)}`;
      country = this.gpsLocation.country;
      lat = gpsValid.lat;
      lon = gpsValid.lon;
      source = "gps";
    } else if (this.ipLocation && isKnownLocationCity(this.ipLocation.city) && ipCoords) {
      city = this.ipLocation.city;
      country = this.ipLocation.country;
      lat = ipCoords.lat;
      lon = ipCoords.lon;
      source = "ip";
    } else if (this.memoryLocation && isKnownLocationCity(this.memoryLocation.city)) {
      city = this.memoryLocation.city;
      country = this.memoryLocation.country;
      lat = memCoords?.lat ?? null;
      lon = memCoords?.lon ?? null;
      source = "memory";
    } else {
      const envDefaultCity = (process.env.DEFAULT_CITY || "").trim();
      if (isKnownLocationCity(envDefaultCity)) {
        city = envDefaultCity;
        source = "default";
      }
    }

    const wxKey = this.weatherCacheKey(city, lat, lon);
    const cachedWx = wxKey ? this.weatherCache.get(wxKey) : undefined;
    const validWx = cachedWx && Date.now() - cachedWx.fetchedAt < WEATHER_CACHE_TTL_MS ? cachedWx : undefined;

    return {
      city,
      country,
      lat,
      lon,
      timezone: activeTz,
      tzAbbrev,
      utcOffsetMinutes,
      utcOffsetLabel,
      locale: this.clientLocale,
      source,
      manualCity: this.manualLocation?.city || null,
      permissionDenied: this.permissionDenied,
      permissionState: this.permissionState,
      lastError: this.lastLocationError,
      weatherSummary: validWx ? validWx.message : null,
      temperatureC: validWx?.temperature_c ?? null,
      condition: validWx?.condition ?? null,
      updatedAt: toUtcIsoSeconds(now),
    };
  }

  private weatherCacheKey(city: string, lat: number | null, lon: number | null): string | null {
    const validCoords = parseValidCoords(lat, lon);
    if (validCoords) {
      return `coords:${validCoords.lat.toFixed(2)},${validCoords.lon.toFixed(2)}`;
    }
    if (!isKnownLocationCity(city)) return null;
    return `city:${city.trim().toLowerCase()}`;
  }

  async getWeatherForLocation(explicitCity?: string): Promise<WeatherSnapshot> {
    const cleanExplicit = (explicitCity || "").trim();
    let targetCity = cleanExplicit;
    let lat: number | null = null;
    let lon: number | null = null;

    if (cleanExplicit) {
      if (!isKnownLocationCity(cleanExplicit)) {
        return {
          status: "unknown_location",
          city: "Location unavailable",
          message: "Location is unavailable, Sir. Enable location access or tell me your city.",
          fetchedAt: Date.now(),
        };
      }
      const geo = await this.forwardGeocodeCity(cleanExplicit);
      if (!geo) {
        return {
          status: "not_found",
          city: cleanExplicit,
          message: `I could not find weather data for ${cleanExplicit}, Sir.`,
          fetchedAt: Date.now(),
        };
      }
      targetCity = geo.city;
      lat = geo.lat;
      lon = geo.lon;
    } else {
      const loc = this.getResolvedLocation();
      targetCity = loc.city;
      const validLocCoords = parseValidCoords(loc.lat, loc.lon);
      lat = validLocCoords?.lat ?? null;
      lon = validLocCoords?.lon ?? null;

      if ((lat === null || lon === null) && isKnownLocationCity(targetCity)) {
        const geo = await this.forwardGeocodeCity(targetCity);
        if (geo) {
          targetCity = geo.city;
          lat = geo.lat;
          lon = geo.lon;
        }
      }
    }

    const finalCoords = parseValidCoords(lat, lon);
    if (!finalCoords) {
      return {
        status: "unknown_location",
        city: isKnownLocationCity(targetCity) ? targetCity : "Location unavailable",
        message: "Location is currently unavailable, Sir. Enable location access or tell me your city.",
        fetchedAt: Date.now(),
      };
    }

    const key = this.weatherCacheKey(targetCity, finalCoords.lat, finalCoords.lon);
    const cached = key ? this.weatherCache.get(key) : undefined;
    if (cached && Date.now() - cached.fetchedAt < WEATHER_CACHE_TTL_MS) {
      return { ...cached, cached: true };
    }

    try {
      const wxUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(finalCoords.lat))}&longitude=${encodeURIComponent(String(finalCoords.lon))}` +
        `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code` +
        `&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`;
      const wxRes = await fetch(wxUrl, { signal: AbortSignal.timeout(4500) });
      const wx = (await wxRes.json()) as any;
      const cur = wx?.current || {};
      const daily = wx?.daily || {};
      const temp = cur.temperature_2m;
      const feels = cur.apparent_temperature;
      const humidity = cur.relative_humidity_2m;
      const cond = WMO_WEATHER[cur.weather_code ?? 0] || "clear";
      const tMax = daily.temperature_2m_max?.[0];
      const tMin = daily.temperature_2m_min?.[0];

      const cityLabel = isKnownLocationCity(targetCity)
        ? targetCity
        : `${finalCoords.lat.toFixed(2)}, ${finalCoords.lon.toFixed(2)}`;
      let msg = `In ${cityLabel}, it is currently ${temp} degrees Celsius with ${cond}, feels like ${feels} degrees, humidity ${humidity} percent.`;
      if (tMax !== undefined && tMin !== undefined) {
        msg += ` Today's high is ${tMax} and low is ${tMin} degrees.`;
      }

      const snap: WeatherSnapshot = {
        status: "success",
        city: cityLabel,
        temperature_c: typeof temp === "number" ? temp : undefined,
        feels_like_c: typeof feels === "number" ? feels : undefined,
        humidity: typeof humidity === "number" ? humidity : undefined,
        condition: cond,
        high_c: typeof tMax === "number" ? tMax : undefined,
        low_c: typeof tMin === "number" ? tMin : undefined,
        message: msg,
        cached: false,
        fetchedAt: Date.now(),
      };
      if (key) this.weatherCache.set(key, snap);
      return snap;
    } catch (err) {
      memory.logIssue("tool_error", "weather", `Open-Meteo failed: ${String(err)}`);
      return {
        status: "error",
        city: isKnownLocationCity(targetCity) ? targetCity : "Location unavailable",
        message: "Weather service is temporarily unavailable, Sir.",
        fetchedAt: Date.now(),
      };
    }
  }

  async getPromptContextSummary(): Promise<{
    localTimeLine: string;
    cityLabel: string;
    weatherLine: string;
    location: ResolvedLocationContext;
  }> {
    const loc = this.getResolvedLocation();
    const z = getZonedParts(loc.timezone);
    const knownCity = isKnownLocationCity(loc.city);
    const hasCoords = isValidCoordinates(loc.lat, loc.lon);
    const cityLabel = loc.country && knownCity ? `${loc.city}, ${loc.country}` : loc.city;
    let weatherLine = loc.weatherSummary || "";
    if (!weatherLine && (knownCity || hasCoords)) {
      // Never block chat turn TTFT waiting on Open-Meteo; warm cache asynchronously if stale.
      weatherLine = "syncing in background";
      void this.getWeatherForLocation().catch(() => {});
    } else if (!weatherLine) {
      weatherLine = "unavailable (location unavailable)";
    }

    return {
      localTimeLine: `${z.weekday}, ${z.shortDate} ${z.localTime} (${z.tzAbbrev}, ${z.utcOffsetLabel}, IANA: ${loc.timezone})`,
      cityLabel: `${cityLabel} [source: ${loc.source}${loc.manualCity ? ", manual override" : ""}]`,
      weatherLine,
      location: loc,
    };
  }

  getDebugInfo(): TimeLocationDebugInfo {
    const loc = this.getResolvedLocation();
    const now = new Date();
    const activeZ = getZonedParts(loc.timezone, now);
    return {
      clientTimezone: this.clientTimezone || "not reported yet",
      clientUtcOffsetMinutes: this.clientUtcOffsetMinutes,
      activeTimezone: loc.timezone,
      activeTzAbbrev: activeZ.tzAbbrev,
      activeUtcOffsetLabel: activeZ.utcOffsetLabel,
      serverTime: `${activeZ.shortDate} ${activeZ.localTime} (${activeZ.tzAbbrev})`,
      utcTime: toUtcIsoSeconds(now),
      resolvedCity: loc.city,
      resolvedCountry: loc.country,
      lat: loc.lat,
      lon: loc.lon,
      source: loc.source,
      manualCity: loc.manualCity,
      permissionState: loc.permissionState,
      lastError: this.lastLocationError,
      locale: this.clientLocale,
    };
  }
}

export const contextManager = new ContextManager();
