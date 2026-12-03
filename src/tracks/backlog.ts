import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { SlackReadAdapter } from "../adapters/slack.ts";
import type { AutoloopStore } from "../store.ts";
import type { AutoloopConfig } from "../types.ts";
import { submitNaturalGoal } from "./goal.ts";

export interface BacklogScanResult {
  folderPicked: number;
  slackSignalsEnqueued: number;
  errors: string[];
}

interface ParsedFolderTask {
  title: string;
  description: string;
  kind: string;
  repo: string | null;
  priority: number;
  cwd: string | null;
  shellCommand: string | null;
}

export function parseBacklogFile(fileName: string, raw: string): ParsedFolderTask {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".json") {
    const obj = JSON.parse(raw) as Partial<ParsedFolderTask> & { body?: string };
    return {
      title: obj.title?.trim() || basename(fileName, ext),
      description: (obj.description ?? obj.body ?? raw).trim(),
      kind: obj.kind?.trim() || "backlog_task",
      repo: obj.repo ?? null,
      priority: typeof obj.priority === "number" ? obj.priority : 70,
      cwd: obj.cwd ?? null,
      shellCommand: obj.shellCommand ?? null,
    };
  }

  // Parse optional YAML-like frontmatter in Markdown files
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  let title = basename(fileName, ext);
  let body = raw.trim();
  let kind = "backlog_task";
  let repo: string | null = null;
  let priority = 70;
  let cwd: string | null = null;
  let shellCommand: string | null = null;

  if (fmMatch) {
    const fm = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of fm.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].replace(/^["']|["']$/g, "").trim();
      if (key === "title") title = val;
      else if (key === "kind") kind = val;
      else if (key === "repo") repo = val || null;
      else if (key === "cwd") cwd = val || null;
      else if (key === "shell" || key === "command") shellCommand = val || null;
      else if (key === "priority") {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed)) priority = parsed;
      }
    }
  } else {
    const heading = /^#\s+(.+)$/m.exec(body);
    if (heading) title = heading[1].trim();
  }

  return { title, description: body || title, kind, repo, priority, cwd, shellCommand };
}

export async function runBacklogScan(
  config: AutoloopConfig,
  store: AutoloopStore,
  slack: SlackReadAdapter,
  now = Date.now(),
): Promise<BacklogScanResult> {
  if (!config.backlog.enabled) {
    return { folderPicked: 0, slackSignalsEnqueued: 0, errors: [] };
  }

  const { inboxDir, inProgressDir, doneDir, blockedDir } = config.backlog.folder;
  for (const d of [inboxDir, inProgressDir, doneDir, blockedDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  let folderPicked = 0;
  let slackSignalsEnqueued = 0;
  const errors: string[] = [];

  // 1. Designated folder inbox ingestion (atomically move into in_progress/)
  if (existsSync(inboxDir)) {
    const entries = readdirSync(inboxDir)
      .filter((name) => {
        if (name.startsWith(".") || name.toUpperCase() === "README.MD") return false;
        const lower = name.toLowerCase();
        return lower.endsWith(".md") || lower.endsWith(".json");
      })
      .sort();

    for (const fileName of entries) {
      const srcPath = join(inboxDir, fileName);
      const claimName = `${now}-${fileName}`;
      const dstPath = join(inProgressDir, claimName);
      try {
        const raw = readFileSync(srcPath, "utf-8");
        const parsed = parseBacklogFile(fileName, raw);
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(raw);
        const digest = hasher.digest("hex").slice(0, 12);

        renameSync(srcPath, dstPath);

        if (parsed.kind === "goal" || fileName.toLowerCase().startsWith("goal-")) {
          await submitNaturalGoal(config, store, parsed.description, {
            title: parsed.title,
            repo: parsed.repo,
            cwd: parsed.cwd,
            source: "folder_inbox",
            priority: parsed.priority,
            inboxPath: dstPath,
            doneDir,
            blockedDir,
            now,
          });
          folderPicked++;
          continue;
        }

        const enq = store.enqueueWorkItem(
          {
            dedupeKey: `backlog:file:${fileName}:${digest}`,
            track: "backlog",
            kind: parsed.kind,
            source: "folder_inbox",
            repo: parsed.repo,
            targetRef: dstPath,
            title: `[Backlog File] ${parsed.title}`,
            description: parsed.description,
            payload: {
              originalFile: fileName,
              inProgressPath: dstPath,
              doneDir,
              blockedDir,
              cwd: parsed.cwd,
              shellCommand: parsed.shellCommand,
            },
            priority: parsed.priority,
          },
          now,
        );
        if (enq.created) {
          folderPicked++;
        }
      } catch (err) {
        errors.push(`inbox parse/claim ${fileName}: ${String(err)}`);
      }
    }
  }

  // 2. Local Slack / bot queue overdue items + external backlog snapshots (read-only)
  if (config.backlog.slack.enabled) {
    const localSignals = slack.readLocalQueueSignals(now);
    errors.push(...localSignals.errors);

    const slackChannelSignals = await slack.readTaggedSlackMessages(now);
    errors.push(...slackChannelSignals.errors);

    for (const sig of [...localSignals.signals, ...slackChannelSignals.signals]) {
      const enq = store.enqueueWorkItem(
        {
          dedupeKey: `backlog:${sig.externalId}`,
          track: "backlog",
          kind: sig.source === "slack_channel" ? "slack_backlog" : "slack_triage",
          source: sig.source,
          targetRef: sig.externalId,
          title: sig.title,
          description: sig.body,
          payload: {
            channel: sig.channel,
            ageSeconds: sig.ageSeconds,
            readOnlySlack: config.backlog.slack.readOnly,
            metadata: sig.metadata,
          },
          priority: sig.source === "slack_channel" ? 80 : 50,
        },
        now,
      );
      if (enq.created) {
        slackSignalsEnqueued++;
      }
    }
  }

  return { folderPicked, slackSignalsEnqueued, errors };
}
