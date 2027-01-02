export interface LineDiff {
  diff: string;
  additions: number;
  removals: number;
  unchanged: number;
}

const CONTEXT = 3;
const LAZY_INTERN_D = 8;
const LAZY_INTERN_MIN_EDITS = 256;

export function diffSnapshots(before: string, after: string, maxEdits = 1000): LineDiff | null {
  if (before === after) {
    if (before.length === 0) {
      return { diff: "", additions: 0, removals: 0, unchanged: 1 };
    }
    let lines = 1;
    for (let idx = before.indexOf("\n"); idx !== -1; idx = before.indexOf("\n", idx + 1)) {
      lines++;
    }
    return { diff: "", additions: 0, removals: 0, unchanged: lines };
  }

  const a = before.split("\n");
  const b = after.split("\n");
  const lenA = a.length;
  const lenB = b.length;
  let start = 0;
  while (start < lenA && start < lenB && a[start] === b[start]) {
    start++;
  }
  let endA = lenA;
  let endB = lenB;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const midN = endA - start;
  const midM = endB - start;
  if (midN === 0) {
    if (midM > maxEdits) {
      return null;
    }
    return buildUnified(a, b, start, endA, endB, new Int32Array(0), rangeArray(start, endB));
  }
  if (midM === 0) {
    if (midN > maxEdits) {
      return null;
    }
    return buildUnified(a, b, start, endA, endB, rangeArray(start, endA), new Int32Array(0));
  }

  const editTape: EditTape = {
    delA: new Int32Array(Math.min(midN, 64)),
    delLen: 0,
    addB: new Int32Array(Math.min(midM, 64)),
    addLen: 0,
  };

  const maxD = Math.min(Math.max(midN, midM), (maxEdits + 1) >> 1);
  const bufSize = 2 * maxD + 3;
  const vfBuf = new Int32Array(bufSize);
  const vbBuf = new Int32Array(bufSize);

  if (!diffRangeStr(a, b, start, endA, start, endB, maxEdits, true, editTape, vfBuf, vbBuf)) {
    return null;
  }

  return buildUnified(
    a,
    b,
    start,
    endA,
    endB,
    editTape.delA.subarray(0, editTape.delLen),
    editTape.addB.subarray(0, editTape.addLen),
  );
}

interface EditTape {
  delA: Int32Array;
  delLen: number;
  addB: Int32Array;
  addLen: number;
}

interface Midpoint {
  a: number;
  b: number;
}

function rangeArray(from: number, to: number): Int32Array {
  const len = to - from;
  const out = new Int32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = from + i;
  }
  return out;
}

function pushDel(tape: EditTape, idx: number): void {
  if (tape.delLen === tape.delA.length) {
    const next = new Int32Array(tape.delA.length * 2);
    next.set(tape.delA);
    tape.delA = next;
  }
  tape.delA[tape.delLen++] = idx;
}

function pushAdd(tape: EditTape, idx: number): void {
  if (tape.addLen === tape.addB.length) {
    const next = new Int32Array(tape.addB.length * 2);
    next.set(tape.addB);
    tape.addB = next;
  }
  tape.addB[tape.addLen++] = idx;
}

function internRange(
  a: string[],
  b: string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): [Int32Array, Int32Array] {
  const n = a1 - a0;
  const m = b1 - b0;
  const lineIds = new Map<string, number>();
  const idA = new Int32Array(n);
  let nextId = 1;
  let prevLine: string | undefined;
  let prevId = 0;
  for (let i = 0; i < n; i++) {
    const line = a[a0 + i];
    if (line === prevLine) {
      idA[i] = prevId;
      continue;
    }
    let id = lineIds.get(line);
    if (id === undefined) {
      id = nextId++;
      lineIds.set(line, id);
    }
    prevLine = line;
    prevId = id;
    idA[i] = id;
  }
  const idB = new Int32Array(m);
  prevLine = undefined;
  prevId = 0;
  for (let j = 0; j < m; j++) {
    const line = b[b0 + j];
    if (line === prevLine) {
      idB[j] = prevId;
      continue;
    }
    const id = j < n && line === a[a0 + j] ? idA[j] : lineIds.get(line) ?? 0;
    prevLine = line;
    prevId = id;
    idB[j] = id;
  }
  return [idA, idB];
}

