import type { ProjectData } from "./ProjectArchive.ts";
import type { SyncMessage } from "./SyncArchive.ts";

type History = readonly SyncMessage[];
type Repair = NonNullable<ProjectData["threads"][number]["repair"]>;

const same = (a: SyncMessage, b: SyncMessage | undefined) =>
  a.role === b?.role && a.createdAt === b.createdAt && a.text === b.text;
const prefix = (a: History, b: History) => a.length <= b.length && a.every((m, i) => same(m, b[i]));

export function planHistory(
  local: History,
  cloud: History,
  priorCount: number,
  legacyIndices: readonly number[],
  repair?: Repair,
): { messages: History; publishRepair?: Repair; applyRepair?: Repair } | undefined {
  if (prefix(local, cloud)) return { messages: cloud };

  // Old exporters kept root messages and omitted child nodes. Only the source
  // can prove that replaying that exact filter reproduces the cloud history.
  if (!repair && cloud.length && cloud.length <= legacyIndices.length) {
    const through = legacyIndices[cloud.length] ?? local.length;
    if (through > cloud.length && cloud.every((m, i) => same(m, local[legacyIndices[i]!]))) {
      return {
        messages: local,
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
    legacyIndices.every((pos, i) => same(local[pos]!, cloud[i]))
  ) {
    return {
      messages: [...local, ...cloud.slice(priorCount)],
      publishRepair: { positions: legacyIndices, through: local.length },
    };
  }
  if (prefix(cloud, local)) return { messages: local };
  if (!repair) return undefined;

  // A recipient may already have continued the old import. Keep that suffix
  // only if it agrees with any work done after the source's repaired prefix.
  const count = Math.min(priorCount || local.length, repair.positions.length);
  const positions = repair.positions.slice(0, count);
  if (
    !count ||
    count > local.length ||
    !positions.every((pos, i) => same(local[i]!, cloud[pos])) ||
    (local.length > count && (count < repair.positions.length || local[count]?.role !== "user"))
  )
    return undefined;
  const tail = local.slice(count);
  const cloudTail = cloud.slice(repair.through);
  const applyRepair = { positions, through: repair.through };
  if (prefix(tail, cloudTail)) return { messages: cloud, applyRepair };
  if (prefix(cloudTail, tail))
    return { messages: [...cloud.slice(0, repair.through), ...tail], applyRepair };
  return undefined;
}
