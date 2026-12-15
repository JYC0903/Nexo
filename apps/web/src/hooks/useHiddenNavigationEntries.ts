import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { showReviewTools } from "../reviewTools";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES));
type HiddenEntries = typeof HiddenNavigationEntries.Type;
const DEFAULT_HIDDEN_ENTRIES: HiddenEntries = [];
const isAvailable = (entry: HiddenEntries[number]) =>
  showReviewTools || (entry !== "pullRequests" && entry !== "issues");

export const availableNavigationEntries = OPTIONAL_NAVIGATION_ENTRIES.filter(isAvailable);

export function useHiddenNavigationEntries() {
  const [hidden, setHidden] = useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
  // Editing or resetting the visible shortcuts must not overwrite dormant preferences.
  const update = (next: HiddenEntries | ((current: HiddenEntries) => HiddenEntries)) =>
    setHidden((current) => [
      ...current.filter((entry) => !isAvailable(entry)),
      ...(typeof next === "function" ? next(current.filter(isAvailable)) : next),
    ]);
  return [hidden.filter(isAvailable), update] as const;
}
