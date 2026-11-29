import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrateCore } from "../migrations/index.js";
import type { CoreDb } from "../schema.js";
import { describeEachDb } from "../testing/index.js";
import { loadConfig, startApp, storedSecretKey } from "./start.js";

it("fills in what a simple installation leaves out", () => {
  const storage = mkdtempSync(join(tmpdir(), "tvn-config-"));
  const first = loadConfig({
    STORAGE_PATH: storage,
    PORT: "8081",
    DB_HOST: "host.docker.internal",
    DB_PASSWORD: "p@ss/word",
    DB_QUERY_PASSWORD: "q",
  });
  expect(first.DB_URL).toBe(
    "postgres://tickvana:p%40ss%2Fword@host.docker.internal:5432/tickvana",
  );
  expect(first.DB_QUERY_URL).toBe(
    "postgres://tickvana_query:q@host.docker.internal:5432/tickvana",
  );
  expect(first.BASE_URL).toBeUndefined();
  // No key: startApp takes it from the database. Nothing is written here.
  expect(first.SECRET_KEY).toBeUndefined();
  expect(readdirSync(storage)).toEqual([]);
  expect(
    loadConfig({ STORAGE_PATH: storage, DB_TYPE: "mariadb", DB_PASSWORD: "x" })
      .DB_URL,
  ).toBe("mysql://tickvana:x@localhost:3306/tickvana");
  // A key file from 0.1.1 or 0.1.2 is still used.
  writeFileSync(join(storage, "secret-key"), "k".repeat(64) + "\n");
  expect(
    loadConfig({ STORAGE_PATH: storage, DB_PASSWORD: "x" }).SECRET_KEY,
  ).toBe("k".repeat(64));
});

it("names every configuration problem", () => {
  expect(() =>
    loadConfig({ PORT: "99999", SECRET_KEY: "x".repeat(32) }),
  ).toThrow(/DB_URL[\s\S]*PORT|PORT[\s\S]*DB_URL/);
  expect(
    loadConfig({
      DB_URL: "postgres://u:p@h/d",
      BASE_URL: "http://localhost",
      SECRET_KEY: "x".repeat(32),
    }).PORT,
  ).toBe(3000);
});

describeEachDb<CoreDb>("startApp", (t) => {
  it("generates one secret key for both apps and keeps it", async () => {
    await migrateCore(t);
    await t.db
      .deleteFrom("core_setting")
      .where("key", "=", "secret_key")
      .execute();
    // Tickvana and Nuvenna start at the same moment.
    const [a, b, c] = await Promise.all([
      storedSecretKey(t.db),
      storedSecretKey(t.db),
      storedSecretKey(t.db),
    ]);
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect([b, c]).toEqual([a, a]);
    expect(await storedSecretKey(t.db)).toBe(a); // a restart
  });

  it("migrates, listens, and reports the database in health", async () => {
    const app = await startApp(
      {
        name: "track",
        version: "0.0.0",
        prefix: "/tickvana",
        routes: () => async () => {},
      },
      {
        DB_URL: t.url,
        PORT: 0,
        BASE_URL: "http://localhost",
        SECRET_KEY: "x".repeat(32),
        TRUST_PROXY: false,
        STORAGE_PATH: "/data",
        MAX_UPLOAD_MB: 50,
        ROLE: "web",
      },
    );
    try {
      const address = app.server.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const up = await fetch(`http://127.0.0.1:${port}/tickvana/api/health`);
      expect(up.status).toBe(200);
      expect(
        await app.database.db.selectFrom("core_user").selectAll().execute(),
      ).toEqual([]);

      await app.database.db.destroy();
      const down = await fetch(`http://127.0.0.1:${port}/tickvana/api/health`);
      expect(down.status).toBe(503);
    } finally {
      await app.server.close();
    }
  });

  it("as worker runs jobs without listening", async () => {
    let ran = 0;
    const app = await startApp(
      {
        name: "track",
        version: "0.0.0",
        prefix: "/tickvana",
        routes: ({ queue }) => {
          queue.job("ping", async () => void ran++);
          return async () => {};
        },
      },
      {
        DB_URL: t.url,
        PORT: 0,
        BASE_URL: "http://localhost",
        SECRET_KEY: "x".repeat(32),
        TRUST_PROXY: false,
        STORAGE_PATH: "/data",
        MAX_UPLOAD_MB: 50,
        ROLE: "worker",
      },
    );
    try {
      expect(app.server.server.listening).toBe(false);
      await app.queue.enqueue(app.database.db, "ping", {});
      await expect.poll(() => ran, { timeout: 10_000 }).toBe(1);
    } finally {
      await app.close();
    }
  });
});
