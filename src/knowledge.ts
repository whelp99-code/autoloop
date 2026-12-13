import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HideAdapter } from "./adapters/hide.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig, KnowledgeNote, TrackType, WorkItem } from "./types.ts";

export interface RawEventInput {
  itemId: string;
  runId?: string | null;
  track: TrackType;
  eventKind: string;
  payload: Record<string, unknown>;
}

export function appendRawRecord(
  config: AutoloopConfig,
  store: AutoloopStore,
  entry: RawEventInput,
  now = Date.now(),
): { rawId: string; filePath: string } {
  const itemRawDir = join(config.knowledge.rawDir, entry.itemId);
  mkdirSync(itemRawDir, { recursive: true, mode: 0o700 });
  const filePath = join(itemRawDir, "events.jsonl");

  const lineObj = {
    ts: now,
    tsKst: new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }),
    itemId: entry.itemId,
    runId: entry.runId ?? null,
    track: entry.track,
    eventKind: entry.eventKind,
    payload: entry.payload,
  };
  appendFileSync(filePath, `${JSON.stringify(lineObj)}\n`, "utf-8");

  const rawId = store.insertRawRecord({
    itemId: entry.itemId,
    runId: entry.runId ?? null,
    track: entry.track,
    eventKind: entry.eventKind,
    payload: entry.payload,
    rawFilePath: filePath,
    createdAt: now,
  });

  return { rawId, filePath };
}

function slugifyTopic(topicKey: string): string {
  return (
    topicKey
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64) || "general"
  );
}

export function writeKnowledgeFiles(config: AutoloopConfig, store: AutoloopStore): void {
  mkdirSync(config.knowledge.knowledgeDir, { recursive: true, mode: 0o700 });
  const notes = store.listKnowledgeNotes(200);

  for (const n of notes) {
    const file = join(config.knowledge.knowledgeDir, `${slugifyTopic(n.topicKey)}.md`);
    const md = [
      `# ${n.title}`,
      "",
      `- **Topic Key**: \`${n.topicKey}\``,
      `- **Repo**: \`${n.repo ?? "global"}\``,
      `- **Hits**: ${n.hits}`,
      `- **Updated (KST)**: \`${new Date(n.updatedAt).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST\``,
      `- **Source Work Items**: ${n.sourceItemIds.map((id) => `\`${id}\``).join(", ") || "none"}`,
      "",
      "## Summary",
      n.summary,
      "",
      "## Learned Knowledge",
      n.contentMd,
      "",
    ].join("\n");
    writeFileSync(file, md, "utf-8");
  }

  const indexLines: string[] = [
    "# Autoloop Knowledge Base (`knowledge/index.md`)",
    "",
    `실행 완료/실패 RAW 로그에서 자동 증류된 누적 지식 카드 **${notes.length}건**입니다.`,
    "",
    "| Topic Key | Repo | Hits | Summary | File |",
    "| --- | --- | ---: | --- | --- |",
  ];
  for (const n of notes) {
    const fname = `${slugifyTopic(n.topicKey)}.md`;
    indexLines.push(
      `| \`${n.topicKey}\` | \`${n.repo ?? "global"}\` | ${n.hits} | ${n.summary.replace(/\|/g, "/").slice(0, 80)} | [${fname}](./${fname}) |`,
    );
  }
  writeFileSync(join(config.knowledge.knowledgeDir, "index.md"), `${indexLines.join("\n")}\n`, "utf-8");
}

