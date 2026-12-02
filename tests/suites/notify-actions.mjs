import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { client, createReporter, SETUP_TOKEN, sleep } from "../harness.mjs";
import { browserKeys, decryptPush, startPushService, subscriptionJson } from "../push-fake.mjs";

/**
 * The buttons of a push, end to end, with the push service of tests/push-fake.mjs.
 *
 * A deploy that fails, of a project whose earlier deploy worked, reaches the
 * owner's device with «Rollback» and «Apri»; the token in it says what it
 * would do, works once, only with the owner's session, and pins the project
 * at the commit that worked, in the activity log as asked from a push. An
 * account that may only read the project gets «Apri» alone, and the rollback
 * once it may deploy. «Riavvia» answers at once and tells how it went when
 * asked again. A forged, expired or another account's token does nothing.
 *
 * The project's source is a `file://` path that does not exist, so its deploys
 * fail at once, without a network; the commit that worked before is a row
 * written into the store, and so is the restart button, signed with the key
 * the panel derives from its secret in the data directory.
 */
export const meta = {
  name: "notify-actions",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  env: { RUNPANEL_PUSH_SERVICES: "127.0.0.1" },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const GOOD = "a".repeat(40);

/** The server's store, whichever driver it runs. */
function storeHandle(dataDir) {
  const require = createRequire(import.meta.url);
  const file = join(dataDir, "runpanel.db");
  const { Kysely, SqliteDialect, PostgresDialect } = require("kysely");
  if (existsSync(file)) {
    const sqlite = new (require("better-sqlite3"))(file);
    sqlite.pragma("busy_timeout = 5000");
    return new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  }
  const url = process.env.RUNPANEL_TEST_PG_URL;
  if (!url) return null;
  const { Pool } = require("pg");
  return new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 2 }) }) });
}

/** A button the panel would have made: the same derivation as lib/crypto.ts, written apart. */
function signer(dataDir) {
  const secret = process.env.RUNPANEL_SECRET || readFileSync(join(dataDir, ".secret"), "utf8").trim();
  const base = Buffer.from(secret, "hex").subarray(0, 32);
  const key = Buffer.from(hkdfSync("sha256", base, Buffer.alloc(0), "runpanel:notify-actions", 32));
  return (id) => `${id}.${createHmac("sha256", key).update(id).digest().subarray(0, 16).toString("base64url")}`;
}

export async function run({ base, dataDir }) {
  const r = createReporter("notify-actions");
  const service = await startPushService();
  const db = storeHandle(dataDir);
  try {
    if (!db) {
      r.check("the store is reachable", false, "no store for this driver");
      return r.result();
    }
    await suite(r, base, dataDir, service, db);
  } finally {
    await service.close();
    await db?.destroy();
  }
  return r.result();
}

