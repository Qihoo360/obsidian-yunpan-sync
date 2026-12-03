import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, normalizeSettings, WORKSPACE_FILTER_RULES, WORKSPACE_FILTER_VERSION, type FilterRule } from "../src/settings.js";
import { compilePathFilter, explainIgnoredPath, shouldIgnorePath } from "../src/domain/paths.js";

const paths = WORKSPACE_FILTER_RULES.map(rule => rule.pattern);
const filter = (settings = normalizeSettings({ syncObsidianConfig: true })) => ({
  syncObsidianConfig: settings.syncObsidianConfig, filterRules: settings.filterRules,
});

describe("workspace default exclusions", () => {
  it.each([false, true])("adds workspace defaults once on fresh installations (mobile=%s)", mobile => {
    const settings = normalizeSettings(null, mobile);
    expect(settings.workspaceFilterVersion).toBe(WORKSPACE_FILTER_VERSION);
    for (const rule of WORKSPACE_FILTER_RULES) {
      expect(settings.filterRules.filter(candidate => candidate.id === rule.id)).toEqual([rule]);
    }
    expect(normalizeSettings(settings, mobile)).toEqual(settings);
    expect(DEFAULT_SETTINGS.filterRules.find(rule => rule.id === "default-1")?.pattern).toBe("**/*.nutstore-sync-*.download");
    expect(DEFAULT_SETTINGS.filterRules.find(rule => rule.id === "default-16")?.pattern).toBe("**/.claude");
  });

  it.each([false, true])("migrates saved rules before existing rules without mutating them (mobile=%s)", mobile => {
    const existing: FilterRule[] = [{ id: "mine", pattern: "**/*.log", enabled: true, action: "exclude", caseSensitive: false }];
    const settings = normalizeSettings({ filterRules: existing }, mobile);
    expect(settings.filterRules.slice(0, 3)).toEqual(WORKSPACE_FILTER_RULES);
    expect(settings.filterRules.at(-1)).toEqual(existing[0]);
    expect(existing).toHaveLength(1);
    expect(normalizeSettings(settings, mobile)).toEqual(settings);
  });

  it("does not duplicate an equivalent disabled exclusion or re-enable it", () => {
    const existing: FilterRule = { id: "manual", pattern: "/.OBSIDIAN\\workspace.json", enabled: false, action: "exclude", caseSensitive: false };
    const settings = normalizeSettings({ syncObsidianConfig: true, filterRules: [existing] });
    expect(settings.filterRules).toHaveLength(3);
    expect(settings.filterRules.at(-1)).toEqual(existing);
    expect(shouldIgnorePath(paths[0]!, filter(settings))).toBe(false);
  });

  it("does not treat a differently cased case-sensitive exclusion as equivalent", () => {
    const settings = normalizeSettings({ filterRules: [{ id: "manual", pattern: ".OBSIDIAN/workspace.json", enabled: true, caseSensitive: true }] });
    expect(settings.filterRules).toHaveLength(4);
  });

  it.each(["disable", "delete", "modify"])("does not restore defaults after the user chooses to %s them", action => {
    const settings = normalizeSettings({ syncObsidianConfig: true });
    if (action === "delete") settings.filterRules = settings.filterRules.filter(rule => !rule.id.startsWith("workspace-v1-"));
    else for (const rule of settings.filterRules.filter(rule => rule.id.startsWith("workspace-v1-"))) {
      if (action === "disable") rule.enabled = false;
      else rule.pattern = `other/${rule.pattern}`;
    }
    const reloaded = normalizeSettings(settings);
    expect(reloaded.filterRules).toEqual(settings.filterRules);
    for (const path of paths) expect(shouldIgnorePath(path, filter(reloaded))).toBe(false);
  });

  it("preserves a preexisting include rule's priority", () => {
    const settings = normalizeSettings({ syncObsidianConfig: true, filterRules: [
      { id: "include", enabled: true, action: "include", pattern: ".obsidian/workspace.json", caseSensitive: false },
    ] });
    expect(shouldIgnorePath(paths[0]!, filter(settings))).toBe(false);
    expect(shouldIgnorePath(paths[1]!, filter(settings))).toBe(true);
  });

  it.each(paths)("excludes %s with compiled and uncompiled filters", path => {
    expect(shouldIgnorePath(path, filter())).toBe(true);
    expect(shouldIgnorePath(path, compilePathFilter(filter()))).toBe(true);
    expect(explainIgnoredPath(path, filter())).toBe(`命中排除规则：${path}`);
  });

  it.each(["app.json", "appearance.json", "hotkeys.json", "core-plugins.json", "community-plugins.json",
    "workspace-extra.json", "workspace.json.bak", "plugins/other/data.json", "themes/theme/theme.css", "snippets/custom.css"])(
    "continues to sync other config files: %s", name => {
      expect(shouldIgnorePath(`.obsidian/${name}`, filter())).toBe(false);
    });

  it("keeps nested and vault-root names outside the exact exclusions", () => {
    expect(shouldIgnorePath("workspace.json", filter())).toBe(false);
    expect(shouldIgnorePath("notes/.obsidian/workspace.json", filter())).toBe(false);
  });

  it("keeps the entire config directory excluded while config sync is off", () => {
    const settings = normalizeSettings({ syncObsidianConfig: false, filterRules: [
      { id: "include", enabled: true, action: "include", pattern: ".obsidian/**", caseSensitive: false },
    ] });
    for (const path of [...paths, ".obsidian/app.json"]) expect(shouldIgnorePath(path, filter(settings))).toBe(true);
  });
});