function diffRangeStr(
  a: string[],
  b: string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  maxEdits: number,
  allowLazyIntern: boolean,
  tape: EditTape,
  vfBuf: Int32Array,
  vbBuf: Int32Array,
): boolean {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
    a0++;
    b0++;
  }
  while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
    a1--;
    b1--;
  }

  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 && m === 0) {
    return true;
  }
  if (n === 0) {
    if (m > maxEdits) return false;
    for (let j = b0; j < b1; j++) pushAdd(tape, j);
    return true;
  }
  if (m === 0) {
    if (n > maxEdits) return false;
    for (let i = a0; i < a1; i++) pushDel(tape, i);
    return true;
  }
  if (n === 1 && m === 1) {
    if (maxEdits < 2) return false;
    pushDel(tape, a0);
    pushAdd(tape, b0);
    return true;
  }
  if (n === 1) {
    const target = a[a0];
    let match = -1;
    for (let j = b0; j < b1; j++) {
      if (b[j] === target) {
        match = j;
        break;
      }
    }
    if (match >= 0) {
      if (m - 1 > maxEdits) return false;
      for (let j = b0; j < match; j++) pushAdd(tape, j);
      for (let j = match + 1; j < b1; j++) pushAdd(tape, j);
      return true;
    }
    if (m + 1 > maxEdits) return false;
    pushDel(tape, a0);
    for (let j = b0; j < b1; j++) pushAdd(tape, j);
    return true;
  }
  if (m === 1) {
    const target = b[b0];
    let match = -1;
    for (let i = a0; i < a1; i++) {
      if (a[i] === target) {
        match = i;
        break;
      }
    }
    if (match >= 0) {
      if (n - 1 > maxEdits) return false;
      for (let i = a0; i < match; i++) pushDel(tape, i);
      for (let i = match + 1; i < a1; i++) pushDel(tape, i);
      return true;
    }
    if (n + 1 > maxEdits) return false;
    for (let i = a0; i < a1; i++) pushDel(tape, i);
    pushAdd(tape, b0);
    return true;
  }

  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const boundD = (n + m + 1) >> 1;
  const maxD = Math.min(boundD, odd ? (maxEdits + 1) >> 1 : maxEdits >> 1);
  const vfOff = maxD + 1;
  const vbOff = maxD + 1;

  const needed = 2 * maxD + 3;
  const vf = vfBuf.length >= needed ? vfBuf : new Int32Array(needed);
  const vb = vbBuf.length >= needed ? vbBuf : new Int32Array(needed);

  vf[vfOff] = 0;
  vb[vbOff] = n;

  let midA0 = -1;
  let midB0 = -1;

  // Probe small edit distances (d <= LAZY_INTERN_D) directly on strings before paying
  // O(n + m) interning cost; sparse edits on large snapshots resolve in microseconds
  // with zero Map allocation.
  const probeLimit =
    allowLazyIntern && n + m >= 512 && maxEdits > LAZY_INTERN_MIN_EDITS
      ? Math.min(maxD, LAZY_INTERN_D)
      : maxD;

  if (probeLimit <= n && probeLimit <= m) {
    for (let d = 1; d <= probeLimit; d++) {
      if ((odd ? 2 * d - 1 : 2 * d) > maxEdits) return false;

      const prevD = d - 1;
      const prevBound = prevD << 1;

      let x = vf[vfOff - d + 1];
      let y = x + d;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      vf[vfOff - d] = x;
      if (odd) {
        const c = -d - delta;
        if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
          const bx = vb[c + vbOff];
          midA0 = a0 + bx;
          midB0 = b0 + (bx + d);
          break;
        }
      }

      let found = false;
      for (let k = -d + 2; k < d; k += 2) {
        const right = vf[k - 1 + vfOff] + 1;
        const down = vf[k + 1 + vfOff];
        x = right > down ? right : down;
        y = x - k;
        while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
          x++;
          y++;
        }
        vf[k + vfOff] = x;
        if (odd) {
          const c = k - delta;
          if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
            const bx = vb[c + vbOff];
            midA0 = a0 + bx;
            midB0 = b0 + (bx - k);
            found = true;
            break;
          }
        }
      }
      if (found) break;

      x = vf[vfOff + d - 1] + 1;
      y = x - d;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      vf[vfOff + d] = x;
      if (odd) {
        const c = d - delta;
        if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
          const bx = vb[c + vbOff];
          midA0 = a0 + bx;
          midB0 = b0 + (bx - d);
          break;
        }
      }

      if (odd && d === probeLimit) continue;

      const dBound = d << 1;

      let bx = vb[vbOff - d + 1] - 1;
      let k = -d + delta;
      let by = bx - k;
      while (bx > 0 && by > 0 && a[a0 + bx - 1] === b[b0 + by - 1]) {
        bx--;
        by--;
      }
      vb[vbOff - d] = bx;
      if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
        midA0 = a0 + bx;
        midB0 = b0 + by;
        break;
      }

      for (let c = -d + 2; c < d; c += 2) {
        const left = vb[c + 1 + vbOff] - 1;
        const up = vb[c - 1 + vbOff];
        bx = left < up ? left : up;
        k = c + delta;
        by = bx - k;
        while (bx > 0 && by > 0 && a[a0 + bx - 1] === b[b0 + by - 1]) {
          bx--;
          by--;
        }
        vb[c + vbOff] = bx;
        if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
          midA0 = a0 + bx;
          midB0 = b0 + by;
          found = true;
          break;
        }
      }
      if (found) break;

      bx = vb[vbOff + d - 1];
      k = d + delta;
      by = bx - k;
      while (bx > 0 && by > 0 && a[a0 + bx - 1] === b[b0 + by - 1]) {
        bx--;
        by--;
      }
      vb[vbOff + d] = bx;
      if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
        midA0 = a0 + bx;
        midB0 = b0 + by;
        break;
      }
    }
  } else {
    const mid: Midpoint = { a: -1, b: -1 };
    const res = findMidpointStrGuarded(
      a,
      b,
      a0,
      b0,
      n,
      m,
      delta,
      odd,
      probeLimit,
      maxEdits,
      vf,
      vb,
      vfOff,
      vbOff,
      mid,
    );
    if (res < 0) return false;
    if (res > 0) {
      midA0 = a0 + mid.a;
      midB0 = b0 + mid.b;
    }
  }

  if (midA0 >= 0) {
    return (
      diffRangeStr(a, b, a0, midA0, b0, midB0, maxEdits, false, tape, vf, vb) &&
      diffRangeStr(a, b, midA0, a1, midB0, b1, maxEdits, false, tape, vf, vb)
    );
  }

  // Still unresolved after probeLimit: lazily intern this range into L1-cache Int32Arrays
  // and run monomorphic Int32 linear-space Myers.
  if (allowLazyIntern && probeLimit < maxD && n + m >= 512) {
    const [idA, idB] = internRange(a, b, a0, a1, b0, b1);
    return diffRangeInt(idA, idB, 0, n, 0, m, a0, b0, maxEdits, tape, vf, vb);
  }

  return false;
}

