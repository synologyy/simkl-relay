// Server-only helper. Never import from client components.

import { Pool } from "pg";

// Trakt is a *source* here (public read-only endpoints), not the destination.
const TRAKT_CLIENT_ID = process.env.TRAKT_CLIENT_ID!;
// Simkl is the *destination* tracker we write to.
const SIMKL_BASE = process.env.SIMKL_API_URL ?? "https://api.simkl.com";
const SIMKL_CLIENT_ID = process.env.SIMKL_CLIENT_ID!;
const NUVIO_BASE = process.env.NUVIO_API_URL ?? "https://api.nuvio.tv";
const NUVIO_KEY =
  process.env.NUVIO_PUBLISHABLE_KEY ??
  "sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN";
const STREMIO_BASE = process.env.STREMIO_API_URL ?? "https://api.strem.io/api";
// A real-browser UA — Trakt/Nuvio/Stremio 403 the default Node/Python UA.
const UA = "SimklRelay/1.0 (+https://github.com/synologyy/simkl-relay)";

// Simkl requires these query params on every request (or it suspends the key).
const SIMKL_APP_NAME = process.env.SIMKL_APP_NAME ?? "simkl-relay";
const SIMKL_APP_VERSION = process.env.SIMKL_APP_VERSION ?? "1.0";
function simklQuery(extra: Record<string, string> = {}): string {
  return new URLSearchParams({
    client_id: SIMKL_CLIENT_ID,
    "app-name": SIMKL_APP_NAME,
    "app-version": SIMKL_APP_VERSION,
    ...extra,
  }).toString();
}

// ── Postgres ─────────────────────────────────────────────────────

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export type Source = "trakt" | "nuvio" | "stremio";

export async function insertPairing(p: {
  source: Source;
  trakt_username?: string | null;
  nuvio_refresh_token?: string | null;
  nuvio_profile_id?: number | null;
  stremio_auth_key?: string | null;
  live_enabled: boolean;
  device_code: string;
  expires_at: string;
}): Promise<{ id: string }> {
  const r = await pool.query(
    `insert into pairings
       (source, trakt_username, nuvio_refresh_token, nuvio_profile_id,
        stremio_auth_key, live_enabled, device_code, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     returning id`,
    [
      p.source,
      p.trakt_username ?? null,
      p.nuvio_refresh_token ?? null,
      p.nuvio_profile_id ?? null,
      p.stremio_auth_key ?? null,
      p.live_enabled,
      p.device_code,
      p.expires_at,
    ]
  );
  return r.rows[0];
}

export type Pairing = {
  id: string;
  source: Source;
  trakt_username: string | null;
  nuvio_refresh_token: string | null;
  nuvio_profile_id: number | null;
  stremio_auth_key: string | null;
  live_enabled: boolean;
  device_code: string;
  expires_at: string;
};

export async function getPairing(id: string): Promise<Pairing | null> {
  const r = await pool.query(
    `select id, source, trakt_username, nuvio_refresh_token, nuvio_profile_id,
            stremio_auth_key, live_enabled, device_code, expires_at
     from pairings where id = $1`,
    [id]
  );
  return r.rows[0] ?? null;
}

export async function deletePairing(id: string): Promise<void> {
  await pool.query(`delete from pairings where id = $1`, [id]);
}

export async function insertConnection(c: {
  source: Source;
  trakt_username?: string | null;
  nuvio_refresh_token?: string | null;
  nuvio_profile_id?: number | null;
  stremio_auth_key?: string | null;
  simkl_access_token: string;
  simkl_username: string | null;
  live_enabled: boolean;
}): Promise<{ manage_token: string }> {
  const r = await pool.query(
    `insert into connections
       (source, trakt_username, nuvio_refresh_token, nuvio_profile_id,
        stremio_auth_key, simkl_access_token, simkl_username, live_enabled)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     returning manage_token`,
    [
      c.source,
      c.trakt_username ?? null,
      c.nuvio_refresh_token ?? null,
      c.nuvio_profile_id ?? null,
      c.stremio_auth_key ?? null,
      c.simkl_access_token,
      c.simkl_username,
      c.live_enabled,
    ]
  );
  return r.rows[0];
}

export type ManageConn = {
  source: Source;
  trakt_username: string | null;
  nuvio_profile_id: number | null;
  simkl_username: string | null;
  live_enabled: boolean;
  last_watched_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
};

export async function getConnectionByManageToken(
  token: string
): Promise<ManageConn | null> {
  const r = await pool.query(
    `select source, trakt_username, nuvio_profile_id, simkl_username,
            live_enabled, last_watched_at, last_synced_at, last_error, created_at
     from connections where manage_token = $1`,
    [token]
  );
  return r.rows[0] ?? null;
}

export async function setConnectionLive(
  token: string,
  live: boolean
): Promise<void> {
  await pool.query(
    `update connections set live_enabled = $2 where manage_token = $1`,
    [token, live]
  );
}

export async function deleteConnection(token: string): Promise<void> {
  await pool.query(`delete from connections where manage_token = $1`, [token]);
}

// ── Trakt: check profile (public endpoints only) ─────────────────

