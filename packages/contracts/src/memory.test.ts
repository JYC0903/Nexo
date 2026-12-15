import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { MemoryInput } from "./memory.ts";

const decode = Schema.decodeUnknownSync(MemoryInput);

it("validates memory commands and refuses stale-write bypasses or forged provenance", () => {
  const read = (action: unknown) => decode({ projectId: "alpha", action });
  const create = { type: "create", scope: "project", text: "a memory", pinned: false };
  expect(read({ ...create, sourceMessageId: "spoofed", status: "expired" }).action).toEqual(create);
  for (const action of [
    { type: "approve", id: "id", text: "change", pinned: true },
    { type: "delete", id: "id", revision: -1 },
    { ...create, scope: "all" },
    { ...create, text: " " },
    { ...create, text: "a".repeat(1201) },
    { type: "preview", query: "x".repeat(2001) },
  ])
    expect(() => read(action)).toThrow();
});
