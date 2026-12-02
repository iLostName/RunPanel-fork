import { cliFile } from "@/services/cli-file";

/**
 * `runpanel`, the command line, for `curl … -o runpanel.mjs` on any computer.
 *
 * Public, like the service worker and the icons: the file holds no secret and
 * the token it will use is pasted later, at `runpanel login`. It says which
 * build of the panel it came from with the build's opaque id, never the
 * version (services/cli-file.ts). No cookie, no session, nothing written:
 * the same answer for everyone, read from memory after the first request.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const file = await cliFile();
    return new Response(file.text, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        // A proxy in front of the panel must not hand out the file of the build before an update.
        "Cache-Control": "no-cache",
      },
    });
  } catch {
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
}
