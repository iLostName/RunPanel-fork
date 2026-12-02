import { audit } from "@/lib/audit";
import { hasPermission } from "@/lib/authz";
import { getDb } from "@/lib/db";
import {
  CONFIRM_ACTION_TTL_MS,
  CONFIRM_LABELS,
  callbackData,
  confirmQuestion,
  parseCallbackData,
  pickData,
  shortSha,
  type PickCommand,
} from "@/lib/notify-actions";
import { panelBaseUrl } from "@/lib/panel-url";
import { isVisible, visibleProjectIds } from "@/lib/principal";
import { redactValues } from "@/lib/redact";
import {
  DISABLED_ACCOUNT,
  HELP,
  LINK_CODE_PATTERN,
  LINK_EXPIRED,
  LOG_LINES,
  NOT_ALLOWED,
  NOT_FOUND,
  PRIVATE_ONLY,
  UNKNOWN_PERSON,
  escapeTelegram,
  expiredButton,
  isPrivateChat,
  logText,
  missingProject,
  parseCommand,
  resolveProject,
  statusText,
  type NamedProject,
} from "@/lib/telegram-commands";
import { readAppLog } from "@/services/app-logs";
import { hostMetrics } from "@/services/host-metrics";
import { attachMessage, claimAction, mintAction, readAction, stateOf } from "@/services/notify/actions";
import type { ChannelRecord } from "@/services/notify/channels";
import { link } from "@/services/notify/messages";
import { runAction } from "@/services/notify/run-action";
import {
  answerCallback,
  editButtons,
  editMessage,
  sendMessage,
  type InlineKeyboard,
  type TelegramResult,
  type TelegramUpdate,
} from "@/services/notify/telegram";
import { knownValues } from "@/services/project-env";
import { actorFor, projectPermission, type Actor } from "@/services/project-actions";
import { linkAccount, linkOf, renameLink, takeLinkCode, touchLink, unlinkUser } from "./links";
import { botState, rememberChat } from "./state";

/**
 * What the bot does with one update: a message, or a pressed button.
 *
 * Everything acts as the person who wrote or pressed, found by their Telegram
 * id among the accounts linked to this channel, with their permissions in the
 * panel as they are now (services/project-actions.ts). Nobody else gets
 * anything but «Non ti conosco», once an hour. Commands answer only in a
 * private chat: the state of projects and the lines of a log are not for a
 * group. A refusal to a pressed button is shown to whoever pressed it alone.
 */

export interface BotContext {
  channel: ChannelRecord;
  token: string;
  botUsername: string | null;
}

/** How long a deploy asked from here is followed, and how often it is looked at. */
const FOLLOW_EVERY_MS = 10_000;
const FOLLOW_FOR_MS = 30 * 60_000;

type Sender = { id: number; is_bot?: boolean; username?: string; first_name?: string };

function say(ctx: BotContext, chatId: string, html: string, extra: { keyboard?: InlineKeyboard | null; replyTo?: number | null } = {}): Promise<TelegramResult> {
  return sendMessage(ctx.token, chatId, html, extra);
}

/** How a person is named in the chat and in the activity log: @username, or their first name. */
function who(from: Sender): string {
  return from.username ? `@${from.username}` : (from.first_name ?? String(from.id));
}

function viaOf(from: Sender): string {
  return `da Telegram (${who(from)})`;
}

export async function handleUpdate(ctx: BotContext, update: TelegramUpdate): Promise<void> {
  if (update.message) await onMessage(ctx, update.message);
  else if (update.callback_query) await onButton(ctx, update.callback_query);
}

// --- Messages ---------------------------------------------------------------------------------

