import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OssSyncInput, OssSyncSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { ossSync, useOssSyncEnvironment } from "~/state/ossSync";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { syncFailure, syncMessage } from "./OssSync.logic";
import { OssSyncConnection } from "./OssSyncConnection";
import { OssSyncThreads } from "./OssSyncThreads";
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
      setPending(null);
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        const reason =
          error && typeof error === "object" && "reason" in error ? error.reason : null;
        const message = syncFailure(reason, gt);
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
      const message = syncMessage(data.result, gt);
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
        linked={snapshot.bindings.length > 0}
        editing={editing}
        onEdit={(next) => {
          setNotice(null);
          setEditing(next);
        }}
        pending={pending}
        run={run}
      />
      {feedback}
      {snapshot.config && !editing ? (
        <OssSyncThreads
          environmentId={environmentId}
          bindings={snapshot.bindings}
          cloud={snapshot.cloud}
          pending={pending}
          run={run}
          onReset={() => setNotice(null)}
        />
      ) : null}
    </>
  );
}
