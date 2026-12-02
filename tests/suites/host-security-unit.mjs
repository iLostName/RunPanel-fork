import { createReporter } from "../harness.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The security check of the server, without a server (`lib/host-security.ts`):
 * every parser on sample texts — `sshd_config` with its `Include`s, a `Match`
 * block and cloud-init's file, `ss` with IPv4, IPv6, `*` and `[::]`,
 * `ufw.conf`, `apt-check`, `apt-get -s` of Debian and Ubuntu, `dnf
 * updateinfo`, `daemon.json` — then the verdicts, «non verificabile senza
 * root» included, and the invariants of the commands: never a firewall
 * `enable` before the allow of every SSH port and of the panel's port, never
 * `PasswordAuthentication no` without a key found, `reload` of sshd and never
 * `restart`, and no reboot the panel runs. Then migration 064, twice over one
 * store.
 */
export const meta = { name: "host-security-unit", needsDocker: false, drivers: [], standalone: true };

const HOUR = 3_600_000;

/** A reader over a map of files: text, or `null` for a file that is there and cannot be read. */
function reader(files) {
  return {
    read(path) {
      if (!(path in files)) return "missing";
      return files[path] === null ? "denied" : { text: files[path] };
    },
    list(dir) {
      const prefix = `${dir}/`;
      if (files[prefix] === null) return null;
      return Object.keys(files)
        .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/") && path !== prefix)
        .map((path) => path.slice(prefix.length));
    },
  };
}

const UBUNTU_MAIN = `# This is the sshd server system-wide configuration file.  See
# sshd_config(5) for more information.

Include /etc/ssh/sshd_config.d/*.conf

#Port 22
#PermitRootLogin prohibit-password
#PasswordAuthentication yes
KbdInteractiveAuthentication no
UsePAM yes
X11Forwarding yes
Subsystem	sftp	/usr/lib/openssh/sftp-server
`;

const v = (value, where = "test") => ({ value, where });

/** A server where everything is in order, as a check would have found it. */
function base(over = {}) {
  return {
    version: 1,
    checkedAt: "2026-11-25T10:00:00.000Z",
    durationMs: 1200,
    platform: "linux",
    containerised: false,
    root: true,
    distro: { id: "ubuntu", name: "Ubuntu 24.04 LTS", family: "debian" },
    ssh: {
      installed: true,
      source: "sshd-T",
      values: { permitrootlogin: v("prohibit-password"), passwordauthentication: v("no"), kbdinteractiveauthentication: v("no"), usepam: v("yes") },
      ports: [22],
      listening: [22],
      matchOverrides: [],
      unreadable: [],
      includesDropIns: true,
      dropIn: {},
      dropInWins: { root: true, password: true, both: true },
      keys: { found: true, where: ["/root/.ssh/authorized_keys"], unreadable: false },
      unit: "ssh",
    },
    listeners: [
      { proto: "tcp", address: "0.0.0.0", port: 22, scope: "any", process: "sshd" },
      { proto: "tcp", address: "0.0.0.0", port: 80, scope: "any", process: "nginx" },
      { proto: "tcp", address: "0.0.0.0", port: 443, scope: "any", process: "nginx" },
      { proto: "tcp", address: "127.0.0.1", port: 3000, scope: "loopback", process: "node" },
    ],
    panelPort: 3000,
    nginxReady: true,
    owners: [],
    firewall: {
      ufw: { installed: true, enabledAtBoot: true, active: true },
      firewalld: { installed: false, active: false },
      nftables: { active: false, inputFilter: false },
      iptables: { inputFilter: false, persistent: false },
    },
    updates: { tool: "apt-check", security: 0, total: 0, listsAgeDays: 1 },
    reboot: { required: false, since: null, packages: [] },
    fail2ban: { installed: true, active: true, jails: 1 },
    autoUpdates: { kind: "apt", installed: true, enabled: true, fixable: true, evidence: [] },
    http: { publicUrl: "https://panel.esempio.it", httpsName: "panel.esempio.it", publicAddresses: ["203.0.113.5"] },
    docker: {
      installed: true,
      execStartArgv: ["/usr/bin/dockerd", "-H", "fd://", "--containerd=/run/containerd/containerd.sock"],
      daemonHosts: [],
      daemonTls: false,
      socketMode: 0o660,
      projectsWithSocket: [],
    },
    dataPerms: {
      supported: true,
      entries: [
        { path: "/var/lib/runpanel", kind: "dir", mode: 0o700, want: 0o700 },
        { path: "/var/lib/runpanel/.secret", kind: "file", mode: 0o600, want: 0o600 },
      ],
    },
    ...over,
  };
}

const withSsh = (facts, ssh) => ({ ...facts, ssh: { ...facts.ssh, ...ssh, values: { ...facts.ssh.values, ...(ssh.values ?? {}) } } });
const commandsOf = (items) => items.flatMap((entry) => entry.commands?.lines ?? []);

/** Every allow before `enable`, `enable` last, and an allow for each SSH port and the panel's. */
function firewallSafe(command, sshPorts, panelPort) {
  const steps = command.split(" && \\\n");
  const enable = steps.findIndex((step) => /ufw --force enable|systemctl enable --now firewalld/.test(step));
  if (enable !== steps.length - 1) return false;
  return [...sshPorts, panelPort].every((port) => {
    const allow = steps.findIndex((step) => step.includes(`ufw allow ${port}/tcp`) || step.includes(`--add-port=${port}/tcp`));
    return allow >= 0 && allow < enable;
  });
}