async function onMessage(ctx: BotContext, message: NonNullable<TelegramUpdate["message"]>): Promise<void> {
  const from = message.from;
  if (!from || from.is_bot) return;
  rememberChat(message.chat);
  if (!botState().perPerson.hit(`tg:${from.id}`, Date.now()).allowed) return;

  const chatId = String(message.chat.id);
  const command = parseCommand(message.text, ctx.botUsername);
  if (!isPrivateChat(message.chat)) {
    // Only what was addressed to the bot: a group's chatter is none of its business.
    if (command) await say(ctx, chatId, escapeTelegram(PRIVATE_ONLY), { replyTo: message.message_id });
    return;
  }

  const tgId = String(from.id);
  if (command?.name === "start" && command.args) {
    await linkWithCode(ctx, chatId, from, command.args);
    return;
  }

  const link = await linkOf(ctx.channel.id, tgId);
  if (!link) {
    if (botState().strangers.hit(`tg:${tgId}`, Date.now()).allowed) await say(ctx, chatId, escapeTelegram(UNKNOWN_PERSON));
    return;
  }
  const actor = await actorFor(link.userId, viaOf(from));
  if (!actor) {
    await say(ctx, chatId, escapeTelegram(DISABLED_ACCOUNT));
    return;
  }
  await touchLink(link.id);
  if ((from.username ?? null) !== link.tgUsername) await renameLink(link.id, from.username ?? null);

  switch (command?.name ?? null) {
    case "stato":
      await say(ctx, chatId, await statusOf(actor));
      return;
    case "log":
    case "deploy":
    case "riavvia": {
      const name = command!.name as PickCommand;
      if (!command!.args) {
        await say(ctx, chatId, escapeTelegram(missingProject(name)));
        return;
      }
      await withProject(ctx, chatId, actor, name, command!.args);
      return;
    }
    case "scollega": {
      await unlinkUser(actor.userId);
      await audit({
        userId: actor.userId,
        category: "security",
        action: "account.telegram.unlink",
        scope: "user",
        scopeId: actor.userId,
        detail: `${who(from)}, da Telegram`,
      });
      await say(ctx, chatId, "Scollegato: da qui non posso più fare niente per te. Per ricollegarti, Account › Telegram nel pannello.");
      return;
    }
    default:
      await say(ctx, chatId, HELP);
  }
}

/** `/start <code>`: the link made from the account page. */
async function linkWithCode(ctx: BotContext, chatId: string, from: Sender, code: string): Promise<void> {
  const userId = LINK_CODE_PATTERN.test(code) ? await takeLinkCode(code, ctx.channel.id) : null;
  const actor = userId ? await actorFor(userId, viaOf(from)) : null;
  if (!userId || !actor) {
    await say(ctx, chatId, escapeTelegram(LINK_EXPIRED));
    return;
  }
  await linkAccount(ctx.channel.id, userId, { id: String(from.id), username: from.username ?? null });
  await audit({
    userId,
    category: "security",
    action: "account.telegram.link",
    scope: "user",
    scopeId: userId,
    detail: who(from),
  });
  const db = await getDb();
  const user = await db.selectFrom("users").select("email").where("id", "=", userId).executeTakeFirst();
  await say(
    ctx,
    chatId,
    `Collegato${user?.email ? ` all'account ${escapeTelegram(user.email)}` : ""}. Da qui puoi fare solo quello che puoi fare nel pannello.\n\n${HELP}`
  );
}

/** The projects this person sees, by name: never the trash, which the bot cannot touch. */
async function visibleProjects(actor: Actor): Promise<NamedProject[]> {
  const visible = await visibleProjectIds(actor.principal);
  const db = await getDb();
  const rows = await db.selectFrom("projects").select(["id", "name", "slug"]).where("trashed_at", "is", null).orderBy("name", "asc").execute();
  return rows.filter((row) => isVisible(visible, row.id));
}

async function statusOf(actor: Actor): Promise<string> {
  const visible = await visibleProjectIds(actor.principal);
  const db = await getDb();
  const rows = (
    await db.selectFrom("projects").select(["id", "name", "status"]).where("trashed_at", "is", null).orderBy("name", "asc").execute()
  ).filter((row) => isVisible(visible, row.id));
  const failing = rows.filter((row) => row.status === "error");
  let host = null;
  if (hasPermission(actor.principal, "monitor")) {
    try {
      const metrics = await hostMetrics();
      host = { cpu: metrics.cpu, memoryUsed: metrics.memory.used, memoryTotal: metrics.memory.total, diskFree: metrics.disk.free, diskTotal: metrics.disk.total };
    } catch {
      host = null;
    }
  }
  return statusText({
    running: rows.filter((row) => row.status === "running").length,
    stopped: rows.filter((row) => row.status === "stopped").length,
    failing: failing.length,
    deploying: rows.filter((row) => row.status === "deploying").length,
    failingNames: failing.map((row) => row.name),
    host,
  });
}

