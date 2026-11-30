import { describe, expect, test } from "bun:test";
import { LeakHitCollector } from "../../../src/agents/results/leak-hits.js";

describe("LeakHitCollector", () => {
  test("groups occurrences by pattern and line", () => {
    const hits = new LeakHitCollector<string>(10);
    expect(hits.add(0, "ACME_API_KEY", 1, () => false)).toBe(false);
    expect(hits.add(0, "ACME_API_KEY", 1, () => false)).toBe(false);
    expect(hits.add(1, "ACME_GATEWAY_TOKEN", 1, () => true)).toBe(true);
    expect(hits.add(0, "ACME_API_KEY", 2, () => false)).toBe(false);
    expect(
      [...hits.values()].map(
        (hit) => `${hit.pattern}:${hit.line}:${hit.count}`,
      ),
    ).toEqual([
      "ACME_API_KEY:1:2",
      "ACME_GATEWAY_TOKEN:1:1",
      "ACME_API_KEY:2:1",
    ]);
    expect(hits.truncated).toBe(false);
  });

  test("keeps at most its limit of groups, whatever the input", () => {
    const hits = new LeakHitCollector<string>(3);
    let known = 0;
    for (let line = 1; line <= 50_000; line++) {
      if (hits.add(0, "ACME_API_KEY", line, () => line === 1)) known += 1;
    }
    expect(hits.size).toBe(3);
    expect([...hits.values()]).toHaveLength(3);
    expect(hits.truncated).toBe(true);
    expect(known).toBe(1);
  });

  test("still reports whether a dropped occurrence is known", () => {
    const hits = new LeakHitCollector<string>(1);
    hits.add(0, "ACME_API_KEY", 1, () => false);
    expect(hits.add(0, "ACME_API_KEY", 2, () => true)).toBe(true);
    expect(hits.add(0, "ACME_API_KEY", 3, () => false)).toBe(false);
    expect(hits.size).toBe(1);
  });
});
