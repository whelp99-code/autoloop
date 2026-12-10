import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NVM_VERSIONS_DIR = "/home/jm/.nvm/versions/node";

export function repoNodeBinDir(repoDir: string, nvmVersionsDir = NVM_VERSIONS_DIR): string | null {
  for (const file of [".nvmrc", ".node-version"]) {
    const path = join(repoDir, file);
    if (!existsSync(path)) continue;
    const raw = readFileSync(path, "utf-8").trim().split(/\s+/)[0] ?? "";
    if (!/^v?\d+\.\d+\.\d+$/.test(raw)) continue;
    const binDir = join(nvmVersionsDir, raw.startsWith("v") ? raw : `v${raw}`, "bin");
    if (existsSync(join(binDir, "node"))) return binDir;
  }
  return null;
}

/** Lockfile-exact install for a fresh JS worktree, or null when dependencies are present or the repo is not JS. */
export function dependencyInstallCommand(repoDir: string): string | null {
  if (!existsSync(join(repoDir, "package.json")) || existsSync(join(repoDir, "node_modules"))) return null;
  if (existsSync(join(repoDir, "pnpm-lock.yaml"))) return "pnpm install --frozen-lockfile";
  if (existsSync(join(repoDir, "bun.lock")) || existsSync(join(repoDir, "bun.lockb"))) return "bun install --frozen-lockfile";
  if (existsSync(join(repoDir, "yarn.lock"))) return "yarn install --frozen-lockfile";
  if (existsSync(join(repoDir, "package-lock.json"))) return "npm ci --no-audit --no-fund";
  return null;
}

export function pathWithRepoNode(repoDir: string, basePath = process.env.PATH ?? ""): string {
  const binDir = repoNodeBinDir(repoDir);
  return binDir ? `${binDir}:${basePath}` : basePath;
}
