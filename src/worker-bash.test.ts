import assert from "node:assert/strict";
import { rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { closeDurableRuntime, getDurableRuntime, workerCodingTools } from "./durable-runtime.ts";
import { closeWorkerCodemode, workerCodemode } from "./worker-codemode.ts";

const MAX = 3600, LONG = 120_000;

/** The timeouts the environment was given. A test cannot wait an hour: `run` shortens what is run, never what is reported. */
let given: (number | undefined)[] = [], run = (timeout: number | undefined) => timeout;
const exec = NodeExecutionEnv.prototype.exec;
NodeExecutionEnv.prototype.exec = function (this: NodeExecutionEnv, command, options, context) {
  given.push(options?.timeout);
  return exec.call(this, command, { ...options, timeout: run(options?.timeout) }, context);
};

/** One worker whose model makes one call; resolves with the tool result the model is shown. */
async function call(tool: "bash" | "codemode", args: Record<string, string | number>, abortAfter?: boolean) {
  given = [];
  const id = `memory-${crypto.randomUUID()}`;
  const ctx = { cwd: tmpdir(), sessionManager: { getSessionId: () => id, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined } } as never;
  const extensions = [await workerCodingTools(), workerCodemode()];
  try {
    const runtime = await getDurableRuntime(ctx, "bash", extensions);
    const faux = fauxProvider();
    runtime.models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const model = faux.getModel();
    const worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions } }, BACKGROUND_CONTEXT);
    const submission = await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    if (abortAfter) {
      while (!given.length) await new Promise<void>((resolve) => setImmediate(resolve));
      await worker.abort(BACKGROUND_CONTEXT);
    }
    await submission.wait(BACKGROUND_CONTEXT);
    const entry = (await worker.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT)).items.find((item) => item.kind === "pi.tool-result")!;
    const message = entry.model![0] as { content: { type: string; text: string }[]; isError: boolean; nestedCalls?: unknown };
    return { text: message.content.map((item) => item.text).join("\n"), isError: message.isError };
  } finally {
    await closeDurableRuntime(ctx, "bash");
    run = (timeout) => timeout;
  }
}
/** A script that returns what its bash call gave it, or the whole error it got. */
const script = (args: Record<string, string | number>) => call("codemode", { code: `try { return JSON.stringify(await tools.bash(${JSON.stringify(args)})) } catch (error) { return "CAUGHT<" + error.message + ">" }` });
/** The error the script caught, without what the harness says after it. */
const caught = (text: string) => /CAUGHT<([\s\S]*?)>(?=\n<harness>|$)/.exec(text)![1]!;
const lines = (text: string, part: string) => text.split(part).length - 1;

test.after(async () => { NodeExecutionEnv.prototype.exec = exec; await closeWorkerCodemode(); });

test("bash says that the timeout is in seconds, its default, its maximum and where longer work goes", async () => {
  const bash = (await workerCodingTools()).tools!.find((tool) => tool.name === "bash")!;
  const timeout = (bash.parameters as { properties: { timeout: { description: string } } }).properties.timeout.description;
  for (const said of [bash.description, timeout]) assert.match(said, /in seconds[\s\S]*600[\s\S]*3600/);
  assert.match(bash.description, /pi-background/);
});

test("a call of the model gets at most 3600 seconds and is told when its timeout was lowered, however it ends", async () => {
  const exact = await call("bash", { command: "echo fine", timeout: MAX });
  assert.deepEqual(given, [MAX]);
  assert.doesNotMatch(exact.text, /was asked/);
  const above = await call("bash", { command: "echo fine", timeout: MAX + 1 });
  assert.deepEqual(given, [MAX]);
  assert.match(above.text, /fine[\s\S]*\[warn\] The timeout is in seconds: 3601 was asked, the maximum of 3600 was used/);
  assert.equal(above.isError, false);
  const failed = await call("bash", { command: "exit 3", timeout: LONG });
  assert.match(failed.text, /120000 was asked[\s\S]*Command exited with code 3/);
  assert.equal(failed.isError, true);
  run = () => 0.3;
  const late = await call("bash", { command: "echo before-the-end; sleep 5", timeout: LONG });
  assert.match(late.text, /120000 was asked[^\n]*\n\[error\] Command timed out after 3600 seconds\n<\/harness>$/);
  assert.equal(lines(late.text, "before-the-end"), 1, "the output is shown once");
  assert.equal(late.isError, true);
});

