import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { OssSyncSettings } from "../components/settings/OssSyncSettings";

export const Route = createFileRoute("/_chat/sync")({ component: SyncPage });

function SyncPage() {
  const gt = useGT();
  return (
    <AppRouteModal label={gt`Manage sync`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
          <h1 className="flex-1 text-sm font-semibold">{gt`Manage sync`}</h1>
          <AppRouteModalClose />
        </header>
        <OssSyncSettings view="manager" />
      </div>
    </AppRouteModal>
  );
}
