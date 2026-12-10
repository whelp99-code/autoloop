import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { HideAdapter } from "../adapters/hide.ts";
import { runAiCliPrompt, stripOmoBalanceBanner } from "../ai.ts";
import {
  appendRawRecord,
  buildKnowledgeContextSnippet,
  distillKnowledgeFromItem,
  maybeSyncKnowledgeToHideMemory,
  truncateExcerpt,
} from "../knowledge.ts";
import type { AutoloopStore } from "../store.ts";
import type { AutoloopConfig, WorkItem } from "../types.ts";

export interface PlannedStepSpec {
  role: "research" | "implement" | "verify";
  title: string;
  prompt: string;
  repo?: string | null;
  cwd?: string | null;
  shellCommand?: string | null;
  dependsOnSteps?: number[];
}

export interface GoalPlannerRunner {
  plan(prompt: string, cwd: string): Promise<{ ok: boolean; output: string }>;
}

export function extractPlannedStepsFromText(
  rawText: string,
  goalText: string,
  defaultRepo: string | null,
  defaultCwd: string | null,
): PlannedStepSpec[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(rawText);
  const candidate = (fenced ? fenced[1] : rawText).trim();

  let parsed: unknown = null;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i];
    if (ch !== "{" && ch !== "[") continue;
    const endIdx = candidate.lastIndexOf(ch === "{" ? "}" : "]");
    if (endIdx <= i) continue;
    try {
      const attempt = JSON.parse(candidate.slice(i, endIdx + 1)) as unknown;
      if (
        Array.isArray(attempt) ||
        (attempt && typeof attempt === "object" && Array.isArray((attempt as { steps?: unknown }).steps))
      ) {
        parsed = attempt;
        break;
      }
    } catch {
      // keep scanning past leading CLI/router log lines containing braces
    }
  }

  const rawSteps = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { steps?: unknown }).steps)
      ? (parsed as { steps: unknown[] }).steps
      : null;

  if (rawSteps && rawSteps.length > 0) {
    const cleaned: PlannedStepSpec[] = [];
    for (const s of rawSteps.slice(0, 5)) {
      if (!s || typeof s !== "object") continue;
      const obj = s as Record<string, unknown>;
      const roleRaw = String(obj.role ?? "research").toLowerCase();
      const role: PlannedStepSpec["role"] =
        roleRaw === "implement" || roleRaw === "verify" ? roleRaw : "research";
      const title = String(obj.title ?? "").trim();
      const prompt = String(obj.prompt ?? "").trim();
      if (!title || !prompt) continue;
      const deps = Array.isArray(obj.dependsOnSteps)
        ? obj.dependsOnSteps.filter((n): n is number => typeof n === "number" && n >= 0 && n < cleaned.length)
        : [];
      cleaned.push({
        role,
        title: title.slice(0, 100),
        prompt,
        repo: typeof obj.repo === "string" && obj.repo ? obj.repo : defaultRepo,
        cwd: typeof obj.cwd === "string" && obj.cwd ? obj.cwd : defaultCwd,
        shellCommand: typeof obj.shellCommand === "string" && obj.shellCommand ? obj.shellCommand : null,
        dependsOnSteps: deps,
      });
    }
    if (cleaned.length > 0) return cleaned;
  }

  // Fallback safe decomposition when AI output was unavailable or unparseable
  return [
    {
      role: "research",
      title: `Investigate context for: ${goalText.slice(0, 60)}`,
      prompt: `Inspect relevant files/services for the user goal below without breaking live bots. Produce findings cleanly.\n\nGoal: ${goalText}`,
      repo: defaultRepo,
      cwd: defaultCwd,
      dependsOnSteps: [],
    },
    {
      role: "implement",
      title: `Execute core work for: ${goalText.slice(0, 60)}`,
      prompt: `Using findings from step 0, carry out the goal safely (isolated worktree if code repo; no unauthorized force-push/merge).\n\nGoal: ${goalText}`,
      repo: defaultRepo,
      cwd: defaultCwd,
      dependsOnSteps: [0],
    },
    {
      role: "verify",
      title: `Verify checks & summarize evidence for: ${goalText.slice(0, 55)}`,
      prompt: `Independently verify outputs, tests, and evidence for the user goal, and return concrete verification facts.\n\nGoal: ${goalText}`,
      repo: defaultRepo,
      cwd: defaultCwd,
      dependsOnSteps: [1],
    },
  ];
}

function inferRepoForCwd(config: AutoloopConfig, cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const normalized = cwd.replace(/\/+$/, "");
  const matched = config.github.repos.find((r) => r.localPath && r.localPath.replace(/\/+$/, "") === normalized);
  return matched?.repo ?? null;
}

