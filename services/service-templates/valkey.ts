import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { buildConnectionString } from "@/lib/service-env";
import { defaultVersionFor } from "@/lib/service-versions";

/**
 * Valkey, in Redis's family: the app receives the same REDIS_URL. Its password
 * is set the way Redis's is, by the provisioner: see `provisionService`.
 */
export const valkeyTemplate: IServiceTemplate = {
  type: "valkey",
  defaultVersion: defaultVersionFor("valkey"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return { ...engineRunBase("valkey", config), env: {} };
  },

  getConnectionString(config: ServiceConfig): string {
    const { password } = config.credentials;
    return buildConnectionString("valkey", { host: "localhost", port: config.port, password });
  },
};
