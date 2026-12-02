import { createReporter } from "../harness.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The Telegram bot's rules, without Telegram or a server
 * (`lib/telegram-commands.ts`, and the buttons of `lib/notify-actions.ts`):
 * what a message asks, also as `/cmd@bot`; where the bot answers; which
 * project a name means; what its answers say, the logs without the project's
 * values and within Telegram's size; the buttons under an alert and what
 * they send back, always within 64 bytes; and the fence around the suite's
 * stand-in for Telegram.
 */
export const meta = { name: "telegram-bot-unit", needsDocker: false, drivers: [], standalone: true };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function run({ repoRoot }) {
  const r = createReporter("telegram-bot-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const t = await load("lib", "telegram-commands.ts");
  const a = await load("lib", "notify-actions.ts");
  const { redactValues } = await load("lib", "redact.ts");

  // --- commands ----------------------------------------------------------------------------------
  r.check("/stato", same(t.parseCommand("/stato", "runpanel_bot"), { name: "stato", word: "stato", args: "" }));
  r.check("/log with its project", same(t.parseCommand("/log  shop ", "runpanel_bot"), { name: "log", word: "log", args: "shop" }));
  r.check("addressed to this bot, in any case", t.parseCommand("/Riavvia@RunPanel_Bot shop", "runpanel_bot")?.name === "riavvia");
  r.check("addressed to another bot: not ours", t.parseCommand("/stato@other_bot", "runpanel_bot") === null);
  r.check("and not ours when this bot's name is unknown", t.parseCommand("/stato@runpanel_bot", null) === null);
  r.check("the English words someone tries first", ["status", "logs", "restart", "help", "unlink"].every((w) => t.parseCommand(`/${w}`, null)?.name !== null));
  r.check("an unknown command is a command with no name", same(t.parseCommand("/boh", null), { name: null, word: "boh", args: "" }));
  r.check("/start with the link's code", t.parseCommand("/start AbCdEf0123456789_-xyz", "b")?.args === "AbCdEf0123456789_-xyz");
  r.check("plain text is no command", t.parseCommand("ciao", "b") === null && t.parseCommand(" / stato", "b") === null && t.parseCommand(42, "b") === null);
  r.check("a link code: Telegram's characters, 16 to 64", t.LINK_CODE_PATTERN.test("a".repeat(32)) && !t.LINK_CODE_PATTERN.test("short") && !t.LINK_CODE_PATTERN.test(`${"a".repeat(20)}/..`));

  // --- where the bot answers ----------------------------------------------------------------------
  r.check("a private chat is where it answers", t.isPrivateChat({ type: "private" }));
  r.check("a group, a supergroup, a channel are not", ["group", "supergroup", "channel", undefined].every((type) => !t.isPrivateChat({ type })) && !t.isPrivateChat(null));

  // --- which project -----------------------------------------------------------------------------
  const projects = [
    { id: "p1", name: "Shop", slug: "shop" },
    { id: "p2", name: "Shop Admin", slug: "shop-admin" },
    { id: "p3", name: "Blog", slug: "blog" },
  ];
  const found = (query) => {
    const res = t.resolveProject(query, projects);
    return res.kind === "found" ? res.project.id : res.kind === "many" ? res.projects.map((p) => p.id).join(",") : null;
  };
  r.check("the slug, exactly", found("shop") === "p1" && found("SHOP") === "p1");
  r.check("the name, exactly, even quoted", found("Shop Admin") === "p2" && found("«Shop Admin»") === "p2");
  r.check("the id", found("p3") === "p3");
  r.check("the start of one name", found("blo") === "p3");
  r.check("the start of several: a choice", found("sho") === "p1,p2");
  r.check("part of a name", found("admin") === "p2");
  r.check("nothing: «non trovato»", found("api") === null && found("  ") === null);
  const many = t.resolveProject("x", Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, name: `x${i}`, slug: `x${i}` })));
  r.check("never more choices than fit", many.kind === "many" && many.projects.length === t.MAX_CHOICES);

  // --- answers -----------------------------------------------------------------------------------
  const status = t.statusText({ running: 3, stopped: 1, failing: 2, deploying: 0, failingNames: ["api <v2>", "worker"], host: null });
  r.check("/stato: how many, by state", status.includes("3 attivi · 1 fermo · 2 in errore"), status);
  r.check("the ones in error by name, escaped", status.includes("In errore: api &lt;v2&gt;, worker"), status);
  r.check("no server without monitor", !status.includes("Server"));
  const busy = t.statusText({ running: 0, stopped: 0, failing: 12, deploying: 1, failingNames: Array.from({ length: 12 }, (_, i) => `p${i}`), host: { cpu: 41.6, memoryUsed: 2.5 * 1024 ** 3, memoryTotal: 8 * 1024 ** 3, diskFree: 40 * 1024 ** 3, diskTotal: 100 * 1024 ** 3 } });
  r.check("at most ten names, and how many more", busy.includes("p9 e altri 2") && !busy.includes("p10"), busy);
  r.check("the server, for monitor", busy.includes("CPU 42%") && busy.includes("memoria 2,5 GB su 8,0 GB") && busy.includes("disco 40 GB liberi su 100 GB"), busy);
  r.check("a deploy under way is counted", busy.includes("1 in deploy"));
  r.check("nothing to see says so", /nessun progetto/.test(t.statusText({ running: 0, stopped: 0, failing: 0, deploying: 0, failingNames: [] })));

  const SECRET = "sk_live_0123456789abcdef";
  const lines = [`booting with ${SECRET}`, "listening on 3000", "<b>not markup</b> & more"];
  const redacted = redactValues(lines.join("\n"), [SECRET, "short"]).split("\n");
  const log = t.logText("shop", redacted);
  r.check("/log: the project's values out", !log.includes(SECRET) && log.includes("&lt;redatto&gt;"), log);
  r.check("in a block, escaped", log.includes("<pre>") && log.includes("&lt;b&gt;not markup&lt;/b&gt; &amp; more"), log);
  r.check("and says what it could not take out", /quello che l'app stampa in altro modo resta/.test(log));
  const flood = Array.from({ length: 400 }, (_, i) => `riga ${i} ${"x".repeat(40)}`);
  const long = t.logText("shop", flood);
  const block = /<pre>([\s\S]*)<\/pre>/.exec(long)?.[1] ?? "";
  r.check("never more than 3,500 characters of log", block.length <= t.LOG_MAX_CHARS && long.length < 4096, String(block.length));
  r.check("keeping the newest lines", block.endsWith("riga 399 " + "x".repeat(40)) && !block.includes("riga 0 "), block.slice(-60));
  const one = t.logText("shop", ["y".repeat(5000)]);
  r.check("one line longer than all of it: its end", /<pre>…y+<\/pre>/.test(one) && one.length < 4096);
  r.check("an empty log says so", /è vuoto/.test(t.logText("shop", [])));
  r.check("a button that expired says what to write instead", t.expiredButton("restart", "shop") === "Questo bottone è scaduto: scrivi /riavvia shop." && t.expiredButton("deploy", "shop") === "Questo bottone è scaduto: scrivi /deploy shop.");
  r.check("and for a rollback, where to go", /scegli la versione dal pannello/.test(t.expiredButton("rollback", "shop")));
  r.check("every message stays within Telegram's limit", [t.HELP, t.UNKNOWN_PERSON, t.PRIVATE_ONLY, t.BOT_CONFLICT].every((m) => m.length < 4096));

  // --- the buttons under an alert ------------------------------------------------------------------
  const token = a.actionToken("0123456789abcdef", "ABCDEFGHIJKLMNOPQRSTUV");
  r.check("«🔄 Riavvia», «⏪ Torna a abc1234», «🚀 Deploy comunque», «Apri»", [
    a.telegramLabel({ kind: "restart", projectId: "p" }) === "🔄 Riavvia",
    a.telegramLabel({ kind: "rollback", projectId: "p", commitSha: "abc1234def" }) === "⏪ Torna a abc1234",
    a.telegramLabel({ kind: "ci-deploy", projectId: "p" }) === "🚀 Deploy comunque",
    a.telegramLabel({ kind: "open", projectId: "p" }) === "Apri",
  ].every(Boolean));
  for (const verb of ["a", "n"]) {
    const data = a.callbackData(verb, token);
    r.check(`${verb}: within 64 bytes, read back`, a.byteLength(data) <= 64 && a.parseCallbackData(data)?.token === token);
  }
  r.check("a list's pick, for a long id too", a.byteLength(a.pickData("deploy", "x".repeat(40))) <= 64);
  r.check("a tampered signature has the shape and nothing else: the panel checks it", a.parseCallbackData(`a:0123456789abcdef.${"Z".repeat(22)}`)?.id === "0123456789abcdef");
  r.check("the «Sì» says what it does", a.CONFIRM_LABELS.rollback === "Sì, torna indietro" && a.CONFIRM_LABELS.restart === "Sì, riavvia");

  // --- the channel that listens --------------------------------------------------------------------
  const channel = { kind: "telegram", enabled: true, secretsReadable: true, secrets: { botToken: "1:x" }, config: { commands: true } };
  r.check("a Telegram channel, on, with its token and the switch: listens", t.commandsOn(channel));
  r.check("not with the switch off", !t.commandsOn({ ...channel, config: {} }) && !t.commandsOn({ ...channel, config: { commands: "true" } }));
  r.check("not when the channel is off, or its token unreadable", !t.commandsOn({ ...channel, enabled: false }) && !t.commandsOn({ ...channel, secretsReadable: false }));
  r.check("not for another kind", !t.commandsOn({ ...channel, kind: "discord" }));

  // --- the fence around the stand-in -------------------------------------------------------------
  const real = t.TELEGRAM_API;
  r.check("Telegram by default", t.telegramApiBase({}) === real);
  r.check("the stand-in on this machine, outside production", t.telegramApiBase({ RUNPANEL_TELEGRAM_API: "http://127.0.0.1:4555/" }) === "http://127.0.0.1:4555");
  r.check("never elsewhere", ["http://10.0.0.5:4555", "https://api.example.com", "file:///tmp/x", "nonsense"].every((url) => t.telegramApiBase({ RUNPANEL_TELEGRAM_API: url }) === real));
  r.check("in production only with the overrides allowed, exactly 1", t.telegramApiBase({ NODE_ENV: "production", RUNPANEL_TELEGRAM_API: "http://localhost:1" }) === real && t.telegramApiBase({ NODE_ENV: "production", RUNPANEL_TELEGRAM_API: "http://localhost:1", RUNPANEL_ALLOW_TEST_OVERRIDES: "1" }) === "http://localhost:1" && t.telegramApiBase({ NODE_ENV: "production", RUNPANEL_TELEGRAM_API: "http://localhost:1", RUNPANEL_ALLOW_TEST_OVERRIDES: "true" }) === real);
  r.check("the bot listens with the timers off only towards the stand-in", t.telegramPollForced({ RUNPANEL_TELEGRAM_POLL: "1", RUNPANEL_TELEGRAM_API: "http://[::1]:9" }) && !t.telegramPollForced({ RUNPANEL_TELEGRAM_POLL: "1" }) && !t.telegramPollForced({ RUNPANEL_TELEGRAM_API: "http://127.0.0.1:9" }));

  return r.result();
}
