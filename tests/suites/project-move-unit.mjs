import { createReporter } from "../harness.mjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTs } from "../ts-modules.mjs";

/**
 * Moving a project to another server, without a server (lib/project-move.ts,
 * lib/move-seal.ts): the check — what blocks, what asks to be confirmed, the
 * port and slug reassigned, the groups missing, a database other projects
 * read, the time in maintenance —, the steps and what undoing them takes
 * from each one, the seal there and back and refused when altered, the DNS
 * in words (a record of its own or a wildcard, IPv4 and IPv6) and in the
 * requests to Cloudflare, out and back. And migration 074, twice over the
 * same store.
 *
 * The move itself, between two real panels, is the `project-move` suite.
 */
export const meta = { name: "project-move-unit", needsDocker: false, drivers: [], standalone: true };

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function source(overrides = {}) {
  return {
    name: "Negozio",
    slug: "negozio",
    port: 3001,
    runtime: "node",
    environmentOf: null,
    stagings: 0,
    previews: 0,
    app: "running",
    bytes: 1.7 * GB,
    services: [],
    volumes: [],
    hosts: [],
    mounts: [],
    groups: [],
    readers: [],
    heartbeats: [],
    buildSeconds: 180,
    needsHost: true,
    busy: null,
    localDestination: true,
    bytesPerSecond: 40 * MB,
    ...overrides,
  };
}

function target(overrides = {}) {
  return {
    protocol: 1,
    version: "0.1.0",
    freeBytes: 120 * GB,
    docker: true,
    proxy: true,
    ports: [],
    slugs: [],
    hostnames: [],
    domains: [],
    groups: [],
    addresses: { v4: ["198.51.100.9"], v6: [] },
    projectExists: false,
    busy: null,
    canCreateDomains: true,
    canHost: true,
    policies: [],
    cloudflareDomains: [],
    ...overrides,
  };
}

