import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OssSyncInput,
  OssSyncSnapshot,
  OssProjectProgress,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { OssSkippedThreads } from "./OssSkippedThreads";
import { Link } from "@tanstack/react-router";
import { CloudIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useProjects } from "~/state/entities";
import { ossSync, useOssSyncEnvironment, useOssSyncLive } from "~/state/ossSync";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { syncFailure, syncMessage, syncPhaseLabel, syncProgressSummary } from "./OssSync.logic";
import { OssSyncConnection } from "./OssSyncConnection";
import { OssSyncProjects } from "./OssSyncProjects";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

type View = "connection" | "manager" | "local";

export function OssSyncSettings({ view = "connection" }: { view?: View }) {
  const gt = useGT();
  const environmentId = useOssSyncEnvironment();
  return (
    <SettingsPageContainer>
      {environmentId === null ? (
        <p className="text-sm text-muted-foreground">
          {gt`Sync requires permission to edit settings and manage threads on this machine.`}
        </p>
      ) : (
        <OssSyncPanel key={environmentId} environmentId={environmentId} view={view} />
      )}
    </SettingsPageContainer>
  );
}

function OssSyncPanel({ environmentId, view }: { environmentId: EnvironmentId; view: View }) {
  const gt = useGT();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && !project.archivedAt,
  );
  const command = useAtomCommand(ossSync, { reportFailure: false, reportDefect: false });
  const [snapshot, setSnapshot] = useState<OssSyncSnapshot | null>(null);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<OssSyncInput["type"] | null>("status");
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null);
  const request = useRef(0);

  const run = useStableCallback(
    async (
      input: OssSyncInput,
      onItemError?: (message: string, reason?: string | null) => void,
    ) => {
      const ticket = ++request.current;
      setPending(input.type);
      setNotice(null);
      const result = await command({ environmentId, input });
      if (ticket !== request.current) return null;
      request.current++;
      setPending(null);
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        const reason =
          error && typeof error === "object" && "reason" in error ? error.reason : null;
        const message =
          reason === "conflict" && (input.type === "projectPreview" || input.type === "projectSync")
            ? gt`Check for local or cloud changes, then try again. If this project already exists in OSS, link it from Cloud projects.`
            : syncFailure(reason, gt);
        if (onItemError) onItemError(message, typeof reason === "string" ? reason : null);
        else setNotice({ error: true, message });
        return null;
      }
      const data = result.value;
      if (input.type === "test") {
        setNotice({
          error: false,
          message: gt`OSS can list this prefix. Writing and decryption have not been tested.`,
        });
        return data;
      }
      const reset = input.type === "save" || input.type === "clear";
      setSnapshot(data);
      if (reset) setEditing(false);
      const message =
        input.type === "projectSync" && data.projectPreview
          ? gt`Project sync complete. Threads ${{ threads: data.projectPreview.threads }} · Files ${{ files: data.projectPreview.files }} · Threads skipped ${{ skipped: data.projectPreview.skipped }} · Conflicts ${{ conflicts: data.projectPreview.conflicts }}`
          : syncMessage(data.result, gt);
      if (!onItemError && message) setNotice({ error: false, message });
      return data;
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read redacted local status once, never contact OSS on mount
  useEffect(() => {
    void run({ type: "status" });
    return () => {
      request.current++;
    };
  }, [run]);

  const live = useOssSyncLive(environmentId);
  const progress = live.progress ?? snapshot?.progress;

  const feedback = notice ? (
    <p
      role={notice.error ? "alert" : "status"}
      className={notice.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
    >
      {notice.message}
      {!notice.error && <OssSkippedThreads threads={snapshot?.projectPreview?.skippedThreads} />}
    </p>
  ) : null;

  if (!snapshot) {
    return (
      <SettingsSection id="oss-sync" title={gt`Alibaba Cloud OSS`}>
        <div className="space-y-2 p-4">
          {pending ? (
            <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
          ) : (
            <>
              {feedback}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void run({ type: "status" })}
              >{gt`Retry`}</Button>
            </>
          )}
        </div>
      </SettingsSection>
    );
  }

  return (
    <>
      {view === "connection" ? (
        <OssSyncConnection
          saved={snapshot.config}
          linked={!!snapshot.projectBindings?.length}
          editing={editing}
          onEdit={(next) => {
            setNotice(null);
            setEditing(next);
          }}
          pending={pending}
          run={run}
        />
      ) : !snapshot.config ? (
        <div className="mx-auto flex max-w-sm flex-col items-center gap-4 py-12 text-center">
          <CloudIcon aria-hidden className="size-9 text-muted-foreground" />
          <h2 className="text-base font-semibold">{gt`Sync projects`}</h2>
          <p className="text-sm text-muted-foreground">{gt`Connect this device to OSS before syncing projects.`}</p>
          <Button render={<Link to="/settings/sync" />} size="sm">{gt`Configure OSS`}</Button>
        </div>
      ) : null}
      {view === "connection" && snapshot.config && !editing && (
        <Link to="/sync" className="text-sm text-primary hover:underline">{gt`Manage sync`}</Link>
      )}
      {feedback}
      {progress && !editing && (
        <ProjectProgress
          key={progress.projectId}
          value={progress}
          title={progress.title ?? projects.find((p) => p.id === progress.projectId)?.title}
        />
      )}
      {view !== "connection" && snapshot.config && !editing && snapshot.projectBindings ? (
        <OssSyncProjects
          initialTab={view === "manager" ? "pending" : "local"}
          environmentId={environmentId}
          projects={projects}
          bindings={snapshot.projectBindings}
          pending={pending}
          run={run}
          onReset={() => setNotice(null)}
        />
      ) : null}
    </>
  );
}

function ProjectProgress({
  value,
  title,
}: {
  value: OssProjectProgress;
  title: string | undefined;
}) {
  const gt = useGT();
  const phase = syncPhaseLabel(value.phase, gt);
  const summary = syncProgressSummary(value);
  const transferring =
    (value.phase === "upload" || value.phase === "download") && (value.totalBytes ?? 0) > 0;
  return (
    <div className="sticky top-0 z-10 space-y-2 rounded-lg border border-border bg-background px-4 py-3 text-sm shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2" role="status">
        <span className="min-w-0 wrap-anywhere font-medium">
          {title && <>{title} · </>}
          {phase}
        </span>
        {summary && <span className="text-xs text-muted-foreground tabular-nums">{summary}</span>}
      </div>
      {transferring ? (
        <progress
          className="block h-1 w-full accent-primary"
          aria-label={phase}
          value={value.bytes ?? 0}
          max={value.totalBytes}
        />
      ) : (
        value.total > 0 && (
          <progress
            className="block h-1 w-full accent-primary"
            aria-label={phase}
            value={value.current}
            max={value.total}
          />
        )
      )}
      {value.item && (
        <p className="text-xs wrap-anywhere text-muted-foreground" dir="auto">
          {value.item}
        </p>
      )}
      {!!value.recent?.length && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{gt`Recently processed`}</summary>
          <ul className="mt-1 max-h-36 space-y-1 overflow-y-auto">
            {value.recent.map((item) => (
              <li key={item} dir="auto" className="wrap-anywhere">
                {item}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