/** A command that names a project: the one it means, a choice when it means several, or «non trovato». */
async function withProject(ctx: BotContext, chatId: string, actor: Actor, command: PickCommand, query: string): Promise<void> {
  const found = resolveProject(query, await visibleProjects(actor));
  if (found.kind === "none") {
    await say(ctx, chatId, escapeTelegram(NOT_FOUND));
    return;
  }
  if (found.kind === "many") {
    await say(ctx, chatId, "Quale progetto?", {
      keyboard: { inline_keyboard: found.projects.map((project) => [{ text: project.name, callback_data: pickData(command, project.id) }]) },
    });
    return;
  }
  await runCommand(ctx, chatId, actor, command, found.project);
}

async function runCommand(ctx: BotContext, chatId: string, actor: Actor, command: PickCommand, project: NamedProject): Promise<void> {
  const need = command === "log" ? "logs" : command === "deploy" ? "deploy" : "control";
  const denied = await projectPermission(actor.principal, project.id, need);
  if (denied) {
    // In the trash since it was picked (410): for the bot it is not there.
    await say(ctx, chatId, escapeTelegram(denied.status === 404 || denied.status === 410 ? NOT_FOUND : NOT_ALLOWED));
    return;
  }

  if (command === "log") {
    const db = await getDb();
    const row = await db.selectFrom("projects").select(["id", "slug", "runtime_type", "status"]).where("id", "=", project.id).executeTakeFirst();
    if (!row) {
      await say(ctx, chatId, escapeTelegram(NOT_FOUND));
      return;
    }
    const page = await readAppLog(row, { limit: LOG_LINES });
    // What an app prints can be anything it was handed: its values come out first.
    const text = redactValues(page.entries.map((entry) => entry.text).join("\n"), await knownValues(project.id));
    await say(ctx, chatId, logText(project.name, page.entries.length > 0 ? text.split("\n") : []));
    return;
  }

  const kind = command === "deploy" ? "deploy" : "restart";
  const confirm = await mintAction({ kind, ttlMs: CONFIRM_ACTION_TTL_MS, userId: actor.userId, projectId: project.id, channelId: ctx.channel.id, chatId });
  const sent = await say(ctx, chatId, escapeTelegram(confirmQuestion(kind, { name: project.name })), {
    keyboard: questionKeyboard(kind, confirm.token),
  });
  if (sent.ok && sent.messageId) await attachMessage([confirm.id], String(sent.messageId));
}

function questionKeyboard(kind: keyof typeof CONFIRM_LABELS, token: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        { text: CONFIRM_LABELS[kind], callback_data: callbackData("a", token) },
        { text: "Annulla", callback_data: callbackData("n", token) },
      ],
    ],
  };
}

// --- Buttons ----------------------------------------------------------------------------------

type ButtonQuery = NonNullable<TelegramUpdate["callback_query"]>;

