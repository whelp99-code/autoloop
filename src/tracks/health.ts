import type { SystemdHealthAdapter } from "../adapters/systemd.ts";
import type { AutoloopStore } from "../store.ts";
import type { AutoloopConfig, HealthTargetState } from "../types.ts";

export interface HealthScanResult {
  probed: number;
  unhealthy: number;
  recoveriesAttempted: number;
  recoveriesSucceeded: number;
  escalatedIncidents: number;
}

export async function runHealthSweep(
  config: AutoloopConfig,
  store: AutoloopStore,
  healthAdapter: SystemdHealthAdapter,
  now = Date.now(),
): Promise<HealthScanResult> {
  if (!config.health.enabled) {
    return {
      probed: 0,
      unhealthy: 0,
      recoveriesAttempted: 0,
      recoveriesSucceeded: 0,
      escalatedIncidents: 0,
    };
  }

  let probed = 0;
  let unhealthy = 0;
  let recoveriesAttempted = 0;
  let recoveriesSucceeded = 0;
  let escalatedIncidents = 0;

  const windowMs = config.health.restartBudgetWindowSeconds * 1000;
  const cooldownMs = config.health.cooldownSeconds * 1000;

  for (const target of config.health.targets) {
    probed++;
    const probe = await healthAdapter.probeTarget(target, config.health.disableGlobalSentinel);
    const prev = store.getHealthTarget(target.id);
    const prunedRestarts = (prev?.restartTimestamps ?? []).filter((ts) => now - ts <= windowMs);

    if (probe.suppressed) {
      const next: HealthTargetState = {
        targetId: target.id,
        lastStatus: "suppressed",
        consecutiveFailures: 0,
        lastCheckedAt: now,
        lastDetail: `suppressed by sentinel (${probe.detail})`,
        restartTimestamps: prunedRestarts,
        cooldownUntil: prev?.cooldownUntil ?? 0,
        lastRecoveryAction: prev?.lastRecoveryAction ?? null,
      };
      store.saveHealthTarget(next, null);
      continue;
    }

    if (probe.healthy) {
      const next: HealthTargetState = {
        targetId: target.id,
        lastStatus: "healthy",
        consecutiveFailures: 0,
        lastCheckedAt: now,
        lastDetail: probe.detail,
        restartTimestamps: prunedRestarts,
        cooldownUntil: prev?.cooldownUntil ?? 0,
        lastRecoveryAction: prev?.lastRecoveryAction ?? null,
      };
      store.saveHealthTarget(next, null);
      continue;
    }

    unhealthy++;
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    let actionTaken: string | null = null;
    let cooldownUntil = prev?.cooldownUntil ?? 0;

    // Treat systemd active=activating (auto-restart) conservatively, wait threshold checks
    const shouldRecover =
      target.autoRestart &&
      consecutiveFailures >= config.health.consecutiveFailuresBeforeRecover &&
      now >= cooldownUntil &&
      prunedRestarts.length < config.health.maxRestartsInWindow;

    if (shouldRecover) {
      const unitToRestart =
        target.unit ?? (target.kind === "hc_core" ? "doriface-host.service" : undefined);
      if (unitToRestart) {
        recoveriesAttempted++;
        const rec = await healthAdapter.restartUnit(unitToRestart);
        prunedRestarts.push(now);
        cooldownUntil = now + cooldownMs;
        actionTaken = rec.detail;
        if (rec.ok) recoveriesSucceeded++;
      }
    } else if (
      consecutiveFailures >= config.health.consecutiveFailuresBeforeRecover &&
      (!target.autoRestart || prunedRestarts.length >= config.health.maxRestartsInWindow)
    ) {
      const bucket = Math.floor(now / (30 * 60 * 1000));
      const enq = store.enqueueWorkItem(
        {
          dedupeKey: `health:incident:${target.id}:${bucket}`,
          track: "health",
          kind: "health_incident",
          source: "health_sweep",
          targetRef: target.id,
          title: `[Health Incident] ${target.id} unhealthy (${probe.detail})`,
          description: [
            `Target: ${target.id} (owner=${target.owner}, autoRestart=${target.autoRestart})`,
            `Consecutive failures: ${consecutiveFailures}`,
            `Restarts in last ${config.health.restartBudgetWindowSeconds}s: ${prunedRestarts.length}/${config.health.maxRestartsInWindow}`,
            `Probe detail: ${probe.detail}`,
            "Diagnose logs cleanly via journalctl --user without triggering unsafe restart storms.",
          ].join("\n"),
          payload: {
            targetId: target.id,
            unit: target.unit ?? null,
            owner: target.owner,
            consecutiveFailures,
            restartsInWindow: prunedRestarts.length,
            detail: probe.detail,
          },
          priority: 95,
        },
        now,
      );
      if (enq.created) {
        escalatedIncidents++;
        actionTaken = `escalated work item ${enq.item.id}`;
      }
    }

    const next: HealthTargetState = {
      targetId: target.id,
      lastStatus: consecutiveFailures >= config.health.consecutiveFailuresBeforeRecover ? "down" : "degraded",
      consecutiveFailures,
      lastCheckedAt: now,
      lastDetail: probe.detail,
      restartTimestamps: prunedRestarts,
      cooldownUntil,
      lastRecoveryAction: actionTaken ?? prev?.lastRecoveryAction ?? null,
    };
    store.saveHealthTarget(next, actionTaken);
  }

  return {
    probed,
    unhealthy,
    recoveriesAttempted,
    recoveriesSucceeded,
    escalatedIncidents,
  };
}
