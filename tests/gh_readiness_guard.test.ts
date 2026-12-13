import { describe, expect, test } from "bun:test";
import { GhAdapter, type GhRunner } from "../src/adapters/gh.ts";
import { loadConfig } from "../src/config.ts";
import { evaluatePrAutoMergeEligibility } from "../src/tracks/github.ts";

function adapter(exec: GhRunner["exec"]): GhAdapter {
  return new GhAdapter(loadConfig(), { exec });
}

function prFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 67,
    title: "Fix pipeline",
    body: "Ready",
    url: "https://github.com/acme/demo/pull/67",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "fix/pipe",
    headRefOid: "sha111",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] },
    comments: { nodes: [{ body: "note" }] },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
                  { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
                ],
              },
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

function graphql(pullRequest: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...extra,
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        pullRequest,
      },
    },
  });
}

describe("GhAdapter readiness guards", () => {
  test("hasOpenPrForBranch uses a capped open-head list and returns null when uncertain", async () => {
    const calls: string[][] = [];
    const gh = adapter(async (args) => {
      calls.push(args);
      const head = args[args.indexOf("--head") + 1];
      if (head === "feature/one") return { exitCode: 0, stdout: JSON.stringify([{ number: 12 }]), stderr: "" };
      if (head === "feature/none") return { exitCode: 0, stdout: "[]", stderr: "" };
      if (head === "feature/down") return { exitCode: 1, stdout: "", stderr: "api down" };
      if (head === "feature/junk") return { exitCode: 0, stdout: "{not-json", stderr: "" };
      if (head === "feature/object") return { exitCode: 0, stdout: "{}", stderr: "" };
      if (head === "feature/null") return { exitCode: 0, stdout: "null", stderr: "" };
      if (head === "feature/bad-number") return { exitCode: 0, stdout: JSON.stringify([{ title: "x" }]), stderr: "" };
      return { exitCode: 0, stdout: JSON.stringify([{ number: 1 }, { number: 2 }]), stderr: "" };
    });

    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/one")).toBe(true);
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/none")).toBe(false);
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/down")).toBeNull();
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/junk")).toBeNull();
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/object")).toBeNull();
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/null")).toBeNull();
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/bad-number")).toBeNull();
    expect(await gh.hasOpenPrForBranch("acme/demo", "feature/extra")).toBeNull();
    expect(calls[0]).toEqual([
      "pr",
      "list",
      "-R",
      "acme/demo",
      "--state",
      "open",
      "--head",
      "feature/one",
      "--limit",
      "1",
      "--json",
      "number",
    ]);
  });

  test("inspect keeps short fixtures and an explicit null rollup", async () => {
    const gh = adapter(async (args) => {
      const pr = args.includes("pr=67") ? prFixture() : prFixture({
        number: 68,
        commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
      });
      expect(args.join(" ")).toContain("pageInfo { hasNextPage }");
      expect(args.join(" ")).toContain("pageInfo { hasPreviousPage }");
      expect(args.join(" ")).toMatch(/commits\(last:1\)\s*\{\s*pageInfo \{ hasPreviousPage \}/);
      return { exitCode: 0, stdout: graphql(pr), stderr: "" };
    });
    const short = await gh.inspectPrMergeReadiness("acme/demo", 67);
    expect(short.ok).toBe(true);
    expect(short.unresolvedThreadCount).toBe(1);
    expect(short.totalChecks).toBe(2);
    expect(short.pendingChecks).toEqual(["lint=IN_PROGRESS"]);
    const bare = await gh.inspectPrMergeReadiness("acme/demo", 68);
    expect(bare.ok).toBe(true);
    expect(bare.totalChecks).toBe(0);
    expect(bare.failingChecks).toEqual([]);
  });

  test("inspect rejects truncation, graphql errors, missing nodes, and invalid CI states", async () => {
    const cases: Array<{ name: string; pullRequest: unknown; extra?: Record<string, unknown> }> = [
      {
        name: "context page",
        pullRequest: prFixture({
          commits: {
            nodes: [{
              commit: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: true },
                    nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
                  },
                },
              },
            }],
          },
        }),
      },
      {
        name: "thread page",
        pullRequest: prFixture({
          reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [{ isResolved: true }] },
        }),
      },
      {
        name: "comment page",
        pullRequest: prFixture({
          comments: { pageInfo: { hasPreviousPage: true }, nodes: [{ body: "latest" }] },
        }),
      },
      { name: "graphql errors", pullRequest: prFixture(), extra: { errors: [{ message: "partial" }] } },
      { name: "missing threads", pullRequest: prFixture({ reviewThreads: {} }) },
      { name: "missing commits", pullRequest: prFixture({ commits: undefined }) },
      { name: "missing rollup field", pullRequest: prFixture({ commits: { nodes: [{ commit: {} }] } }) },
      { name: "missing head", pullRequest: prFixture({ headRefOid: "" }) },
      {
        name: "bad check status",
        pullRequest: prFixture({
          commits: {
            nodes: [{
              commit: {
                statusCheckRollup: {
                  contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "BANANA", conclusion: null }] },
                },
              },
            }],
          },
        }),
      },
      {
        name: "bad status state",
        pullRequest: prFixture({
          commits: {
            nodes: [{
              commit: {
                statusCheckRollup: {
                  contexts: { nodes: [{ __typename: "StatusContext", context: "ci", state: "WEIRD" }] },
                },
              },
            }],
          },
        }),
      },
    ];
    for (const item of cases) {
      const gh = adapter(async () => ({ exitCode: 0, stdout: graphql(item.pullRequest, item.extra), stderr: "" }));
      const readiness = await gh.inspectPrMergeReadiness("acme/demo", 67);
      expect(readiness.ok, item.name).toBe(false);
      expect(readiness.error ?? "", item.name).not.toBe("");
    }
  });

  test("malformed PR and issue lists are not empty successes", async () => {
    for (const stdout of ["null", "{}", "not-json", JSON.stringify([{ title: "missing number" }]), JSON.stringify([null])]) {
      const gh = adapter(async () => ({ exitCode: 0, stdout, stderr: "" }));
      const prs = await gh.listOpenPrs("acme/demo");
      const issues = await gh.listOpenIssues("acme/demo");
      expect(prs.ok, stdout).toBe(false);
      expect(prs.items).toEqual([]);
      expect(issues.ok, stdout).toBe(false);
      expect(issues.items).toEqual([]);
    }
    const empty = adapter(async () => ({ exitCode: 0, stdout: "[]", stderr: "" }));
    expect((await empty.listOpenPrs("acme/demo")).ok).toBe(true);
    expect((await empty.listOpenIssues("acme/demo")).items).toEqual([]);
  });

  test("list validation covers consumed fields, array contents, and a thrown lookup", async () => {
    const complete = adapter(async (args) => {
      const stdout = args[0] === "pr"
        ? JSON.stringify([{ number: 3, title: "Ready", isDraft: false, headRefName: "fix/ready", headRefOid: "abc", statusCheckRollup: [] }])
        : JSON.stringify([{ number: 4, title: "Issue", labels: [{ name: "bug" }] }]);
      return { exitCode: 0, stdout, stderr: "" };
    });
    expect((await complete.listOpenPrs("acme/demo")).ok).toBe(true);
    expect((await complete.listOpenIssues("acme/demo")).items[0]?.labels).toEqual([{ name: "bug" }]);

    const bad = [
      JSON.stringify([{ number: 1 }]),
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", labels: [{ name: 2 }] }]),
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", statusCheckRollup: [null] }]),
      JSON.stringify([{ number: 1, title: "t", labels: [{}] }]),
    ];
    for (const stdout of bad) {
      const gh = adapter(async () => ({ exitCode: 0, stdout, stderr: "" }));
      expect((await gh.listOpenPrs("acme/demo")).ok, stdout).toBe(false);
      expect((await gh.listOpenIssues("acme/demo")).ok, stdout).toBe(false);
    }
    const incompletePrs = [
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", headRefName: "fix/ready" }]),
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", isDraft: false }]),
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", isDraft: false, headRefName: "", labels: [] }]),
      JSON.stringify([{ number: 1, title: "t", headRefOid: "abc", isDraft: false, headRefName: "fix/ready", labels: null }]),
    ];
    for (const stdout of incompletePrs) {
      const gh = adapter(async () => ({ exitCode: 0, stdout, stderr: "" }));
      expect((await gh.listOpenPrs("acme/demo")).ok, stdout).toBe(false);
    }

    const thrown = adapter(async () => {
      throw new Error("lookup down");
    });
    const prs = await thrown.listOpenPrs("acme/demo");
    const issues = await thrown.listOpenIssues("acme/demo");
    const readiness = await thrown.inspectPrMergeReadiness("acme/demo", 67);
    expect(prs.ok).toBe(false);
    expect(prs.error).toContain("lookup down");
    expect(issues.ok).toBe(false);
    expect(readiness.ok).toBe(false);
    expect(readiness.error).toContain("lookup down");
    expect(await thrown.hasOpenPrForBranch("acme/demo", "topic")).toBeNull();
    expect(await thrown.listCommitStatuses("acme/demo", "abc")).toEqual([]);
  });

  test("inspect rejects mismatched number, missing flags, malformed comments, empty OPEN commits, and bad pageInfo", async () => {
    const thread = (count: number) => Array.from({ length: count }, () => ({ isResolved: true }));
    const checks = (count: number) => Array.from({ length: count }, (_, i) => ({
      __typename: "CheckRun",
      name: `c${i}`,
      status: "COMPLETED",
      conclusion: "SUCCESS",
    }));
    const rejected: Array<{ name: string; pullRequest: unknown }> = [
      { name: "mismatched number", pullRequest: prFixture({ number: 99 }) },
      { name: "missing isDraft", pullRequest: prFixture({ isDraft: undefined }) },
      { name: "missing isResolved", pullRequest: prFixture({ reviewThreads: { nodes: [{}] } }) },
      { name: "comment body", pullRequest: prFixture({ comments: { nodes: [{ body: 12 }] } }) },
      { name: "null comment body", pullRequest: prFixture({ comments: { nodes: [{ body: null }] } }) },
      { name: "missing comment body", pullRequest: prFixture({ comments: { nodes: [{}] } }) },
      { name: "null labels", pullRequest: prFixture({ labels: null }) },
      { name: "clean open without commits", pullRequest: prFixture({ commits: { nodes: [] } }) },
      {
        name: "thread comment",
        pullRequest: prFixture({
          reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [null] } }] },
        }),
      },
      {
        name: "open without commits",
        pullRequest: prFixture({ commits: { pageInfo: { hasNextPage: false }, nodes: [] } }),
      },
      { name: "null pageInfo", pullRequest: prFixture({ reviewThreads: { pageInfo: null, nodes: [] } }) },
      {
        name: "pageInfo shape",
        pullRequest: prFixture({ comments: { pageInfo: { hasPreviousPage: "no" }, nodes: [] } }),
      },
      { name: "thread cap", pullRequest: prFixture({ reviewThreads: { nodes: thread(50) } }) },
      {
        name: "comment cap",
        pullRequest: prFixture({ comments: { nodes: Array.from({ length: 25 }, () => ({ body: "n" })) } }),
      },
      {
        name: "context cap",
        pullRequest: prFixture({
          commits: {
            nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks(100) } } } }],
          },
        }),
      },
    ];
    for (const item of rejected) {
      const gh = adapter(async () => ({ exitCode: 0, stdout: graphql(item.pullRequest), stderr: "" }));
      const readiness = await gh.inspectPrMergeReadiness("acme/demo", 67);
      expect(readiness.ok, item.name).toBe(false);
      expect(readiness.error ?? "", item.name).not.toBe("");
    }

    const merged = adapter(async () => ({
      exitCode: 0,
      stdout: graphql(prFixture({ state: "MERGED", commits: { nodes: [] } })),
      stderr: "",
    }));
    const mergedReadiness = await merged.inspectPrMergeReadiness("acme/demo", 67);
    expect(mergedReadiness.ok).toBe(true);
    expect(mergedReadiness.totalChecks).toBe(0);

    const underCap = adapter(async () => ({
      exitCode: 0,
      stdout: graphql(prFixture({ reviewThreads: { nodes: thread(49) } })),
      stderr: "",
    }));
    expect((await underCap.inspectPrMergeReadiness("acme/demo", 67)).ok).toBe(true);

    const legacyOpen = adapter(async () => ({
      exitCode: 0,
      stdout: graphql(prFixture({
        state: "OPEN",
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
        reviewDecision: "APPROVED",
        headRefOid: "newsha8888888888",
        commits: { nodes: [] },
      })),
      stderr: "",
    }));
    const legacyReadiness = await legacyOpen.inspectPrMergeReadiness("acme/demo", 67);
    expect(legacyReadiness.ok).toBe(true);
    expect(legacyReadiness.state).toBe("OPEN");
    expect(legacyReadiness.headRefOid).toBe("newsha8888888888");
    expect(legacyReadiness.labels).toBeUndefined();
    expect(legacyReadiness.failureClass).toBeUndefined();

    const partial = adapter(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        errors: [{ message: "field unavailable" }],
        data: {
          repository: {
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            pullRequest: prFixture(),
          },
        },
      }),
      stderr: "",
    }));
    const partialReadiness = await partial.inspectPrMergeReadiness("acme/demo", 67);
    expect(partialReadiness.ok).toBe(false);
    expect(partialReadiness.failureClass).toBe("partial");
    expect(partialReadiness.error).toBe("field unavailable");
  });

  test("inspect returns supplied labels, rejects a cutoff, and feeds the hold policy", async () => {
    const calls: string[] = [];
    const labeled = adapter(async (args) => {
      calls.push(args.join(" "));
      return {
        exitCode: 0,
        stdout: graphql(prFixture({ labels: { nodes: [{ name: "needs-owner" }, { name: "bug" }] } })),
        stderr: "",
      };
    });
    const readiness = await labeled.inspectPrMergeReadiness("acme/demo", 67);
    expect(readiness.ok).toBe(true);
    expect(readiness.labels).toEqual(["needs-owner", "bug"]);
    expect(calls[0]).toContain("labels(first:100)");
    const decision = evaluatePrAutoMergeEligibility(readiness, {
      expectedHeadSha: readiness.headRefOid,
      hasLocalTestCommand: false,
      localVerifyPassed: true,
      aiReviewVerdict: "PASS",
      aiReviewRequired: true,
    });
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toBe("blocked_owner_boundary_owner_label");

    const cutoff = adapter(async () => ({
      exitCode: 0,
      stdout: graphql(prFixture({
        labels: { pageInfo: { hasNextPage: true }, nodes: [{ name: "bug" }] },
      })),
      stderr: "",
    }));
    const cut = await cutoff.inspectPrMergeReadiness("acme/demo", 67);
    expect(cut.ok).toBe(false);
    expect(cut.error ?? "").toContain("labels");

    const capped = adapter(async () => ({
      exitCode: 0,
      stdout: graphql(prFixture({
        labels: { nodes: Array.from({ length: 100 }, (_, i) => ({ name: `l${i}` })) },
      })),
      stderr: "",
    }));
    expect((await capped.inspectPrMergeReadiness("acme/demo", 67)).ok).toBe(false);
  });
});
