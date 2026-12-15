import { NAVIGATION_ENTRY_LABELS } from "@t3tools/client-runtime/navigation-entries";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChartNoAxesColumnIcon, ChevronDownIcon } from "lucide-react";
import {
  availableNavigationEntries,
  useHiddenNavigationEntries,
} from "../../hooks/useHiddenNavigationEntries";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const NAVIGATION_ENTRY_ICONS = {
  pullRequests: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  usage: ChartNoAxesColumnIcon,
} as const;

export function SidebarNavigationSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const visibleCount = availableNavigationEntries.filter((entry) => !hidden.includes(entry)).length;
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose which links appear in the sidebar. Settings always stays visible. Saved on this
          device.
        </T>
      }
      resetAction={
        hidden.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Show all navigation entries`}
            onClick={() => setHidden([])}
          />
        ) : null
      }
      control={
        availableNavigationEntries.length === 1 && availableNavigationEntries[0] === "usage" ? (
          <label className="flex items-center gap-2 text-sm">
            {m(NAVIGATION_ENTRY_LABELS.usage)}
            <Switch
              checked={!hidden.includes("usage")}
              onCheckedChange={(checked) => setHidden(checked ? [] : ["usage"])}
            />
          </label>
        ) : (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full justify-between sm:w-44"
                  aria-label={gt`Navigation entries: ${{ enabled: visibleCount }} of ${{ total: availableNavigationEntries.length }} on`}
                />
              }
            >
              <T>
                <Var>{visibleCount}</Var> of <Var>{availableNavigationEntries.length}</Var> on
              </T>
              <ChevronDownIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              {availableNavigationEntries.map((entry) => {
                const Icon = NAVIGATION_ENTRY_ICONS[entry];
                const label = m(NAVIGATION_ENTRY_LABELS[entry]);
                return (
                  <MenuCheckboxItem
                    key={entry}
                    indicatorPlacement="end"
                    checked={!hidden.includes(entry)}
                    onCheckedChange={(checked) =>
                      setHidden((current) =>
                        checked ? current.filter((value) => value !== entry) : [...current, entry],
                      )
                    }
                  >
                    <span className="flex items-center gap-2">
                      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span>{label}</span>
                    </span>
                  </MenuCheckboxItem>
                );
              })}
            </MenuPopup>
          </Menu>
        )
      }
    />
  );
}
