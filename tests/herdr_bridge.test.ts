import { describe, expect, test } from "bun:test";
import { HerdrBridgeAdapter } from "../src/adapters/herdr.ts";
import { loadConfig } from "../src/config.ts";

describe("Ovis / herdr bridge adapter", () => {
  test("detects active bot process vs bare shell and enforces safe send confirmation", async () => {
    const cfg = loadConfig();
    const sentCommands: string[][] = [];

    const adapter = new HerdrBridgeAdapter(cfg, {
      async exec(args) {
        sentCommands.push(args);
        if (args[0] === "pane" && args[1] === "process-info") {
          const pane = args[3];
          if (pane === "wW:p1") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                result: {
                  process_info: {
                    pane_id: "wW:p1",
                    foreground_processes: [
                      { pid: 101, name: "bun", cmdline: "bun cli.js --name dori", argv: ["--name", "dori"] },
                    ],
                  },
                },
              }),
            };
          }
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              result: {
                process_info: {
                  pane_id: pane,
                  foreground_processes: [{ pid: 102, name: "bash", cmdline: "bash" }],
                },
              },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: "ok" };
      },
    });

    const dori = await adapter.checkPaneProcess("wW:p1", "dori");
    expect(dori.healthy).toBe(true);
    expect(dori.detail).toContain("active");

    const dead = await adapter.checkPaneProcess("wG:p1", "dinobot");
    expect(dead.healthy).toBe(false);
    expect(dead.detail).toContain("bare shell");

    const unsafe = await adapter.sendTextSafe("wG:p1", "hello");
    expect(unsafe.ok).toBe(false);
    expect(unsafe.detail).toContain("confirm=true");

    const safe = await adapter.sendTextSafe("wG:p1", "status check", { confirm: true });
    expect(safe.ok).toBe(true);
    expect(sentCommands.some((c) => c[0] === "pane" && c[1] === "send-text")).toBe(true);
    expect(sentCommands.some((c) => c[0] === "pane" && c[1] === "send-keys" && c[3] === "Enter")).toBe(true);
  });

  test("handles missing cmdline or name in foreground process metadata without crashing", async () => {
    const cfg = loadConfig();
    const adapter = new HerdrBridgeAdapter(cfg, {
      async exec() {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            result: {
              process_info: {
                pane_id: "w14:p2",
                foreground_processes: [
                  { pid: 201 },
                  { pid: 202, argv: ["bun", "run", "omonyang"] },
                ],
              },
            },
          }),
        };
      },
    });

    const matchByArgv = await adapter.checkPaneProcess("w14:p2", "omonyang");
    expect(matchByArgv.healthy).toBe(true);
    expect(matchByArgv.detail).toContain("unknown");

    const miss = await adapter.checkPaneProcess("w14:p2", "nonexistent");
    expect(miss.healthy).toBe(false);
    expect(miss.detail).toContain("running 'unknown'");
  });
});