function diffRangeInt(
  idA: Int32Array,
  idB: Int32Array,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  baseA: number,
  baseB: number,
  maxEdits: number,
  tape: EditTape,
  vfBuf: Int32Array,
  vbBuf: Int32Array,
): boolean {
  while (a0 < a1 && b0 < b1 && idA[a0] === idB[b0]) {
    a0++;
    b0++;
  }
  while (a0 < a1 && b0 < b1 && idA[a1 - 1] === idB[b1 - 1]) {
    a1--;
    b1--;
  }

  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 && m === 0) return true;
  if (n === 0) {
    if (m > maxEdits) return false;
    for (let j = b0; j < b1; j++) pushAdd(tape, baseB + j);
    return true;
  }
  if (m === 0) {
    if (n > maxEdits) return false;
    for (let i = a0; i < a1; i++) pushDel(tape, baseA + i);
    return true;
  }
  if (n === 1 && m === 1) {
    if (maxEdits < 2) return false;
    pushDel(tape, baseA + a0);
    pushAdd(tape, baseB + b0);
    return true;
  }
  if (n === 1) {
    const target = idA[a0];
    let match = -1;
    for (let j = b0; j < b1; j++) {
      if (idB[j] === target) {
        match = j;
        break;
      }
    }
    if (match >= 0) {
      if (m - 1 > maxEdits) return false;
      for (let j = b0; j < match; j++) pushAdd(tape, baseB + j);
      for (let j = match + 1; j < b1; j++) pushAdd(tape, baseB + j);
      return true;
    }
    if (m + 1 > maxEdits) return false;
    pushDel(tape, baseA + a0);
    for (let j = b0; j < b1; j++) pushAdd(tape, baseB + j);
    return true;
  }
  if (m === 1) {
    const target = idB[b0];
    let match = -1;
    for (let i = a0; i < a1; i++) {
      if (idA[i] === target) {
        match = i;
        break;
      }
    }
    if (match >= 0) {
      if (n - 1 > maxEdits) return false;
      for (let i = a0; i < match; i++) pushDel(tape, baseA + i);
      for (let i = match + 1; i < a1; i++) pushDel(tape, baseA + i);
      return true;
    }
    if (n + 1 > maxEdits) return false;
    for (let i = a0; i < a1; i++) pushDel(tape, baseA + i);
    pushAdd(tape, baseB + b0);
    return true;
  }

  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const boundD = (n + m + 1) >> 1;
  const maxD = Math.min(boundD, odd ? (maxEdits + 1) >> 1 : maxEdits >> 1);
  const vfOff = maxD + 1;
  const vbOff = maxD + 1;

  const needed = 2 * maxD + 3;
  const vf = vfBuf.length >= needed ? vfBuf : new Int32Array(needed);
  const vb = vbBuf.length >= needed ? vbBuf : new Int32Array(needed);

  vf[vfOff] = 0;
  vb[vbOff] = n;

  let midA0 = -1;
  let midB0 = -1;

  if (maxD <= n && maxD <= m) {
    for (let d = 1; d <= maxD; d++) {
      if ((odd ? 2 * d - 1 : 2 * d) > maxEdits) return false;
      const prevD = d - 1;
      const prevBound = prevD << 1;

      let x = vf[vfOff - d + 1];
      let y = x + d;
      while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
        x++;
        y++;
      }
      vf[vfOff - d] = x;
      if (odd) {
        const c = -d - delta;
        if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
          const bx = vb[c + vbOff];
          midA0 = a0 + bx;
          midB0 = b0 + (bx + d);
          break;
        }
      }

      let found = false;
      for (let k = -d + 2; k < d; k += 2) {
        const right = vf[k - 1 + vfOff] + 1;
        const down = vf[k + 1 + vfOff];
        x = right > down ? right : down;
        y = x - k;
        while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
          x++;
          y++;
        }
        vf[k + vfOff] = x;
        if (odd) {
          const c = k - delta;
          if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
            const bx = vb[c + vbOff];
            midA0 = a0 + bx;
            midB0 = b0 + (bx - k);
            found = true;
            break;
          }
        }
      }
      if (found) break;

      x = vf[vfOff + d - 1] + 1;
      y = x - d;
      while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
        x++;
        y++;
      }
      vf[vfOff + d] = x;
      if (odd) {
        const c = d - delta;
        if ((c + prevD) >>> 0 <= prevBound && x >= vb[c + vbOff]) {
          const bx = vb[c + vbOff];
          midA0 = a0 + bx;
          midB0 = b0 + (bx - d);
          break;
        }
      }

      if (odd && d === maxD) continue;

      const dBound = d << 1;

      let bx = vb[vbOff - d + 1] - 1;
      let k = -d + delta;
      let by = bx - k;
      while (bx > 0 && by > 0 && idA[a0 + bx - 1] === idB[b0 + by - 1]) {
        bx--;
        by--;
      }
      vb[vbOff - d] = bx;
      if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
        midA0 = a0 + bx;
        midB0 = b0 + by;
        break;
      }

      for (let c = -d + 2; c < d; c += 2) {
        const left = vb[c + 1 + vbOff] - 1;
        const up = vb[c - 1 + vbOff];
        bx = left < up ? left : up;
        k = c + delta;
        by = bx - k;
        while (bx > 0 && by > 0 && idA[a0 + bx - 1] === idB[b0 + by - 1]) {
          bx--;
          by--;
        }
        vb[c + vbOff] = bx;
        if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
          midA0 = a0 + bx;
          midB0 = b0 + by;
          found = true;
          break;
        }
      }
      if (found) break;

      bx = vb[vbOff + d - 1];
      k = d + delta;
      by = bx - k;
      while (bx > 0 && by > 0 && idA[a0 + bx - 1] === idB[b0 + by - 1]) {
        bx--;
        by--;
      }
      vb[vbOff + d] = bx;
      if (!odd && (k + d) >>> 0 <= dBound && vf[k + vfOff] >= bx) {
        midA0 = a0 + bx;
        midB0 = b0 + by;
        break;
      }
    }
  } else {
    const mid: Midpoint = { a: -1, b: -1 };
    const res = findMidpointIntGuarded(
      idA,
      idB,
      a0,
      b0,
      n,
      m,
      delta,
      odd,
      maxD,
      maxEdits,
      vf,
      vb,
      vfOff,
      vbOff,
      mid,
    );
    if (res < 0) return false;
    midA0 = a0 + mid.a;
    midB0 = b0 + mid.b;
  }

  if (midA0 < 0) return false;

  return (
    diffRangeInt(idA, idB, a0, midA0, b0, midB0, baseA, baseB, maxEdits, tape, vf, vb) &&
    diffRangeInt(idA, idB, midA0, a1, midB0, b1, baseA, baseB, maxEdits, tape, vf, vb)
  );
}

