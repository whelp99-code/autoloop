import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoloopStore } from "../src/store.ts";

const workerScript = join(import.meta.dir, "..", "src", "worker.ts");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type CheckMode = "green" | "pending" | "failing" | "none";

function page(required: "hasNextPage" | "hasPreviousPage", nodes: unknown[]) {
  return { pageInfo: { [required]: false }, nodes };
}

function checkNode(mode: Exclude<CheckMode, "none">) {
  if (mode === "pending") return { __typename: "CheckRun", name: "ci", status: "IN_PROGRESS", conclusion: null };
  if (mode === "failing") return { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" };
  return { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
}

function graphqlFixture(input: {
  state: string;
  isDraft: boolean;
  headRefOid: string;
  title: string;
  checks: CheckMode;
}): string {
  const rollup = input.checks === "none" ? null : { contexts: page("hasNextPage", [checkNode(input.checks)]) };
  return JSON.stringify({
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        pullRequest: {
          number: 7,
          title: input.title,
          body: "",
          url: "https://example.invalid/pr/7",
          state: input.state,
          isDraft: input.isDraft,
          baseRefName: "main",
          headRefName: "topic",
          headRefOid: input.headRefOid,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          reviewThreads: page("hasNextPage", []),
          comments: page("hasPreviousPage", []),
          commits: { pageInfo: { hasNextPage: false }, nodes: [{ commit: { statusCheckRollup: rollup } }] },
        },
      },
    },
  });
}

