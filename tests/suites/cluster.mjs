import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { client, createReporter, startServer, SETUP_TOKEN } from "../harness.mjs";

/**
 * Two RunPanel installs becoming one cluster.
 *
 * Server A is the suite's own; server B is started here and linked from its
 * first-run page. Then everything the feature promises, end to end: the same
 * account signs in on both, A manages B's projects through the proxy
 * (including the live stream), accounts, the GitHub token and the connected
 * GitHub accounts edited on either side show up on the other — the accounts
 * checked against a GitHub that lives in this file — a diagnosis agrees with
 * itself, a role change
 * takes B's own sign-in away, a secret rotation keeps them talking, and a
 * revocation leaves B on its own.
 *
 * No Docker: nothing is deployed, only created and listed. The schedulers are
 * off in the harness, so each sync is driven with `POST /api/cluster/sync`.
 */
/** A GitHub that knows one token, for a connected account to travel between the servers. */
const GITHUB_TOKEN = `ghp_${"c".repeat(36)}`;
const fakeGithub = { server: null, url: null };

async function startFakeGithub() {
  if (fakeGithub.server) return;
  fakeGithub.server = createServer((req, res) => {
    const known = req.headers.authorization === `Bearer ${GITHUB_TOKEN}`;
    if (req.method === "GET" && req.url === "/user" && known) {
      res.writeHead(200, { "content-type": "application/json", "x-oauth-scopes": "repo" });
      return res.end(JSON.stringify({ id: 4242, login: "cluster-bot", name: null }));
    }
    res.writeHead(known ? 404 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: known ? "Not Found" : "Bad credentials" }));
  });
  await new Promise((resolve) => fakeGithub.server.listen(0, "127.0.0.1", resolve));
  fakeGithub.url = `http://127.0.0.1:${fakeGithub.server.address().port}`;
}

