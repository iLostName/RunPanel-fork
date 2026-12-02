import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { createDecipheriv, hkdfSync } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The history of the variables over HTTP (lib/env-history.ts,
 * services/env-writes.ts): a save that changes something leaves a version,
 * one that changes nothing does not; the first change of a list that had
 * variables records them first; whoever reads the project sees names and
 * never values; a restore is a new version, brings the values back, and goes
 * through the checks of a save — a reference its restorer could not type is
 * refused; "Svuota la cronologia" empties it and says so in the log; a save
 * through MCP is a version signed with the token's name; the previews'
 * variables have a history of their own. On SQLite, the store holds no value
 * in clear and a version opens only with the key derived for the history.
 * On Postgres too when configured, where migration 070 also runs a second
 * time over the store the server migrated (on SQLite: `env-history-unit`).
 *
 * A group's history is in `shared-vars`.
 */
export const meta = { name: "env-history", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;

/** A value nobody else writes, to look for in the store. */
const SECRET = "sk_live_cronologia_7f3a9c";

async function invite(owner, base, email, password) {
  const res = await owner.call("/api/users", json("POST", { email, hours: 1 }));
  const id = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const account = client(base);
  await account.call("/api/auth/invite", json("POST", { token, password }));
  await account.call("/api/auth/login", json("POST", { email, password }));
  return { id, account };
}

/** The panel's sealing opened by hand: AES-256-GCM, iv · tag · body, base64. */
function open(keyBytes, encoded) {
  const data = Buffer.from(encoded, "base64");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export async function run({ base, dataDir, repoRoot }) {
  const r = createReporter("env-history");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "env-history-pw-1" }));

  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body?.id;
  r.check("a project to work on", res.status === 201 && typeof projectId === "string", show(res));
  // A plain container: whoever manages it may change its variables without the host permission.
  await owner.call(`/api/projects/${projectId}`, json("PATCH", { runtimeType: "docker" }));
  const env = `/api/projects/${projectId}/env`;
  const history = `${env}/history`;
  const versions = async (account = owner) => (await account.call(history)).body?.versions ?? [];

  // --- saves and versions ---------------------------------------------------------------
  res = await owner.call(history);
  r.check("a new project has no history", res.status === 200 && Array.isArray(res.body?.versions) && res.body.versions.length === 0, show(res));

  res = await owner.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.one" }, { key: "PAYMENTS_KEY", value: SECRET }] }));
  r.check("a save answers as it always did", res.status === 200 && res.body?.success === true && res.body?.count === 2, show(res));
  let list = await versions();
  r.check(
    "the first save of an empty list is its first version, with who and which names",
    list.length === 1 && list[0].seq === 1 && list[0].reason === "edit" && list[0].author === "owner@runpanel.test" && list[0].added.join() === "API_URL,PAYMENTS_KEY",
    JSON.stringify(list)
  );
  r.check("the list holds names, never a value", !JSON.stringify(list).includes(SECRET) && !JSON.stringify(list).includes("api.one"));

  res = await owner.call(env, json("PUT", { vars: [{ key: "PAYMENTS_KEY", value: SECRET }, { key: "API_URL", value: "https://api.one" }] }));
  r.check("a save that changes nothing is accepted", res.status === 200, show(res));
  r.check("and leaves no version", (await versions()).length === 1);

  // Emptied, the history starts again from the list as it is.
  res = await owner.call(history, { method: "DELETE" });
  r.check("the history is emptied", res.status === 200 && res.body?.removed === 1, show(res));
  r.check("and is empty", (await versions()).length === 0);
  res = await owner.call(env);
  r.check("the variables stay as they were", res.body?.length === 2, show(res));

  res = await owner.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.two" }, { key: "PAYMENTS_KEY", value: SECRET }, { key: "BANNER", value: "saldi" }] }));
  res = await owner.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.three" }, { key: "PAYMENTS_KEY", value: SECRET }] }));
  list = await versions();
  r.check(
    "two saves are two versions, after the list as it was before the first",
    list.map((v) => `${v.seq}:${v.reason}`).join() === "3:edit,2:edit,1:initial",
    JSON.stringify(list.map((v) => ({ seq: v.seq, reason: v.reason })))
  );
  const [third, second, initial] = list;
  r.check("the initial state is nobody's change", initial?.author === null && initial.added.length + initial.removed.length + initial.changed.length === 0, JSON.stringify(initial));
  r.check("each says what it changed", second?.added.join() === "BANNER" && second.changed.join() === "API_URL" && third?.changed.join() === "API_URL" && third.removed.join() === "BANNER", JSON.stringify(list));

  // --- one version ------------------------------------------------------------------------
  const raw = await fetch(`${base}${history}/${third.id}?reveal=true`, { headers: { cookie: owner.cookie } });
  r.check("a version with values is never cached", /no-store/.test(raw.headers.get("cache-control") ?? ""), raw.headers.get("cache-control"));
  const opened = await raw.json();
  const change = (detail, key) => detail?.changes?.find((c) => c.key === key);
  r.check(
    "opened, its change from the version before, before and after",
    change(opened, "API_URL")?.before === "https://api.two" && change(opened, "API_URL")?.after === "https://api.three" && change(opened, "BANNER")?.change === "removed" && change(opened, "BANNER")?.before === "saldi",
    JSON.stringify(opened)
  );
  r.check("with the names the list held", opened.keys?.join() === "API_URL,PAYMENTS_KEY" && opened.revealed === true && opened.readable === true, JSON.stringify(opened.keys));
  res = await owner.call(`${history}/${third.id}`);
  r.check("without reveal, masked", change(res.body, "API_URL")?.before === "••••••••" && !JSON.stringify(res.body).includes("api.two"), show(res));
  res = await owner.call(`${history}/${initial.id}?against=current&reveal=true`);
  r.check(
    "against now: what restoring it would change",
    res.body?.against === "current" && change(res.body, "API_URL")?.before === "https://api.three" && change(res.body, "API_URL")?.after === "https://api.one" && res.body.changes.length === 1,
    show(res)
  );
  res = await owner.call(`${history}/nope`);
  r.check("a version that is not there is a 404", res.status === 404, show(res));

  // --- who sees what -------------------------------------------------------------------------
  const dev = await invite(owner, base, "dev@runpanel.test", "dev-password-1");
  const grant = (level, permissions = []) =>
    owner.call(`/api/users/${dev.id}`, json("PATCH", { access: { permissions, grants: [{ scope: "project", scopeId: projectId, level, terminal: false }] } }));
  await grant("read");
  res = await dev.account.call(history);
  r.check("who may read the project reads the history", res.status === 200 && res.body?.versions?.length === 3, show(res));
  res = await dev.account.call(`${history}/${third.id}?reveal=true`);
  r.check("but never a value, whatever it asks", res.status === 200 && res.body?.revealed === false && !JSON.stringify(res.body).includes("api.two") && !JSON.stringify(res.body).includes(SECRET), show(res));
  res = await dev.account.call(`${history}/${initial.id}/restore`, { method: "POST" });
  r.check("nor restores", res.status === 403, show(res));
  res = await dev.account.call(history, { method: "DELETE" });
  r.check("nor empties it", res.status === 403, show(res));

  // --- restoring --------------------------------------------------------------------------
  res = await owner.call(`${history}/${initial.id}/restore`, { method: "POST" });
  r.check("a restore answers with the new version", res.status === 200 && res.body?.version === 4 && res.body?.count === 2 && res.body?.changed === true, show(res));
  res = await owner.call(`${env}?reveal=true`);
  const value = (key) => res.body?.find?.((v) => v.key === key)?.value;
  r.check("and brings the values back", value("API_URL") === "https://api.one" && value("PAYMENTS_KEY") === SECRET && res.body?.length === 2, show(res));
  list = await versions();
  r.check("as a version of its own, saying which", list[0]?.reason === "restore" && list[0]?.restoredFrom === 1 && list[0]?.changed.join() === "API_URL", JSON.stringify(list[0]));
  res = await owner.call(`${history}/${initial.id}/restore`, { method: "POST" });
  r.check("restoring what is already there changes nothing", res.status === 200 && res.body?.version === null && res.body?.changed === false, show(res));
  r.check("and leaves no version", (await versions()).length === 4);

  // A reference its restorer could not type by hand is refused here too.
  res = await owner.call("/api/env-groups", json("POST", { name: "smtp", vars: [{ key: "HOST", value: "mail.example.com" }] }));
  r.check("a group to point at", res.status === 201, show(res));
  res = await owner.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.one" }, { key: "PAYMENTS_KEY", value: SECRET }, { key: "MAIL", value: "${{ shared.smtp.HOST }}" }] }));
  r.check("the owner writes a reference to a group", res.status === 200, show(res));
  const withRef = (await versions())[0];
  res = await owner.call(env, json("PUT", { vars: [{ key: "API_URL", value: "https://api.one" }, { key: "PAYMENTS_KEY", value: SECRET }] }));
  await grant("manage");
  res = await dev.account.call(`${history}/${withRef.id}/restore`, { method: "POST" });
  r.check(
    "a manager without the Variabili condivise permission cannot restore it",
    res.status === 403 && /Variabili condivise/.test(res.body?.details?.[0]?.message ?? res.body?.error ?? ""),
    show(res)
  );
  res = await dev.account.call(`${history}/${third.id}/restore`, { method: "POST" });
  r.check("but restores one without it", res.status === 200 && typeof res.body?.version === "number", show(res));
  res = await dev.account.call(`${history}/${third.id}?reveal=true`);
  r.check("and sees the values, as it sees the variables", res.body?.revealed === true && change(res.body, "API_URL")?.after === "https://api.three", show(res));
  res = await owner.call(`${history}/${withRef.id}/restore`, { method: "POST" });
  r.check("the owner can", res.status === 200 && res.body?.changed === true, show(res));

  // --- in the log ---------------------------------------------------------------------------
  res = await owner.call("/api/audit?limit=100");
  const entries = res.body?.entries ?? [];
  const restoreEntry = entries.find((e) => e.action === "project.env.restore");
  r.check("a restore is in the log, with numbers and names", /^Versione \d+ ripristinata come versione \d+: /.test(restoreEntry?.detail ?? ""), JSON.stringify(restoreEntry));
  r.check("emptying the history is too", entries.some((e) => e.action === "project.env.history.clear" && e.detail === "Cronologia svuotata: 1 versione"), JSON.stringify(entries.map((e) => e.action)));
  r.check("never a value", !JSON.stringify(entries).includes(SECRET) && !JSON.stringify(entries).includes("api.three"));

  // --- through MCP ----------------------------------------------------------------------------
  await owner.call("/api/api-tokens", json("PATCH", { enabled: true }));
  res = await owner.call("/api/api-tokens", json("POST", { name: "Claude Code", access: "full", expiresInDays: 30 }));
  const token = res.body?.token;
  r.check("a token for an assistant", typeof token === "string", show(res));
  const rpc = await fetch(`${base}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_project_env", arguments: { projectId, set: { FROM_MCP: "1" } } } }),
  });
  const answer = await rpc.json().catch(() => ({}));
  r.check("set_project_env saves", (answer.result?.content?.[0]?.text ?? "").startsWith("HTTP 200"), JSON.stringify(answer).slice(0, 300));
  list = await versions();
  r.check(
    "as a version signed with the token's name",
    list[0]?.added.join() === "FROM_MCP" && list[0]?.author === "Claude Code (owner@runpanel.test)",
    JSON.stringify(list[0])
  );

  // --- the previews' variables ------------------------------------------------------------------
  const previews = `/api/projects/${projectId}/previews/env`;
  res = await owner.call(previews, json("PUT", { vars: [{ key: "BANNER", value: "anteprima" }] }));
  r.check("the previews' variables save as before", res.status === 200 && res.body?.count === 1, show(res));
  await owner.call(previews, json("PUT", { vars: [{ key: "BANNER", value: "prova" }, { key: "PAYMENTS_KEY", value: "sk_test" }] }));
  res = await owner.call(`${previews}/history`);
  const previewList = res.body?.versions ?? [];
  r.check("with a history of their own", res.status === 200 && previewList.map((v) => v.seq).join() === "2,1" && previewList[0].changed.join() === "BANNER", show(res));
  r.check("apart from the project's", (await versions()).every((v) => v.id !== previewList[0]?.id));
  res = await owner.call(`${previews}/history/${previewList[1].id}/restore`, { method: "POST" });
  r.check("restored like the project's", res.status === 200 && res.body?.version === 3, show(res));
  res = await owner.call(`${previews}?reveal=true`);
  r.check("back as they were", JSON.stringify(res.body?.vars) === JSON.stringify([{ key: "BANNER", value: "anteprima" }]), show(res));
  res = await owner.call(`${history}/${previewList[0].id}`);
  r.check("a version of the previews is not one of the project's", res.status === 404, show(res));
  res = await owner.call(`${previews}/history`, { method: "DELETE" });
  r.check("and emptied on its own", res.status === 200 && res.body?.removed === 3 && (await versions()).length > 0, show(res));

  // --- a copy starts its own history -----------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/duplicate`, json("POST", { name: "Negozio copia" }));
  const copyId = res.body?.id;
  r.check("the project is duplicated with its variables", res.status === 201 && typeof copyId === "string", show(res));
  res = await owner.call(`/api/projects/${copyId}/env/history`);
  r.check("whose first version says it is a copy", res.body?.versions?.length === 1 && res.body.versions[0].reason === "copy" && res.body.versions[0].added.includes("PAYMENTS_KEY"), show(res));

  // --- a restore from a backup ------------------------------------------------------------------------
  const settle = async (route) => {
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
      const { body } = await owner.call(route);
      if (body?.status && body.status !== "running") return body;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  };
  res = await owner.call("/api/backups/runs", json("POST", { targets: [{ kind: "project", id: projectId, include: ["config"] }] }));
  r.check("a backup of the project's configuration starts", res.status === 202, show(res));
  const runId = res.body?.runId;
  const run = runId ? await settle(`/api/backups/runs/${runId}`) : null;
  const configArtifact = run?.artifacts?.find((a) => a.kind === "project-config");
  r.check("and holds it", run?.status === "success" && Boolean(configArtifact), JSON.stringify(run?.errorMessage ?? run?.status));
  if (configArtifact) {
    await owner.call(env, json("PUT", { vars: [{ key: "AFTER_BACKUP", value: "1" }] }));
    res = await owner.call(
      "/api/backups/restore",
      json("POST", { runId, confirm: configArtifact.refName, skipSafetyBackup: true, targets: [{ artifactId: configArtifact.id, action: "restore", targetId: projectId }] })
    );
    r.check("the configuration is restored", res.status === 202, show(res));
    const restored = res.body?.restoreId ? await settle(`/api/backups/restore/${res.body.restoreId}`) : null;
    r.check("to the end", restored?.status === "success", JSON.stringify(restored?.errorMessage ?? restored?.status));
    list = await versions();
    r.check(
      "as a version that says it came from a backup, by who restored it",
      list[0]?.reason === "backup" && list[0]?.author === "owner@runpanel.test" && list[0]?.added.includes("PAYMENTS_KEY") && list[0]?.removed.join() === "AFTER_BACKUP",
      JSON.stringify(list[0])
    );
  }

  // --- in the store ---------------------------------------------------------------------------------
  const dbFile = join(dataDir, "runpanel.db");
  if (existsSync(dbFile)) {
    const files = [dbFile, `${dbFile}-wal`].filter(existsSync);
    r.check("no value is in clear in the store", files.every((file) => !readFileSync(file).includes(Buffer.from(SECRET))), files.join());
    const sqlite = new (createRequire(import.meta.url)("better-sqlite3"))(dbFile);
    try {
      const secret = readFileSync(join(dataDir, ".secret"), "utf8").trim();
      const baseKey = Buffer.from(secret, "hex").subarray(0, 32);
      const historyKey = Buffer.from(hkdfSync("sha256", baseKey, Buffer.alloc(0), "runpanel:env-history", 32));
      const row = sqlite.prepare("SELECT snapshot FROM env_versions WHERE project_id = ? AND scope = 'project' ORDER BY seq DESC LIMIT 1").get(projectId);
      let plain = null;
      try {
        plain = open(historyKey, row.snapshot);
      } catch {
        plain = null;
      }
      r.check("a version opens with the key derived for the history", typeof plain === "string" && plain.includes(SECRET), String(plain).slice(0, 80));
      let asVariable = true;
      try {
        open(baseKey, row.snapshot);
      } catch {
        asVariable = false;
      }
      r.check("and not as a variable", !asVariable);
      const variable = sqlite.prepare("SELECT value FROM env_vars WHERE project_id = ? AND key = 'PAYMENTS_KEY'").get(projectId);
      let asVersion = true;
      try {
        open(historyKey, variable.value);
      } catch {
        asVersion = false;
      }
      r.check("nor a variable as a version", open(baseKey, variable.value) === SECRET && !asVersion);
    } finally {
      sqlite.close();
    }
  }

  // --- migration 070 again, on Postgres --------------------------------------------------------------
  // The server ran it at boot; run once more over the same store, with rows in it.
  const pgUrl = process.env.RUNPANEL_TEST_PG_URL;
  if (!existsSync(dbFile) && pgUrl) {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, PostgresDialect } = require("kysely");
    const { Pool } = require("pg");
    const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: pgUrl, max: 1 }) }) });
    try {
      const m070 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "070-env-history.ts")).href);
      let again = true;
      try {
        await m070.up(db);
      } catch (err) {
        again = String(err);
      }
      r.check("migration 070 runs again over a Postgres store that has it", again === true, String(again));
      const kept = await db.selectFrom("env_versions").select(db.fn.countAll().as("n")).executeTakeFirst();
      r.check("and keeps the versions it holds", Number(kept?.n) > 0, JSON.stringify(kept));
    } finally {
      await db.destroy();
    }
  }

  return r.result();
}
