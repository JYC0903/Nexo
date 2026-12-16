import { msg } from "gt-react";

export const CODEX_WRITER_CONFLICT = "thread_in_use";
export const CODEX_WRITER_CONFLICT_TITLE = msg(
  "This conversation is open in another Codex client.",
);

/** Older failed runs may carry the Codex adapter's explanation or just the native error. */
export function isCodexWriterConflict(error: string | null, code?: string | null) {
  return (
    code === CODEX_WRITER_CONFLICT ||
    (error !== null &&
      /\b(?:already has an active writer|open in another Codex client)\b/i.test(error))
  );
}
