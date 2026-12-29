import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneWorkspace } from "./sandbox.ts";

/** These tests boot a microVM, which cannot nest: inside the sandbox's own guest (marked by the variable only it sets) they skip. */
export const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

/** A repository with one commit, a fake home with a secret next to it, and a listener on the host's loopback. */
export async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-")));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "init");
  const key = join(root, "home", ".ssh", "id");
  await mkdir(join(root, "home", ".ssh"), { recursive: true });
  await writeFile(key, "PRIVATE");
  const server = createServer((socket) => { socket.on("error", () => {}); socket.end("hi"); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  // Not what keeps the run alive: a test whose second fixture fails never reaches the first one's done().
  server.unref();
  const port = (server.address() as { port: number }).port;
  const ws = await cloneWorkspace(repo, git("rev-parse", "HEAD"), join(root, "task"))
    .catch(async (error) => { server.close(); await rm(root, { recursive: true, force: true }); throw error; });
  const connect = (host: string) => `node -e 'require("net").connect(${port}, "${host}").on("data", () => process.exit(0)).on("error", () => process.exit(7)); setTimeout(() => process.exit(8), 3000)'`;
  return { root, repo, key, ws, connect, done: async () => { server.close(); await rm(root, { recursive: true, force: true }); } };
}
