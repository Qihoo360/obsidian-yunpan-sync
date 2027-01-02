import { describe, expect, it } from "vitest";
import { isMergeBase, mergeText } from "../src/domain/text-merge.js";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

describe("text merge", () => {
  it("keeps only bounded UTF-8 bases and avoids quadratic tables for whole-note rewrites", () => {
    expect(isMergeBase("README", bytes("plain text"))).toBe(true);
    expect(isMergeBase("notes.canvas", bytes("{}"))).toBe(true);
    expect(isMergeBase("paper.PDF", bytes("%PDF"))).toBe(false);
    expect(isMergeBase("large.md", bytes("x".repeat(1024 * 1024)))).toBe(true);
    expect(isMergeBase("large.md", bytes("x".repeat(1024 * 1024 + 1)))).toBe(false);
    expect(isMergeBase("lines.md", bytes("\n".repeat(20_000)))).toBe(false);
    expect(mergeText({ base: bytes("a\n".repeat(3000)), local: bytes("b\n".repeat(3000)),
      remote: bytes("c\n".repeat(3000)) }).kind).toBe("unsupported");
  });

  it("merges isolated changes in a long note without dropping the last remote edit", () => {
    const base = Array.from({ length: 5000 }, (_, i) => "line " + i).join("\n");
    const local = base.replace("line 101\n", "local\n");
    const remote = base.replace("line 4800\n", "remote\n");
    const result = mergeText({ base: bytes(base), local: bytes(local), remote: bytes(remote) });
    expect(result.kind).toBe("clean");
    if (result.kind === "clean") expect(text(result.bytes)).toBe(local.replace("line 4800\n", "remote\n"));
  });

  it("merges independent hunks", () => {
    const result = mergeText({ base: bytes("a\nb\nc\nd\n"), local: bytes("A\nb\nc\nD\n"), remote: bytes("a\nB\nc\nd\n") });
    expect(result.kind).toBe("clean");
    if (result.kind === "clean") expect(text(result.bytes)).toBe("A\nB\nc\nD\n");
  });
  it("detects overlapping edits and emits stable markers", () => {
    const result = mergeText({ base: bytes("a\nb\n"), local: bytes("a\nlocal\n"), remote: bytes("a\nremote\n") });
    expect(result.kind).toBe("conflict");
    if (result.kind === "conflict") expect(text(result.bytes)).toBe("a\n<<<<<<< LOCAL\nlocal\n=======\nremote\n>>>>>>> REMOTE\n");
  });
  it("accepts equal edits and insertion conflicts", () => {
    expect(mergeText({ base: bytes("a\n"), local: bytes("A\n"), remote: bytes("A\n") }).kind).toBe("clean");
    const result = mergeText({ base: bytes("a\nb\n"), local: bytes("a\nx\nb\n"), remote: bytes("a\ny\nb\n") });
    expect(result.kind).toBe("conflict");
  });
  it("preserves UTF-8 and rejects binary data", () => {
    const result = mergeText({ base: bytes("中文\n"), local: bytes("中文本地\n"), remote: bytes("中文云端\n") });
    expect(result.kind).toBe("conflict");
    expect(mergeText({ base: new Uint8Array([0xff]), local: bytes("x"), remote: bytes("y") }).kind).toBe("unsupported");
    expect(mergeText({ base: new Uint8Array([0]), local: bytes("x"), remote: bytes("y") }).kind).toBe("unsupported");
  });
});

describe("overlapping diff3 ranges", () => {
  it.each([true, false])("keeps unchanged lines inside a conflict on either side (local=%s)", local => {
    const partial = "left-A\nB\nleft-C\n";
    const rewrite = "right-ABC\n";
    const a = local ? partial : rewrite, b = local ? rewrite : partial;
    const result = mergeText({ base: bytes("A\nB\nC\nD\n"), local: bytes(a + "D\n"), remote: bytes(b + "D\n") });
    expect(result.kind).toBe("conflict");
    if (result.kind === "conflict") expect(text(result.bytes)).toBe(
      "<<<<<<< LOCAL\n" + a + "=======\n" + b + ">>>>>>> REMOTE\nD\n");
  });

  it("walks transitive overlaps in both directions, retaining unedited context", () => {
    const left = "A1\nC\nD1\nG\nH1\n", right = "A\nB1\nE\nF1\nH\n";
    const result = mergeText({ base: bytes("A\nB\nC\nD\nE\nF\nG\nH\n"), local: bytes(left), remote: bytes(right) });
    expect(result.kind).toBe("conflict");
    if (result.kind === "conflict") expect(text(result.bytes)).toBe(
      "<<<<<<< LOCAL\nA1\nC\nD1\nG\n=======\nA\nB1\nE\nF1\n>>>>>>> REMOTE\nH1\n");
  });
});
