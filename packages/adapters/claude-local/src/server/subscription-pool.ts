import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { QuotaWindow } from "@paperclipai/adapter-utils";
import { readClaudeTokenFromFile, fetchClaudeQuota, toPercent } from "./quota.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Per-subscription quota cache — avoids hammering the Anthropic usage API
// ---------------------------------------------------------------------------

const QUOTA_CACHE_TTL_MS = 5 * 60_000; // 5 minutes — avoid IP-level rate limiting from Cloudflare

interface CachedQuota {
  snapshot: SubscriptionQuotaSnapshot;
  fetchedAt: number;
}

const quotaCache = new Map<string, CachedQuota>();

// ---------------------------------------------------------------------------
// Time-based rotation — rotate subscriptions every 30 minutes
// ---------------------------------------------------------------------------

const ROTATION_INTERVAL_MS = 30 * 60_000; // 30 minutes

// Auth validation cache — avoids running `claude auth status` on every agent run
const AUTH_CACHE_TTL_MS = 10 * 60_000; // 10 minutes
const authCache = new Map<string, { valid: boolean; checkedAt: number }>();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubscriptionEntry {
  id: string;
  label: string;
  configDir: string;
  enabled: boolean;
}

export interface SubscriptionQuotaSnapshot {
  subscriptionId: string;
  label: string;
  configDir: string;
  tokenValid: boolean;
  fiveHourPercent: number | null;
  windows: QuotaWindow[];
  error?: string;
}

export interface SubscriptionSelectionOk {
  ok: true;
  selected: { subscription: SubscriptionEntry; fiveHourPercent: number };
  allQuotas: SubscriptionQuotaSnapshot[];
}

export interface SubscriptionSelectionError {
  ok: false;
  error: string;
  earliestResetAt: string | null;
  allQuotas: SubscriptionQuotaSnapshot[];
}

export type SubscriptionSelectionResult = SubscriptionSelectionOk | SubscriptionSelectionError;

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

function resolveConfigPath(): string {
  const fromEnv = process.env.PAPERCLIP_CLAUDE_SUBSCRIPTIONS_CONFIG;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();

  const home = process.env.PAPERCLIP_HOME;
  const instanceId = process.env.PAPERCLIP_INSTANCE_ID || "default";
  if (typeof home === "string" && home.trim().length > 0) {
    return path.join(home.trim(), "instances", instanceId, "claude-subscriptions.json");
  }
  return path.join(os.homedir(), ".paperclip", "instances", instanceId, "claude-subscriptions.json");
}

function expandTilde(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p === "~") return os.homedir();
  return p;
}

