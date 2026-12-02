import { client, createReporter, SETUP_TOKEN, deleteProjectForGood } from "../harness.mjs";

/**
 * The maintenance page through the API, on a real server.
 *
 * The test instance runs with the timers off and never touches an nginx, so
 * what is checked is the store's contract: the defaults a project starts
 * with, what a design may hold, that the page's design and a planned
 * maintenance never write over each other, who may change which, the secret
 * links, and what a copy of the project takes. What nginx is given is
 * `maintenance-unit`'s business. On Postgres too when configured.
 */
export const meta = { name: "maintenance", needsDocker: false, drivers: ["sqlite", "postgres"] };

export async function run({ base }) {
  const r = createReporter("maintenance");
  const owner = client(base);
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`;

  await owner.call(
    "/api/auth/login",
    json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "maintenance-pw-1" })
  );
  let res = await owner.call("/api/projects", json("POST", { name: "Negozio" }));
  const projectId = res.body.id;
  r.check("a project to work on", res.status === 201 && typeof projectId === "string", show(res));
  const page = `/api/projects/${projectId}/maintenance`;

  // --- defaults ---------------------------------------------------------------------
  res = await owner.call(page);
  r.check("a project starts with the page on, from the template", res.status === 200 && res.body.design?.enabled === true && res.body.design.mode === "template", show(res));
  r.check("in the visitor's language, checking by itself", res.body.design?.language === "auto" && res.body.design.autoRetry === true);
  r.check("with no planned maintenance", res.body.planned?.on === false && res.body.planned.note === "" && res.body.planned.until === null && res.body.planned.since === null, show(res));
  r.check("a test instance says nginx is not there, and why", res.body.proxy?.ready === false && res.body.proxy.detail.length > 0, show(res));
  r.check("no names yet", Array.isArray(res.body.hosts) && res.body.hosts.length === 0);
  r.check("the owner may change the page and run a maintenance", res.body.canEdit === true && res.body.canOperate === true);
  r.check("never cached", res.headers?.get?.("cache-control") ? res.headers.get("cache-control").includes("no-store") : true);
  const design = res.body.design;

  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project row says there is no maintenance", res.status === 200 && res.body.maintenance === null, show(res));

  // --- saving a design ------------------------------------------------------------------
  const next = {
    ...design,
    preset: "custom",
    palette: { background: "#FFF", text: "#111111", accent: "#c2410c" },
    title: "Torniamo presto",
    message: "Riga uno\n\nRiga due",
    card: true,
    links: [{ label: " Scrivici ", url: "mailto:ciao@esempio.it" }],
  };
  res = await owner.call(page, json("PUT", next));
  r.check("a design is saved", res.status === 200 && res.body.design?.title === "Torniamo presto" && res.body.design.card === true, show(res));
  r.check("colours are stored canonical", res.body.design?.palette.background === "#ffffff");
  r.check("a button's text is trimmed", res.body.design?.links[0]?.label === "Scrivici");
  r.check("without names there is nothing to apply", res.body.applied === null, show(res));
  res = await owner.call(page);
  r.check("and it reads back as saved, line breaks included", res.body.design?.title === "Torniamo presto" && res.body.design.message === "Riga uno\n\nRiga due", show(res));

  for (const [label, patch] of [
    ["a javascript: link", { links: [{ label: "x", url: "javascript:alert(1)" }] }],
    ["a button without its text", { links: [{ label: "  ", url: "https://esempio.it" }] }],
    ["four buttons", { links: Array.from({ length: 4 }, (_, i) => ({ label: `L${i}`, url: "https://esempio.it" })) }],
    ["a colour that is not one", { palette: { background: "red", text: "#000000", accent: "#000000" } }],
    ["a logo that is not an image", { logo: "data:text/html;base64,PHNjcmlwdD4=" }],
    ["an unknown illustration", { icon: "skull" }],
    ["a check every second", { retrySeconds: 1 }],
    ["an empty custom page", { mode: "html", customHtml: "   " }],
    ["a title past its limit", { title: "x".repeat(121) }],
    ["a field the page does not have", { surprise: true }],
  ]) {
    res = await owner.call(page, json("PUT", { ...next, ...patch }));
    r.check(`${label} is refused`, res.status === 400 && typeof res.body.error === "string", show(res));
  }
  res = await owner.call(page, { method: "PUT", body: "{" });
  r.check("a body that is not JSON is a 400", res.status === 400, show(res));
  res = await owner.call(page);
  r.check("a refused design changed nothing", res.body.design?.title === "Torniamo presto" && res.body.design.links.length === 1, show(res));

  const own = "<!doctype html><title>Mia</title><p>Torno subito</p>";
  res = await owner.call(page, json("PUT", { ...next, mode: "html", customHtml: own }));
  r.check("a page of one's own is kept exactly", res.status === 200 && res.body.design?.customHtml === own && res.body.design.mode === "html", show(res));
  res = await owner.call(page, json("PUT", next));

  // --- planned maintenance -----------------------------------------------------------------
  const until = new Date(Date.now() + 3_600_000).toISOString();
  res = await owner.call(`${page}/planned`, json("PUT", { on: true, note: "Aggiorniamo il catalogo", until }));
  r.check(
    "a planned maintenance starts, with its note and end",
    res.status === 200 && res.body.planned?.on === true && res.body.planned.note === "Aggiorniamo il catalogo" && res.body.planned.until === until,
    show(res)
  );
  const since = res.body.planned?.since;
  r.check("it knows when it began", typeof since === "string" && !Number.isNaN(Date.parse(since)));
  r.check("starting it left the design alone", res.body.design?.title === "Torniamo presto");
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the project row says so, for the header", res.body.maintenance?.until === until && res.body.maintenance.since === since, show(res));

  res = await owner.call(page, json("PUT", { ...next, title: "Nuovo titolo" }));
  r.check("saving the design leaves the maintenance on", res.status === 200 && res.body.planned?.on === true && res.body.design.title === "Nuovo titolo", show(res));

  res = await owner.call(`${page}/planned`, json("PUT", { on: true, note: "Quasi fatto", until: null }));
  r.check(
    "changing the note keeps when it began",
    res.status === 200 && res.body.planned?.since === since && res.body.planned.note === "Quasi fatto" && res.body.planned.until === null,
    show(res)
  );
  r.check("and leaves the design alone", res.body.design?.title === "Nuovo titolo");
  for (const [label, body] of [
    ["an end that is not a date", { on: true, until: "domani" }],
    ["a note past its limit", { on: true, note: "x".repeat(601) }],
    ["no on or off", { note: "x" }],
  ]) {
    res = await owner.call(`${page}/planned`, json("PUT", body));
    r.check(`${label} is a 400`, res.status === 400, show(res));
  }

  res = await owner.call(`${page}/planned`, json("PUT", { on: false }));
  r.check(
    "it ends, and its note, end and start go with it",
    res.status === 200 && res.body.planned?.on === false && res.body.planned.note === "" && res.body.planned.until === null && res.body.planned.since === null,
    show(res)
  );
  res = await owner.call(`${page}/planned`, json("PUT", { on: false }));
  r.check("ending one that is not on is a 409", res.status === 409, show(res));
  res = await owner.call(`/api/projects/${projectId}`);
  r.check("the header has nothing to say any more", res.body.maintenance === null, show(res));

  res = await owner.call(`/api/audit?scope=project&scopeId=${projectId}`);
  const logged = JSON.stringify(res.body ?? "");
  r.check(
    "the activity log has the page and both ends of the maintenance",
    ["project.maintenance", "project.maintenance.start", "project.maintenance.end"].every((action) => logged.includes(`"${action}"`)),
    show(res)
  );

  // --- names and their secret links ---------------------------------------------------------------
  res = await owner.call("/api/domains", json("POST", { name: "esempio.it" }));
  const domainId = res.body.id;
  await owner.call(`/api/projects/${projectId}`, json("PATCH", { port: 3456 }));
  res = await owner.call(`/api/projects/${projectId}/hosts`, json("POST", { domainId, subdomain: "negozio" }));
  r.check("the project gets a name", res.status === 201, show(res));
  res = await owner.call(page);
  r.check("the page lists it, with no link while nothing is planned", res.body.hosts?.length === 1 && res.body.hosts[0].hostname === "negozio.esempio.it" && res.body.hosts[0].bypassUrl === null, show(res));

  res = await owner.call(`${page}/planned`, json("PUT", { on: true }));
  const link = res.body.hosts?.[0]?.bypassUrl ?? "";
  r.check(
    "while it is on, each name has its secret link",
    /^http:\/\/negozio\.esempio\.it\/\.well-known\/runpanel-maintenance\/[A-Za-z0-9_-]{32}$/.test(link),
    show(res)
  );
  r.check("nginx is not there, so nothing was applied", res.body.applied === null, show(res));
  res = await owner.call(`${page}/bypass`, { method: "POST" });
  const rotated = res.body.hosts?.[0]?.bypassUrl ?? "";
  r.check("a new link is another link on the same name", res.status === 200 && rotated !== link && rotated.startsWith("http://negozio.esempio.it/.well-known/runpanel-maintenance/"), show(res));
  r.check("making it left the maintenance on", res.body.planned?.on === true);

  // --- who may do what --------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@example.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const token = res.body?.invitePath?.split("/").pop();
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token, password: "dev-password-1" }));
  const grant = (level) =>
    owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: [], grants: [{ scope: "project", scopeId: projectId, level, terminal: false }] } }));

  await grant("read");
  res = await dev.call(page);
  r.check("a reader sees the page and the maintenance", res.status === 200 && res.body.planned?.on === true && res.body.canEdit === false && res.body.canOperate === false, show(res));
  r.check("but never the secret link", res.body.hosts?.every((host) => host.bypassUrl === null), show(res));
  res = await dev.call(page, json("PUT", next));
  r.check("a reader cannot change the page", res.status === 403, show(res));
  res = await dev.call(`${page}/planned`, json("PUT", { on: false }));
  r.check("nor end the maintenance", res.status === 403, show(res));
  res = await dev.call(`${page}/bypass`, { method: "POST" });
  r.check("nor make a new link", res.status === 403, show(res));

  await grant("operate");
  res = await dev.call(page);
  r.check("whoever may start and stop the app sees the link", res.body.canOperate === true && res.body.canEdit === false && res.body.hosts?.[0]?.bypassUrl === rotated, show(res));
  res = await dev.call(page, json("PUT", next));
  r.check("but still cannot change the page", res.status === 403, show(res));
  res = await dev.call(`${page}/bypass`, { method: "POST" });
  r.check("nor make a new link", res.status === 403, show(res));
  res = await dev.call(`${page}/planned`, json("PUT", { on: false }));
  r.check("and may end the maintenance", res.status === 200 && res.body.planned?.on === false, show(res));
  res = await dev.call(`${page}/planned`, json("PUT", { on: true, note: "Di nuovo" }));
  r.check("and start one", res.status === 200 && res.body.planned?.on === true, show(res));

  const stranger = client(base);
  res = await stranger.call(page);
  r.check("without a session there is nothing", res.status === 401 || res.status === 403, show(res));

  // --- a copy ---------------------------------------------------------------------------------
  res = await owner.call(`/api/projects/${projectId}/duplicate`, json("POST", { name: "Negozio copia" }));
  const copyId = res.body?.id;
  r.check("the project is duplicated", res.status === 201 && typeof copyId === "string", show(res));
  res = await owner.call(`/api/projects/${copyId}/maintenance`);
  r.check("the copy takes the page's look and words", res.status === 200 && res.body.design?.title === "Nuovo titolo" && res.body.design.card === true, show(res));
  r.check("never the maintenance in progress", res.body.planned?.on === false && res.body.planned.note === "", show(res));

  // --- deleting --------------------------------------------------------------------------------
  // For good: the cascade of before (in the trash the page waits with the project).
  res = await deleteProjectForGood(owner, copyId);
  r.check("the copy is deleted", res.status === 200 || res.status === 202, show(res));
  res = await owner.call(`/api/projects/${copyId}/maintenance`);
  r.check("and its page with it", res.status === 404, show(res));

  return r.result();
}
