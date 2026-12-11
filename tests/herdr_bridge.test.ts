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

  test("resolves drifted pane ID by cwd fallback and matches display_agent metadata", async () => {
    const cfg = loadConfig();
    const adapter = new HerdrBridgeAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pane" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              result: {
                panes: [
                  {
                    pane_id: "w14:p4",
                    workspace_id: "w14",
                    tab_id: "w14:t4",
                    cwd: "/home/jm/.omo/omonyang",
                    agent: "pi",
                    agent_status: "idle",
                    display_agent: "오모냥",
                  },
                ],
              },
            }),
          };
        }
        if (args[0] === "pane" && args[1] === "process-info") {
          const pane = args[3];
          if (pane === "w14:p2") {
            return { exitCode: 1, stderr: "pane not found", stdout: "" };
          }
          if (pane === "w14:p4") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                result: {
                  process_info: {
                    pane_id: "w14:p4",
                    foreground_processes: [
                      {
                        pid: 4705,
                        name: "bun",
                        cmdline: "bun cli.js --session /home/jm/.omo/omonyang",
                        cwd: "/home/jm/.omo/omonyang",
                      },
                    ],
                  },
                },
              }),
            };
          }
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });

    const resolved = await adapter.checkPaneProcess("w14:p2", "오모냥", { cwd: "/home/jm/.omo/omonyang" });
    expect(resolved.healthy).toBe(true);
    expect(resolved.resolvedPaneId).toBe("w14:p4");
    expect(resolved.detail).toContain("resolved from w14:p2");
  });
});