export async function run({ repoRoot }) {
  const r = createReporter("host-security-unit");
  const h = await import(pathToFileURL(join(repoRoot, "lib", "host-security.ts")).href);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // --- os-release ----------------------------------------------------------------------------
  const ubuntu = h.parseOsRelease('NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n');
  r.check("Ubuntu is of the Debian family", ubuntu.family === "debian" && ubuntu.name === "Ubuntu 24.04.1 LTS", JSON.stringify(ubuntu));
  r.check("Rocky is of RHEL's", h.parseOsRelease('ID="rocky"\nID_LIKE="rhel centos fedora"\n').family === "rhel");
  r.check("Fedora too", h.parseOsRelease("ID=fedora\n").family === "rhel");
  r.check("Alpine is not recognised", h.parseOsRelease("ID=alpine\n").family === "other");

  // --- sshd_config -----------------------------------------------------------------------------
  {
    const files = {
      "/etc/ssh/sshd_config": UBUNTU_MAIN,
      "/etc/ssh/sshd_config.d/50-cloud-init.conf": "PasswordAuthentication yes\n",
    };
    const tree = h.readSshdConfig(reader(files));
    const eff = h.effectiveSshd(tree);
    r.check("cloud-init's file wins: the first value is the one", eff.values.passwordauthentication?.value === "yes" && eff.values.passwordauthentication.where === "/etc/ssh/sshd_config.d/50-cloud-init.conf:1", JSON.stringify(eff.values.passwordauthentication));
    r.check("a keyword nobody wrote takes OpenSSH's default", eff.values.permitrootlogin?.value === "prohibit-password" && eff.values.permitrootlogin.where === "predefinito");
    r.check("one written in the main file is read too", eff.values.kbdinteractiveauthentication?.value === "no" && eff.values.usepam?.value === "yes");
    r.check("Port defaults to 22", same(eff.ports, [22]), JSON.stringify(eff.ports));
    r.check("the main file includes the drop-in folder", tree.includesDropIns);

    const drop = h.sshDropInSettings({}, false, { root: false, password: true });
    r.check("our drop-in sorts before cloud-init's and decides", h.dropInDecides(reader(files), drop));
    const before = { ...files, "/etc/ssh/sshd_config.d/00-aaa.conf": "PasswordAuthentication yes\n" };
    r.check("a file before ours that sets it first: ours does not decide", !h.dropInDecides(reader(before), drop));
    const noInclude = { "/etc/ssh/sshd_config": "PasswordAuthentication yes\nUsePAM yes\n" };
    r.check("a main file without the Include: ours is never read", !h.dropInDecides(reader(noInclude), drop) && !h.readSshdConfig(reader(noInclude)).includesDropIns);
    const setFirst = { "/etc/ssh/sshd_config": "PasswordAuthentication yes\nInclude /etc/ssh/sshd_config.d/*.conf\n" };
    r.check("a value above the Include wins over any drop-in", !h.dropInDecides(reader(setFirst), drop));

    const denied = { ...files, "/etc/ssh/sshd_config.d/50-cloud-init.conf": null };
    const unknown = h.effectiveSshd(h.readSshdConfig(reader(denied)));
    r.check("a drop-in the panel cannot read: the password is not known, not «yes» by default", unknown.values.passwordauthentication === null, JSON.stringify(unknown.values.passwordauthentication));
    r.check("nor are the ports", unknown.ports === null);
    r.check("a value written before the unreadable file is still known", h.effectiveSshd(h.readSshdConfig(reader({ ...denied, "/etc/ssh/sshd_config": `UsePAM yes\n${UBUNTU_MAIN}` }))).values.usepam?.value === "yes");
    r.check("and it is listed as unreadable", h.readSshdConfig(reader(denied)).unreadable.includes("/etc/ssh/sshd_config.d/50-cloud-init.conf"));
    r.check("a folder that cannot be listed counts as unreadable", h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": UBUNTU_MAIN, "/etc/ssh/sshd_config.d/": null }))).values.passwordauthentication === null);

    const match = {
      "/etc/ssh/sshd_config": "PasswordAuthentication no\nPermitRootLogin no\nMatch User deploy\n  PasswordAuthentication yes\nMatch Address 10.0.0.0/8\n  PermitRootLogin yes\n",
    };
    const m = h.effectiveSshd(h.readSshdConfig(reader(match)));
    r.check("a Match block does not change the global value", m.values.passwordauthentication?.value === "no" && m.values.permitrootlogin?.value === "no");
    r.check("it is flagged", m.matchOverrides.length === 2 && m.matchOverrides[0].includes("Match User deploy"), JSON.stringify(m.matchOverrides));
    const all = h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": "PasswordAuthentication no\nMatch all\nPasswordAuthentication yes\n" })));
    r.check("Match all overrides it for everyone", all.values.passwordauthentication?.value === "yes");

    const scoped = {
      "/etc/ssh/sshd_config": "Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin no\n",
      "/etc/ssh/sshd_config.d/10-users.conf": "Match User x\nPermitRootLogin yes\n",
    };
    const s = h.effectiveSshd(h.readSshdConfig(reader(scoped)));
    r.check("a Match in an included file ends with that file", s.values.permitrootlogin?.value === "no" && s.matchOverrides.length === 1, JSON.stringify(s));

    const ports = h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": "Port 2222\nPort 22\nListenAddress 0.0.0.0:2200\nListenAddress [::]:2201\nListenAddress ::1\n" })));
    r.check("Port and ListenAddress add up", same(ports.ports, [22, 2200, 2201, 2222]), JSON.stringify(ports.ports));
    const legacy = h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": "ChallengeResponseAuthentication yes\nPasswordAuthentication=no\n" })));
    r.check("the old spelling and the `=` form", legacy.values.kbdinteractiveauthentication?.value === "yes" && legacy.values.passwordauthentication?.value === "no");
    const relative = h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": "Include extra.conf\n", "/etc/ssh/extra.conf": "PermitRootLogin yes\n" })));
    r.check("a relative Include is under /etc/ssh", relative.values.permitrootlogin?.value === "yes");
    const order = h.effectiveSshd(h.readSshdConfig(reader({ "/etc/ssh/sshd_config": "Include /etc/ssh/sshd_config.d/*.conf\n", "/etc/ssh/sshd_config.d/b.conf": "PermitRootLogin no\n", "/etc/ssh/sshd_config.d/a.conf": "PermitRootLogin yes\n" })));
    r.check("globs in lexical order", order.values.permitrootlogin?.value === "yes" && order.values.permitrootlogin.where.endsWith("a.conf:1"));

    const existing = h.existingDropIn(h.readSshdConfig(reader({ ...files, "/etc/ssh/sshd_config.d/00-runpanel.conf": "# RunPanel\nPermitRootLogin prohibit-password\n" })));
    const merged = h.sshDropInSettings(existing, true, { root: false, password: true });
    r.check("a new drop-in keeps what the last one fixed", merged.PermitRootLogin === "prohibit-password" && merged.PasswordAuthentication === "no" && merged.KbdInteractiveAuthentication === "no", JSON.stringify(merged));
    const odd = h.existingDropIn(h.readSshdConfig(reader({ ...files, "/etc/ssh/sshd_config.d/00-runpanel.conf": "PermitRootLogin $(touch /x)\n" })));
    r.check("a value that is not a plain word is never copied into a command", odd.PermitRootLogin === undefined, JSON.stringify(odd));
    const content = h.sshDropInContent(merged);
    r.check("and writes them in a fixed order", /PermitRootLogin prohibit-password\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n$/.test(content), content);
  }

  // --- sshd -T, keys, sudoers ---------------------------------------------------------------------
  {
    const t = h.parseSshdT("port 22\nport 2222\nlistenaddress [::]:22\nlistenaddress 0.0.0.0:22\npermitrootlogin without-password\npasswordauthentication yes\nkbdinteractiveauthentication no\nusepam yes\n");
    r.check("sshd -T: values and ports", t.values.permitrootlogin === "without-password" && t.values.passwordauthentication === "yes" && same(t.ports, [22, 2222]), JSON.stringify(t));
    r.check(
      "authorized_keys: keys with and without options, never comments",
      h.countAuthorizedKeys(`# my laptop\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKnown1234567890 me@laptop\nfrom="10.0.0.1",no-pty ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 ci\n\n`) === 2
    );
    r.check("an empty one has none", h.countAuthorizedKeys("\n# nothing here\n") === 0);
    const sudo = h.sudoUsers("root:x:0:\nsudo:x:27:alice\nwheel:x:10:bob\nadm:x:4:syslog,carol\n", "root:x:0:0:root:/root:/bin/bash\nalice:x:1000:1000::/home/alice:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\ncarol:x:1002:1002::/home/carol:/bin/bash\n");
    r.check("sudo and wheel members, never root's line", same(sudo.map((u) => u.user), ["alice", "bob"]), JSON.stringify(sudo));
    r.check(
      "AuthorizedKeysFile with %h and %u, relative to the home",
      same(h.authorizedKeysPaths(".ssh/authorized_keys /etc/ssh/keys/%u", "alice", "/home/alice"), ["/home/alice/.ssh/authorized_keys", "/etc/ssh/keys/alice"])
    );
  }

  // --- ss --------------------------------------------------------------------------------------------
  {
    const ss = h.parseSs(
      [
        'udp   UNCONN 0      0          127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=600,fd=13))',
        'udp   UNCONN 0      0       0.0.0.0%eth0:68            0.0.0.0:*    users:(("systemd-network",pid=580,fd=22))',
        'tcp   LISTEN 0      128            0.0.0.0:22            0.0.0.0:*    users:(("sshd",pid=901,fd=3))',
        'tcp   LISTEN 0      511                  *:3000                *:*    users:(("next-server (v1",pid=2001,fd=21))',
        'tcp   LISTEN 0      128               [::]:22               [::]:*    users:(("sshd",pid=901,fd=4))',
        "tcp   LISTEN 0      4096       203.0.113.5:8080          0.0.0.0:*",
        "tcp   LISTEN 0      511      [::ffff:127.0.0.1]:3001          *:*",
        "tcp   LISTEN 0      128                  :::2222               :::*",
        "tcp   LISTEN 0      128          10.0.0.4:9100           0.0.0.0:*",
        "garbage line",
      ].join("\n")
    );
    r.check("every listener read, garbage skipped", ss.length === 9, JSON.stringify(ss));
    r.check("loopback with an interface", ss[0].scope === "loopback" && ss[0].address === "127.0.0.53" && ss[0].proto === "udp");
    r.check("0.0.0.0 bound to a device is still every address", ss[1].scope === "any" && ss[1].port === 68);
    r.check("the process, from -p", ss[2].process === "sshd" && ss[3].process === "next-server (v1");
    r.check("* and [::] are every interface", ss[3].scope === "any" && ss[4].scope === "any" && ss[4].address === "::");
    r.check("a public address", ss[5].scope === "public" && ss[5].port === 8080);
    r.check("an IPv4-mapped loopback", ss[6].scope === "loopback");
    r.check("the old :::22", ss[7].scope === "any" && ss[7].port === 2222);
    r.check("a private address", ss[8].scope === "private");
    r.check("Tailscale's range is private", h.addressScope("100.101.102.103") === "private" && h.addressScope("fd7a:115c:a1e0::1") === "private");
  }

  // --- firewall, systemd, packages ---------------------------------------------------------------------
  r.check("ufw.conf", h.parseUfwConf("# /etc/ufw/ufw.conf\nENABLED=yes\nLOGLEVEL=low\n") === true && h.parseUfwConf("ENABLED=no\n") === false && h.parseUfwConf("") === null);
  r.check("ufw status", h.parseUfwStatus("Status: active\n\nTo Action From\n") === true && h.parseUfwStatus("Status: inactive") === false);
  {
    const debianSkeleton = "table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy accept;\n\t}\n\tchain forward {\n\t\ttype filter hook forward priority filter; policy accept;\n\t}\n}\n";
    const dockerOnly =
      'table ip filter {\n\tchain DOCKER {\n\t\tiifname != "docker0" oifname "docker0" tcp dport 5432 counter packets 0 bytes 0 accept\n\t}\n\tchain FORWARD {\n\t\ttype filter hook forward priority filter; policy drop;\n\t\tcounter packets 0 bytes 0 jump DOCKER-USER\n\t}\n}\n';
    const hardened = "table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n\t\tct state established,related accept\n\t\ttcp dport 22 accept\n\t}\n}\n";
    const firewalld = "table inet firewalld {\n\tchain filter_INPUT {\n\t\ttype filter hook input priority filter + 10; policy accept;\n\t\tjump filter_INPUT_ZONES\n\t\treject with icmpx admin-prohibited\n\t}\n}\n";
    r.check("Debian's accepting skeleton is not a firewall", !h.nftHasInputFilter(debianSkeleton));
    r.check("nor are Docker's chains", !h.nftHasInputFilter(dockerOnly));
    r.check("an input chain that drops is", h.nftHasInputFilter(hardened) && h.nftHasInputFilter(firewalld));
    r.check("iptables -S INPUT", !h.iptablesHasInputFilter("-P INPUT ACCEPT\n") && h.iptablesHasInputFilter("-P INPUT DROP\n") && h.iptablesHasInputFilter("-P INPUT ACCEPT\n-A INPUT -j REJECT --reject-with icmp-host-prohibited\n"));
  }
  {
    const units = h.parseSystemctlShow(
      "Id=ufw.service\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\n\nId=firewalld.service\nLoadState=not-found\nActiveState=inactive\nUnitFileState=\n\nId=fail2ban.service\nLoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"
    );
    r.check("systemctl show, one block per unit", units.get("ufw.service")?.active === true && units.get("firewalld.service")?.loaded === false && units.get("fail2ban.service")?.enabled === false && units.get("fail2ban.service")?.loaded === true);
    const dpkg = h.parseDpkgStatus("fail2ban install ok installed\nunattended-upgrades deinstall ok config-files\n");
    r.check("dpkg: installed, and removed with its config left", dpkg.get("fail2ban") === true && dpkg.get("unattended-upgrades") === false);
    const rpm = h.parseRpmQuery("fail2ban-1.0.2-7.el9.noarch\npackage dnf-automatic is not installed\n", ["fail2ban", "dnf-automatic"]);
    r.check("rpm -q", rpm.get("fail2ban") === true && rpm.get("dnf-automatic") === false);
    r.check("a package whose name starts the same is not it", h.parseRpmQuery("fail2ban-server-1.0.2-7.el9.noarch\n", ["fail2ban"]).get("fail2ban") === false);
  }

  // --- updates ---------------------------------------------------------------------------------------------
  r.check("apt-check on stderr", same(h.parseAptCheck("12;5"), { total: 12, security: 5 }) && h.parseAptCheck("") === null);
  {
    const debian = [
      "NOTE: This is only a simulation!",
      "Reading package lists...",
      "3 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
      "Inst libssl3 [3.0.11-1~deb12u1] (3.0.11-1~deb12u2 Debian-Security:12/stable-security [amd64])",
      "Inst openssl [3.0.11-1~deb12u1] (3.0.11-1~deb12u2 Debian-Security:12/stable-security [amd64])",
      "Inst tzdata [2024a-0+deb12u1] (2025b-0+deb12u1 Debian:12.11/stable-updates [all])",
      "Conf libssl3 (3.0.11-1~deb12u2 Debian-Security:12/stable-security [amd64])",
    ].join("\n");
    r.check("apt-get -s on Debian", same(h.parseAptSimulation(debian), { total: 3, security: 2 }), JSON.stringify(h.parseAptSimulation(debian)));
    const ubuntuSim = [
      "Inst libssl3t64 [3.0.13-0ubuntu3.1] (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])",
      "Inst curl [8.5.0-2ubuntu10.1] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates [amd64])",
    ].join("\n");
    r.check("apt-get -s on Ubuntu", same(h.parseAptSimulation(ubuntuSim), { total: 2, security: 1 }));
    const dnf4 = "RHSA-2024:4211 Important/Sec. openssl-1:3.0.7-27.el9.x86_64\nRHSA-2024:4211 Important/Sec. openssl-libs-1:3.0.7-27.el9.x86_64\nRHSA-2024:3501 Moderate/Sec.  kernel-5.14.0-427.22.1.el9_4.x86_64\nRHSA-2024:3501 Moderate/Sec.  kernel-5.14.0-427.22.1.el9_4.x86_64\n";
    r.check("dnf updateinfo, dnf 4: each package once", h.parseDnfUpdateinfo(dnf4) === 3);
    const dnf5 = "Name                     Type     Severity     Package              Issued\nFEDORA-2024-1a2b3c4d5e security Moderate     curl-8.6.0-8.fc40.x86_64 2024-05-10 01:02:03\nFEDORA-2024-9f8e7d6c5b security Important    glibc-2.39-13.fc40.x86_64 2024-05-12 02:03:04\nFEDORA-2024-aaaa bugfix None vim-9.1-1.fc40.x86_64 2024-05-12 02:03:04\n";
    r.check("dnf 5", h.parseDnfUpdateinfo(dnf5) === 2);
  }
  {
    const on = h.aptAutoUpgrades([
      { name: "10periodic", text: 'APT::Periodic::Update-Package-Lists "0";\n' },
      { name: "20auto-upgrades", text: 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' },
    ]);
    r.check("apt.conf.d: the later file wins", on.enabled && on.fixable, JSON.stringify(on));
    const off = h.aptAutoUpgrades([{ name: "20auto-upgrades", text: 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "0";\n' }]);
    r.check("switched off, and the fix would turn them on", !off.enabled && off.fixable);
    const overridden = h.aptAutoUpgrades([{ name: "99-mine", text: 'APT::Periodic::Unattended-Upgrade "0";\n' }]);
    r.check("a file after 20auto-upgrades that turns them off: the fix would not work", !overridden.enabled && !overridden.fixable);
    r.check("apt reads plain names, not backups", h.aptConfName("20auto-upgrades") && !h.aptConfName("20auto-upgrades.dpkg-old") && !h.aptConfName("x~"));
    r.check("the fix never reboots", !/Automatic-Reboot|reboot/i.test(h.AUTO_UPGRADES_CONTENT));
    r.check("dnf automatic.conf", h.dnfAutomaticApplies("[commands]\nupgrade_type = default\napply_updates = yes\n") && !h.dnfAutomaticApplies("[commands]\napply_updates = no\n") && !h.dnfAutomaticApplies("[emitters]\napply_updates = yes\n"));
    r.check("fail2ban jails", h.parseFail2banJails("Status\n|- Number of jail:\t1\n`- Jail list:\tsshd\n") === 1);
  }

  // --- Docker --------------------------------------------------------------------------------------------------
  {
    const show = "ExecStart={ path=/usr/bin/dockerd ; argv[]=/usr/bin/dockerd -H fd:// -H tcp://0.0.0.0:2375 --containerd=/run/containerd/containerd.sock ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }";
    const argv = h.parseExecStart(show);
    r.check("ExecStart's argv", same(argv, ["/usr/bin/dockerd", "-H", "fd://", "-H", "tcp://0.0.0.0:2375", "--containerd=/run/containerd/containerd.sock"]), JSON.stringify(argv));
    r.check("its hosts, in every spelling", same(h.dockerHostsFromArgv(["dockerd", "-H", "fd://", "--host=tcp://:2376", "-Htcp://127.0.0.1:2375"]), ["fd://", "tcp://:2376", "tcp://127.0.0.1:2375"]));
    r.check("tcp on every interface is exposed, on loopback it is not", h.exposedDockerHost("tcp://0.0.0.0:2375")?.port === 2375 && h.exposedDockerHost("tcp://:2376")?.port === 2376 && h.exposedDockerHost("tcp://127.0.0.1:2375") === null && h.exposedDockerHost("unix:///var/run/docker.sock") === null);
    r.check("the override keeps fd:// and drops the open tcp", h.execStartWithoutTcp(argv) === "/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock");
    r.check("a loopback tcp stays", h.execStartWithoutTcp(["dockerd", "-H", "fd://", "-H", "tcp://127.0.0.1:2375", "-H", "tcp://0.0.0.0:2375"]) === "dockerd -H fd:// -H tcp://127.0.0.1:2375");
    r.check("no host left: no override, a person decides", h.execStartWithoutTcp(["dockerd", "-H", "tcp://0.0.0.0:2375"]) === null);
    r.check("an argument with a quote: no override", h.execStartWithoutTcp(["dockerd", "-H", "fd://", "--label=a'b"]) === null);
    const daemon = h.parseDaemonJson('{"hosts": ["unix:///var/run/docker.sock", "tcp://0.0.0.0:2375"], "log-driver": "json-file"}');
    r.check("daemon.json", same(daemon, { hosts: ["unix:///var/run/docker.sock", "tcp://0.0.0.0:2375"], tls: false }) && h.parseDaemonJson("{not json") === null);
    r.check("a project's contract mounting the socket", h.mountsDockerSocket(["/var/run/docker.sock:/var/run/docker.sock:ro"]) && h.mountsDockerSocket(["/run/docker.sock:/x"]) && !h.mountsDockerSocket(["/srv/data:/data"]));
  }

  // --- verdicts -----------------------------------------------------------------------------------------------
  const clean = h.evaluateSecurity(base());
  r.check("a server in order: every check green", clean.items.every((entry) => entry.state === "ok"), JSON.stringify(clean.items.filter((entry) => entry.state !== "ok").map((entry) => `${entry.check}: ${entry.text}`)));
  r.check("eleven checks, nothing to fix", clean.counts.checks === 11 && clean.counts.toFix === 0 && clean.counts.unverifiable === 0);
  r.check("each check has at least one item", h.SECURITY_CHECKS.every((check) => clean.items.some((entry) => entry.check === check)));

  {
    const facts = withSsh(base(), { values: { passwordauthentication: v("yes", "/etc/ssh/sshd_config.d/50-cloud-init.conf:1") } });
    const report = h.evaluateSecurity(facts);
    const password = report.items.find((entry) => entry.check === "ssh-password");
    r.check("«SSH accetta la password.»", password?.state === "issue" && password.text === "SSH accetta la password." && password.why?.startsWith("Chi la indovina entra."), JSON.stringify(password));
    const lines = password?.commands?.lines ?? [];
    r.check("its commands write the drop-in and reload, never restart", lines[0]?.includes("/etc/ssh/sshd_config.d/00-runpanel.conf") && lines[0].includes("PasswordAuthentication no") && /sshd -t && sudo systemctl reload ssh \|\| sudo rm -f/.test(lines[1] ?? "") && !lines.some((line) => /restart/.test(line)), JSON.stringify(lines));
    r.check("with the warning about the second terminal", password?.commands?.warning === "Prima entra con la chiave da un secondo terminale, e non chiudere questo.");
    r.check("the evidence says where it is set", password?.evidence.some((line) => line.includes("50-cloud-init.conf:1")));
    r.check("RHEL reloads sshd", h.sshCommands("sshd", "x\n")[1].includes("systemctl reload sshd"));

    const noKey = h.evaluateSecurity(withSsh(facts, { keys: { found: false, where: [], unreadable: true } }));
    const noKeyPassword = noKey.items.find((entry) => entry.check === "ssh-password");
    r.check("no key found: no command at all, and why", noKeyPassword?.commands === null && /ssh-copy-id/.test(noKeyPassword?.why ?? ""), JSON.stringify(noKeyPassword));
    r.check("never PasswordAuthentication no without a key, anywhere", !commandsOf(noKey.items).some((line) => /PasswordAuthentication no/.test(line)));

    const both = h.evaluateSecurity(withSsh(facts, { values: { permitrootlogin: v("yes") } }));
    const root = both.items.find((entry) => entry.check === "ssh-root");
    r.check("root with the password is red", root?.tone === "danger" && root.text === "SSH lascia entrare root con la password.");
    r.check("one file fixes both, never «no» for root", root?.commands?.lines[0]?.includes("PermitRootLogin prohibit-password") && root.commands.lines[0].includes("PasswordAuthentication no") && !/PermitRootLogin no/.test(root.commands.lines[0]));
    const acceptedRoot = h.evaluateSecurity(withSsh(facts, { values: { permitrootlogin: v("yes") } }), { acks: [{ id: "a1", check: "ssh-root", subject: "", note: "console only", by: "owner@x", at: "2026-11-25T10:00:00Z" }] });
    const pwOnly = acceptedRoot.items.find((entry) => entry.check === "ssh-password");
    r.check("a root risk accepted stays out of the file", pwOnly?.commands?.lines[0]?.includes("PasswordAuthentication no") && !pwOnly.commands.lines[0].includes("PermitRootLogin"));
    r.check("and leaves the count", acceptedRoot.counts.accepted === 1 && acceptedRoot.items.find((entry) => entry.check === "ssh-root")?.accepted?.note === "console only");

    const noInclude = h.evaluateSecurity(withSsh(facts, { includesDropIns: false, dropInWins: { root: false, password: false, both: false } }));
    const manual = noInclude.items.find((entry) => entry.check === "ssh-password");
    r.check("no sshd_config.d: only instructions", manual?.commands === null && /non legge la cartella sshd_config\.d/.test(manual?.why ?? ""), JSON.stringify(manual?.why));

    const pam = h.evaluateSecurity(withSsh(base(), { values: { kbdinteractiveauthentication: v("yes") } }));
    const pamItem = pam.items.find((entry) => entry.check === "ssh-password");
    r.check("keyboard-interactive through PAM still asks a password", pamItem?.state === "issue" && pamItem.commands?.lines[0]?.includes("KbdInteractiveAuthentication no"));
  }

  {
    // Without root: what only root can read is never green.
    const noRoot = h.evaluateSecurity(
      withSsh(
        {
          ...base({ root: false }),
          distro: { id: "rocky", name: "Rocky Linux 9", family: "rhel" },
          updates: { tool: "dnf", security: null, total: null, listsAgeDays: null },
          reboot: { required: null, since: null, packages: [] },
          firewall: { ufw: { installed: false, enabledAtBoot: null, active: null }, firewalld: { installed: true, active: false }, nftables: { active: true, inputFilter: null }, iptables: { inputFilter: null, persistent: false } },
        },
        { source: "files", values: { permitrootlogin: null, passwordauthentication: null, kbdinteractiveauthentication: null, usepam: null }, ports: null, unreadable: ["/etc/ssh/sshd_config"] }
      )
    );
    const neutral = ["ssh-root", "ssh-password", "firewall", "updates", "reboot"].map((check) => noRoot.items.find((entry) => entry.check === check));
    r.check(
      "without root: «non verificabile», neutral, never green",
      neutral.every((entry) => entry?.state === "unverifiable" && entry.tone === "neutral"),
      JSON.stringify(neutral.map((entry) => `${entry?.check} ${entry?.state} ${entry?.text}`))
    );
    r.check("and the texts say why", neutral.filter((entry) => /senza root/.test(entry?.text ?? "")).length >= 3);
    r.check("they are counted", noRoot.counts.unverifiable >= 5);
  }

  // --- the firewall -------------------------------------------------------------------------------------------
  {
    const off = { ufw: { installed: true, enabledAtBoot: false, active: false }, firewalld: { installed: false, active: false }, nftables: { active: false, inputFilter: false }, iptables: { inputFilter: false, persistent: false } };
    const facts = withSsh(base({ firewall: off, panelPort: 8443 }), { ports: [2222], listening: [2222] });
    const item = h.evaluateSecurity(facts).items.find((entry) => entry.check === "firewall");
    const command = item?.commands?.lines[0] ?? "";
    r.check("the firewall off is said", item?.state === "issue" && item.text === "Il firewall è spento.");
    r.check("allows for SSH and the panel, then enable, last", firewallSafe(command, [2222], 8443), command);
    // 22 too: sshd still listens there, whatever the file says now.
    const steps = command.split(" && \\\n");
    r.check("SSH's allows come first, the one sshd still listens on included", steps[0].includes("ufw allow 22/tcp comment 'SSH'") && steps[1].includes("ufw allow 2222/tcp comment 'SSH'"), command);
    r.check("80 and 443 when nginx serves names", command.includes("ufw allow 80/tcp") && command.includes("ufw allow 443/tcp"));
    r.check("with the warning to keep this session", /secondo terminale/.test(item?.commands?.warning ?? ""));

    const unknownPort = h.evaluateSecurity(withSsh(base({ firewall: off }), { ports: null }));
    const unknownItem = unknownPort.items.find((entry) => entry.check === "firewall");
    r.check("SSH's port unknown: no command, only «Prima scopri su che porta ascolta SSH»", unknownItem?.commands === null && /Prima scopri su che porta ascolta SSH/.test(unknownItem?.why ?? ""));

    const rhel = h.evaluateSecurity({ ...facts, distro: { id: "rocky", name: "Rocky", family: "rhel" }, firewall: { ...off, ufw: { installed: false, enabledAtBoot: null, active: null } } });
    const rhelCommand = rhel.items.find((entry) => entry.check === "firewall")?.commands?.lines[0] ?? "";
    r.check("RHEL: firewalld's ports added offline, then enable", firewallSafe(rhelCommand, [2222], 8443) && rhelCommand.startsWith("sudo dnf install -y firewalld"), rhelCommand);

    const gated = base({
      firewall: off,
      owners: [
        { port: 4000, kind: "project", name: "Shop'; rm -rf /", id: "p1", restricted: false, running: true, docker: false, dbType: null },
        { port: 5433, kind: "service", name: "db", id: "s1", restricted: true, running: true, docker: true, dbType: "postgresql" },
        { port: 5434, kind: "service", name: "open-db", id: "s2", restricted: false, running: true, docker: true, dbType: "postgresql" },
      ],
      listeners: [...base().listeners, { proto: "tcp", address: "0.0.0.0", port: 4000, scope: "any", process: null }],
    });
    const gatedCommand = h.evaluateSecurity(gated).items.find((entry) => entry.check === "firewall")?.commands?.lines[0] ?? "";
    r.check("a project's open port and an access rule's gate stay open; an open database is not opened", gatedCommand.includes("allow 4000/tcp") && gatedCommand.includes("allow 5433/tcp") && !gatedCommand.includes("5434"), gatedCommand);
    r.check("a name never reaches the shell as it is", !gatedCommand.includes("'; rm") && gatedCommand.includes("comment 'Shop rm -rf'"), gatedCommand);

    // The invariant over every combination the builders take.
    let combos = 0;
    let unsafe = [];
    for (const family of ["debian", "rhel"]) {
      for (const sshPorts of [[22], [2222], [22, 2222], [22, 8022]]) {
        for (const panelPort of [3000, 8443, 22]) {
          for (const installed of [true, false]) {
            const f = withSsh(base({ firewall: { ...off, ufw: { ...off.ufw, installed }, firewalld: { installed, active: false } }, panelPort, distro: { id: family, name: family, family } }), { ports: sshPorts, listening: [] });
            for (const entry of h.evaluateSecurity(f).items) {
              for (const line of entry.commands?.lines ?? []) {
                combos++;
                const enables = /ufw --force enable|systemctl enable --now firewalld/.test(line);
                if (enables && (entry.check !== "firewall" || !firewallSafe(line, sshPorts, panelPort))) unsafe.push(`${family} ${sshPorts} ${panelPort}: ${line}`);
              }
            }
          }
        }
      }
    }
    r.check("never an enable before the allow of every SSH port and the panel's", combos > 0 && unsafe.length === 0, unsafe.slice(0, 2).join(" | "));
  }

  // --- ports ---------------------------------------------------------------------------------------------------
  {
    const facts = base({
      owners: [
        { port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: true, docker: true, dbType: "postgresql" },
        { port: 6380, kind: "service", name: "cache", id: "s2", restricted: true, running: true, docker: true, dbType: "redis" },
        { port: 3005, kind: "project-internal", name: "api", id: "p2", restricted: true, running: true, docker: false, dbType: null },
      ],
      listeners: [
        ...base().listeners,
        { proto: "tcp", address: "0.0.0.0", port: 5432, scope: "any", process: "docker-proxy" },
        { proto: "tcp", address: "::", port: 5432, scope: "any", process: "docker-proxy" },
        { proto: "tcp", address: "0.0.0.0", port: 6380, scope: "any", process: "node" },
        { proto: "tcp", address: "0.0.0.0", port: 6379, scope: "any", process: "redis-server" },
        { proto: "tcp", address: "0.0.0.0", port: 9999, scope: "any", process: null },
        { proto: "tcp", address: "0.0.0.0", port: 3005, scope: "any", process: "node" },
        { proto: "udp", address: "0.0.0.0", port: 68, scope: "any", process: null },
        { proto: "tcp", address: "127.0.0.1", port: 11211, scope: "loopback", process: "memcached" },
        { proto: "tcp", address: "10.0.0.4", port: 9100, scope: "private", process: null },
      ],
    });
    const ports = h.evaluateSecurity(facts).items.filter((entry) => entry.check === "ports");
    const by = (subject) => ports.find((entry) => entry.subject === subject);
    r.check("«Il database «shop-db» risponde sulla porta 5432 da Internet.»", by("tcp/5432")?.tone === "danger" && by("tcp/5432")?.text === "Il database «shop-db» risponde sulla porta 5432 da Internet." && by("tcp/5432")?.href === "/services/s1?tab=settings", JSON.stringify(by("tcp/5432")));
    r.check("said once for IPv4 and IPv6 together", ports.filter((entry) => entry.subject === "tcp/5432").length === 1);
    r.check("the text says Docker goes around the firewall", /Docker apre la porta anche se il firewall la chiude/.test(by("tcp/5432")?.why ?? ""));
    r.check("a database behind the access rules is expected", !by("tcp/6380"));
    r.check("a database the panel does not know, open to everyone: red too", by("tcp/6379")?.tone === "danger" && /Redis/.test(by("tcp/6379")?.text ?? ""));
    r.check("an unknown port: amber", by("tcp/9999")?.tone === "warn");
    r.check("a project's internal port open to everyone: amber", by("tcp/3005")?.tone === "warn" && /porta interna/.test(by("tcp/3005")?.text ?? ""));
    r.check("DHCP, loopback and private addresses say nothing", !by("udp/68") && !by("tcp/11211") && !by("tcp/9100"));
    const caddy = h.evaluateSecurity(
      base({
        nginxReady: false,
        listeners: [
          { proto: "tcp", address: "0.0.0.0", port: 22, scope: "any", process: "sshd" },
          { proto: "tcp", address: "0.0.0.0", port: 80, scope: "any", process: "caddy" },
          { proto: "tcp", address: "::", port: 443, scope: "any", process: null },
        ],
      })
    ).items.filter((entry) => entry.check === "ports");
    r.check("80 and 443 are a web server's even without the panel's nginx: not amber", caddy.length === 1 && caddy[0].state === "ok", JSON.stringify(caddy));
    r.check(
      "and the proof says so in one plain line",
      caddy[0]?.evidence.filter((line) => /server web che non è il nginx del pannello/.test(line)).length === 1 && caddy[0].evidence.includes("Porte 80 e 443: un server web che non è il nginx del pannello."),
      JSON.stringify(caddy[0]?.evidence)
    );
    r.check("with the panel's nginx, no such line", !clean.items.find((entry) => entry.check === "ports")?.evidence.some((line) => /non è il nginx del pannello/.test(line)));
    const hidden = h.evaluateSecurity(base({ owners: [{ port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: true, docker: true, dbType: "postgresql" }] }));
    r.check("an open database Docker publishes without its proxy is said even when ss does not see it", hidden.items.some((entry) => entry.subject === "tcp/5432" && entry.tone === "danger"));
    const stopped = h.evaluateSecurity(base({ owners: [{ port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: false, docker: true, dbType: "postgresql" }] }));
    r.check("a stopped one is not", !stopped.items.some((entry) => entry.subject === "tcp/5432"));
    const redisProject = base({
      owners: [{ port: 6379, kind: "project", name: "cache", id: "p3", restricted: false, running: true, docker: true, dbType: null }],
      listeners: [...base().listeners, { proto: "tcp", address: "0.0.0.0", port: 6379, scope: "any", process: "docker-proxy" }],
      firewall: { ufw: { installed: true, enabledAtBoot: false, active: false }, firewalld: { installed: false, active: false }, nftables: { active: false, inputFilter: false }, iptables: { inputFilter: false, persistent: false } },
    });
    const redisReport = h.evaluateSecurity(redisProject);
    r.check("a project on a database's port, open to everyone: red, by name", redisReport.items.find((entry) => entry.subject === "tcp/6379")?.tone === "danger" && /«cache»/.test(redisReport.items.find((entry) => entry.subject === "tcp/6379")?.text ?? ""));
    r.check("and the firewall's commands never open it", !(redisReport.items.find((entry) => entry.check === "firewall")?.commands?.lines[0] ?? "").includes("6379"));
    const accepted = h.evaluateSecurity(facts, { acks: [{ id: "a1", check: "ports", subject: "tcp/9999", note: "VPN", by: null, at: "2026-11-25T10:00:00Z" }] });
    r.check("an accepted port stays visible and leaves the count", accepted.items.find((entry) => entry.subject === "tcp/9999")?.accepted?.id === "a1" && accepted.counts.toFix === h.evaluateSecurity(facts).counts.toFix - 1);
    r.check("without ss and nothing known: not verifiable", h.evaluateSecurity(base({ listeners: null })).items.find((entry) => entry.check === "ports")?.state === "unverifiable");
  }

  // --- updates, reboot, fail2ban, automatic updates ---------------------------------------------------------------
  {
    const updates = h.evaluateSecurity(base({ updates: { tool: "apt-check", security: 12, total: 30, listsAgeDays: 1 } })).items.find((entry) => entry.check === "updates");
    r.check("«Ci sono 12 aggiornamenti di sicurezza da installare.»", updates?.text === "Ci sono 12 aggiornamenti di sicurezza da installare." && updates.commands?.lines[0] === "sudo apt-get update && sudo apt-get upgrade" && /Docker può riavviarsi/.test(updates.commands?.warning ?? ""));
    const old = h.evaluateSecurity(base({ updates: { tool: "apt-get", security: 0, total: 0, listsAgeDays: 40 } })).items.find((entry) => entry.check === "updates");
    r.check("lists a month old are not a green", old?.state === "issue" && /40 giorni/.test(old.text));

    const reboot = h.evaluateSecurity(base({ reboot: { required: true, since: "2026-11-20T08:00:00Z", packages: ["linux-image-6.8.0-49-generic"] } }), { timeZone: "Europe/Rome" }).items.find((entry) => entry.check === "reboot");
    r.check("«Il server va riavviato dal 20 novembre per finire un aggiornamento.»", reboot?.text === "Il server va riavviato dal 20 novembre per finire un aggiornamento.", reboot?.text);
    r.check("a reboot is a command to paste and a link to Avvio automatico, never a button", reboot?.fix === null && same(reboot?.commands?.lines, ["sudo reboot"]) && reboot?.href === "/autostart");
    r.check("no one-click fix is a reboot", !h.SECURITY_FIXES.includes("reboot") && h.SECURITY_FIXES.length === 3);

    const f2b = (over, root = true) => h.evaluateSecurity(base({ root, fail2ban: over })).items.find((entry) => entry.check === "fail2ban");
    r.check("fail2ban installed and off: Accendi, with root", f2b({ installed: true, active: false, jails: null })?.fix?.id === "fail2ban");
    r.check("without root, only the command", f2b({ installed: true, active: false, jails: null }, false)?.fix === null && f2b({ installed: true, active: false, jails: null }, false)?.commands?.lines[0] === "sudo systemctl enable --now fail2ban");
    r.check("on with no jail is not a green", f2b({ installed: true, active: true, jails: 0 })?.state === "issue");
    r.check("not installed with keys only: nothing to fix", f2b({ installed: false, active: false, jails: null })?.state === "info");
    const withPassword = h.evaluateSecurity(withSsh(base({ fail2ban: { installed: false, active: false, jails: null } }), { values: { passwordauthentication: v("yes") } })).items.find((entry) => entry.check === "fail2ban");
    r.check("not installed while SSH takes passwords: amber", withPassword?.state === "issue");

    const auto = (over, root = true) => h.evaluateSecurity(base({ root, autoUpdates: { kind: "apt", installed: true, enabled: false, fixable: true, evidence: [], ...over } })).items.find((entry) => entry.check === "auto-updates");
    r.check("automatic updates off: Accendi, with root", auto({})?.fix?.id === "auto-updates" && /Nessun riavvio automatico/.test(auto({})?.fix?.confirm ?? ""));
    r.check("not when a later file would switch them off again", auto({ fixable: false })?.fix === null);
    r.check("nor with the package missing", auto({ installed: false })?.fix === null && auto({ installed: false })?.commands?.lines[0] === "sudo apt-get install -y unattended-upgrades");
    const dnf = h.evaluateSecurity(base({ distro: { id: "rocky", name: "Rocky", family: "rhel" }, autoUpdates: { kind: "dnf", installed: true, enabled: false, fixable: true, evidence: [] } })).items.find((entry) => entry.check === "auto-updates");
    r.check("dnf: the install timer", dnf?.fix?.id === "auto-updates" && dnf.commands?.lines[0] === "sudo systemctl enable --now dnf-automatic-install.timer");
  }

  // --- http ---------------------------------------------------------------------------------------------------------
  {
    const exposed = [...base().listeners.filter((l) => l.port !== 3000), { proto: "tcp", address: "::", port: 3000, scope: "any", process: "node" }];
    const httpOf = (facts, request) => h.evaluateSecurity(facts, { request }).items.find((entry) => entry.check === "http");
    const plain = httpOf(base({ http: { publicUrl: "http://203.0.113.5:3000", httpsName: null, publicAddresses: ["203.0.113.5"] } }));
    r.check("a public address in http", plain?.state === "issue" && /indirizzo pubblico del pannello è in http/.test(plain.text) && plain.href === "/settings");
    const tailnet = httpOf(base({ http: { publicUrl: "http://100.101.1.2:3000", httpsName: null, publicAddresses: [] } }));
    r.check("http on a Tailscale address is fine", tailnet?.state === "ok");
    const direct = httpOf(base({ listeners: exposed }), { insecure: false, clientIp: "198.51.100.7" });
    r.check("the direct port open beside the HTTPS name", direct?.state === "issue" && direct.text === "Il pannello risponde anche in chiaro, su http://203.0.113.5:3000.");
    const rule = direct?.commands?.lines[0] ?? "";
    r.check("the rule keeps it for the caller's address: allow first, then the general rule goes", rule.indexOf("allow from 198.51.100.7 to any port 3000") >= 0 && rule.indexOf("allow from") < rule.indexOf("delete allow 3000/tcp"), rule);
    const forged = httpOf(base({ listeners: exposed }), { insecure: false, clientIp: "1.2.3.4; rm -rf /" });
    r.check("an address that is not one never reaches the command", (forged?.commands?.lines[0] ?? "").includes("TUO_IP") && !(forged?.commands?.lines[0] ?? "").includes("rm -rf"));
    const request = httpOf(base(), { insecure: true, clientIp: null });
    r.check("this very request came in clear from outside", request?.state === "issue" && /Stai usando il pannello in chiaro/.test(request.text));
  }

  // --- Docker -----------------------------------------------------------------------------------------------------
  {
    const facts = base({
      docker: {
        installed: true,
        execStartArgv: ["/usr/bin/dockerd", "-H", "fd://", "-H", "tcp://0.0.0.0:2375"],
        daemonHosts: [],
        daemonTls: false,
        socketMode: 0o666,
        projectsWithSocket: [{ id: "p9", name: "portainer" }],
      },
      listeners: [...base().listeners, { proto: "tcp", address: "::", port: 2375, scope: "any", process: "dockerd" }],
    });
    const docker = h.evaluateSecurity(facts).items.filter((entry) => entry.check === "docker");
    const tcp = docker.find((entry) => entry.subject === "tcp");
    r.check("Docker on TCP without TLS: red", tcp?.tone === "danger" && /2375 senza password/.test(tcp.text));
    r.check("its override of systemd, without the open tcp", tcp?.commands?.lines.some((line) => line.includes("ExecStart=\nExecStart=/usr/bin/dockerd -H fd://")) && !tcp.commands.lines.some((line) => /ExecStart=.*tcp:\/\/0\.0\.0\.0/.test(line)));
    r.check("the socket writable by everyone: red", docker.find((entry) => entry.subject === "socket")?.tone === "danger");
    r.check("a project mounting the socket, by name", docker.find((entry) => entry.subject === "project:p9")?.text === "«portainer» monta il socket di Docker: chi controlla l'app comanda il server.");
    r.check("the ports check leaves 2375 to Docker's", !h.evaluateSecurity(facts).items.some((entry) => entry.check === "ports" && entry.subject === "tcp/2375"));
    const tls = h.evaluateSecurity(base({ docker: { ...facts.docker, execStartArgv: ["dockerd", "-H", "fd://", "-H", "tcp://0.0.0.0:2376", "--tlsverify"], socketMode: 0o660, projectsWithSocket: [] }, listeners: base().listeners }));
    r.check("2376 with TLS: amber", tls.items.find((entry) => entry.check === "docker")?.tone === "warn");
    const json = h.evaluateSecurity(base({ docker: { ...facts.docker, execStartArgv: ["dockerd", "-H", "fd://"], daemonHosts: ["tcp://0.0.0.0:2375"], socketMode: 0o660, projectsWithSocket: [] }, listeners: base().listeners }));
    const jsonItem = json.items.find((entry) => entry.check === "docker");
    r.check("tcp in daemon.json: named, never rewritten", jsonItem?.tone === "danger" && /daemon\.json/.test(jsonItem.why ?? "") && jsonItem.commands === null);
  }

  // --- the data folder --------------------------------------------------------------------------------------------------
  {
    const loose = base({ dataPerms: { supported: true, entries: [{ path: "/var/lib/runpanel", kind: "dir", mode: 0o755, want: 0o700 }, { path: "/var/lib/run panel/runpanel.db", kind: "file", mode: 0o644, want: 0o600 }] } });
    const item = h.evaluateSecurity(loose).items.find((entry) => entry.check === "data-perms");
    r.check("readable by others: amber, Correggi", item?.state === "issue" && item.fix?.id === "data-perms" && /0700/.test(item.fix.confirm) && /0600/.test(item.fix.confirm));
    r.check("the commands quote the paths", item?.commands?.lines[0] === "chmod 700 /var/lib/runpanel && chmod 600 '/var/lib/run panel/runpanel.db'", item?.commands?.lines[0]);
    r.check("even without root", h.evaluateSecurity({ ...loose, root: false }).items.find((entry) => entry.check === "data-perms")?.fix?.id === "data-perms");
    r.check("Windows has no modes to check", h.evaluateSecurity(base({ dataPerms: { supported: false, entries: [] } })).items.find((entry) => entry.check === "data-perms")?.state === "info");
    r.check("the fix is available when needed", h.fixAvailability(loose, "data-perms").ok === true && h.fixAvailability(base(), "data-perms").ok === false);
    const needsRoot = h.fixAvailability(base({ root: false, fail2ban: { installed: true, active: false, jails: null } }), "fail2ban");
    r.check("a root fix without root says so", needsRoot.ok === false && /root/.test(needsRoot.reason));
  }

  // --- not a Linux server ----------------------------------------------------------------------------------------------------
  {
    const windows = h.evaluateSecurity(base({ platform: "win32" }));
    r.check("on Windows every check is neutral, none an error", windows.items.length === 11 && windows.items.every((entry) => entry.tone === "neutral") && windows.counts.toFix === 0 && !windows.applicable);
    const container = h.evaluateSecurity(base({ containerised: true }));
    r.check("in a container too, and it says why", container.items.every((entry) => entry.tone === "neutral" && /container/.test(entry.text)));
  }

  // --- the invariants, over many servers -------------------------------------------------------------------------------------------
  {
    const variants = [];
    for (const root of [true, false]) {
      for (const found of [true, false]) {
        for (const permit of ["yes", "no", "prohibit-password"]) {
          for (const pass of ["yes", "no"]) {
            for (const family of ["debian", "rhel", "other"]) {
              variants.push(
                withSsh(
                  base({
                    root,
                    distro: { id: family, name: family, family },
                    firewall: { ufw: { installed: false, enabledAtBoot: null, active: null }, firewalld: { installed: false, active: false }, nftables: { active: false, inputFilter: false }, iptables: { inputFilter: null, persistent: false } },
                    reboot: { required: true, since: null, packages: [] },
                    updates: { tool: "apt-check", security: 3, total: 3, listsAgeDays: 1 },
                    fail2ban: { installed: true, active: false, jails: null },
                    autoUpdates: { kind: family === "rhel" ? "dnf" : "apt", installed: true, enabled: false, fixable: true, evidence: [] },
                    docker: { ...base().docker, execStartArgv: ["/usr/bin/dockerd", "-H", "fd://", "-H", "tcp://0.0.0.0:2375"] },
                  }),
                  { values: { permitrootlogin: v(permit), passwordauthentication: v(pass) }, keys: { found, where: found ? ["/root/.ssh/authorized_keys"] : [], unreadable: !root } }
                )
              );
            }
          }
        }
      }
    }
    const problems = [];
    for (const facts of variants) {
      for (const entry of h.evaluateSecurity(facts).items) {
        for (const line of entry.commands?.lines ?? []) {
          if (/systemctl\s+restart\s+sshd?\b|service\s+sshd?\s+restart/.test(line)) problems.push(`restart of sshd: ${line}`);
          if (/PasswordAuthentication no/.test(line) && !facts.ssh.keys.found) problems.push(`password off without a key: ${entry.check}`);
          if (/PermitRootLogin (no|prohibit-password)/.test(line) && !facts.ssh.keys.found) problems.push(`root off without a key: ${entry.check}`);
          if (/\breboot\b/.test(line) && entry.check !== "reboot") problems.push(`a reboot outside its item: ${entry.check}`);
        }
        if (entry.fix && !h.SECURITY_FIXES.includes(entry.fix.id)) problems.push(`unknown fix ${entry.fix.id}`);
        if (entry.check === "reboot" && entry.fix) problems.push("a reboot button");
        if ((entry.check === "ssh-root" || entry.check === "ssh-password" || entry.check === "firewall") && entry.fix) problems.push(`one click on ${entry.check}`);
        if (entry.fix && entry.fix.id !== "data-perms" && !facts.root) problems.push(`a root fix without root: ${entry.fix.id}`);
      }
    }
    r.check(`no command ever breaks the invariants (${variants.length} servers)`, problems.length === 0, problems.slice(0, 3).join(" | "));
  }

  // --- for whom, and what gets announced --------------------------------------------------------------------------------------
  {
    const facts = withSsh(base(), { values: { passwordauthentication: v("yes") } });
    const items = h.evaluateSecurity(facts).items;
    r.check("anyone but the owner: verdicts, no commands, no buttons", h.forViewer(items, false).every((entry) => entry.commands === null && entry.fix === null) && h.forViewer(items, true).some((entry) => entry.commands !== null));

    const red = h.evaluateSecurity(base({ owners: [{ port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: true, docker: true, dbType: "postgresql" }] })).items;
    const T0 = Date.parse("2026-11-25T10:00:00Z");
    const first = h.securityNotices(clean.items, red, {}, T0);
    r.check("a check that turns red is announced", first.notices.length === 1 && first.notices[0].check === "ports" && /shop-db/.test(first.notices[0].items[0]));
    r.check("and not again while it stays red", h.securityNotices(red, red, first.notified, T0 + 6 * HOUR).notices.length === 0);
    const another = h.evaluateSecurity(base({ owners: [{ port: 5433, kind: "service", name: "other-db", id: "s2", restricted: false, running: true, docker: true, dbType: "postgresql" }] })).items;
    r.check("a new red port the same day: once a day per check", h.securityNotices(red, another, first.notified, T0 + 6 * HOUR).notices.length === 0);
    r.check("the next day it is", h.securityNotices(red, another, first.notified, T0 + 25 * HOUR).notices.length === 1);
    const acked = h.evaluateSecurity(base({ owners: [{ port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: true, docker: true, dbType: "postgresql" }] }), { acks: [{ id: "a", check: "ports", subject: "tcp/5432", note: null, by: null, at: "x" }] }).items;
    r.check("an accepted risk is not announced", h.securityNotices(clean.items, acked, {}, T0).notices.length === 0);
    r.check("amber is never announced", h.securityNotices(clean.items, items, {}, T0).notices.length === 0);

    const summary = h.diagnosticSummary(h.evaluateSecurity(base({ owners: [{ port: 5432, kind: "service", name: "shop-db", id: "s1", restricted: false, running: true, docker: true, dbType: "postgresql" }] })));
    r.check("the Diagnostica's row: «1 punto da sistemare», red", summary.tone === "danger" && summary.detail === "1 punto da sistemare", JSON.stringify(summary));
    r.check("and in order", h.diagnosticSummary(clean).tone === "ok");
    r.check("stored facts read back, anything else is nothing", h.parseStoredFacts(JSON.stringify(base()))?.checkedAt === base().checkedAt && h.parseStoredFacts("{") === null && h.parseStoredFacts(JSON.stringify({ version: 2 })) === null);
    r.check("acks: a subject has a shape", h.SUBJECT_PATTERN.test("tcp/5432") && h.SUBJECT_PATTERN.test("project:abc-123") && h.SUBJECT_PATTERN.test("") && !h.SUBJECT_PATTERN.test("a b") && !h.SUBJECT_PATTERN.test("x'y"));
    r.check("IP literals", h.isIpLiteral("198.51.100.7") && h.isIpLiteral("2001:db8::1") && !h.isIpLiteral("1.2.3.4; rm") && !h.isIpLiteral("300.1.1.1") && !h.isIpLiteral(null));
    r.check("hosts", h.hostIsPrivate("127.0.0.1:3000") && h.hostIsPrivate("[::1]:3000") && h.hostIsPrivate("pannello.tail1234.ts.net") && !h.hostIsPrivate("panel.esempio.it") && !h.hostIsPrivate("203.0.113.5:3000"));
  }

  await migration(r, repoRoot);
  return r.result();
}

/** Migration 064 twice over one store, and its unique pair. */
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
  const db = new Kysely({ dialect: new SqliteDialect({ database: new SQLite(":memory:") }) });
  const m064 = await import(pathToFileURL(join(repoRoot, "lib", "db", "migrations", "064-security.ts")).href);
  try {
    await m064.up(db);
    let again = true;
    try {
      await m064.up(db);
    } catch (err) {
      again = false;
      r.note(String(err));
    }
    r.check("migration 064 runs twice over the same store", again);
    const now = new Date().toISOString();
    await db.insertInto("security_acks").values({ id: "a1", check_id: "ports", subject: "tcp/5432", note: "x", user_id: null, created_at: now }).execute();
    await db.insertInto("security_acks").values({ id: "a2", check_id: "ports", subject: "", note: null, user_id: null, created_at: now }).execute();
    let unique = false;
    try {
      await db.insertInto("security_acks").values({ id: "a3", check_id: "ports", subject: "tcp/5432", note: null, user_id: null, created_at: now }).execute();
    } catch {
      unique = true;
    }
    r.check("one acceptance per check and subject", unique);
    const row = await db.selectFrom("security_acks").selectAll().where("id", "=", "a2").executeTakeFirst();
    r.check("the whole check is the empty subject", row?.subject === "");
  } finally {
    await db.destroy();
  }
}