export async function submitNaturalGoal(
  config: AutoloopConfig,
  store: AutoloopStore,
  goalText: string,
  options?: {
    title?: string;
    repo?: string | null;
    cwd?: string | null;
    source?: string;
    priority?: number;
    inboxPath?: string | null;
    doneDir?: string | null;
    blockedDir?: string | null;
    skipAiPlanner?: boolean;
    planner?: GoalPlannerRunner;
    now?: number;
  },
): Promise<{ parent: WorkItem; steps: WorkItem[]; usedAiPlanner: boolean }> {
  const now = options?.now ?? Date.now();
  const knowledgeSnippet = buildKnowledgeContextSnippet(store, goalText, 4);
  const title = options?.title?.trim() || goalText.split("\n")[0].slice(0, 80);

  const plannerPrompt = [
    "Decompose the user goal into 2 to 5 concrete, parallelizable autonomous sub-steps.",
    "Return ONLY valid JSON: {\"steps\":[{\"role\":\"research|implement|verify\",\"title\":\"...\",\"prompt\":\"...\",\"cwd\":\"/optional/dir\",\"dependsOnSteps\":[...]}]}.",
    "Rules: For multiple independent repos/services/checks, create parallel `research` steps with `dependsOnSteps: []` (one per target with explicit `cwd`), plus one final `verify` synthesis step whose `dependsOnSteps` lists all prerequisite indices; use `implement` ONLY when the goal asks to modify files; never schedule unverified PR merge, unauthorized push/force-push, proactive Slack broadcast, or ask workers to print secrets.",
    options?.repo ? `Target repository: ${options.repo}` : "",
    options?.cwd ? `Target directory: ${options.cwd}` : "",
    knowledgeSnippet,
    `User goal:\n${goalText}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let plannerRaw = "";
  let usedAiPlanner = false;
  if (!options?.skipAiPlanner && config.hub.aiWorkerEnabled) {
    const runner: GoalPlannerRunner = options?.planner ?? {
      plan: (p, cwd) => runAiCliPrompt(config.hub.plannerBin, p, cwd, { allowTools: false, timeoutMs: 45_000 }),
    };
    const res = await runner.plan(plannerPrompt, options?.cwd ?? config.workspaceRoot);
    plannerRaw = res.output;
    usedAiPlanner = res.ok && plannerRaw.length > 0;
  }

  const plannedSteps = extractPlannedStepsFromText(
    plannerRaw,
    goalText,
    options?.repo ?? null,
    options?.cwd ?? null,
  );

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${now}:${goalText}`);
  const digest = hasher.digest("hex").slice(0, 12);

  const parentEnq = store.enqueueWorkItem(
    {
      dedupeKey: `goal:${digest}:${now}`,
      track: "goal",
      kind: "goal",
      source: options?.source ?? "ask_cli",
      repo: options?.repo ?? null,
      targetRef: options?.inboxPath ?? null,
      title: `[Goal] ${title}`,
      description: goalText,
      payload: {
        goalText,
        usedAiPlanner,
        plannedStepCount: plannedSteps.length,
        inProgressPath: options?.inboxPath ?? null,
        doneDir: options?.doneDir ?? null,
        blockedDir: options?.blockedDir ?? null,
      },
      priority: options?.priority ?? 85,
      initialState: "verifying",
    },
    now,
  );
  const parent = parentEnq.item;

  const createdSteps: WorkItem[] = [];
  for (let i = 0; i < plannedSteps.length; i++) {
    const spec = plannedSteps[i];
    const depIds = (spec.dependsOnSteps ?? [])
      .filter((idx) => idx >= 0 && idx < createdSteps.length)
      .map((idx) => createdSteps[idx].id);

    const specRepo = spec.repo ?? inferRepoForCwd(config, spec.cwd ?? options?.cwd) ?? options?.repo ?? null;
    const stepEnq = store.enqueueWorkItem(
      {
        dedupeKey: `goal_step:${parent.id}:${i}`,
        track: "goal",
        kind: "goal_step",
        source: options?.source ?? "ask_cli",
        repo: specRepo,
        targetRef: `${parent.id}#step-${i + 1}`,
        title: `[Goal ${i + 1}/${plannedSteps.length} · ${spec.role}] ${spec.title}`,
        description: spec.prompt,
        payload: {
          role: spec.role,
          prompt: spec.prompt,
          goalText,
          cwd: spec.cwd ?? options?.cwd ?? null,
          shellCommand: spec.shellCommand ?? null,
          knowledgeSnippet,
          preferHide: spec.role === "implement",
        },
        priority: (options?.priority ?? 85) - i,
        parentItemId: parent.id,
        dependsOn: depIds,
        stepIndex: i + 1,
        initialState: "queued",
      },
      now,
    );
    createdSteps.push(stepEnq.item);
  }

  appendRawRecord(
    config,
    store,
    {
      itemId: parent.id,
      track: "goal",
      eventKind: "goal.planned",
      payload: {
        goalText,
        usedAiPlanner,
        plannerRaw: plannerRaw.slice(0, 4000),
        steps: createdSteps.map((s) => ({
          id: s.id,
          stepIndex: s.stepIndex,
          title: s.title,
          dependsOn: s.dependsOn,
        })),
      },
    },
    now,
  );

  return { parent, steps: createdSteps, usedAiPlanner };
}

