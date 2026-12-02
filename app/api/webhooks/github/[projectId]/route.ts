/**
 * The one route whose error strings stay in English.
 *
 * Everything else the panel says is Italian, because an operator reads it.
 * These are read by GitHub — they land in the repository's "Recent Deliveries"
 * list, next to GitHub's own English UI, and whoever debugs a rejected webhook
 * is reading them there rather than here.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb, nowIso } from "@/lib/db";
import type { WebhookStatus } from "@/lib/db/schema";
import { generateId } from "@/lib/utils";
import { consumeRateLimit } from "@/lib/rate-limit";
import { readBodyCapped } from "@/lib/read-body";
import { verifyWebhookSignature } from "@/services/git-manager";
import { autoDeploy } from "@/services/auto-deploy";
import { spurCiWait } from "@/services/ci-gate";
import { isCommitSha } from "@/lib/git-ref";
import { parseCiSettings } from "@/lib/ci-gate";
import type { GitHubPushPayload } from "@/lib/github";
import { parsePullRequest } from "@/lib/previews";
import { handlePullRequest } from "@/services/previews";

type Params = { params: Promise<{ projectId: string }> };

const MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * How many refused deliveries a project may write per hour.
 *
 * Refusals used to be dropped entirely, and the reasoning was sound: this
 * endpoint is public, so recording before the signature is checked is an
 * unauthenticated INSERT that anyone holding a project id can repeat until the
 * disk is full. But the cost of dropping them is that the single most common
 * setup mistake — a secret typed wrong, or not typed at all — produces no
 * evidence anywhere in the panel, which is most of why auto-deploy "just
 * doesn't work" with nothing to look at.
 *
 * A handful an hour is enough for the evidence and not enough for the attack;
 * the rest stay a log line. The limiter is the DB-backed one, so this survives a
 * restart along with everything else.
 */
