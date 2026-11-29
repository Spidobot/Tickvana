import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { CoreDb } from "../schema.js";
import { describeEachDb } from "../testing/index.js";
import { loadConfig, startApp } from "./start.js";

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
    "postgres://tvn:p%40ss%2Fword@host.docker.internal:5432/tvn",
  );
  expect(first.DB_QUERY_URL).toBe(
    "postgres://tvn_query:q@host.docker.internal:5432/tvn",
  );
  expect(first.BASE_URL).toBe("http://localhost:8081");
  // A key is made once and kept: the second app (or a restart) reads it.
  expect(first.SECRET_KEY.length).toBeGreaterThanOrEqual(32);
  expect(readFileSync(join(storage, "secret-key"), "utf8")).toBe(
    first.SECRET_KEY,
  );
  expect(
    loadConfig({ STORAGE_PATH: storage, DB_PASSWORD: "x" }).SECRET_KEY,
  ).toBe(first.SECRET_KEY);
  expect(
    loadConfig({ STORAGE_PATH: storage, DB_TYPE: "mariadb", DB_PASSWORD: "x" })
      .DB_URL,
  ).toBe("mysql://tvn:x@localhost:3306/tvn");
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
