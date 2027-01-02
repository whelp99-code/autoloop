import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter, type PrMergeReadiness } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";
import { evaluatePrAutoMergeEligibility, prFixStartHold } from "../src/tracks/github.ts";

const HEAD = "190435daf9aeb029ec33a9158d982a2e943c834e";
const OLD = "b271c4bfd15845758219de93dee7da36d60cf2e6";
/** Wording of the second-brain-app #152 rejection that was merged anyway. */
const verdict152 = (sha: string) =>
  `**REJECT ${sha}** (Cursor CLI, grok-4.7-high). 이 커밋은 병합하지 마세요. 위의 일시 정지 요청은 풀었으니 자동 수정이 이어받아도 됩니다.\n\n남은 결함\n1. \`sb/readiness.py:73\`: 다시 기다립니다.`;

function ready(overrides: Partial<PrMergeReadiness> = {}): PrMergeReadiness {
  return {
    ok: true,
    number: 152,
    title: "/ready 세대 저널 잠금 대기 개선",
    body: "Closes #151",
    url: "https://example.invalid/pull/152",
    state: "OPEN",
    isDraft: false,
    baseRefName: "master",
    headRefName: "autoloop/issue-151",
    headRefOid: HEAD,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    unresolvedThreadCount: 0,
    totalChecks: 2,
    failingChecks: [],
    pendingChecks: [],
    codexHasUnresolvedFindings: false,
    codexReviewState: "clear",
    allowMergeCommit: true,
    allowSquashMerge: true,
    allowRebaseMerge: true,
    commentsText: [],
    ...overrides,
  };
}

/** A short SHA can consist of letters only, like an ordinary word. */
const LETTER_HEAD = "abcdefa9aeb029ec33a9158d982a2e943c834e12";

const decide = (overrides: Partial<PrMergeReadiness>) =>
  evaluatePrAutoMergeEligibility(ready(overrides), {
    expectedHeadSha: overrides.headRefOid ?? HEAD,
    hasLocalTestCommand: true,
    localVerifyPassed: true,
    aiReviewVerdict: "PASS",
    aiReviewRequired: true,
  }).reason;

