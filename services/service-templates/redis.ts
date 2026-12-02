import { engineRunBase, type DockerRunConfig, type IServiceTemplate, type ServiceConfig } from "./types";
import { defaultVersionFor } from "@/lib/service-versions";

export const redisTemplate: IServiceTemplate = {
  type: "redis",
  defaultVersion: defaultVersionFor("redis"),

  getDockerConfig(config: ServiceConfig): DockerRunConfig {
    return { ...engineRunBase("redis", config), env: {} };
  },

  getConnectionString(config: ServiceConfig): string {
    const { password } = config.credentials;
    if (password) {
      return `redis://:${password}@localhost:${config.port}`;
    }
    return `redis://localhost:${config.port}`;
  },
};
