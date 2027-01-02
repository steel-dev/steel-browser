import { describe, expect, it } from "vitest";
import { diffSnapshots } from "./diff.js";

function applyUnifiedPatch(before: string, diff: string): string {
  const src = before.split("\n");
  const lines = diff.split("\n");
  expect(lines[0]).toBe("--- before");
  expect(lines[1]).toBe("+++ after");

  const out: string[] = [];
  let srcIdx = 0;

  for (let i = 2; i < lines.length; i++) {
    const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[i]);
    expect(match).not.toBeNull();
    const oldStart = Number(match![1]);
    const oldCount = Number(match![2]);
    const newCount = Number(match![4]);
    const target = oldCount === 0 ? oldStart : oldStart - 1;

    while (srcIdx < target) {
      out.push(src[srcIdx++]);
    }

    let seenOld = 0;
    let seenNew = 0;
    while (i + 1 < lines.length && !lines[i + 1].startsWith("@@ ")) {
      i++;
      const line = lines[i];
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === "-") {
        expect(src[srcIdx]).toBe(body);
        srcIdx++;
        seenOld++;
      } else if (prefix === "+") {
        out.push(body);
        seenNew++;
      } else if (prefix === " ") {
        expect(src[srcIdx]).toBe(body);
        out.push(src[srcIdx++]);
        seenOld++;
        seenNew++;
      } else {
        throw new Error(`Unexpected diff line prefix: ${line}`);
      }
    }

    expect(seenOld).toBe(oldCount);
    expect(seenNew).toBe(newCount);
  }

  while (srcIdx < src.length) {
    out.push(src[srcIdx++]);
  }
  return out.join("\n");
}

