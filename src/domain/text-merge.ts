export interface TextMergeInput { base: Uint8Array; local: Uint8Array; remote: Uint8Array }
export type TextMergeResult =
  | { kind: "clean"; bytes: Uint8Array }
  | { kind: "conflict"; bytes: Uint8Array }
  | { kind: "unsupported"; reason: string };

interface Change { start: number; end: number; replacement: string[] }
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

// This bounds the optional diff3 cache, never the file transfer itself.
const MAX_MERGE_BYTES = 1024 * 1024;
const MAX_MERGE_LINES = 10_000;
const MAX_DIFF_CELLS = 4_000_000;
const BINARY_EXTENSION = /\.(?:a?png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|heif|psd|pdf|mp[34]|m4[av]|aac|ogg|opus|flac|wav|mov|mkv|avi|webm|zip|7z|rar|tar|gz|bz2|xz|epub|mobi|azw3?|docx?|xlsx?|pptx?|od[stp]|woff2?|ttf|otf|db|sqlite3?|wasm|bin|exe|dmg|apk)$/i;

export function mayStoreMergeBase(path: string, size: number): boolean {
  return size >= 0 && size <= MAX_MERGE_BYTES && !BINARY_EXTENSION.test(path);
}

export function isMergeBase(path: string, bytes: Uint8Array): boolean {
  return mayStoreMergeBase(path, bytes.length) && decode(bytes) !== undefined;
}

function decode(bytes: Uint8Array): string | undefined {
  if (bytes.length > MAX_MERGE_BYTES || bytes.includes(0)) return undefined;
  try {
    const text = decoder.decode(bytes).replace(/^\uFEFF/, "");
    let lines = 1;
    for (const _ of text.matchAll(/\r\n|\n|\r/g)) if (++lines > MAX_MERGE_LINES) return undefined;
    return text;
  } catch { return undefined; }
}

interface SplitText { lines: string[]; newline: string; finalNewline: boolean }
function splitText(text: string): SplitText {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = /(?:\r\n|\n|\r)$/.test(text);
  const lines = text.split(/\r\n|\n|\r/);
  if (finalNewline) lines.pop();
  return { lines, newline, finalNewline };
}

