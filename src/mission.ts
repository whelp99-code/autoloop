import { appendRawRecord } from "./knowledge.ts";
import type { AutoloopStore } from "./store.ts";
import { findRepoConfig } from "./tracks/github.ts";
import type { AutoloopConfig, WorkItem } from "./types.ts";

export interface HeadlessMissionSpec {
  title: string;
  goal: string;
  repo?: string | null;
  cwd?: string | null;
  destination?: string | null;
  acceptanceCriteria?: string[];
  priority?: number;
  now?: number;
}

export interface HeadlessMissionCreated {
  missionId: string;
  parent: WorkItem;
  nodes: {
    implement: WorkItem;
    review: WorkItem;
    verify: WorkItem;
  };
}

/**
 * Native Headless Mission Engine (Option-2 GAP-014 bridge):
 * Creates a deterministic 3-stage mission DAG (`implement` -> `review` -> `verify`)
 * completely inside autoloop's SQLite ledger so 24h missions run at `clients 0`
 * without requiring Hide's Electron/browser renderer.
 */
export function createHeadlessMission(
  config: AutoloopConfig,
  store: AutoloopStore,
  spec: HeadlessMissionSpec,
): HeadlessMissionCreated {
  const now = spec.now ?? Date.now();
  const repoCfg = findRepoConfig(config, spec.repo ?? null);
  const resolvedCwd = spec.cwd ?? repoCfg?.localPath ?? config.workspaceRoot;
  const destination = spec.destination ?? repoCfg?.defaultBranch ?? "main";
  const criteria = (spec.acceptanceCriteria ?? []).filter((c) => c.trim().length > 0);
  const criteriaBlock =
    criteria.length > 0
      ? `Acceptance Criteria:\n${criteria.map((c, idx) => `${idx + 1}. ${c}`).join("\n")}`
      : "Acceptance Criteria: Minimal clean change, tests pass, zero unauthorized push/merge.";

  const missionId = `msn_${crypto.randomUUID().slice(0, 10)}`;
  const priority = spec.priority ?? 88;

  const parent = store.enqueueWorkItem(
    {
      dedupeKey: `mission:${missionId}`,
      track: "goal",
      kind: "goal",
      source: "headless_mission",
      repo: spec.repo ?? null,
      targetRef: missionId,
      title: `[Mission] ${spec.title.slice(0, 80)}`,
      description: `${spec.goal}\n\nDestination: ${destination}\n${criteriaBlock}`,
      payload: {
        missionId,
        headlessMission: true,
        destination,
        acceptanceCriteria: criteria,
        goalText: spec.goal,
      },
      priority,
      initialState: "verifying",
    },
    now,
  ).item;

  const implNode = store.enqueueWorkItem(
    {
      dedupeKey: `mission_node:${missionId}:implement`,
      track: "goal",
      kind: "goal_step",
      source: "headless_mission",
      repo: spec.repo ?? null,
      targetRef: `${missionId}#implement`,
      title: `[Mission 1/3 · implement] ${spec.title.slice(0, 70)}`,
      description: [
        `Headless Mission ${missionId} — Stage 1 (Implement) targeting destination '${destination}'.`,
        spec.goal,
        criteriaBlock,
        "Work in an isolated worktree; never force-push or merge directly.",
      ].join("\n\n"),
      payload: {
        missionId,
        headlessMission: true,
        role: "implement",
        prompt: `${spec.goal}\n\n${criteriaBlock}`,
        goalText: spec.goal,
        cwd: resolvedCwd,
        destination,
        preferHide: Boolean(repoCfg?.localPath),
      },
      priority,
      parentItemId: parent.id,
      dependsOn: [],
      stepIndex: 1,
      initialState: "queued",
    },
    now,
  ).item;

  const reviewNode = store.enqueueWorkItem(
    {
      dedupeKey: `mission_node:${missionId}:review`,
      track: "goal",
      kind: "goal_step",
      source: "headless_mission",
      repo: spec.repo ?? null,
      targetRef: `${missionId}#review`,
      title: `[Mission 2/3 · review] Independent diff review for ${spec.title.slice(0, 55)}`,
      description: [
        `Headless Mission ${missionId} — Stage 2 (Independent Review).`,
        "Inspect the implementation output and git diff against the acceptance criteria.",
        criteriaBlock,
        "Emit AUTOLOOP_VERIFY: PASS or BLOCK with concise findings.",
      ].join("\n\n"),
      payload: {
        missionId,
        headlessMission: true,
        role: "research",
        prompt: `Review the implementation from Stage 1 against:\n${criteriaBlock}\nCheck for regressions, scope creep, and secrets. End with AUTOLOOP_VERIFY: PASS or BLOCK.`,
        goalText: spec.goal,
        cwd: resolvedCwd,
        destination,
        preferHide: false,
      },
      priority: priority - 1,
      parentItemId: parent.id,
      dependsOn: [implNode.id],
      stepIndex: 2,
      initialState: "queued",
    },
    now,
  ).item;

  const verifyNode = store.enqueueWorkItem(
    {
      dedupeKey: `mission_node:${missionId}:verify`,
      track: "goal",
      kind: "goal_step",
      source: "headless_mission",
      repo: spec.repo ?? null,
      targetRef: `${missionId}#verify`,
      title: `[Mission 3/3 · verify] Verification & evidence synthesis for ${spec.title.slice(0, 50)}`,
      description: [
        `Headless Mission ${missionId} — Stage 3 (Verify & Synthesize).`,
        repoCfg?.testCommand ? `Run configured verification: ${repoCfg.testCommand}` : "Run relevant tests/checks.",
        criteriaBlock,
      ].join("\n\n"),
      payload: {
        missionId,
        headlessMission: true,
        role: "verify",
        prompt: `Verify all checks and summarize concrete pass/fail evidence for mission ${missionId}.\n${criteriaBlock}`,
        goalText: spec.goal,
        cwd: resolvedCwd,
        destination,
        shellCommand: repoCfg?.testCommand || null,
        preferHide: false,
      },
      priority: priority - 2,
      parentItemId: parent.id,
      dependsOn: [implNode.id, reviewNode.id],
      stepIndex: 3,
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
      eventKind: "mission.created",
      payload: {
        missionId,
        destination,
        criteria,
        nodes: [implNode.id, reviewNode.id, verifyNode.id],
      },
    },
    now,
  );

  return {
    missionId,
    parent,
    nodes: { implement: implNode, review: reviewNode, verify: verifyNode },
  };
}

export function listHeadlessMissions(store: AutoloopStore, limit = 20): Array<{
  missionId: string;
  workItemId: string;
  title: string;
  state: string;
  repo: string | null;
  stepsCompleted: number;
  stepsTotal: number;
  evidencePath: string | null;
}> {
  const goals = store.listWorkItems({ track: "goal", limit: 200 });
  return goals
    .filter((g) => g.kind === "goal" && g.source === "headless_mission")
    .slice(0, limit)
    .map((g) => {
      const children = store.listChildren(g.id);
      return {
        missionId: typeof g.payload.missionId === "string" ? g.payload.missionId : g.targetRef ?? g.id,
        workItemId: g.id,
        title: g.title,
        state: g.state,
        repo: g.repo,
        stepsCompleted: children.filter((c) => c.state === "completed").length,
        stepsTotal: children.length,
        evidencePath: g.evidencePath,
      };
    });
}
