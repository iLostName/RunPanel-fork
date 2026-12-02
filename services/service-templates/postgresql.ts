import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { defaultVersionFor } from "@/lib/service-versions";

export const postgresqlTemplate: IServiceTemplate = {
  type: "postgresql",
  defaultVersion: defaultVersionFor("postgresql"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return {
      /*
        The mount point follows the major — see `postgresVolumePath`, which the
        engine table reads. The volume NAME deliberately does not: see
        `engineRunBase`.
      */
      ...engineRunBase("postgresql", config),
      env: {
        POSTGRES_USER: config.credentials.user,
        POSTGRES_PASSWORD: config.credentials.password,
        POSTGRES_DB: config.credentials.database,
      },
    };
  },

  getConnectionString(config: ServiceConfig): string {
    const { user, password, database } = config.credentials;
    return `postgresql://${user}:${password}@localhost:${config.port}/${database}`;
  },
};
