import { showReviewTools } from "../../reviewTools";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  isDefaultSidebarRowLayout,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
  type StoredSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";

const isReviewItem = (token: SidebarRowToken) =>
  token.id === "pullRequest" || token.id === "issues";

// The editor, drag geometry, keyboard positions and preview must all use the same subset.
// When saving, put non-editable items back in their original lines and slots.
function withReviewSlots(layout: SidebarRowLayout, slots?: SidebarRowLayout): SidebarRowLayout {
  if (showReviewTools) return layout;
  const line = (name: SidebarRowLine) => {
    const items = layout[name].filter((item) => !isReviewItem(item));
    slots?.[name].forEach((item, index) => {
      if (isReviewItem(item)) items.splice(index, 0, item);
    });
    return items;
  };
  return {
    top: line("top"),
    middle: line("middle"),
    bottom: line("bottom"),
    hidden: line("hidden"),
    keepLines: layout.keepLines,
  };
}

export function editableSidebarRowLayout(stored: StoredSidebarRowLayout) {
  return withReviewSlots(resolveSidebarRowLayout(stored));
}

export function storedEditableSidebarRowLayout(
  layout: SidebarRowLayout,
  previous: StoredSidebarRowLayout,
) {
  return storedSidebarRowLayout(withReviewSlots(layout, resolveSidebarRowLayout(previous)));
}

export function resetEditableSidebarRowLayout(previous: StoredSidebarRowLayout) {
  return storedEditableSidebarRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT, previous);
}

export function isDefaultEditableSidebarRowLayout(stored: StoredSidebarRowLayout) {
  return isDefaultSidebarRowLayout(
    withReviewSlots(resolveSidebarRowLayout(stored), DEFAULT_SIDEBAR_ROW_LAYOUT),
  );
}
