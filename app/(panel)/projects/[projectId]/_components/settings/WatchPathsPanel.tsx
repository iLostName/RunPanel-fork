"use client";

import { useState } from "react";
import { Button, Input, TextField } from "@heroui/react";
import { compileWatch, normalizeRoot, testPath, watchLines } from "@/lib/watch-paths";
import { CommandField } from "@/components/ui/CommandField";
import { Code, FieldHint } from "@/components/ui/Hint";
import { Technical } from "@/components/ui/Technical";
import type { DeployForm } from "./useDeployForm";

/**
 * «Cartelle osservate» (lib/watch-paths.ts): in a monorepo, an automatic
 * deploy starts only when the push changes a file one of these rules matches.
 * Part of the deploy contract, so it saves with the settings' bar and travels
 * with staging, previews and the exported configuration.
 *
 * The text is kept as typed, blank lines included, and the contract gets the
 * lines that say something: a rule is not written back mangled while it is
 * being typed.
 */
export function WatchPathsPanel({ form }: { form: DeployForm }) {
  const { contract } = form.values;
  const rules = contract.repo.watch;
  const [text, setText] = useState(rules.join("\n"));
  const [tried, setTried] = useState("");

  // Follow the form when it changes under the text: a reset, a save, the row.
  const joined = rules.join("\n");
  if (text !== joined && JSON.stringify(watchLines(text)) !== JSON.stringify(rules)) setText(joined);

  const update = (next: string) => {
    setText(next);
    form.patchContract({ repo: { ...contract.repo, watch: watchLines(next) } });
  };

  const root = normalizeRoot(contract.repo.root) ?? "";
  const ownFolder = root ? `${root}/**` : null;
  const { errors } = compileWatch(rules);
  const verdict = tried.trim() ? testPath(rules, tried) : null;

  return (
    <div className="space-y-2">
      <CommandField
        label="Cartelle osservate"
        rows={3}
        value={text}
        placeholder={"apps/web/**\npackages/ui/**\n!**/*.md"}
        hint="Il deploy automatico parte solo se il push cambia almeno un file che corrisponde. Vuoto: ogni push, come sempre. Il deploy a mano parte sempre."
        onChange={update}
      />
      {errors.length > 0 && <p className="text-danger text-meta">{errors[0]}</p>}
      {ownFolder && !rules.includes(ownFolder) && (
        <Button size="sm" variant="secondary" onPress={() => update([...watchLines(text), ownFolder].join("\n"))}>
          Usa la cartella dell&apos;app
        </Button>
      )}
      {rules.length > 0 && (
        <FieldHint>
          Se l&apos;app usa pacchetti condivisi fuori dalla sua cartella, aggiungili anche loro (per esempio <Code>packages/ui/**</Code>),
          e il lockfile della radice se le dipendenze sono lì.
        </FieldHint>
      )}

      <Technical>
        <div className="border-border space-y-2 rounded-[var(--radius)] border p-3">
          <p className="text-muted text-meta">
            Una regola per riga, dalla radice del repository. <Code>**</Code> vale qualsiasi numero di cartelle, <Code>*</Code> una
            parte del nome, <Code>?</Code> un carattere. Una cartella senza asterischi vale tutto quello che contiene. Con{" "}
            <Code>!</Code> davanti la escludi; decide l&apos;ultima regola che corrisponde.
          </p>
          <TextField value={tried} onChange={setTried} aria-label="Prova un percorso">
            <Input placeholder="Prova un percorso: apps/admin/x.ts" className="font-mono text-sm" />
          </TextField>
          {verdict && (
            <p className={verdict.deploy ? "text-success text-meta" : "text-muted text-meta"}>
              {verdict.deploy
                ? `Farebbe partire il deploy${verdict.rule ? ` (regola ${verdict.rule})` : ""}.`
                : `Non farebbe partire il deploy${verdict.rule ? ` (regola ${verdict.rule})` : ": nessuna regola corrisponde"}.`}
            </p>
          )}
        </div>
      </Technical>
    </div>
  );
}
