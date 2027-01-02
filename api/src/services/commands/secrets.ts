import type { CDPSession } from "puppeteer-core";

export const SECRET_MASK = "••••••••";

const SPREAD_SECRET_LENGTH = 4;

const SECRET_CHARS = 100_000;

const REGEX_SCAN_MIN_TEXT_LENGTH = 256;

const REGEX_SCAN_MAX_VARIANTS = 2_048;

export const SECRET_FIELD = `(element) =>
  (element instanceof HTMLInputElement && element.type === "password") ||
  ((element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    (element.isContentEditable && element.hasAttribute("contenteditable"))) &&
    !["", "none"].includes(window.getComputedStyle(element).webkitTextSecurity || ""))`;

export const IN_SECRET = `(element) => {
  const secret = ${SECRET_FIELD};
  for (let node = element; node; node = node.parentElement) {
    if (secret(node)) {
      return true;
    }
  }
  return false;
}`;

const COLLECT_SECRETS = `(root, values) => {
  const secret = ${SECRET_FIELD};
  const add = (element) => {
    const forms =
      element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? [element.value]
        : [element.textContent, element.innerText];
    for (const form of forms) {
      if (form && !values.includes(form)) {
        values.push(form);
      }
    }
  };
  const visit = (node) => {
    for (const element of node.querySelectorAll("*")) {
      if (secret(element)) {
        add(element);
      }
      if (element.shadowRoot) {
        visit(element.shadowRoot);
      }
    }
  };
  if (root instanceof Element && secret(root)) {
    add(root);
  }
  visit(root);
  return values;
}`;

export const SECRET_VALUES = `function () {
  return (${COLLECT_SECRETS})(this && this.ownerDocument ? this.ownerDocument : document, []);
}`;

const SECRETS_WITHIN = `function () {
  return (${COLLECT_SECRETS})(this, []);
}`;