const githubEnv = () => ({ RUNPANEL_TEST_GITHUB_URL: fakeGithub.url, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" });

export const meta = {
  name: "cluster",
  needsDocker: false,
  drivers: ["sqlite"],
  async env() {
    await startFakeGithub();
    return githubEnv();
  },
};

const PASSWORD = "cluster-suite-pw";
const OWNER = "owner@cluster.test";

export async function run({ base, repoRoot }) {
  const r = createReporter("cluster");
  const { signedHeaders, EMPTY_BODY_SHA256 } = await import(pathToFileURL(join(repoRoot, "lib", "cluster-sign.ts")).href);

  const a = client(base);
  let res = await a.call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ setup: true, email: OWNER, setupToken: SETUP_TOKEN, password: PASSWORD }),
  });
  r.check("A is set up", res.status === 200, JSON.stringify(res.body));

  res = await a.call("/api/cluster");
  r.check("before any link, A is solo", res.body.solo === true && res.body.members.length === 0, JSON.stringify(res.body));

  // --- the link token --------------------------------------------------------
  res = await a.call("/api/cluster/link-tokens", { method: "POST", body: JSON.stringify({ name: "pannello-a" }) });
  r.check("A hands out a link token", res.status === 200 && typeof res.body.token === "string" && res.body.panelUrl === base, JSON.stringify(res.body));
  const token = res.body.token;

  res = await a.call("/api/cluster");
  r.check("issuing a token created the cluster with A in it", res.body.solo === false && res.body.members.length === 1 && res.body.members[0].self === true, JSON.stringify(res.body));

  await startFakeGithub();
  const serverB = await startServer({ env: githubEnv() });
  const b = client(serverB.base);
  try {
    res = await b.call("/api/auth/check");
    r.check("B starts on its first run", res.body.firstRun === true, JSON.stringify(res.body));

    // --- joining from the setup page --------------------------------------------
    res = await b.call("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        setup: true,
        setupToken: SETUP_TOKEN,
        link: { panelUrl: base, token: "not-the-token-at-all", name: "nodo-b", url: serverB.base, role: "panel" },
      }),
    });
    r.check("a wrong link token is refused", res.status === 403, `${res.status} ${JSON.stringify(res.body)}`);

    res = await b.call("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        setup: true,
        setupToken: "wrong-setup-token",
        link: { panelUrl: base, token, name: "nodo-b", url: serverB.base, role: "panel" },
      }),
    });
    r.check("the setup token is still required", res.status === 403, `${res.status}`);

    res = await b.call("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        setup: true,
        setupToken: SETUP_TOKEN,
        link: { panelUrl: base, token, name: "nodo-b", url: serverB.base, role: "panel" },
      }),
    });
    r.check("B joins A's cluster", res.status === 200 && res.body.linked === true, `${res.status} ${JSON.stringify(res.body)}`);

    res = await b.call("/api/auth/check");
    r.check("B is no longer on its first run", res.body.firstRun === false && res.body.role === "panel", JSON.stringify(res.body));

    res = await b.call("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ setup: true, setupToken: SETUP_TOKEN, link: { panelUrl: base, token, name: "x", url: serverB.base, role: "panel" } }),
    });
    r.check("a spent token cannot be used again", res.status === 403 || res.status === 409, `${res.status}`);

    res = await a.call("/api/cluster");
    const memberB = res.body.members.find((m) => m.name === "nodo-b");
    r.check("A lists B as a member", Boolean(memberB) && memberB.role === "panel" && memberB.url === serverB.base, JSON.stringify(res.body));

    // --- one account, two panels -------------------------------------------------
    res = await b.call("/api/auth/login", { method: "POST", body: JSON.stringify({ email: OWNER, password: PASSWORD }) });
    r.check("the owner signs in on B with the same password", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);

    res = await b.call("/api/cluster");
    r.check("B sees both members, itself marked", res.body.members.length === 2 && res.body.members.some((m) => m.self && m.name === "nodo-b"), JSON.stringify(res.body));

    // --- what a stranger gets ------------------------------------------------------
    const bare = await fetch(`${serverB.base}/api/cluster/ping`);
    r.check("an unsigned ping is refused", bare.status === 401, String(bare.status));

    const forged = signedHeaders("f".repeat(64), {
      method: "GET",
      path: "/api/cluster/ping",
      query: "",
      memberId: memberB.id,
      userId: null,
      bodySha256: EMPTY_BODY_SHA256,
    });
    const wrong = await fetch(`${serverB.base}/api/cluster/ping`, { headers: forged });
    r.check("a ping signed with another secret is refused", wrong.status === 401, String(wrong.status));

    const noCookie = await fetch(`${serverB.base}/api/projects`);
    r.check("B still refuses a cookie-less request", noCookie.status === 401, String(noCookie.status));

    // A captured request must not work twice. The suite joins as a third
    // member of its own, with the real secret, so it can sign requests.
    res = await a.call("/api/cluster/link-tokens", { method: "POST", body: JSON.stringify({}) });
    const spyJoin = await fetch(`${base}/api/cluster/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: res.body.token, name: "spia", url: "http://127.0.0.1:9", role: "node" }),
    });
    const spy = await spyJoin.json();
    r.check("a third member joins directly", spyJoin.status === 200 && /^[0-9a-f]{64}$/.test(spy.secret), String(spyJoin.status));

    // That member's address answers nothing: an aggregated list must still come
    // back, with the member reported as unreachable.
    res = await a.call("/api/cluster/projects");
    const spyStatus = res.body.members?.find((m) => m.id === spy.memberId);
    r.check("an unreachable member gives a partial result, not an error", res.status === 200 && spyStatus && spyStatus.ok === false && spyStatus.reachable === false, JSON.stringify(res.body.members));
    r.check("the other servers still answer", res.body.members?.filter((m) => m.id !== spy.memberId).every((m) => m.ok), JSON.stringify(res.body.members));
    const signedPing = signedHeaders(spy.secret, { method: "GET", path: "/api/cluster/ping", query: "", memberId: spy.memberId, userId: null, bodySha256: EMPTY_BODY_SHA256 });
    const first = await fetch(`${base}/api/cluster/ping`, { headers: signedPing });
    const again = await fetch(`${base}/api/cluster/ping`, { headers: signedPing });
    r.check("a signed request is accepted once", first.status === 200, String(first.status));
    r.check("the same request sent again is a replay", again.status === 401, String(again.status));
    const ownerId = (await a.call("/api/auth/me")).body.user.id;
    const repointed = await fetch(`${base}/api/auth/me`, { headers: { ...signedPing, "x-runpanel-user": ownerId } });
    r.check("a signature cannot be re-pointed at another route", repointed.status === 401, String(repointed.status));
    res = await a.call(`/api/cluster/members/${spy.memberId}`, { method: "DELETE" });
    r.check("the third member is revoked again", res.status === 200, String(res.status));

    // --- the proxy -------------------------------------------------------------------
    res = await a.call(`/api/nodes/${memberB.id}/projects`, { method: "POST", body: JSON.stringify({ name: "Demo su B" }) });
    r.check("A creates a project on B through the proxy", res.status === 201 && typeof res.body.id === "string", `${res.status} ${JSON.stringify(res.body)}`);
    const projectId = res.body.id;

    res = await b.call("/api/projects");
    r.check("the project really lives on B", Array.isArray(res.body) && res.body.some((p) => p.id === projectId), JSON.stringify(res.body));
    res = await a.call("/api/projects");
    r.check("and not on A", Array.isArray(res.body) && !res.body.some((p) => p.id === projectId));

    res = await a.call(`/api/nodes/${memberB.id}/projects/${projectId}`);
    r.check("A reads it back through the proxy", res.status === 200 && res.body.name === "Demo su B", `${res.status}`);

    res = await a.call(`/api/nodes/${memberB.id}/projects/${projectId}?x=1`, { method: "PATCH", body: JSON.stringify({ name: "Rinominato" }) });
    r.check("a PATCH with a query string goes through", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);

    res = await a.call(`/api/nodes/${memberB.id}/projects/does-not-exist`);
    r.check("B's 404 comes back as a 404", res.status === 404, `${res.status}`);

    res = await a.call(`/api/nodes/no-such-member/projects`);
    r.check("an unknown member is a 404", res.status === 404, `${res.status}`);

    res = await a.call("/api/cluster");
    const selfA = res.body.members.find((m) => m.self);
    res = await a.call(`/api/nodes/${selfA.id}/projects`);
    r.check("forwarding to oneself is refused", res.status === 400, `${res.status}`);

    // The live stream: the first frame says `ready`, which means the SSE route
    // on B answered and its body is flowing back through A unbuffered.
    const stream = await fetch(`${base}/api/nodes/${memberB.id}/projects/${projectId}/stream`, {
      headers: { cookie: a.cookie, accept: "text/event-stream" },
    });
    let firstFrame = "";
    if (stream.ok && stream.body) {
      const reader = stream.body.getReader();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !firstFrame.includes("\n\n")) {
        const next = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ done: true }), deadline - Date.now()))]);
        if (next.done) break;
        firstFrame += Buffer.from(next.value).toString("utf8");
      }
      await reader.cancel().catch(() => undefined);
    }
    r.check("the SSE stream is relayed", stream.status === 200 && firstFrame.includes('"type":"ready"'), `${stream.status} ${firstFrame.slice(0, 120)}`);

    // --- aggregated views ------------------------------------------------------------
    res = await a.call("/api/cluster/servers");
    const cardB = res.body.servers?.find((s) => s.memberId === memberB.id);
    r.check("the servers overview lists both servers", res.body.servers?.length === 2 && res.body.servers.every((s) => s.reachable), JSON.stringify(res.body).slice(0, 300));
    r.check("each card carries a summary with metrics for the owner", Boolean(cardB?.summary?.metrics) && cardB.summary.projects.total === 1, JSON.stringify(cardB?.summary));

    res = await a.call("/api/server-summary");
    r.check("server-summary answers locally", res.status === 200 && typeof res.body.version === "string", JSON.stringify(res.body).slice(0, 200));

    res = await a.call("/api/cluster/projects");
    const aggregated = res.body.items ?? [];
    r.check("aggregated projects include B's project, tagged with B", aggregated.some((p) => p.id === projectId && p.memberId === memberB.id && p.memberName === "nodo-b"), JSON.stringify(aggregated).slice(0, 300));
    r.check("and report how each server answered", res.body.members?.length === 2 && res.body.members.every((m) => m.ok), JSON.stringify(res.body.members));

    // --- the public status page, with a project of B ----------------------------------
    // A asks B for it, signed and for no user, and puts it under the name it was given.
    res = await a.call("/api/status-page", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, slug: "stato-cluster", projects: [{ server: memberB.id, projectId, name: "Servizio su B" }] }),
    });
    r.check("A's status page takes a project of B", res.status === 200 && res.body.projects?.[0]?.server === memberB.id, `${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    const statusPage = await fetch(`${base}/status/stato-cluster`);
    const statusHtml = await statusPage.text();
    r.check(
      "and shows it with B's answer: a project that is not running does not answer",
      statusPage.status === 200 && statusHtml.includes("Servizio su B") && statusHtml.includes("Non risponde") && !statusHtml.includes("Nessun dato degli ultimi"),
      String(statusPage.status)
    );
    r.check("never under B's own name for it, nor its id", !statusHtml.includes("Rinominato") && !statusHtml.includes(projectId));
    res = await a.call(`/api/nodes/${memberB.id}/cluster/status-page?ids=${projectId}`);
    r.check("B's lookup refuses a request forwarded for a user", res.status >= 400, `${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
    res = await a.call("/api/status-page", { method: "PUT", body: JSON.stringify({ enabled: false, projects: [] }) });
    r.check("and the page is switched off again", res.status === 200 && res.body.enabled === false, String(res.status));

    res = await a.call("/api/cluster/services");
    r.check("aggregated services answer", res.status === 200 && Array.isArray(res.body.items), String(res.status));
    res = await a.call("/api/cluster/folders");
    r.check("aggregated folders answer", res.status === 200 && Array.isArray(res.body.items), String(res.status));

    // --- folders shared by every server ------------------------------------------
    res = await a.call("/api/folders", { method: "POST", body: JSON.stringify({ name: "Di tutti" }) });
    r.check("A creates a folder", res.status === 201, `${res.status} ${JSON.stringify(res.body)}`);
    const sharedFolder = res.body.id;
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await b.call("/api/folders");
    r.check("the folder reaches B with the same id", Array.isArray(res.body) && res.body.some((f) => f.id === sharedFolder), JSON.stringify(res.body));
    res = await a.call(`/api/nodes/${memberB.id}/projects/${projectId}`, { method: "PATCH", body: JSON.stringify({ folderId: sharedFolder }) });
    r.check("a project of B is filed in a folder created on A", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    res = await a.call("/api/cluster/projects");
    r.check("and the filing is what B reports", res.body.items?.some((p) => p.id === projectId && p.folder_id === sharedFolder), JSON.stringify(res.body.items).slice(0, 300));
    res = await a.call(`/api/folders/${sharedFolder}`, { method: "PATCH", body: JSON.stringify({ name: "Rinominata" }) });
    r.check("A renames it", res.status === 200, String(res.status));
    res = await a.call(`/api/folders/${sharedFolder}`, { method: "DELETE" });
    r.check("A deletes it", res.status === 200, String(res.status));
    res = await a.call("/api/cluster/folders");
    r.check("a deleted folder is gone at once, even where B still lists it", !res.body.items?.some((f) => f.id === sharedFolder), JSON.stringify(res.body.items));
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await a.call("/api/cluster/projects");
    r.check("what it held on B goes back to the root", res.body.items?.some((p) => p.id === projectId && p.folder_id === null), JSON.stringify(res.body.items).slice(0, 300));

    res = await a.call("/api/cluster/backups");
    r.check("aggregated backups carry each server's destinations", res.status === 200 && res.body.destinations?.some((d) => d.memberId === memberB.id) && res.body.perServer?.length === 2, JSON.stringify(res.body).slice(0, 300));

    res = await a.call("/api/cluster/monitor");
    const monB = res.body.servers?.find((s) => s.memberId === memberB.id);
    r.check("the monitor has one entry per server", res.body.servers?.length === 2 && monB?.data?.projects?.some((p) => p.id === projectId), JSON.stringify(res.body).slice(0, 300));

    res = await a.call("/api/cluster/diagnostics");
    r.check("diagnostics of every server", res.body.servers?.length === 2 && res.body.servers.every((s) => Array.isArray(s.data?.checks)), JSON.stringify(res.body).slice(0, 200));

    res = await a.call("/api/cluster/updates");
    r.check("updates of every server", res.body.servers?.length === 2 && res.body.servers.every((s) => s.data?.release?.label), JSON.stringify(res.body).slice(0, 200));

    // A node has no panel of its own: its automatic check is scheduled from here.
    res = await a.call(`/api/nodes/${memberB.id}/settings`, { method: "PUT", body: JSON.stringify({ preferences: { panel_update_interval: "3600" } }) });
    r.check("the panel sets a node's update check interval", res.status === 200, JSON.stringify(res.body));
    res = await a.call("/api/cluster/updates");
    const updB = res.body.servers?.find((s) => s.memberId === memberB.id);
    const updA = res.body.servers?.find((s) => s.memberId !== memberB.id);
    r.check("and the node reports it, while the panel keeps its own", updB?.data?.interval === "3600" && updA?.data?.interval !== "3600", JSON.stringify(res.body.servers?.map((s) => s.data?.interval)));
    res = await b.call("/api/updates");
    r.check("the node itself stores it", res.body.interval === "3600", JSON.stringify(res.body.interval));

    res = await a.call(`/api/cluster/locate?kind=project&id=${projectId}`);
    r.check("locate finds the project on B", res.body.memberId === memberB.id, JSON.stringify(res.body));
    res = await a.call("/api/cluster/locate?kind=project&id=nope");
    r.check("locate finds nothing for an unknown id", res.status === 200 && res.body.memberId === null, JSON.stringify(res.body));
    res = await a.call("/api/cluster/locate?kind=folder&id=x");
    r.check("locate refuses an unknown kind", res.status === 400, String(res.status));

    // Two identical aggregated calls at once must not trip the replay guard.
    const [twin1, twin2] = await Promise.all([a.call("/api/cluster/projects"), a.call("/api/cluster/projects")]);
    r.check("parallel aggregated calls both succeed on every server", [twin1, twin2].every((x) => x.body.members?.every((m) => m.ok)), JSON.stringify([twin1.body.members, twin2.body.members]));

    // --- the directory ---------------------------------------------------------------
    res = await a.call("/api/users", { method: "POST", body: JSON.stringify({ email: "dev@cluster.test", hours: 48 }) });
    r.check("A invites a user", res.status === 201 || res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    const devId = res.body.user?.id ?? res.body.id;

    // The invited user, signed in, sees only what their permissions allow on
    // every server: no host metrics without `monitor`, no projects without grants.
    const inviteToken = String(res.body.invitePath ?? "").split("/").pop();
    const dev = client(base);
    res = await dev.call("/api/auth/invite", { method: "POST", body: JSON.stringify({ token: inviteToken, password: "dev-password-123" }) });
    r.check("the invited user sets a password", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await dev.call("/api/cluster/servers");
    const devCard = res.body.servers?.find((s) => s.memberId === memberB.id);
    r.check("without monitor, no metrics from any server", res.status === 200 && res.body.servers.every((s) => s.summary === null || s.summary.metrics === null), JSON.stringify(res.body).slice(0, 300));
    r.check("and no projects counted where they have no grant", devCard?.summary?.projects.total === 0, JSON.stringify(devCard?.summary));
    res = await dev.call("/api/cluster/projects");
    r.check("the aggregated list is empty for them", res.status === 200 && (res.body.items ?? []).length === 0, JSON.stringify(res.body).slice(0, 200));

    res = await a.call("/api/cluster/sync", { method: "POST" });
    r.check("A syncs with B", res.status === 200 && res.body.members.every((m) => m.ok), JSON.stringify(res.body));

    res = await b.call("/api/users");
    const onB = (res.body.users ?? res.body).find?.((u) => u.email === "dev@cluster.test");
    r.check("the invited user appears on B", Boolean(onB), JSON.stringify(res.body).slice(0, 200));

    res = await b.call(`/api/users/${devId}`, {
      method: "PATCH",
      body: JSON.stringify({ access: { permissions: ["monitor"], grants: [{ scope: "project", scopeId: projectId, level: "read", terminal: false }] } }),
    });
    r.check("B edits the user's access", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    res = await b.call("/api/cluster/sync", { method: "POST" });
    res = await a.call(`/api/users/${devId}`);
    r.check("the edit made on B is on A", res.body.access?.permissions?.includes("monitor") && res.body.access?.grants?.some((g) => g.scopeId === projectId), JSON.stringify(res.body.access));

    res = await a.call(`/api/users/${devId}`, { method: "DELETE" });
    r.check("A deletes the user", res.status === 200, `${res.status}`);
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await b.call("/api/users");
    const stillOnB = (res.body.users ?? res.body).find?.((u) => u.email === "dev@cluster.test");
    r.check("the deletion reaches B", !stillOnB, JSON.stringify(stillOnB));

    res = await a.call("/api/settings", { method: "PUT", body: JSON.stringify({ github_token: "ghp_cluster_token" }) });
    r.check("A stores a GitHub token", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await b.call("/api/settings");
    r.check("the GitHub token is present on B", res.body.github_token === "configured", JSON.stringify(res.body.github_token));

    // --- connected GitHub accounts ------------------------------------------------------
    res = await a.call("/api/github/accounts", { method: "POST", body: JSON.stringify({ token: GITHUB_TOKEN }) });
    r.check("A connects a GitHub account", res.status === 201 && res.body.account?.id === "4242", `${res.status} ${JSON.stringify(res.body)}`);
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await b.call("/api/github/accounts");
    r.check(
      "the account reaches B, as the default, with nothing left to adopt",
      res.status === 200 && res.body.accounts?.length === 1 && res.body.accounts[0].id === "4242" && res.body.accounts[0].isDefault === true && res.body.legacy === null,
      `${res.status} ${JSON.stringify(res.body)}`
    );
    res = await b.call("/api/github/accounts/4242", { method: "DELETE" });
    r.check("B disconnects it", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    await b.call("/api/cluster/sync", { method: "POST" });
    res = await a.call("/api/github/accounts");
    r.check("and it is gone from A too", res.body.accounts?.length === 0, JSON.stringify(res.body));

    // --- diagnosis -------------------------------------------------------------------
    res = await a.call(`/api/cluster/members/${memberB.id}/diagnose`, { method: "POST" });
    r.check(
      "the diagnosis is all green",
      res.status === 200 && res.body.reachable && res.body.signatureOk && res.body.sameCluster && res.body.versionMatch && res.body.skewOk && res.body.directoryMatch,
      JSON.stringify(res.body)
    );

    // --- secret rotation --------------------------------------------------------------
    res = await a.call(`/api/cluster/members/${memberB.id}/resend-secret`, { method: "POST" });
    r.check("re-sending the secret with no recent rotation is refused", res.status === 409, `${res.status} ${JSON.stringify(res.body)}`);
    res = await a.call("/api/cluster/members/no-such-member/resend-secret", { method: "POST" });
    r.check("re-sending to an unknown member is a 404", res.status === 404, String(res.status));

    res = await a.call("/api/cluster/rotate-secret", { method: "POST" });
    r.check("the secret rotates on every member", res.status === 200 && res.body.members.every((m) => m.ok), JSON.stringify(res.body));
    res = await a.call(`/api/cluster/members/${memberB.id}/diagnose`, { method: "POST" });
    r.check("they still talk after the rotation", res.body.signatureOk === true && res.body.reachable === true, JSON.stringify(res.body));
    res = await b.call("/api/cluster/sync", { method: "POST" });
    r.check("B can still reach A", res.status === 200 && res.body.members.every((m) => m.ok), JSON.stringify(res.body));
    // Inside the grace period the current secret can be handed out again,
    // signed with the previous one the member still accepts.
    res = await a.call(`/api/cluster/members/${memberB.id}/resend-secret`, { method: "POST" });
    r.check("the secret can be re-sent after a rotation", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    res = await a.call(`/api/cluster/members/${memberB.id}/diagnose`, { method: "POST" });
    r.check("and the two still agree on it", res.body.signatureOk === true && res.body.reachable === true, JSON.stringify(res.body));

    // --- B becomes a managed node -------------------------------------------------------
    res = await a.call(`/api/cluster/members/${memberB.id}`, { method: "PATCH", body: JSON.stringify({ role: "node" }) });
    r.check("A turns B into a node", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    res = await b.call("/api/auth/check");
    r.check("B says it is managed by A", res.body.role === "node" && res.body.managedBy?.some((m) => m.url === base), JSON.stringify(res.body));
    res = await b.call("/api/auth/login", { method: "POST", body: JSON.stringify({ email: OWNER, password: PASSWORD }) });
    r.check("nobody signs in on a node", res.status === 403, `${res.status}`);
    res = await b.call("/api/projects");
    r.check("B's old session is gone", res.status === 401, `${res.status}`);
    res = await a.call(`/api/nodes/${memberB.id}/projects`);
    r.check("A still manages B's projects", res.status === 200 && res.body.some((p) => p.id === projectId), `${res.status}`);

    // An edit made on the node through the proxy must come back on its own:
    // the node pushes, it does not wait for the panel's poll.
    res = await a.call("/api/users", { method: "POST", body: JSON.stringify({ email: "ops@cluster.test", hours: 48 }) });
    const opsId = res.body.user.id;
    await a.call("/api/cluster/sync", { method: "POST" });
    res = await a.call(`/api/nodes/${memberB.id}/users/${opsId}`, {
      method: "PATCH",
      body: JSON.stringify({ access: { permissions: ["storage"], grants: [{ scope: "project", scopeId: projectId, level: "operate", terminal: false }] } }),
    });
    r.check("the grant is written on the node", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    let pushed = false;
    for (let i = 0; i < 20 && !pushed; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      res = await a.call(`/api/users/${opsId}`);
      pushed = Boolean(res.body.access?.permissions?.includes("storage"));
    }
    r.check("the node pushes the edit to the panel by itself", pushed, JSON.stringify(res.body.access));

    // --- API tokens: the token forward ----------------------------------------------------
    // `runpanel --server` reaches another server through /api/cluster/forward,
    // on the panel the token belongs to: inside the proxy, which applies the
    // read-only limit on the method; the paths MCP refuses refused; bodies
    // stopped at 10 MB. /api/nodes stays the browser's and never takes a token.
    await a.call("/api/api-tokens", { method: "PATCH", body: JSON.stringify({ enabled: true }) });
    const mint = async (name, access) =>
      (await a.call("/api/api-tokens", { method: "POST", body: JSON.stringify({ name, access, expiresInDays: 30 }) })).body;
    const fullToken = (await mint("Riga di comando", "full"))?.token;
    const readToken = (await mint("Lettura", "read"))?.token;
    const withToken = (token, path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    const putJson = (vars, headers = {}) => ({ method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ vars }) });
    const forward = `/api/cluster/forward/${memberB.id}`;

    let reply = await withToken(fullToken, `${forward}/projects/${projectId}`);
    r.check("a token reads a project of B through the forward", reply.status === 200 && (await reply.json()).id === projectId, String(reply.status));
    reply = await withToken(fullToken, `/api/nodes/${memberB.id}/projects`);
    r.check("the browser's forward still takes no token", reply.status === 401, String(reply.status));

    const envOnB = `${forward}/projects/${projectId}/env`;
    reply = await withToken(fullToken, envOnB, putJson([{ key: "SU_B", value: "segreto-di-b" }]));
    r.check("a full token writes on B", reply.status === 200, String(reply.status));
    reply = await withToken(readToken, envOnB, putJson([]));
    r.check("a read-only token does not: refused on the method before anything is forwarded", reply.status === 403 && (await reply.json()).error === "Questo token è in sola lettura", String(reply.status));
    reply = await withToken(readToken, `${envOnB}?reveal=true`);
    const etagOnB = reply.headers.get("etag");
    const varsOnB = await reply.json().catch(() => null);
    r.check(
      "it reads, with B's revision and reveal header passed back",
      reply.status === 200 && /^"/.test(etagOnB ?? "") && reply.headers.get("x-runpanel-revealed") === "1" && Array.isArray(varsOnB) && varsOnB.some((v) => v.value === "segreto-di-b"),
      `${reply.status} ${etagOnB}`
    );
    reply = await withToken(fullToken, envOnB, putJson([], { "if-match": '"stale"' }));
    r.check("If-Match reaches B: a stale one is a 412", reply.status === 412, String(reply.status));
    reply = await withToken(fullToken, envOnB, putJson([{ key: "SU_B", value: "segreto-di-b" }, { key: "ALTRA", value: "1" }], { "if-match": etagOnB }));
    r.check("the current one saves", reply.status === 200 && reply.headers.get("etag") !== null, String(reply.status));

    res = await a.call(`/api/nodes/${memberB.id}/audit?action=project.env.reveal`);
    const revealsOnB = res.body?.entries ?? [];
    r.check(
      "B records the values a token read in clear through the forward, naming the token",
      revealsOnB.some((e) => e.scopeId === projectId && /Lettura \(owner@cluster\.test\), da un altro server del cluster/.test(e.detail ?? "")) && !JSON.stringify(revealsOnB).includes("segreto-di-b"),
      JSON.stringify(revealsOnB).slice(0, 300)
    );

    // What only a browser may do stays so on another server: through the
    // forward and through MCP's `server`, never through a token.
    reply = await withToken(fullToken, `${forward}/users/${opsId}/two-factor`, { method: "DELETE" });
    r.check("the forward refuses a token another user's two-step sign-in", reply.status === 403 && (await reply.json()).code === "browser_only", String(reply.status));
    reply = await withToken(fullToken, `${forward}/account/telegram`, { method: "POST" });
    r.check("the link to the Telegram bot", reply.status === 403 && (await reply.json()).code === "browser_only", String(reply.status));
    reply = await withToken(fullToken, `${forward}/projects/${projectId}?permanent=1&confirm=non-il-suo-nome`, { method: "DELETE" });
    r.check("and deleting for good", reply.status === 403 && (await reply.json()).code === "browser_only", String(reply.status));
    res = await a.call(`/api/nodes/${memberB.id}/users/${opsId}/two-factor`, { method: "DELETE" });
    r.check("while a browser still reaches it through /api/nodes", res.status === 409, `${res.status} ${JSON.stringify(res.body)}`);
    res = await a.call(`/api/nodes/${memberB.id}/account/telegram`, { method: "POST" });
    r.check("the Telegram link too (no bot listens on B)", res.status === 409, `${res.status} ${JSON.stringify(res.body)}`);
    const tool = async (name, args) => {
      const answer = await withToken(fullToken, "/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const body = await answer.json().catch(() => ({}));
      return body.result?.content?.[0]?.text ?? JSON.stringify(body);
    };
    let said = await tool("api_request", { method: "DELETE", path: `/api/users/${opsId}/two-factor`, server: memberB.id });
    r.check("MCP's server refuses it the same", said.startsWith("HTTP 403") && said.includes("browser_only"), said.slice(0, 200));
    said = await tool("api_request", { method: "POST", path: "/api/account/telegram", server: memberB.id });
    r.check("and the Telegram link", said.startsWith("HTTP 403") && said.includes("browser_only"), said.slice(0, 200));

    // MCP on B: reading to merge, inside the panel, is no reveal; reading for the assistant is.
    const revealsOnBCount = async () => ((await a.call(`/api/nodes/${memberB.id}/audit?action=project.env.reveal&limit=200`)).body?.entries ?? []).length;
    const beforeMcp = await revealsOnBCount();
    said = await tool("set_project_env", { projectId, set: { DA_MCP: "1" }, server: memberB.id });
    r.check("set_project_env saves on B", said.startsWith("HTTP 200"), said.slice(0, 200));
    r.check("its read to merge is no reveal on B", (await revealsOnBCount()) === beforeMcp);
    said = await tool("get_project_env", { projectId, reveal: true, server: memberB.id });
    r.check("get_project_env with reveal on B is", said.startsWith("HTTP 200") && said.includes("segreto-di-b") && (await revealsOnBCount()) === beforeMcp + 1, said.slice(0, 200));

    for (const [label, path] of [
      ["the token routes", "api-tokens"],
      ["itself", `cluster/forward/${selfA.id}/projects`],
      ["the browser's forward", `nodes/${selfA.id}/projects`],
      ["the calls between servers", "cluster/ping"],
      ["a database's rows", "services/x/browse"],
    ]) {
      reply = await withToken(fullToken, `${forward}/${path}`);
      r.check(`the forward refuses ${label}, as MCP does`, reply.status === 403, String(reply.status));
    }
    reply = await withToken(fullToken, `${forward}/projects%2F..%2Fapi-tokens`);
    r.check("nor behind an encoded slash", reply.status === 400 || reply.status === 403 || reply.status === 404, String(reply.status));
    reply = await withToken(fullToken, `/api/cluster/forward/${selfA.id}/projects`);
    r.check("this server is the local API", reply.status === 400, String(reply.status));
    reply = await withToken(fullToken, "/api/cluster/forward/no-such-member/projects");
    r.check("an unknown server is a 404", reply.status === 404, String(reply.status));
    reply = await withToken(fullToken, `${forward}/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(10 * 1024 * 1024 + 16) });
    r.check("a body over 10 MB is a 413, not half a body", reply.status === 413, String(reply.status));

    // The command line through it, as a CI job runs it.
    const work = mkdtempSync(join(tmpdir(), "runpanel-cluster-cli-"));
    try {
      const cli = (args, env = {}, input = undefined) =>
        spawnSync(process.execPath, [join(repoRoot, "cli", "runpanel.mjs"), ...args], {
          cwd: work,
          env: { ...process.env, RUNPANEL_URL: base, RUNPANEL_TOKEN: fullToken, RUNPANEL_CONFIG: join(work, "config.json"), NO_COLOR: "1", ...env },
          input,
          encoding: "utf8",
          timeout: 60_000,
        });
      const said = (run) => `exit ${run.status}; ${(run.stderr || run.stdout || "").trim().split("\n").slice(-3).join(" | ")}`;
      let run = cli(["projects", "--json"]);
      let listing = null;
      try {
        listing = JSON.parse(run.stdout);
      } catch {
        listing = null;
      }
      r.check("runpanel projects lists every server's", run.status === 0 && listing?.items?.some((p) => p.id === projectId && p.memberId === memberB.id), said(run));
      run = cli(["status", "rinominato", "--server", "nodo-b"]);
      r.check("runpanel --server reaches B", run.status === 0 && /Rinominato · nodo-b/.test(run.stdout), said(run));
      run = cli(["env", "pull", "Rinominato", "b.env"]);
      const pulledOnB = existsSync(join(work, "b.env")) ? readFileSync(join(work, "b.env"), "utf8") : "";
      r.check("runpanel env pull from B", run.status === 0 && /SU_B=segreto-di-b/.test(pulledOnB) && / su nodo-b/.test(pulledOnB), said(run));
      run = cli(["env", "push", "Rinominato", "b.env", "--yes"]);
      r.check("and push back through the forward, with B's revision", run.status === 0 && /Niente da cambiare/.test(run.stderr), said(run));
      run = cli(["deploy", "Rinominato"], { RUNPANEL_TOKEN: readToken });
      r.check("a read-only token cannot deploy through it either", run.status === 1 && /sola lettura/.test(run.stderr), said(run));
      run = cli(["login", serverB.base, "--token-stdin"], { RUNPANEL_URL: "", RUNPANEL_TOKEN: "" }, `${fullToken}\n`);
      r.check("runpanel login on a node says to use the panel that manages it", run.status === 1 && /nodo del cluster/.test(run.stderr) && run.stderr.includes(base), said(run));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }

    // A stream through the forward ends when its token does, as a local one would.
    const leaving = await mint("Da revocare", "full");
    const tokenStream = await withToken(leaving.token, `${forward}/projects/${projectId}/stream`, { headers: { accept: "text/event-stream" } });
    let frames = "";
    let ended = false;
    if (tokenStream.ok && tokenStream.body) {
      const reader = tokenStream.body.getReader();
      const readFor = async (ms) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const next = await Promise.race([reader.read().catch(() => ({ done: true })), new Promise((resolve) => setTimeout(() => resolve(null), deadline - Date.now()))]);
          if (next === null) return false;
          if (next.done) return true;
          frames += Buffer.from(next.value).toString("utf8");
          if (frames.includes('"type":"ready"') && ms === 5000) return false;
        }
        return false;
      };
      await readFor(5000);
      await a.call(`/api/api-tokens?id=${encodeURIComponent(leaving.id)}`, { method: "DELETE" });
      ended = await readFor(8000);
      await reader.cancel().catch(() => undefined);
    }
    r.check("a token's stream through the forward is relayed", tokenStream.status === 200 && frames.includes('"type":"ready"'), `${tokenStream.status} ${frames.slice(0, 120)}`);
    r.check("and closes once the token is revoked", ended);

    // --- what only a panel may call -----------------------------------------------------
    // `/api/nodes` signs whatever path it is given. A forwarded call carries a user,
    // and that is what keeps an account away from the directory of another server.
    for (const [method, path] of [
      ["GET", "cluster/ping"],
      ["POST", "cluster/directory"],
      ["POST", "cluster/folders/sync"],
      ["POST", "cluster/github-accounts/sync"],
      ["POST", "cluster/secret"],
      ["POST", "cluster/leave"],
    ]) {
      res = await a.call(`/api/nodes/${memberB.id}/${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      r.check(`an account cannot reach ${path} of another server`, res.status === 403, `${res.status} ${JSON.stringify(res.body)}`);
    }

    // --- revocation ----------------------------------------------------------------------
    res = await a.call(`/api/cluster/members/${memberB.id}`, { method: "DELETE" });
    r.check("A revokes B", res.status === 200 && res.body.told === true, `${res.status} ${JSON.stringify(res.body)}`);
    res = await a.call("/api/cluster");
    r.check("A no longer lists B", res.body.members.length === 1, JSON.stringify(res.body));
    res = await b.call("/api/auth/check");
    r.check("B is on its own again, still set up", res.body.role === null && res.body.firstRun === false, JSON.stringify(res.body));
    res = await b.call("/api/auth/login", { method: "POST", body: JSON.stringify({ email: OWNER, password: PASSWORD }) });
    r.check("the owner can sign in on the revoked B", res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
    res = await b.call("/api/cluster");
    r.check("B reports solo", res.body.solo === true, JSON.stringify(res.body));
  } finally {
    await serverB.stop();
  }

  return r.result();
}
