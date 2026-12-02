import { client, createReporter, SETUP_TOKEN, sleep } from "../harness.mjs";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The trash over HTTP (lib/trash.ts, services/trash/): DELETE now puts a
 * project in it — it leaves the lists, answers 410 `in_trash` to whoever can
 * see it and 404 to whoever cannot, frees its addresses, switches off what
 * would start it, and keeps its name and slug taken; «Ripristina» puts it
 * back with its settings and says which address did not come back; deleting
 * for good is a browser's — an API token, MCP's way in, gets 403 — and needs
 * the name; `permanent=1` is the delete as it always was.
 *
 * No Docker: projects that never deployed. What happens to containers,
 * volumes and nginx is `project-delete`'s, with Docker.
 */
export const meta = { name: "trash", needsDocker: false, drivers: ["sqlite", "postgres"] };

const json = (method, body) => ({ method, body: JSON.stringify(body) });
const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;

async function waitFor(api, path, done, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let res = await api.call(path);
  while (!done(res) && Date.now() < deadline) {
    await sleep(250);
    res = await api.call(path);
  }
  return res;
}

export async function run({ base, dataDir }) {
  const r = createReporter("trash");
  const owner = client(base);
  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "trash-owner-pw-1" }));

  // --- a project with something to lose ------------------------------------------------------
  let res = await owner.call("/api/domains", json("POST", { name: "esempio.it" }));
  const domainId = res.body?.domain?.id ?? res.body?.id;
  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body?.id;
  const slug = res.body?.slug;
  r.check("a project to delete", res.status === 201 && typeof projectId === "string", show(res));
  res = await owner.call(`/api/projects/${projectId}`, json("PATCH", { port: 4567, restartCron: "0 4 * * *" }));
  r.check("with a port and a scheduled restart", res.status === 200 && res.body?.restart_cron === "0 4 * * *", show(res));
  res = await owner.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId, subdomain: "shop" }));
  r.check("and a name", res.status === 201 && res.body?.host?.hostname === "shop.esempio.it", show(res));
  res = await owner.call(`/api/projects/${projectId}/tasks`, json("POST", { name: "Notte", command: "true", cron: "0 3 * * *" }));
  const taskId = res.body?.task?.id;
  r.check("and a scheduled task", res.status === 201 && typeof taskId === "string", show(res));
  res = await owner.call("/api/autostart", json("PUT", { entries: [{ kind: "project", id: projectId, autostart: true }] }));
  r.check("that starts at boot", res.status === 200, show(res));

  // --- into the trash ---------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}`, { method: "DELETE" });
  const trashId = res.body?.trashId;
  r.check(
    "DELETE puts it in the trash and says so, with when it goes for good",
    res.status === 200 && res.body?.trashed === true && typeof trashId === "string" && Date.parse(res.body?.purgeAfter) - Date.now() > 6.9 * 86_400_000,
    show(res)
  );
  res = await owner.call("/api/projects");
  r.check("it leaves the list", res.status === 200 && Array.isArray(res.body) && !res.body.some((p) => p.id === projectId), show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check(
    "its page answers 410 in_trash, with the entry to restore",
    res.status === 410 && res.body?.code === "in_trash" && res.body?.trash?.id === trashId && res.body?.trash?.canRestore === true && res.body?.trash?.name === "Negozio",
    show(res)
  );
  for (const [label, path, init] of [
    ["a deploy", `/api/projects/${projectId}/deploy`, json("POST", {})],
    ["a start", `/api/projects/${projectId}/control`, json("POST", { action: "start" })],
    ["a change of settings", `/api/projects/${projectId}`, json("PATCH", { name: "Altro" })],
    ["its variables", `/api/projects/${projectId}/env`, undefined],
    ["a second delete", `/api/projects/${projectId}`, { method: "DELETE" }],
  ]) {
    res = await owner.call(path, init);
    r.check(`${label}: 410`, res.status === 410 && res.body?.code === "in_trash", show(res));
  }
  res = await owner.call("/api/trash");
  const entry = res.body?.items?.find((item) => item.id === trashId);
  r.check(
    "the trash lists it: name, kind, who, until when",
    res.status === 200 && entry?.name === "Negozio" && entry.kind === "project" && entry.trashedBy === "owner@runpanel.test" && entry.state === "trashed",
    show(res)
  );
  r.check("a browser may delete for good from there; the owner may empty it", res.body?.canPurge === true && res.body?.canEmpty === true, show(res));
  res = await owner.call(`/api/projects/${projectId}/hosts`);
  r.check("its name is freed", res.status === 410, show(res));
  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  r.check("its slug stays taken, and the answer says where", res.status === 409 && res.body?.code === "name_in_trash", show(res));

  const dbFile = join(dataDir, "runpanel.db");
  if (existsSync(dbFile)) {
    const sqlite = new (createRequire(import.meta.url)("better-sqlite3"))(dbFile, { readonly: true });
    try {
      const row = sqlite.prepare("SELECT autostart, restart_cron, trashed_at, status FROM projects WHERE id = ?").get(projectId);
      r.check("its autostart and scheduled restart are off while it waits", row?.autostart === 0 && row.restart_cron === "" && typeof row.trashed_at === "string" && row.status === "stopped", JSON.stringify(row));
      const task = sqlite.prepare("SELECT enabled FROM project_tasks WHERE id = ?").get(taskId);
      r.check("its task is off", task?.enabled === 0, JSON.stringify(task));
      const hosts = sqlite.prepare("SELECT count(*) AS n FROM project_hosts WHERE project_id = ?").get(projectId);
      r.check("its addresses are gone from nginx's list", hosts?.n === 0, JSON.stringify(hosts));
      const item = sqlite.prepare("SELECT snapshot FROM trash_items WHERE id = ?").get(trashId);
      r.check("the settings it had are kept sealed, never in clear", typeof item?.snapshot === "string" && !item.snapshot.includes("shop.esempio.it") && !item.snapshot.includes("0 4 * * *"));
    } finally {
      sqlite.close();
    }
  }

  // Someone else takes its name meanwhile.
  res = await owner.call("/api/projects", json("POST", { name: "Shop nuovo" }));
  const otherId = res.body?.id;
  await owner.call(`/api/projects/${otherId}`, json("PATCH", { port: 4568 }));
  res = await owner.call(`/api/projects/${otherId}/hosts`, json("POST", { domainId, subdomain: "shop" }));
  r.check("the freed name can be given to another project", res.status === 201, show(res));

  // --- who sees what ----------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@runpanel.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const inviteToken = res.body?.invitePath?.split("/").pop();
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: inviteToken, password: "trash-dev-pw-1" }));
  await dev.call("/api/auth/login", json("POST", { email: "dev@runpanel.test", password: "trash-dev-pw-1" }));
  res = await dev.call(`/api/projects/${projectId}`);
  r.check("whoever was never given it gets the 404 of one that does not exist", res.status === 404, show(res));
  res = await dev.call("/api/trash");
  r.check("and an empty trash", res.status === 200 && res.body?.items?.length === 0, show(res));
  await owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }));
  res = await dev.call(`/api/projects/${projectId}`);
  r.check("whoever reads it learns it is in the trash, without the right to restore it", res.status === 410 && res.body?.trash?.canRestore === false, show(res));
  res = await dev.call(`/api/trash/${trashId}/restore`, { method: "POST" });
  r.check("and cannot restore it", res.status === 404, show(res));

  // --- out of the trash -------------------------------------------------------------------------
  res = await owner.call(`/api/trash/${trashId}/restore`, { method: "POST" });
  r.check("«Ripristina» answers 202", res.status === 202 && res.body?.state === "restoring", show(res));
  res = await waitFor(owner, `/api/trash/${trashId}`, (got) => got.body?.item?.state !== "restoring");
  r.check("and the entry says restored", res.status === 200 && res.body?.item?.state === "restored", show(res));
  const outcome = res.body?.item?.outcome ?? [];
  r.check(
    "with the name that did not come back, and why",
    outcome.some((line) => line.includes("shop.esempio.it") && line.includes("Shop nuovo")),
    JSON.stringify(outcome)
  );
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("it is back", res.status === 200 && res.body?.name === "Negozio" && res.body?.restart_cron === "0 4 * * *", show(res));
  res = await owner.call("/api/projects");
  r.check("in the list too", Array.isArray(res.body) && res.body.some((p) => p.id === projectId), show(res));
  res = await owner.call(`/api/projects/${projectId}/tasks`);
  r.check("its task is on again", (res.body?.tasks ?? []).some((task) => task.id === taskId && task.enabled === true), show(res));
  res = await owner.call("/api/autostart");
  r.check(
    "and it starts at boot again",
    (res.body?.entries ?? []).some((e) => e.kind === "project" && e.id === projectId && e.autostart === true),
    JSON.stringify((res.body?.entries ?? []).filter((e) => e.kind === "project"))
  );
  res = await owner.call("/api/trash");
  r.check("the trash no longer lists it", !(res.body?.items ?? []).some((item) => item.id === trashId), show(res));
  res = await owner.call("/api/audit?category=delete&limit=50");
  const actions = (res.body?.entries ?? []).map((e) => e.action);
  r.check("the log says it went in and came back", actions.includes("project.trash") && actions.includes("project.restore"), JSON.stringify(actions));

  // --- for good ---------------------------------------------------------------------------------
  await owner.call("/api/api-tokens", json("PATCH", { enabled: true }));
  res = await owner.call("/api/api-tokens", json("POST", { name: "Script", access: "full", expiresInDays: 30 }));
  const token = res.body?.token;
  const viaToken = async (path, init = {}) => {
    const answer = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
    return { status: answer.status, body: await answer.json().catch(() => null) };
  };
  r.check("a token for a script", typeof token === "string", show(res));
  res = await viaToken(`/api/projects/${projectId}?permanent=1&confirm=Negozio`, { method: "DELETE" });
  r.check("permanent=1 with a token: 403 browser_only", res.status === 403 && res.body?.code === "browser_only", show(res));
  res = await viaToken(`/api/projects/${projectId}`, { method: "DELETE" });
  const second = res.body?.trashId;
  r.check("a token may put it in the trash", res.status === 200 && res.body?.trashed === true, show(res));
  res = await viaToken(`/api/trash/${second}?confirm=Negozio`, { method: "DELETE" });
  r.check("but not delete it for good", res.status === 403 && res.body?.code === "browser_only", show(res));
  res = await viaToken(`/api/trash?confirm=svuota`, { method: "DELETE" });
  r.check("nor empty the trash", res.status === 403, show(res));
  res = await viaToken(`/api/trash/${second}`);
  r.check("it reads the entry, and is told it cannot delete it", res.status === 200 && res.body?.canPurge === false, show(res));
  res = await owner.call(`/api/trash/${second}`, { method: "DELETE" });
  r.check("from the browser, the name is asked", res.status === 400 && res.body?.code === "confirm_required", show(res));
  res = await owner.call(`/api/trash/${second}?confirm=Negozio`, { method: "DELETE" });
  r.check("with it, 202", res.status === 202 && res.body?.state === "purging", show(res));
  res = await waitFor(owner, `/api/trash/${second}`, (got) => got.status === 404);
  r.check("and the entry is gone", res.status === 404, show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("with the project", res.status === 404, show(res));
  res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  r.check("whose name is free again", res.status === 201 && res.body?.slug === slug, show(res));
  const againId = res.body?.id;
  res = await owner.call("/api/audit?category=delete&limit=50");
  r.check("the log says it went for good, and who", (res.body?.entries ?? []).some((e) => e.action === "project.purge" && e.userId !== null), JSON.stringify((res.body?.entries ?? []).map((e) => e.action)));

  // --- the delete as it always was ---------------------------------------------------------------
  res = await owner.call(`/api/projects/${againId}?permanent=1`, { method: "DELETE" });
  r.check("permanent=1 asks for the name", res.status === 400 && res.body?.code === "confirm_required", show(res));
  res = await owner.call(`/api/projects/${againId}?permanent=1&confirm=Negozio`, { method: "DELETE" });
  r.check("with it, the delete of before", res.status === 200 && res.body?.success === true && res.body?.trashed === undefined && "environmentsDeleted" in (res.body ?? {}), show(res));
  res = await owner.call(`/api/projects/${againId}`);
  r.check("gone at once, never in the trash", res.status === 404, show(res));
  res = await owner.call("/api/trash");
  r.check("which stays empty", res.status === 200 && res.body?.items?.length === 0, show(res));

  // --- emptying it -------------------------------------------------------------------------------
  for (const name of ["Uno", "Due"]) {
    res = await owner.call("/api/projects", json("POST", { name }));
    await owner.call(`/api/projects/${res.body?.id}`, { method: "DELETE" });
  }
  res = await owner.call("/api/trash");
  r.check("two entries", res.body?.items?.length === 2, show(res));
  res = await dev.call("/api/trash?confirm=svuota", { method: "DELETE" });
  r.check("only the owner empties it", res.status === 403, show(res));
  res = await owner.call("/api/trash", { method: "DELETE" });
  r.check("with «svuota» in confirm", res.status === 400, show(res));
  res = await owner.call("/api/trash?confirm=svuota", { method: "DELETE" });
  r.check("202, two entries", res.status === 202 && res.body?.items === 2, show(res));
  res = await waitFor(owner, "/api/trash", (got) => (got.body?.items ?? []).length === 0);
  r.check("the trash is empty", res.status === 200 && res.body?.items?.length === 0, show(res));

  return r.result();
}
