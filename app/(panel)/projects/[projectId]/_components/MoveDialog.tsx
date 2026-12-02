"use client";

import { useState } from "react";
import { Input, Label, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { FormDialog } from "@/components/ui/FormDialog";
import { ChoiceCard, ChoiceGroup } from "@/components/ui/ChoiceCard";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { Hint } from "@/components/ui/Hint";
import { SelectField } from "@/components/ui/SelectField";
import { Technical } from "@/components/ui/Technical";
import { useNode, useNodeApi } from "@/lib/hooks/useNode";
import type { MovePlan, PlanItem } from "@/lib/project-move";
import type { Project } from "./types";

/**
 * «Sposta su un altro server…»: three steps in one dialog.
 *
 *  1. Dove — the other servers of the cluster.
 *  2. Controllo — what the server this project is on checked with the other
 *     one: green, to confirm one by one, or blocking.
 *  3. Conferma — the project's name, and the backup policy over there.
 *
 * Nothing is touched before the last button; then the page follows the move
 * (MovePanel).
 */

interface CheckResponse {
  plan: MovePlan;
  target: { id: string; name: string };
  policies: { id: string; name: string }[];
}

const LEVEL: Record<PlanItem["level"], { icon: string; className: string }> = {
  ok: { icon: "solar:check-circle-linear", className: "text-success" },
  confirm: { icon: "solar:danger-triangle-linear", className: "text-warning" },
  block: { icon: "solar:close-circle-linear", className: "text-danger" },
};

export function MoveDialog({
  project,
  isOpen,
  onOpenChange,
  onStarted,
}: {
  project: Project;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted: () => void;
}) {
  const api = useNodeApi();
  const { nodes, selected } = useNode();
  const others = nodes.filter((node) => node.id !== selected);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [target, setTarget] = useState<string | null>(others.length === 1 ? others[0].id : null);
  const [check, setCheck] = useState<CheckResponse | null>(null);
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState("");
  const [policy, setPolicy] = useState<string>("none");

  const confirms = check?.plan.items.filter((item) => item.level === "confirm") ?? [];
  const allAccepted = confirms.every((item) => accepted.has(item.id));

  async function runCheck(): Promise<boolean> {
    if (!target) return false;
    const res = await fetch(api(`/api/projects/${project.id}/move/check?target=${encodeURIComponent(target)}`), { cache: "no-store" });
    const body = (await res.json().catch(() => ({}))) as Partial<CheckResponse> & { error?: string };
    if (!res.ok || !body.plan) {
      toast.error(body.error ?? "Il controllo non è riuscito");
      return false;
    }
    setCheck(body as CheckResponse);
    setAccepted(new Set());
    setStep(2);
    return false;
  }

  async function start(): Promise<boolean | void> {
    if (!check) return false;
    const res = await fetch(api(`/api/projects/${project.id}/move`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: check.target.id,
        confirm: confirm.trim(),
        accept: [...accepted],
        backupPolicyId: policy === "none" ? null : policy,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      toast.error(body.error ?? "Il trasloco non è partito");
      return false;
    }
    toast.success(`Trasloco verso «${check.target.name}» partito`);
    onStarted();
  }

  const submit = step === 1 ? runCheck : step === 2 ? async () => (setStep(3), false) : start;
  const submitLabel = step === 1 ? "Controlla" : step === 2 ? "Avanti" : "Sposta";
  const disabled =
    step === 1 ? !target : step === 2 ? !check || check.plan.blocked || !allAccepted : confirm.trim() !== project.name;

  return (
    <FormDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        onOpenChange(open);
        if (!open) {
          setStep(1);
          setCheck(null);
          setConfirm("");
        }
      }}
      title="Sposta su un altro server"
      description={
        step === 1
          ? "Il progetto passa a un altro server del cluster con dati, variabili e indirizzi. Per qualche minuto il sito resta in manutenzione."
          : step === 2
            ? `Controllo con «${check?.target.name ?? ""}»`
            : "Ultimo passo"
      }
      submitLabel={submitLabel}
      isSubmitDisabled={disabled}
      wide
      onSubmit={submit}
    >
      {step === 1 && (
        <ChoiceGroup label="Server di arrivo">
          {others.map((node) => (
            <ChoiceCard
              key={node.id}
              selected={target === node.id}
              onSelect={() => setTarget(node.id)}
              icon="solar:server-2-linear"
              isDisabled={node.status === "unreachable"}
              title={node.name}
              description={node.status === "unreachable" ? "Non raggiungibile" : node.version ? `Versione ${node.version}` : undefined}
            />
          ))}
        </ChoiceGroup>
      )}

      {step === 2 && check && (
        <div className="space-y-3">
          <ul className="space-y-2" aria-label="Esito del controllo">
            {check.plan.items.map((item) => (
              <li key={item.id} className="flex items-start gap-2 text-sm">
                <Icon icon={LEVEL[item.level].icon} width={16} className={`mt-0.5 shrink-0 ${LEVEL[item.level].className}`} aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-foreground">{item.text}</p>
                  {item.level === "confirm" && (
                    <CheckboxField
                      className="mt-1"
                      isSelected={accepted.has(item.id)}
                      onChange={(on) =>
                        setAccepted((before) => {
                          const next = new Set(before);
                          if (on) next.add(item.id);
                          else next.delete(item.id);
                          return next;
                        })
                      }
                      label={<span className="text-xs">Ho capito</span>}
                    />
                  )}
                </div>
              </li>
            ))}
          </ul>
          {check.plan.blocked && (
            <Hint tone="warn" title="Il trasloco non può partire">
              Sistema prima le voci in rosso, poi controlla di nuovo.
            </Hint>
          )}
          <Technical>
            <p className="text-muted font-mono text-xs">
              slug {check.plan.slug} · porta {check.plan.port ?? "nessuna"} · DNS {check.plan.dns} · {check.plan.neededBytes} byte
            </p>
          </Technical>
        </div>
      )}

      {step === 3 && check && (
        <div className="space-y-4">
          <p className="text-muted text-sm">{check.plan.estimate.text}</p>
          {check.policies.length > 0 && (
            <SelectField
              label={`Backup su «${check.target.name}»`}
              value={policy}
              onChange={setPolicy}
              options={[{ value: "none", label: "Nessuna pianificazione" }, ...check.policies.map((p) => ({ value: p.id, label: p.name }))]}
            />
          )}
          <Hint tone="info">
            Alla fine il progetto resta su questo server nel cestino per 7 giorni. Puoi annullare fino al cambio del DNS: il
            sito torna qui com&apos;era.
          </Hint>
          <TextField value={confirm} onChange={setConfirm} autoFocus>
            <Label>Scrivi «{project.name}» per confermare</Label>
            <Input />
          </TextField>
        </div>
      )}
    </FormDialog>
  );
}
