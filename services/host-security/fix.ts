import fs from "fs";
import { getEnv } from "@/lib/env";
import { AUTO_UPGRADES_CONTENT, AUTO_UPGRADES_FILE, fixAvailability, type SecurityFacts, type SecurityFixId } from "@/lib/host-security";
import { collectSecurityFacts, probeAutoUpdates, probeDataPerms, probeFail2ban, readDistro, run } from "./probe";
import { loadFacts, runSecurityCheck } from "./report";

/**
 * The three one-click fixes, for the owner, after a confirmation that said
 * what would happen: the data folder's modes, fail2ban switched on, the
 * automatic updates switched on. Never SSH, never the firewall, never a
 * reboot — those are commands a person reads before pasting.
 *
 * Each is decided again on a fresh reading of its own part of the machine,
 * not on a report hours old, and refused (409) when it is not needed or not
 * possible: without root for the two that touch the system.
 */

export type FixOutcome = { ok: true; message: string } | { ok: false; status: number; error: string };

const isRoot = () => typeof process.getuid === "function" && process.getuid() === 0;

/** The last report, with the part this fix is about read again now. */
async function freshFacts(fix: SecurityFixId): Promise<SecurityFacts> {
  const stored = await loadFacts();
  if (!stored) return collectSecurityFacts();
  const distro = readDistro() ?? stored.distro;
  const family = distro?.family ?? "other";
  const root = isRoot();
  const base: SecurityFacts = { ...stored, root, distro };
  if (fix === "data-perms") return { ...base, dataPerms: probeDataPerms() };
  if (fix === "fail2ban") return { ...base, fail2ban: await probeFail2ban(family, root) };
  return { ...base, autoUpdates: await probeAutoUpdates(family) };
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}

export async function applySecurityFix(fix: SecurityFixId): Promise<FixOutcome> {
  const facts = await freshFacts(fix);
  const available = fixAvailability(facts, fix);
  if (!available.ok) return { ok: false, status: 409, error: available.reason };

  if (fix === "data-perms") {
    const wrong = facts.dataPerms.entries.filter((entry) => (entry.mode & 0o077) !== 0);
    const failed: string[] = [];
    for (const entry of wrong) {
      try {
        fs.chmodSync(entry.path, entry.want);
      } catch (err) {
        failed.push(`${entry.path}: ${(err as NodeJS.ErrnoException).code ?? "errore"}`);
      }
    }
    void runSecurityCheck();
    if (failed.length > 0) return { ok: false, status: 500, error: `Non riuscito su ${failed.join(", ")}` };
    return { ok: true, message: wrong.length === 1 ? "Permessi sistemati su un elemento." : `Permessi sistemati su ${wrong.length} elementi.` };
  }

  // The two that change the system: never from a throwaway instance next to a real one.
  if (getEnv().disableSchedulers) return { ok: false, status: 409, error: "Operazione disattivata in questa istanza" };

  if (fix === "fail2ban") {
    const done = await run("systemctl", ["enable", "--now", "fail2ban"], 30_000);
    void runSecurityCheck();
    if (!done.ok) return { ok: false, status: 500, error: `fail2ban non è partito: ${firstLine(done.stderr) || "errore di systemctl"}` };
    return { ok: true, message: "fail2ban è acceso, e ripartirà a ogni avvio." };
  }

  if (facts.autoUpdates.kind === "apt") {
    try {
      fs.writeFileSync(AUTO_UPGRADES_FILE, AUTO_UPGRADES_CONTENT, { mode: 0o644 });
    } catch (err) {
      return { ok: false, status: 500, error: `Non riesco a scrivere ${AUTO_UPGRADES_FILE}: ${(err as NodeJS.ErrnoException).code ?? "errore"}` };
    }
    void runSecurityCheck();
    return { ok: true, message: "Aggiornamenti automatici accesi: apt installa ogni giorno quelli di sicurezza. Nessun riavvio automatico." };
  }
  const done = await run("systemctl", ["enable", "--now", "dnf-automatic-install.timer"], 30_000);
  void runSecurityCheck();
  if (!done.ok) return { ok: false, status: 500, error: `Il timer non è partito: ${firstLine(done.stderr) || "errore di systemctl"}` };
  return { ok: true, message: "Aggiornamenti automatici accesi: dnf installa ogni giorno gli aggiornamenti. Nessun riavvio automatico." };
}
