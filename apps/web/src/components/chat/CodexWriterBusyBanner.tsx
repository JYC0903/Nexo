import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { LockKeyholeIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useCodexWriterPreflight } from "../../state/codexWriter";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { CODEX_WRITER_CONFLICT_TITLE } from "./codexWriter";

export function CodexWriterBusyBanner(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  canOperate: boolean;
  copy: () => Promise<void>;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const check = useCodexWriterPreflight();
  const banner = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"checking" | "copying" | "busy" | "unknown" | null>(null);
  const pending = state === "checking" || state === "copying";
  const recheck = async () => {
    if (!props.canOperate || pending) return;
    setState("checking");
    const status = await check(props.environmentId, props.threadId);
    // The route, or the error on it, may have changed while the server checked.
    if (!banner.current) return;
    if (status === "available") {
      props.onDismiss();
      toastManager.add({
        type: "success",
        title: gt`This conversation is available. Send when you're ready.`,
      });
    } else {
      setState(status);
    }
  };
  const copy = async () => {
    if (!props.canOperate || pending) return;
    setState("copying");
    await props.copy().finally(() => setState(null));
  };

  return (
    <div
      ref={banner}
      className="pointer-events-auto mx-auto w-fit max-w-[min(48rem,calc(100%-2rem))] pt-3"
    >
      <Alert variant="warning" surface="glass" controlAlignment="first-line">
        <LockKeyholeIcon />
        <AlertTitle>{m(CODEX_WRITER_CONFLICT_TITLE)}</AlertTitle>
        <AlertDescription>
          <p>
            <T>Close it in the Codex app, CLI, or IDE extension, then check again.</T>
          </p>
          <p>
            <T>
              A copy starts a separate conversation with recent messages. It shares the same project
              files and sends nothing automatically.
            </T>
          </p>
          {state === "busy" || state === "unknown" ? (
            <p role="status" className="font-medium">
              {state === "busy"
                ? gt`This conversation is still in use.`
                : gt`Couldn't check availability. Try again.`}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={!props.canOperate || pending}
              onClick={recheck}
            >
              {state === "checking" ? gt`Checking…` : gt`Check again`}
            </Button>
            <Button size="xs" disabled={!props.canOperate || pending} onClick={copy}>
              {state === "copying" ? gt`Copying…` : gt`Copy and continue`}
            </Button>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Dismiss error`}
            disabled={pending}
            onClick={props.onDismiss}
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
