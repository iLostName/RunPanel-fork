import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { defaultVersionFor } from "@/lib/service-versions";

export const mysqlTemplate: IServiceTemplate = {
  type: "mysql",
  defaultVersion: defaultVersionFor("mysql"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return {
      ...engineRunBase("mysql", config),
      env: {
        MYSQL_ROOT_PASSWORD: config.credentials.password,
        MYSQL_DATABASE: config.credentials.database,
        MYSQL_USER: config.credentials.user,
        MYSQL_PASSWORD: config.credentials.password,
      },
    };
  },

  getConnectionString(config: ServiceConfig): string {
    const { user, password, database } = config.credentials;
    return `mysql://${user}:${password}@localhost:${config.port}/${database}`;
  },
};
