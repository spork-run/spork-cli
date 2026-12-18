import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_API_BASE_URL = "https://api.spork.run";
export const DEFAULT_AUTH_ORIGIN = "https://mcp.spork.run";
export const CLI_CLIENT_ID = "spork_cli";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const REFRESH_BUFFER_MS = 60_000;

export interface StoredOAuthCredentials {
  version: 1;
  client_id: string;
  auth_origin: string;
  resource: string;
  access_token: string;
  refresh_token?: string;
  scope: string;
  expires_at: string;
  saved_at: string;
}

export interface AuthRuntime {
  env: NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openBrowser: (url: string) => Promise<boolean>;
  isInteractive: boolean;
}

export interface ResolvedAuth {
  token: string;
  source: "flag" | "env" | "oauth";
  credentialsPath?: string;
  credentials?: StoredOAuthCredentials;
}

export function getCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SPORK_CONFIG_DIR?.trim();
  if (override) {
    return join(override, "credentials.json");
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return join(xdg, "spork", "credentials.json");
  }
  if (process.platform === "win32" && env.APPDATA?.trim()) {
    return join(env.APPDATA.trim(), "spork", "credentials.json");
  }
  return join(homedir(), ".config", "spork", "credentials.json");
}

export async function loadStoredCredentials(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; credentials: StoredOAuthCredentials | null }> {
  const path = getCredentialsPath(env);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredOAuthCredentials>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.access_token === "string" &&
      parsed.access_token.length > 0 &&
      typeof parsed.auth_origin === "string" &&
      typeof parsed.resource === "string" &&
      typeof parsed.expires_at === "string"
    ) {
      return {
        path,
        credentials: {
          version: 1,
          client_id: typeof parsed.client_id === "string" && parsed.client_id ? parsed.client_id : CLI_CLIENT_ID,
          auth_origin: parsed.auth_origin.replace(/\/+$/, ""),
          resource: parsed.resource.replace(/\/+$/, ""),
          access_token: parsed.access_token,
          ...(typeof parsed.refresh_token === "string" && parsed.refresh_token ? { refresh_token: parsed.refresh_token } : {}),
          scope: typeof parsed.scope === "string" ? parsed.scope : "tools:read tools:execute",
          expires_at: parsed.expires_at,
          saved_at: typeof parsed.saved_at === "string" ? parsed.saved_at : new Date().toISOString(),
        },
      };
    }
    return { path, credentials: null };
  } catch {
    return { path, credentials: null };
  }
}

