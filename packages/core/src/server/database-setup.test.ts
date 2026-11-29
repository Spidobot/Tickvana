import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { CoreDb } from "../schema.js";
import { describeEachDb } from "../testing/index.js";
import { savedConnection } from "./database-setup.js";
import { startOrSetup } from "./start.js";

const def = {
  name: "nuvenna",
  version: "0",
  prefix: "/nuvenna",
  brand: { productName: "Nuvenna", accent: "#0f9d8a" },
  routes: () => async () => {},
};

describeEachDb<CoreDb>("database setup in the browser", (t) => {
  const storage = mkdtempSync(join(tmpdir(), "tvn-dbsetup-"));
  let running: Awaited<ReturnType<typeof startOrSetup>> | undefined;
  afterAll(() => running?.current().close());

  it("asks for the database, connects, and starts on the same port", async () => {
    // Nothing set but the data folder: what the Unraid template gives.
    running = await startOrSetup(def, { STORAGE_PATH: storage, PORT: "0" });
    const base = `http://127.0.0.1:${running.port()}`;
    const api = (path: string, body?: object) =>
      fetch(`${base}/nuvenna/api/core${path}`, {
        method: body ? "POST" : "GET",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });

    expect(await (await api("/setup")).json()).toEqual({
      needed: true,
      database: false,
    });
    expect((await (await api("/branding")).json()).productName).toBe("Nuvenna");

    const url = new URL(t.url);
    const connection = {
      type: url.protocol === "mysql:" ? "mariadb" : "postgres",
      host: url.hostname,
      port: Number(url.port),
      name: url.pathname.slice(1),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    const wrong = await api("/setup/database", {
      ...connection,
      password: "falsch",
    });
    expect(wrong.status).toBe(400);
    expect(existsSync(join(storage, "database.json"))).toBe(false);

    expect((await api("/setup/database", connection)).status).toBe(202);
    // The app itself now answers on the same address, with its tables.
    await expect
      .poll(
        async () =>
          (await api("/setup").then(
            (r) => r.json(),
            () => null,
          )) as unknown,
        { timeout: 30_000, interval: 300 },
      )
      .toEqual({ needed: true });
    expect(savedConnection(storage)).toBe(
      `${url.protocol === "mysql:" ? "mysql" : "postgres"}://${url.username}:${url.password}@${url.hostname}:${url.port}${url.pathname}`,
    );
  });
});
