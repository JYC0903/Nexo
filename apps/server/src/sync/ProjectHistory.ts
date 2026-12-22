import type { ProjectData } from "./ProjectArchive.ts";
import { sameAttachments, type SyncMessage } from "./SyncArchive.ts";

type History = readonly SyncMessage[];
type Repair = NonNullable<ProjectData["threads"][number]["repair"]>;

const sameCore = (a: SyncMessage, b: SyncMessage | undefined) =>
  a.role === b?.role && a.createdAt === b?.createdAt && a.text === b?.text;

const compatible = (local: SyncMessage, cloud: SyncMessage | undefined) =>
  !!cloud &&
  sameCore(local, cloud) &&
  (sameAttachments(local.attachments, cloud.attachments) ||
    !local.attachments?.length ||
    !cloud.attachments?.length);

/** Keep the newer cloud attachment metadata, falling back to local when the cloud has none. */
function combine(local: SyncMessage, cloud: SyncMessage | undefined): SyncMessage | undefined {
  if (!compatible(local, cloud)) return undefined;
  const attachments = cloud!.attachments?.length ? cloud!.attachments : local.attachments;
  const base = { role: local.role, text: local.text, createdAt: local.createdAt };
  return attachments?.length ? { ...base, attachments } : base;
}

const corePrefix = (a: History, b: History) =>
  a.length <= b.length && a.every((m, i) => sameCore(m, b[i]));

function mergeHistories(local: History, cloud: History): History | undefined {
  const length = Math.max(local.length, cloud.length);
  const out: SyncMessage[] = [];
  for (let i = 0; i < length; i++) {
    const l = local[i];
    const c = cloud[i];
    if (l && c) {
      const merged = combine(l, c);
      if (!merged) return undefined;
      out.push(merged);
    } else out.push((l ?? c)!);
  }
  return out;
}

export function planHistory(
  local: History,
  cloud: History,
  priorCount: number,
  legacyIndices: readonly number[],
  repair?: Repair,
): { messages: History; publishRepair?: Repair; applyRepair?: Repair } | undefined {
  if (corePrefix(local, cloud) || corePrefix(cloud, local)) {
    const merged = mergeHistories(local, cloud);
    if (merged) return { messages: merged };
    return undefined;
  }

  // Old exporters kept root messages and omitted child nodes. Only the source
  // can prove that replaying that exact filter reproduces the cloud history.
  if (!repair && cloud.length && cloud.length <= legacyIndices.length) {
    const through = legacyIndices[cloud.length] ?? local.length;
    if (
      through > cloud.length &&
      cloud.every((m, i) => {
        const at = legacyIndices[i];
        return at !== undefined && local[at] !== undefined && compatible(local[at], m);
      })
    ) {
      const merged = local.slice();
      for (let i = 0; i < cloud.length; i++) {
        const position = legacyIndices[i]!;
        const combined = combine(local[position]!, cloud[i]);
        if (!combined) return undefined;
        merged[position] = combined;
      }
      return {
        messages: merged,
        publishRepair: { positions: legacyIndices.slice(0, cloud.length), through },
      };
    }
  }
  // The recipient may have already uploaded another turn before the source upgraded.
  // Join it only at the exact last shared prefix, with no further local turns.
  if (
    !repair &&
    priorCount > 0 &&
    priorCount === legacyIndices.length &&
    local.length > priorCount &&
    cloud[priorCount]?.role === "user" &&
    legacyIndices.every((position, i) => compatible(local[position]!, cloud[i]))
  ) {
    const merged = local.slice();
    for (let i = 0; i < priorCount; i++) {
      const position = legacyIndices[i]!;
      const combined = combine(local[position]!, cloud[i]);
      if (!combined) return undefined;
      merged[position] = combined;
    }
    return {
      messages: [...merged, ...cloud.slice(priorCount)],
      publishRepair: { positions: legacyIndices, through: local.length },
    };
  }
  if (!repair) return undefined;

  // A recipient may already have continued the old import. Keep that suffix
  // only if it agrees with any work done after the source's repaired prefix.
  const count = Math.min(priorCount || local.length, repair.positions.length);
  const positions = repair.positions.slice(0, count);
  if (
    !count ||
    count > local.length ||
    !positions.every((position, i) => compatible(local[i]!, cloud[position])) ||
    (local.length > count && (count < repair.positions.length || local[count]?.role !== "user"))
  )
    return undefined;
  const tail = local.slice(count);
  const cloudTail = cloud.slice(repair.through);
  const applyRepair = { positions, through: repair.through };
  const prefix = cloud.slice(0, repair.through).slice();
  for (let i = 0; i < count; i++) {
    const position = positions[i]!;
    const combined = combine(local[i]!, cloud[position]);
    if (!combined) return undefined;
    prefix[position] = combined;
  }
  if (corePrefix(tail, cloudTail)) {
    const mergedTail = mergeHistories(tail, cloudTail);
    if (mergedTail) return { messages: [...prefix, ...mergedTail], applyRepair };
  }
  if (corePrefix(cloudTail, tail)) {
    const mergedTail = mergeHistories(tail, cloudTail);
    if (mergedTail) return { messages: [...prefix, ...mergedTail], applyRepair };
  }
  return undefined;
}
