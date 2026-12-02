/**
 * The contract between the panel and `runpanel`, its command line
 * (cli/runpanel.mjs).
 *
 * The panel serves the file at `/cli/runpanel.mjs` with the id of its own build
 * written in, so a copy knows which panel it came from; `GET /api/cli` says
 * which build runs now and which protocol the panel speaks. A different build
 * is a warning, once: «Il pannello è stato aggiornato: runpanel upgrade». A
 * protocol under `CLI_MIN_PROTOCOL` is an error with the same advice.
 *
 * The protocol goes up only when a contract the command line relies on
 * changes, never with an ordinary release. The file declares its own
 * `PROTOCOL`; `cli-unit` holds the two equal.
 *
 * Zero imports: the unit suite loads this file directly.
 */

export const CLI_PROTOCOL = 1;

/** The oldest command line this panel still serves. */
export const CLI_MIN_PROTOCOL = 1;

/** The file's build line, which the panel rewrites when it serves it. */
const BUILD_LINE = /^export const BUILD = "[^"\r\n]*"; \/\/ runpanel:build(?=\r?$)/m;

/** The file as the panel serves it: `build` written into its build line. */
export function stampBuild(source: string, build: string): string {
  if (!BUILD_LINE.test(source)) throw new Error("cli/runpanel.mjs: build line not found");
  return source.replace(BUILD_LINE, () => `export const BUILD = ${JSON.stringify(build)}; // runpanel:build`);
}