async function onButton(ctx: BotContext, query: ButtonQuery): Promise<void> {
  const answer = (text?: string, alert = false) => answerCallback(ctx.token, query.id, text, alert);
  const from = query.from;
  if (query.message) rememberChat({ ...query.message.chat });
  if (!botState().perPerson.hit(`tg:${from.id}`, Date.now()).allowed) {
    await answer("Troppe richieste: riprova tra un minuto.", true);
    return;
  }

  const data = parseCallbackData(query.data);
  if (!data) {
    await answer(expiredButton("", null), true);
    return;
  }
  const link = await linkOf(ctx.channel.id, String(from.id));
  if (!link) {
    await answer(UNKNOWN_PERSON, true);
    return;
  }
  const actor = await actorFor(link.userId, viaOf(from));
  if (!actor) {
    await answer(DISABLED_ACCOUNT, true);
    return;
  }
  await touchLink(link.id);
  const message = query.message ?? null;
  const chatId = message ? String(message.chat.id) : null;

  // A project picked from a list: the command again, with the right name.
  if (data.verb === "c") {
    if (!message || !chatId || !isPrivateChat(message.chat)) {
      await answer(PRIVATE_ONLY, true);
      return;
    }
    await answer();
    const project = (await visibleProjects(actor)).find((candidate) => candidate.id === data.projectId);
    if (!project) {
      await say(ctx, chatId, escapeTelegram(NOT_FOUND));
      return;
    }
    await editMessage(ctx.token, chatId, message.message_id, `Progetto: <b>${escapeTelegram(project.name)}</b>`);
    await runCommand(ctx, chatId, actor, data.command, project);
    return;
  }

  const record = await readAction(data.token);
  if (!record || record.channel_id !== ctx.channel.id || !record.project_id) {
    await answer(expiredButton("", null), true);
    return;
  }
  const db = await getDb();
  const project = await db.selectFrom("projects").select(["id", "name", "slug"]).where("id", "=", record.project_id).executeTakeFirst();
  const slug = project?.slug ?? null;
  const name = project?.name ?? "il progetto";

  if (data.verb === "n") {
    if (record.user_id !== actor.userId) {
      await answer("Questo bottone non è tuo.", true);
      return;
    }
    if (!(await claimAction(record.id, actor.userId))) {
      await answer(expiredButton(record.kind, slug), true);
      return;
    }
    await answer();
    if (message && chatId) await editMessage(ctx.token, chatId, message.message_id, "Annullato.");
    return;
  }

  // A button under an alert that asks first: a question for whoever pressed, which only they can answer.
  if (record.asks === 1) {
    if (stateOf(record) !== "open") {
      await answer(expiredButton(record.kind, slug), true);
      return;
    }
    const denied = await projectPermission(actor.principal, record.project_id, "deploy");
    if (denied) {
      await answer(denied.status === 404 ? NOT_FOUND : NOT_ALLOWED, true);
      return;
    }
    if (!chatId) {
      await answer(expiredButton(record.kind, slug), true);
      return;
    }
    const kind = record.kind === "ci-deploy" ? "ci-deploy" : "rollback";
    const confirm = await mintAction({
      kind,
      ttlMs: CONFIRM_ACTION_TTL_MS,
      userId: actor.userId,
      projectId: record.project_id,
      deploymentId: record.deployment_id,
      commitSha: record.commit_sha,
      channelId: ctx.channel.id,
      chatId,
      notificationId: record.notification_id,
      parentId: record.id,
    });
    await answer();
    const subject = record.commit_sha ? await commitSubject(record.project_id, record.commit_sha) : null;
    const question = confirmQuestion(kind, { name, sha: record.commit_sha, subject });
    const sent = await say(ctx, chatId, `${escapeTelegram(who(from))}, ${escapeTelegram(question.charAt(0).toLowerCase() + question.slice(1))}`, {
      keyboard: questionKeyboard(kind, confirm.token),
      replyTo: message?.message_id ?? null,
    });
    if (sent.ok && sent.messageId) await attachMessage([confirm.id], String(sent.messageId));
    return;
  }

  const since = new Date().toISOString();
  const result = await runAction(record, actor);
  if (!result.ok) {
    await answer(result.status === 410 ? expiredButton(record.kind, slug) : result.error, true);
    return;
  }
  await answer();

  // Where it is said: the question itself, answered, or a line under the alert.
  const question = Boolean(record.user_id) && message !== null && record.message_id === String(message.message_id);
  const label =
    result.kind === "restart"
      ? `Riavvio di <b>${escapeTelegram(name)}</b>`
      : record.kind === "rollback" && record.commit_sha
        ? `Ritorno di <b>${escapeTelegram(name)}</b> a <code>${shortSha(record.commit_sha)}</code>`
        : `Deploy di <b>${escapeTelegram(name)}</b>`;
  const progress = `⏳ ${label} chiesto da ${escapeTelegram(who(from))}`;
  if (!chatId) return;
  let statusId: number | null = null;
  if (question && message) {
    await editMessage(ctx.token, chatId, message.message_id, progress);
    statusId = message.message_id;
  } else {
    if (message?.reply_markup) await dropButton(ctx, chatId, message.message_id, message.reply_markup, query.data ?? "");
    const sent = await say(ctx, chatId, progress, { replyTo: message?.message_id ?? null });
    statusId = sent.messageId ?? null;
  }

  if (result.kind === "restart") {
    void result.done
      .then(async (outcome) => {
        const text =
          outcome.status < 400
            ? `✅ <b>${escapeTelegram(name)}</b> è di nuovo attivo`
            : `❌ Riavvio di <b>${escapeTelegram(name)}</b> non riuscito: ${escapeTelegram(outcome.status >= 500 ? "apri il pannello per i dettagli." : String(outcome.body.error ?? ""))}`;
        await report(ctx, chatId, statusId, text);
      })
      .catch((err) => console.error("[telegram-bot] Esito del riavvio non inviato:", err instanceof Error ? err.message : err));
    return;
  }
  void followDeploy(ctx, chatId, statusId, { projectId: record.project_id, deploymentId: result.deploymentId, since, label }).catch((err) =>
    console.error("[telegram-bot] Esito del deploy non inviato:", err instanceof Error ? err.message : err)
  );
}

