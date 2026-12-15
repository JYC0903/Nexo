import { expect, it } from "vite-plus/test";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  findSidebarRowToken,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";
import {
  editableSidebarRowLayout,
  isDefaultEditableSidebarRowLayout,
  resetEditableSidebarRowLayout,
  storedEditableSidebarRowLayout,
} from "./SidebarRowLayoutRow.logic";

it("omits review chips from the editor but preserves their positions through edits and resets", () => {
  const original = storedSidebarRowLayout(
    moveSidebarRowToken(
      moveSidebarRowToken(DEFAULT_SIDEBAR_ROW_LAYOUT, "issues", "top", 1),
      "pullRequest",
      "hidden",
      0,
    ),
  );
  const editor = editableSidebarRowLayout(original);
  expect(findSidebarRowToken(editor, "issues")).toBeNull();
  expect(findSidebarRowToken(editor, "pullRequest")).toBeNull();
  expect(isDefaultEditableSidebarRowLayout(original)).toBe(true);

  const moved = moveSidebarRowToken(editor, "agents", "top", 2);
  const saved = storedEditableSidebarRowLayout(moved, original);
  expect(isDefaultEditableSidebarRowLayout(saved)).toBe(false);
  expect(editableSidebarRowLayout(saved)).toEqual(moved);
  expect(findSidebarRowToken(resolveSidebarRowLayout(saved), "issues")).toMatchObject({
    line: "top",
    index: 1,
  });
  expect(findSidebarRowToken(resolveSidebarRowLayout(saved), "pullRequest")).toMatchObject({
    line: "hidden",
    index: 0,
  });
  expect(resetEditableSidebarRowLayout(saved)).toEqual(original);
});