export async function run({ repoRoot }) {
  const r = createReporter("project-move-unit");
  const m = await loadTs(repoRoot, "lib", "project-move.ts");
  const seal = await loadTs(repoRoot, "lib", "move-seal.ts");
  const plan = (s, t, instantDomain = "198-51-100-9.sslip.io") => m.planMove({ source: source(s), target: target(t), from: "pa", to: "or", instantDomain });
  const item = (p, id) => p.items.find((entry) => entry.id === id);

  // --- the check ----------------------------------------------------------------------------------
  {
    const clean = plan();
    r.check("a project with nothing in the way is not blocked", clean.blocked === false && clean.confirms.length === 0, JSON.stringify(clean.items));
    r.check("the room, in the plan's words", item(clean, "space")?.text === "Su «or» servono 3,4 GB: liberi 120 GB." && item(clean, "space")?.level === "ok", item(clean, "space")?.text);
    r.check("same slug and same port when they are free", clean.slug === "negozio" && clean.port === 3001 && !item(clean, "port") && !item(clean, "slug"));
    r.check("no name, no DNS", clean.dns === "none");

    const tight = plan({}, { freeBytes: 2 * GB });
    r.check("too little room blocks, with both numbers", tight.blocked && item(tight, "space")?.level === "block" && /servono 3,4 GB: liberi solo 2 GB/.test(item(tight, "space")?.text ?? ""), item(tight, "space")?.text);

    const taken = plan({}, { ports: [3001], slugs: ["negozio", "negozio-2"] });
    r.check("a port taken there: the next free one, said in green", taken.port === 3002 && item(taken, "port")?.level === "ok" && item(taken, "port")?.text === "La porta 3001 è occupata su «or»: il progetto userà la 3002.");
    r.check("a slug taken there: -2, and -3 when that is taken too", taken.slug === "negozio-3" && item(taken, "slug")?.level === "ok");
    r.check("free slugs on their own", m.freeSlug("shop", new Set(["shop"])) === "shop-2" && m.freeSlug("shop", new Set()) === "shop");

    const services = plan(
      { services: [{ id: "s1", name: "main", type: "postgresql", port: 5432 }, { id: "s2", name: "cache", type: "redis", port: 3001 }] },
      { ports: [5432, 3001] }
    );
    r.check(
      "the databases get free ports too, never one the app just took",
      services.servicePorts.s1 === 5433 && services.servicePorts.s2 !== services.port && services.servicePorts.s2 !== 5433,
      JSON.stringify({ app: services.port, ports: services.servicePorts })
    );

    const groups = plan({ groups: ["smtp", "comuni"] }, { groups: ["comuni"] });
    r.check("a variable group missing there blocks", groups.blocked && item(groups, "group:smtp")?.text === "Il gruppo di variabili «smtp» non c'è su «or»: crealo prima." && !item(groups, "group:comuni"));

    const readers = plan({ readers: [{ service: "main", project: "Report" }] });
    r.check(
      "a database read by a project that stays asks to be confirmed",
      !readers.blocked &&
        readers.confirms.includes("reader:main:Report") &&
        item(readers, "reader:main:Report")?.text === "Il database «main» è letto da «Report», che resta qui: quel riferimento smetterà di funzionare."
    );
    r.check("a confirmation not given is missing, a given one is not", m.missingConfirms(readers, []).join() === "reader:main:Report" && m.missingConfirms(readers, ["reader:main:Report"]).length === 0);
    const addressReader = plan({ readers: [{ service: "", project: "Report" }] });
    r.check(
      "a project that reads this one's address asks too",
      item(addressReader, "reader::Report")?.text === "«Report», che resta qui, legge l'indirizzo di «Negozio»: quel riferimento smetterà di funzionare."
    );
    const volumes = plan({ runtime: "docker", needsHost: false, volumes: ["runpanel-negozio-data"] }, { slugs: ["negozio"] });
    r.check("volumes carry the slug in their name: one taken there blocks", volumes.blocked && item(volumes, "slug-volumes")?.level === "block");
    r.check("and a free one does not", !plan({ runtime: "docker", needsHost: false, volumes: ["runpanel-negozio-data"] }).blocked);

    const mounts = plan({ mounts: ["/srv/foto"] });
    r.check("a host folder mounted asks to be confirmed", item(mounts, "mount:/srv/foto")?.level === "confirm" && item(mounts, "mount:/srv/foto")?.text === "Il progetto monta /srv/foto dall'host: la cartella non viene copiata.");

    r.check("a staging blocks", item(plan({ stagings: 1 }), "staging")?.text === "Il progetto ha uno staging: per ora si sposta solo un progetto senza ambienti." && plan({ stagings: 1 }).blocked);
    r.check("previews block", plan({ previews: 2 }).blocked && item(plan({ previews: 2 }), "previews")?.level === "block");
    r.check("an environment itself blocks", plan({ environmentOf: "p0" }).blocked);
    r.check("an older server blocks before anything", plan({}, { protocol: 0 }).blocked && item(plan({}, { protocol: 0 }), "version")?.level === "block");
    r.check("the same id already there blocks", plan({}, { projectExists: true }).blocked);
    r.check("a deploy under way blocks", plan({ app: "deploying" }).blocked);
    r.check("a backup under way here blocks, in its words", item(plan({ busy: "È in corso un backup: aspetta che finisca." }), "busy-source")?.text === "È in corso un backup: aspetta che finisca.");
    r.check("one under way there too", /^Su «or»: è in corso un altro trasloco/.test(item(plan({}, { busy: "È in corso un altro trasloco." }), "busy-target")?.text ?? ""));
    r.check("no disk destination here blocks: the archive needs one", plan({ localDestination: false }).blocked);
    r.check("Docker missing there blocks a project with databases", plan({ services: [{ id: "s", name: "db", type: "postgresql", port: 5432 }] }, { docker: false }).blocked);
    r.check("and not a native one without", !plan({}, { docker: false }).blocked);
    r.check("the host permission missing there blocks a project that reaches the host", plan({ needsHost: true }, { canHost: false }).blocked && !plan({ needsHost: false }, { canHost: false }).blocked);

    // Names.
    const host = (hostname, domain, extra = {}) => ({ hostname, domain, instant: false, current: { v4: ["203.0.113.7"], v6: [] }, wildcard: null, cloudflare: false, proxied: false, ...extra });
    const cf = plan({ hosts: [host("shop.esempio.it", "esempio.it", { cloudflare: true })] }, { domains: [{ name: "esempio.it", cloudflare: false }] });
    r.check("a domain on this server's Cloudflare: the panel changes the record", cf.dns === "cloudflare" && item(cf, "dns:shop.esempio.it")?.text === "esempio.it è su Cloudflare: il record di shop.esempio.it lo cambia il pannello.");
    const byHand = plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, { domains: [{ name: "esempio.it", cloudflare: false }] });
    r.check("one elsewhere: a record to change by hand, and which is said later", byHand.dns === "manual" && item(byHand, "dns-manual")?.text === "Alla fine dovrai cambiare un record DNS: ti diciamo quale.");
    r.check("with the advice to lower the TTL the day before", item(byHand, "ttl")?.level === "ok");
    const newDomain = plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, {});
    r.check("a domain missing there is added by the move", newDomain.newDomains.join() === "esempio.it" && item(newDomain, "domain:esempio.it")?.level === "ok");
    r.check("unless the account may not: then it blocks", plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, { canCreateDomains: false }).blocked);
    r.check("a name taken there blocks", plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, { hostnames: ["shop.esempio.it"], domains: [{ name: "esempio.it", cloudflare: false }] }).blocked);
    r.check("names and no nginx there block", plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, { proxy: false, domains: [{ name: "esempio.it", cloudflare: false }] }).blocked);
    const instant = plan({ hosts: [host("app.203-0-113-7.sslip.io", "203-0-113-7.sslip.io", { instant: true })] });
    r.check(
      "an instant name is made again with the new IP, and asks to be confirmed",
      item(instant, "instant:app.203-0-113-7.sslip.io")?.text === "app.203-0-113-7.sslip.io diventa app.198-51-100-9.sslip.io: un indirizzo nuovo, con l'IP di «or»." &&
        instant.confirms.length === 1 &&
        instant.dns === "none"
    );
    // The certificate over there: its own Cloudflare token, or the HTTP check once the DNS has moved.
    const cfHost = (extra = {}) => host("shop.esempio.it", "esempio.it", { cloudflare: true, ...extra });
    const noToken = { domains: [{ name: "esempio.it", cloudflare: false }] };
    const grey = plan({ hosts: [cfHost()] }, noToken);
    r.check(
      "on Cloudflare here, no token for it there: asks to be confirmed, with what to do",
      !grey.blocked &&
        grey.confirms.includes("certificate:esempio.it") &&
        item(grey, "certificate:esempio.it")?.text ===
          "esempio.it è su Cloudflare qui, ma su «or» manca il suo token: il certificato di shop.esempio.it arriverà solo dopo il cambio del DNS e si rinnoverà via HTTP. Per averlo subito, aggiungi il token in Domini su «or».",
      item(grey, "certificate:esempio.it")?.text
    );
    const greys = plan({ hosts: [cfHost(), host("www.esempio.it", "esempio.it", { cloudflare: true })] }, noToken);
    r.check(
      "two names of that domain: one item, in the plural",
      greys.items.filter((it) => it.id.startsWith("certificate:")).length === 1 &&
        item(greys, "certificate:esempio.it")?.text ===
          "esempio.it è su Cloudflare qui, ma su «or» manca il suo token: i certificati di shop.esempio.it e www.esempio.it arriveranno solo dopo il cambio del DNS e si rinnoveranno via HTTP. Per averli subito, aggiungi il token in Domini su «or».",
      item(greys, "certificate:esempio.it")?.text
    );
    const orange = plan({ hosts: [cfHost({ proxied: true }), host("www.esempio.it", "esempio.it", { cloudflare: true })] }, noToken);
    r.check(
      "behind Cloudflare's proxy with no token there: blocks, naming the proxied names, since the certificate might never come",
      orange.blocked &&
        item(orange, "certificate:esempio.it")?.level === "block" &&
        item(orange, "certificate:esempio.it")?.text ===
          "shop.esempio.it passa dal proxy di Cloudflare: senza il token Cloudflare di esempio.it, su «or» il certificato potrebbe non arrivare mai. Aggiungilo in Domini su «or», poi rifai il controllo.",
      item(orange, "certificate:esempio.it")?.text
    );
    r.check(
      "a token there for the domain, linked or not added yet: nothing to say",
      !item(plan({ hosts: [cfHost({ proxied: true })] }, { domains: [{ name: "esempio.it", cloudflare: true }] }), "certificate:esempio.it") &&
        !item(plan({ hosts: [cfHost({ proxied: true })] }, { cloudflareDomains: ["esempio.it"] }), "certificate:esempio.it")
    );
    r.check("a name not on Cloudflare here: nothing to say either", !item(plan({ hosts: [host("shop.esempio.it", "esempio.it")] }, noToken), "certificate:esempio.it"));
    r.check("instant names, one for one", m.instantHostFor("app.203-0-113-7.sslip.io", "203-0-113-7.sslip.io", "198-51-100-9.sslip.io") === "app.198-51-100-9.sslip.io");

    // The app.
    r.check("an app asleep is moved like a stopped one, and wakes there", /^L'app dorme/.test(item(plan({ app: "asleep" }), "asleep")?.text ?? ""));
    r.check("a stopped app arrives stopped, without a deploy", item(plan({ app: "stopped" }), "stopped")?.text === "L'app è ferma: arriva ferma su «or», senza deploy.");
    r.check("cron checks stay here and are said", item(plan({ heartbeats: ["notte"] }), "heartbeat:notte")?.level === "confirm");
  }

  // --- the estimate -----------------------------------------------------------------------------------
  {
    const e = m.estimateDowntime({ bytes: 2.1 * GB, bytesPerSecond: 40 * MB, buildSeconds: 180, willStart: true });
    r.check(
      "the maintenance in the plan's words: size, measured speed, the last build",
      e.text === `Il sito resterà in manutenzione circa ${m.minutesLabel(e.seconds)}: 2,1 GB a 40 MB/s misurati, più la build (3 minuti l'ultima volta).`,
      e.text
    );
    const transfer = (2.1 * GB) / (40 * MB);
    r.check("it adds up the copy, the transfer, the restore, the build and the rest", e.seconds > transfer + 180 && e.seconds < transfer + 180 + 200, String(e.seconds));
    const stopped = m.estimateDowntime({ bytes: 100 * MB, bytesPerSecond: null, buildSeconds: 180, willStart: false });
    r.check("a stopped app has no build in it, and no speed when none was measured", !/build/.test(stopped.text) && !/misurati/.test(stopped.text), stopped.text);
    r.check("minutes in words", m.minutesLabel(30) === "meno di un minuto" && m.minutesLabel(60) === "1 minuto" && m.minutesLabel(361) === "6 minuti");
    r.check("sizes the Italian way", m.sizeLabel(3.4 * GB) === "3,4 GB" && m.sizeLabel(120 * GB) === "120 GB" && m.sizeLabel(40 * MB) === "40 MB" && m.sizeLabel(2 * GB) === "2 GB");
  }

  // --- the steps ------------------------------------------------------------------------------------------
  {
    r.check("ten steps, in order", m.MOVE_STEPS.join() === "check,prepare,window,export,transfer,import,deploy,switch,dns,finish");
    r.check("each step has the next, the last none", m.nextStep("check") === "prepare" && m.nextStep("dns") === "finish" && m.nextStep("finish") === null);
    r.check("active states", ["running", "waiting", "paused"].every(m.isActiveState) && !["done", "aborted", "failed"].some(m.isActiveState));
    r.check(
      "the window: from the maintenance to the switch",
      !m.inMaintenanceWindow("prepare") && m.inMaintenanceWindow("window") && m.inMaintenanceWindow("deploy") && m.inMaintenanceWindow("switch") && !m.inMaintenanceWindow("switch", true) && !m.inMaintenanceWindow("dns")
    );
    r.check(
      "abort until the DNS has changed, never once finishing or over",
      m.canAbort({ state: "running", step: "export" }) && m.canAbort({ state: "waiting", step: "dns" }) && !m.canAbort({ state: "running", step: "finish" }) && !m.canAbort({ state: "done", step: "dns" })
    );
    r.check("resume only a pause", m.canResume({ state: "paused" }) && !m.canResume({ state: "running" }));
    const pinned = (moveState, trashState) => m.moveBackupPinned({ moveState, trashState });
    r.check(
      "the move's backup stays pinned while the move runs, and while its copy waits in the trash",
      pinned("running", null) && pinned("paused", null) && pinned("waiting", null) && pinned("done", "trashed") && pinned("done", "failed") && pinned("done", "purging")
    );
    r.check(
      "undone, or its copy purged or restored, the pin goes",
      !pinned("aborted", null) && !pinned("failed", null) && !pinned("done", null) && !pinned("done", "restored")
    );
    r.check(
      "a failure before the switch undoes it all, from the switch on it pauses",
      ["check", "prepare", "window", "export", "transfer", "import", "deploy"].every((step) => m.onFailure(step) === "rollback") &&
        ["switch", "dns", "finish"].every((step) => m.onFailure(step) === "pause")
    );
    const paused = (step, minutes, switched = false) =>
      m.autoRollbackDue({ state: "paused", step, switched, pausedAt: new Date(Date.now() - minutes * 60_000).toISOString() }, Date.now());
    r.check(
      "paused in the window for ten minutes: back by itself; not before, not outside",
      paused("export", 11) && !paused("export", 9) && !paused("prepare", 30) && !paused("dns", 30) && !paused("switch", 30, true) && paused("switch", 30)
    );
    r.check("the phases the page draws", m.MOVE_PHASES.map((p) => m.phaseLabel(p.id, "or", p.id === "copy" ? 45 : null)).join(" · ") === "Preparo «or» · Manutenzione accesa · Copia dei dati 45% · Ripristino · Deploy · Controllo · DNS · Fine");
    const states = m.phaseStates("transfer", "running");
    r.check("a phase is done, current or to come", states[0].status === "done" && states[2].status === "current" && states[3].status === "todo");
    r.check("all done at the end", m.phaseStates("finish", "done").every((p) => p.status === "done"));
  }

  // --- undoing it, from each step -------------------------------------------------------------------------------
  {
    const at = "2026-12-02T10:00:00.000Z";
    const window = { wasUp: true, asleep: false, maintenance: null, autostart: 1, autoDeploy: 1, restartCron: "", tasks: [], at };
    // The journal as the source writes it when each step has just begun.
    const journals = {
      check: {},
      prepare: { prepareSent: true },
      window: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window },
      export: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window },
      transfer: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window },
      import: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window },
      deploy: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window },
      switch: { prepareSent: true, created: { slug: "negozio", port: 3001, at }, window, switched: { done: false, at: null, targetAddresses: { v4: [], v6: [] }, cloudflare: [], manual: [] } },
      dns: {
        prepareSent: true,
        created: { slug: "negozio", port: 3001, at },
        window,
        switched: { done: true, at, targetAddresses: { v4: [], v6: [] }, cloudflare: [{ hostname: "shop.esempio.it", zoneId: "z", before: [], after: [] }], manual: [] },
      },
    };
    const expected = {
      check: "source-release",
      prepare: "target-delete,source-release",
      window: "target-delete,source-maintenance,source-settings,source-start,source-release",
      export: "target-delete,source-maintenance,source-settings,source-start,source-release",
      transfer: "target-delete,source-maintenance,source-settings,source-start,source-release",
      import: "target-delete,source-maintenance,source-settings,source-start,source-release",
      deploy: "target-delete,source-maintenance,source-settings,source-start,source-release",
      switch: "target-trash,source-maintenance,source-settings,source-start,source-release",
      dns: "dns-back,target-trash,source-maintenance,source-settings,source-start,source-release",
    };
    for (const [step, journal] of Object.entries(journals)) {
      const actions = m.rollbackActions(m.rollbackInputOf(journal)).join();
      r.check(`undone from ${step}`, actions === expected[step], actions);
    }
    r.check(
      "an app that was stopped is not started again by undoing",
      !m.rollbackActions(m.rollbackInputOf({ ...journals.export, window: { ...window, wasUp: false } })).includes("source-start")
    );
    r.check(
      "the new server's copy is never deleted once it served: it goes in its trash",
      !m.rollbackActions(m.rollbackInputOf(journals.dns)).includes("target-delete")
    );
  }

  // --- the seal -------------------------------------------------------------------------------------------------
  {
    const secret = "a".repeat(64);
    const payload = JSON.stringify({ env: [{ key: "DATABASE_URL", value: "postgres://u:segreto@db/x" }] });
    const sealed = seal.sealMovePayload(secret, "move-1", payload);
    r.check("sealed, nothing in clear", sealed.startsWith("v1.") && !sealed.includes("segreto") && !sealed.includes("DATABASE_URL"));
    r.check("there and back", seal.openMovePayload([secret], "move-1", sealed) === payload);
    r.check("two seals of the same thing differ", seal.sealMovePayload(secret, "move-1", payload) !== sealed);
    const refused = (secrets, moveId, text) => {
      try {
        seal.openMovePayload(secrets, moveId, text);
        return false;
      } catch (err) {
        return err instanceof seal.MoveSealError;
      }
    };
    const bytes = Buffer.from(sealed.slice(3), "base64url");
    bytes[bytes.length - 1] ^= 1;
    r.check("a byte changed is refused", refused([secret], "move-1", `v1.${bytes.toString("base64url")}`));
    r.check("another move's id is refused", refused([secret], "move-2", sealed));
    r.check("another cluster's secret is refused", refused(["b".repeat(64)], "move-1", sealed));
    r.check("garbage is refused", refused([secret], "move-1", "v1.xyz") && refused([secret], "move-1", "nothing"));
    r.check("after a rotation, the previous secret still opens it", seal.openMovePayload(["c".repeat(64), secret], "move-1", sealed) === payload);
  }

  // --- the DNS in words --------------------------------------------------------------------------------------------
  {
    const lines = m.dnsInstructions({
      hostname: "shop.esempio.it",
      from: { v4: ["203.0.113.7"], v6: [] },
      to: { v4: ["198.51.100.9"], v6: [] },
      wildcard: "*.esempio.it",
    });
    r.check(
      "a name through a wildcard: change, and a record of its own",
      lines.join(" ") ===
        "Cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9. Oggi il nome passa dal record jolly *.esempio.it: aggiungi un record A solo per shop.esempio.it.",
      lines.join(" | ")
    );
    const direct = m.dnsInstructions({ hostname: "shop.esempio.it", from: { v4: ["203.0.113.7"], v6: [] }, to: { v4: ["198.51.100.9"], v6: [] }, wildcard: null });
    r.check("a record of its own: one sentence", direct.length === 1 && direct[0] === "Cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9.");
    const six = m.dnsInstructions({ hostname: "esempio.it", from: { v4: ["203.0.113.7"], v6: ["2001:db8::7"] }, to: { v4: ["198.51.100.9"], v6: ["2001:db8::9"] }, wildcard: null });
    r.check("IPv6 too", six.length === 2 && six[1] === "Cambia il record AAAA di esempio.it da 2001:db8::7 a 2001:db8::9.", six.join(" | "));
    const noSix = m.dnsInstructions({ hostname: "esempio.it", from: { v4: ["203.0.113.7"], v6: ["2001:db8::7"] }, to: { v4: ["198.51.100.9"], v6: [] }, wildcard: null });
    r.check("an IPv6 the new server lacks: take its record away", /^Togli il record AAAA di esempio\.it \(2001:db8::7\)/.test(noSix[1] ?? ""), noSix.join(" | "));
    const fresh = m.dnsInstructions({ hostname: "nuovo.esempio.it", from: { v4: [], v6: [] }, to: { v4: ["198.51.100.9"], v6: [] }, wildcard: null });
    r.check("no record yet: create it", fresh[0] === "Crea un record A per nuovo.esempio.it con 198.51.100.9.");
    const back = m.dnsRollbackInstructions({ hostname: "shop.esempio.it", before: { v4: ["203.0.113.7"], v6: [] }, now: { v4: ["198.51.100.9"], v6: [] } });
    r.check("and back", back.join() === "Rimetti il record A di shop.esempio.it a 203.0.113.7.");
    r.check("a wildcard is told by its answers", m.viaWildcard(["1.2.3.4"], ["1.2.3.4"]) && !m.viaWildcard(["1.2.3.4"], ["5.6.7.8"]) && !m.viaWildcard(["1.2.3.4"], []));
    r.check("the wildcard of a name", m.wildcardFor("shop.esempio.it", "esempio.it") === "*.esempio.it" && m.wildcardFor("esempio.it", "esempio.it") === null);
    r.check("the notification's sentence", m.dnsNeededSentence(direct) === "Serve il DNS: cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9.");
  }

  // --- Cloudflare -----------------------------------------------------------------------------------------------------
  {
    const a = { id: "r1", type: "A", name: "shop.esempio.it", content: "203.0.113.7", ttl: 300, proxied: true };
    const a2 = { id: "r2", type: "A", name: "shop.esempio.it", content: "203.0.113.8", ttl: 300, proxied: true };
    const aaaa = { id: "r3", type: "AAAA", name: "shop.esempio.it", content: "2001:db8::7", ttl: 1, proxied: true };
    const calls = m.cloudflareSwitchCalls({ zoneId: "z1", name: "shop.esempio.it", existing: [a, a2, aaaa], to: { v4: "198.51.100.9", v6: null } });
    r.check(
      "the first A changed in place with the proxy kept and a minute of TTL, the second A and the AAAA removed",
      JSON.stringify(calls) ===
        JSON.stringify([
          { method: "PATCH", path: "/zones/z1/dns_records/r1", body: { type: "A", name: "shop.esempio.it", content: "198.51.100.9", ttl: 60, proxied: true } },
          { method: "DELETE", path: "/zones/z1/dns_records/r2", body: null },
          { method: "DELETE", path: "/zones/z1/dns_records/r3", body: null },
        ]),
      JSON.stringify(calls)
    );
    const create = m.cloudflareSwitchCalls({ zoneId: "z1", name: "shop.esempio.it", existing: [], to: { v4: "198.51.100.9", v6: "2001:db8::9" } });
    r.check(
      "no record of its own (a wildcard): one is created per family, not proxied",
      JSON.stringify(create) ===
        JSON.stringify([
          { method: "POST", path: "/zones/z1/dns_records", body: { type: "A", name: "shop.esempio.it", content: "198.51.100.9", ttl: 60, proxied: false } },
          { method: "POST", path: "/zones/z1/dns_records", body: { type: "AAAA", name: "shop.esempio.it", content: "2001:db8::9", ttl: 60, proxied: false } },
        ]),
      JSON.stringify(create)
    );
    const after = [{ ...a, content: "198.51.100.9", ttl: 60 }, { id: "r9", type: "AAAA", name: "shop.esempio.it", content: "2001:db8::9", ttl: 60, proxied: true }];
    const restore = m.cloudflareRestoreCalls({ zoneId: "z1", before: [a, a2, aaaa], after });
    r.check(
      "back as it was: the created one goes, the changed one returns, the removed ones come back",
      JSON.stringify(restore) ===
        JSON.stringify([
          { method: "DELETE", path: "/zones/z1/dns_records/r9", body: null },
          { method: "PATCH", path: "/zones/z1/dns_records/r1", body: { type: "A", name: "shop.esempio.it", content: "203.0.113.7", ttl: 300, proxied: true } },
          { method: "POST", path: "/zones/z1/dns_records", body: { type: "A", name: "shop.esempio.it", content: "203.0.113.8", ttl: 300, proxied: true } },
          { method: "POST", path: "/zones/z1/dns_records", body: { type: "AAAA", name: "shop.esempio.it", content: "2001:db8::7", ttl: 1, proxied: true } },
        ]),
      JSON.stringify(restore)
    );
    r.check("a record read from Cloudflare's answer", JSON.stringify(m.readCloudflareRecord({ id: "x", type: "A", name: "Shop.Esempio.it", content: "1.2.3.4", ttl: 120, proxied: false, extra: 1 })) === JSON.stringify({ id: "x", type: "A", name: "shop.esempio.it", content: "1.2.3.4", ttl: 120, proxied: false }));
    r.check("anything else is no record", m.readCloudflareRecord({ id: "x", type: "TXT", name: "a", content: "b" }) === null && m.readCloudflareRecord(null) === null);
    r.check(
      "the suite's pause before a step: only a step, and in a production build only with the override allowed",
      m.testPauseStep({ RUNPANEL_TEST_MOVE_PAUSE: "switch" }) === "switch" &&
        m.testPauseStep({ RUNPANEL_TEST_MOVE_PAUSE: "nowhere" }) === null &&
        m.testPauseStep({}) === null &&
        m.testPauseStep({ NODE_ENV: "production", RUNPANEL_TEST_MOVE_PAUSE: "switch" }) === null &&
        m.testPauseStep({ NODE_ENV: "production", RUNPANEL_ALLOW_TEST_OVERRIDES: "1", RUNPANEL_TEST_MOVE_PAUSE: "switch" }) === "switch"
    );
    r.check("the real API by default", m.cloudflareApiBase({}) === "https://api.cloudflare.com/client/v4");
    r.check("the stand-in only on loopback", m.cloudflareApiBase({ RUNPANEL_CLOUDFLARE_API: "http://127.0.0.1:9999/client/v4" }) === "http://127.0.0.1:9999/client/v4" && m.cloudflareApiBase({ RUNPANEL_CLOUDFLARE_API: "http://evil.example/" }) === "https://api.cloudflare.com/client/v4");
    r.check(
      "and in a production build only with the override allowed",
      m.cloudflareApiBase({ NODE_ENV: "production", RUNPANEL_CLOUDFLARE_API: "http://127.0.0.1:9999" }) === "https://api.cloudflare.com/client/v4" &&
        m.cloudflareApiBase({ NODE_ENV: "production", RUNPANEL_ALLOW_TEST_OVERRIDES: "1", RUNPANEL_CLOUDFLARE_API: "http://127.0.0.1:9999" }) === "http://127.0.0.1:9999"
    );
  }

  // --- words ---------------------------------------------------------------------------------------------------------------
  {
    r.check("done", m.doneSentence("Negozio", "or", 6 * 60_000) === "Negozio è su «or»: 6 minuti di manutenzione");
    r.check("aborted", m.abortedSentence("Negozio", "pa") === "Trasloco annullato: Negozio è tornato su «pa»");
    r.check("paused", m.PAUSED_SENTENCE === "Trasloco interrotto: riprendi o annulla");
    r.check("arriving", m.incomingLabel("pa") === "In arrivo da «pa»");
    r.check("the trash's detail and notice", m.movedDetail("or") === "spostato su «or»" && m.movedNotice("or", "2 dicembre") === "Spostato su «or» il 2 dicembre");
    r.check("the extra confirmation of a restore", m.restoreTwiceWarning("Negozio", "or") === "«Negozio» gira già su «or»: ripristinarlo qui lo fa girare in due posti.");
  }

  // --- the package, held to this panel's rules where it arrives -----------------------------------------------------------------
  {
    const rules = await loadTs(repoRoot, "lib", "move-package.ts");
    const at = "2026-12-01T10:00:00.000Z";
    const task = (overrides = {}) => ({
      id: "t1",
      name: "Pulizia",
      command: "npm run clean",
      cron: "0 3 * * *",
      timezone: null,
      enabled: 1,
      timeout_sec: 900,
      service: null,
      runs_in: "container",
      host_approved: 0,
      watch_missed: 0,
      created_at: at,
      ...overrides,
    });
    const command = (overrides = {}) => ({
      id: "o1",
      phase: "post-build",
      command: "npm run migrate",
      label: "Migrazione",
      continue_on_error: 0,
      position: 0,
      attempts: 0,
      commit_sha: null,
      created_at: at,
      ...overrides,
    });
    const pkg = (overrides = {}) => ({
      options: { slug: "negozio" },
      project: { id: "p1AbCdEfGh12", name: "Negozio", slug: "negozio", source_url: "https://github.com/me/negozio.git", source_branch: "main", pinned_sha: null, runtime_type: "docker" },
      volumes: [
        { name: "runpanel-negozio-data", origin: "runpanel", composeVolume: null },
        { name: "negozio_db-data", origin: "compose", composeVolume: "db-data" },
      ],
      hosts: [
        { id: "h1", hostname: "shop.esempio.it", domain: "esempio.it", subdomain: "shop", redirectTo: null },
        { id: "h2", hostname: "esempio.it", domain: "esempio.it", subdomain: "", redirectTo: null },
        { id: "h3", hostname: "www.esempio.it", domain: "esempio.it", subdomain: "www", redirectTo: "h2" },
        { id: "h4", hostname: "app.203-0-113-7.sslip.io", domain: "203-0-113-7.sslip.io", subdomain: "app", redirectTo: null, instant: true },
      ],
      tasks: [task()],
      oneTime: [command()],
      ...overrides,
    });
    const project = (overrides) => pkg({ project: { ...pkg().project, ...overrides } });
    const problem = (p) => rules.movePackageProblem(p);
    const refused = (label, p, words) => {
      const said = problem(p);
      r.check(`refused: ${label}`, typeof said === "string" && (words === undefined || words.test(said)), String(said));
    };

    r.check("a package as a panel builds it is taken whole", problem(pkg()) === null, String(problem(pkg())));
    r.check("an upload with no repository, nothing pinned, a native runtime", problem(project({ source_url: null, runtime_type: "node", pinned_sha: "a".repeat(40) })) === null);

    // The slug: folders, container names, the repository's checkout here.
    refused("a slug that climbs out of the folders", pkg({ options: { slug: "../../etc" } }), /il nome interno «\.\.\/\.\.\/etc» non è valido/);
    refused("one with a slash", pkg({ options: { slug: "negozio/../x" } }));
    refused("an absolute path", pkg({ options: { slug: "/root" } }));
    refused("a dash first, which a command line reads as an option", pkg({ options: { slug: "-rf" } }));
    refused("capitals, which no slug of the panel has", pkg({ options: { slug: "Negozio" } }));
    refused("empty", pkg({ options: { slug: "" } }));
    refused("past 100 characters", pkg({ options: { slug: "a".repeat(101) } }));
    refused("the namespace of the panel's own containers", pkg({ options: { slug: "svc-postgres" } }), /riservato ai container del pannello/);
    refused("the slug it had over there, as well", project({ slug: "../negozio" }));

    // The volumes: `docker volume create` gets the name as an argument.
    refused(
      "a volume named like an option",
      pkg({ volumes: [{ name: "--driver=local", origin: "runpanel", composeVolume: null }] }),
      /il nome del volume «--driver=local» non è valido/
    );
    refused("a volume starting with a dash", pkg({ volumes: [{ name: "-v", origin: "runpanel", composeVolume: null }] }));
    refused("a volume with a slash", pkg({ volumes: [{ name: "data/../../x", origin: "runpanel", composeVolume: null }] }));
    refused("a volume that is not a name at all", pkg({ volumes: [{ name: 42, origin: "runpanel", composeVolume: null }] }));
    refused("a volume from nowhere", pkg({ volumes: [{ name: "data", origin: "host", composeVolume: null }] }));
    refused("a Compose name that is not one", pkg({ volumes: [{ name: "data", origin: "compose", composeVolume: "a b" }] }));
    r.check("a volume's name, as Docker makes them", rules.isVolumeName("negozio_db-data.1") && !rules.isVolumeName("-x") && !rules.isVolumeName(".x") && !rules.isVolumeName("a/b"));

    // The names: nginx's files, certificates, the DNS.
    const withHost = (host) => pkg({ hosts: [{ id: "h9", domain: "esempio.it", subdomain: "x", redirectTo: null, ...host }] });
    refused("a name with a path in it", withHost({ hostname: "x.esempio.it/../../etc" }), /il nome «x\.esempio\.it\/\.\.\/\.\.\/etc» non è valido/);
    refused("a name with a space and a directive after it", withHost({ hostname: "x.esempio.it; include /etc/passwd" }));
    refused("a wildcard", withHost({ hostname: "*.esempio.it" }));
    refused("capitals", withHost({ hostname: "X.Esempio.it" }));
    refused("a name with a newline", withHost({ hostname: "x.esempio.it\nserver_name evil" }));
    refused("a subdomain of two labels", withHost({ hostname: "a.b.esempio.it", subdomain: "a.b" }), /il sottodominio «a\.b» non è valido/);
    refused("a domain that is not one", withHost({ hostname: "x.esempio.it", domain: "esempio" }));
    refused("an id that is not one", withHost({ id: "../h", hostname: "x.esempio.it" }));
    refused("a redirect to an id that is not one", withHost({ hostname: "x.esempio.it", redirectTo: "h 1" }));

    // The tasks and the commands run once: the schemas of their own pages.
    refused("a task with only comments", pkg({ tasks: [task({ command: "# niente" })] }), /l'attività «Pulizia» non è valida: Il comando contiene solo commenti/);
    refused("a task with an empty command", pkg({ tasks: [task({ command: "" })] }));
    refused("a task with a schedule that is not one", pkg({ tasks: [task({ cron: "every day" })] }));
    refused("a task in a zone nobody knows", pkg({ tasks: [task({ timezone: "Europe/Atlantide" })] }));
    refused("a task that may run for a week", pkg({ tasks: [task({ timeout_sec: 7 * 86_400 })] }));
    refused("a task whose name is not text", pkg({ tasks: [task({ name: { evil: 1 } })] }), /un campo ha un valore che non può avere|non è valida/);
    refused("a task that does not say where it runs", pkg({ tasks: [task({ runs_in: "somewhere" })] }));
    refused("a task with an id that is not one", pkg({ tasks: [task({ id: "t 1" })] }));
    refused("more tasks than a project may have", pkg({ tasks: Array.from({ length: 51 }, (_, i) => task({ id: `t${i}` })) }), /più di 50 attività/);
    refused("a command run once at a moment no deploy has", pkg({ oneTime: [command({ phase: "whenever" })] }), /il comando da eseguire una volta «Migrazione» non è valido/);
    refused("an empty command run once", pkg({ oneTime: [command({ command: "   " })] }));
    refused("one with no place in the queue", pkg({ oneTime: [command({ position: -1 })] }));
    refused("one tied to a commit that is not one", pkg({ oneTime: [command({ commit_sha: "HEAD; rm -rf /" })] }));
    refused("more commands than the queue holds", pkg({ oneTime: Array.from({ length: 51 }, (_, i) => command({ id: `o${i}` })) }));

    // The project's row: what reaches git and the runtime.
    refused("a repository that is an option of git", project({ source_url: "--upload-pack=touch /tmp/x" }), /l'indirizzo del repository/);
    refused("one on the disk of this server", project({ source_url: "file:///root/.ssh" }));
    refused("a branch that is an option", project({ source_branch: "-x" }), /il ramo «-x» non è valido/);
    refused("a pin that is not a commit", project({ pinned_sha: "HEAD; rm -rf /" }));
    refused("a runtime the panel does not have", project({ runtime_type: "php" }));
    refused("an id that is not one", project({ id: "../p1" }));
    refused("a name too long", project({ name: "n".repeat(101) }));
    r.check(
      "and what it quotes is short and on one line",
      (problem(withHost({ hostname: `${"a".repeat(200)}\n.esempio.it` })) ?? "").length < 120 && !(problem(withHost({ hostname: "a\nb" })) ?? "\n").includes("\n")
    );

    const read = (...parts) => readFileSync(join(repoRoot, ...parts), "utf8");
    const packageTs = read("services", "project-move", "package.ts");
    const targetTs = read("services", "project-move", "target.ts");
    r.check("the package is held to them as it is read, and refused whole", /const problem = movePackageProblem\(read\);\s*if \(problem\) throw new Error\(`Pacchetto del trasloco rifiutato: \$\{problem\}`\);/.test(packageTs));
    r.check("a refusal is a 400 in words, before anything is made", targetTs.indexOf('"invalid_package"') > 0 && targetTs.indexOf('"invalid_package"') < targetTs.indexOf("await store.insertMove(move)"));
    r.check("docker reads a volume's name after --, never as an option", targetTs.includes('"volume", "create", ...labels, "--", volume.name') && targetTs.includes('"volume", "rm", "--", name'));
    r.check("tasks and commands go in column by column, nothing the package adds", !/\.\.\.task,|\.\.\.command,/.test(targetTs));
    r.check("a task stays approved for the host only for whoever may here", targetTs.includes("host_approved: mayHost && task.host_approved === 1 ? 1 : 0"));
  }

  // --- migration 074 -----------------------------------------------------------------------------------------------------------
  {
    const require = createRequire(join(repoRoot, "package.json"));
    const { Kysely, SqliteDialect } = require("kysely");
    const SQLite = require("better-sqlite3");
    const dir = join(repoRoot, "lib", "db", "migrations");
    const sqlite = new SQLite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    const m001 = await import(pathToFileURL(join(dir, "001-initial.ts")).href);
    const m074 = await import(pathToFileURL(join(dir, "074-project-moves.ts")).href);
    try {
      await m001.up(db);
      await m074.up(db);
      let again = true;
      try {
        await m074.up(db);
      } catch (err) {
        again = String(err);
      }
      r.check("migration 074 runs twice over the same store", again === true, String(again));
      const columns = sqlite.prepare("pragma table_info(projects)").all().map((c) => c.name);
      r.check("projects have move_id, nullable", columns.includes("move_id"));
      const now = new Date().toISOString();
      sqlite
        .prepare(
          "insert into projects (id, name, slug, source_type, source_branch, runtime_type, builder_config, status, auto_deploy, webhook_secret, created_at, updated_at) values ('p1', 'Shop', 'shop', 'upload', 'main', 'static', '{}', 'stopped', 0, 's', ?, ?)"
        )
        .run(now, now);
      r.check("a row from before is not moving", sqlite.prepare("select move_id from projects where id = 'p1'").get().move_id === null);
      const insert = sqlite.prepare(
        "insert into project_moves (id, direction, project_id, project_name, member_id, member_name, step, state, started_at, heartbeat_at, finished_at) values (?, 'out', 'p1', 'Shop', 'm2', 'or', 'prepare', ?, ?, ?, ?)"
      );
      insert.run("mv1", "running", now, now, null);
      let second = "accepted";
      try {
        insert.run("mv2", "running", now, now, null);
      } catch {
        second = "refused";
      }
      r.check("one move under way per project", second === "refused");
      sqlite.prepare("update project_moves set state = 'aborted', finished_at = ? where id = 'mv1'").run(now);
      insert.run("mv3", "running", now, now, null);
      r.check("a finished one does not count", sqlite.prepare("select count(*) as n from project_moves").get().n === 2);
      sqlite.prepare("delete from projects where id = 'p1'").run();
      r.check("no key on the project: the move outlives its row", sqlite.prepare("select count(*) as n from project_moves").get().n === 2);
    } finally {
      await db.destroy();
    }
  }

  return r.result();
}
