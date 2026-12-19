import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OssSyncInput,
  OssSyncSnapshot,
  OssProjectProgress,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useProjects } from "~/state/entities";
import { ossSync, useOssSyncEnvironment } from "~/state/ossSync";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { syncFailure, syncMessage } from "./OssSync.logic";
import { OssSyncConnection } from "./OssSyncConnection";
import { OssSyncProjects } from "./OssSyncProjects";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

export function OssSyncSettings() {
  const gt = useGT();
  const environmentId = useOssSyncEnvironment();
  return (
    <SettingsPageContainer>
      {environmentId === null ? (
        <p className="text-sm text-muted-foreground">
          {gt`Sync requires permission to edit settings and manage threads on this machine.`}
        </p>
      ) : (
        <OssSyncPanel key={environmentId} environmentId={environmentId} />
      )}
    </SettingsPageContainer>
  );
}

function OssSyncPanel({ environmentId }: { environmentId: EnvironmentId }) {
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
    async (input: OssSyncInput, onItemError?: (message: string) => void) => {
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
        if (onItemError) onItemError(message);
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
      setSnapshot((previous) => ({
        ...data,
        cloud: reset ? null : (data.cloud ?? previous?.cloud ?? null),
      }));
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

  const canReadProgress = useAtomValue(
    ossSync.permissionAtom(environmentId, { type: "projectProgress" }),
  );
  const transferring = pending === "projectSync" || pending === "projectPreview";
  const track =
    canReadProgress &&
    !editing &&
    !!snapshot?.config &&
    (transferring || !!snapshot.progress || !!snapshot.projectBindings?.some((link) => link.auto));
  const readProgress = useStableCallback(async (signal: AbortSignal) => {
    const ticket = request.current;
    const result = await command({ environmentId, input: { type: "projectProgress" } }, { signal });
    if (signal.aborted || ticket !== request.current || result._tag === "Failure") return false;
    setSnapshot(result.value);
    return !!result.value.progress;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observe the server's transfer without replacing or cancelling the upload request.
  useEffect(() => {
    if (!track) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const active =
        document.visibilityState !== "hidden" && (await readProgress(controller.signal));
      if (!controller.signal.aborted) timer = setTimeout(poll, transferring || active ? 700 : 8000);
    }
    timer = setTimeout(poll, transferring ? 350 : 1200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [track, transferring, readProgress]);

  const feedback = notice ? (
    <p
      role={notice.error ? "alert" : "status"}
      className={notice.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
    >
      {notice.message}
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
      <OssSyncConnection
        saved={snapshot.config}
        linked={snapshot.bindings.length > 0 || !!snapshot.projectBindings?.length}
        editing={editing}
        onEdit={(next) => {
          setNotice(null);
          setEditing(next);
        }}
        pending={pending}
        run={run}
      />
      {feedback}
      {snapshot.progress && !editing && (
        <ProjectProgress
          key={snapshot.progress.projectId}
          value={snapshot.progress}
          title={projects.find((p) => p.id === snapshot.progress?.projectId)?.title}
        />
      )}
      {snapshot.config && !editing && snapshot.projectBindings ? (
        <OssSyncProjects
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
  const phases = {
    scan: gt`Checking local and cloud data…`,
    threads: gt`Syncing conversations…`,
    upload: gt`Uploading files…`,
    download: gt`Downloading files…`,
    publish: gt`Saving sync changes…`,
  };
  const phase = phases[value.phase];
  return (
    <div className="sticky top-0 z-10 space-y-2 rounded-lg border border-border bg-background px-4 py-3 text-sm shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2" role="status">
        <span className="min-w-0 wrap-anywhere font-medium">
          {title && <>{title} · </>}
          {phase}
        </span>
        {value.total > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {value.current} / {value.total}
          </span>
        )}
      </div>
      {value.total > 0 && (
        <progress
          className="block h-1 w-full accent-primary"
          aria-label={phase}
          value={value.current}
          max={value.total}
        />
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