export async function saveStoredCredentials(
  credentials: StoredOAuthCredentials,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const path = getCredentialsPath(env);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(credentials, null, 2)}\n`;
  await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(tmpPath, 0o600);
  } catch {
    // Best-effort on filesystems that ignore POSIX mode bits (e.g. Windows NTFS)
  }
  await rename(tmpPath, path);
  try {
    await chmod(path, 0o600);
  } catch {
    // Best-effort
  }
  return path;
}

export async function clearStoredCredentials(env: NodeJS.ProcessEnv = process.env): Promise<{ path: string; removed: boolean }> {
  const path = getCredentialsPath(env);
  try {
    await rm(path, { force: false });
    return { path, removed: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { path, removed: false };
    }
    throw err;
  }
}

export function defaultOpenBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      let cmd: string;
      let args: string[];
      if (process.platform === "darwin") {
        cmd = "open";
        args = [url];
      } else if (process.platform === "win32") {
        cmd = "cmd";
        args = ["/c", "start", "", url];
      } else {
        cmd = "xdg-open";
        args = [url];
      }
      const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => resolve(false));
      child.unref();
      resolve(true);
    } catch {
      resolve(false);
    }
  });
}

export function normalizeLoginScope(raw: string | undefined): string {
  const val = (raw ?? "").trim().toLowerCase();
  if (!val || val === "execute" || val === "all" || val === "read-write") {
    return "tools:read tools:execute";
  }
  if (val === "read" || val === "readonly" || val === "read-only" || val === "tools:read") {
    return "tools:read";
  }
  return val;
}

export function isTokenExpiringSoon(creds: StoredOAuthCredentials, nowMs: number): boolean {
  const expMs = Date.parse(creds.expires_at);
  if (!Number.isFinite(expMs)) return true;
  return expMs <= nowMs + REFRESH_BUFFER_MS;
}

export async function refreshStoredCredentials(
  creds: StoredOAuthCredentials,
  runtime: AuthRuntime,
): Promise<StoredOAuthCredentials> {
  if (!creds.refresh_token) {
    throw new Error("Stored OAuth token expired and has no refresh_token. Run 'spork login' again.");
  }
  const tokenUrl = `${creds.auth_origin.replace(/\/+$/, "")}/oauth/token`;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: creds.client_id || CLI_CLIENT_ID,
    refresh_token: creds.refresh_token,
    resource: creds.resource,
  });
  const res = await runtime.fetchFn(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    redirect: "manual",
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    const reason = data.error_description || data.error || `HTTP ${res.status}`;
    throw new Error(`Session refresh failed (${reason}). Run 'spork login' to sign in again.`);
  }
  const nowMs = runtime.now();
  const expiresInSec = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  const updated: StoredOAuthCredentials = {
    version: 1,
    client_id: creds.client_id || CLI_CLIENT_ID,
    auth_origin: creds.auth_origin.replace(/\/+$/, ""),
    resource: creds.resource.replace(/\/+$/, ""),
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? creds.refresh_token,
    scope: data.scope ?? creds.scope,
    expires_at: new Date(nowMs + expiresInSec * 1000).toISOString(),
    saved_at: new Date(nowMs).toISOString(),
  };
  await saveStoredCredentials(updated, runtime.env);
  return updated;
}

export async function resolveAuth(
  options: { flagApiKey?: string; allowUnauthenticated?: boolean },
  runtime: AuthRuntime,
): Promise<ResolvedAuth | null> {
  if (options.flagApiKey?.trim()) {
    return { token: options.flagApiKey.trim(), source: "flag" };
  }
  const envKey = runtime.env.SPORK_API_KEY?.trim();
  if (envKey) {
    return { token: envKey, source: "env" };
  }
  const { path, credentials } = await loadStoredCredentials(runtime.env);
  if (!credentials) {
    if (options.allowUnauthenticated) return null;
    throw new Error(
      "Missing Spork credentials. Run 'spork login' to sign in via browser, or set SPORK_API_KEY (or pass --api-key).",
    );
  }
  let active = credentials;
  if (isTokenExpiringSoon(active, runtime.now()) && active.refresh_token) {
    active = await refreshStoredCredentials(active, runtime);
  }
  return {
    token: active.access_token,
    source: "oauth",
    credentialsPath: path,
    credentials: active,
  };
}

export interface DeviceLoginOptions {
  authOrigin: string;
  resource: string;
  scope: string;
  noBrowser: boolean;
  quiet: boolean;
  asJson: boolean;
  stderr: (msg: string) => void;
}

export async function runDeviceLogin(
  options: DeviceLoginOptions,
  runtime: AuthRuntime,
): Promise<{ credentials: StoredOAuthCredentials; credentialsPath: string }> {
  const authOrigin = options.authOrigin.replace(/\/+$/, "");
  const resource = options.resource.replace(/\/+$/, "");

  const startRes = await runtime.fetchFn(`${authOrigin}/oauth/device_authorization`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: CLI_CLIENT_ID,
      scope: options.scope,
      resource,
    }).toString(),
    redirect: "manual",
  });
  const startData = (await startRes.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (!startRes.ok || !startData.device_code || !startData.user_code || !startData.verification_uri) {
    const reason = startData.error_description || startData.error || `HTTP ${startRes.status}`;
    throw new Error(`Could not start browser login (${reason}).`);
  }

  const verifyUrl = startData.verification_uri_complete || startData.verification_uri;
  const expiresInSec = typeof startData.expires_in === "number" && startData.expires_in > 0 ? startData.expires_in : 600;
  let intervalSec = typeof startData.interval === "number" && startData.interval > 0 ? startData.interval : 5;
  const deadlineMs = runtime.now() + expiresInSec * 1000;

  if (!options.quiet) {
    const mins = Math.max(1, Math.round(expiresInSec / 60));
    options.stderr(`Open this URL in your browser to approve Spork CLI:\n`);
    options.stderr(`  ${verifyUrl}\n\n`);
    options.stderr(`Verification code: ${startData.user_code}\n`);
    options.stderr(`Waiting for approval (expires in ${mins} min)...\n`);
  }

  if (!options.noBrowser && runtime.isInteractive) {
    await runtime.openBrowser(verifyUrl);
  }

  while (runtime.now() < deadlineMs) {
    await runtime.sleep(intervalSec * 1000);
    if (runtime.now() >= deadlineMs) {
      break;
    }

    const pollRes = await runtime.fetchFn(`${authOrigin}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: DEVICE_GRANT_TYPE,
        client_id: CLI_CLIENT_ID,
        device_code: startData.device_code,
        resource,
      }).toString(),
      redirect: "manual",
    });

    const pollData = (await pollRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
      interval?: number;
    };

    if (pollRes.ok && pollData.access_token) {
      const nowMs = runtime.now();
      const tokenTtlSec = typeof pollData.expires_in === "number" && pollData.expires_in > 0 ? pollData.expires_in : 3600;
      const credentials: StoredOAuthCredentials = {
        version: 1,
        client_id: CLI_CLIENT_ID,
        auth_origin: authOrigin,
        resource,
        access_token: pollData.access_token,
        ...(pollData.refresh_token ? { refresh_token: pollData.refresh_token } : {}),
        scope: pollData.scope ?? options.scope,
        expires_at: new Date(nowMs + tokenTtlSec * 1000).toISOString(),
        saved_at: new Date(nowMs).toISOString(),
      };
      const credentialsPath = await saveStoredCredentials(credentials, runtime.env);
      return { credentials, credentialsPath };
    }

    if (pollData.error === "authorization_pending") {
      continue;
    }
    if (pollData.error === "slow_down") {
      intervalSec = Math.max(intervalSec + 5, typeof pollData.interval === "number" ? pollData.interval : intervalSec + 5);
      continue;
    }
    if (pollData.error === "access_denied") {
      throw new Error("Authorization was denied in the browser.");
    }
    if (pollData.error === "expired_token") {
      throw new Error("Device code expired before approval. Run 'spork login' to try again.");
    }
    const reason = pollData.error_description || pollData.error || `HTTP ${pollRes.status}`;
    throw new Error(`Browser login failed (${reason}).`);
  }

  throw new Error("Timed out waiting for browser approval. Run 'spork login' to try again.");
}

export async function revokeStoredSession(
  authOriginOverride: string | undefined,
  runtime: AuthRuntime,
): Promise<{ credentialsPath: string; hadCredentials: boolean; revoked: boolean }> {
  const { path, credentials } = await loadStoredCredentials(runtime.env);
  if (!credentials) {
    return { credentialsPath: path, hadCredentials: false, revoked: false };
  }
  const authOrigin = (authOriginOverride?.trim() || credentials.auth_origin || DEFAULT_AUTH_ORIGIN).replace(/\/+$/, "");
  const tokenToRevoke = credentials.refresh_token ?? credentials.access_token;
  let revoked = false;
  try {
    const res = await runtime.fetchFn(`${authOrigin}/oauth/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        token: tokenToRevoke,
        client_id: credentials.client_id || CLI_CLIENT_ID,
      }).toString(),
      redirect: "manual",
    });
    revoked = res.ok;
  } catch {
    revoked = false;
  }
  await clearStoredCredentials(runtime.env);
  return { credentialsPath: path, hadCredentials: true, revoked };
}