export function hideSecrets(
  text: string,
  secrets: string[],
  minimum = SPREAD_SECRET_LENGTH,
): string {
  return secretMask(secrets, minimum)(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function needsWhitespaceNormalization(secret: string): boolean {
  const len = secret.length;
  if (len === 0) {
    return false;
  }
  const first = secret.charCodeAt(0);
  const last = secret.charCodeAt(len - 1);
  if (first <= 32 || first === 160 || last <= 32 || last === 160) {
    return true;
  }
  let prevSpace = false;
  for (let i = 1; i < len - 1; i++) {
    const code = secret.charCodeAt(i);
    if (code <= 32 || code === 160) {
      if (code !== 32 || prevSpace) {
        return true;
      }
      prevSpace = true;
    } else {
      prevSpace = false;
    }
  }
  return false;
}

function mergeIntervals(text: string, starts: number[], ends: number[]): string {
  const count = starts.length;
  if (count === 0) {
    return text;
  }
  if (count === 1) {
    return text.slice(0, starts[0]) + SECRET_MASK + text.slice(ends[0]);
  }
  let sortedDisjoint = true;
  for (let i = 1; i < count; i++) {
    if (starts[i] < ends[i - 1]) {
      sortedDisjoint = false;
      break;
    }
  }
  if (sortedDisjoint) {
    const parts: string[] = [];
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const start = starts[i];
      const end = ends[i];
      if (start > offset) {
        parts.push(text.slice(offset, start));
      }
      parts.push(SECRET_MASK);
      offset = end;
    }
    if (offset < text.length) {
      parts.push(text.slice(offset));
    }
    return parts.join("");
  }
  const order = Array.from({ length: count }, (_, index) => index).sort(
    (a, b) => starts[a] - starts[b] || ends[b] - ends[a],
  );
  const parts: string[] = [];
  let until = 0;
  for (let k = 0; k < count; k++) {
    const idx = order[k];
    const start = starts[idx];
    const end = ends[idx];
    if (end <= until) {
      continue;
    }
    if (start >= until) {
      if (start > until) {
        parts.push(text.slice(until, start));
      }
      parts.push(SECRET_MASK);
      until = end;
    } else {
      until = end;
    }
  }
  if (until < text.length) {
    parts.push(text.slice(until));
  }
  return parts.join("");
}

export function secretMask(
  secrets: string[],
  minimum = SPREAD_SECRET_LENGTH,
): (text: string) => string {
  const variants: string[] = [];
  const seen = new Set<string>();
  let budget = SECRET_CHARS;
  for (let i = 0; i < secrets.length; i++) {
    const secret = secrets[i];
    if (secret.length >= minimum && secret.length <= budget && !seen.has(secret)) {
      seen.add(secret);
      variants.push(secret);
      budget -= secret.length;
      if (budget <= 0) {
        break;
      }
    }
    const normalized = needsWhitespaceNormalization(secret)
      ? secret.replace(/\s+/g, " ").trim()
      : secret;
    if (
      normalized !== secret &&
      normalized.length >= minimum &&
      normalized.length <= budget &&
      !seen.has(normalized)
    ) {
      seen.add(normalized);
      variants.push(normalized);
      budget -= normalized.length;
    }
  }

  if (variants.length === 0) {
    return (text) => text;
  }

  // Single-pattern fast path: delegate scanning to V8's native SIMD String.prototype.indexOf
  // while keeping overlapping match semantics identical to Aho-Corasick.
  if (variants.length === 1) {
    const needle = variants[0];
    const needleLength = needle.length;
    return (text) => {
      let at = text.indexOf(needle);
      if (at < 0) {
        return text;
      }
      const parts: string[] = [];
      let until = 0;
      while (at >= 0) {
        const end = at + needleLength;
        if (at >= until) {
          if (at > until) {
            parts.push(text.slice(until, at));
          }
          parts.push(SECRET_MASK);
          until = end;
        } else if (end > until) {
          until = end;
        }
        at = text.indexOf(needle, at + 1);
      }
      if (until < text.length) {
        parts.push(text.slice(until));
      }
      return parts.join("");
    };
  }

  // Build a compact flat Typed-Array Aho-Corasick trie (zero JS Map / HeapNumber lookups)
  // with O(S) BFS failure links.
  let cap = 256;
  let numStates = 1;
  let edgeCap = 256;
  let numEdges = 0;
  let fail = new Int32Array(cap);
  let longest = new Int32Array(cap);
  let head = new Int32Array(cap).fill(-1);
  let edgeChar = new Int32Array(edgeCap);
  let edgeTo = new Int32Array(edgeCap);
  let edgeNext = new Int32Array(edgeCap);
  const rootAscii = new Int32Array(128);
  let maxLen = 0;

  for (let v = 0; v < variants.length; v++) {
    const variant = variants[v];
    if (variant.length > maxLen) {
      maxLen = variant.length;
    }
    let state = 0;
    for (let i = 0; i < variant.length; i++) {
      const ch = variant.charCodeAt(i);
      let edge = head[state];
      let next = -1;
      while (edge >= 0) {
        if (edgeChar[edge] === ch) {
          next = edgeTo[edge];
          break;
        }
        edge = edgeNext[edge];
      }
      if (next < 0) {
        next = numStates++;
        if (next === cap) {
          cap *= 2;
          const nextFail = new Int32Array(cap);
          nextFail.set(fail);
          fail = nextFail;
          const nextLongest = new Int32Array(cap);
          nextLongest.set(longest);
          longest = nextLongest;
          const nextHead = new Int32Array(cap).fill(-1);
          nextHead.set(head);
          head = nextHead;
        }
        if (numEdges === edgeCap) {
          edgeCap *= 2;
          const nextChar = new Int32Array(edgeCap);
          nextChar.set(edgeChar);
          edgeChar = nextChar;
          const nextTo = new Int32Array(edgeCap);
          nextTo.set(edgeTo);
          edgeTo = nextTo;
          const nextLink = new Int32Array(edgeCap);
          nextLink.set(edgeNext);
          edgeNext = nextLink;
        }
        edgeChar[numEdges] = ch;
        edgeTo[numEdges] = next;
        edgeNext[numEdges] = head[state];
        head[state] = numEdges++;
        if (state === 0 && ch < 128) {
          rootAscii[ch] = next;
        }
      }
      state = next;
    }
    if (variant.length > longest[state]) {
      longest[state] = variant.length;
    }
  }

  const queue = new Int32Array(numStates);
  let qHead = 0;
  let qTail = 0;
  queue[qTail++] = 0;
  while (qHead < qTail) {
    const u = queue[qHead++];
    for (let e = head[u]; e >= 0; e = edgeNext[e]) {
      const v = edgeTo[e];
      const ch = edgeChar[e];
      let candidate = fail[u];
      let target = 0;
      while (candidate !== 0) {
        for (let fe = head[candidate]; fe >= 0; fe = edgeNext[fe]) {
          if (edgeChar[fe] === ch) {
            target = edgeTo[fe];
            break;
          }
        }
        if (target !== 0) {
          break;
        }
        candidate = fail[candidate];
      }
      if (target === 0 && u !== 0) {
        for (let fe = head[0]; fe >= 0; fe = edgeNext[fe]) {
          if (edgeChar[fe] === ch) {
            target = edgeTo[fe];
            break;
          }
        }
      }
      fail[v] = target;
      if (longest[target] > longest[v]) {
        longest[v] = longest[target];
      }
      queue[qTail++] = v;
    }
  }

  const step = (state: number, code: number): number => {
    if (state === 0) {
      if (code < 128) {
        return rootAscii[code];
      }
      for (let e = head[0]; e >= 0; e = edgeNext[e]) {
        if (edgeChar[e] === code) {
          return edgeTo[e];
        }
      }
      return 0;
    }
    for (let e = head[state]; e >= 0; e = edgeNext[e]) {
      if (edgeChar[e] === code) {
        return edgeTo[e];
      }
    }
    let s = fail[state];
    while (s !== 0) {
      for (let e = head[s]; e >= 0; e = edgeNext[e]) {
        if (edgeChar[e] === code) {
          return edgeTo[e];
        }
      }
      s = fail[s];
    }
    if (code < 128) {
      return rootAscii[code];
    }
    for (let e = head[0]; e >= 0; e = edgeNext[e]) {
      if (edgeChar[e] === code) {
        return edgeTo[e];
      }
    }
    return 0;
  };

  const scanTrie = (text: string): string => {
    let state = 0;
    const starts: number[] = [];
    const ends: number[] = [];
    const len = text.length;
    for (let i = 0; i < len; i++) {
      state = step(state, text.charCodeAt(i));
      const matchLen = longest[state];
      if (matchLen > 0) {
        starts.push(i + 1 - matchLen);
        ends.push(i + 1);
      }
    }
    return mergeIntervals(text, starts, ends);
  };

  // For long strings (e.g. multi-MB HTML/Markdown), lazily compile a literal alternation RegExp
  // so V8's native SIMD Irregexp engine skips non-matching regions at multi-GB/s speed.
  // Around each match, run the exact trie over [mStart - maxLen + 1 .. curEnd] until state === 0
  // so overlapping and nested secrets produce the exact same union cover as full Aho-Corasick.
  let regex: RegExp | null = null;
  let regexDisabled = variants.length > REGEX_SCAN_MAX_VARIANTS;

  const scanHybrid = (text: string, re: RegExp): string => {
    re.lastIndex = 0;
    const first = re.exec(text);
    if (!first) {
      return text;
    }
    const len = text.length;
    const starts: number[] = [];
    const ends: number[] = [];
    let match: RegExpExecArray | null = first;
    while (match) {
      const mStart = match.index;
      let curEnd = mStart + match[0].length;
      const winStart = mStart >= maxLen ? mStart - maxLen + 1 : 0;
      let state = 0;
      for (let i = winStart; i < len; i++) {
        state = step(state, text.charCodeAt(i));
        const matchLen = longest[state];
        if (matchLen > 0) {
          const endPos = i + 1;
          const startPos = endPos - matchLen;
          if (endPos > mStart) {
            starts.push(startPos);
            ends.push(endPos);
            if (endPos > curEnd) {
              curEnd = endPos;
            }
          }
        }
        if (i + 1 >= curEnd && state === 0) {
          break;
        }
      }
      re.lastIndex = curEnd;
      match = re.exec(text);
    }
    return mergeIntervals(text, starts, ends);
  };

  return (text) => {
    if (text.length === 0) {
      return text;
    }
    if (text.length >= REGEX_SCAN_MIN_TEXT_LENGTH && !regexDisabled) {
      if (!regex) {
        try {
          regex = new RegExp(variants.map(escapeRegExp).join("|"), "g");
        } catch {
          regexDisabled = true;
        }
      }
      if (regex) {
        return scanHybrid(text, regex);
      }
    }
    return scanTrie(text);
  };
}

function escapeHtmlForm(secret: string, attributeMode: boolean): string {
  let result = "";
  let last = 0;
  const len = secret.length;
  for (let i = 0; i < len; i++) {
    const code = secret.charCodeAt(i);
    let replacement: string | null = null;
    if (code === 38) {
      replacement = "&amp;";
    } else if (attributeMode) {
      if (code === 34) {
        replacement = "&quot;";
      } else if (code === 160) {
        replacement = "&nbsp;";
      }
    } else if (code === 60) {
      replacement = "&lt;";
    } else if (code === 62) {
      replacement = "&gt;";
    } else if (code === 160) {
      replacement = "&nbsp;";
    }
    if (replacement !== null) {
      result += secret.slice(last, i) + replacement;
      last = i + 1;
    }
  }
  return last === 0 ? secret : result + secret.slice(last);
}

export function htmlForms(secrets: string[]): string[] {
  const forms: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!seen.has(value)) {
      seen.add(value);
      forms.push(value);
    }
  };
  for (let i = 0; i < secrets.length; i++) {
    const secret = secrets[i];
    add(secret);
    add(escapeHtmlForm(secret, false));
    const attribute = escapeHtmlForm(secret, true);
    add(attribute);
    if (attribute.includes("<") || attribute.includes(">")) {
      add(attribute.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    }
  }
  return forms;
}

let scans = 0;

export function secretsNear(session: CDPSession, backendNodeId: number): Promise<string[]> {
  return collectFrom(session, backendNodeId, SECRET_VALUES);
}

export function secretsWithin(session: CDPSession, backendNodeId: number): Promise<string[]> {
  return collectFrom(session, backendNodeId, SECRETS_WITHIN);
}

async function collectFrom(
  session: CDPSession,
  backendNodeId: number,
  functionDeclaration: string,
): Promise<string[]> {
  const group = `steel-secrets-${++scans}`;
  try {
    const { object } = await session.send("DOM.resolveNode", {
      backendNodeId,
      objectGroup: group,
    });
    const { result } = await session.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration,
      returnByValue: true,
    });
    return Array.isArray(result.value) ? result.value : [];
  } catch {
    return [];
  } finally {
    await session.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => undefined);
  }
}