function writeGh(dir: string, fixturePath: string, logPath: string): string {
  const bin = join(dir, "gh");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
if [[ "$1" == "api" && "$2" == "graphql" ]]; then cat ${JSON.stringify(fixturePath)}; exit 0; fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then printf '%s\\n' '{"number":7,"state":"OPEN","isDraft":true}'; exit 0; fi
if [[ "$1" == "pr" && "$2" == "ready" ]]; then exit 0; fi
echo "unexpected gh args: $*" >&2
exit 1
`,
    { mode: 0o700 },
  );
  return bin;
}

async function gitHead(dir: string): Promise<string> {
  await Bun.$`git init -q -b main`.cwd(dir);
  await Bun.$`git add README && git -c user.email=worker@example.invalid -c user.name=worker commit -q -m init`.cwd(dir);
  return (await Bun.$`git rev-parse HEAD`.cwd(dir).text()).trim();
}

async function runCase(input: {
  name: string;
  kind?: string;
  state?: string;
  checks?: CheckMode;
  title?: string;
  withGit?: boolean;
  testCommand?: string;
  currentTestCommand?: string;
  mismatch?: boolean;
  marker?: string;
}): Promise<{ outcome: string; reason: string | null; headCheck: string | null; readyCalls: number; verified: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), `promo-${input.name}-`));
  temps.push(dir);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const cwd = join(dir, "checkout");
  mkdirSync(cwd);
  let checkoutHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  if (input.withGit) {
    writeFileSync(join(cwd, "README"), "fixture\n");
    checkoutHead = await gitHead(cwd);
  }
  const expected = input.mismatch ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" : checkoutHead;
  const fixturePath = join(dir, "graphql.json");
  const logPath = join(dir, "gh.log");
  writeFileSync(logPath, "");
  writeFileSync(
    fixturePath,
    graphqlFixture({
      state: input.state ?? "OPEN",
      isDraft: true,
      headRefOid: expected,
      title: input.title ?? "Safe draft",
      checks: input.checks ?? "green",
    }),
  );
  const dbPath = join(stateDir, "autoloop.sqlite");
  writeFileSync(
    join(dir, "autoloop.local.json"),
    JSON.stringify({
      workspaceRoot: dir,
      stateDir,
      dbPath,
      knowledge: {
        rawDir: join(stateDir, "raw"),
        knowledgeDir: join(dir, "knowledge"),
        reportsDir: join(stateDir, "reports"),
        syncToHideMemory: false,
      },
      github: {
        ghBin: writeGh(dir, fixturePath, logPath),
        autoMerge: false,
        autoExecuteWorkers: false,
        ...(input.currentTestCommand ? { repos: [{ repo: "fixture/repo", localPath: "", testCommand: input.currentTestCommand, defaultBranch: "main" }] } : {}),
      },
      hub: { aiWorkerEnabled: false, cwd: dir, plannerBin: join(dir, "missing-planner") },
    }),
  );
  const store = new AutoloopStore(dbPath);
  const enqueued = store.enqueueWorkItem({
    dedupeKey: `promo:${input.name}`,
    track: "github",
    kind: input.kind ?? "pr_promote",
    source: "github",
    repo: "fixture/repo",
    targetRef: "pr#7",
    headSha: expected,
    title: input.name,
    description: "worker promotion fixture",
    payload: { url: "https://example.invalid/pr/7", prNumber: 7, testCommand: input.testCommand ?? "" },
  });
  store.close();
  const receiptJson = join(dir, "receipt.json");
  const proc = Bun.spawn(
    [process.execPath, workerScript, "--item", enqueued.item.id, "--run", `run-${input.name}`, "--db", dbPath, "--receipt-json", receiptJson, "--receipt-md", join(dir, "receipt.md")],
    {
      cwd,
      env: {
        ...process.env,
        AUTOLOOP_CONFIG: join(dir, "autoloop.local.json"),
        AUTOLOOP_DB_PATH: dbPath,
        AUTOLOOP_STATE_DIR: stateDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const receipt = JSON.parse(readFileSync(receiptJson, "utf8")) as {
    outcome?: string;
    details?: { promotionReason?: string; headCheck?: string };
    summary?: string;
  };
  if (exitCode !== 0 && exitCode !== 1) throw new Error(`worker crashed (${exitCode}) ${input.name}\n${stdout}\n${stderr}\n${receipt.summary ?? ""}`);
  const log = readFileSync(logPath, "utf8");
  return {
    outcome: receipt.outcome ?? "",
    reason: receipt.details?.promotionReason ?? null,
    headCheck: receipt.details?.headCheck ?? null,
    readyCalls: log.split("\n").filter((line) => line.startsWith("pr ready ")).length,
    verified: input.marker ? existsSync(input.marker) : false,
  };
}

test("a queued inspection runs the repo's current test command instead of the one saved with it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "promo-marker-"));
  temps.push(dir);
  const marker = join(dir, "ran");
  const result = await runCase({ name: "current-command", kind: "pr_inspect", withGit: true, testCommand: "false", currentTestCommand: `touch ${marker}`, marker });
  expect(result.verified).toBe(true);
  expect(result.outcome).toBe("completed");
});

const refusals = [
  { name: "closed", state: "CLOSED" as const, reason: "pr_not_open", outcome: "not-completed" },
  { name: "missing-verify", testCommand: "true", reason: "local_verify_missing", outcome: "" },
  { name: "zero-checks", checks: "none" as const, reason: "no_ci_without_local_verify", outcome: "" },
  { name: "hold", title: "WIP: keep draft", reason: "blocked_hold_title", outcome: "" },
  { name: "pending", checks: "pending" as const, reason: "checks_pending", outcome: "failed" },
  { name: "failing", checks: "failing" as const, reason: "failing_checks", outcome: "" },
];

test.each(refusals)("pr_promote does not mark ready when $name", async (scenario) => {
  const result = await runCase(scenario);
  expect(result.readyCalls).toBe(0);
  expect(result.reason).toBe(scenario.reason);
  if (scenario.outcome === "not-completed") expect(result.outcome).not.toBe("completed");
  if (scenario.outcome === "failed") expect(result.outcome).toBe("failed");
});

test.each([{ kind: "pr_promote" }, { kind: "pr_inspect" }, { kind: "pr_fix" }])(
  "configured local check does not run for $kind on a mismatched checkout",
  async ({ kind }) => {
  const markerDir = mkdtempSync(join(tmpdir(), "promo-marker-"));
  temps.push(markerDir);
  const marker = join(markerDir, "ran");
  const result = await runCase({
    name: `${kind}-mismatch`,
    kind,
    withGit: true,
    mismatch: true,
    marker,
    testCommand: `touch ${JSON.stringify(marker)}`,
  });
  expect(result.readyCalls).toBe(0);
  expect(result.verified).toBe(false);
  expect(result.headCheck).toBe("checkout_head_mismatch");
  if (kind === "pr_promote") expect(result.reason).toBe("checkout_head_mismatch");
});

test("pr_promote marks a matching checkout ready after green CI and a passing local test", async () => {
  const markerDir = mkdtempSync(join(tmpdir(), "promo-green-"));
  temps.push(markerDir);
  const marker = join(markerDir, "ran");
  const result = await runCase({ name: "green", withGit: true, marker, testCommand: `touch ${JSON.stringify(marker)}` });
  expect(result.readyCalls).toBe(1);
  expect(result.outcome).toBe("completed");
  expect(result.reason).toBe("promote");
  expect(result.verified).toBe(true);
});

test("pr_promote marks a matching checkout ready when CI is absent but local verification passed", async () => {
  const markerDir = mkdtempSync(join(tmpdir(), "promo-local-"));
  temps.push(markerDir);
  const marker = join(markerDir, "ran");
  const result = await runCase({
    name: "local-only",
    checks: "none",
    withGit: true,
    marker,
    testCommand: `touch ${JSON.stringify(marker)}`,
  });
  expect(result.readyCalls).toBe(1);
  expect(result.reason).toBe("promote");
  expect(result.verified).toBe(true);
});
