import { client, createReporter, SETUP_TOKEN } from "../harness.mjs";
import { createServer } from "node:http";

/**
 * More than one GitHub account, end to end, against a GitHub that lives in
 * this file.
 *
 * The stand-in answers what the panel asks of a deploy token: whose it is
 * (`GET /user`, with the scopes in `X-OAuth-Scopes` for a classic token and
 * none for a fine-grained one), which repositories it reaches, their branches,
 * their hooks and their files — each only to a token whose user can see the
 * repository, with 404 otherwise, as GitHub does. The server reaches it
 * through `RUNPANEL_TEST_GITHUB_URL`, which a production build honours only
 * with `RUNPANEL_ALLOW_TEST_OVERRIDES=1` beside it.
 *
 * What it proves: an account is connected only once GitHub says whose token
 * it is, and a second token for the same account renews it; the repositories
 * of every account are listed together, each once and under the account that
 * owns it; a branch list and a detection go through the account that can see
 * the repository; a project chooses an account, or none; the default moves;
 * the token saved before accounts existed is adopted, or offered for removal
 * when GitHub refuses it; and none of it is open to an account without the
 * GitHub permission.
 */

const ALICE = { id: 1001, login: "alice", name: "Alice Rossi" };
const ACME = { id: 1002, login: "acme", name: null };
const CAROL = { id: 1003, login: "carol", name: "Carol" };

const T = {
  alice: `ghp_${"a".repeat(36)}`,
  alice2: `ghp_${"b".repeat(36)}`,
  acme: `github_pat_${"C".repeat(60)}`,
  carol: `ghp_${"d".repeat(36)}`,
  revoked: `ghp_${"e".repeat(36)}`,
  unknown: `ghp_${"f".repeat(36)}`,
};

/** token → [user, scopes header or null for fine-grained] */
const TOKENS = new Map([
  [T.alice, [ALICE, "repo, read:user"]],
  [T.alice2, [ALICE, "repo"]],
  [T.acme, [ACME, null]],
  [T.carol, [CAROL, "repo"]],
]);

/** What each user can see. */
const REPOS = {
  alice: [
    { name: "blog", owner: "alice", private: true, updated_at: "2026-11-30T10:00:00Z" },
    { name: "shop", owner: "acme", private: false, updated_at: "2026-11-29T10:00:00Z" },
  ],
  acme: [
    { name: "shop", owner: "acme", private: false, updated_at: "2026-11-29T10:00:00Z" },
    { name: "api", owner: "acme", private: true, updated_at: "2026-11-28T10:00:00Z" },
    { name: "tool", owner: "other-org", private: true, updated_at: "2026-11-27T10:00:00Z" },
  ],
  carol: [{ name: "site", owner: "carol", private: false, updated_at: "2026-11-26T10:00:00Z" }],
};

