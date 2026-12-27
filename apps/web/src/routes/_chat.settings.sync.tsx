import { createFileRoute } from "@tanstack/react-router";
import { OssSyncSettings } from "../components/settings/OssSyncSettings";

export const Route = createFileRoute("/_chat/settings/sync")({
  component: () => <OssSyncSettings view="connection" />,
});