function findMidpointStrGuarded(
  a: string[],
  b: string[],
  a0: number,
  b0: number,
  n: number,
  m: number,
  delta: number,
  odd: boolean,
  maxD: number,
  maxEdits: number,
  vf: Int32Array,
  vb: Int32Array,
  vfOff: number,
  vbOff: number,
  out: Midpoint,
): number {
  const runFwd = (d: number): boolean => {
    for (let k = -d; k <= d; k += 2) {
      let x = -1;
      if (d === 0) {
        x = 0;
      } else if (k === -d) {
        const down = vf[k + 1 + vfOff];
        if (down >= 0 && down - k <= m) x = down;
      } else if (k === d) {
        const right = vf[k - 1 + vfOff] + 1;
        if (vf[k - 1 + vfOff] >= 0 && right <= n) x = right;
      } else {
        const prevLeft = vf[k - 1 + vfOff];
        const prevRight = vf[k + 1 + vfOff];
        const rightX = prevLeft >= 0 ? prevLeft + 1 : -1;
        const downX = prevRight >= 0 && prevRight - k <= m ? prevRight : -1;
        if (rightX <= n && downX >= 0) {
          x = rightX > downX ? rightX : downX;
        } else if (rightX <= n && prevLeft >= 0) {
          x = rightX;
        } else if (downX >= 0) {
          x = downX;
        }
      }
      if (x < 0) {
        vf[k + vfOff] = -1;
        continue;
      }
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      vf[k + vfOff] = x;
      if (odd) {
        const c = k - delta;
        if (c >= -(d - 1) && c <= d - 1) {
          const bx = vb[c + vbOff];
          if (bx >= 0 && x >= bx) {
            out.a = bx;
            out.b = bx - k;
            return true;
          }
        }
      }
    }
    return false;
  };

  const runBwd = (d: number): boolean => {
    for (let c = -d; c <= d; c += 2) {
      const k = c + delta;
      let x = -1;
      if (d === 0) {
        x = n;
      } else if (c === -d) {
        const next = vb[c + 1 + vbOff];
        const cand = next - 1;
        if (next >= 0 && cand >= 0 && cand - k <= m) x = cand;
      } else if (c === d) {
        const up = vb[c - 1 + vbOff];
        if (up >= 0 && up <= n && up - k >= 0) x = up;
      } else {
        const up = vb[c - 1 + vbOff];
        const next = vb[c + 1 + vbOff];
        const leftX = next >= 0 ? next - 1 : -1;
        const upValid = up >= 0 && up <= n && up - k >= 0;
        const leftValid = leftX >= 0 && leftX - k <= m;
        if (upValid && leftValid) {
          x = leftX < up ? leftX : up;
        } else if (leftValid) {
          x = leftX;
        } else if (upValid) {
          x = up;
        }
      }
      if (x < 0) {
        vb[c + vbOff] = -1;
        continue;
      }
      let y = x - k;
      while (x > 0 && y > 0 && a[a0 + x - 1] === b[b0 + y - 1]) {
        x--;
        y--;
      }
      vb[c + vbOff] = x;
      if (!odd && k >= -d && k <= d) {
        const fx = vf[k + vfOff];
        if (fx >= 0 && fx >= x) {
          out.a = x;
          out.b = y;
          return true;
        }
      }
    }
    return false;
  };

  if (odd) {
    for (let d = 1; d <= maxD; d++) {
      if (2 * d - 1 > maxEdits) return -1;
      if (runFwd(d)) return 1;
      if (d < maxD) runBwd(d);
    }
  } else {
    for (let d = 1; d <= maxD; d++) {
      if (2 * d > maxEdits) return -1;
      runFwd(d);
      if (runBwd(d)) return 1;
    }
  }
  return 0;
}

