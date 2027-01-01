import * as obsidian from "obsidian";
import type { FilterRule } from "../settings.js";

const SYNC_TEMPORARY = /\.yunpan-sync-[^/]+\.(?:part|rename)(?:\.backup)?$/i;
export function isSyncTemporaryPath(path: string): boolean { return SYNC_TEMPORARY.test(path); }

const TEMP_FILE_PATTERNS = [
  SYNC_TEMPORARY,
  /(?:^|\/)Thumbs\.db$/i,
  /(?:^|\/)desktop\.ini$/i,
  /(?:^|\/)~\$/,
  /(?:\.tmp|\.temp|\.part|\.crdownload|\.swp|\.swo|~)$/i,
];

export type WindowsPathIssue = "invalid-character" | "emoji" | "reserved-name" | "trailing-space-or-dot" | "segment-too-long";

export class WindowsPathError extends Error {
  constructor(readonly issue: WindowsPathIssue, readonly segment: string, message: string, readonly characters: readonly string[] = []) {
    super(message);
    this.name = "WindowsPathError";
  }
}

const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const EMOJI_SEQUENCE = /(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Emoji_Modifier}|[0-9#*]\uFE0F?\u20E3)/u;

function isAndroidFilesystem(): boolean {
  return Boolean((obsidian as typeof obsidian & { Platform?: { isAndroidApp?: boolean } }).Platform?.isAndroidApp);
}

function normalizePathText(path: string): string {
  return path.normalize("NFC").replaceAll("\\", "/");
}

export function validateWindowsPathSegment(segment: string): void {
  if (!segment || segment === "." || segment === "..") {
    throw new WindowsPathError("invalid-character", segment, "文件名为空或包含不安全的路径段");
  }
  if (segment.length > 255) {
    throw new WindowsPathError("segment-too-long", segment, "当前设备的单个文件名超过 255 个字符");
  }
  // Android uses ext4/f2fs path segments with a 255-byte limit. macOS, iOS,
  // and Windows expose this limit as 255 characters, so applying the UTF-8
  // byte check on those platforms rejects valid names such as long Chinese
  // filenames on APFS.
  if (isAndroidFilesystem() && new TextEncoder().encode(segment).length > 255) {
    throw new WindowsPathError("segment-too-long", segment, "当前 Android 文件系统的单个文件名超过 255 字节");
  }
  if (segment.endsWith(" ") || segment.endsWith(".")) {
    throw new WindowsPathError("trailing-space-or-dot", segment, "Windows 文件名不能以空格或句点结尾");
  }
  if (WINDOWS_RESERVED_NAMES.test(segment)) {
    throw new WindowsPathError("reserved-name", segment, `Windows 不支持保留设备名：${segment}`);
  }
  const invalidCharacters = [...new Set([...segment].filter((character) => /[\\/<>:"|?*\x00-\x1f]/.test(character)))];
  if (invalidCharacters.length > 0) {
    throw new WindowsPathError("invalid-character", segment, "文件名包含 Windows 不支持的字符", invalidCharacters);
  }
  if (EMOJI_SEQUENCE.test(segment)) {
    const emoji = segment.match(/(?:\p{Extended_Pictographic}(?:\uFE0F?\u200D\p{Extended_Pictographic})*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u)?.[0];
    throw new WindowsPathError("emoji", segment, "360AI 云盘暂不支持包含 emoji 的文件名", emoji ? [emoji] : []);
  }
}

export function normalizeVaultPath(path: string): string {
  const normalized = normalizePathText(path).replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  for (const part of parts) {
    if (part === "." || part === "..") throw new Error("Path escapes the vault root");
    validateWindowsPathSegment(part);
  }
  return parts.join("/");
}

export interface PathFilterOptions {
  syncObsidianConfig?: boolean;
  excludedExtensions?: readonly string[];
  filterRules?: readonly FilterRule[];
  pluginId?: string;
  compiledRules?: readonly { expression: RegExp; action: "exclude" | "include"; pattern: string }[];
}

export function compilePathFilter(options: PathFilterOptions): PathFilterOptions {
  return { ...options, compiledRules: (options.filterRules ?? []).flatMap(rule => {
    const expression = rule.enabled ? globRegex(rule.pattern, rule.caseSensitive) : undefined;
    return expression ? [{ expression, action: filterRuleAction(rule), pattern: rule.pattern }] : [];
  }) };
}

export function filterRuleAction(rule: FilterRule): "exclude" | "include" {
  return rule.action === "include" ? "include" : "exclude";
}

export function parseExcludedExtensions(value: string): string[] {
  return [...new Set(value.split(/[\s,;，；]+/)
    .map((item) => item.trim().toLowerCase().replace(/^\*?\.?/, ""))
    .filter(Boolean))];
}

function globRegex(pattern: string, caseSensitive: boolean): RegExp | undefined {
  const normalized = pattern.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized) return undefined;
  let source = "";
  for (let index = 0; index < normalized.length; index++) {
    const character = normalized[index]!;
    if (character === "*") {
      if (normalized[index + 1] === "*") {
        index++;
        if (normalized[index + 1] === "/") { index++; source += "(?:.*/)?"; }
        else source += ".*";
      } else source += "[^/]*";
    } else if (character === "?") source += "[^/]";
    else source += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  try { return new RegExp(`^${source}$`, caseSensitive ? "" : "i"); } catch { return undefined; }
}

export function matchesFilterRule(path: string, rule: FilterRule): boolean {
  if (!rule.enabled) return false;
  const expression = globRegex(rule.pattern, rule.caseSensitive);
  if (!expression) return false;
  const parts = path.split("/");
  for (let length = parts.length; length > 0; length--) {
    if (expression.test(parts.slice(0, length).join("/"))) return true;
  }
  return false;
}

function matchedFilterRule(path: string, options: PathFilterOptions): { action: "exclude" | "include"; pattern: string } | undefined {
  let matched: { action: "exclude" | "include"; pattern: string } | undefined;
  if (options.compiledRules) {
    const parts = path.split("/");
    for (const rule of options.compiledRules) {
      for (let length = parts.length; length > 0; length--) {
        if (rule.expression.test(parts.slice(0, length).join("/"))) { matched = rule; break; }
      }
    }
  } else for (const rule of options.filterRules ?? []) {
    if (matchesFilterRule(path, rule)) matched = { action: filterRuleAction(rule), pattern: rule.pattern };
  }
  return matched;
}

/** Returns the user-facing reason when a path is excluded, otherwise undefined. */
export function explainIgnoredPath(path: string, options: PathFilterOptions = {}): string | undefined {
  let normalized: string;
  try {
    normalized = normalizeVaultPath(path);
  } catch {
    return "路径格式无效";
  }
  if (!normalized) return "根目录不参与同步";
  const first = (normalized.split("/", 1)[0] || "").toLowerCase();
  if (first === ".yunpan-sync") return "同步临时目录";
  if (first === ".obsidian") {
    if (!options.syncObsidianConfig) return "Obsidian 配置目录未开启同步";
    const pluginId = options.pluginId ?? "yunpan-sync";
    const ownPlugins = [pluginId, "obsidian-yunpan-sync"].map((id) => `.obsidian/plugins/${id}`.toLowerCase());
    const lowerPath = normalized.toLowerCase();
    if (ownPlugins.some((plugin) => lowerPath === plugin || lowerPath.startsWith(`${plugin}/`))) return "同步插件自身目录";
  }
  const name = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const excluded = (options.excludedExtensions ?? []).map((item) => item.toLowerCase().replace(/^\*?\.?/, "")).filter(Boolean);
  const extension = excluded.find((candidate) => name.endsWith(`.${candidate}`));
  if (extension) return `命中扩展名排除规则：*.${extension}`;
  const matched = matchedFilterRule(normalized, options);
  if (matched?.action === "exclude") return `命中排除规则：${matched.pattern}`;
  if (TEMP_FILE_PATTERNS.some((pattern) => pattern.test(normalized))) return "同步临时文件";
  return undefined;
}

/**
 * True when `directory` is excluded only by a filter rule, but an include rule could still match
 * something beneath it (e.g. exclude `私密/**` + include `私密/保留/**`). Such a directory must not be
 * pruned as a whole; its descendants are evaluated one by one instead.
 */
export function mayIncludeDescendant(directory: string, options: PathFilterOptions = {}): boolean {
  const reason = explainIgnoredPath(directory, options);
  if (!reason?.startsWith("命中排除规则")) return false;
  const prefix = `${normalizeVaultPath(directory)}/`;
  const rules = options.compiledRules ?? compilePathFilter(options).compiledRules ?? [];
  return rules.some((rule) => {
    if (rule.action !== "include") return false;
    const literal = rule.pattern.trim().replaceAll("\\", "/").replace(/^\/+/, "").split(/[*?]/)[0] ?? "";
    const insensitive = rule.expression.flags.includes("i");
    const [dir, lit] = insensitive ? [prefix.toLowerCase(), literal.toLowerCase()] : [prefix, literal];
    return dir.startsWith(lit) || lit.startsWith(dir);
  });
}

export function shouldIgnorePath(path: string, options: PathFilterOptions = {}): boolean {
  return explainIgnoredPath(path, options) !== undefined;
}

/**
 * Matches only user filter rules without validating the path against the local
 * filesystem. Remote names can be invalid on this device, but an exact ignore
 * rule must still be able to match and protect that remote node.
 */
export function explainFilterIgnoredPath(path: string, options: PathFilterOptions = {}): string | undefined {
  const normalized = normalizePathText(path).replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (!normalized) return undefined;
  const matched = matchedFilterRule(normalized, options);
  return matched?.action === "exclude" ? `命中排除规则：${matched.pattern}` : undefined;
}

/**
 * Normalize a path for a filter rule without applying the local filesystem's
 * filename restrictions. Remote names can be too long for this device, but
 * they still need to be representable in an exact exclude rule.
 */
export function normalizeFilterPath(path: string): string {
  const normalized = normalizePathText(path).replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some(part => part === "." || part === "..")) throw new Error("Path escapes the vault root");
  return parts.join("/");
}

/** Convert a remote path into a vault-relative filter path without validating its segments. */
export function remoteToFilterPath(root: string, remotePath: string): string {
  const cleanRoot = normalizeRemoteRoot(root);
  const normalized = `/${normalizePathText(remotePath).replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  const lower = normalized.toLocaleLowerCase("en-US");
  const rootLower = cleanRoot.toLocaleLowerCase("en-US");
  if (!lower.startsWith(rootLower)) throw new Error("Remote path is outside the bound root");
  return normalizeFilterPath(normalized.slice(cleanRoot.length));
}

export function normalizeRemoteRoot(root: string): string {
  const raw = normalizePathText(root);
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) throw new Error("Remote root cannot be empty");
  for (const part of parts) {
    if (part === "." || part === "..") throw new Error("Remote root contains an unsafe segment");
    validateWindowsPathSegment(part);
  }
  return `/${parts.join("/")}/`;
}

export function joinRemotePath(root: string, vaultPath: string): string {
  const cleanRoot = normalizeRemoteRoot(root);
  const cleanPath = normalizeVaultPath(vaultPath);
  if (!cleanPath) return cleanRoot;
  return `${cleanRoot}${cleanPath}`;
}

export function remoteToVaultPath(root: string, remotePath: string): string {
  const cleanRoot = normalizeRemoteRoot(root);
  const normalized = `/${normalizePathText(remotePath).replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  const rootKey = cleanRoot.toLocaleLowerCase("en-US");
  if (!normalized.toLocaleLowerCase("en-US").startsWith(rootKey)) throw new Error("Remote path is outside the bound root");
  return normalizeVaultPath(normalized.slice(cleanRoot.length));
}

function sanitizeDeviceName(deviceName: string): string {
  const safe = deviceName.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, "-");
  return safe || "device";
}

export interface ConflictName {
  path: string;
  nameShortened: boolean;
}

function fitsConflictSegment(name: string): boolean {
  return name.length <= 255 && (!isAndroidFilesystem() || new TextEncoder().encode(name).length <= 255);
}

/** A deterministic path discriminator; actual uniqueness is enforced by collision checks. */
function conflictPathHash(path: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(path)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

export function buildConflictName(path: string, deviceName: string, at: Date, sequence: number, kind: "file" | "directory" = "file"): ConflictName {
  const normalized = normalizeVaultPath(path);
  const slash = normalized.lastIndexOf("/");
  const directory = slash >= 0 ? normalized.slice(0, slash + 1) : "";
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const archiveExtension = kind === "file" ? name.match(/\.tar\.(?:gz|bz2|xz|zst)$/i)?.[0] : undefined;
  const dot = name.lastIndexOf(".");
  const extension = archiveExtension ?? (kind === "file" && dot > 0 ? name.slice(dot) : "");
  const stem = extension ? name.slice(0, -extension.length) : name;
  const stamp = [
    at.getFullYear().toString().padStart(4, "0"),
    (at.getMonth() + 1).toString().padStart(2, "0"),
    at.getDate().toString().padStart(2, "0"),
    "-",
    at.getHours().toString().padStart(2, "0"),
    at.getMinutes().toString().padStart(2, "0"),
    at.getSeconds().toString().padStart(2, "0"),
  ].join("");
  const suffix = sequence > 0 ? `-${sequence}` : "";
  const label = kind === "directory" ? "冲突文件夹" : "冲突文件";
  const marker = ` (${label}-${[...sanitizeDeviceName(deviceName)].slice(0, 15).join("")}-${stamp}${suffix})`;
  const ending = `${marker}${extension}`;
  if (fitsConflictSegment(`${stem}${ending}`)) {
    const segment = `${stem}${ending}`;
    validateWindowsPathSegment(segment);
    return { path: `${directory}${segment}`, nameShortened: false };
  }

  const hash = conflictPathHash(normalized);
  if (!fitsConflictSegment(`~${hash}${ending}`)) {
    throw new WindowsPathError("segment-too-long", name, "扩展名与冲突后缀超过名称长度限制，已保留原内容，请缩短名称或扩展名");
  }
  // Grow roughly three head graphemes for each tail grapheme. Every candidate includes
  // the full suffix, extension, hash and sequence, and never splits a combining sequence.
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(stem)].map(item => item.segment);
  let head = "";
  let tail = "";
  let left = 0;
  let right = graphemes.length;
  const shortened = (prefix: string, postfix: string) => `${prefix}${postfix ? `~${postfix}` : ""}~${hash}${ending}`;
  for (let step = 0; left < right; step++) {
    const tailFirst = step % 4 === 3;
    let added = false;
    for (const useTail of [tailFirst, !tailFirst]) {
      const nextHead = useTail ? head : head + graphemes[left]!;
      const nextTail = useTail ? graphemes[right - 1]! + tail : tail;
      if (!fitsConflictSegment(shortened(nextHead, nextTail))) continue;
      head = nextHead;
      tail = nextTail;
      if (useTail) right--; else left++;
      added = true;
      break;
    }
    if (!added) break;
  }
  const segment = shortened(head, tail);
  validateWindowsPathSegment(segment);
  return { path: `${directory}${segment}`, nameShortened: true };
}

export function buildConflictPath(path: string, deviceName: string, at: Date, sequence: number, kind: "file" | "directory" = "file"): string {
  return buildConflictName(path, deviceName, at, sequence, kind).path;
}