const fake = { server: null, url: null, seen: [] };

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function startFake() {
  if (fake.server) return;
  fake.server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const entry = TOKENS.get(token);
    fake.seen.push(`${req.method} ${url.pathname} ${entry ? entry[0].login : "-"}`);
    if (!entry) return reply(res, 401, { message: "Bad credentials" });
    const [user, scopes] = entry;
    const scopeHeader = scopes === null ? {} : { "x-oauth-scopes": scopes };

    if (req.method === "GET" && url.pathname === "/user") {
      return reply(res, 200, { id: user.id, login: user.login, name: user.name, avatar_url: `https://avatars.example.test/u/${user.id}` }, scopeHeader);
    }
    if (req.method === "GET" && url.pathname === "/user/repos") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const list = page === 1 ? REPOS[user.login] ?? [] : [];
      return reply(
        res,
        200,
        list.map((r, i) => ({
          id: user.id * 100 + i,
          name: r.name,
          full_name: `${r.owner}/${r.name}`,
          html_url: `https://github.com/${r.owner}/${r.name}`,
          clone_url: `https://github.com/${r.owner}/${r.name}.git`,
          description: null,
          language: "TypeScript",
          default_branch: "main",
          private: r.private,
          updated_at: r.updated_at,
        }))
      );
    }
    const repoPath = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (req.method === "GET" && repoPath) {
      const [, owner, name, rest = ""] = repoPath;
      const visible = (REPOS[user.login] ?? []).some((r) => r.owner === owner && r.name === name);
      if (!visible) return reply(res, 404, { message: "Not Found" });
      if (rest === "/branches") return reply(res, 200, url.searchParams.get("page") === "1" || !url.searchParams.get("page") ? [{ name: "main", protected: true }, { name: "dev" }] : []);
      if (rest === "/hooks") return reply(res, 200, []);
      if (rest === "/contents") return reply(res, 200, [{ name: "package.json", type: "file", size: 60 }]);
      if (rest === "/contents/package.json") return reply(res, 200, JSON.stringify({ name: name, scripts: { start: "node server.js" } }));
    }
    reply(res, 404, { message: "Not Found" });
  });
  await new Promise((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
}

export const meta = {
  name: "github-accounts",
  needsDocker: false,
  drivers: ["sqlite", "postgres"],
  async env() {
    await startFake();
    return { RUNPANEL_TEST_GITHUB_URL: fake.url, RUNPANEL_ALLOW_TEST_OVERRIDES: "1" };
  },
};

export async function run({ base }) {
  const r = createReporter("github-accounts");
  const owner = client(base);
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const show = (res) => `${res.status} ${JSON.stringify(res.body).slice(0, 400)}`;

  await owner.call("/api/auth/login", json("POST", { setup: true, email: "owner@runpanel.test", setupToken: SETUP_TOKEN, password: "github-accounts-pw-1" }));

  // --- connecting ------------------------------------------------------------------------
  let res = await owner.call("/api/github/accounts");
  r.check("nothing is connected at first", res.status === 200 && Array.isArray(res.body.accounts) && res.body.accounts.length === 0 && res.body.legacy === null, show(res));
  r.check("the repositories say so without an error", (await owner.call("/api/github/repos")).body.connected === false);

  res = await owner.call("/api/github/accounts", json("POST", { token: "ghp_short" }));
  r.check("something that is not a token is refused before GitHub is asked", res.status === 400 && !fake.seen.some((s) => s.includes("ghp_short")), show(res));
  res = await owner.call("/api/github/accounts", json("POST", { token: T.unknown }));
  r.check("a token GitHub does not know is refused", res.status === 400 && /non riconosce/.test(res.body.error ?? ""), show(res));
  res = await owner.call("/api/github/accounts", json("POST", {}));
  r.check("no token at all is a 400", res.status === 400, show(res));

  res = await owner.call("/api/github/accounts", json("POST", { token: T.alice }));
  r.check("a classic token connects its account", res.status === 201 && res.body.account?.login === "alice" && res.body.account.id === "1001", show(res));
  r.check("the first account is the default", res.body.account?.isDefault === true);
  r.check("with the scopes GitHub reported", JSON.stringify(res.body.account?.scopes) === JSON.stringify(["read:user", "repo"]) && res.body.account.warnings.length === 0, show(res));
  r.check("and never the token", !JSON.stringify(res.body).includes(T.alice));

  res = await owner.call("/api/github/accounts", json("POST", { token: T.acme }));
  r.check("a fine-grained token connects a second account", res.status === 201 && res.body.account?.login === "acme" && res.body.account.isDefault === false, show(res));
  r.check("whose scopes GitHub does not report", res.body.account?.scopes === null && res.body.account.warnings.length === 0, show(res));

  res = await owner.call("/api/github/accounts", json("POST", { token: T.alice2 }));
  r.check("a new token for an account renews it", res.status === 200 && res.body.replaced === true && res.body.account?.id === "1001" && res.body.account.isDefault === true, show(res));

  res = await owner.call("/api/github/accounts");
  r.check("two accounts, the first the default", res.body.accounts?.length === 2 && res.body.accounts.find((a) => a.id === "1001")?.isDefault === true && res.body.accounts.find((a) => a.id === "1002")?.isDefault === false, show(res));
  r.check("the list carries no token either", ![T.alice, T.alice2, T.acme].some((t) => JSON.stringify(res.body).includes(t)));

  // --- repositories and branches ------------------------------------------------------------------
  res = await owner.call("/api/github/repos");
  const names = (res.body.repos ?? []).map((repo) => `${repo.full_name}@${repo.account?.login}`);
  r.check("every account's repositories are listed together", res.status === 200 && res.body.accounts?.length === 2 && names.includes("alice/blog@alice") && names.includes("acme/api@acme"), names.join(" "));
  r.check("a repository two accounts reach is listed once, under its owner", names.filter((n) => n.startsWith("acme/shop@")).length === 1 && names.includes("acme/shop@acme"), names.join(" "));
  r.check("newest first", res.body.repos?.[0]?.full_name === "alice/blog", names.join(" "));
  res = await owner.call("/api/github/repos?account=1001");
  r.check("one account's alone", res.status === 200 && res.body.repos?.every((repo) => repo.account.id === "1001") && res.body.repos.length === 2, show(res));
  res = await owner.call("/api/github/repos?account=999");
  r.check("an account that is not here is a 404", res.status === 404, show(res));

  res = await owner.call("/api/github/branches?repo=acme/api&account=1002");
  r.check("branches through the account named", res.status === 200 && res.body.branches?.map((b) => b.name).join(",") === "main,dev", show(res));
  res = await owner.call("/api/github/branches?repo=acme/api");
  r.check("with no account named, through the owner's", res.status === 200 && res.body.branches?.length === 2, show(res));
  res = await owner.call("/api/github/branches?repo=acme/api&account=1001");
  r.check("an account that cannot see it gets GitHub's 404", res.status === 404, show(res));

  // --- detection ------------------------------------------------------------------------------------
  res = await owner.call("/api/projects/detect", json("POST", { source: "github", url: "https://github.com/other-org/tool" }));
  r.check("a URL typed by hand finds the account that can read it", res.status === 200 && res.body.supported === true && res.body.account?.id === "1002" && res.body.detection?.recognised === true, show(res));
  res = await owner.call("/api/projects/detect", json("POST", { source: "github", url: "https://github.com/alice/blog" }));
  r.check("its owner's account, when it is one", res.body.account?.id === "1001", show(res));

  // --- a project's account -------------------------------------------------------------------------
  res = await owner.call("/api/projects", json("POST", { name: "Shop" }));
  const projectId = res.body.id;
  r.check("a project to work on", res.status === 201 && typeof projectId === "string", show(res));
  const project = `/api/projects/${projectId}`;

  res = await owner.call(project, json("PATCH", { sourceType: "github", sourceUrl: "https://github.com/acme/shop", sourceBranch: "main", githubAccountId: "1001" }));
  r.check("a project chooses an account", res.status === 200, show(res));
  res = await owner.call(project);
  r.check("and keeps it", res.body.github_account_id === "1001", show(res));
  res = await owner.call(project, json("PATCH", { githubAccountId: "999" }));
  r.check("an account that is not connected is refused", res.status === 404, show(res));
  res = await owner.call(project, json("PATCH", { githubAccountId: "../x" }));
  r.check("something that is not an account id is a 400", res.status === 400, show(res));
  res = await owner.call("/api/github/accounts");
  r.check("the page counts the projects that chose an account", res.body.accounts?.find((a) => a.id === "1001")?.projects === 1, show(res));
  res = await owner.call(project, json("PATCH", { githubAccountId: null }));
  r.check("null is automatic again", res.status === 200 && (await owner.call(project)).body.github_account_id === null, show(res));

  // --- the default ----------------------------------------------------------------------------------
  res = await owner.call("/api/github/accounts/1002", json("PATCH", { default: true }));
  r.check("another account becomes the default", res.status === 200, show(res));
  res = await owner.call("/api/github/accounts");
  r.check("one default at a time", res.body.accounts?.filter((a) => a.isDefault).map((a) => a.id).join(",") === "1002", show(res));
  res = await owner.call("/api/github/accounts/1002", json("PATCH", {}));
  r.check("nothing else can be changed that way", res.status === 400, show(res));
  res = await owner.call("/api/github/accounts/999", json("PATCH", { default: true }));
  r.check("an unknown account is a 404", res.status === 404, show(res));

  res = await owner.call("/api/github/accounts/1002", { method: "DELETE" });
  r.check("an account is disconnected", res.status === 200, show(res));
  res = await owner.call("/api/github/accounts");
  r.check("the other one takes over as default", res.body.accounts?.length === 1 && res.body.accounts[0].id === "1001" && res.body.accounts[0].isDefault === true, show(res));
  res = await owner.call("/api/github/accounts/1002", { method: "DELETE" });
  r.check("disconnecting it twice is a 404", res.status === 404, show(res));
  res = await owner.call("/api/settings");
  r.check("the legacy setting still says GitHub is connected", res.body.github_token === "configured", show(res));

  // --- the token saved before there were accounts ---------------------------------------------------
  res = await owner.call("/api/settings", json("PUT", { github_token: T.carol }));
  r.check("the old way of saving a token still works", res.status === 200, show(res));
  res = await owner.call("/api/github/accounts");
  const carol = res.body.accounts?.find((a) => a.login === "carol");
  r.check("it is adopted as the default account when the page is opened", res.body.legacy === null && carol?.isDefault === true && res.body.accounts.length === 2, show(res));

  res = await owner.call("/api/settings", json("PUT", { github_token: T.revoked }));
  res = await owner.call("/api/github/accounts");
  r.check("one GitHub refuses is offered for removal instead", res.body.legacy === "invalid" && res.body.accounts.length === 2, show(res));
  const seenBefore = fake.seen.length;
  await owner.call("/api/github/branches?repo=acme/shop");
  const used = fake.seen.slice(seenBefore).find((s) => s.includes("/repos/acme/shop/branches"));
  r.check("and never stands in for the default account meanwhile", Boolean(used?.endsWith(" carol")), used ?? "no call");
  res = await owner.call("/api/github/accounts/legacy", { method: "DELETE" });
  r.check("and removed on request", res.status === 200, show(res));
  res = await owner.call("/api/github/accounts");
  r.check("after which nothing is left to adopt", res.body.legacy === null && res.body.accounts.length === 2, show(res));

  // --- who may -----------------------------------------------------------------------------------------
  res = await owner.call("/api/users", json("POST", { email: "dev@example.test", hours: 1 }));
  const devId = res.body?.user?.id;
  const invite = res.body?.invitePath?.split("/").pop();
  const dev = client(base);
  await dev.call("/api/auth/invite", json("POST", { token: invite, password: "dev-password-1" }));
  await owner.call(`/api/users/${devId}`, json("PATCH", { access: { permissions: ["host"], grants: [{ scope: "project", scopeId: projectId, level: "manage", terminal: false }] } }));

  res = await dev.call("/api/github/accounts");
  r.check("without the GitHub permission the accounts are not shown", res.status === 403, show(res));
  res = await dev.call("/api/github/accounts", json("POST", { token: T.acme }));
  r.check("nor can one be added", res.status === 403, show(res));
  res = await dev.call("/api/github/accounts/1001", { method: "DELETE" });
  r.check("nor removed", res.status === 403, show(res));
  res = await dev.call(project, json("PATCH", { githubAccountId: "1001" }));
  r.check("nor chosen for a project the account manages", res.status === 403, show(res));
  res = await dev.call(project, json("PATCH", { name: "Shop 2" }));
  r.check("while the rest of its settings stay theirs", res.status === 200, show(res));

  const stranger = client(base);
  res = await stranger.call("/api/github/accounts");
  r.check("without a session there is nothing", res.status === 401, show(res));

  return r.result();
}
