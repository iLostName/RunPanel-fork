/**
 * The catalogue of things that can be added to a project.
 *
 * Module constants, not values rebuilt inside the component on every render —
 * the docker template list used to be declared in the render body, so every
 * keystroke in the wizard allocated it again.
 *
 * Built from the engine table rather than written out again: a new engine is a
 * row there, and the form, the request schema and the server agree on it.
 */

import { SERVICE_ENGINES, SERVICE_TYPES, SERVICE_VERSIONS, type ServiceType } from "@/lib/service-versions";

export type { ServiceType };

export interface DatabaseOption {
  type: ServiceType;
  label: string;
  icon: string;
  defaultPort: number;
  /** Newest first. Not declared here — see `lib/service-versions.ts`. */
  versions: readonly string[];
  /** Redis and Valkey have no user or database name, only a password. */
  credentialled: boolean;
  /** Under «Altri motori», after the four everyone knows. */
  more: boolean;
  /** One plain sentence under its name, for the ones under «Altri motori». */
  description: string | null;
}

const DESCRIPTIONS: Partial<Record<ServiceType, string>> = {
  mariadb: "Compatibile con MySQL: le app scritte per MySQL di solito funzionano senza modifiche.",
  valkey: "Compatibile con Redis, open source con licenza BSD. L'app riceve la stessa REDIS_URL.",
};

export const DATABASE_OPTIONS: DatabaseOption[] = SERVICE_TYPES.map((type) => {
  const engine = SERVICE_ENGINES[type];
  return {
    type,
    label: engine.label,
    icon: engine.icon,
    defaultPort: engine.port,
    versions: SERVICE_VERSIONS[type].available,
    credentialled: engine.family !== "redis",
    more: engine.more,
    description: DESCRIPTIONS[type] ?? null,
  };
});

export function databaseOption(type: ServiceType): DatabaseOption {
  return DATABASE_OPTIONS.find((o) => o.type === type) ?? DATABASE_OPTIONS[0];
}
