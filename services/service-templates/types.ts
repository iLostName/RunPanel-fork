import type { ServiceMount } from "@/lib/mount";
import { SERVICE_ENGINES, type ServiceType } from "@/lib/service-versions";

export interface ServiceConfig {
  name: string;
  type: ServiceType;
  version: string;
  port: number;
  credentials: { user: string; password: string; database: string };
  projectSlug?: string;
  /**
   * The bind mounts this service runs with, on top of the volume the template
   * declares.
   *
   * The templates do not read them, on purpose. They keep declaring the volume
   * they would create, because that is the question `serviceVolumeNames` asks
   * them and the answer has to stay the same whatever is bound over it — the
   * merge happens once, in `provisionService`.
   */
  mounts?: ServiceMount[];
}

export interface DockerRunConfig {
  image: string;
  env: Record<string, string>;
  volumes: string[];
  port: number;
}

export interface IServiceTemplate {
  type: string;
  /**
   * Only ever used to fill in a probe config in `service-provisioner.ts`, where
   * the answer being computed does not depend on it. Read from
   * `lib/service-versions.ts` so it cannot contradict what the wizard offers.
   *
   * The sibling `availableVersions` that used to live here was read by nothing
   * at all, and had quietly drifted out of agreement with the list the wizard
   * actually shows. There is one list now, and it is not here.
   */
  defaultVersion: string;
  getDockerConfig(config: ServiceConfig): DockerRunConfig;
  getConnectionString(config: ServiceConfig): string;
}

/**
 * What every template shares, read from the engine table: the image with the
 * service's version as its tag, the port inside the container, and the volume.
 *
 * The volume's NAME deliberately does not depend on the version:
 * `serviceVolumeNames` probes a template with its default version rather than
 * the service's own, and takes only the part before the colon. A name that
 * varied by version would make deleting a PostgreSQL 15 service compute the
 * volume of a PostgreSQL 18 one. Only the mount point follows the version,
 * which matters for PostgreSQL alone: see `postgresVolumePath`.
 */
export function engineRunBase(type: ServiceType, config: ServiceConfig): Omit<DockerRunConfig, "env"> {
  const engine = SERVICE_ENGINES[type];
  const owner = config.projectSlug ? `${config.projectSlug}-` : "";
  return {
    image: `${engine.image}:${config.version}`,
    volumes: [`${engine.volumePrefix}-${owner}${config.name}:${engine.dataDir(config.version)}`],
    port: engine.port,
  };
}
