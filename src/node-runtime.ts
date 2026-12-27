import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NVM_VERSIONS_DIR = "/home/jm/.nvm/versions/node";

function resolveMajorNodeBin(major: string, nvmVersionsDir: string): string | null {
  if (!existsSync(nvmVersionsDir)) return null;
  const rx = new RegExp(`^v${major}\\.(\\d+)\\.(\\d+)$`);
  const matches = readdirSync(nvmVersionsDir)
    .map((entry) => {
      const m = rx.exec(entry);
      if (!m) return null;
      const binDir = join(nvmVersionsDir, entry, "bin");
      if (!existsSync(join(binDir, "node"))) return null;
      return { binDir, minor: Number(m[1]), patch: Number(m[2]) };
    })
    .filter((v): v is { binDir: string; minor: number; patch: number } => v !== null)
    .sort((a, b) => b.minor - a.minor || b.patch - a.patch);
  return matches[0]?.binDir ?? null;
}

export function repoNodeBinDir(repoDir: string, nvmVersionsDir = NVM_VERSIONS_DIR): string | null {
  for (const file of [".nvmrc", ".node-version", ".node-version-blro"]) {
    const path = join(repoDir, file);
    if (!existsSync(path)) continue;
    const raw = readFileSync(path, "utf-8").trim().split(/\s+/)[0] ?? "";
    if (/^v?\d+\.\d+\.\d+$/.test(raw)) {
      const binDir = join(nvmVersionsDir, raw.startsWith("v") ? raw : `v${raw}`, "bin");
      if (existsSync(join(binDir, "node"))) return binDir;
    } else if (/^v?(\d+)$/.test(raw)) {
      const major = raw.replace(/^v/, "");
      const binDir = resolveMajorNodeBin(major, nvmVersionsDir);
      if (binDir) return binDir;
    }
  }
  return enginesNodeBin(repoDir, nvmVersionsDir);
}

/** Newest installed Node inside package.json `engines.node`, for repos without a version file. */
function enginesNodeBin(repoDir: string, nvmVersionsDir: string): string | null {
  const manifest = join(repoDir, "package.json");
  if (!existsSync(manifest) || !existsSync(nvmVersionsDir)) return null;
  let range: unknown;
  try {
    range = (JSON.parse(readFileSync(manifest, "utf-8")) as { engines?: { node?: unknown } }).engines?.node;
  } catch {
    return null; // A PR can carry a broken manifest; its own check reports that.
  }
  if (typeof range !== "string") return null;
  const versions = readdirSync(nvmVersionsDir)
    .map((entry) => entry.replace(/^v/, ""))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && Bun.semver.satisfies(v, range) && existsSync(join(nvmVersionsDir, `v${v}`, "bin", "node")))
    .sort(Bun.semver.order);
  const newest = versions[versions.length - 1];
  return newest ? join(nvmVersionsDir, `v${newest}`, "bin") : null;
}

export function installedNodeMajors(nvmVersionsDir = NVM_VERSIONS_DIR): number[] {
  if (!existsSync(nvmVersionsDir)) return [];
  const majors = readdirSync(nvmVersionsDir).map((entry) => Number(/^v(\d+)\./.exec(entry)?.[1] ?? 0));
  return [...new Set(majors)].filter((major) => major > 0).sort((a, b) => a - b);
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

export function pathWithRepoNode(repoDir: string, basePath = process.env.PATH ?? "", nodeMajor?: number): string {
  const binDir = nodeMajor ? resolveMajorNodeBin(String(nodeMajor), NVM_VERSIONS_DIR) : repoNodeBinDir(repoDir);
  return binDir ? `${binDir}:${basePath}` : basePath;
}
