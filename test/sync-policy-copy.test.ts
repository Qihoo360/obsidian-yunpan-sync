import { describe, expect, it } from "vitest";
import {
  CONFLICT_STRATEGY_LABELS,
  SYNC_POLICY_BASIS,
  SYNC_POLICY_DESCRIPTIONS,
  SYNC_POLICY_RISK,
  SYNC_STRATEGY_LABELS,
  confirmButtonLabel,
  conflictStrategyDescription,
} from "../src/domain/sync-policy-copy.js";
import type { ConflictStrategy, SyncStrategy } from "../src/settings.js";

describe("sync policy copy", () => {
  const strategies: SyncStrategy[] = ["two-way", "send-only", "send-only-overwrite-remote", "receive-only", "receive-only-restore-local"];
  const conflicts: ConflictStrategy[] = ["clean-merge", "merge-with-markers", "local-wins", "remote-wins"];

  it("contains complete descriptions for every sync strategy", () => {
    for (const strategy of strategies) {
      const description = SYNC_POLICY_DESCRIPTIONS[strategy];
      expect(SYNC_STRATEGY_LABELS[strategy]).toBeTruthy();
      expect(description.title).toBeTruthy();
      expect(description.rules.length).toBeGreaterThan(0);
      expect(description.suitability).toContain("适合");
      for (const rule of description.rules) {
        expect(rule.situation).toBeTruthy();
        expect(rule.handling).toBeTruthy();
      }
    }
  });

  it("warns before both destructive strategies", () => {
    expect(SYNC_POLICY_DESCRIPTIONS["send-only-overwrite-remote"].warning).toContain("删除云端");
    expect(SYNC_POLICY_DESCRIPTIONS["receive-only-restore-local"].warning).toContain("删除本地");
  });

  it("includes shared basis and risk copy", () => {
    expect(SYNC_POLICY_BASIS).toContain("上次同步记录");
    expect(SYNC_POLICY_BASIS).toContain("内容哈希");
    expect(SYNC_POLICY_BASIS).toContain("大小和修改时间");
    expect(SYNC_POLICY_BASIS).not.toMatch(/宽松模式|严格模式/);
    expect(SYNC_POLICY_RISK).toContain("目标端独立修改或删除");
    expect(SYNC_POLICY_RISK).toContain("备份");
  });

  it("describes every conflict strategy and the text limitation", () => {
    for (const strategy of conflicts) {
      expect(CONFLICT_STRATEGY_LABELS[strategy]).toBeTruthy();
      expect(conflictStrategyDescription(strategy)).toBeTruthy();
    }
    expect(conflictStrategyDescription("merge-with-markers")).toContain("冲突标记");
  });

  it("uses the requested confirmation labels", () => {
    expect(confirmButtonLabel("two-way", "manual")).toBe("确认同步");
    expect(confirmButtonLabel("send-only", "manual")).toBe("仅发送");
    expect(confirmButtonLabel("send-only-overwrite-remote", "manual")).toBe("覆盖云端并发送");
    expect(confirmButtonLabel("receive-only", "manual")).toBe("仅接收");
    expect(confirmButtonLabel("receive-only-restore-local", "manual")).toBe("还原本地并接收");
    expect(confirmButtonLabel("two-way", "settings")).toBe("确认");
  });
});
