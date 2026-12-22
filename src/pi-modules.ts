import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const PI = "@earendil-works/pi-coding-agent";

/** The folder of the Pi package a `pi` command in `bin` starts: the current release of Pi's own installer, or the npm package the command links to. */
export function piPackageIn(bin: string): string | undefined {
  try {
    const install = join(bin, "..", "install"), current = join(install, "current-version");
    if (existsSync(join(bin, "pi")) && existsSync(current)) {
      const release = join(install, "releases", readFileSync(current, "utf8").trim(), "node_modules", PI);
      return existsSync(join(release, "package.json")) ? release : undefined;
    }
    for (let dir = dirname(realpathSync(join(bin, "pi"))); dir !== dirname(dir); dir = dirname(dir)) {
      const file = join(dir, "package.json");
      if (existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === PI) return dir;
    }
  } catch { /* no pi here */ }
  return undefined;
}

/** The installed Pi, looked for where its installer puts it, beside this Node.js (npm's global commands) and on PATH: a scheduler's PATH often lacks it. */
function piPackage(): string {
  const bins = [join(homedir(), ".pi", "agent", "bin"), dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
  for (const bin of bins) { const found = piPackageIn(bin); if (found) return found; }
  throw new Error("Pi is not installed where this command can find it; put the folder of the pi command on PATH");
}

/**
 * Lets a command that runs outside Pi use Pi's own packages. Pi installs an extension without them, since its loader
 * supplies them inside Pi; here a package this one lacks is taken from the installed Pi. Call it before importing one.
 */
export function usePiModules() {
  let pi: string | undefined;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !/^(?:@earendil-works\/|typebox(?:\/|$))/.test(specifier)) throw error;
        return nextResolve(specifier, { ...context, parentURL: pathToFileURL(join(pi ??= piPackage(), "package.json")).href });
      }
    },
  });
}