export async function checkTraktProfile(
  username: string
): Promise<"ok" | "private" | "not_found"> {
  const r = await fetch(
    `https://api.trakt.tv/users/${encodeURIComponent(username)}/history?limit=1`,
    {
      headers: {
        "Content-Type": "application/json",
        "trakt-api-version": "2",
        "trakt-api-key": TRAKT_CLIENT_ID,
        "User-Agent": UA,
      },
      cache: "no-store",
    }
  );
  if (r.status === 404) return "not_found";
  if (r.status === 403) return "private";
  if (!r.ok) throw new Error(`trakt: ${r.status}`);
  return "ok";
}

// ── Nuvio: sign in + list profiles (public API, Supabase-backed) ──

export type NuvioProfile = {
  profile_index: number;
  name: string;
  avatar_color_hex: string | null;
};

function nuvioHeaders(accessToken?: string): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    apikey: NUVIO_KEY,
    "User-Agent": UA,
  };
  if (accessToken) h["Authorization"] = `Bearer ${accessToken}`;
  return h;
}

export async function nuvioSignIn(
  email: string,
  password: string
): Promise<{ access_token: string; refresh_token: string }> {
  const r = await fetch(`${NUVIO_BASE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: nuvioHeaders(),
    body: JSON.stringify({ email, password }),
    cache: "no-store",
  });
  if (!r.ok) throw new Error("nuvio_login");
  const d = await r.json();
  if (
    typeof d.access_token !== "string" ||
    typeof d.refresh_token !== "string"
  ) {
    throw new Error("nuvio_login");
  }
  return { access_token: d.access_token, refresh_token: d.refresh_token };
}

export async function nuvioListProfiles(
  accessToken: string
): Promise<NuvioProfile[]> {
  const r = await fetch(`${NUVIO_BASE}/rest/v1/rpc/sync_pull_profiles`, {
    method: "POST",
    headers: nuvioHeaders(accessToken),
    body: "{}",
    cache: "no-store",
  });
  if (!r.ok) throw new Error("nuvio_profiles");
  const rows = (await r.json()) as Array<Record<string, unknown>>;
  return rows
    .map((p) => ({
      profile_index: Number(p.profile_index),
      name: String(p.name ?? `Profile ${p.profile_index}`),
      avatar_color_hex:
        typeof p.avatar_color_hex === "string" ? p.avatar_color_hex : null,
    }))
    .filter((p) => Number.isInteger(p.profile_index))
    .sort((a, b) => a.profile_index - b.profile_index);
}

// ── Stremio: sign in (api.strem.io) ──────────────────────────────

export async function stremioSignIn(
  email: string,
  password: string
): Promise<{ auth_key: string }> {
  const r = await fetch(`${STREMIO_BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ email, password }),
    cache: "no-store",
  });
  const d = await r.json().catch(() => ({}));
  const authKey = d?.result?.authKey;
  if (typeof authKey !== "string" || !authKey) throw new Error("stremio_login");
  return { auth_key: authKey };
}

// ── Simkl: official PIN / device-code OAuth flow ──────────────────
// Docs: GET /oauth/pin  ->  { user_code, verification_url, expires_in, interval }
//       GET /oauth/pin/{user_code}  ->  { result: "OK", access_token } | { result: "KO" }
// The PIN flow needs only the client id (no secret) — same UX as before.

export type DeviceCode = {
  device_code: string; // Simkl polls by user_code; we store it here as the poll key
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
};

export async function simklPinCode(): Promise<DeviceCode> {
  const r = await fetch(`${SIMKL_BASE}/oauth/pin?${simklQuery()}`, {
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    cache: "no-store",
  });
  if (!r.ok) throw new Error(`simkl pin: ${r.status}`);
  const d = await r.json();
  const userCode: string = d.user_code;
  return {
    device_code: userCode, // poll key == user_code for Simkl
    user_code: userCode,
    verification_url: d.verification_url ?? "https://simkl.com/pin/",
    expires_in: Number(d.expires_in ?? 900),
    interval: Number(d.interval ?? 5),
  };
}

export async function simklPollToken(
  userCode: string
): Promise<
  | { status: "connected"; access_token: string; username?: string }
  | { status: "pending" }
  | { status: "expired" }
> {
  const r = await fetch(
    `${SIMKL_BASE}/oauth/pin/${encodeURIComponent(userCode)}?${simklQuery()}`,
    {
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      cache: "no-store",
    }
  );
  let data: Record<string, unknown> = {};
  try {
    data = await r.json();
  } catch {
    /* empty body */
  }
  if (data.result === "OK" && typeof data.access_token === "string") {
    const username = await simklUsername(data.access_token).catch(() => null);
    return {
      status: "connected",
      access_token: data.access_token,
      username: username ?? undefined,
    };
  }
  if (r.status === 404 || data.error === "expired") return { status: "expired" };
  return { status: "pending" };
}

// Fetch the display name for the freshly connected Simkl account (best effort).
async function simklUsername(accessToken: string): Promise<string | null> {
  const r = await fetch(`${SIMKL_BASE}/users/settings?${simklQuery()}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "simkl-api-key": SIMKL_CLIENT_ID,
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": UA,
    },
    cache: "no-store",
  });
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  const name = d?.user?.name;
  return typeof name === "string" && name ? name : null;
}
