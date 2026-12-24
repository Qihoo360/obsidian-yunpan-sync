import { describe, expect, it } from "vitest";
import { mergeText } from "../src/domain/text-merge.js";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

describe("text merge", () => {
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