/** The alert keeps its other buttons: the one used would only answer «scaduto» from now on. */
async function dropButton(ctx: BotContext, chatId: string, messageId: number, keyboard: InlineKeyboard, data: string): Promise<void> {
  const rows = keyboard.inline_keyboard
    .map((row) => row.filter((button) => !("callback_data" in button) || button.callback_data !== data))
    .filter((row) => row.length > 0);
  await editButtons(ctx.token, chatId, messageId, { inline_keyboard: rows });
}

async function report(ctx: BotContext, chatId: string, messageId: number | null, html: string): Promise<void> {
  if (messageId) {
    const edited = await editMessage(ctx.token, chatId, messageId, html);
    if (edited.ok) return;
  }
  await say(ctx, chatId, html);
}

async function commitSubject(projectId: string, sha: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("deployments")
    .select("commit_message")
    .where("project_id", "=", projectId)
    .where("commit_sha", "=", sha)
    .where("commit_message", "is not", null)
    .orderBy("started_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.commit_message?.split("\n")[0]?.trim().slice(0, 120) || null;
}

/**
 * A deploy asked from here, followed to its end: every ten seconds, for at
 * most half an hour. A deploy started by hand announces only its failures
 * (`shouldAnnounceDeploy`), and whoever asked from a chat is not watching the
 * panel. One that was queued behind another is found when it starts.
 */
async function followDeploy(
  ctx: BotContext,
  chatId: string,
  messageId: number | null,
  facts: { projectId: string; deploymentId: string | null; since: string; label: string }
): Promise<void> {
  const db = await getDb();
  const deadline = Date.now() + FOLLOW_FOR_MS;
  let id = facts.deploymentId;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FOLLOW_EVERY_MS).unref?.());
    if (!id) {
      const started = await db
        .selectFrom("deployments")
        .select("id")
        .where("project_id", "=", facts.projectId)
        .where("started_at", ">=", facts.since)
        .orderBy("started_at", "asc")
        .limit(1)
        .executeTakeFirst();
      id = started?.id ?? null;
      if (!id) continue;
    }
    const row = await db.selectFrom("deployments").select("status").where("id", "=", id).executeTakeFirst();
    if (!row) return;
    const done = row.status === "running" || row.status === "superseded";
    if (!done && row.status !== "failed" && row.status !== "skipped") continue;
    const base = await panelBaseUrl().catch(() => null);
    // `link` checks the address's shape: it is the operator's setting, quoted into markup.
    const open = base ? `\n${link(`${base.origin}/projects/${encodeURIComponent(facts.projectId)}?tab=deployments`, "Apri il deploy")}` : "";
    await report(
      ctx,
      chatId,
      messageId,
      done ? `✅ ${facts.label}: riuscito.${open}` : `❌ ${facts.label}: non riuscito. Il motivo è nella scheda Deploy.${open}`
    );
    return;
  }
}
