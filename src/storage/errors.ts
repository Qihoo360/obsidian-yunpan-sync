import { OpenApiError } from "../net/openapi-client.js";

export type StorageFailureKind = "corrupt" | "space" | "save" | "open" | "changed" | "version";

/** Preserve the underlying cause for diagnostics. Never show raw filesystem paths in the UI. */
export class StorageError extends Error {
  get canResume(): boolean { return this.kind === "space" || this.kind === "save"; }

  constructor(readonly kind: StorageFailureKind, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "StorageError";
  }
}

export function storageFailure(error: unknown): StorageError | undefined {
  if (error instanceof StorageError) return error;
  if (error instanceof OpenApiError) return undefined;
  const code = (error as { code?: string } | null)?.code ?? "";
  const detail = code + " " + (error instanceof Error ? error.message : String(error));
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed database schema/i.test(detail)) {
    return new StorageError("corrupt", error);
  }
  if (/\bENOSPC\b|\bSQLITE_FULL\b|no space left on device|database or disk is full/i.test(detail)) {
    return new StorageError("space", error);
  }
  return undefined;
}

export function saveFailure(error: unknown): StorageError {
  return storageFailure(error) ?? new StorageError("save", error);
}
