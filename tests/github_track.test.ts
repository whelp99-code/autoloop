import { describe, expect, test } from "bun:test";
import { GhAdapter } from "../src/adapters/gh.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopStore } from "../src/store.ts";
import { runGitHubScan } from "../src/tracks/github.ts";

describe("Track 1 GitHub scanner", () => {
  test("detects failing PR checks, main CI failures, and dedupes by head SHA", async () => {
    const cfg = loadConfig();
    cfg.github.repos = [
      {
        repo: "whelp99-code/demo-repo",
        localPath: "/nonexistent/demo-repo",
        testCommand: "bun test",
        defaultBranch: "main",
      },
    ];
    const store = new AutoloopStore(":memory:");

    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                number: 42,
                title: "Fix flaky parser",
                url: "https://github.com/whelp99-code/demo-repo/pull/42",
                isDraft: false,
                headRefName: "fix/parser",
                headRefOid: "abcdef1234567890",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                reviewDecision: "",
                updatedAt: "2026-12-03T10:00:00Z",
                statusCheckRollup: [{ name: "ci-test", conclusion: "FAILURE" }],
              },
            ]),
          };
        }
        if (args[0] === "api") {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                databaseId: 9001,
                name: "CI",
                headBranch: "main",
                headSha: "deadbeef11112222",
                status: "completed",
                conclusion: "failure",
                url: "https://github.com/whelp99-code/demo-repo/actions/runs/9001",
                updatedAt: "2026-12-03T09:00:00Z",
              },
            ]),
          };
        }
        if (args[0] === "issue") {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });

    try {
      const r1 = await runGitHubScan(cfg, store, gh, 1_000_000, true);
      expect(r1.enqueued).toBe(2);
      const items = store.listWorkItems({ track: "github" });
      expect(items.length).toBe(2);
      expect(items[0].title).toContain("[CI Failure]");
      expect(items[1].title).toContain("[PR Fix]");

      // Re-scanning same SHA must enqueue 0 duplicates
      const r2 = await runGitHubScan(cfg, store, gh, 1_500_000, true);
      expect(r2.enqueued).toBe(0);

      // Local existing checkout sets preferHide=true on PR/CI fix work
      cfg.github.repos[0].localPath = process.cwd();
      const r3 = await runGitHubScan(cfg, store, gh, 2_000_000, true);
      expect(r3.enqueued).toBe(0); // same dedupeKey already completed/queued
      const newStore = new AutoloopStore(":memory:");
      try {
        const rLocal = await runGitHubScan(cfg, newStore, gh, 2_100_000, true);
        expect(rLocal.enqueued).toBe(2);
        const localItems = newStore.listWorkItems({ track: "github" });
        expect(localItems.every((it) => it.payload.preferHide === true)).toBe(true);
      } finally {
        newStore.close();
      }
    } finally {
      store.close();
    }
  });
});
