import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { buildConnectionString } from "@/lib/service-env";
import { defaultVersionFor } from "@/lib/service-versions";

/**
 * MariaDB, in MySQL's family: the same URL, the same variable, the same tools
 * under their `mariadb*` names.
 *
 * `MARIADB_AUTO_UPGRADE` because a service is moved to a newer LTS by changing
 * its tag, and MariaDB, unlike MySQL, leaves its system tables at the old
 * version until someone runs `mariadb-upgrade`. The image does it at start, and
 * takes a backup of the system tables first.
 */
export const mariadbTemplate: IServiceTemplate = {
  type: "mariadb",
  defaultVersion: defaultVersionFor("mariadb"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return {
      ...engineRunBase("mariadb", config),
      env: {
        MARIADB_ROOT_PASSWORD: config.credentials.password,
        MARIADB_DATABASE: config.credentials.database,
        MARIADB_USER: config.credentials.user,
        MARIADB_PASSWORD: config.credentials.password,
        MARIADB_AUTO_UPGRADE: "1",
      },
    };
  },

  getConnectionString(config: ServiceConfig): string {
    const { user, password, database } = config.credentials;
    return buildConnectionString("mariadb", { host: "localhost", port: config.port, user, password, database });
  },
};