export async function loadSubscriptionPool(): Promise<SubscriptionEntry[]> {
  const configPath = resolveConfigPath();
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (typeof parsed !== "object" || parsed === null) return [];
  const obj = parsed as Record<string, unknown>;
  const subs = obj["subscriptions"];
  if (!Array.isArray(subs)) return [];

  const entries: SubscriptionEntry[] = [];
  for (const item of subs) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const configDir = typeof rec.configDir === "string" ? rec.configDir.trim() : "";
    const enabled = rec.enabled !== false; // default to true
    if (id.length > 0 && configDir.length > 0) {
      entries.push({ id, label: label || id, configDir: expandTilde(configDir), enabled });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Token reading for a specific config dir
// ---------------------------------------------------------------------------

async function readTokenFromKeychain(configDir: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const hash = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
    const service = `Claude Code-credentials-${hash}`;
    const { stdout } = await execFileAsync("security", [
      "find-generic-password", "-s", service, "-w",
    ], { timeout: 5000 });
    const parsed = JSON.parse(stdout.trim());
    if (typeof parsed !== "object" || parsed === null) return null;
    const oauth = (parsed as Record<string, unknown>)["claudeAiOauth"];
    if (typeof oauth !== "object" || oauth === null) return null;
    const token = (oauth as Record<string, unknown>)["accessToken"];
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export async function readTokenForConfigDir(configDir: string): Promise<string | null> {
  // Try credential files first (legacy / file-based auth).
  for (const filename of [".credentials.json", "credentials.json"]) {
    const token = await readClaudeTokenFromFile(path.join(configDir, filename));
    if (token) return token;
  }
  // Fall back to macOS keychain (modern Claude CLI stores tokens here).
  return readTokenFromKeychain(configDir);
}

// ---------------------------------------------------------------------------
// Subscription validation — checks auth + quota availability
// ---------------------------------------------------------------------------

async function checkSubscriptionAuth(entry: SubscriptionEntry): Promise<boolean> {
  const cached = authCache.get(entry.id);
  if (cached && Date.now() - cached.checkedAt < AUTH_CACHE_TTL_MS) {
    return cached.valid;
  }

  try {
    const { stdout } = await execFileAsync("claude", ["auth", "status"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: entry.configDir },
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const valid = parsed.loggedIn === true;
    authCache.set(entry.id, { valid, checkedAt: Date.now() });
    return valid;
  } catch {
    authCache.set(entry.id, { valid: false, checkedAt: Date.now() });
    return false;
  }
}

/** Validate a subscription is usable: logged in AND has quota remaining.
 *  If the quota API is rate-limited (429), we assume available — better to
 *  try and fail than to skip a perfectly good subscription. */
async function validateSubscription(entry: SubscriptionEntry): Promise<{
  valid: boolean;
  fiveHourPercent: number;
  reason?: string;
}> {
  // Step 1: auth check
  const loggedIn = await checkSubscriptionAuth(entry);
  if (!loggedIn) return { valid: false, fiveHourPercent: 0, reason: "not logged in" };

  // Step 2: quota check (uses existing cache)
  const quota = await fetchSubscriptionQuota(entry);
  if (!quota.tokenValid) {
    // Token read failed but auth status said OK — likely a 429 on the quota API.
    // Give benefit of the doubt and let the run decide.
    return { valid: true, fiveHourPercent: 0 };
  }

  // Check 5-hour session limit
  if (quota.fiveHourPercent !== null && quota.fiveHourPercent >= 100) {
    return { valid: false, fiveHourPercent: quota.fiveHourPercent, reason: "5-hour session exhausted" };
  }

  // Check weekly limit
  const weeklyWindow = quota.windows.find(
    (w) => w.label.toLowerCase().replace(/[^a-z0-9]+/g, "") === "currentweekallmodels",
  );
  if (weeklyWindow?.usedPercent != null && weeklyWindow.usedPercent >= 100) {
    return { valid: false, fiveHourPercent: quota.fiveHourPercent ?? 0, reason: "weekly limit exhausted" };
  }

  return { valid: true, fiveHourPercent: quota.fiveHourPercent ?? 0 };
}

// ---------------------------------------------------------------------------
// Quota fetching per subscription
// ---------------------------------------------------------------------------

function extractFiveHourPercent(windows: QuotaWindow[]): number | null {
  const normalized = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const sessionWindow = windows.find((w) => normalized(w.label) === "currentsession");
  return sessionWindow?.usedPercent ?? null;
}

async function fetchSubscriptionQuota(entry: SubscriptionEntry): Promise<SubscriptionQuotaSnapshot> {
  // Return cached data if still fresh
  const cached = quotaCache.get(entry.id);
  if (cached && Date.now() - cached.fetchedAt < QUOTA_CACHE_TTL_MS) {
    return cached.snapshot;
  }

  const token = await readTokenForConfigDir(entry.configDir);
  if (!token) {
    return {
      subscriptionId: entry.id,
      label: entry.label,
      configDir: entry.configDir,
      tokenValid: false,
      fiveHourPercent: null,
      windows: [],
      error: "no credential token found",
    };
  }

  try {
    const windows = await fetchClaudeQuota(token);
    const snapshot: SubscriptionQuotaSnapshot = {
      subscriptionId: entry.id,
      label: entry.label,
      configDir: entry.configDir,
      tokenValid: true,
      fiveHourPercent: extractFiveHourPercent(windows),
      windows,
    };
    quotaCache.set(entry.id, { snapshot, fetchedAt: Date.now() });
    return snapshot;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isRateLimited = message.includes("429");

    // On rate limit, return last cached success if available (stale but useful)
    if (isRateLimited && cached) {
      return cached.snapshot;
    }

    return {
      subscriptionId: entry.id,
      label: entry.label,
      configDir: entry.configDir,
      tokenValid: isRateLimited ? true : false,
      fiveHourPercent: null,
      windows: [],
      error: message,
    };
  }
}

// ---------------------------------------------------------------------------
// Fetch all subscription quotas in parallel
// ---------------------------------------------------------------------------

export async function getAllSubscriptionQuotas(
  pool: SubscriptionEntry[],
): Promise<SubscriptionQuotaSnapshot[]> {
  const enabled = pool.filter((e) => e.enabled);
  if (enabled.length === 0) return [];

  const results = await Promise.allSettled(enabled.map(fetchSubscriptionQuota));
  return results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    return {
      subscriptionId: enabled[i]!.id,
      label: enabled[i]!.label,
      configDir: enabled[i]!.configDir,
      tokenValid: false,
      fiveHourPercent: null,
      windows: [],
      error: String(r.reason),
    };
  });
}

// ---------------------------------------------------------------------------
// Select the best subscription (time-based rotation + auth validation)
// ---------------------------------------------------------------------------

export async function selectBestSubscription(
  pool: SubscriptionEntry[],
  excludeIds?: Set<string>,
): Promise<SubscriptionSelectionResult> {
  const enabled = pool.filter((e) => e.enabled && !(excludeIds?.has(e.id)));

  if (enabled.length === 0) {
    return { ok: false, error: "no enabled subscriptions configured", earliestResetAt: null, allQuotas: [] };
  }

  // Time-based rotation: switch subscription every 30 minutes.
  // This spreads usage evenly and avoids hammering the quota API for all subs.
  const rotationIndex = Math.floor(Date.now() / ROTATION_INTERVAL_MS) % enabled.length;

  // Try each subscription starting from the rotation slot.
  // Validate auth + quota before use — skip to next if not usable.
  const skipReasons: string[] = [];
  for (let offset = 0; offset < enabled.length; offset++) {
    const index = (rotationIndex + offset) % enabled.length;
    const entry = enabled[index]!;

    const result = await validateSubscription(entry);
    if (result.valid) {
      return {
        ok: true,
        selected: {
          subscription: entry,
          fiveHourPercent: result.fiveHourPercent,
        },
        allQuotas: [],
      };
    }
    skipReasons.push(`${entry.label}: ${result.reason}`);
  }

  return {
    ok: false,
    error: `all subscriptions unavailable (${skipReasons.join("; ")})`,
    earliestResetAt: null,
    allQuotas: [],
  };
}

// ---------------------------------------------------------------------------
// Cache invalidation — call when a subscription fails at runtime
// ---------------------------------------------------------------------------

export function invalidateSubscriptionCache(subscriptionId: string): void {
  quotaCache.delete(subscriptionId);
  authCache.delete(subscriptionId);
}

// ---------------------------------------------------------------------------
// Find a specific subscription by ID
// ---------------------------------------------------------------------------

export function findSubscriptionById(
  pool: SubscriptionEntry[],
  id: string,
): SubscriptionEntry | undefined {
  return pool.find((e) => e.id === id);
}
