import assert from "node:assert/strict";
import { test } from "node:test";

import { withInterrupt } from "../src/interrupt.ts";

const listeners = () => process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");

test("the first signal aborts, a second one is left to its usual effect", async () => {
  const before = listeners();
  const aborted = await withInterrupt(async (signal) => {
    assert.equal(listeners(), before + 2);
    process.emit("SIGINT");
    assert.equal(listeners(), before, "nothing holds back a second signal");
    return signal.aborted;
  });
  assert.equal(aborted, true);
  await assert.rejects(
    withInterrupt(() => Promise.reject(new Error("task"))),
    /task/,
  );
  assert.equal(listeners(), before);
});