const REJECTED_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export async function POST(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const db = await getDb();

  const project = await db
    .selectFrom("projects")
    .selectAll()
    .where("id", "=", projectId)
    .executeTakeFirst();

  // Answered the same way as a bad signature, deliberately. Distinguishing the
  // two told an unauthenticated caller which project ids exist.
  if (!project) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  async function recordDelivery(
    status: WebhookStatus,
    summary: Record<string, unknown>,
    deploymentId: string | null = null
  ) {
    await db
      .insertInto("webhook_deliveries")
      .values({
        id: generateId(),
        project_id: projectId,
        status,
        deployment_id: deploymentId,
        payload_summary: JSON.stringify(summary),
        received_at: nowIso(),
      })
      .execute();
  }

  /** A refusal, recorded only while this project is under its hourly budget. */
  async function recordRejection(summary: Record<string, unknown>) {
    const { allowed } = await consumeRateLimit(
      `webhook-rejected:${projectId}`,
      REJECTED_PER_HOUR,
      HOUR_MS
    );
    if (allowed) await recordDelivery("rejected", summary);
  }

  // Verify signature — cap payload size first
  const signature = request.headers.get("x-hub-signature-256") || "";
  const raw = await readBodyCapped(request, MAX_PAYLOAD_BYTES);
  if (!raw) {
    return NextResponse.json({ error: "File troppo grande" }, { status: 413 });
  }
  const body = raw.toString("utf8");

  if (!verifyWebhookSignature(raw, signature, project.webhook_secret)) {
    console.warn(`[webhook] Rejected delivery for project ${projectId}: invalid signature`);
    await recordRejection({
      event: request.headers.get("x-github-event"),
      reason: signature ? "invalid signature" : "no signature — the webhook has no secret set",
    });
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const event = request.headers.get("x-github-event");

  /*
    Both content types GitHub can send, because it sends whichever one the
    webhook was configured with and the choice is a dropdown in its form.

    `application/x-www-form-urlencoded` used to pass the signature — the HMAC is
    over the raw body either way — and then die in `JSON.parse` as a bare
    400 "Invalid JSON", which reads like a bug in the sender. It is a body with
    the payload in a `payload` field, so it is read as one.
  */
  const contentType = request.headers.get("content-type") ?? "";
  const formEncoded = contentType.includes("application/x-www-form-urlencoded");

  let payload: GitHubPushPayload;
  try {
    payload = JSON.parse(formEncoded ? (new URLSearchParams(body).get("payload") ?? "") : body);
  } catch {
    await recordRejection({ event, reason: "unreadable body", contentType });
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  /*
    The ping, answered as what it is.

    GitHub sends one the moment a webhook is created, and its own docs call it
    the confirmation that the hook is set up correctly. Filed under "not a push
    event" it was the only feedback the operator got, and it read as a refusal —
    so the one delivery designed to say "this works" was the one saying the
    least.
  */
  if (event === "ping") {
    await recordDelivery("accepted", { event, contentType, formEncoded });
    return NextResponse.json({ message: "Pong — RunPanel received this webhook" });
  }

  // In the trash (lib/trash.ts): nothing is deployed, no preview made, no CI
  // waited for. Recorded as ignored, with why; its restore turns it back on.
  if (project.trashed_at) {
    await recordDelivery("ignored", { event, reason: "nel cestino" });
    return NextResponse.json({ message: "Ignorato: il progetto è nel cestino" });
  }

  /*
    A pull request opened, pushed to or closed: the previews of production
    (services/previews.ts). The hook asks for these only while previews are
    on, and whatever arrives otherwise is filed as ignored, with the reason.
  */
  if (event === "pull_request") {
    const action = typeof payload.action === "string" ? payload.action.slice(0, 40) : "";
    const pr = parsePullRequest(payload.pull_request);
    if (!pr) {
      await recordDelivery("ignored", { event, action, reason: "unreadable pull request" });
      return NextResponse.json({ message: "Event ignored" });
    }
    const outcome = await handlePullRequest(project, action, pr, "webhook");
    await recordDelivery(outcome.status, { event, ...outcome.summary }, outcome.deploymentId);
    return NextResponse.json({ message: outcome.message });
  }

  /*
    A check suite finished, or a commit status changed: a nudge for a push
    waiting for its CI (services/ci-gate.ts), which reads GitHub again now
    instead of at its next turn. What the delivery says is not trusted for
    the decision — the API is read. The hook asks for these only while the
    project waits for its CI, and a delivery about a commit nothing waits for
    is not recorded: a busy repository sends one per suite and per status,
    and they would push the pushes out of the history.
  */
  if ((event === "check_suite" || event === "status") && parseCiSettings(project.ci_settings).enabled) {
    const raw = event === "status" ? payload.sha : payload.check_suite?.head_sha;
    const sha = typeof raw === "string" ? raw.toLowerCase() : "";
    const waiting = isCommitSha(sha) ? await spurCiWait(project, sha) : 0;
    if (waiting === 0) return NextResponse.json({ message: "Event ignored" });
    await recordDelivery("accepted", { event, commit: sha.slice(0, 7), reason: "CI checked again" });
    return NextResponse.json({ message: "CI checked again" });
  }

  if (event !== "push") {
    await recordDelivery("ignored", { event, reason: "not a push event" });
    return NextResponse.json({ message: "Event ignored" });
  }

  if (!project.auto_deploy) {
    await recordDelivery("ignored", { event, reason: "auto_deploy disabled" });
    return NextResponse.json({ message: "Auto-deploy disabled" });
  }

  // Check branch matches — sanitize to prevent injection
  const ref = typeof payload.ref === "string" ? payload.ref : "";
  const pushBranch = ref.replace("refs/heads/", "").replace(/[^a-zA-Z0-9._/-]/g, "");
  if (pushBranch !== project.source_branch) {
    await recordDelivery("ignored", {
      event,
      branch: pushBranch,
      expected: project.source_branch,
      reason: "branch mismatch",
    });
    return NextResponse.json({ message: "Branch mismatch" });
  }

  /*
    A pinned project is held at a commit on purpose, so a push does not move it.

    After the branch check, not before: reported earlier, every push to an
    unrelated branch would be filed as "pinned", and the reason would stop
    meaning anything. Here it appears on exactly the deliveries that would
    otherwise have deployed — which is the case the operator is looking for when
    they wonder why a push changed nothing.

    Recorded as `ignored` rather than `rejected`: the signature was valid and the
    payload was understood — it is the panel that chose not to act, and that is
    the distinction this table exists to make (`rejected` is reserved for bad
    signatures and is what the rate limiter counts).
  */
  if (project.pinned_sha) {
    await recordDelivery("ignored", {
      event,
      branch: pushBranch,
      reason: "project pinned to a commit",
      pinned: project.pinned_sha.slice(0, 7),
    });
    return NextResponse.json({ message: "Project pinned to a commit" });
  }

  // Queued rather than refused. Rejecting a push that arrives during a deploy
  // silently drops it — someone pushes a fix while a build is running and
  // nothing ever picks it up. Through the one way in for automatic deploys,
  // which waits for the CI first when the project asks it to.
  const result = await autoDeploy({
    project,
    trigger: "webhook",
    commitSha: payload.head_commit?.id ?? null,
    commitMessage: payload.head_commit?.message ?? null,
    // Its commits say which files it changed, for the watched folders.
    push: payload,
  });

  const summary = {
    event,
    sender: payload.sender?.login,
    ref,
    head_commit: payload.head_commit?.id?.slice(0, 7),
  };

  if (result.status === "not-found") {
    return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  }

  // Said as a failure so the delivery shows up red and can be sent again.
  if (result.status === "unavailable") {
    await recordDelivery("ignored", { ...summary, reason: "panel restarting" });
    return NextResponse.json({ error: "Panel restarting" }, { status: 503 });
  }

  if (result.status === "queued") {
    await recordDelivery("accepted", { ...summary, queued: true });
    return NextResponse.json({ message: "Deploy queued behind the running one" });
  }

  if (result.status === "waiting") {
    await recordDelivery("accepted", { ...summary, waiting: "ci" }, result.deploymentId);
    return NextResponse.json({ message: "Waiting for CI before deploying", deploymentId: result.deploymentId });
  }

  // The push touched none of the watched folders (lib/watch-paths.ts): the
  // panel chose not to act, which is what `ignored` records.
  if (result.status === "skipped") {
    await recordDelivery("ignored", { ...summary, reason: "no watched path changed" }, result.deploymentId);
    return NextResponse.json({ message: "No watched path changed", deploymentId: result.deploymentId });
  }

  await recordDelivery("accepted", summary, result.deploymentId ?? null);
  return NextResponse.json({ message: "Deploy triggered", deploymentId: result.deploymentId });
}
