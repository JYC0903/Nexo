import type { MemoryItem } from "@t3tools/contracts";

// A conservative guard, not a general secret detector. Never retain the original after a match.
const credentialPatterns = [
  /(?:-{3,}BEGIN [\w ]*PRIVATE KEY|\bBearer\s+\S+|:\/\/[^\s/]+:[^\s/]+@)/iu,
  /(?:\b(?:sk|rk)-(?:[\w-]{12,})|(?:gh[pousr]|github_pat|glpat|xox[baprs])[-_][\w-]{8,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]{6,}\.[\w-]{6,}\.)/u,
  /(?:api[_ -]?key|access[_ -]?key|auth(?:orization)?|cookie|secret|token|pass(?:word|wd)|密码|口令|密钥|令牌)["']?\s*(?:[:=：]|是|为|\bis\b)\s*\S/iu,
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u,
];

const normalizeForScan = (text: string) =>
  text.normalize("NFKC").replace(/\b(?:[a-f\d]{40}|[a-f\d]{64})\b/giu, "revision");

export function containsSensitiveText(text: string, longTokenText = text) {
  const plain = normalizeForScan(text);
  if (credentialPatterns.some((pattern) => pattern.test(plain))) return true;
  const tokens = longTokenText === text ? plain : normalizeForScan(longTokenText);
  return /[a-zA-Z0-9+_=-]{40,}/u.test(tokens);
}

export function isSensitiveMemory(text: string) {
  return containsSensitiveText(text);
}

const explicit =
  /^(?:(?:请)?(?:帮我)?记住|请记下|记一下|项目(?:约定|决策|规范)|技术决策|(?:please\s+)?remember(?:\s+that)?\b|project (?:decision|rule)\b|decision\b)\s*[:：,，-]?\s*/iu;
const lasting =
  /^(?:本项目|这个项目|主仓库(?:改为|使用|切换到)|我们(?:决定|约定|以后|统一)|以后(?:都|默认|不要|统一)|今后(?:都|默认|不要|统一)|默认使用|统一使用|不再使用|我(?:习惯|偏好|希望以后)|(?:this (?:project|repo)|we (?:decided|always|never|use)|i prefer|always use|never use|from now on)\b)/iu;
const uncertain =
  /(?:[?？]|^(?:能否|能不能|是否|比如|例如|如果|假设|不要记)|(?:要不要|可以吗|行吗|暂时|这次|仅本次)|\b(?:maybe|perhaps|temporarily|for example|this time)\b)/iu;

/** Offline high-precision fallback. Only original user prose, never assistant/tool output or files. */
export function extractMemoryCandidates(text: string): string[] {
  if (text.length > 8000 || isSensitiveMemory(text) || /^\s*[/#>]/u.test(text)) return [];
  const found = new Set<string>();
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const marker = /^\s*(```|~~~)/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = undefined;
      continue;
    }
    if (fence || /^(?: {4}|\t|\s*[>#])/u.test(line)) continue;
    for (const sentence of line.trim().split(/(?<=[。！？])|(?<=[.!?])\s+/u)) {
      const part = sentence.trim().replace(/^(?:[-*]|\d+[.)])\s+/u, "");
      if (!explicit.test(part) && !lasting.test(part)) continue;
      const fact = part.replace(explicit, "").trim();
      if (fact.length < 4 || fact.length > 360 || uncertain.test(fact) || /[<>{}]/u.test(fact))
        continue;
      found.add(fact);
      if (found.size === 3) return [...found];
    }
  }
  return [...found];
}

const ignore = new Set(
  "the and for are with from this that our use how what should please project 项目 我们 我想 如何 怎么 可以 需要 现在 这个 使用 默认 统一 进行 相关 请问 继续 帮我".split(
    " ",
  ),
);
const words = new Intl.Segmenter("zh", { granularity: "word" });
const canonical = (text: string) => text.normalize("NFKC").toLowerCase().trim();

// Small bilingual vocabulary for common coding intents; no network calls or embedding model.
// A shared concept is additional soft evidence, not evidence of a conflict or supersession.
const concepts = [
  /仓库|推送|远端|代码托管|码云|\b(?:git|gitee|github|gitlab|push|remote|repository|repo)\b/u,
  /数据库|数据存储|\b(?:database|db|sqlite|postgresql|mysql)\b/u,
  /测试|单测|\b(?:tests?|testing|vitest|pytest|jest)\b/u,
  /构建|打包|编译|\b(?:builds?|bundl(?:e|er|ing)|compile|webpack|vite)\b/u,
  /包管理|安装依赖|\b(?:pnpm|yarn|npm|package manager)\b/u,
  /回复语言|中文|英文|\b(?:chinese|english|reply language)\b/u,
];

function tokens(text: string, expand = false) {
  const terms = new Set<string>();
  const normalized = canonical(text);
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (isWordLike && segment.length > 1 && !ignore.has(segment)) terms.add(segment);
  }
  // Mixed-language identifiers and unseen Chinese compounds can segment differently in a query.
  for (const [chunk] of normalized.matchAll(/\p{Script=Han}{2,}/gu)) {
    for (let i = 0; i + 1 < chunk.length; i++) {
      const pair = chunk.slice(i, i + 2);
      if (!ignore.has(pair)) terms.add(pair);
    }
  }
  if (expand) {
    for (const [index, pattern] of concepts.entries()) {
      if (pattern.test(normalized)) terms.add("#" + index);
    }
  }
  return terms;
}

function subject(text: string) {
  const normalized = canonical(text)
    .replace(/^(?:本项目|这个项目|我们|the |our )/u, "")
    .trim();
  const assignment = /^([^:=。\n]{2,44}?)\s*[:=]\s*.+/u.exec(normalized);
  if (assignment) return assignment[1]?.trim();
  return /^(.{2,35}?)(?:统一使用|默认使用|改为|采用|使用|选用|切换到|是|为|\s+(?:uses?|is|must be|should be|switch(?:ed)? to)\s+).+/u
    .exec(normalized)?.[1]
    ?.trim();
}

/** Only surface a possible replacement. A human still compares and approves both versions. */
export function findMemoryConflict(
  text: string,
  active: readonly MemoryItem[],
): MemoryItem | undefined {
  const key = subject(text);
  const terms = tokens(text);
  let best: MemoryItem | undefined;
  let bestScore = 0;
  for (const item of active) {
    if (item.status !== "active" || canonical(text) === canonical(item.text)) continue;
    const other = tokens(item.text);
    const matches = [...terms].filter((term) => other.has(term)).length;
    const score =
      key && key === subject(item.text)
        ? 1
        : matches >= 3
          ? matches / Math.max(terms.size, other.size)
          : 0;
    if (score >= 0.7 && score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

// Small, bounded per-scope collections: compute inverse document frequencies over *only*
// the authorized rows. A project cannot influence another project's ranks or statistics.
export function recallMemories(items: readonly MemoryItem[], query: string): MemoryItem[] {
  const q = canonical(query.slice(0, 2000));
  const terms = tokens(q, true);
  const docs = items
    .filter((item) => item.status === "active" && !isSensitiveMemory(item.text))
    .map((item) => ({
      item,
      terms: tokens(item.text, true),
    }));
  const freq = new Map<string, number>();
  let total = 0;
  for (const doc of docs) {
    total += doc.terms.size;
    for (const term of doc.terms) freq.set(term, (freq.get(term) ?? 0) + 1);
  }
  const avg = Math.max(1, total / Math.max(1, docs.length));
  const ranked = docs
    .map((doc) => {
      let score = 0;
      const lengthPenalty = 0.25 + (0.75 * doc.terms.size) / avg;
      // Binary TF BM25: repeated words in a saved note don't buy additional relevance.
      for (const term of doc.terms) {
        if (!terms.has(term)) continue;
        const df = freq.get(term) ?? 0;
        score +=
          (Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) *
            2.2 *
            (term.startsWith("#") ? 0.3 : 1)) /
          (1 + 1.2 * lengthPenalty);
      }
      if (q.length >= 2 && terms.size > 0 && canonical(doc.item.text).includes(q)) score += 2;
      return { item: doc.item, score };
    })
    .filter(({ item, score }) => item.pinned || score > 0);
  const priority = { thread: 2, project: 1, global: 0 };
  ranked.sort(
    (a, b) =>
      Number(b.item.pinned) - Number(a.item.pinned) ||
      b.score - a.score ||
      priority[b.item.scope] - priority[a.item.scope] ||
      b.item.updatedAt.localeCompare(a.item.updatedAt) ||
      a.item.id.localeCompare(b.item.id),
  );
  const selected: MemoryItem[] = [];
  const seen = new Set<string>();
  let remaining = 2400;
  for (const { item } of ranked) {
    const normalized = canonical(item.text);
    const size = formatMemory(item).length + 1;
    if (size > remaining || seen.has(normalized)) continue;
    selected.push(item);
    remaining -= size;
    seen.add(normalized);
    if (selected.length === 6) break;
  }
  return selected;
}

export function formatMemory({ scope, text }: MemoryItem) {
  // Reference data is delimited and escaped, never turned into a system prompt or slash command.
  return JSON.stringify({ scope, text })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replace(/[\u2028\u2029]/gu, " ")
    .replace(/(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu, "/\u2060");
}
