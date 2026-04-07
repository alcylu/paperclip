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
// Quota fetching per subscription
// ---------------------------------------------------------------------------

function extractFiveHourPercent(windows: QuotaWindow[]): number | null {
  const normalized = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const sessionWindow = windows.find((w) => normalized(w.label) === "currentsession");
  return sessionWindow?.usedPercent ?? null;
}

async function fetchSubscriptionQuota(entry: SubscriptionEntry): Promise<SubscriptionQuotaSnapshot> {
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
    return {
      subscriptionId: entry.id,
      label: entry.label,
      configDir: entry.configDir,
      tokenValid: true,
      fiveHourPercent: extractFiveHourPercent(windows),
      windows,
    };
  } catch (err) {
    return {
      subscriptionId: entry.id,
      label: entry.label,
      configDir: entry.configDir,
      tokenValid: false,
      fiveHourPercent: null,
      windows: [],
      error: err instanceof Error ? err.message : String(err),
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
// Select the best subscription (lowest 5-hour usage)
// ---------------------------------------------------------------------------

export async function selectBestSubscription(
  pool: SubscriptionEntry[],
): Promise<SubscriptionSelectionResult> {
  const snapshots = await getAllSubscriptionQuotas(pool);

  if (snapshots.length === 0) {
    return { ok: false, error: "no enabled subscriptions configured", earliestResetAt: null, allQuotas: [] };
  }

  // Find the subscription with the lowest 5-hour usage that isn't at 100%
  let best: { snapshot: SubscriptionQuotaSnapshot; entry: SubscriptionEntry } | null = null;
  let earliestResetAt: string | null = null;

  const enabledEntries = pool.filter((e) => e.enabled);

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i]!;
    const entry = enabledEntries[i]!;

    // Collect earliest reset time from 5-hour windows for error reporting
    const sessionWindow = snap.windows.find(
      (w) => w.label.toLowerCase().replace(/[^a-z0-9]+/g, "") === "currentsession",
    );
    if (sessionWindow?.resetsAt) {
      if (!earliestResetAt || sessionWindow.resetsAt < earliestResetAt) {
        earliestResetAt = sessionWindow.resetsAt;
      }
    }

    // Skip subscriptions with invalid tokens or errors
    if (!snap.tokenValid || snap.fiveHourPercent === null) continue;

    // Skip subscriptions at 100%
    if (snap.fiveHourPercent >= 100) continue;

    // Pick the one with lowest usage
    if (!best || snap.fiveHourPercent < best.snapshot.fiveHourPercent!) {
      best = { snapshot: snap, entry };
    }
  }

  if (!best) {
    return {
      ok: false,
      error: "all subscriptions are exhausted or unavailable",
      earliestResetAt,
      allQuotas: snapshots,
    };
  }

  return {
    ok: true,
    selected: {
      subscription: best.entry,
      fiveHourPercent: best.snapshot.fiveHourPercent!,
    },
    allQuotas: snapshots,
  };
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
