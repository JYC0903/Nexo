import type { OssSyncConfig, OssSyncInput, OssSyncSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import type { RunOssSync } from "./OssSync.logic";
import { SecretInput } from "./SecretInput";
import { SettingsSection } from "./settingsLayout";

type ConnectionProps = {
  saved: OssSyncSnapshot["config"];
  linked: boolean;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  pending: OssSyncInput["type"] | null;
  run: RunOssSync;
};

export function OssSyncConnection(props: ConnectionProps) {
  const gt = useGT();
  const { saved, editing, onEdit, pending, run } = props;

  async function disconnect() {
    if (
      await requestConfirmDialog(
        gt`Remove OSS credentials, the recovery key and all sync links from this machine? Local threads and cloud copies will remain. Make sure you have a separate copy of the recovery key.`,
        { variant: "destructive" },
      )
    ) {
      await run({ type: "clear" });
    }
  }

  return (
    <SettingsSection
      id="oss-sync"
      title={gt`Alibaba Cloud OSS`}
      description={gt`Use the same private bucket, prefix and recovery key on each device. Contents are encrypted before upload. OSS storage and requests may incur charges.`}
    >
      {saved && !editing ? (
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0 space-y-1 wrap-anywhere">
            <p className="text-sm font-medium" dir="ltr">
              {saved.bucket}/{saved.prefix}
            </p>
            <p className="text-xs text-muted-foreground" dir="ltr">
              {saved.region}
              {saved.endpoint ? ` · ${saved.endpoint}` : null}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={pending !== null}
              onClick={() => onEdit(true)}
            >{gt`Edit`}</Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={pending !== null}
              onClick={() => void disconnect()}
            >{gt`Clear configuration`}</Button>
          </div>
        </div>
      ) : (
        <ConnectionEditor {...props} />
      )}
    </SettingsSection>
  );
}

function ConnectionEditor({ saved, linked, onEdit, pending, run }: ConnectionProps) {
  const gt = useGT();
  const [draft, setDraft] = useState<OssSyncConfig>({
    region: "cn-hangzhou",
    bucket: "",
    prefix: "nexo-sync/",
    endpoint: "",
    ...saved,
    accessKeyId: "",
    accessKeySecret: "",
    recoveryKey: "",
  });
  const [generated, setGenerated] = useState(false);
  const [backedUp, setBackedUp] = useState(false);
  const [copyResult, setCopyResult] = useState<boolean | null>(null);
  const busy = pending !== null;
  const moved =
    saved &&
    (draft.region.trim() !== saved.region ||
      draft.bucket.trim() !== saved.bucket ||
      draft.prefix.trim() !== saved.prefix);
  const changedLocation = moved || (saved && draft.endpoint.trim() !== saved.endpoint);
  const id = draft.accessKeyId.trim();
  const secret = draft.accessKeySecret.trim();
  const ready = Boolean(
    draft.region.trim() &&
    draft.bucket.trim() &&
    draft.prefix.trim() &&
    ((saved && !changedLocation && !id && !secret) || (id && secret)),
  );
  const validKey = /^[a-f0-9]{64}$/.test(draft.recoveryKey.trim());
  const canSave =
    ready &&
    (validKey || (saved && !moved && !draft.recoveryKey.trim())) &&
    (!generated || backedUp);

  function update(field: keyof OssSyncConfig, value: string) {
    onEdit(true);
    setDraft({ ...draft, [field]: value });
    if (field === "recoveryKey") {
      setGenerated(false);
      setBackedUp(false);
      setCopyResult(null);
    }
  }

  function generate() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    update("recoveryKey", Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    setGenerated(true);
  }

  async function copy() {
    const copied = await writeTextToClipboard(draft.recoveryKey.trim()).catch(() => false);
    setCopyResult(copied);
  }

  function submit(type: "save" | "test") {
    void run({
      type,
      config: {
        region: draft.region.trim(),
        bucket: draft.bucket.trim(),
        prefix: draft.prefix.trim(),
        endpoint: draft.endpoint.trim(),
        accessKeyId: draft.accessKeyId.trim(),
        accessKeySecret: draft.accessKeySecret.trim(),
        recoveryKey: type === "test" ? "" : draft.recoveryKey.trim(),
      },
    });
  }

  function field(key: keyof OssSyncConfig, label: string, placeholder?: string) {
    const secret = key === "accessKeyId" || key === "accessKeySecret" || key === "recoveryKey";
    const input = {
      value: draft[key],
      maxLength: 512,
      placeholder: placeholder ?? "",
      disabled: busy || (linked && (key === "recoveryKey" || (!secret && key !== "endpoint"))),
      onValueChange: (value: string) => update(key, value),
    };
    return (
      <label className="grid min-w-0 gap-1.5 text-sm">
        {label}
        {secret ? (
          <SecretInput
            {...input}
            configured={saved !== null && !(key === "recoveryKey" ? moved : changedLocation)}
          />
        ) : (
          <Input {...input} autoComplete="off" spellCheck={false} dir="ltr" />
        )}
      </label>
    );
  }

  return (
    <div className="@container space-y-4 p-4">
      <div className="grid min-w-0 gap-3 @md:grid-cols-2">
        {field("bucket", gt`Bucket name`, "my-private-bucket")}
        {field("region", gt`Region ID`, "cn-hangzhou")}
        {field("prefix", gt`Object prefix`, "nexo-sync/")}
        {field("endpoint", gt`HTTPS endpoint (optional)`, gt`Use regional endpoint`)}
      </div>
      <p className="text-xs text-muted-foreground">
        {gt`Use a separate RAM identity for this device with list, read and write access limited to this prefix. Do not use account owner keys.`}
      </p>
      <div className="grid min-w-0 gap-3 @md:grid-cols-2">
        {field("accessKeyId", gt`RAM AccessKey ID`)}
        {field("accessKeySecret", gt`RAM AccessKey Secret`)}
      </div>
      {changedLocation ? (
        <p className="text-xs text-muted-foreground">{gt`Re-enter both RAM credentials after changing the sync location. Only use a domain you trust.`}</p>
      ) : null}
      {linked ? (
        <p className="text-xs text-muted-foreground">{gt`Unlink all projects and threads to change the sync location or recovery key.`}</p>
      ) : (
        <div className="space-y-2">
          {moved ? (
            <p className="text-xs text-muted-foreground">{gt`Enter the recovery key for the new bucket and prefix.`}</p>
          ) : null}
          {field("recoveryKey", gt`Recovery key`, gt`64 lowercase hexadecimal characters`)}
          <p className="text-xs text-muted-foreground">
            {gt`Generate a key only on the first device. Copy it and store it offline. Without this key, you cannot recover the cloud data.`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || draft.recoveryKey !== ""}
              onClick={generate}
            >
              {gt`Generate recovery key`}
            </Button>
            {validKey ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void copy()}>
                {copyResult ? gt`Copied` : gt`Copy key`}
              </Button>
            ) : null}
            {copyResult === false ? (
              <span
                role="alert"
                className="text-xs text-destructive"
              >{gt`Copy failed. Select the key and copy it manually.`}</span>
            ) : null}
          </div>
          {draft.recoveryKey.trim() && !validKey ? (
            <p
              role="alert"
              className="text-xs text-destructive"
            >{gt`Enter 64 lowercase hexadecimal characters.`}</p>
          ) : null}
          {generated ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={backedUp} disabled={busy} onCheckedChange={setBackedUp} />
              {gt`I saved the recovery key offline`}
            </label>
          ) : null}
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {saved ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onEdit(false)}
          >{gt`Cancel`}</Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={!ready || busy}
          onClick={() => submit("test")}
        >
          {pending === "test" ? gt`Testing…` : gt`Test connection`}
        </Button>
        <Button size="sm" disabled={!canSave || busy} onClick={() => submit("save")}>
          {pending === "save" ? gt`Saving…` : gt`Save configuration`}
        </Button>
      </div>
    </div>
  );
}
