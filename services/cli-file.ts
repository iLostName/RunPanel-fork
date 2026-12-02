import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { stampBuild } from "@/lib/cli-protocol";
import { buildId } from "@/lib/version";
import { panelRelease } from "./panel-update/release";

/**
 * `runpanel`, the command line, as this panel hands it out.
 *
 * Read from `cli/runpanel.mjs` in the panel's own directory, as
 * `lib/version.ts` reads `package.json`, with the build written into it. The
 * build is the opaque id `next build` gave this build, never the version: the
 * file is public, and a public file must not tell whoever scans for an old
 * release which one runs here (the reason for `poweredByHeader`).
 */

export interface CliFile {
  text: string;
  sha256: string;
  bytes: number;
  build: string;
}

/**
 * The build the file carries and `GET /api/cli` reports. Outside a build
 * directory (a dev server) a stand-in that is just as opaque.
 */
export async function cliBuild(): Promise<string> {
  const id = await buildId();
  if (id) return id;
  const { label } = await panelRelease();
  return `dev-${createHash("sha256").update(`runpanel-cli\n${label}`).digest("hex").slice(0, 12)}`;
}

async function produce(): Promise<CliFile> {
  const source = await readFile(path.join(process.cwd(), "cli", "runpanel.mjs"), "utf8");
  const build = await cliBuild();
  const text = stampBuild(source, build);
  const buffer = Buffer.from(text, "utf8");
  return { text, sha256: createHash("sha256").update(buffer).digest("hex"), bytes: buffer.byteLength, build };
}

const globalRef = globalThis as typeof globalThis & { __runpanelCliFile?: Promise<CliFile> };

/**
 * Made once per process in production: the file and the build change only
 * with an update, which restarts the panel. Read again on every call in
 * development, where the file is being edited.
 */
export function cliFile(): Promise<CliFile> {
  if (process.env.NODE_ENV !== "production") return produce();
  const cached = globalRef.__runpanelCliFile;
  if (cached) return cached;
  const made = produce();
  globalRef.__runpanelCliFile = made;
  // A failed read is not kept: the next request tries again.
  made.catch(() => {
    if (globalRef.__runpanelCliFile === made) globalRef.__runpanelCliFile = undefined;
  });
  return made;
}