export function distillKnowledgeFromItem(
  config: AutoloopConfig,
  store: AutoloopStore,
  item: WorkItem,
  params: {
    outcome: "completed" | "failed" | "blocked";
    summary: string;
    detailsText?: string;
    rawFilePath?: string | null;
  },
  now = Date.now(),
): KnowledgeNote {
  const repoSlug = item.repo ? item.repo.replace("/", "_") : item.track;
  const topicKey = `${item.track}:${repoSlug}:${item.kind}`;
  const title = item.repo
    ? `Learned patterns for ${item.repo} (${item.kind})`
    : `Learned patterns for ${item.track}/${item.kind}`;

  const existing = store.getKnowledgeNote(topicKey);
  const entryHeading = `### [${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST] ${item.title} (${params.outcome})`;
  const newBlock = [
    entryHeading,
    `- **Item**: \`${item.id}\` · **Target**: \`${item.targetRef ?? "-"}\``,
    `- **Outcome Summary**: ${params.summary}`,
    params.detailsText ? `- **Key Observation**: ${params.detailsText.slice(0, 400).replace(/\n+/g, " ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const combinedBody = existing
    ? [newBlock, "", ...existing.contentMd.split("\n").slice(0, 120)].join("\n")
    : newBlock;

  const note = store.upsertKnowledgeNote(
    {
      topicKey,
      title,
      repo: item.repo,
      summary: params.summary.slice(0, 240),
      contentMd: combinedBody,
      sourceItemId: item.id,
      rawPath: params.rawFilePath ?? null,
    },
    now,
  );

  writeKnowledgeFiles(config, store);
  return note;
}

export async function maybeSyncKnowledgeToHideMemory(
  config: AutoloopConfig,
  hide: HideAdapter,
  hideConnectedAct: boolean,
  note: KnowledgeNote,
): Promise<{ synced: boolean; detail: string }> {
  if (!config.knowledge.syncToHideMemory || !hideConnectedAct) {
    return { synced: false, detail: "hide access not connected_act" };
  }
  const cwd = hide.pickRegisteredCwd();
  if (!cwd) {
    return { synced: false, detail: "no registered checkout in Hide" };
  }
  const text = `[Autoloop Knowledge] (${note.topicKey}) ${note.summary}`;
  const res = await hide.addMemory(cwd, text);
  return {
    synced: res.ok,
    detail: res.detail,
  };
}

export function buildKnowledgeContextSnippet(
  store: AutoloopStore,
  query: string,
  limit = 4,
): string {
  const matches = store.searchKnowledge(query, limit);
  if (matches.length === 0) return "";
  return [
    "### Prior Learned Knowledge (Auto-Injected)",
    ...matches.map(
      (m) => `- [${m.topicKey}] (${m.hits}x): ${m.summary}`,
    ),
  ].join("\n");
}

/**
 * Truncate an excerpt cleanly near a newline boundary when exceeding maxChars.
 */
export function truncateExcerpt(
  text: string,
  maxChars: number,
  truncationNote?: string,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  let cut = trimmed.slice(0, maxChars);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > Math.floor(maxChars * 0.5)) {
    cut = cut.slice(0, lastNewline);
  }
  const cleanCut = cut.trimEnd();
  return truncationNote ? `${cleanCut}\n\n${truncationNote}` : cleanCut;
}

/**
 * Record a completed fast inline hub turn into work_items, RAW JSONL, and distilled Knowledge
 * so even non-DAG Tier-0 responses contribute to institutional memory.
 */
export async function recordInlineHubTurn(
  config: AutoloopConfig,
  store: AutoloopStore,
  hide: HideAdapter,
  hideConnectedAct: boolean,
  params: {
    title: string;
    summary: string;
    repo?: string | null;
    details?: string;
    outcome?: "completed" | "failed" | "blocked";
  },
  now = Date.now(),
): Promise<{
  itemId: string;
  rawPath: string;
  topicKey: string;
  hits: number;
  hideSynced: boolean;
}> {
  const outcome = params.outcome ?? "completed";
  const enq = store.enqueueWorkItem(
    {
      dedupeKey: `hub_inline:${now}:${crypto.randomUUID().slice(0, 8)}`,
      track: "goal",
      kind: "hub_inline",
      source: "hub_inline",
      repo: params.repo ?? null,
      targetRef: "autoloop-hub#inline",
      title: `[Inline] ${params.title.slice(0, 100)}`,
      description: params.details?.trim() || params.summary,
      payload: {
        inlineSummary: params.summary,
        details: params.details ?? "",
      },
      priority: 50,
    },
    now,
  );
  store.finishWorkItem(
    enq.item.id,
    outcome,
    { summary: params.summary.slice(0, 240) },
    now,
  );

  const raw = appendRawRecord(
    config,
    store,
    {
      itemId: enq.item.id,
      track: "goal",
      eventKind: "hub.inline_completed",
      payload: {
        title: params.title,
        repo: params.repo ?? null,
        summary: params.summary,
        details: (params.details ?? "").slice(0, 4000),
      },
    },
    now,
  );

  const note = distillKnowledgeFromItem(
    config,
    store,
    enq.item,
    {
      outcome,
      summary: params.summary,
      detailsText: params.details,
      rawFilePath: raw.filePath,
    },
    now,
  );
  const hideRes = await maybeSyncKnowledgeToHideMemory(config, hide, hideConnectedAct, note);
  return {
    itemId: enq.item.id,
    rawPath: raw.filePath,
    topicKey: note.topicKey,
    hits: note.hits,
    hideSynced: hideRes.synced,
  };
}

/**
 * Deduplicate repetitive observations inside each knowledge note, keep the most recent
 * `maxEntriesPerTopic` unique high-signal blocks, and regenerate `knowledge/*.md` + `index.md`.
 */
export function compactKnowledgeNotes(
  config: AutoloopConfig,
  store: AutoloopStore,
  options?: { maxEntriesPerTopic?: number; now?: number },
): { topicsScanned: number; topicsCompacted: number; entriesRemoved: number } {
  const maxEntries = Math.max(1, options?.maxEntriesPerTopic ?? 12);
  const now = options?.now ?? Date.now();
  const notes = store.listKnowledgeNotes(500);
  let topicsCompacted = 0;
  let entriesRemoved = 0;

  for (const note of notes) {
    const blocks = note.contentMd
      .split(/(?=^### \[)/m)
      .map((b) => b.trim())
      .filter(Boolean);
    if (blocks.length <= 1) continue;

    const seenSummaries = new Set<string>();
    const kept: string[] = [];
    for (const block of blocks) {
      const sumMatch = /- \*\*Outcome Summary\*\*:\s*(.+)/.exec(block);
      const sig = (sumMatch?.[1] ?? block.slice(0, 120))
        .toLowerCase()
        .replace(/wl_[a-f0-9-]+/g, "<id>")
        .replace(/\s+/g, " ")
        .trim();
      if (seenSummaries.has(sig)) {
        entriesRemoved++;
        continue;
      }
      seenSummaries.add(sig);
      kept.push(block);
      if (kept.length >= maxEntries) {
        entriesRemoved += Math.max(0, blocks.length - seenSummaries.size - (kept.length - seenSummaries.size));
        break;
      }
    }

    const compactedBody = kept.join("\n\n");
    if (compactedBody !== note.contentMd.trim()) {
      store.upsertKnowledgeNote(
        {
          topicKey: note.topicKey,
          title: note.title,
          repo: note.repo,
          summary: note.summary,
          contentMd: compactedBody,
        },
        now,
      );
      topicsCompacted++;
    }
  }

  writeKnowledgeFiles(config, store);
  return { topicsScanned: notes.length, topicsCompacted, entriesRemoved };
}
