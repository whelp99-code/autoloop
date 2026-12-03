import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { AutoloopConfig } from "../types.ts";

export interface SlackObservedSignal {
  source: "dinobot_ingress" | "dori_operations" | "omo_inbox" | "slack_channel" | "company_backlog";
  externalId: string;
  channel: string | null;
  title: string;
  body: string;
  ageSeconds: number;
  metadata: Record<string, unknown>;
}

export class SlackReadAdapter {
  constructor(private readonly config: AutoloopConfig) {}

  readLocalQueueSignals(nowMs = Date.now()): { signals: SlackObservedSignal[]; errors: string[] } {
    const signals: SlackObservedSignal[] = [];
    const errors: string[] = [];
    const staleSec = this.config.backlog.slack.localQueues.staleThresholdSeconds;

    // 1. Dinobot unhandled direct-mention / started events within last 24h older than stale threshold
    const dinoPath = this.config.backlog.slack.localQueues.dinobotIngressDb;
    if (existsSync(dinoPath)) {
      try {
        const db = new Database(dinoPath, { readonly: true });
        const maxAgeLimit = Math.floor(nowMs / 1000) - 86_400;
        const cutoffSec = Math.floor(nowMs / 1000) - staleSec;
        const rows = db
          .query(
            `SELECT id, channel, thread, user_id, text, seen_at
             FROM events
             WHERE forwarded = 0 AND replied = 0
               AND (forward_started = 1 OR text LIKE '%U0CA5755GAE%')
               AND seen_at <= ? AND seen_at >= ?
             ORDER BY seen_at DESC LIMIT 10`,
          )
          .all(cutoffSec, maxAgeLimit) as Array<{
          id: string;
          channel: string;
          thread: string;
          user_id: string;
          text: string;
          seen_at: number;
        }>;
        db.close();
        for (const r of rows) {
          const ageSeconds = Math.max(0, Math.floor(nowMs / 1000) - Number(r.seen_at));
          signals.push({
            source: "dinobot_ingress",
            externalId: `dino:${r.id}`,
            channel: r.channel,
            title: `Stale Dinobot queue item in ${r.channel} (${Math.round(ageSeconds / 60)}m old)`,
            body: r.text.slice(0, 600),
            ageSeconds,
            metadata: { thread: r.thread, userId: r.user_id, seenAt: r.seen_at },
          });
        }
      } catch (err) {
        errors.push(`dinobot ingress read failed: ${String(err)}`);
      }
    }

    // 2. Dori owner_dm/owner_mention pending requests (last 24h, excluding closed-ack lines)
    const doriPath = this.config.backlog.slack.localQueues.doriOperationsDb;
    if (existsSync(doriPath)) {
      try {
        const db = new Database(doriPath, { readonly: true });
        const rows = db
          .query(
            `SELECT id, event_id, channel_id, user_id, text, status, created_at, source_kind
             FROM requests
             WHERE status = 'pending'
               AND source_kind IN ('owner_dm', 'owner_mention')
             ORDER BY id DESC LIMIT 20`,
          )
          .all() as Array<{
          id: number;
          event_id: string;
          channel_id: string;
          user_id: string;
          text: string;
          status: string;
          created_at: string;
          source_kind: string;
        }>;
        db.close();
        for (const r of rows) {
          if (r.text.includes("[next 없음") || r.text.includes("추가 답신은 하지 않습니다")) {
            continue;
          }
          const tsMs = Date.parse(r.created_at);
          if (!Number.isFinite(tsMs)) continue;
          const ageSeconds = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
          if (ageSeconds >= staleSec && ageSeconds <= 86_400) {
            signals.push({
              source: "dori_operations",
              externalId: `dori:${r.event_id}`,
              channel: r.channel_id,
              title: `Stale Dori owner request #${r.id} (${r.source_kind}, ${Math.round(ageSeconds / 60)}m)`,
              body: r.text.slice(0, 600),
              ageSeconds,
              metadata: { requestId: r.id, userId: r.user_id, createdAt: r.created_at },
            });
          }
        }
      } catch (err) {
        errors.push(`dori operations read failed: ${String(err)}`);
      }
    }

    // 3. Omonyang blocked/open work_items
    const omoPath = this.config.backlog.slack.localQueues.omoInboxDb;
    if (existsSync(omoPath)) {
      try {
        const db = new Database(omoPath, { readonly: true });
        const rows = db
          .query(
            `SELECT id, summary, owner, state, updated_at, wait_reason
             FROM work_items
             WHERE state NOT IN ('done', 'closed', 'completed', 'cancelled')
             ORDER BY updated_at DESC LIMIT 15`,
          )
          .all() as Array<{
          id: string;
          summary: string;
          owner: string;
          state: string;
          updated_at: number;
          wait_reason: string | null;
        }>;
        db.close();
        for (const r of rows) {
          const updatedMs = r.updated_at > 1e12 ? r.updated_at : r.updated_at * 1000;
          const ageSeconds = Math.max(0, Math.floor((nowMs - updatedMs) / 1000));
          if (ageSeconds >= staleSec && ageSeconds <= 86_400 * 14) {
            signals.push({
              source: "omo_inbox",
              externalId: `omo:${r.id}:${r.state}`,
              channel: null,
              title: `Omonyang open work_item (${r.state}): ${r.summary.slice(0, 90)}`,
              body: `Owner: ${r.owner}\nWait reason: ${r.wait_reason ?? "none"}\nSummary: ${r.summary}`,
              ageSeconds,
              metadata: { owner: r.owner, state: r.state },
            });
          }
        }
      } catch (err) {
        errors.push(`omo inbox read failed: ${String(err)}`);
      }
    }

    // 4. External JSON snapshots (e.g., second-brain company backlog)
    for (const snap of this.config.backlog.externalBacklogSnapshots) {
      if (!existsSync(snap.path)) continue;
      try {
        const raw = JSON.parse(readFileSync(snap.path, "utf-8")) as {
          status?: string;
          pending_count?: number;
          oldest_pending_received_at?: string;
          oldest_pending_age_seconds?: number;
          observed_at?: string;
        };
        if (raw.status === "STALE" && (raw.pending_count ?? 0) > 0) {
          signals.push({
            source: "company_backlog",
            externalId: `snapshot:${snap.name}:${raw.status}:${raw.pending_count}:${raw.oldest_pending_received_at ?? "unknown"}`,
            channel: null,
            title: `Stale external backlog '${snap.name}': ${raw.pending_count} pending`,
            body: `Status=${raw.status}, pending=${raw.pending_count}, oldest_age_s=${raw.oldest_pending_age_seconds ?? "unknown"}`,
            ageSeconds: Math.floor(raw.oldest_pending_age_seconds ?? 0),
            metadata: raw as Record<string, unknown>,
          });
        }
      } catch (err) {
        errors.push(`external snapshot ${snap.name} failed: ${String(err)}`);
      }
    }

    return { signals, errors };
  }

