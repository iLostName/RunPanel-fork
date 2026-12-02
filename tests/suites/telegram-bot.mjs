import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { client, createReporter, SETUP_TOKEN, sleep } from "../harness.mjs";
import { startTelegram } from "../telegram-fake.mjs";

/**
 * The Telegram bot, end to end, against the stand-in of tests/telegram-fake.mjs.
 *
 * «Comandi e bottoni» on one channel, never two; the bot then listens. A
 * stranger is told once that the bot does not know them, then nothing. An
 * account links itself with the link from its page and /start; a code works
 * once. /stato and /log answer in private only and about what the account
 * sees; a group gets «Scrivimi in privato». /riavvia and /deploy ask first, a
 * «Sì» works once and only for whoever asked, «Annulla» cancels, a forged
 * button does nothing. A failed deploy's alert carries «⏪ Torna a …», which
 * asks whoever pressed and then deploys the commit that worked, in the
 * activity log as theirs, from Telegram. A link does not outlive the sessions
 * and the credentials it came with: a new password, «esci da tutti», two-step
 * sign-in turned on or reset, the account disabled — each takes it away, and
 * the bot then knows that Telegram account no more. A 409 from Telegram is
 * said on the channel. Switched off, nothing stays open with Telegram.
 */
let fake = null;

