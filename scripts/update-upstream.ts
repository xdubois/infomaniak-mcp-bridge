// Updates the official @infomaniak/mcp-server-* packages listed in src/services/registry.ts
// from npm, then runs typecheck and check:upstream to verify prefixes and argument policy.
//
// Usage:
//   npm run update:upstream             # update Infomaniak packages within semver ranges
//   npm run update:upstream -- --latest # also cross major versions of Infomaniak packages
//   npm run update:upstream -- --all    # update all npm dependencies within semver ranges
//   npm run update:upstream -- --check  # print available upstream updates without changing files
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {ALL_SERVICES} from "../src/services/registry.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const PKG_JSON = path.join(ROOT, "package.json");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

const KNOWN_FLAGS = new Set(["--check", "--latest", "--all", "--help", "-h"]);
const rawArgs = process.argv.slice(2);
const unknown = rawArgs.filter((a) => !KNOWN_FLAGS.has(a));
if (unknown.length || rawArgs.includes("--help") || rawArgs.includes("-h")) {
    const out = unknown.length ? console.error : console.log;
    if (unknown.length) out(`Unknown option(s): ${unknown.join(", ")}\n`);
    out(
        "Usage: npm run update:upstream [-- --check | --latest | --all]\n" +
            "  (default)  update @infomaniak/mcp-server-* within semver ranges, then run typecheck & check:upstream\n" +
            "  --check    check npm for newer @infomaniak/mcp-server-* versions without changing files\n" +
            "  --latest   also cross major versions for @infomaniak/mcp-server-* packages\n" +
            "  --all      update all npm dependencies within semver ranges",
    );
    process.exit(unknown.length ? 2 : 0);
}
const args = new Set(rawArgs);
const checkOnly = args.has("--check");
const allowMajor = args.has("--latest");
const updateAll = args.has("--all");

interface PkgJson {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
}

const readDeps = (): Record<string, string> => {
    const pkg = JSON.parse(fs.readFileSync(PKG_JSON, "utf8")) as PkgJson;
    return {...pkg.dependencies, ...pkg.devDependencies};
};

const upstreamPkgs = [...new Set(Object.values(ALL_SERVICES).map((s) => s.pkg))];
const before = readDeps();

if (checkOnly) {
    let outdated = 0;
    for (const pkg of upstreamPkgs) {
        const current = before[pkg] ?? "(not installed)";
        const latest = execFileSync(NPM, ["view", pkg, "version"], {cwd: ROOT, encoding: "utf8"}).trim();
        const status = current.replace(/^[\^~]/, "") === latest ? "up to date" : `update available -> ${latest}`;
        if (status !== "up to date") outdated++;
        console.log(`${pkg.padEnd(34)} ${current.padEnd(10)} ${status}`);
    }
    console.log(outdated ? `\n${outdated} upstream package(s) have newer versions on npm.` : "\nAll upstream Infomaniak packages are up to date.");
    process.exit(0);
}

const run = (cmdArgs: string[]) => execFileSync(NPM, cmdArgs, {cwd: ROOT, stdio: "inherit"});

if (updateAll) {
    run(["update", "--save"]);
} else if (allowMajor) {
    run(["install", "--save", ...upstreamPkgs.map((p) => `${p}@latest`)]);
} else {
    run(["update", "--save", ...upstreamPkgs]);
}

const after = readDeps();
const changed = Object.keys(after).filter((k) => before[k] !== after[k]);
if (changed.length) {
    console.log("\nUpdated dependencies:");
    for (const k of changed) console.log(`  ${k}: ${before[k] ?? "(new)"} -> ${after[k]}`);
} else {
    console.log("\npackage.json ranges unchanged (package-lock.json may still have refreshed).");
}

console.log("\nVerifying typecheck and upstream policy...");
run(["run", "typecheck"]);
run(["run", "check:upstream"]);
