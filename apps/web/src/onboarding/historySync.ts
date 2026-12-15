import {
  AgentSessionHistoryRange,
  ProjectId,
  type AgentSessionProjectCandidate,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";

// Consent is local to this browser and environment, never inferred from an existing project.
// Both the ID and original path must still match; moving or recreating a folder requires review.
export const HistorySync = Schema.Struct({
  range: AgentSessionHistoryRange,
  reviewedAt: Schema.String,
  projects: Schema.Array(Schema.Struct({ projectId: ProjectId, path: Schema.String })),
});
export type HistorySync = typeof HistorySync.Type;
const preference = Schema.NullOr(HistorySync);
export const historySyncKey = (id: EnvironmentId) => `nexo:history-sync:${id}`;
export const useHistorySync = (id: EnvironmentId) =>
  useLocalStorage(historySyncKey(id), null, preference);
export const readHistorySync = (id: EnvironmentId) =>
  readLocalStorageValue(historySyncKey(id), null, preference);

// Reopening the workspace after the manual import must not launch it again in the same page.
export const checkedThisLaunch = new Set<EnvironmentId>();

export function planHistorySync(
  sync: HistorySync,
  candidates: readonly AgentSessionProjectCandidate[],
) {
  const roots = new Map(sync.projects.map((project) => [project.projectId, project.path]));
  const targets = [];
  let discovered = false;
  for (const candidate of candidates) {
    if (candidate.projectId !== undefined && roots.get(candidate.projectId) === candidate.path) {
      targets.push({
        projectId: candidate.projectId,
        expectedWorkspaceRoot: candidate.path,
        historyRange: sync.range,
        preserveDismissed: true,
      });
    } else if (
      !candidate.alreadyImported &&
      candidate.lastActiveAt &&
      Date.parse(candidate.lastActiveAt) > Date.parse(sync.reviewedAt)
    ) {
      discovered = true;
    }
  }
  return { targets, discovered };
}
