import { describe, expect, test } from "bun:test";
import { HideAdapter, redactHideSecrets } from "../src/adapters/hide.ts";
import { loadConfig } from "../src/config.ts";
import { recordBridgeRuntimeGaps, renderImprovementsMarkdown, seedInitialGaps } from "../src/improvements.ts";
import { AutoloopStore } from "../src/store.ts";

describe("Hide adapter & Improvement gap tracker", () => {
  test("redacts tokens and handles access_not_connected without failing bridge", async () => {
    expect(redactHideSecrets("http://127.0.0.1:42561/#token=secret123")).toBe(
      "http://127.0.0.1:42561/#token=<REDACTED>",
    );

    const cfg = loadConfig();
    const hide = new HideAdapter(cfg, {
      async exec(args) {
        if (args[0] === "status" && args[1] === "--json") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ running: true, pid: 1234, port: 42561, url: "http://127.0.0.1:42561/#token=abc" }),
          };
        }
        if (args[0] === "status") {
          return { exitCode: 0, stderr: "", stdout: "Hide is running pid 1234 port 42561 idle 600s remaining" };
        }
        if (args[0] === "access" && args[1] === "status") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: false, error: { code: "access_not_connected", message: "Run hide access request" } }),
          };
        }
        if (args[0] === "ps") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { agents: [] } }) };
        }
        return { exitCode: 1, stderr: "", stdout: "" };
      },
    });

    const snap = await hide.snapshot();
    expect(snap.running).toBe(true);
    expect(snap.accessState).toBe("not_connected");

    const store = new AutoloopStore(":memory:");
    try {
      seedInitialGaps(store, 1000);
      recordBridgeRuntimeGaps(store, snap, true, 2000);
      const gaps = store.listGaps();
      expect(gaps.length).toBeGreaterThanOrEqual(7);
      const md = renderImprovementsMarkdown(store);
      expect(md).toContain("GAP-001");
      expect(md).toContain("Option 2 Requirement");
    } finally {
      store.close();
    }
  });
});