  async readTaggedSlackMessages(nowMs = Date.now()): Promise<{ signals: SlackObservedSignal[]; errors: string[] }> {
    const signals: SlackObservedSignal[] = [];
    const errors: string[] = [];
    if (!this.config.backlog.slack.enabled || this.config.backlog.slack.channels.length === 0) {
      return { signals, errors };
    }
    const tokenFile = this.config.backlog.slack.tokenFile;
    if (!tokenFile || !existsSync(tokenFile)) {
      return { signals, errors };
    }

    let token = "";
    try {
      token = readFileSync(tokenFile, "utf-8").trim();
    } catch (err) {
      errors.push(`cannot read slack token file: ${String(err)}`);
      return { signals, errors };
    }
    if (!token) return { signals, errors };

    const oldest = String(Math.floor((nowMs - 86_400 * 1000) / 1000));
    const prefixes = this.config.backlog.slack.tagPrefixes.map((p) => p.toLowerCase());

    for (const channel of this.config.backlog.slack.channels) {
      try {
        const url = `https://slack.com/api/conversations.history?channel=${encodeURIComponent(channel)}&oldest=${oldest}&limit=40`;
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          error?: string;
          messages?: Array<{ ts?: string; user?: string; text?: string; bot_id?: string }>;
        };
        if (!data.ok) {
          errors.push(`slack history ${channel}: ${data.error ?? "unknown"}`);
          continue;
        }
        for (const msg of data.messages ?? []) {
          const text = msg.text ?? "";
          if (!text || !msg.ts) continue;
          const lower = text.toLowerCase();
          if (!prefixes.some((p) => lower.includes(p))) continue;
          const tsSec = Number.parseFloat(msg.ts);
          signals.push({
            source: "slack_channel",
            externalId: `slack:${channel}:${msg.ts}`,
            channel,
            title: `Slack tagged backlog (${channel}): ${text.split("\n")[0].slice(0, 90)}`,
            body: text,
            ageSeconds: Number.isFinite(tsSec) ? Math.max(0, Math.floor(nowMs / 1000 - tsSec)) : 0,
            metadata: { ts: msg.ts, user: msg.user ?? null },
          });
        }
      } catch (err) {
        errors.push(`slack fetch ${channel} failed: ${String(err)}`);
      }
    }

    return { signals, errors };
  }
}
