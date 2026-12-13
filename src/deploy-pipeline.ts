import { appendRawRecord } from "./knowledge.ts";
import type { AutoloopStore } from "./store.ts";
import { findRepoConfig } from "./tracks/github.ts";
import type { AutoloopConfig, WorkItem } from "./types.ts";

/** Services permitted for Rollback-First local maintenance apply when explicitly approved (WORKFLOW.md). */
export const APPROVED_LOCAL_DEPLOY_SERVICES: Readonly<Record<string, { unit: string; healthUrl?: string }>> = {
  "autoloop-bridge": { unit: "autoloop-bridge.service" },
  "second-brain-web": { unit: "second-brain-web.service", healthUrl: "http://127.0.0.1:8765/ready" },
  "jarvis-dashboard": { unit: "jm-jarvis-dashboard.service", healthUrl: "http://127.0.0.1:4173/health" },
};

export interface RollbackFirstDeploySpec {
  service: string;
  repo?: string | null;
  cwd?: string | null;
  approved?: boolean;
  priority?: number;
  now?: number;
}

export interface RollbackFirstDeployCreated {
  deployId: string;
  approved: boolean;
  parent: WorkItem;
  stages: {
    snapshot: WorkItem;
    verify: WorkItem;
    apply: WorkItem;
    postVerify: WorkItem;
  };
}

/**
 * Create a 4-stage Rollback-First deployment & verification DAG (WORKFLOW.md):
 * 1. Snapshot (pre-deploy commit/symlink/systemd state)
 * 2. Isolated verify (run configured testCommand)
 * 3. Atomic apply (dry-run by default; executes restart ONLY when approved=true AND service is allowlisted)
 * 4. Post-verify (HTTP /health·/ready + systemd active check with rollback instructions)
 */