export const meta = {
  name: "telegram-bot",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  async env() {
    fake = await startTelegram();
    return { RUNPANEL_TELEGRAM_API: fake.url, RUNPANEL_TELEGRAM_POLL: "1", RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const TOKEN = "123456789:AAtest-token-for-the-suite_abcdefghij";
const GOOD = "a".repeat(40);
const GROUP = { id: -1001, type: "supergroup", title: "Ops" };
const MARIO = { id: 1001, username: "mario", first_name: "Mario" };
const DEV = { id: 3003, username: "dev", first_name: "Dev" };
const OPS = { id: 4004, username: "ops", first_name: "Ops" };
const SPARE = { id: 5005, username: "ops_spare", first_name: "Spare" };
const STRANGER = { id: 2002, username: "chi", first_name: "Chi" };
const privateChat = (person) => ({ id: person.id, type: "private", first_name: person.first_name });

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

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("telegram-bot");
  const db = storeHandle(dataDir);
  try {
    if (!db || !fake) {
      r.check("the store and the stand-in are there", false);
      return r.result();
    }
    await suite(r, base, db, fake, repoRoot);
  } finally {
    await fake?.close();
    fake = null;
    await db?.destroy();
  }
  return r.result();
}

async function suite(r, base, db, tg, repoRoot) {
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`;
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "telegram-suite-pw" }));
  const ownerId = (await owner.call("/api/account")).body?.id;

  const shop = (await owner.call("/api/projects", json("POST", { name: "Shop" }))).body?.id;
  const admin = (await owner.call("/api/projects", json("POST", { name: "Shop Admin" }))).body?.id;
  r.check("two projects with a name in common", Boolean(shop && admin));
  await db.updateTable("projects").set({ source_type: "github", source_url: "file:///runpanel-no-such-repo-for-the-suite", source_branch: "main" }).where("id", "=", shop).execute();
  const earlier = new Date(Date.now() - 3_600_000).toISOString();
  await db
    .insertInto("deployments")
    .values({ id: "prev-good", project_id: shop, trigger_type: "manual", commit_sha: GOOD, commit_message: "fix login", status: "superseded", started_at: earlier, finished_at: earlier, error_message: null, start_cmd: null, artifact_dir: null })
    .execute();

  // --- the switch ----------------------------------------------------------------------------------
  let res = await owner.call(
    "/api/notifications/channels",
    json("POST", { kind: "telegram", name: "Ops", events: ["deploy.finished"], filter: "all", config: { chatId: String(GROUP.id), commands: true }, secrets: { botToken: TOKEN } })
  );
  const channel = res.body?.channel;
  r.check("a Telegram channel with «Comandi e bottoni» is created", res.status === 201 && channel?.config?.commands === true, show(res));
  r.check("with the bot's name from Telegram", channel?.config?.botUsername === tg.username, JSON.stringify(channel?.config));
  r.check("and the bot listens", channel?.bot?.listening === true, JSON.stringify(channel?.bot));
  r.check("the token never comes back", !JSON.stringify(res.body).includes(TOKEN));
  res = await owner.call(
    "/api/notifications/channels",
    json("POST", { kind: "telegram", name: "Altro", events: [], config: { chatId: "42", commands: true }, secrets: { botToken: "987654321:AAanother-token-for-the-suite_xyz" } })
  );
  r.check("a second channel with the commands on is refused", res.status === 409 && /ne basta uno/.test(res.body?.error ?? ""), show(res));
  r.check("the bot asks Telegram for updates, and waits", await tg.until(() => tg.openPolls() >= 1, 10_000), String(tg.openPolls()));
  const polls = tg.of("getUpdates");
  r.check(
    "with a long poll, for messages and buttons only",
    polls[0]?.body?.timeout === 50 && JSON.stringify(polls[0]?.body?.allowed_updates) === JSON.stringify(["message", "callback_query"]),
    JSON.stringify(polls[0]?.body)
  );

  const reply = async (chatId, count, timeoutMs = 10_000) => {
    const ok = await tg.until(() => tg.sentTo(chatId).length >= count, timeoutMs);
    return ok ? tg.sentTo(chatId)[count - 1] : null;
  };
  const answers = () => tg.of("answerCallbackQuery").map((call) => call.body);
  const edits = () => tg.of("editMessageText").map((call) => call.body);

  // --- a stranger ----------------------------------------------------------------------------------
  tg.message({ from: STRANGER, chat: privateChat(STRANGER), text: "/stato" });
  let said = await reply(STRANGER.id, 1);
  r.check("a stranger is told the bot does not know them", /Non ti conosco/.test(said?.text ?? "") && /Account › Telegram/.test(said?.text ?? ""), JSON.stringify(said));
  tg.message({ from: STRANGER, chat: privateChat(STRANGER), text: "/stato" });
  await sleep(1500);
  r.check("once an hour: then silence", tg.sentTo(STRANGER.id).length === 1, String(tg.sentTo(STRANGER.id).length));

  // --- linking -------------------------------------------------------------------------------------
  res = await owner.call("/api/account/telegram");
  r.check("the account page knows there is a bot to link", res.body?.available === true && res.body?.botUsername === tg.username && res.body?.link === null, show(res));
  res = await owner.call("/api/account/telegram", { method: "POST" });
  const code = /start=([A-Za-z0-9_-]+)$/.exec(res.body?.url ?? "")?.[1];
  r.check("a link to the bot, valid ten minutes", res.status === 200 && res.body?.url?.startsWith(`https://t.me/${tg.username}?start=`) && Boolean(code), show(res));
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: `/start ${code}` });
  said = await reply(MARIO.id, 1);
  r.check("/start with the code links the account", /Collegato/.test(said?.text ?? "") && /owner@runpanel\.test/.test(said?.text ?? ""), JSON.stringify(said));
  res = await owner.call("/api/account/telegram");
  r.check("and the page says who", res.body?.link?.username === "mario", show(res));
  tg.message({ from: STRANGER, chat: privateChat(STRANGER), text: `/start ${code}` });
  said = await reply(STRANGER.id, 2);
  r.check("the same code a second time links nobody", /non vale più/.test(said?.text ?? ""), JSON.stringify(said));

  // --- /stato, in private and in a group ---------------------------------------------------------
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: "/stato" });
  said = await reply(MARIO.id, 2);
  r.check("/stato counts the projects the account sees", /2 fermi/.test(said?.text ?? "") && said?.parse_mode === "HTML", JSON.stringify(said));
  tg.message({ from: MARIO, chat: GROUP, text: `/stato@${tg.username}` });
  said = await reply(GROUP.id, 1);
  r.check("in a group, «Scrivimi in privato»", /Scrivimi in privato/.test(said?.text ?? ""), JSON.stringify(said));
  tg.message({ from: MARIO, chat: GROUP, text: "/stato@another_bot" });
  await sleep(1200);
  r.check("a command for another bot is not ours", tg.sentTo(GROUP.id).length === 1);

  // --- /log, with a name that matches two projects ----------------------------------------------
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: "/log sho" });
  said = await reply(MARIO.id, 3);
  const choices = said?.reply_markup?.inline_keyboard?.flat() ?? [];
  r.check("a name that matches two projects: a choice, as buttons", /Quale progetto/.test(said?.text ?? "") && choices.length === 2, JSON.stringify(said));
  const pickShop = choices.find((button) => button.text === "Shop");
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: said?.message_id, data: pickShop?.callback_data });
  said = await reply(MARIO.id, 4);
  r.check("picking one runs /log for it", /Shop/.test(said?.text ?? "") && /vuoto|righe/.test(said?.text ?? ""), JSON.stringify(said));

  // --- another account, that reads one project -----------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@runpanel.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: res.body?.invitePath?.split("/").pop(), password: "dev-telegram-pw-1" }));
  await owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: shop, level: "read", terminal: false }] } }));
  res = await dev.call("/api/account/telegram", { method: "POST" });
  const devCode = /start=([A-Za-z0-9_-]+)$/.exec(res.body?.url ?? "")?.[1];
  tg.message({ from: DEV, chat: privateChat(DEV), text: `/start ${devCode}` });
  await reply(DEV.id, 1);
  tg.message({ from: DEV, chat: privateChat(DEV), text: "/stato" });
  said = await reply(DEV.id, 2);
  r.check("/stato says only what that account sees", /1 fermo/.test(said?.text ?? "") && !/2 fermi/.test(said?.text ?? ""), JSON.stringify(said));
  tg.message({ from: DEV, chat: privateChat(DEV), text: "/log Shop Admin" });
  said = await reply(DEV.id, 3);
  r.check("a project it cannot see is «non trovato», as in the panel", /Progetto non trovato/.test(said?.text ?? ""), JSON.stringify(said));
  tg.message({ from: DEV, chat: privateChat(DEV), text: "/deploy shop" });
  said = await reply(DEV.id, 4);
  r.check("reading is not deploying: «Non hai il permesso»", /Non hai il permesso/.test(said?.text ?? ""), JSON.stringify(said));

  // --- /riavvia: asked, then confirmed once ------------------------------------------------------
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: "/riavvia shop" });
  const question = await reply(MARIO.id, 5);
  const [yes, no] = question?.reply_markup?.inline_keyboard?.[0] ?? [];
  r.check("/riavvia asks first, with «Sì» and «Annulla»", /Riavviare Shop\?/.test(question?.text ?? "") && /^a:/.test(yes?.callback_data ?? "") && /^n:/.test(no?.callback_data ?? ""), JSON.stringify(question));
  r.check("each button's data fits Telegram's 64 bytes", Buffer.byteLength(yes?.callback_data ?? "x".repeat(99)) <= 64);
  tg.press({ from: DEV, chat: privateChat(MARIO), messageId: question?.message_id, data: yes?.callback_data });
  r.check("someone else's «Sì» is refused, to them alone", await tg.until(() => answers().some((a) => a.show_alert === true && /non è tuo/.test(a.text ?? ""))), JSON.stringify(answers()));
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: question?.message_id, data: yes?.callback_data });
  r.check(
    "«Sì» says it was asked, by whom",
    await tg.until(() => edits().some((e) => e.message_id === question?.message_id && /⏳ Riavvio di <b>Shop<\/b> chiesto da @mario/.test(e.text))),
    JSON.stringify(edits())
  );
  r.check(
    "then how it went: nothing to restart here",
    await tg.until(() => edits().some((e) => e.message_id === question?.message_id && /❌ Riavvio di <b>Shop<\/b> non riuscito/.test(e.text)), 15_000),
    JSON.stringify(edits().slice(-2))
  );
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: question?.message_id, data: yes?.callback_data });
  r.check(
    "the same «Sì» again does nothing, and says what to write",
    await tg.until(() => answers().some((a) => a.show_alert === true && a.text === "Questo bottone è scaduto: scrivi /riavvia shop.")),
    JSON.stringify(answers().slice(-2))
  );
  const forged = `a:${"A".repeat(16)}.${"B".repeat(22)}`;
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: question?.message_id, data: forged });
  r.check("a forged button does nothing", await tg.until(() => answers().some((a) => a.show_alert === true && /scaduto: scegli la versione/.test(a.text ?? ""))));

  // --- «Annulla» ---------------------------------------------------------------------------------------
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: "/deploy shop-admin" });
  const deployQuestion = await reply(MARIO.id, 6);
  const [deployYes, deployNo] = deployQuestion?.reply_markup?.inline_keyboard?.[0] ?? [];
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: deployQuestion?.message_id, data: deployNo?.callback_data });
  r.check("«Annulla» says so", await tg.until(() => edits().some((e) => e.message_id === deployQuestion?.message_id && e.text === "Annullato.")));
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: deployQuestion?.message_id, data: deployYes?.callback_data });
  r.check(
    "and its «Sì» no longer works",
    await tg.until(() => answers().some((a) => a.text === "Questo bottone è scaduto: scrivi /deploy shop-admin.")),
    JSON.stringify(answers().slice(-2))
  );

  // --- /deploy, followed to its end, and the alert it causes --------------------------------------------
  tg.message({ from: MARIO, chat: privateChat(MARIO), text: "/deploy shop" });
  const deploy = await reply(MARIO.id, 7);
  tg.press({ from: MARIO, chat: privateChat(MARIO), messageId: deploy?.message_id, data: deploy?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data });
  r.check("«Sì» starts the deploy", await tg.until(() => edits().some((e) => e.message_id === deploy?.message_id && /⏳ Deploy di <b>Shop<\/b> chiesto da @mario/.test(e.text))));
  const alert = await reply(GROUP.id, 2, 20_000);
  const alertButtons = alert?.reply_markup?.inline_keyboard?.flat() ?? [];
  r.check("the failure reaches the channel's chat", /Deploy fallito/.test(alert?.text ?? ""), JSON.stringify(alert));
  r.check("with «⏪ Torna a aaaaaaa» under it", alertButtons.length === 1 && alertButtons[0].text === "⏪ Torna a aaaaaaa" && /^a:/.test(alertButtons[0].callback_data ?? ""), JSON.stringify(alertButtons));
  r.check(
    "and the bot follows the deploy to say how it ended",
    await tg.until(() => edits().some((e) => e.message_id === deploy?.message_id && /❌ Deploy di <b>Shop<\/b>: non riuscito/.test(e.text)), 30_000),
    JSON.stringify(edits().slice(-2))
  );
  let audit = (await owner.call(`/api/audit?scope=project&scopeId=${shop}`)).body?.entries ?? [];
  r.check(
    "in the activity log as Mario's, from Telegram",
    audit.some((e) => e.action === "project.deploy" && e.userId === ownerId && e.detail === "Deploy da Telegram (@mario)"),
    JSON.stringify(audit.map((e) => [e.action, e.detail]))
  );

  // --- «⏪ Torna a …» in the group: a question for whoever pressed -----------------------------------
  tg.press({ from: MARIO, chat: GROUP, messageId: alert?.message_id, data: alertButtons[0]?.callback_data, markup: alert?.reply_markup });
  const ask = await reply(GROUP.id, 3);
  const [back] = ask?.reply_markup?.inline_keyboard?.[0] ?? [];
  r.check(
    "the alert's button asks whoever pressed, naming the commit and the pin",
    /@mario, tornare a aaaaaaa \(«fix login»\)\?/.test(ask?.text ?? "") && /resta su quel commit/.test(ask?.text ?? "") && back?.text === "Sì, torna indietro",
    JSON.stringify(ask)
  );
  tg.press({ from: DEV, chat: GROUP, messageId: ask?.message_id, data: back?.callback_data });
  r.check("another person's «Sì» is theirs to refuse", await tg.until(() => answers().filter((a) => /non è tuo/.test(a.text ?? "")).length >= 2));
  tg.press({ from: MARIO, chat: GROUP, messageId: ask?.message_id, data: back?.callback_data });
  r.check(
    "Mario's «Sì» goes back",
    await tg.until(() => edits().some((e) => e.message_id === ask?.message_id && /⏳ Ritorno di <b>Shop<\/b> a <code>aaaaaaa<\/code> chiesto da @mario/.test(e.text))),
    JSON.stringify(edits().slice(-2))
  );
  res = await owner.call(`/api/projects/${shop}`);
  r.check("the project now stays at the commit that worked", res.body?.pinned_sha === GOOD, String(res.body?.pinned_sha));
  tg.press({ from: MARIO, chat: GROUP, messageId: alert?.message_id, data: alertButtons[0]?.callback_data });
  r.check("the alert's button has done its work", await tg.until(() => answers().some((a) => a.text === "Questo bottone è scaduto: scegli la versione dal pannello.")));
  audit = (await owner.call(`/api/audit?scope=project&scopeId=${shop}`)).body?.entries ?? [];
  r.check("in the activity log, with the commit", audit.some((e) => e.action === "project.deploy" && e.detail === "Ritorno a aaaaaaa da Telegram (@mario)"), JSON.stringify(audit.map((e) => e.detail)));
  const leaked = tg.calls.some((call) => call.method !== "getMe" && JSON.stringify(call.body).includes(TOKEN));
  r.check("the token travels only in the address, never in what is sent", !leaked);

  // --- a link goes with the sessions and the credentials -----------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "ops@runpanel.test", hours: 1 }));
  const opsId = res.body?.user?.id;
  const ops = client(base);
  await ops.call("/api/auth/invite", json("POST", { token: res.body?.invitePath?.split("/").pop(), password: "ops-telegram-pw-1" }));
  const linkAs = async (account, person) => {
    const made = await account.call("/api/account/telegram", { method: "POST" });
    const linkCode = /start=([A-Za-z0-9_-]+)$/.exec(made.body?.url ?? "")?.[1];
    const before = tg.sentTo(person.id).length;
    tg.message({ from: person, chat: privateChat(person), text: `/start ${linkCode}` });
    return /Collegato/.test((await reply(person.id, before + 1))?.text ?? "");
  };
  const opsLink = async () => (await ops.call("/api/account/telegram")).body?.link;

  r.check("a third account links itself", await linkAs(ops, OPS));
  res = await ops.call("/api/account/telegram", { method: "POST" });
  const unused = /start=([A-Za-z0-9_-]+)$/.exec(res.body?.url ?? "")?.[1];
  res = await ops.call("/api/account", json("PATCH", { currentPassword: "ops-telegram-pw-1", newPassword: "ops-telegram-pw-2" }));
  r.check("its password changes", res.status === 200 && res.body?.signedOutOtherDevices === true, show(res));
  r.check("and its link to the bot goes with its sessions", (await opsLink()) === null);
  tg.message({ from: OPS, chat: privateChat(OPS), text: "/stato" });
  said = await reply(OPS.id, 2);
  r.check("the bot then answers «Non ti conosco»", /Non ti conosco/.test(said?.text ?? ""), JSON.stringify(said));
  tg.message({ from: SPARE, chat: privateChat(SPARE), text: `/start ${unused}` });
  said = await reply(SPARE.id, 1);
  r.check("a code asked for before the change links nobody", /non vale più/.test(said?.text ?? ""), JSON.stringify(said));

  r.check("linked again", await linkAs(ops, SPARE));
  res = await ops.call("/api/sessions?others=1", { method: "DELETE" });
  r.check("«esci da tutti» closes the other devices", res.status === 200, show(res));
  r.check("and the link to the bot with them", (await opsLink()) === null);
  tg.message({ from: SPARE, chat: privateChat(SPARE), text: "/stato" });
  said = await reply(SPARE.id, 3);
  r.check("which then answers «Non ti conosco» there too", /Non ti conosco/.test(said?.text ?? ""), JSON.stringify(said));

  const totp = await import(pathToFileURL(join(repoRoot, "lib", "totp.ts")).href);
  r.check("linked once more", await linkAs(ops, SPARE));
  res = await ops.call("/api/auth/two-factor", json("POST", { action: "setup", password: "ops-telegram-pw-2" }));
  const seed = typeof res.body?.secret === "string" ? totp.base32Decode(res.body.secret) : null;
  res = await ops.call("/api/auth/two-factor", json("POST", { action: "enable", code: seed ? totp.hotp(seed, totp.totpStep(Date.now())) : "000000" }));
  r.check("two-step sign-in turned on", res.status === 200 && res.body?.recoveryCodes?.length === 10, show(res));
  r.check("takes the link away too", (await opsLink()) === null);
  r.check("linked after it", await linkAs(ops, SPARE));
  res = await owner.call(`/api/users/${opsId}/two-factor`, { method: "DELETE" });
  r.check("whoever manages users turns it off, for a lost phone", res.status === 200, show(res));
  r.check("and the link goes with it", (await opsLink()) === null);
  r.check("linked a last time", await linkAs(ops, SPARE));
  res = await owner.call(`/api/users/${opsId}`, json("PATCH", { disabled: true }));
  r.check("the account disabled", res.status === 200, show(res));
  res = await owner.call(`/api/users/${opsId}/telegram`);
  r.check("is linked no more", res.status === 200 && res.body?.link === null, show(res));
  await owner.call(`/api/users/${opsId}`, json("PATCH", { disabled: false }));
  res = await owner.call(`/api/users/${opsId}/telegram`);
  r.check("and enabled again, it gets no link back", res.status === 200 && res.body?.link === null, show(res));

  // --- who may switch it, and Telegram saying 409 --------------------------------------------------
  res = await dev.call(`/api/notifications/channels/${channel?.id}`, json("PATCH", { config: { commands: false } }));
  r.check("the switch needs the Notifiche permission", res.status === 403, show(res));
  tg.setConflict(true);
  tg.releaseAll();
  let conflict = null;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !conflict; ) {
    const listed = (await owner.call("/api/notifications/channels")).body?.channels?.find((c) => c.id === channel?.id);
    if (/riceve già i comandi altrove/.test(listed?.bot?.error ?? "")) conflict = listed.bot;
    else await sleep(300);
  }
  r.check("a 409 is said on the channel, in words", conflict !== null && conflict.listening === true, JSON.stringify(conflict));
  tg.setConflict(false);

  // --- switched off ----------------------------------------------------------------------------------
  res = await owner.call(`/api/notifications/channels/${channel?.id}`, json("PATCH", { config: { commands: false } }));
  r.check("the commands go off", res.status === 200 && res.body?.channel?.config?.commands === false && res.body?.channel?.bot?.listening === false, show(res));
  const before = tg.of("getUpdates").length;
  await sleep(2500);
  r.check("and nothing stays open with Telegram", tg.openPolls() === 0 && tg.of("getUpdates").length === before, `${tg.openPolls()} open, ${tg.of("getUpdates").length - before} more`);
  res = await owner.call("/api/account/telegram");
  r.check("the account page says the bot does not listen", res.body?.available === false, show(res));
  r.check("but still shows the link, so it can be taken away", res.body?.link?.username === "mario", show(res));
  res = await client(base).call("/api/account/telegram");
  r.check("which nobody else reads", res.status === 401, show(res));
  const settings = (await owner.call("/api/audit?limit=200")).body?.entries ?? [];
  r.check(
    "on, off, links: all in the activity log",
    ["notifications.bot.enable", "notifications.bot.disable", "account.telegram.link"].every((action) => settings.some((e) => e.action === action)),
    JSON.stringify([...new Set(settings.map((e) => e.action))])
  );

  // --- unlinking ---------------------------------------------------------------------------------------
  res = await owner.call(`/api/users/${devId}/telegram`);
  r.check("whoever manages users sees another's link", res.body?.link?.username === "dev", show(res));
  res = await dev.call(`/api/users/${ownerId}/telegram`, { method: "DELETE" });
  r.check("and nobody else may take it away", res.status === 403, show(res));
  res = await owner.call(`/api/users/${devId}/telegram`, { method: "DELETE" });
  r.check("the owner takes it away", res.status === 200, show(res));
  res = await owner.call("/api/account/telegram", { method: "DELETE" });
  r.check("and unlinks itself, with no bot listening any more", res.status === 200 && res.body?.link === null && res.body?.available === false, show(res));
  res = await owner.call("/api/account/telegram", { method: "DELETE" });
  r.check("twice is a 404", res.status === 404, show(res));
}