test("a script's call is lowered too: its value is unchanged, and the script's own result says so", async () => {
  for (const command of ["echo fine", "echo fine; exit 3"]) {
    const result = await script({ command, timeout: LONG });
    assert.deepEqual(given, [MAX]);
    const value = JSON.parse(/\{"output".*\}/.exec(result.text)![0]);
    assert.equal(value.output, "fine\n");
    assert.equal(value.exitCode, command.includes("exit") ? 3 : 0);
    assert.match(result.text, /\[warn\] tools\.bash: the timeout is in seconds; 1 call\(s\) asked for up to 120000, the maximum of 3600 was used/);
  }
  assert.doesNotMatch((await script({ command: "true", timeout: MAX })).text, /timeout is in seconds/);
  const two = await call("codemode", { code: "await tools.bash({ command: 'true', timeout: 5000 }); await tools.bash({ command: 'true', timeout: 9000 }); return 1" });
  assert.match(two.text, /2 call\(s\) asked for up to 9000/);
});

test("a script's timeout error holds the end of the output, between two lines that say it timed out", async () => {
  const short = caught((await script({ command: "echo one; echo two; sleep 5", timeout: 0.3 })).text);
  assert.equal(short, "Command timed out after 0.3 seconds\nOutput:\none\ntwo\n\nCommand timed out after 0.3 seconds");
  const none = caught((await script({ command: "sleep 5", timeout: 0.3 })).text);
  assert.equal(none, "Command timed out after 0.3 seconds\nNo output.\n\nCommand timed out after 0.3 seconds");
  run = () => 0.3;
  const lowered = caught((await script({ command: "echo one; sleep 5", timeout: LONG })).text);
  assert.match(lowered, /^Command timed out after 3600 seconds\nThe timeout is in seconds: 120000 was asked[^\n]*\nOutput:\none\n\nCommand timed out after 3600 seconds$/);
});

test("a long output keeps its end, says it was cut and names the file with all of it", async () => {
  const error = caught((await script({ command: "seq 1 20000; sleep 20", timeout: 2 })).text);
  const found = /^Command timed out after 2 seconds\nFull output: ([^\n]+)\nThe end of the output \(earlier output was cut\):\n([\s\S]*)\n\nCommand timed out after 2 seconds$/.exec(error);
  assert.ok(found, error.slice(0, 300));
  rmSync(found[1]!);
  rmdirSync(dirname(found[1]!));
  assert.ok(found[2]!.endsWith("19999\n20000"));
  assert.equal(found[2]!.length, 8000);
  const wide = caught((await script({ command: "printf 'a'; for i in $(seq 1 5000); do printf '\\xf0\\x9f\\x98\\x80'; done; sleep 20", timeout: 2 })).text);
  assert.match(wide, /earlier output was cut\):\n(\u{1F600})+\n\n/u, "no character is split at the cut");
});

test("an abort and a timeout that is no number of seconds end as before", async () => {
  const aborted = await call("bash", { command: "sleep 30", timeout: LONG }, true);
  assert.match(aborted.text, /abort/i);
  assert.doesNotMatch(aborted.text, /timed out/);
  for (const timeout of [0, -1]) assert.match((await call("bash", { command: "true", timeout })).text, /Invalid timeout: must be a finite number of seconds/);
  assert.match((await script({ command: "true", timeout: 0 })).text, /CAUGHT<Invalid timeout: must be a finite number of seconds>/);
});
