#!/usr/bin/env node
/**
 * Convenience wrapper for the OpenCode-native V2 plugin installer. Resolves the
 * nested SDK dependencies when needed, then forwards every argument unchanged:
 *
 *   npm run setup:opencode:v2                     # global install (default)
 *   npm run setup:opencode:v2 -- --dry-run
 *   npm run setup:opencode:v2 -- --project /path  # project-local install
 *   npm run setup:opencode:v2 -- uninstall        # global uninstall
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Apex V2 requires Node 22.13 or newer (found ${process.version}).`);
  process.exit(1);
}

const args = process.argv.slice(2);
const command = args[0] === "install" || args[0] === "uninstall" ? args.shift() : "install";
const dryRun = args.includes("--dry-run");
const sdk = path.join(repo, "opencode/v2/node_modules/@opencode/plugin/package.json");

if (!existsSync(sdk) && !dryRun) {
  console.log("Installing Apex V2 SDK dependencies...");
  const npm = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
    ["ci", "--prefix", "opencode/v2", "--ignore-scripts", "--no-fund"],
    { cwd: repo, stdio: "inherit" });
  if (npm.error) {
    console.error("Unable to run npm: " + npm.error.message);
    process.exit(1);
  }
  if (npm.status !== 0) process.exit(npm.status ?? 1);
}

const result = spawnSync(process.execPath,
  [path.join(repo, "opencode/v2/install.mjs"), command, ...args],
  { cwd: process.cwd(), stdio: "inherit", env: process.env });
if (result.error) {
  console.error("Unable to run the Apex V2 installer: " + result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 0);
