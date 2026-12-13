import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { GhAdapter, type GhRunner } from "../src/adapters/gh.ts";
import { loadConfig } from "../src/config.ts";

const PROBE_FAILED = "github open-work probe failed";
const PR_SELECTION =
  "pullRequests(first:5,states:[OPEN],orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{number updatedAt headRefOid isDraft}}";
const ISSUE_SELECTION =
  "issues(first:5,states:[OPEN],orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{number updatedAt}}";

function adapter(exec: GhRunner["exec"]): GhAdapter {
  return new GhAdapter(loadConfig(), { exec });
}

function digest(prUpdatedAt: string, issueNumber: number): string {
  const tuple = [true, 1, [[4, prUpdatedAt, "oid-a", false]], 1, [[issueNumber, "2026-02-01T00:00:00Z"]]];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

function repoNode(prUpdatedAt: string, issueNumber: number, order: "forward" | "reversed" = "forward"): Record<string, unknown> {
  if (order === "reversed") {
    return {
      issues: { nodes: [{ updatedAt: "2026-02-01T00:00:00Z", number: issueNumber }], totalCount: 1 },
      pullRequests: { nodes: [{ isDraft: false, headRefOid: "oid-a", updatedAt: prUpdatedAt, number: 4 }], totalCount: 1 },
      hasIssuesEnabled: true,
    };
  }
  return {
    hasIssuesEnabled: true,
    pullRequests: {
      totalCount: 1,
      nodes: [{ number: 4, updatedAt: prUpdatedAt, headRefOid: "oid-a", isDraft: false }],
    },
    issues: {
      totalCount: 1,
      nodes: [{ number: issueNumber, updatedAt: "2026-02-01T00:00:00Z" }],
    },
  };
}

function payload(nodes: Record<string, unknown>): string {
  return JSON.stringify({ data: nodes });
}

async function rejected(run: Promise<unknown>): Promise<Error> {
  const error = await run.then(() => null, (err: unknown) => err);
  if (!(error instanceof Error)) throw new Error("expected probe rejection");
  return error;
}

describe("GhAdapter probeOpenWork", () => {
  test("returns an empty map and does not call gh when no repos are requested", async () => {
    const calls: string[][] = [];
    const gh = adapter(async (args) => {
      calls.push(args);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    expect(await gh.probeOpenWork([])).toEqual({});
    expect(calls).toEqual([]);
  });

  test("reads every repo in one graphql batch and fingerprints each full name", async () => {
    const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
    const gh = adapter(async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      return {
        exitCode: 0,
        stdout: payload({ r0: repoNode("2026-01-01T00:00:00Z", 9), r1: repoNode("2026-01-02T00:00:00Z", 3) }),
        stderr: "",
      };
    });

    const fingerprints = await gh.probeOpenWork(["acme/one", "acme/two"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.timeoutMs).toBe(10000);
    expect(calls[0]?.args.slice(0, 3)).toEqual(["api", "graphql", "-f"]);
    const query = calls[0]?.args[3] ?? "";
    expect(query.startsWith("query=")).toBe(true);
    expect(query).toContain('r0:repository(owner:"acme",name:"one")');
    expect(query).toContain('r1:repository(owner:"acme",name:"two")');
    expect(query).toContain("hasIssuesEnabled");
    expect(query).toContain(PR_SELECTION);
    expect(query).toContain(ISSUE_SELECTION);
    expect(fingerprints).toEqual({
      "acme/one": digest("2026-01-01T00:00:00Z", 9),
      "acme/two": digest("2026-01-02T00:00:00Z", 3),
    });
  });

  test("changes only the affected repo hash when a pull request or issue field changes", async () => {
    const responses = [
      payload({ r0: repoNode("2026-01-01T00:00:00Z", 9), r1: repoNode("2026-01-02T00:00:00Z", 3) }),
      payload({ r0: repoNode("2026-01-01T00:00:01Z", 9), r1: repoNode("2026-01-02T00:00:00Z", 3) }),
      payload({ r0: repoNode("2026-01-01T00:00:01Z", 9), r1: repoNode("2026-01-02T00:00:00Z", 8) }),
    ];
    let index = 0;
    const gh = adapter(async () => ({ exitCode: 0, stdout: responses[index++] ?? "", stderr: "" }));

    const initial = await gh.probeOpenWork(["acme/one", "acme/two"]);
    const prChanged = await gh.probeOpenWork(["acme/one", "acme/two"]);
    const issueChanged = await gh.probeOpenWork(["acme/one", "acme/two"]);

    expect(prChanged["acme/one"]).not.toBe(initial["acme/one"]);
    expect(prChanged["acme/two"]).toBe(initial["acme/two"]);
    expect(issueChanged["acme/two"]).not.toBe(prChanged["acme/two"]);
    expect(issueChanged["acme/one"]).toBe(prChanged["acme/one"]);
    expect(prChanged["acme/one"]).toBe(digest("2026-01-01T00:00:01Z", 9));
    expect(issueChanged["acme/two"]).toBe(digest("2026-01-02T00:00:00Z", 8));
  });

  test("keeps the fingerprint when untrusted object keys arrive in a different order", async () => {
    const gh = adapter(async () => ({
      exitCode: 0,
      stdout: payload({ r0: repoNode("2026-01-01T00:00:00Z", 9, "reversed") }),
      stderr: "",
    }));
    expect(await gh.probeOpenWork(["acme/one"])).toEqual({
      "acme/one": digest("2026-01-01T00:00:00Z", 9),
    });
  });

  test("throws a generic error on partial, malformed, null, and unavailable responses", async () => {
    const secret = "SECRET_PAYLOAD_XYZ";
    const cases = [
      JSON.stringify({ errors: [{ message: secret }], data: { r0: repoNode("2026-01-01T00:00:00Z", 9) } }),
      payload({ r0: { hasIssuesEnabled: true, pullRequests: { totalCount: 0, nodes: [] } } }),
      JSON.stringify({ data: null }),
      JSON.stringify({ data: { r0: null } }),
      payload({ r0: { ...repoNode("2026-01-01T00:00:00Z", 9), issues: { totalCount: 2, nodes: [] } } }),
      payload({ r0: { ...repoNode("2026-01-01T00:00:00Z", 9), issues: { totalCount: -1, nodes: [] } } }),
      payload({ r0: repoNode("", 9) }),
      "{not-json",
    ];
    for (const stdout of cases) {
      const gh = adapter(async () => ({ exitCode: 0, stdout, stderr: secret }));
      const error = await rejected(gh.probeOpenWork(["acme/one"]));
      expect(error.message).toBe(PROBE_FAILED);
    }
    const exited = adapter(async () => ({ exitCode: 1, stdout: "", stderr: secret }));
    expect((await rejected(exited.probeOpenWork(["acme/one"]))).message).toBe(PROBE_FAILED);
    const thrown = adapter(async () => {
      throw new Error(secret);
    });
    expect((await rejected(thrown.probeOpenWork(["acme/one"]))).message).toBe(PROBE_FAILED);
  });
});
