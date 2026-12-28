import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopStore } from "../src/store.ts";
import { parseBacklogFile, runBacklogScan } from "../src/tracks/backlog.ts";

describe("Track 2 Designated Folder & Slack Backlog", () => {
  test("parses markdown frontmatter and atomically moves inbox files to in_progress", async () => {
    const tmpBase = `${tmpdir()}/autoloop-backlog-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(tmpBase, "inbox"), { recursive: true, mode: 0o700 });

    const cfg = loadConfig();
    cfg.backlog.folder = {
      inboxDir: join(tmpBase, "inbox"),
      inProgressDir: join(tmpBase, "in_progress"),
      doneDir: join(tmpBase, "done"),
      blockedDir: join(tmpBase, "blocked"),
    };
    cfg.backlog.slack.enabled = false;
    cfg.backlog.slack.localQueues = {
      dinobotIngressDb: join(tmpBase, "none1.sqlite"),
      doriOperationsDb: join(tmpBase, "none2.sqlite"),
      omoInboxDb: join(tmpBase, "none3.sqlite"),
      staleThresholdSeconds: 2700,
    };
    cfg.backlog.externalBacklogSnapshots = [];

    const md = [
      "---",
      "title: Check test script",
      "priority: 88",
      "command: echo BACKLOG_OK",
      "---",
      "Detailed body here.",
    ].join("\n");
    writeFileSync(join(cfg.backlog.folder.inboxDir, "task1.md"), md, "utf-8");

    const parsed = parseBacklogFile("task1.md", md);
    expect(parsed.title).toBe("Check test script");
    expect(parsed.priority).toBe(88);
    expect(parsed.shellCommand).toBe("echo BACKLOG_OK");

    const store = new AutoloopStore(":memory:");
    const slack = new SlackReadAdapter(cfg);
    try {
      const res = await runBacklogScan(cfg, store, slack, 5000);
      expect(res.folderPicked).toBe(1);
      expect(existsSync(join(cfg.backlog.folder.inboxDir, "task1.md"))).toBe(false);
      expect(existsSync(join(cfg.backlog.folder.inProgressDir, "5000-task1.md"))).toBe(true);

      const items = store.listWorkItems({ track: "backlog" });
      expect(items.length).toBe(1);
      expect(items[0].priority).toBe(88);
    } finally {
      store.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("reads stale actionable dinobot/dori rows while filtering non-mention and closed acks", () => {
    const tmpBase = `${tmpdir()}/autoloop-slackdb-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    const dinoDbPath = join(tmpBase, "ingress.sqlite");
    const dinoDb = new Database(dinoDbPath, { create: true });
    dinoDb.run("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF;");
    dinoDb.run("CREATE TABLE events (id TEXT PRIMARY KEY, channel TEXT, thread TEXT, user_id TEXT, text TEXT, seen_at INTEGER, forwarded INTEGER, forward_started INTEGER, replied INTEGER)");
    dinoDb.run("INSERT INTO events VALUES ('e_stale', 'C1', '1.1', 'U1', '<@U0CA5755GAE> please inspect', ?, 0, 1, 0)", [nowSec - 3600]);
    dinoDb.run("INSERT INTO events VALUES ('e_chatter', 'C1', '1.2', 'U1', 'general chatter without mention', ?, 0, 0, 0)", [nowSec - 3600]);
    dinoDb.close();

    const doriDbPath = join(tmpBase, "operations.sqlite");
    const doriDb = new Database(doriDbPath, { create: true });
    doriDb.run("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF;");
    doriDb.run("CREATE TABLE requests (id INTEGER PRIMARY KEY, event_id TEXT, channel_id TEXT, user_id TEXT, text TEXT, status TEXT, created_at TEXT, source_kind TEXT)");
    doriDb.run("INSERT INTO requests VALUES (1, 'ev1', 'C2', 'U2', 'Fix CI right now', 'pending', ?, 'owner_mention')", [new Date(nowMs - 3600_000).toISOString()]);
    doriDb.run("INSERT INTO requests VALUES (2, 'ev2', 'C2', 'U2', '확인했습니다. 추가 답신은 하지 않습니다. [next 없음, 0분]', 'pending', ?, 'owner_mention')", [new Date(nowMs - 3600_000).toISOString()]);
    doriDb.close();

    const cfg = loadConfig();
    cfg.backlog.externalBacklogSnapshots = [];
    cfg.backlog.slack.localQueues = {
      dinobotIngressDb: dinoDbPath,
      doriOperationsDb: doriDbPath,
      omoInboxDb: join(tmpBase, "missing.sqlite"),
      staleThresholdSeconds: 2700,
    };

    try {
      const adapter = new SlackReadAdapter(cfg);
      const res = adapter.readLocalQueueSignals(nowMs);
      expect(res.errors.length).toBe(0);
      expect(res.signals.length).toBe(2);
      expect(res.signals.map((s) => s.externalId).sort()).toEqual(["dino:e_stale", "dori:ev1"]);
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
