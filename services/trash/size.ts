import fs from "fs";
import path from "path";
import { config } from "@/lib/config";
import { getDb } from "@/lib/db";
import { parseDockerSize } from "@/lib/docker-cleanup";
import { dockerTry, isDockerAvailable } from "../docker/cli";
import { composeProjectName } from "../docker/compose";
import { listProjectImages } from "../docker/images";
import { appContainerName } from "../docker/labels";
import { containerMounts, listOwnedVolumes } from "../docker/volumes";
import { getRepoPath } from "../git-manager";
import * as store from "./store";
import type { KeptParts } from "./store";

/**
 * How much room an entry of the trash takes, measured once in the background
 * when it goes in: the checkout and the version folders on disk, the images
 * by `docker images`, the volumes with `du -sk` in a container that mounts
 * them read-only — an image already on this server, never one pulled for it.
 *
 * Anything that cannot be measured counts as unknown, never as zero: the
 * page says «spazio non misurato» rather than a number that is too small.
 */

/** Images whose `du` measures a volume, if one is here already. */
const HELPERS = ["alpine", "busybox"];

/** The size of a folder, without following links, a breath between folders so the panel stays awake. */
export async function folderBytes(dir: string): Promise<number | null> {
  let total = 0;
  let seen = false;
  const walk = async (current: string): Promise<void> => {
    let items: fs.Dirent[];
    try {
      items = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    seen = true;
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        await walk(full);
        await new Promise((resolve) => setImmediate(resolve));
      } else if (item.isFile()) {
        try {
          total += (await fs.promises.stat(full)).size;
        } catch {
          /* gone meanwhile */
        }
      }
    }
  };
  await walk(dir);
  return seen ? total : null;
}

export async function helperImage(): Promise<string | null> {
  for (const image of HELPERS) {
    if (await dockerTry(["image", "inspect", image], { timeout: 15_000 })) return image;
  }
  return null;
}

export async function volumeBytes(volume: string, image: string | null): Promise<number | null> {
  if (!image) return null;
  const result = await dockerTry(
    ["run", "--rm", "--log-driver", "none", "--network", "none", "--entrypoint", "du", "-v", `${volume}:/from:ro`, image, "-sk", "/from"],
    { timeout: 120_000 }
  );
  const kb = Number.parseInt((result?.stdout ?? "").trim().split(/\s/)[0] ?? "", 10);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

function sum(values: (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
}

export async function measureItem(itemId: string): Promise<void> {
  const item = await store.getItem(itemId);
  if (!item) return;
  const members = store.membersOf(item);
  const db = await getDb();
  const projectIds = item.kind === "project" ? (members.projects.length > 0 ? members.projects : [item.ref_id]) : [];
  const serviceIds = members.services.length > 0 ? members.services : item.kind === "service" ? [item.ref_id] : [];
  const [projects, services] = await Promise.all([
    projectIds.length > 0
      ? db.selectFrom("projects").select(["id", "slug", "runtime_type", "port", "access_port", "live_port"]).where("id", "in", projectIds).execute()
      : [],
    serviceIds.length > 0 ? db.selectFrom("services").select(["id", "container_name", "port", "access_port"]).where("id", "in", serviceIds).execute() : [],
  ]);

  const parts: KeptParts = {
    containers: [],
    volumes: [],
    images: [],
    checkoutBytes: null,
    ports: [],
    slugs: projects.map((p) => p.slug),
    measuredAt: new Date().toISOString(),
  };
  for (const row of [...projects, ...services]) {
    for (const port of [row.port, row.access_port, "live_port" in row ? row.live_port : null]) {
      if (typeof port === "number" && !parts.ports.includes(port)) parts.ports.push(port);
    }
  }

  const checkouts: (number | null)[] = [];
  for (const project of projects) {
    checkouts.push(await folderBytes(getRepoPath(project.slug)));
    checkouts.push(await folderBytes(path.join(config.releasesDir, project.slug)));
  }
  parts.checkoutBytes = sum(checkouts);

  if (await isDockerAvailable()) {
    const helper = await helperImage();
    const volumeNames = new Set<string>();
    for (const project of projects) {
      for (const image of await listProjectImages(project.slug)) {
        const bytes = parseDockerSize(image.size);
        parts.images.push({ ref: `${image.repository}:${image.tag}`, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : null });
      }
      if (project.runtime_type === "docker") parts.containers.push(appContainerName(project.slug));
      if (project.runtime_type === "compose") {
        const listed = await dockerTry(["ps", "-a", "--filter", `label=com.docker.compose.project=${composeProjectName(project.slug)}`, "--format", "{{.Names}}"], {
          timeout: 15_000,
        });
        parts.containers.push(...(listed?.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean));
      }
      for (const volume of await listOwnedVolumes({ project: project.slug })) volumeNames.add(volume.name);
    }
    for (const service of services) {
      parts.containers.push(service.container_name);
      for (const mount of await containerMounts(service.container_name).catch(() => [])) {
        if (mount.name) volumeNames.add(mount.name);
      }
    }
    for (const name of volumeNames) parts.volumes.push({ name, bytes: await volumeBytes(name, helper) });
  }

  const bytes = sum([parts.checkoutBytes, ...parts.images.map((image) => image.bytes), ...parts.volumes.map((volume) => volume.bytes)]);
  // Still in the trash? A restore or a purge may have finished meanwhile.
  const now = await store.getItem(itemId);
  if (!now) return;
  await store.updateItem(itemId, { bytes, kept: JSON.stringify(parts) });
}

/** What an entry keeps, as measured; null before. */
export function keptOf(item: { kept: string | null }): KeptParts | null {
  try {
    const parsed = JSON.parse(item.kept ?? "null") as KeptParts | null;
    return parsed && Array.isArray(parsed.volumes) ? parsed : null;
  } catch {
    return null;
  }
}
