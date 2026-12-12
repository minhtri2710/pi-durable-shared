import assert from "node:assert/strict";
import test from "node:test";
import { DELEGATION_ROUTING } from "./delegation-routing.ts";

test("the routing guideline names every delegation tool", () => {
  for (const tool of ["orchestrator_plan", "teamwork_workflow", "run_workflow", "swarm"]) assert.match(DELEGATION_ROUTING, new RegExp(`\\b${tool}\\b`));
});