async function suite(r, base, dataDir, service, db) {
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`;
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "actions-suite-pw" }));
  const ownerId = (await owner.call("/api/account")).body?.id;

  let res = await owner.call("/api/account/push");
  const publicKey = res.body?.publicKey;
  const ownerKeys = browserKeys();
  res = await owner.call(
    "/api/account/push/devices",
    json("POST", { subscription: subscriptionJson(`${service.origin}/push/owner`, ownerKeys), name: "Telefono", applicationServerKey: publicKey, events: ["deploy.finished"], filter: "all" })
  );
  r.check("the owner's device is on", res.status === 201, show(res));

  res = await owner.call("/api/projects", json("POST", { name: "Shop" }));
  const projectId = res.body?.id;
  r.check("a project", res.status === 201 && Boolean(projectId), show(res));
  // From GitHub as far as the panel knows, from a path that is not there as far as git does.
  await db.updateTable("projects").set({ source_type: "github", source_url: "file:///runpanel-no-such-repo-for-the-suite", source_branch: "main" }).where("id", "=", projectId).execute();
  const earlier = new Date(Date.now() - 3_600_000).toISOString();
  await db
    .insertInto("deployments")
    .values({ id: "prev-good", project_id: projectId, trigger_type: "manual", commit_sha: GOOD, commit_message: "fix login\n\nmore words", status: "superseded", started_at: earlier, finished_at: earlier, error_message: null, start_cmd: null, artifact_dir: null })
    .execute();

  const pushesTo = (path) => service.to(path);
  const open = (entry, keys) => {
    try {
      return JSON.parse(decryptPush(entry.body, keys).plaintext.toString("utf8"));
    } catch {
      return null;
    }
  };
  const waitIdle = async () => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && (await owner.call(`/api/projects/${projectId}`)).body?.status === "deploying") await sleep(300);
  };

  // --- a failed deploy: «Rollback» and «Apri» ------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/deploy`, json("POST", {}));
  r.check("a deploy starts, and fails", res.status === 202, show(res));
  r.check("the owner's device hears of it", await service.until(() => pushesTo("/push/owner").length >= 1, 20_000), String(pushesTo("/push/owner").length));
  await waitIdle();
  const failure = open(pushesTo("/push/owner")[0], ownerKeys);
  const actions = failure?.actions ?? [];
  r.check("with two buttons, «Rollback» then «Apri»", actions.map((a) => a.action).join() === "rollback,open" && actions[0]?.title === "Rollback", JSON.stringify(actions));
  r.check("«Apri» opens the project", actions[1]?.url === `/projects/${projectId}`, actions[1]?.url);
  const url = new URL(actions[0]?.url ?? "/x", "http://x");
  const token = url.searchParams.get("action");
  r.check("«Rollback» opens it with the question, by a token", url.pathname === `/projects/${projectId}` && /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}$/.test(token ?? ""), actions[0]?.url);
  r.check("nothing else of the button travels: no project's secret, no commit message", !JSON.stringify(failure).includes("fix login"));
  const path = `/api/notifications/actions/${encodeURIComponent(token)}`;

  res = await client(base).call(path);
  r.check("without a session the token says nothing", res.status === 401, show(res));
  res = await owner.call(path);
  r.check(
    "with the owner's, what it would do: back to the commit that worked",
    res.status === 200 && res.body.kind === "rollback" && res.body.project?.name === "Shop" && res.body.commit?.short === "aaaaaaa" && res.body.commit?.subject === "fix login" && res.body.usable === true,
    show(res)
  );
  const forged = `${token.slice(0, 17)}${token[17] === "A" ? "B" : "A"}${token.slice(18)}`;
  res = await owner.call(`/api/notifications/actions/${encodeURIComponent(forged)}`);
  r.check("a token whose signature does not hold does not exist", res.status === 404, show(res));

  // Another account, with no access at all: not theirs.
  res = await owner.call("/api/users", json("POST", { email: "dev@runpanel.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: res.body?.invitePath?.split("/").pop(), password: "dev-actions-pw-1" }));
  res = await dev.call(path);
  r.check("another account cannot read it", res.status === 403, show(res));
  res = await dev.call(path, json("POST", {}));
  r.check("nor press it", res.status === 403, show(res));

  res = await owner.call(path, json("POST", {}));
  r.check("the owner presses it: a deploy starts", res.status === 202 && ["pending", "queued"].includes(res.body?.status) && res.body?.message, show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project now stays at the commit that worked", res.body?.pinned_sha === GOOD, String(res.body?.pinned_sha));
  res = await owner.call(path, json("POST", {}));
  r.check("the same button again does nothing, and says so", res.status === 410 && /già stato usato/.test(res.body?.error ?? ""), show(res));
  res = await owner.call(path);
  r.check("and reads as used", res.status === 200 && res.body.used === true && res.body.usable === false, show(res));
  await waitIdle();

  const audit = (await owner.call(`/api/audit?scope=project&scopeId=${projectId}`)).body?.entries ?? [];
  r.check(
    "the deploy is in the activity log, by the owner, from a push",
    audit.some((e) => e.action === "project.deploy" && e.userId === ownerId && /aaaaaaa/.test(e.detail ?? "") && /da una notifica push/.test(e.detail ?? "")),
    JSON.stringify(audit.map((e) => [e.action, e.detail]))
  );

  // --- who sees which button ----------------------------------------------------------------------
  await db.updateTable("projects").set({ pinned_sha: null, pinned_at: null }).where("id", "=", projectId).execute();
  const devKeys = browserKeys();
  res = await dev.call("/api/account/push/devices", json("POST", { subscription: subscriptionJson(`${service.origin}/push/dev`, devKeys), name: "Dev", events: ["deploy.finished"], filter: "all" }));
  r.check("the second account turns pushes on", res.status === 201, show(res));
  const grant = (level) => owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level, terminal: false }] } }));
  await grant("read");
  await owner.call(`/api/projects/${projectId}/deploy`, json("POST", {}));
  r.check("reading the project, it hears of the failure", await service.until(() => pushesTo("/push/dev").length >= 1, 20_000));
  await waitIdle();
  let devPush = open(pushesTo("/push/dev")[0], devKeys);
  r.check("with «Apri» alone: going back is not its to do", (devPush?.actions ?? []).map((a) => a.action).join() === "open", JSON.stringify(devPush?.actions));
  await grant("operate");
  // A device of its own: the first one keeps quiet for a minute after a push, joining what comes meanwhile.
  const laptopKeys = browserKeys();
  res = await dev.call("/api/account/push/devices", json("POST", { subscription: subscriptionJson(`${service.origin}/push/dev-laptop`, laptopKeys), name: "Portatile", events: ["deploy.finished"], filter: "all" }));
  r.check("and on a second device", res.status === 201, show(res));
  await owner.call(`/api/projects/${projectId}/deploy`, json("POST", {}));
  r.check("operating it, the next failure arrives too", await service.until(() => pushesTo("/push/dev-laptop").length >= 1, 20_000));
  await waitIdle();
  devPush = open(pushesTo("/push/dev-laptop")[0], laptopKeys);
  r.check("now with «Rollback»", (devPush?.actions ?? []).map((a) => a.action).join() === "rollback,open", JSON.stringify(devPush?.actions));

  // --- «Riavvia»: at once, then how it went --------------------------------------------------------
  const sign = signer(dataDir);
  const button = async (id, values) => {
    await db
      .insertInto("notify_actions")
      .values({ id, kind: "restart", asks: 0, user_id: ownerId, project_id: projectId, expires_at: new Date(Date.now() + 3_600_000).toISOString(), created_at: new Date().toISOString(), ...values })
      .execute();
    return `/api/notifications/actions/${encodeURIComponent(sign(id))}`;
  };
  const restartPath = await button(randomBytes(12).toString("base64url"), {});
  res = await owner.call(restartPath, json("POST", {}));
  r.check("«Riavvia» answers at once that it is under way", res.status === 202 && res.body?.status === "started" && res.body?.message === "Riavvio di Shop in corso…", show(res));
  let state = null;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    state = (await owner.call(restartPath)).body;
    if (state?.state === "done" || state?.state === "failed") break;
    await sleep(300);
  }
  r.check(
    "and when asked again, how it went: nothing to restart from here",
    state?.state === "failed" && state?.message === "Riavvio non riuscito: apri il pannello",
    JSON.stringify(state)
  );
  const expiredPath = await button(randomBytes(12).toString("base64url"), { expires_at: new Date(Date.now() - 1000).toISOString() });
  res = await owner.call(expiredPath, json("POST", {}));
  r.check("an expired button does nothing, and says so", res.status === 410 && /scaduto/.test(res.body?.error ?? ""), show(res));
}
