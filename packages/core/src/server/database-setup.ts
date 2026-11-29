// First start without a database: the app opens anyway and asks for the
// connection in the browser. Once it works, the connection is kept in the
// data folder and the app starts for real on the same port.
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createDb, ping } from "../db/index.js";
import { AppError, createServer } from "./index.js";

const FILE = "database.json";

export const connectionSchema = z.object({
  type: z.enum(["postgres", "mariadb"]),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  name: z.string().trim().min(1).max(64),
  user: z.string().trim().min(1).max(64),
  password: z.string().max(200),
});
export type Connection = z.infer<typeof connectionSchema>;

export function connectionUrl(c: Connection): string {
  const scheme = c.type === "mariadb" ? "mysql" : "postgres";
  const e = encodeURIComponent;
  return `${scheme}://${e(c.user)}:${e(c.password)}@${c.host}:${c.port}/${e(c.name)}`;
}

/** The connection entered in the browser, if any. */
export function savedConnection(storagePath: string): string | undefined {
  const file = join(storagePath, FILE);
  if (!existsSync(file)) return undefined;
  const parsed = z
    .object({ url: z.url() })
    .safeParse(JSON.parse(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data.url : undefined;
}

function saveConnection(storagePath: string, url: string): void {
  const file = join(storagePath, FILE);
  // Readable by the app only: it holds the database password.
  writeFileSync(`${file}.new`, JSON.stringify({ url }), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

/** Connects once. Fails with a message a person can act on. */
async function tryConnection(url: string): Promise<void> {
  const { db } = createDb<unknown>(url);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      ping(db),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("No answer from the database server")),
          10_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await db.destroy().catch(() => {});
  }
}

export interface SetupOptions {
  name: string;
  version: string;
  prefix: string;
  productName: string;
  accent: string;
  port: number;
  storagePath: string;
  webRoot?: string;
  trustProxy?: boolean;
  logger?: boolean;
}

export interface Closable {
  close(): Promise<void>;
}

/**
 * Serves the database form until a connection works, then hands the port
 * to `start`. `current()` is whatever runs at the moment.
 */
export async function serveDatabaseSetup(
  opts: SetupOptions,
  start: (port: number) => Promise<Closable>,
): Promise<{
  current: () => Closable;
  port: () => number;
  started: Promise<Closable>;
}> {
  let current: Closable;
  let port = opts.port;
  let done!: (app: Closable) => void;
  const started = new Promise<Closable>((resolve) => (done = resolve));

  const listen = async (lastError?: string) => {
    const server: FastifyInstance = await createServer({
      name: opts.name,
      version: opts.version,
      prefix: opts.prefix,
      webRoot: opts.webRoot,
      trustProxy: opts.trustProxy,
      logger: opts.logger,
      routes: async (scope) => {
        const r = scope.withTypeProvider<ZodTypeProvider>();
        const open = { permission: "public" as const };
        r.get("/core/branding", { config: open }, async () => ({
          productName: opts.productName,
          accent: opts.accent,
          loginText: "",
          footerText: "",
          logoLightUrl: null,
          logoDarkUrl: null,
          faviconUrl: null,
        }));
        r.get(
          "/core/setup",
          {
            config: open,
            schema: {
              response: {
                200: z.object({
                  needed: z.boolean(),
                  database: z.boolean(),
                  error: z.string().optional(),
                }),
              },
            },
          },
          async () => ({ needed: true, database: false, error: lastError }),
        );
        r.post(
          "/core/setup/database",
          {
            config: open,
            schema: {
              body: connectionSchema,
              response: { 202: z.object({ ok: z.literal(true) }) },
            },
          },
          async (req, reply) => {
            const url = connectionUrl(req.body);
            try {
              await tryConnection(url);
            } catch (error) {
              throw new AppError(
                400,
                "database",
                (error as Error).message || String(error),
              );
            }
            saveConnection(opts.storagePath, url);
            reply.raw.once("finish", () => void switchOver());
            return reply.status(202).send({ ok: true });
          },
        );
      },
    });
    await server.listen({ port, host: "0.0.0.0" });
    current = { close: () => server.close() };
    const address = server.server.address();
    if (typeof address === "object" && address) port = address.port;
  };

  const switchOver = async () => {
    await current.close();
    try {
      current = await start(port);
      done(current);
    } catch (error) {
      // Connected, but could not set up the tables: ask again, say why.
      const message = (error as Error).message || String(error);
      console.error("start with the entered database failed:", error);
      rmSync(join(opts.storagePath, FILE), { force: true });
      await listen(message);
    }
  };

  await listen();
  return { current: () => current, port: () => port, started };
}
