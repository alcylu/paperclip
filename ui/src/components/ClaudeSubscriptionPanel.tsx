import type { QuotaWindow } from "@paperclipai/shared";
import { cn, quotaSourceDisplayName } from "@/lib/utils";

interface ClaudeSubscriptionPanelProps {
  windows: QuotaWindow[];
  source?: string | null;
  error?: string | null;
}

const WINDOW_ORDER = [
  "currentsession",
  "currentweekallmodels",
  "currentweeksonnetonly",
  "currentweeksonnet",
  "currentweekopusonly",
  "currentweekopus",
  "extrausage",
] as const;

function normalizeLabel(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function detailText(window: QuotaWindow): string | null {
  if (typeof window.detail === "string" && window.detail.trim().length > 0) return window.detail.trim();
  if (window.resetsAt) {
    const formatted = new Date(window.resetsAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    return `Resets ${formatted}`;
  }
  return null;
}

function orderedWindows(windows: QuotaWindow[]): QuotaWindow[] {
  return [...windows].sort((a, b) => {
    const aIndex = WINDOW_ORDER.indexOf(normalizeLabel(a.label) as (typeof WINDOW_ORDER)[number]);
    const bIndex = WINDOW_ORDER.indexOf(normalizeLabel(b.label) as (typeof WINDOW_ORDER)[number]);
    return (aIndex === -1 ? WINDOW_ORDER.length : aIndex) - (bIndex === -1 ? WINDOW_ORDER.length : bIndex);
  });
}

function fillClass(usedPercent: number | null): string {
  if (usedPercent == null) return "bg-zinc-700";
  if (usedPercent >= 90) return "bg-red-400";
  if (usedPercent >= 70) return "bg-amber-400";
  return "bg-primary/70";
}

/** Split "Account 1 — Current session" into { group: "Account 1", label: "Current session" } */
function splitPoolLabel(label: string): { group: string; label: string } | null {
  const idx = label.indexOf(" — ");
  if (idx === -1) return null;
  return { group: label.slice(0, idx), label: label.slice(idx + 3) };
}

interface SubscriptionGroup {
  name: string;
  windows: QuotaWindow[];
  sessionPercent: number | null;
}

function groupBySubscription(windows: QuotaWindow[]): SubscriptionGroup[] {
  const groups = new Map<string, QuotaWindow[]>();
  for (const w of windows) {
    const split = splitPoolLabel(w.label);
    if (!split) continue;
    const existing = groups.get(split.group) ?? [];
    existing.push({ ...w, label: split.label });
    groups.set(split.group, existing);
  }

  return Array.from(groups.entries()).map(([name, wins]) => {
    const sessionWindow = wins.find((w) => normalizeLabel(w.label) === "currentsession");
    return {
      name,
      windows: wins,
      sessionPercent: sessionWindow?.usedPercent ?? null,
    };
  });
}

function QuotaWindowRow({ window }: { window: QuotaWindow }) {
  const normalized = normalizeLabel(window.label);
  const detail = detailText(window);

  if (normalized === "extrausage") {
    return (
      <div className="border border-border px-3.5 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm font-medium text-foreground">{window.label}</div>
          {window.valueLabel ? (
            <div className="text-sm font-medium text-foreground">{window.valueLabel}</div>
          ) : null}
        </div>
        {detail ? (
          <div className="mt-2 text-sm text-muted-foreground">{detail}</div>
        ) : null}
      </div>
    );
  }

  const width = Math.min(100, Math.max(0, window.usedPercent ?? 0));
  return (
    <div className="border border-border px-3.5 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{window.label}</div>
          {detail ? (
            <div className="mt-1 text-xs text-muted-foreground">{detail}</div>
          ) : null}
        </div>
        {window.usedPercent != null ? (
          <div className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
            {window.usedPercent}% used
          </div>
        ) : null}
      </div>

      <div className="mt-3 h-2 overflow-hidden bg-muted">
        <div
          className={cn("h-full transition-[width] duration-200", fillClass(window.usedPercent))}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}

function SubscriptionGroupPanel({ group }: { group: SubscriptionGroup }) {
  const ordered = orderedWindows(group.windows);
  const statusColor =
    group.sessionPercent == null
      ? "bg-zinc-500"
      : group.sessionPercent >= 100
        ? "bg-red-400"
        : group.sessionPercent >= 70
          ? "bg-amber-400"
          : "bg-emerald-400";

  return (
    <div className="border border-border px-3 py-3">
      <div className="flex items-center gap-2 border-b border-border pb-2">
        <div className={cn("h-2 w-2 shrink-0 rounded-full", statusColor)} />
        <div className="text-xs font-semibold uppercase tracking-[0.15em] text-muted-foreground">
          {group.name}
        </div>
        {group.sessionPercent != null ? (
          <div className="ml-auto text-xs font-medium tabular-nums text-muted-foreground">
            {group.sessionPercent}% session
          </div>
        ) : null}
      </div>
      <div className="mt-3 space-y-3">
        {ordered.map((w) => (
          <QuotaWindowRow key={w.label} window={w} />
        ))}
      </div>
    </div>
  );
}

export function ClaudeSubscriptionPanel({
  windows,
  source = null,
  error = null,
}: ClaudeSubscriptionPanelProps) {
  const isPool = source === "anthropic-oauth-pool";
  const groups = isPool ? groupBySubscription(windows) : null;
  const ordered = isPool ? [] : orderedWindows(windows);

  // Check if all subscriptions are exhausted (pool mode)
  const allExhausted =
    isPool && groups != null && groups.length > 0 && groups.every((g) => g.sessionPercent != null && g.sessionPercent >= 100);

  return (
    <div className="border border-border px-4 py-4">
      <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">
            {isPool ? "Anthropic subscription pool" : "Anthropic subscription"}
          </div>
          <div className="mt-1 text-sm text-muted-foreground">
            {isPool
              ? `${groups?.length ?? 0} subscriptions configured.`
              : "Live Claude quota windows."}
          </div>
        </div>
        {source ? (
          <span className="shrink-0 border border-border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            {quotaSourceDisplayName(source)}
          </span>
        ) : null}
      </div>

      {error ? (
        <div className="mt-4 border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {allExhausted ? (
        <div className="mt-4 border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
          All subscriptions exhausted. Agents will resume when a session resets.
        </div>
      ) : null}

      {groups ? (
        <div className="mt-4 space-y-4">
          {groups.map((group) => (
            <SubscriptionGroupPanel key={group.name} group={group} />
          ))}
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {ordered.map((window) => (
            <QuotaWindowRow key={window.label} window={window} />
          ))}
        </div>
      )}
    </div>
  );
}
