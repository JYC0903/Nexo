import {
  type OssSyncError,
  type OssSyncInput,
  type OssSyncLive,
  type OssSyncSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as NodeOS from "node:os";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Stream from "effect/Stream";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { createOssStore } from "./OssStore.ts";
import { makeEngine } from "./SyncEngine.ts";
import { makeSyncThreads } from "./SyncThreads.ts";

export class OssSyncService extends Context.Service<
  OssSyncService,
  {
    readonly run: (input: OssSyncInput) => Effect.Effect<OssSyncSnapshot, OssSyncError>;
    readonly stream: Stream.Stream<OssSyncLive>;
  }
>()("t3/sync/OssSyncService") {}

export const layer = Layer.effect(
  OssSyncService,
  Effect.gen(function* () {
    const projects = yield* ProjectService;
    const config = yield* ServerConfig.ServerConfig;
    const engine = yield* makeEngine({
      secrets: yield* ServerSecretStore,
      sql: yield* SqlClient.SqlClient,
      projects: projects.listShells(),
      projectRoot: (projectId) =>
        projects
          .getById(projectId)
          .pipe(
            Effect.map((p) =>
              Option.isSome(p) && p.value.archivedAt === null ? p.value.workspaceRoot : undefined,
            ),
          ),
      threads: yield* makeSyncThreads,
      store: createOssStore,
      device: NodeOS.hostname().trim().slice(0, 128) || "unknown",
      attachmentsDir: config.attachmentsDir,
    });
    return OssSyncService.of({ run: engine.run, stream: engine.stream });
  }),
);
