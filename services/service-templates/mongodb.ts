import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { buildConnectionString } from "@/lib/service-env";
import { defaultVersionFor } from "@/lib/service-versions";

export const mongodbTemplate: IServiceTemplate = {
  type: "mongodb",
  defaultVersion: defaultVersionFor("mongodb"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return {
      ...engineRunBase("mongodb", config),
      env: {
        MONGO_INITDB_ROOT_USERNAME: config.credentials.user,
        MONGO_INITDB_ROOT_PASSWORD: config.credentials.password,
        MONGO_INITDB_DATABASE: config.credentials.database,
      },
    };
  },

  getConnectionString(config: ServiceConfig): string {
    const { user, password, database } = config.credentials;
    return buildConnectionString("mongodb", { host: "localhost", port: config.port, user, password, database });
  },
};
