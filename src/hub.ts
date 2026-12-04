import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HcAdapter } from "./adapters/hc.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

/**
 * Sync repository Doriterm templates into `~/.config/herdr-core/templates`
 * so live `hc` spawns always run the latest prompt & fallback commands.
 */
export function syncTemplatesToHerdrCore(
  workspaceRoot: string,
  destDir = "/home/jm/.config/herdr-core/templates",
): string[] {
  const srcDir = join(workspaceRoot, "templates");
  if (!existsSync(srcDir)) return [];
  mkdirSync(destDir, { recursive: true, mode: 0o755 });
  const synced: string[] = [];
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".md")) continue;
    copyFileSync(join(srcDir, name), join(destDir, name));
    synced.push(name);
  }
  return synced;
}

export interface HubStatus {
  running: boolean;
  address: string | null;
  state: string | null;
  status: string | null;
}

export async function getHubStatus(config: AutoloopConfig, hc: HcAdapter): Promise<HubStatus> {
  const term = await hc.get(config.hub.sessionName);
  if (!term || term.state === "finished") {
    return {
      running: false,
      address: term?.address ?? null,
      state: term?.state ?? null,
      status: typeof term?.status === "object" && term.status !== null
        ? String((term.status as { state?: string }).state ?? "")
        : (term?.status ?? null),
    };
  }
  const st =
    typeof term.status === "object" && term.status !== null
      ? String((term.status as { state?: string }).state ?? "live")
      : (term.status ?? "live");
  return {
    running: true,
    address: term.address,
    state: term.state ?? null,
    status: st,
  };
}

const HUB_INTRO_PROMPT =
  "You are autoloop-hub, the persistent single entry-point orchestrator in Doriterm (hc) at /home/jm/autoloop. Inspect /home/jm/autoloop/state/latest-status.md when asked and wait for operator instructions. Reply briefly with HUB_READY.";

async function handleHubBootPrompt(
  config: AutoloopConfig,
  hc: HcAdapter,
  term: Awaited<ReturnType<HcAdapter["get"]>>,
): Promise<boolean> {
  const statusObj = term?.status as { kind?: string; msg?: string; state?: string } | string | null | undefined;
  const statusMsg = typeof statusObj === "object" && statusObj !== null ? (statusObj.msg ?? "") : "";
  const isBlocked = typeof statusObj === "object" && statusObj !== null && statusObj.state === "blocked";
  if (!isBlocked) return false;

  if (statusMsg.includes("Init-deep")) {
    const screen = await hc.read(config.hub.sessionName, 40);
    if (screen.text.includes("Never in this project")) {
      await hc.keys(config.hub.sessionName, "down", "down", "enter");
    } else if (screen.text.includes("Skip this time")) {
      await hc.keys(config.hub.sessionName, "down", "enter");
    } else {
      return false;
    }
    await new Promise((r) => setTimeout(r, 1500));
    const postClear = await hc.read(config.hub.sessionName, 30);
    if (!postClear.text.includes("HUB_READY")) {
      await hc.send(config.hub.sessionName, HUB_INTRO_PROMPT);
    }
    return true;
  }

  if (statusObj?.kind === "permission" && statusMsg.includes("trust this folder")) {
    const screen = await hc.read(config.hub.sessionName, 40);
    if (screen.text.includes(config.hub.cwd) && screen.text.includes("Yes, I trust this folder")) {
      await hc.keys(config.hub.sessionName, "down", "enter");
      await new Promise((r) => setTimeout(r, 2500));
      await hc.send(config.hub.sessionName, HUB_INTRO_PROMPT);
      return true;
    }
  }
  return false;
}

export async function ensureHubSession(
  config: AutoloopConfig,
  hc: HcAdapter,
  store?: AutoloopStore,
  now = Date.now(),
): Promise<{ ensured: boolean; started: boolean; address: string | null; error?: string }> {
  if (!config.hub.enabled) {
    return { ensured: false, started: false, address: null };
  }

  syncTemplatesToHerdrCore(config.workspaceRoot);

  const ping = await hc.ping();
  if (!ping.ok) {
    return { ensured: false, started: false, address: null, error: ping.error ?? "hc unreachable" };
  }

  const existing = await hc.get(config.hub.sessionName);
  if (existing && existing.state !== "finished") {
    await handleHubBootPrompt(config, hc, existing);
    return { ensured: true, started: false, address: existing.address };
  }

  if (existing && existing.state === "finished") {
    await hc.remove(config.hub.sessionName);
  }

  const res = await hc.runBg({
    name: config.hub.sessionName,
    cwd: config.hub.cwd,
    commandOrTemplate: config.hub.template,
    taskArgs: [HUB_INTRO_PROMPT],
    outliveParent: true,
    keep: true,
  });

  if (!res.ok) {
    store?.audit("hub.ensure_failed", config.hub.sessionName, { stderr: res.stderr, stdout: res.stdout }, now);
    return { ensured: false, started: false, address: null, error: res.stderr || res.stdout };
  }

  // Poll bounded startup window so OmO balance probe + Init-deep / Claude trust prompts settle cleanly
  let resolvedAddr = res.address;
  const bootStart = Date.now();
  const deadline = bootStart + 25_000;
  let handledPrompt = false;
  while (Date.now() < deadline) {
    const cur = await hc.get(config.hub.sessionName);
    if (cur?.address) resolvedAddr = cur.address;
    if (!cur || !cur.pid) break;
    if (await handleHubBootPrompt(config, hc, cur)) {
      handledPrompt = true;
      break;
    }
    const stObj = cur.status as { state?: string; app?: string } | string | null | undefined;
    const stState = typeof stObj === "object" && stObj !== null ? stObj.state : stObj;
    const stApp = typeof stObj === "object" && stObj !== null ? stObj.app : undefined;
    if (stState === "idle" && (stApp !== "omo" || Date.now() - bootStart >= 19_000)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  if (!handledPrompt) {
    const screen = await hc.read(config.hub.sessionName, 30);
    const stCur = await hc.get(config.hub.sessionName);
    const stObj = stCur?.status as { state?: string } | string | null | undefined;
    const stState = typeof stObj === "object" && stObj !== null ? stObj.state : stObj;
    if (stState === "idle" && !screen.text.includes("HUB_READY")) {
      await hc.send(config.hub.sessionName, HUB_INTRO_PROMPT);
    }
  }

  store?.audit("hub.started", config.hub.sessionName, { address: resolvedAddr }, now);
  return { ensured: true, started: true, address: resolvedAddr };
}