function findMidpointIntGuarded(
  idA: Int32Array,
  idB: Int32Array,
  a0: number,
  b0: number,
  n: number,
  m: number,
  delta: number,
  odd: boolean,
  maxD: number,
  maxEdits: number,
  vf: Int32Array,
  vb: Int32Array,
  vfOff: number,
  vbOff: number,
  out: Midpoint,
): number {
  const runFwd = (d: number): boolean => {
    for (let k = -d; k <= d; k += 2) {
      let x = -1;
      if (d === 0) {
        x = 0;
      } else if (k === -d) {
        const down = vf[k + 1 + vfOff];
        if (down >= 0 && down - k <= m) x = down;
      } else if (k === d) {
        const right = vf[k - 1 + vfOff] + 1;
        if (vf[k - 1 + vfOff] >= 0 && right <= n) x = right;
      } else {
        const prevLeft = vf[k - 1 + vfOff];
        const prevRight = vf[k + 1 + vfOff];
        const rightX = prevLeft >= 0 ? prevLeft + 1 : -1;
        const downX = prevRight >= 0 && prevRight - k <= m ? prevRight : -1;
        if (rightX <= n && downX >= 0) {
          x = rightX > downX ? rightX : downX;
        } else if (rightX <= n && prevLeft >= 0) {
          x = rightX;
        } else if (downX >= 0) {
          x = downX;
        }
      }
      if (x < 0) {
        vf[k + vfOff] = -1;
        continue;
      }
      let y = x - k;
      while (x < n && y < m && idA[a0 + x] === idB[b0 + y]) {
        x++;
        y++;
      }
      vf[k + vfOff] = x;
      if (odd) {
        const c = k - delta;
        if (c >= -(d - 1) && c <= d - 1) {
          const bx = vb[c + vbOff];
          if (bx >= 0 && x >= bx) {
            out.a = bx;
            out.b = bx - k;
            return true;
          }
        }
      }
    }
    return false;
  };

  const runBwd = (d: number): boolean => {
    for (let c = -d; c <= d; c += 2) {
      const k = c + delta;
      let x = -1;
      if (d === 0) {
        x = n;
      } else if (c === -d) {
        const next = vb[c + 1 + vbOff];
        const cand = next - 1;
        if (next >= 0 && cand >= 0 && cand - k <= m) x = cand;
      } else if (c === d) {
        const up = vb[c - 1 + vbOff];
        if (up >= 0 && up <= n && up - k >= 0) x = up;
      } else {
        const up = vb[c - 1 + vbOff];
        const next = vb[c + 1 + vbOff];
        const leftX = next >= 0 ? next - 1 : -1;
        const upValid = up >= 0 && up <= n && up - k >= 0;
        const leftValid = leftX >= 0 && leftX - k <= m;
        if (upValid && leftValid) {
          x = leftX < up ? leftX : up;
        } else if (leftValid) {
          x = leftX;
        } else if (upValid) {
          x = up;
        }
      }
      if (x < 0) {
        vb[c + vbOff] = -1;
        continue;
      }
      let y = x - k;
      while (x > 0 && y > 0 && idA[a0 + x - 1] === idB[b0 + y - 1]) {
        x--;
        y--;
      }
      vb[c + vbOff] = x;
      if (!odd && k >= -d && k <= d) {
        const fx = vf[k + vfOff];
        if (fx >= 0 && fx >= x) {
          out.a = x;
          out.b = y;
          return true;
        }
      }
    }
    return false;
  };

  if (odd) {
    for (let d = 1; d <= maxD; d++) {
      if (2 * d - 1 > maxEdits) return -1;
      if (runFwd(d)) return 1;
      if (d < maxD) runBwd(d);
    }
  } else {
    for (let d = 1; d <= maxD; d++) {
      if (2 * d > maxEdits) return -1;
      runFwd(d);
      if (runBwd(d)) return 1;
    }
  }
  return 0;
}

