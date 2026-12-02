import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The buttons on notifications, without a server (`lib/notify-actions.ts`):
 * which events get which buttons and when none, the tokens and what Telegram
 * sends back for them, what a push may carry, and the words around them.
 * Then migration 061, twice over one store, and what its keys do.
 */
export const meta = { name: "notify-actions-unit", needsDocker: false, drivers: [], standalone: true };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function run({ repoRoot }) {
  const r = createReporter("notify-actions-unit");
  const a = await import(pathToFileURL(join(repoRoot, "lib", "notify-actions.ts")).href);
  const kinds = (buttons) => buttons.map((button) => button.kind).join(",");

  // --- which buttons ---------------------------------------------------------------------------
  const p = "p1";
  r.check("a crash: «Riavvia» and «Apri»", kinds(a.actionsFor({ key: "project.crashed", slug: "shop", runtime: "pm2", projectId: p })) === "restart,open");
  r.check("a crash from an older caller, without the project: nothing", a.actionsFor({ key: "project.crashed", slug: "shop", runtime: "pm2" }).length === 0);
  r.check("an app that does not answer: «Riavvia» and «Apri»", kinds(a.actionsFor({ key: "uptime.down", up: false, name: "Shop", projectId: p })) === "restart,open");
  r.check("and nothing once it answers again", a.actionsFor({ key: "uptime.down", up: true, name: "Shop", projectId: p }).length === 0);
  r.check("CPU or memory of a project: «Riavvia» and «Apri»", kinds(a.actionsFor({ key: "metrics.high", up: false, scope: "project", name: "Shop", projectId: p })) === "restart,open");
  r.check("of the server: nothing to restart", a.actionsFor({ key: "metrics.high", up: false, scope: "host", name: null }).length === 0);

  const failed = { key: "deploy.finished", slug: "shop", ok: false, trigger: "webhook", projectId: p, deploymentId: "d2", previousGood: { sha: "a".repeat(40), message: "fix login" }, restored: false };
  const rollback = a.actionsFor(failed);
  r.check("a failed deploy: «Rollback» and «Apri»", kinds(rollback) === "rollback,open", JSON.stringify(rollback));
  r.check("back to the last commit that worked", rollback[0].commitSha === "a".repeat(40) && rollback[0].projectId === p && rollback[0].deploymentId === "d2");
  r.check("not when the previous version is back online by itself", kinds(a.actionsFor({ ...failed, restored: true })) === "open");
  r.check("not without a commit that worked before", kinds(a.actionsFor({ ...failed, previousGood: null })) === "open");
  r.check("nothing for a deploy that worked", a.actionsFor({ ...failed, ok: true }).length === 0);
  const skipped = a.actionsFor({ ...failed, ci: { outcome: "failed", failed: ["test"] }, deploymentId: "d3" });
  r.check("a push the CI held back: «Deploy comunque» on its row", kinds(skipped) === "ci-deploy,open" && skipped[0].deploymentId === "d3", JSON.stringify(skipped));
  r.check("a cron gone quiet: only «Apri»", kinds(a.actionsFor({ key: "heartbeat.down", up: false, name: "x", projectId: p })) === "open");
  r.check("an app that did not wake: only «Apri»", kinds(a.actionsFor({ key: "project.wake_failed", up: false, name: "x", projectId: p })) === "open");
  r.check("their all-clear: nothing", a.actionsFor({ key: "heartbeat.down", up: true, name: "x", projectId: p }).length === 0 && a.actionsFor({ key: "project.wake_failed", up: true, name: "x", projectId: p }).length === 0);
  r.check("an app's error, new or back: only «Apri»", kinds(a.actionsFor({ key: "error.new", projectId: p })) === "open" && kinds(a.actionsFor({ key: "error.regressed", projectId: p })) === "open");
  r.check("other events: nothing", ["backup.finished", "disk.low", "panel.update", "task.failed", "docker.down"].every((key) => a.actionsFor({ key, projectId: p, up: false }).length === 0));
  r.check("what each needs: control to restart, deploy to go back", same(a.BUTTON_NEEDS, { restart: "control", rollback: "deploy", "ci-deploy": "deploy", open: "view" }));

  // --- tokens ------------------------------------------------------------------------------------
  const id = "AbCdEfGhIjKlMnOp";
  const mac = "0123456789abcdefABCD_-";
  const token = a.actionToken(id, mac);
  r.check("a token is the id, a dot and the signature", token === `${id}.${mac}` && same(a.parseActionToken(token), { id, mac }));
  for (const [what, raw] of [
    ["too short", `${id.slice(1)}.${mac}`],
    ["a signature too long", `${id}.${mac}x`],
    ["a character outside base64url", `${id}.${mac.slice(1)}+`],
    ["no dot", `${id}${mac}`],
    ["not a string", 42],
  ]) {
    r.check(`a token ${what} is refused`, a.parseActionToken(raw) === null);
  }
  const data = a.callbackData("a", token);
  r.check("the button's data: a:<token>, 41 bytes, under Telegram's 64", data === `a:${token}` && a.byteLength(data) === 41 && a.byteLength(data) <= a.CALLBACK_DATA_MAX_BYTES);
  r.check("read back", same(a.parseCallbackData(data), { verb: "a", token, id }) && a.parseCallbackData(a.callbackData("n", token))?.verb === "n");
  r.check("a forged shape is refused", a.parseCallbackData(`a:${id}.short`) === null && a.parseCallbackData("x:whatever") === null && a.parseCallbackData(`a:${token}${"x".repeat(30)}`) === null);
  const pick = a.pickData("riavvia", "Ab3_x-9KzQ1w");
  r.check("a project picked from a list: c:<command>:<id>, within 64 bytes", pick === "c:r:Ab3_x-9KzQ1w" && same(a.parseCallbackData(pick), { verb: "c", command: "riavvia", projectId: "Ab3_x-9KzQ1w" }));
  r.check("every command letter reads back", ["log", "deploy", "riavvia"].every((c) => a.parseCallbackData(a.pickData(c, "p"))?.command === c));
  r.check("bytes are counted as UTF-8", a.byteLength("è") === 2 && a.byteLength("⏪") === 3 && a.byteLength("🔄") === 4);

  const now = Date.parse("2026-12-02T10:00:00Z");
  r.check("open until it expires", a.actionState({ used_at: null, expires_at: "2026-12-02T10:00:01Z" }, now) === "open");
  r.check("expired at its end", a.actionState({ used_at: null, expires_at: "2026-12-02T10:00:00Z" }, now) === "expired");
  r.check("used is used, whenever", a.actionState({ used_at: "2026-12-02T09:59:00Z", expires_at: "2026-12-02T11:00:00Z" }, now) === "used");
  r.check("an hour for an alert, two minutes for a confirmation, ten for a link", a.ALERT_ACTION_TTL_MS === 3_600_000 && a.CONFIRM_ACTION_TTL_MS === 120_000 && a.LINK_CODE_TTL_MS === 600_000);
  r.check("ten actions in ten minutes per person", a.ACTION_RATE.max === 10 && a.ACTION_RATE.windowMs === 600_000);

  // --- a push ------------------------------------------------------------------------------------
  const crash = a.actionsFor({ key: "project.crashed", slug: "shop", runtime: "pm2", projectId: p });
  r.check("a push sent as it is gets its buttons", kinds(a.pushButtons(crash, { single: true, may: () => true })) === "restart,open");
  r.check("one that joins several gets none", a.pushButtons(crash, { single: false, may: () => true }).length === 0);
  r.check("only those the account may use", kinds(a.pushButtons(crash, { single: true, may: (b) => b.kind === "open" })) === "open");
  const many = [...crash, { kind: "open", projectId: "p2" }, { kind: "open", projectId: "p3" }];
  r.check("two at most: what Chrome shows", a.pushButtons(many, { single: true, may: () => true }).length === a.PUSH_ACTIONS_MAX && a.PUSH_ACTIONS_MAX === 2);
  r.check("«Riavvia» carries its token", same(a.pushAction(crash[0], token), { action: "restart", title: "Riavvia", token }));
  r.check("and is left out without one", a.pushAction(crash[0], null) === null);
  r.check("«Apri» opens the project", same(a.pushAction(crash[1], null), { action: "open", title: "Apri", url: "/projects/p1" }));
  r.check("«Rollback» opens the project with its question", same(a.pushAction(rollback[0], token), { action: "rollback", title: "Rollback", url: `/projects/p1?action=${encodeURIComponent(token)}` }));
  r.check("so does «Deploy comunque»", a.pushAction(skipped[0], token)?.url === `/projects/p1?action=${encodeURIComponent(token)}` && a.pushAction(skipped[0], token)?.title === "Deploy comunque");

  // --- words -------------------------------------------------------------------------------------
  r.check("a restart under way, done, failed", a.restartOutcome("shop", "running") === "Riavvio di shop in corso…" && a.restartOutcome("shop", "done") === "shop riavviato" && a.restartOutcome("shop", "failed") === "Riavvio non riuscito: apri il pannello");
  const question = a.confirmQuestion("rollback", { name: "shop", sha: "abc1234def", subject: "fix login" });
  r.check("the rollback's question names the commit and the pin", question.startsWith("Tornare a abc1234 («fix login»)?") && /resta su quel commit/.test(question) && /dura quanto un deploy/.test(question), question);
  r.check("a deploy over a red CI says so", /anche se la CI non è passata/.test(a.confirmQuestion("ci-deploy", { name: "shop", sha: "abc1234def" })));
  r.check("the commands' questions", a.confirmQuestion("deploy", { name: "shop" }) === "Fare il deploy di shop?" && a.confirmQuestion("restart", { name: "shop" }) === "Riavviare shop?");
  r.check("every kind of row is known", ["restart", "rollback", "deploy", "ci-deploy", "link"].every(a.isActionKind) && !a.isActionKind("delete"));

  await migration(r, repoRoot);
  return r.result();
}

