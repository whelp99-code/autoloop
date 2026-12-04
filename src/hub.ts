import type { HcAdapter } from "./adapters/hc.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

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

export async function ensureHubSession(
  config: AutoloopConfig,
  hc: HcAdapter,
  store?: AutoloopStore,
  now = Date.now(),
): Promise<{ ensured: boolean; started: boolean; address: string | null; error?: string }> {
  if (!config.hub.enabled) {
    return { ensured: false, started: false, address: null };
  }

  const ping = await hc.ping();
  if (!ping.ok) {
    return { ensured: false, started: false, address: null, error: ping.error ?? "hc unreachable" };
  }

  const existing = await hc.get(config.hub.sessionName);
  if (existing && existing.state !== "finished") {
    return { ensured: true, started: false, address: existing.address };
  }

  if (existing && existing.state === "finished") {
    await hc.remove(config.hub.sessionName);
  }

  const introPrompt =
    "You are autoloop-hub, the persistent single entry-point orchestrator in Doriterm (hc) at /home/jm/autoloop. Inspect /home/jm/autoloop/state/latest-status.md when asked and wait for operator instructions. Reply briefly with HUB_READY.";

  const res = await hc.runBg({
    name: config.hub.sessionName,
    cwd: config.hub.cwd,
    commandOrTemplate: config.hub.template,
    taskArgs: [introPrompt],
    outliveParent: true,
    keep: true,
  });

  if (!res.ok) {
    store?.audit("hub.ensure_failed", config.hub.sessionName, { stderr: res.stderr, stdout: res.stdout }, now);
    return { ensured: false, started: false, address: null, error: res.stderr || res.stdout };
  }

  // Handle first-boot interactive prompts cleanly (OmO Init-deep or Claude folder trust)
  await new Promise((r) => setTimeout(r, 2000));
  const afterLaunch = await hc.get(config.hub.sessionName);
  const statusObj = afterLaunch?.status as { kind?: string; msg?: string; state?: string } | string | null | undefined;
  const statusMsg = typeof statusObj === "object" && statusObj !== null ? (statusObj.msg ?? "") : "";
  const isBlocked = typeof statusObj === "object" && statusObj !== null && statusObj.state === "blocked";

  if (isBlocked && statusMsg.includes("Init-deep")) {
    const screen = await hc.read(config.hub.sessionName, 40);
    if (screen.text.includes("Skip this time")) {
      await hc.keys(config.hub.sessionName, "down", "enter");
      await new Promise((r) => setTimeout(r, 2000));
      const postClear = await hc.read(config.hub.sessionName, 30);
      if (!postClear.text.includes("HUB_READY")) {
        await hc.send(config.hub.sessionName, introPrompt);
      }
    }
  } else if (isBlocked && statusObj?.kind === "permission" && statusMsg.includes("trust this folder")) {
    const screen = await hc.read(config.hub.sessionName, 40);
    if (screen.text.includes(config.hub.cwd) && screen.text.includes("Yes, I trust this folder")) {
      await hc.keys(config.hub.sessionName, "down", "enter");
      await new Promise((r) => setTimeout(r, 2500));
      await hc.send(config.hub.sessionName, introPrompt);
    }
  }

  store?.audit("hub.started", config.hub.sessionName, { address: res.address }, now);
  return { ensured: true, started: true, address: res.address };
}