export function createRollbackFirstDeployPipeline(
  config: AutoloopConfig,
  store: AutoloopStore,
  spec: RollbackFirstDeploySpec,
): RollbackFirstDeployCreated {
  const now = spec.now ?? Date.now();
  const svcCfg = APPROVED_LOCAL_DEPLOY_SERVICES[spec.service];
  const approved = Boolean(spec.approved && svcCfg);
  const repoCfg = findRepoConfig(config, spec.repo ?? null);
  const cwd = spec.cwd ?? repoCfg?.localPath ?? config.workspaceRoot;
  const deployId = `dep_${crypto.randomUUID().slice(0, 10)}`;
  const priority = spec.priority ?? 86;
  const unitName = svcCfg?.unit ?? `${spec.service}.service`;
  const healthUrl = svcCfg?.healthUrl ?? "";

  const parent = store.enqueueWorkItem(
    {
      dedupeKey: `deploy:${deployId}`,
      track: "goal",
      kind: "goal",
      source: "deploy_pipeline",
      repo: spec.repo ?? null,
      targetRef: deployId,
      title: `[Deploy ${approved ? "Apply" : "Dry-Run"}] ${spec.service} (${deployId})`,
      description: `Rollback-First 4-stage pipeline for ${spec.service} (approved=${approved}, unit=${unitName}).`,
      payload: {
        deployId,
        service: spec.service,
        unit: unitName,
        approved,
        healthUrl,
        goalText: `Rollback-First deploy pipeline for ${spec.service}`,
      },
      priority,
      initialState: "verifying",
    },
    now,
  ).item;

  const snapshot = store.enqueueWorkItem(
    {
      dedupeKey: `deploy_stage:${deployId}:1_snapshot`,
      track: "goal",
      kind: "goal_step",
      source: "deploy_pipeline",
      repo: spec.repo ?? null,
      targetRef: `${deployId}#snapshot`,
      title: `[Deploy 1/4 · snapshot] Capture pre-deploy state for ${spec.service}`,
      description: `Capture git HEAD SHA and systemd unit status for ${unitName} before any change.`,
      payload: {
        deployId,
        role: "research",
        cwd,
        shellCommand: `git rev-parse HEAD 2>/dev/null || true; systemctl --user show ${unitName} -p ActiveState -p SubState -p MainPID 2>/dev/null || true`,
        preferHide: false,
      },
      priority,
      parentItemId: parent.id,
      dependsOn: [],
      stepIndex: 1,
      initialState: "queued",
    },
    now,
  ).item;

  const verify = store.enqueueWorkItem(
    {
      dedupeKey: `deploy_stage:${deployId}:2_verify`,
      track: "goal",
      kind: "goal_step",
      source: "deploy_pipeline",
      repo: spec.repo ?? null,
      targetRef: `${deployId}#verify`,
      title: `[Deploy 2/4 · verify] Run isolated verification for ${spec.service}`,
      description: `Run repo verification gate before applying ${spec.service}.`,
      payload: {
        deployId,
        role: "verify",
        cwd,
        shellCommand: repoCfg?.testCommand || "git status --short",
        preferHide: false,
      },
      priority: priority - 1,
      parentItemId: parent.id,
      dependsOn: [snapshot.id],
      stepIndex: 2,
      initialState: "queued",
    },
    now,
  ).item;

  const applyCmd = approved
    ? `systemctl --user restart ${unitName} && sleep 2 && systemctl --user is-active ${unitName}`
    : `echo "DRY_RUN: would restart ${unitName} (pass --approved for allowlisted local services only)"`;

  const apply = store.enqueueWorkItem(
    {
      dedupeKey: `deploy_stage:${deployId}:3_apply`,
      track: "goal",
      kind: "goal_step",
      source: "deploy_pipeline",
      repo: spec.repo ?? null,
      targetRef: `${deployId}#apply`,
      title: `[Deploy 3/4 · ${approved ? "apply" : "dry-run"}] ${approved ? "Restart" : "Preview"} ${unitName}`,
      description: approved
        ? `Restart allowlisted local service ${unitName} after passing isolated verification.`
        : `Dry-run preview only (not approved or service not allowlisted).`,
      payload: {
        deployId,
        role: "implement",
        cwd,
        shellCommand: applyCmd,
        preferHide: false,
      },
      priority: priority - 2,
      parentItemId: parent.id,
      dependsOn: [snapshot.id, verify.id],
      stepIndex: 3,
      initialState: "queued",
    },
    now,
  ).item;

  const postCmd = healthUrl
    ? `systemctl --user is-active ${unitName} && curl -sf --max-time 5 "${healthUrl}" >/dev/null && echo "POST_VERIFY_OK ${unitName} ${healthUrl}"`
    : `systemctl --user is-active ${unitName} && echo "POST_VERIFY_OK ${unitName}"`;

  const postVerify = store.enqueueWorkItem(
    {
      dedupeKey: `deploy_stage:${deployId}:4_post_verify`,
      track: "goal",
      kind: "goal_step",
      source: "deploy_pipeline",
      repo: spec.repo ?? null,
      targetRef: `${deployId}#post-verify`,
      title: `[Deploy 4/4 · post-verify] Confirm live health for ${spec.service}`,
      description: `Confirm ${unitName} is active and health endpoint responds 200; rollback using Stage 1 snapshot on failure.`,
      payload: {
        deployId,
        role: "verify",
        cwd,
        shellCommand: postCmd,
        preferHide: false,
      },
      priority: priority - 3,
      parentItemId: parent.id,
      dependsOn: [snapshot.id, verify.id, apply.id],
      stepIndex: 4,
      initialState: "queued",
    },
    now,
  ).item;

  appendRawRecord(
    config,
    store,
    {
      itemId: parent.id,
      track: "goal",
      eventKind: "deploy_pipeline.created",
      payload: { deployId, service: spec.service, unit: unitName, approved },
    },
    now,
  );

  return {
    deployId,
    approved,
    parent,
    stages: { snapshot, verify, apply, postVerify },
  };
}
