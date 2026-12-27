import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createTestQueue } from "./testing.ts";
import { openTraceQueue, type Trace } from "./trace-queue.ts";

let queue: Awaited<ReturnType<typeof createTestQueue>>;
let log: ReturnType<typeof vi.spyOn>;
const cleanUps: (() => unknown)[] = [];

beforeEach(async () => {
  queue = await createTestQueue();
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0).reverse()) await cleanUp();
  await queue.drop();
  vi.restoreAllMocks();
});

function open(address = queue.address) {
  const opened = openTraceQueue(address);
  cleanUps.push(() => opened.close());
  return opened;
}

const newTrace = (): Trace => ({
  id: randomUUID(),
  startedAt: new Date(),
  status: 200,
  durationMs: 1,
});

/** The IDs of the traces that wait in Redis, oldest first. */
async function waiting() {
  const events = await queue.redis.xRange(queue.address.name, "-", "+");
  return (events ?? []).map(({ message }) => JSON.parse(message.trace ?? "").id);
}

/** An address that behaves like Redis only while we want it to. */
async function startProxy(onConnection: (caller: Socket) => void, port = 0) {
  const sockets = new Set<Socket>();
  const server = createServer((caller) => {
    sockets.add(caller.on("error", () => {}));
    onConnection(caller);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const stop = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  cleanUps.push(stop);
  return { port: (server.address() as AddressInfo).port, stop };
}

function toRedis(caller: Socket) {
  const { hostname, port } = new URL(queue.address.url);
  const redis = connect(Number(port), hostname).on("error", () => {});
  caller.pipe(redis).pipe(caller);
}

const addressAt = (port: number) => ({ ...queue.address, url: `redis://127.0.0.1:${port}` });

test("adds traces in order", async () => {
  const traces = [newTrace(), newTrace(), newTrace()];
  const opened = open();
  for (const trace of traces) opened.add(trace);

  await vi.waitFor(async () => expect(await waiting()).toEqual(traces.map(({ id }) => id)));
  expect(opened.dropped).toBe(0);
});

test("while Redis is away, keeps the first thousand and counts the rest", async () => {
  // Nothing listens at this address until later.
  const { port, stop } = await startProxy(() => {});
  stop();
  const opened = open(addressAt(port));
  const traces = Array.from({ length: 1005 }, newTrace);
  const start = performance.now();
  for (const trace of traces) opened.add(trace);
  // The caller never waits.
  expect(performance.now() - start).toBeLessThan(200);

  await vi.waitFor(() => expect(opened.dropped).toBe(5));
  // Longer than the 5 seconds after which the client gives up by itself.
  await sleep(5500);
  await startProxy(toRedis, port);
  await vi.waitFor(
    async () => expect(await waiting()).toEqual(traces.slice(0, 1000).map(({ id }) => id)),
    { timeout: 5000 },
  );
  expect(opened.dropped).toBe(5);
}, 15_000);

test("has room again once Redis has taken what waited", async () => {
  const opened = open();
  for (const total of [900, 1800]) {
    for (let i = 0; i < 900; i++) opened.add(newTrace());
    await vi.waitFor(async () => expect(await waiting()).toHaveLength(total));
  }

  expect(opened.dropped).toBe(0);
});

test("comes back by itself after a lost connection", async () => {
  const first = await startProxy(toRedis);
  const opened = open(addressAt(first.port));
  const [before, after] = [newTrace(), newTrace()];
  opened.add(before);
  await vi.waitFor(async () => expect(await waiting()).toEqual([before.id]));
  first.stop();
  await vi.waitFor(() => expect(log).toHaveBeenCalled());
  opened.add(after);
  await startProxy(toRedis, first.port);

  await vi.waitFor(async () => expect(await waiting()).toEqual([before.id, after.id]), {
    timeout: 5000,
  });
});

test.each([
  ["frozen", () => {}],
  ["hanging up on everyone", (caller: Socket) => void caller.destroy()],
])("a Redis that is %s doesn't hold up a restart", async (_name, onConnection) => {
  const { port } = await startProxy(onConnection);
  const opened = openTraceQueue(addressAt(port));
  for (let i = 0; i < 3; i++) opened.add(newTrace());
  const start = performance.now();
  await opened.close();

  expect(performance.now() - start).toBeLessThan(2000);
  await vi.waitFor(() => expect(opened.dropped).toBe(3));
});

test("sends what still waits before it closes", async () => {
  const opened = openTraceQueue(queue.address);
  const traces = Array.from({ length: 50 }, newTrace);
  for (const trace of traces) opened.add(trace);
  await opened.close();

  expect(await waiting()).toEqual(traces.map(({ id }) => id));
  expect(opened.dropped).toBe(0);
});

test("counts what no longer fits into Redis, instead of pushing out older traces", async () => {
  const fill = `for i = 1, 99999 do redis.call("XADD", KEYS[1], "*", "trace", "{}") end`;
  await queue.redis.eval(fill, { keys: [queue.address.name] });
  const opened = open();
  opened.add(newTrace());
  opened.add(newTrace());

  await vi.waitFor(() => expect(opened.dropped).toBe(1));
  expect(await queue.redis.xLen(queue.address.name)).toBe(100_000);
});