/** Migration 061 twice over one store, and what its keys do. */
async function migration(r, repoRoot) {
  const require = createRequire(join(repoRoot, "package.json"));
  let Kysely, SqliteDialect, SQLite;
  try {
    ({ Kysely, SqliteDialect } = require("kysely"));
    SQLite = require("better-sqlite3");
  } catch (err) {
    r.note(`store checks skipped: ${err.message}`);
    return;
  }
  const sqlite = new SQLite(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
  const dir = join(repoRoot, "lib", "db", "migrations");
  const load = (name) => import(pathToFileURL(join(dir, name)).href);
  try {
    for (const name of ["001-initial.ts", "003-sessions-and-limits.ts", "023-users-and-permissions.ts", "032-notifications.ts"]) {
      await (await load(name)).up(db);
    }
    const m061 = await load("061-notify-actions.ts");
    await m061.up(db);
    let again = true;
    try {
      await m061.up(db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 061 runs twice over the same store", again);

    const now = new Date().toISOString();
    const channel = await db.selectFrom("notification_channels").selectAll().limit(1).executeTakeFirst();
    r.check("a channel's bot starts with nothing", channel === undefined || (channel.bot_offset === null && channel.bot_error === null));
    await db.insertInto("users").values({ id: "u1", email: "a@x.test", password_hash: "x", is_owner: 0, disabled: 0, created_at: now }).execute();
    await db.insertInto("users").values({ id: "u2", email: "b@x.test", password_hash: "x", is_owner: 0, disabled: 0, created_at: now }).execute();
    await db
      .insertInto("notification_channels")
      .values({ id: "c1", name: "Telegram", kind: "telegram", enabled: 1, events: "{}", filter: "all", config: "{}", secrets: null, created_at: now, updated_at: now })
      .execute();
    const fresh = await db.selectFrom("notification_channels").selectAll().where("id", "=", "c1").executeTakeFirst();
    r.check("a channel made after it has the bot's columns, empty", fresh?.bot_offset === null && fresh?.bot_seen_at === null && fresh?.bot_error === null, JSON.stringify(fresh));
    await db.updateTable("notification_channels").set({ bot_offset: 2 ** 33 }).where("id", "=", "c1").execute();
    const big = await db.selectFrom("notification_channels").select("bot_offset").where("id", "=", "c1").executeTakeFirst();
    r.check("an offset past 32 bits fits", Number(big?.bot_offset) === 2 ** 33, String(big?.bot_offset));

    const link = (id, userId, tg) => ({ id, channel_id: "c1", user_id: userId, tg_user_id: tg, tg_username: null, created_at: now });
    await db.insertInto("telegram_links").values(link("l1", "u1", "100")).execute();
    const refused = async (row) => {
      try {
        await db.insertInto("telegram_links").values(row).execute();
        return false;
      } catch {
        return true;
      }
    };
    r.check("one Telegram account is one person on a channel", await refused(link("l2", "u2", "100")));
    r.check("and one person one Telegram account", await refused(link("l3", "u1", "200")));

    await db
      .insertInto("notify_actions")
      .values({ id: "a1", kind: "restart", asks: 0, user_id: "u1", channel_id: "c1", expires_at: now, created_at: now })
      .execute();
    await db.deleteFrom("users").where("id", "=", "u1").execute();
    const gone = await db.selectFrom("telegram_links").selectAll().execute();
    const actions = await db.selectFrom("notify_actions").selectAll().execute();
    r.check("a user's link and buttons go with the user", gone.length === 0 && actions.length === 0, JSON.stringify({ gone, actions }));
    await db.insertInto("telegram_links").values(link("l4", "u2", "300")).execute();
    await db.deleteFrom("notification_channels").where("id", "=", "c1").execute();
    r.check("and every link goes with its channel", (await db.selectFrom("telegram_links").selectAll().execute()).length === 0);
  } catch (err) {
    r.check("the store checks ran", false, err instanceof Error ? err.stack ?? err.message : String(err));
  } finally {
    await db.destroy();
  }
}