function buildUnified(
  a: string[],
  b: string[],
  start: number,
  endA: number,
  endB: number,
  delA: Int32Array,
  addB: Int32Array,
): LineDiff {
  const removals = delA.length;
  const additions = addB.length;
  const suffixUnchanged = a.length - endA;
  const unchanged = a.length - removals;

  if (removals === 0 && additions === 0) {
    return { diff: "", additions: 0, removals: 0, unchanged };
  }

  const midTotalLen = endA - start + additions;
  const totalLen = start + midTotalLen + suffixUnchanged;

  let iA = start;
  let iB = start;
  let d = 0;
  let p = 0;
  let globalIdx = start;

  let hunkStart = -1;
  let hunkEnd = -1;
  const hunks: Array<[number, number]> = [];

  while (iA < endA || iB < endB) {
    if (d < removals && delA[d] === iA) {
      const hStart = Math.max(0, globalIdx - CONTEXT);
      const hEnd = Math.min(totalLen, globalIdx + CONTEXT + 1);
      if (hunkStart >= 0 && hStart <= hunkEnd) {
        if (hEnd > hunkEnd) hunkEnd = hEnd;
      } else {
        if (hunkStart >= 0) hunks.push([hunkStart, hunkEnd]);
        hunkStart = hStart;
        hunkEnd = hEnd;
      }
      iA++;
      d++;
      globalIdx++;
    } else if (p < additions && addB[p] === iB) {
      const hStart = Math.max(0, globalIdx - CONTEXT);
      const hEnd = Math.min(totalLen, globalIdx + CONTEXT + 1);
      if (hunkStart >= 0 && hStart <= hunkEnd) {
        if (hEnd > hunkEnd) hunkEnd = hEnd;
      } else {
        if (hunkStart >= 0) hunks.push([hunkStart, hunkEnd]);
        hunkStart = hStart;
        hunkEnd = hEnd;
      }
      iB++;
      p++;
      globalIdx++;
    } else {
      iA++;
      iB++;
      globalIdx++;
    }
  }
  if (hunkStart >= 0) {
    hunks.push([hunkStart, hunkEnd]);
  }

  const out = ["--- before", "+++ after"];

  let curGlobal = start;
  iA = start;
  iB = start;
  d = 0;
  p = 0;

  for (let h = 0; h < hunks.length; h++) {
    const [hStart, hEnd] = hunks[h];

    while (curGlobal < hStart) {
      if (d < removals && delA[d] === iA) {
        iA++;
        d++;
      } else if (p < additions && addB[p] === iB) {
        iB++;
        p++;
      } else {
        iA++;
        iB++;
      }
      curGlobal++;
    }

    const oldStart = iA + 1;
    const newStart = iB + 1;
    let oldCount = 0;
    let newCount = 0;
    const hdrIdx = out.length;
    out.push("");

    while (curGlobal < hEnd) {
      if (d < removals && delA[d] === iA) {
        oldCount++;
        out.push(`-${a[iA]}`);
        iA++;
        d++;
      } else if (p < additions && addB[p] === iB) {
        newCount++;
        out.push(`+${b[iB]}`);
        iB++;
        p++;
      } else {
        oldCount++;
        newCount++;
        out.push(` ${a[iA]}`);
        iA++;
        iB++;
      }
      curGlobal++;
    }

    const hdrOld = oldCount === 0 ? oldStart - 1 : oldStart;
    const hdrNew = newCount === 0 ? newStart - 1 : newStart;
    out[hdrIdx] = `@@ -${hdrOld},${oldCount} +${hdrNew},${newCount} @@`;
  }

  return {
    diff: out.join("\n"),
    additions,
    removals,
    unchanged,
  };
}