/** Returns a compact sequence of base ranges replaced by the side. */
function diff(base: string[], side: string[]): Change[] | undefined {
  const rows = base.length + 1, cols = side.length + 1;
  if (rows * cols > MAX_DIFF_CELLS) {
    // Keep small edits in long notes mergeable without allocating a quadratic
    // table for the entire file. Bail out before allocation on a large rewrite.
    let start = 0, end = 0;
    const common = Math.min(base.length, side.length);
    while (start < common && base[start] === side[start]) start++;
    while (end < common - start && base[base.length - end - 1] === side[side.length - end - 1]) end++;
    if ((rows - start - end) * (cols - start - end) > MAX_DIFF_CELLS) return undefined;
    const edits = diff(base.slice(start, base.length - end), side.slice(start, side.length - end));
    return edits?.map(edit => ({ ...edit, start: edit.start + start, end: edit.end + start }));
  }
  const table = Array.from({ length: rows }, () => new Uint32Array(cols));
  for (let i = base.length - 1; i >= 0; i--) for (let j = side.length - 1; j >= 0; j--) {
    table[i]![j] = base[i] === side[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  }
  const changes: Change[] = [];
  let i = 0, j = 0, start = -1, replacement: string[] = [];
  const flush = () => { if (start >= 0) changes.push({ start, end: i, replacement }); start = -1; replacement = []; };
  while (i < base.length || j < side.length) {
    if (i < base.length && j < side.length && base[i] === side[j]) { flush(); i++; j++; continue; }
    if (start < 0) start = i;
    if (j < side.length && (i >= base.length || table[i]![j + 1]! >= table[i + 1]![j]!)) replacement.push(side[j++]!);
    else i++;
  }
  flush();
  return changes;
}
function same(a: string[], b: string[]): boolean { return a.length === b.length && a.every((line, i) => line === b[i]); }
function render(lines: string[], newline: string, finalNewline: boolean): Uint8Array {
  return encoder.encode(lines.join(newline) + (finalNewline ? newline : ""));
}
function isInsertion(change: Change): boolean { return change.start === change.end; }
function intersects(left: Change, right: Change): boolean {
  if (isInsertion(left) && isInsertion(right)) return left.start === right.start;
  if (isInsertion(left)) return left.start >= right.start && left.start <= right.end;
  if (isInsertion(right)) return right.start >= left.start && right.start <= left.end;
  return left.start < right.end && right.start < left.end;
}

/** Deterministic line-oriented diff3 merge for UTF-8 text. */
export function mergeText(input: TextMergeInput): TextMergeResult {
  const baseText = decode(input.base), localText = decode(input.local), remoteText = decode(input.remote);
  if (baseText === undefined || localText === undefined || remoteText === undefined) {
    return { kind: "unsupported", reason: "内容超出合并范围或并非 UTF-8 文本" };
  }
  const base = splitText(baseText), local = splitText(localText), remote = splitText(remoteText);
  const localChanges = diff(base.lines, local.lines), remoteChanges = diff(base.lines, remote.lines);
  if (!localChanges || !remoteChanges) return { kind: "unsupported", reason: "文本改写范围过大，保留冲突副本" };
  if (!localChanges.length) return { kind: "clean", bytes: input.remote.slice() };
  if (!remoteChanges.length) return { kind: "clean", bytes: input.local.slice() };
  const result: string[] = [];
  let hasConflicts = false;
  let li = 0, ri = 0, cursor = 0;
  // Apply a side's edits over the whole common interval, including the
  // unchanged lines before, between and after its replacement hunks.
  const reconstruct = (changes: Change[], lo: number, hi: number, end: number) => {
    const lines: string[] = [];
    let position = cursor;
    for (let i = lo; i < hi; i++) {
      const change = changes[i]!;
      lines.push(...base.lines.slice(position, change.start), ...change.replacement);
      position = change.end;
    }
    lines.push(...base.lines.slice(position, end));
    return lines;
  };
  while (li < localChanges.length || ri < remoteChanges.length) {
    const left = localChanges[li], right = remoteChanges[ri];
    if (!left || !right || !intersects(left, right)) {
      const next = !right || (left && left.start < right.start) ? localChanges[li++]! : remoteChanges[ri++]!;
      result.push(...base.lines.slice(cursor, next.start), ...next.replacement);
      cursor = next.end;
      continue;
    }
    const start = Math.min(left.start, right.start);
    result.push(...base.lines.slice(cursor, start));
    cursor = start;
    const l0 = li++, r0 = ri++;
    // Hunks on each side are ordered and disjoint. Grow both ends until
    // neither side bridges the next hunk of the other side.
    while (true) {
      if (li < localChanges.length && intersects(localChanges[li]!, remoteChanges[ri - 1]!)) { li++; continue; }
      if (ri < remoteChanges.length && intersects(remoteChanges[ri]!, localChanges[li - 1]!)) { ri++; continue; }
      break;
    }
    const end = Math.max(localChanges[li - 1]!.end, remoteChanges[ri - 1]!.end);
    const a = reconstruct(localChanges, l0, li, end);
    const b = reconstruct(remoteChanges, r0, ri, end);
    if (same(a, b)) result.push(...a);
    else {
      result.push("<<<<<<< LOCAL", ...a, "=======", ...b, ">>>>>>> REMOTE");
      hasConflicts = true;
    }
    cursor = end;
  }
  result.push(...base.lines.slice(cursor));
  const newline = base.newline || local.newline || remote.newline || "\n";
  const finalNewline = base.finalNewline || local.finalNewline || remote.finalNewline;
  return hasConflicts ? { kind: "conflict", bytes: render(result, newline, finalNewline) }
    : { kind: "clean", bytes: render(result, newline, finalNewline) };
}
