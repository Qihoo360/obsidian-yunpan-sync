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
  const conflicts: Array<{ local: Change; remote: Change }> = [];
  let li = 0, ri = 0, cursor = 0;
  while (li < localChanges.length || ri < remoteChanges.length) {
    const left = localChanges[li], right = remoteChanges[ri];
    if (!right || (left && left.start < right.start)) {
      if (right && intersects(left!, right)) {
        const end = Math.max(left!.end, right.end);
        result.push(...base.lines.slice(cursor, Math.min(left!.start, right.start)));
        if (left!.start === right.start && left!.end === right.end && same(left!.replacement, right.replacement)) {
          result.push(...left!.replacement);
        } else {
          result.push("<<<<<<< LOCAL", ...left!.replacement, "=======", ...right.replacement, ">>>>>>> REMOTE");
          conflicts.push({ local: left!, remote: right });
        }
        cursor = Math.max(cursor, end); li++; ri++;
      } else { result.push(...base.lines.slice(cursor, left!.start), ...left!.replacement); cursor = left!.end; li++; }
    } else if (!left || right.start < left.start) {
      if (left && intersects(right!, left)) {
        const end = Math.max(left!.end, right!.end);
        result.push(...base.lines.slice(cursor, Math.min(left!.start, right!.start)));
        result.push("<<<<<<< LOCAL", ...left!.replacement, "=======", ...right!.replacement, ">>>>>>> REMOTE");
        conflicts.push({ local: left!, remote: right! });
        cursor = Math.max(cursor, end); li++; ri++;
      } else { result.push(...base.lines.slice(cursor, right!.start), ...right!.replacement); cursor = right!.end; ri++; }
    } else {
      // Same start with different ranges. Consume all overlapping hunks so a
      // chain of edits produces one stable conflict block.
      let lend = left!.end, rend = right!.end;
      let lgroup = left!, rgroup = right!;
      while (li + 1 < localChanges.length && localChanges[li + 1]!.start <= rend) { li++; lend = Math.max(lend, localChanges[li]!.end); lgroup = { start: lgroup.start, end: lend, replacement: lgroup.replacement.concat(localChanges[li]!.replacement) }; }
      while (ri + 1 < remoteChanges.length && remoteChanges[ri + 1]!.start <= lend) { ri++; rend = Math.max(rend, remoteChanges[ri]!.end); rgroup = { start: rgroup.start, end: rend, replacement: rgroup.replacement.concat(remoteChanges[ri]!.replacement) }; }
      result.push(...base.lines.slice(cursor, left!.start));
      if (lgroup.start === rgroup.start && lgroup.end === rgroup.end && same(lgroup.replacement, rgroup.replacement)) result.push(...lgroup.replacement);
      else { result.push("<<<<<<< LOCAL", ...lgroup.replacement, "=======", ...rgroup.replacement, ">>>>>>> REMOTE"); conflicts.push({ local: lgroup, remote: rgroup }); }
      cursor = Math.max(cursor, lend, rend); li++; ri++;
    }
  }
  result.push(...base.lines.slice(cursor));
  const newline = base.newline || local.newline || remote.newline || "\n";
  const finalNewline = base.finalNewline || local.finalNewline || remote.finalNewline;
  return conflicts.length ? { kind: "conflict", bytes: render(result, newline, finalNewline) }
    : { kind: "clean", bytes: render(result, newline, finalNewline) };
}