export async function synthesizeCompletedGoals(
  config: AutoloopConfig,
  store: AutoloopStore,
  hide: HideAdapter,
  hideConnectedAct: boolean,
  now = Date.now(),
): Promise<{ synthesized: number }> {
  const parents = store.listWaitingGoalParents();
  let synthesized = 0;

  for (const parent of parents) {
    const children = store.listChildren(parent.id);
    if (children.length === 0) continue;

    const allDone = children.every((c) =>
      ["completed", "failed", "blocked", "cancelled"].includes(c.state),
    );
    if (!allDone) continue;

    const failedSteps = children.filter((c) => c.state === "failed");
    const blockedSteps = children.filter((c) => c.state === "blocked" || c.state === "cancelled");
    const outcome: "completed" | "failed" | "blocked" =
      failedSteps.length > 0 ? "failed" : blockedSteps.length > 0 ? "blocked" : "completed";

    mkdirSync(config.knowledge.reportsDir, { recursive: true, mode: 0o700 });
    const reportPath = join(config.knowledge.reportsDir, `${parent.id}.md`);

    const lines: string[] = [
      `# Goal Report: ${parent.title}`,
      "",
      `- **Goal ID**: \`${parent.id}\``,
      `- **Status**: \`${outcome}\``,
      `- **Steps**: ${children.filter((c) => c.state === "completed").length}/${children.length} completed`,
      `- **Completed (KST)**: \`${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST\``,
      "",
      "## Original Request",
      parent.description,
      "",
      "## Sub-Task Breakdown & Results",
      "",
    ];

    for (const c of children) {
      lines.push(`### ${c.stepIndex}. ${c.title} (\`${c.state}\`)`);
      lines.push(`- **Summary**: ${c.resultSummary ?? "(none)"}`);
      lines.push(`- **Receipt**: \`${c.evidencePath ?? "-"}\``);
      if (c.evidencePath && existsSync(c.evidencePath)) {
        try {
          const receiptText = readFileSync(c.evidencePath, "utf-8");
          const outIdx = receiptText.indexOf("## AI Step Execution Output");
          const shellIdx = receiptText.indexOf("## Step Shell Verification");
          const hideIdx = receiptText.indexOf("# Hide Worker Receipt");
          const startIdx = outIdx >= 0 ? outIdx : shellIdx >= 0 ? shellIdx : hideIdx;
          if (startIdx >= 0) {
            const stepRole = typeof c.payload.role === "string" ? c.payload.role : "";
            const isFinalOrVerify = stepRole === "verify" || c.stepIndex === children.length;
            const maxExcerptChars = isFinalOrVerify ? 24_000 : 4_000;
            const stepBody = stripOmoBalanceBanner(receiptText.slice(startIdx));
            const excerpt = truncateExcerpt(
              stepBody,
              maxExcerptChars,
              `...(truncated at ${maxExcerptChars} chars; full output in \`${c.evidencePath}\`)`,
            );
            lines.push("", excerpt);
          }
        } catch {
          // ignore unreadable receipt
        }
      }
      lines.push("");
    }

    writeFileSync(reportPath, lines.join("\n"), "utf-8");

    const summary =
      outcome === "completed"
        ? `Goal completed (${children.length}/${children.length} steps) -> ${basename(reportPath)}`
        : `Goal ${outcome}: ${failedSteps.length} failed, ${blockedSteps.length} blocked -> ${basename(reportPath)}`;

    store.finishWorkItem(
      parent.id,
      outcome,
      { summary, evidencePath: reportPath },
      now,
    );

    const raw = appendRawRecord(
      config,
      store,
      {
        itemId: parent.id,
        track: "goal",
        eventKind: "goal.synthesized",
        payload: {
          outcome,
          reportPath,
          children: children.map((c) => ({
            id: c.id,
            state: c.state,
            summary: c.resultSummary,
            evidencePath: c.evidencePath,
          })),
        },
      },
      now,
    );

    const note = distillKnowledgeFromItem(
      config,
      store,
      parent,
      {
        outcome,
        summary,
        detailsText: children.map((c) => `${c.title}: ${c.resultSummary ?? ""}`).join(" | "),
        rawFilePath: raw.filePath,
      },
      now,
    );
    await maybeSyncKnowledgeToHideMemory(config, hide, hideConnectedAct, note);

    // Move inbox backlog goal file if this goal originated from folder inbox
    const inProg = typeof parent.payload.inProgressPath === "string" ? parent.payload.inProgressPath : "";
    const targetDir =
      outcome === "completed"
        ? (typeof parent.payload.doneDir === "string" ? parent.payload.doneDir : "")
        : (typeof parent.payload.blockedDir === "string" ? parent.payload.blockedDir : "");
    if (inProg && targetDir && existsSync(inProg)) {
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const { renameSync } = await import("node:fs");
      renameSync(inProg, join(targetDir, basename(inProg)));
    }

    synthesized++;
  }

  return { synthesized };
}