describe("diffSnapshots", () => {
  it("handles empty and identical snapshots without building a diff", () => {
    expect(diffSnapshots("", "")).toEqual({
      diff: "",
      additions: 0,
      removals: 0,
      unchanged: 1,
    });
    expect(diffSnapshots("alpha\nbeta\ngamma", "alpha\nbeta\ngamma")).toEqual({
      diff: "",
      additions: 0,
      removals: 0,
      unchanged: 3,
    });
  });

  it("handles pure insertions and pure deletions with accurate hunk coordinates", () => {
    const base = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10";
    const inserted = "l1\nl2\nl3\nl4\nl5\nins-a\nins-b\nl6\nl7\nl8\nl9\nl10";
    const insDiff = diffSnapshots(base, inserted)!;
    expect(insDiff.additions).toBe(2);
    expect(insDiff.removals).toBe(0);
    expect(insDiff.unchanged).toBe(10);
    expect(applyUnifiedPatch(base, insDiff.diff)).toBe(inserted);

    const deleted = "l1\nl2\nl3\nl4\nl8\nl9\nl10";
    const delDiff = diffSnapshots(base, deleted)!;
    expect(delDiff.additions).toBe(0);
    expect(delDiff.removals).toBe(3);
    expect(delDiff.unchanged).toBe(7);
    expect(applyUnifiedPatch(base, delDiff.diff)).toBe(deleted);

    const fromEmpty = diffSnapshots("", "first\nsecond")!;
    expect(fromEmpty.additions).toBe(2);
    expect(fromEmpty.removals).toBe(1);
    expect(fromEmpty.unchanged).toBe(0);
    expect(applyUnifiedPatch("", fromEmpty.diff)).toBe("first\nsecond");

    const toEmpty = diffSnapshots("first\nsecond", "")!;
    expect(toEmpty.additions).toBe(1);
    expect(toEmpty.removals).toBe(2);
    expect(toEmpty.unchanged).toBe(0);
    expect(applyUnifiedPatch("first\nsecond", toEmpty.diff)).toBe("");
  });

  it("merges adjacent hunks and splits distant hunks", () => {
    const base = Array.from({ length: 20 }, (_, i) => `line-${i}`);
    const edited = base.slice();
    edited[2] = "changed-2";
    edited[5] = "changed-5";
    edited[15] = "changed-15";

    const res = diffSnapshots(base.join("\n"), edited.join("\n"))!;
    expect(res.additions).toBe(3);
    expect(res.removals).toBe(3);
    expect(res.unchanged).toBe(17);
    const hunkHeaders = res.diff.split("\n").filter((l) => l.startsWith("@@ "));
    expect(hunkHeaders).toHaveLength(2);
    expect(applyUnifiedPatch(base.join("\n"), res.diff)).toBe(edited.join("\n"));
  });

  it("enforces exact maxEdits accept and reject boundaries", () => {
    const before = "a\nb\nc";
    const after = "a\nx\nc";

    expect(diffSnapshots(before, after, 0)).toBeNull();
    expect(diffSnapshots(before, after, 1)).toBeNull();

    const exact = diffSnapshots(before, after, 2)!;
    expect(exact).not.toBeNull();
    expect(exact.additions).toBe(1);
    expect(exact.removals).toBe(1);
    expect(exact.unchanged).toBe(2);
    expect(applyUnifiedPatch(before, exact.diff)).toBe(after);

    expect(diffSnapshots("a\nb\nc\nd", "a\nx\ny\nd", 3)).toBeNull();
    const twoSub = diffSnapshots("a\nb\nc\nd", "a\nx\ny\nd", 4)!;
    expect(twoSub.additions).toBe(2);
    expect(twoSub.removals).toBe(2);
    expect(twoSub.unchanged).toBe(2);
    expect(applyUnifiedPatch("a\nb\nc\nd", twoSub.diff)).toBe("a\nx\ny\nd");

    expect(diffSnapshots("a\nb", "c\nd", 3)).toBeNull();
    const fullReplace = diffSnapshots("a\nb", "c\nd", 4)!;
    expect(fullReplace.additions).toBe(2);
    expect(fullReplace.removals).toBe(2);
    expect(fullReplace.unchanged).toBe(0);
  });

  it("handles strongly asymmetric line counts and sparse top+bottom edits", () => {
    const short = "head\nshared\nunique-tail";
    const longLines = [
      "head",
      "extra-1",
      "extra-2",
      "extra-3",
      "shared",
      "extra-4",
      "extra-5",
      "extra-6",
      "extra-7",
      "extra-8",
      "unique-tail",
    ];
    const expand = diffSnapshots(short, longLines.join("\n"), 20)!;
    expect(expand.additions).toBe(8);
    expect(expand.removals).toBe(0);
    expect(expand.unchanged).toBe(3);
    expect(applyUnifiedPatch(short, expand.diff)).toBe(longLines.join("\n"));

    const shrink = diffSnapshots(longLines.join("\n"), short, 20)!;
    expect(shrink.additions).toBe(0);
    expect(shrink.removals).toBe(8);
    expect(shrink.unchanged).toBe(3);
    expect(applyUnifiedPatch(longLines.join("\n"), shrink.diff)).toBe(short);

    const big = Array.from({ length: 1000 }, (_, i) => `row-${i}`);
    const sparse = big.slice();
    sparse[5] = "row-5-updated";
    sparse[994] = "row-994-updated";
    const sparseDiff = diffSnapshots(big.join("\n"), sparse.join("\n"), 1000)!;
    expect(sparseDiff.additions).toBe(2);
    expect(sparseDiff.removals).toBe(2);
    expect(sparseDiff.unchanged).toBe(998);
    expect(applyUnifiedPatch(big.join("\n"), sparseDiff.diff)).toBe(sparse.join("\n"));
  });

  it("produces exact minimal diffs and valid patches on large interned and repeated-line inputs", () => {
    const beforeLines = Array.from({ length: 600 }, (_, i) =>
      i % 4 === 0 ? "repeated-header" : `node-${i}`,
    );
    const afterLines = beforeLines.slice();
    for (let i = 10; i < 590; i += 15) {
      afterLines[i] = `updated-${i}`;
    }
    afterLines.splice(300, 0, "inserted-mid-1", "inserted-mid-2");
    afterLines.splice(120, 3);

    const before = beforeLines.join("\n");
    const after = afterLines.join("\n");
    const res = diffSnapshots(before, after, 500)!;
    expect(res).not.toBeNull();
    expect(res.unchanged).toBe(beforeLines.length - res.removals);
    expect(afterLines.length).toBe(beforeLines.length - res.removals + res.additions);
    expect(applyUnifiedPatch(before, res.diff)).toBe(after);

    // Exact boundary check on the large interned diff
    const totalEdits = res.additions + res.removals;
    expect(diffSnapshots(before, after, totalEdits)).not.toBeNull();
    expect(diffSnapshots(before, after, totalEdits - 1)).toBeNull();
  });

  it("matches exact edit distance across deterministic randomized corpora", () => {
    let seed = 0x51a7b3c9;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const randInt = (lo: number, hi: number) => lo + Math.floor(nextRand() * (hi - lo + 1));

    const referenceMinEdits = (a: string[], b: string[]): [number, number] => {
      const n = a.length;
      const m = b.length;
      let prev = new Int32Array(m + 1);
      let curr = new Int32Array(m + 1);
      for (let j = 0; j <= m; j++) prev[j] = j;
      for (let i = 1; i <= n; i++) {
        curr[0] = i;
        for (let j = 1; j <= m; j++) {
          if (a[i - 1] === b[j - 1]) {
            curr[j] = prev[j - 1];
          } else {
            const del = prev[j] + 1;
            const ins = curr[j - 1] + 1;
            curr[j] = del < ins ? del : ins;
          }
        }
        const tmp = prev;
        prev = curr;
        curr = tmp;
      }
      const dist = prev[m];
      const removals = (dist + n - m) >> 1;
      const additions = dist - removals;
      return [additions, removals];
    };

    for (let round = 0; round < 100; round++) {
      const vocab = randInt(2, 7);
      const n = randInt(1, 25);
      const m = randInt(1, 25);
      const a = Array.from({ length: n }, () => `v${randInt(0, vocab - 1)}`);
      const b = Array.from({ length: m }, () => `v${randInt(0, vocab - 1)}`);
      const before = a.join("\n");
      const after = b.join("\n");
      const [expAdd, expRem] = referenceMinEdits(a, b);
      const dist = expAdd + expRem;

      const res = diffSnapshots(before, after, dist + 2)!;
      expect(res).not.toBeNull();
      expect(res.additions).toBe(expAdd);
      expect(res.removals).toBe(expRem);
      expect(res.unchanged).toBe(n - expRem);
      if (res.diff) {
        expect(applyUnifiedPatch(before, res.diff)).toBe(after);
      }

      expect(diffSnapshots(before, after, dist)).not.toBeNull();
      expect(diffSnapshots(before, after, dist - 1)).toBeNull();
    }
  });
});
