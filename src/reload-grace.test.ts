import assert from "node:assert/strict";
import test from "node:test";
import { RELOAD_GRACE_MS, reloadGrace } from "./reload-grace.ts";

const counted = () => {
  const live = new Set<number>();
  let next = 0;
  return { live, register: () => { const id = next++; live.add(id); return () => { live.delete(id); }; } };
};

test("a reload withdraws after the grace unless offered again; any other shutdown withdraws at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { live, register } = counted(), grace = reloadGrace(register);
  grace.offer();
  grace.offer();
  assert.equal(live.size, 1, "offering twice registers once");
  grace.shutdown("reload");
  // Pi installs missing packages before it starts the next instance.
  t.mock.timers.tick(30_000);
  assert.equal(live.size, 1, "a slow reload keeps the registration");
  t.mock.timers.tick(RELOAD_GRACE_MS - 30_001);
  grace.offer();
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.equal(live.size, 1, "an offer within the grace keeps the registration");
  grace.shutdown("reload");
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.equal(live.size, 0);
  grace.offer();
  grace.shutdown("quit");
  assert.equal(live.size, 0);
});
