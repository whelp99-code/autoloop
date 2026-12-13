import { describe, expect, test } from "bun:test";
import { AutoloopStore } from "../src/store.ts";

describe("AutoloopStore durable ledger", () => {
  test("idempotent enqueue, priority lease ordering, and completion", () => {
    const store = new AutoloopStore(":memory:");
    try {
      const a = store.enqueueWorkItem({
        dedupeKey: "k1",
        track: "backlog",
        kind: "folder",
        source: "test",
        title: "Low priority",
        description: "low",
        priority: 30,
      });
      const dup = store.enqueueWorkItem({
        dedupeKey: "k1",
        track: "backlog",
        kind: "folder",
        source: "test",
        title: "Duplicate",
        description: "dup",
        priority: 99,
      });
      expect(a.created).toBe(true);
      expect(dup.created).toBe(false);
      expect(dup.item.id).toBe(a.item.id);

      const b = store.enqueueWorkItem({
        dedupeKey: "k2",
        track: "github",
        kind: "pr_fix",
        source: "github",
        title: "High priority PR fix",
        description: "high",
        priority: 90,
      });
      expect(b.created).toBe(true);

      const leased1 = store.acquireNextQueuedItem("worker-1", 60, 1000);
      expect(leased1?.id).toBe(b.item.id);
      expect(leased1?.state).toBe("leased");
      expect(leased1?.attempts).toBe(1);

      const leased2 = store.acquireNextQueuedItem("worker-1", 60, 1000);
      expect(leased2?.id).toBe(a.item.id);

      store.finishWorkItem(b.item.id, "completed", { summary: "Fixed test" }, 2000);
      const done = store.getWorkItem(b.item.id);
      expect(done?.state).toBe("completed");
      expect(done?.completedAt).toBe(2000);
    } finally {
      store.close();
    }
  });

  test("requeueExpiredLeases requeues under maxAttempts and fails once exhausted", () => {
    const store = new AutoloopStore(":memory:");
    try {
      const { item } = store.enqueueWorkItem({
        dedupeKey: "expire-1",
        track: "health",
        kind: "incident",
        source: "test",
        title: "Recover unit",
        description: "unit",
        maxAttempts: 2,
      });

      store.acquireNextQueuedItem("owner", 10, 1000);
      let changed = store.requeueExpiredLeases(15_000);
      expect(changed).toBe(1);
      expect(store.getWorkItem(item.id)?.state).toBe("queued");

      store.acquireNextQueuedItem("owner", 10, 20_000);
      changed = store.requeueExpiredLeases(35_000);
      expect(changed).toBe(1);
      expect(store.getWorkItem(item.id)?.state).toBe("failed");
    } finally {
      store.close();
    }
  });

  test("listWorkItems supports orderBy=recent so newest completed items appear first regardless of priority", () => {
    const store = new AutoloopStore(":memory:");
    try {
      const olderHigh = store.enqueueWorkItem(
        {
          dedupeKey: "older-high",
          track: "health",
          kind: "health_incident",
          source: "test",
          title: "Old high-priority item",
          description: "old",
          priority: 95,
        },
        1000,
      ).item;
      store.finishWorkItem(olderHigh.id, "completed", { summary: "old done" }, 2000);

      const newerLow = store.enqueueWorkItem(
        {
          dedupeKey: "newer-low",
          track: "github",
          kind: "pr_inspect",
          source: "test",
          title: "New lower-priority item",
          description: "new",
          priority: 45,
        },
        3000,
      ).item;
      store.finishWorkItem(newerLow.id, "completed", { summary: "new done" }, 5000);

      const byPriority = store.listWorkItems({ state: "completed", limit: 10 });
      expect(byPriority[0]?.id).toBe(olderHigh.id);

      const byRecent = store.listWorkItems({ state: "completed", limit: 10, orderBy: "recent" });
      expect(byRecent[0]?.id).toBe(newerLow.id);
      expect(byRecent[1]?.id).toBe(olderHigh.id);
    } finally {
      store.close();
    }
  });
});
