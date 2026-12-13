import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface NotificationEvent {
  key: string;
  severity: "info" | "warn" | "critical";
  title: string;
  body: string;
  cooldownMs?: number;
}

export interface NotificationResult {
  sent: boolean;
  reason: "dispatched" | "suppressed_cooldown";
  logPath: string;
}

/**
 * Proactive local event notification router with per-key deduplication & cooldown.
 * Records to `audit_log` and `state/notifications.jsonl` (never sends unsolicited external Slack/email).
 */
export function dispatchNotification(
  config: AutoloopConfig,
  store: AutoloopStore,
  event: NotificationEvent,
  now = Date.now(),
): NotificationResult {
  const cooldownMs = Math.max(0, event.cooldownMs ?? 30 * 60_000);
  const cursorKey = `notify:last:${event.key}`;
  const prev = store.getCursor<{ at: number }>(cursorKey);
  const logPath = join(config.stateDir, "notifications.jsonl");

  if (prev && now - prev.at < cooldownMs) {
    return { sent: false, reason: "suppressed_cooldown", logPath };
  }

  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const record = {
    ts: now,
    tsKst: new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }),
    key: event.key,
    severity: event.severity,
    title: event.title,
    body: event.body,
  };
  appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf-8");
  store.setCursor(cursorKey, { at: now, title: event.title }, now);
  store.audit("notify.dispatched", event.key, { severity: event.severity, title: event.title }, now);

  return { sent: true, reason: "dispatched", logPath };
}
