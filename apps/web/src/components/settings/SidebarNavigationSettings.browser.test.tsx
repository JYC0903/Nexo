import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { availableNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { SidebarProvider } from "../ui/sidebar";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withPreferences(): Disposable {
  const before = localStorage.getItem(STORAGE_KEY);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(["pullRequests"]));
  return {
    [Symbol.dispose]() {
      if (before === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, before);
    },
  };
}

it.each([
  [1280, 800],
  [390, 844],
] as const)(
  "hides PRs and issues but keeps Usage configurable at %d × %d",
  async (width, height) => {
    expect(availableNavigationEntries).toEqual(["usage"]);
    using _cleanup = withPreferences();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(width, height);
    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter isElectron={false} />
        <SidebarNavigationSettings />
      </SidebarProvider>,
    );
    const usage = screen.getByRole("button", { name: "Usage", exact: true });
    const toggle = screen.getByRole("switch", { name: "Usage", exact: true });
    await expect
      .element(screen.getByRole("button", { name: "Settings", exact: true }))
      .toBeVisible();
    await expect.element(usage).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    await userEvent.click(toggle);
    await expect.element(usage).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(["pullRequests", "usage"]);
    await userEvent.click(screen.getByRole("button", { name: "Show all navigation entries" }));
    await expect.element(usage).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(["pullRequests"]);
    await expect
      .element(screen.getByRole("button", { name: /Pull requests|Issues/i }))
      .not.toBeInTheDocument();
    expect(screen.container.textContent).not.toMatch(/Pull requests|Issues/);
  },
);
