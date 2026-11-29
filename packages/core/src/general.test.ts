import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrateCore } from "./migrations/index.js";
import type { CoreDb } from "./schema.js";
import { startApp, type RunningApp } from "./server/start.js";
import { describeEachDb } from "./testing/index.js";

// Opened as on a home server: by IP and port, no BASE_URL anywhere.
const HOST = "192.168.1.10:8081";
const ORIGIN = `http://${HOST}`;

describeEachDb<CoreDb>("general settings", (t) => {
  let running: RunningApp;
  let app: FastifyInstance;
  let cookie = "";

  beforeAll(async () => {
    await migrateCore(t);
    running = await startApp(
      {
        name: "tickvana",
        version: "0",
        prefix: "/tickvana",
        brand: { productName: "Tickvana", accent: "#3d5af1" },
        routes: () => async () => {},
      },
      {
        DB_URL: t.url,
        PORT: 0,
        SECRET_KEY: "g".repeat(32),
        ROLE: "web",
        STORAGE_PATH: mkdtempSync(join(tmpdir(), "tvn-general-")),
        MAX_UPLOAD_MB: 1,
      },
    );
    app = running.server;
  });
  afterAll(() => running?.close());

  const call = (
    method: "GET" | "POST" | "PUT",
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/tickvana/api/core${url}`,
      payload,
      headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    });

  const upload = async (bytes: number) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)]), "big.bin");
    const body = new Response(form);
    return app.inject({
      method: "POST",
      url: "/tickvana/api/core/attachments?ownerType=branding&ownerId=logo-light",
      payload: Buffer.from(await body.arrayBuffer()),
      headers: {
        host: HOST,
        origin: ORIGIN,
        cookie,
        "content-type": body.headers.get("content-type")!,
      },
    });
  };

  it("keeps the first visit's address and the app's own name", async () => {
    expect((await call("GET", "/settings/general")).statusCode).toBe(401);
    const setup = await call("POST", "/setup", {
      email: "admin@example.org",
      displayName: "Admin",
      password: "ein langes passwort",
      // What the set-up form sends unchanged.
      productName: "Tickvana",
      accent: "#3D5AF1",
    });
    expect(setup.statusCode).toBe(201);
    cookie = /tvn_session=[^;]+/.exec(String(setup.headers["set-cookie"]))![0];

    expect((await call("GET", "/settings/general")).json()).toEqual({
      publicAddress: ORIGIN,
      maxUploadMb: 1,
    });
    // Nothing stored: Nuvenna keeps its own name.
    expect(
      await t.db
        .selectFrom("core_setting")
        .select("key")
        .where("key", "=", "branding")
        .execute(),
    ).toEqual([]);
  });

  it("lets an administrator change address and upload limit without a restart", async () => {
    const big = 1.5 * 1024 * 1024;
    expect((await upload(big)).statusCode).toBe(413);

    const saved = await call("PUT", "/settings/general", {
      publicAddress: "https://work.example.org/anything",
      maxUploadMb: 2,
    });
    expect(saved.json()).toEqual({
      publicAddress: "https://work.example.org",
      maxUploadMb: 2,
    });
    expect((await upload(big)).statusCode).toBe(201);
    expect(
      (await call("PUT", "/settings/general", { maxUploadMb: 0 })).statusCode,
    ).toBe(400);
  });
});
