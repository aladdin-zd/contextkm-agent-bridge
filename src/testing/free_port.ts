import { createServer, type AddressInfo } from "node:net";

// fetch() refuses a list of "bad ports", all of them at or below this one. Windows can be set
// to hand out such ports for listen(0), which made tests fail at random.
const HIGHEST_BLOCKED_PORT = 10080;

export async function freePort(): Promise<number> {
  for (;;) {
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    if (port > HIGHEST_BLOCKED_PORT) return port;
  }
}
