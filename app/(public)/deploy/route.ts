import { NextRequest } from "next/server";
import { SESSION_COOKIE, isSessionTokenValid } from "@/lib/auth";
import { WIZARD_PATH, parseDeployLink, signInPath, wizardPath } from "@/lib/deploy-link";

/**
 * «Deploy su RunPanel»: the link of a README, opening the new project wizard
 * with the repository filled in.
 *
 * It creates nothing and reads nothing but its own query and whether the
 * browser is signed in: a valid link goes to the wizard, through the sign-in
 * when there is no session (`?next=`, which `safeNextPath` accepts), and
 * anything else to the empty wizard. Every answer is a fixed path of this
 * panel, written as a relative `Location`, so the link cannot send anyone
 * elsewhere. Outside `app/api`, like the badges; never cached.
 */
export async function GET(request: NextRequest) {
  const link = parseDeployLink(request.nextUrl.searchParams);
  let location = WIZARD_PATH;
  if (link) {
    const signedIn = await isSessionTokenValid(request.cookies.get(SESSION_COOKIE)?.value).catch(() => false);
    location = signedIn ? wizardPath(link) : signInPath(link);
  }
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}
