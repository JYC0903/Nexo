#!/usr/bin/env node

// Android masks a 72dp safe area inside 108dp; full-bleed backgrounds and a separate wordmark avoid double silhouettes/cropping.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { renderNexoIcon } from "./lib/nexo-icons.ts";

const ADAPTIVE_CANVAS = 432;
const OUTPUT_DIRECTORY = "apps/mobile/assets";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const mark = yield* fs.readFileString(path.join(repositoryRoot, "assets/prod/logo.svg"));
  const layer = (
    channel: "production" | "development" | "preview",
    shape: "foreground" | "background",
  ) =>
    Effect.tryPromise({
      try: () => renderNexoIcon(mark, channel, shape, ADAPTIVE_CANVAS).png().toBuffer(),
      catch: (cause) => new AndroidIconRenderError({ layer: channel, cause }),
    });
  const foreground = yield* layer("production", "foreground");
  const outputs = [
    ["android-icon-foreground.png", foreground],
    ["android-icon-mark.png", foreground],
    ["android-icon-background-dev.png", yield* layer("development", "background")],
    ["android-icon-background-nightly.png", yield* layer("preview", "background")],
  ] as const;
  for (const [name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, OUTPUT_DIRECTORY, name), contents);
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