describe("rejection of the current head", () => {
  test.each([
    ["the #152 comment", verdict152(HEAD), "blocked_head_rejected"],
    ["a short SHA", "REJECT 190435d", "blocked_head_rejected"],
    ["a SHA in code marks", "**REJECT** `190435da`: 대기 한도 없음", "blocked_head_rejected"],
    ["a verdict after the reviewer name", `Cursor CLI 독립 검토(읽기 전용): REJECT ${HEAD}.`, "blocked_head_rejected"],
    ["a Korean verdict", "190435da를 반려합니다. 시험이 부족합니다.", "blocked_head_rejected"],
    ["a Korean verdict before the SHA", "반려: 190435da", "blocked_head_rejected"],
    ["a verdict without a SHA", "**REJECT**\n\n시험이 없습니다.", "blocked_head_rejected"],
    ["a Korean verdict without a SHA", "반려합니다.", "blocked_head_rejected"],
    ["a verdict with a dash before the reason", "REJECT — 시험 부족", "blocked_head_rejected"],
    ["a reason that mentions cancelling", `REJECT ${HEAD}: 취소 처리가 아닌 경로가 남았습니다.`, "blocked_head_rejected"],
    ["a plain request", "이 커밋은 병합하지 마세요.", "blocked_merge_forbidden"],
    ["a polite request", "확인이 끝날 때까지 머지하지 말아 주세요", "blocked_merge_forbidden"],
    ["a blunt request", "아직 병합하지 마", "blocked_merge_forbidden"],
    ["a written order", "측정 전에는 병합하지 말아라.", "blocked_merge_forbidden"],
    ["a short ban", "머지 금지", "blocked_merge_forbidden"],
    ["a request naming the head", "190435da는 병합하지 마십시오.", "blocked_merge_forbidden"],
    ["an English request", "Do not merge this commit until the lock is bounded.", "blocked_merge_forbidden"],
    ["an old rejection that forbids the whole PR", `REJECT ${OLD}. 이 PR은 병합하지 마세요.`, "blocked_merge_forbidden"],
  ])("blocks %s", (_name, comment, reason) => {
    expect(decide({ commentsText: ["먼저 남긴 댓글", comment, "나중 댓글"] })).toBe(reason);
  });

  test("blocks a request written in the PR body", () => {
    expect(decide({ body: "Closes #151\n\n측정이 끝나기 전에는 병합하지 마세요." })).toBe("blocked_merge_forbidden");
  });

  test.each([
    ["the #152 comment about an earlier commit", verdict152(OLD)],
    ["a request naming an earlier commit", "b271c4bf 커밋은 병합하지 마세요."],
    ["an acceptance", `Cursor CLI 독립 검토: ACCEPT ${HEAD}.`],
    ["a quoted rejection", `> ${verdict152(HEAD).split("\n")[0]}\n\n위 지적을 확인했습니다.`],
    ["a quoted phrase", '이전 댓글의 "이 커밋은 병합하지 마세요"는 해결됐습니다.'],
    ["a curly-quoted phrase", "“병합하지 마세요” 표시를 지웠습니다."],
    ["a phrase in single quotes", "'병합하지 마세요'라고 적지 않았습니다."],
    ["a denied ban", "머지 금지 아님"],
    ["a code block", `\`\`\`\nREJECT ${HEAD}\n병합하지 마세요.\n\`\`\``],
    ["a negated request", "병합하지 마세요라는 뜻이 아닙니다."],
    ["a negated verdict", `REJECT ${HEAD}는 아닙니다.`],
    ["an English negated verdict", "We do not reject 190435da."],
    ["a withdrawn verdict", `REJECT ${HEAD} 철회합니다.`],
    ["a Korean negated verdict", "190435da를 반려하지 않습니다."],
    ["a description of who merges", "autoloop은 이 PR을 병합하지 않습니다."],
    ["a follow-up to review", "반려 사유를 모두 반영했습니다."],
    ["a description of validation", "- Reject unsafe paths\n- REJECT: 잘못된 입력에 돌려주는 값"],
    ["a target-branch disclaimer", "Do not merge this subsystem into release."],
  ])("allows %s", (_name, text) => {
    expect(decide({ commentsText: [text] })).toBe("verified_clean");
  });

  test.each([
    ["a verdict", "REJECT abcdefa", "blocked_head_rejected"],
    ["a verdict in code marks", "`REJECT abcdefa`", "blocked_head_rejected"],
    ["a Korean verdict", "abcdefa를 반려합니다.", "blocked_head_rejected"],
    ["a request", "abcdefa는 병합하지 마세요.", "blocked_merge_forbidden"],
    ["a denied verdict", "REJECT abcdefa는 아닙니다.", "verified_clean"],
    ["another letters-only commit", "REJECT abcdefb", "verified_clean"],
    ["an ordinary word", "Reject defaced pages from the crawler.", "verified_clean"],
    ["an ordinary word in capitals", "REJECT defaced pages from the crawler.", "verified_clean"],
  ])("tells a letters-only SHA from a word: %s", (_name, comment, reason) => {
    expect(decide({ headRefOid: LETTER_HEAD, commentsText: [comment] })).toBe(reason);
  });

  test.each([
    ["the current commit on its own line", "REJECT 8bee5b98. 이전 커밋 사유입니다.\n현재 커밋은 병합하지 마세요.", "blocked_merge_forbidden"],
    ["the current commit in the same line", "REJECT 8bee5b98. 이전 커밋 사유입니다. 현재 head는 병합하지 마세요.", "blocked_merge_forbidden"],
    ["the current commit before the old verdict", "현재 커밋은 병합하지 마세요.\n참고: REJECT 8bee5b98", "blocked_merge_forbidden"],
    ["no commit, on a separate line", "REJECT 8bee5b98은 해결됐습니다.\n\n병합하지 마세요.", "blocked_merge_forbidden"],
    ["a newly pushed commit", "REJECT 8bee5b98.\n새로 올린 커밋도 봤습니다. 이 커밋은 병합하지 마세요.", "blocked_merge_forbidden"],
    ["the current commit in English", "REJECT 8bee5b98.\nDo not merge the current commit.", "blocked_merge_forbidden"],
    ["a second verdict on the current commit", "REJECT 8bee5b98.\n현재 커밋도 반려합니다.", "blocked_head_rejected"],
    ["this round's commit", "REJECT 8bee5b98.\n이번 커밋도 반려합니다.", "blocked_head_rejected"],
    ["the fixed commit in the same line", "REJECT 8bee5b98. 고친 커밋은 병합하지 마세요.", "blocked_merge_forbidden"],
    ["a second verdict without a commit", "REJECT 8bee5b98은 이전 기록입니다.\n\n반려합니다.", "blocked_head_rejected"],
  ])("an old rejection does not cover a separate order about %s", (_name, comment, reason) => {
    expect(decide({ commentsText: [comment] })).toBe(reason);
  });

  test.each([
    ["only the old verdict", "REJECT 8bee5b98. 이전 커밋 사유입니다."],
    ["an order about the rejected commit", "REJECT 8bee5b98. 이 커밋은 병합하지 마세요."],
    ["the same order in the next paragraph", "**REJECT 8bee5b98**\n\n이 커밋은 병합하지 마세요."],
    ["an order without a subject right after it", "REJECT 8bee5b98. 병합하지 마세요."],
    ["an order that waits for a new commit", "REJECT 8bee5b98. 새 커밋이 올라올 때까지 이 커밋은 병합하지 마세요."],
    ["an order that waits for a fix and names no commit", "REJECT 8bee5b98. 수정 커밋이 올라올 때까지 병합하지 마세요."],
    ["a remark about the current code", "REJECT 8bee5b98: 현재 구현은 한도가 없습니다. 이 커밋은 병합하지 마세요."],
    ["a quoted order about the current commit", "REJECT 8bee5b98.\n> 현재 커밋은 병합하지 마세요.\n해결했습니다."],
    ["a denied order about the current commit", "REJECT 8bee5b98.\n현재 커밋은 병합하지 마세요라는 뜻이 아닙니다."],
    ["a denied verdict on the current commit", "REJECT 8bee5b98.\n현재 커밋은 반려하지 않습니다."],
  ])("an old rejection still does not block the head with %s", (_name, comment) => {
    expect(decide({ commentsText: [comment] })).toBe("verified_clean");
  });

  test("reads each comment on its own, so a newer verdict on an old commit does not clear the head", () => {
    expect(decide({ commentsText: [verdict152(HEAD), verdict152(OLD)] })).toBe("blocked_head_rejected");
    expect(decide({ commentsText: [verdict152(HEAD), `ACCEPT ${OLD}`] })).toBe("blocked_head_rejected");
  });

  test("keeps the earlier hold rules and lets automatic fixing continue on a rejected head", () => {
    expect(decide({ commentsText: ["병합 금지"] })).toBe("blocked_explicit_korean_hold");
    expect(decide({ commentsText: ["Do not merge."] })).toBe("blocked_explicit_hold_directive");
    expect(decide({ body: "## HOLD" })).toBe("blocked_explicit_hold_section");
    expect(decide({ body: "통합관리 세션 담당", commentsText: [verdict152(HEAD)] })).toBe("blocked_integration_session_owner");
    expect(prFixStartHold(ready({ commentsText: [verdict152(HEAD)] }))).toBeNull();
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Run a verified inspection through the real reconcile and merge code with fake GitHub and terminal adapters. */
async function reconcile(comments: string[], head = HEAD): Promise<{ merges: string[][]; state?: string; summary?: string | null }> {
  const root = mkdtempSync(join(tmpdir(), "autoloop-rejection-"));
  dirs.push(root);
  const cfg = loadConfig();
  cfg.workspaceRoot = root;
  cfg.stateDir = join(root, "state");
  cfg.hide.toolHomeDir = join(root, "hide");
  cfg.knowledge = { rawDir: join(root, "raw"), knowledgeDir: join(root, "knowledge"), reportsDir: join(root, "reports"), syncToHideMemory: false };
  cfg.github.repos = [{ repo: "acme/demo", localPath: "", testCommand: "", defaultBranch: "master" }];
  const merges: string[][] = [];
  const pr = ready({ headRefOid: head });
  const gh = new GhAdapter(cfg, {
    async exec(args) {
      if (args[0] === "pr" && args[1] === "merge") {
        merges.push(args);
        return { exitCode: 0, stderr: "", stdout: "merged" };
      }
      if (args[0] !== "api" || args[1] !== "graphql") throw new Error(`unexpected gh call: ${args.join(" ")}`);
      const pullRequest = {
        number: pr.number, title: pr.title, body: pr.body, url: pr.url, state: pr.state, isDraft: false,
        baseRefName: pr.baseRefName, headRefName: pr.headRefName, headRefOid: head, mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus, reviewDecision: "",
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false }, nodes: comments.map((body) => ({ body })) },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] } } } }] },
      };
      return { exitCode: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { squashMergeAllowed: true, pullRequest } } }) };
    },
  });
  const hc = new HcAdapter(cfg, {
    async exec(args) {
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(args[0] === "get" ? { state: "finished", exit_code: 0 } : { complete: true, text: "" }) };
    },
    async rpcHello() {
      return { ok: true, version: "0" };
    },
  });
  const hide = new HideAdapter(cfg, { async exec() { return { exitCode: 0, stderr: "", stdout: "{}" }; } });
  mkdirSync(cfg.stateDir, { recursive: true });
  const store = new AutoloopStore(join(cfg.stateDir, "queue.sqlite"));
  try {
    const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack: new SlackReadAdapter(cfg), health: new SystemdHealthAdapter(hc) });
    const { item } = store.enqueueWorkItem({
      dedupeKey: "inspect", track: "github", kind: "pr_inspect", source: "github", repo: "acme/demo", targetRef: "pr#152",
      headSha: head, title: "inspect", description: "", payload: { prNumber: 152, testCommand: "" },
    });
    const receiptPath = join(cfg.stateDir, "receipt.json");
    writeFileSync(receiptPath, JSON.stringify({ outcome: "completed", summary: "Verified", details: { headSha: head, localVerifyPassed: true, aiReviewVerdict: "PASS" } }));
    store.markWorkItemRunning(item.id, "hc", 600, 1_000);
    store.insertRun({
      runId: "run", workItemId: item.id, backend: "hc", workerName: "al-test", terminalId: "t1", hideMissionId: null, hideAgentId: null,
      cwd: root, worktreePath: null, status: "running", exitCode: null, receiptPath, startedAt: 1_000, endedAt: null, outputExcerpt: null, errorMessage: null,
    });
    await orchestrator.reconcileActiveRuns(10_000, false);
    const done = store.getWorkItem(item.id);
    return { merges, state: done?.state, summary: done?.resultSummary };
  } finally {
    store.close();
  }
}

describe("merge path with fake adapters", () => {
  test("a rejected head is held and never reaches the merge command", async () => {
    const result = await reconcile([verdict152(HEAD)]);
    expect(result.merges).toEqual([]);
    expect(result).toMatchObject({ state: "completed", summary: "Verified | Auto-merge held (blocked_head_rejected)" });
  });

  test("a letters-only rejection and a separate order about the current commit never reach the merge command", async () => {
    expect((await reconcile(["REJECT abcdefa"], LETTER_HEAD)).merges).toEqual([]);
    expect((await reconcile(["REJECT 8bee5b98. 이전 커밋 사유입니다.\n현재 커밋은 병합하지 마세요."])).merges).toEqual([]);
  });

  test("a rejection of an earlier commit still lets the fixed head merge", async () => {
    const result = await reconcile([verdict152(OLD)]);
    expect(result.merges).toHaveLength(1);
    expect(result.merges[0]).toContain(HEAD);
  });
});
