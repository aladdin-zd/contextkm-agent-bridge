import test from "node:test";
import assert from "node:assert/strict";
import { RelayBroker, RelayPublicToolExecutor } from "./relay.js";

test("relay executor queues public tool requests for a local agent result", async () => {
  const broker = new RelayBroker(5000);
  const principal = { userId: "usr_a", deviceId: "dev_a" };
  const executor = new RelayPublicToolExecutor(broker, principal);
  const pending = executor.execute("list_tasks", {});
  const otherDevice = await broker.poll({ userId: "usr_b", deviceId: "dev_b" }, 10);
  assert.equal(otherDevice, null);
  const request = await broker.poll(principal, 1000);

  assert.ok(request);
  assert.equal(request.tool, "list_tasks");
  assert.deepEqual(request.input, {});
  assert.equal(request.deviceId, "dev_a");

  assert.throws(() => broker.resolve({ userId: "usr_b", deviceId: "dev_b" }, request.id, { tasks: [] }));
  broker.resolve(principal, request.id, { tasks: [] });
  assert.deepEqual(await pending, { tasks: [] });
  assert.deepEqual(broker.stats(), {
    pending: 0,
    inflight: 0,
    waitingPolls: 0,
    lastPollAt: broker.stats().lastPollAt,
    lastResultAt: broker.stats().lastResultAt,
  });
});
