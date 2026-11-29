import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
} from "fastify";
import type { Kysely } from "kysely";
import { z } from "zod";
import {
  installAttachments,
  type Attachments,
  type AttachmentOwner,
  storeAttachment,
} from "../attachments/index.js";
import { installAuth } from "../auth/routes.js";
import { decryptSecret, encryptSecret } from "../settings.js";
import {
  createResetToken,
  createSession,
  hashPassword,
  normalizeEmail,
} from "../auth/store.js";
import { uuidv7 } from "../db/id.js";
import {
  createPermissions,
  installPermissionRoutes,
  type Permissions,
} from "../permissions/index.js";
import {
  installBrandingRoutes,
  type BrandDefaults,
} from "../branding/index.js";
import { createDb, ping, type Database } from "../db/index.js";
import { createGeneral, installGeneralRoutes } from "../general.js";
import { createMailer, installMailRoutes, type Mailer } from "../mail/index.js";
import { installSystemRoutes } from "../system/index.js";
import { migrateCore } from "../migrations/index.js";
import {
  createNotifier,
  installNotificationRoutes,
  type Notifier,
} from "../notifications/index.js";
import {
  createQueryEngine,
  installQueryRoutes,
  groupsTable,
  usersTable,
  type SavedQueries,
  type QueryEngine,
} from "../query/index.js";
import { installSavedQueries } from "../query/saved.js";
import { installDashboards } from "../query/dashboards.js";
import { createQueue, type Queue } from "../queue/index.js";
import type { CoreDb } from "../schema.js";
import { installUserRoutes } from "../users/index.js";
import {
  installWebhookDelivery,
  installWebhookRoutes,
} from "../webhooks/index.js";
import { serveDatabaseSetup, savedConnection } from "./database-setup.js";
import { AppError, createServer } from "./index.js";

const configSchema = z.object({
  DB_URL: z.url(),
  /**
   * Public address, e.g. https://work.example.org. Optional: administrators
   * set it in the app, and the first visit's address is kept until then.
   */
  BASE_URL: z.url().optional(),
  /**
   * Signs reset links and encrypts stored credentials. Optional: generated
   * once and kept in the database when missing.
   */
  SECRET_KEY: z.string().min(32).optional(),
  /**
   * Whether X-Forwarded-* headers count. Unset: from proxies on private
   * networks only, which suits a proxy manager on the same server or LAN.
   */
  TRUST_PROXY: z.stringbool().optional(),
  /** all: API and background jobs in one process. web / worker: only one of them. */
  ROLE: z.enum(["all", "web", "worker"]).default("all"),
  /** Where attachments are stored. Mount a volume here. */
  STORAGE_PATH: z.string().default("/data"),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  /** Directory of the built web app. Unset in API-only setups and tests. */
  WEB_ROOT: z.string().optional(),
  /**
   * Connection for the SQL query engine, with a database role that can only
   * read. Without it, queries run on the main connection and only system
   * administrators may write them.
   */
  DB_QUERY_URL: z.url().optional(),
  /** Queries of the SQL engine are stopped after this many milliseconds. */
  QUERY_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  /** SQL statements a client may run per minute. */
  QUERY_RATE_PER_MINUTE: z.coerce.number().int().min(1).default(60),
});
type ParsedConfig = z.infer<typeof configSchema>;
export type Config = ParsedConfig & { SECRET_KEY: string };
/** The settings without a default, plus any others to override. */
export type StartConfig = Pick<ParsedConfig, "DB_URL"> & Partial<ParsedConfig>;

/**
 * Fills what a simple installation (Unraid, one docker run) leaves out:
 * - DB_URL from DB_TYPE, DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME,
 *   else the connection entered in the browser (see database-setup.ts);
 *   DB_QUERY_URL from DB_QUERY_USER and DB_QUERY_PASSWORD;
 * - SECRET_KEY: when missing, startApp generates one and keeps it in the
 *   database, so both apps share it without sharing a folder.
 */
function withDefaults(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  const db = (user: string | undefined, password: string | undefined) => {
    const type =
      env.DB_TYPE === "mysql" || env.DB_TYPE === "mariadb"
        ? "mysql"
        : "postgres";
    const port = env.DB_PORT ?? (type === "mysql" ? "3306" : "5432");
    return `${type}://${encodeURIComponent(user ?? "")}:${encodeURIComponent(password ?? "")}@${env.DB_HOST ?? "localhost"}:${port}/${encodeURIComponent(env.DB_NAME ?? "tickvana")}`;
  };
  if (!out.DB_URL && env.DB_PASSWORD)
    out.DB_URL = db(env.DB_USER ?? "tickvana", env.DB_PASSWORD);
  if (!out.DB_QUERY_URL && env.DB_QUERY_PASSWORD)
    out.DB_QUERY_URL = db(
      env.DB_QUERY_USER ?? "tickvana_query",
      env.DB_QUERY_PASSWORD,
    );
  // Entered in the browser on the first start.
  const storage = env.STORAGE_PATH ?? "/data";
  if (!out.DB_URL) out.DB_URL = savedConnection(storage);
  // Installations from 0.1.1 and 0.1.2 kept a generated key in a file.
  const file = join(storage, "secret-key");
  if (!out.SECRET_KEY && existsSync(file))
    out.SECRET_KEY = readFileSync(file, "utf8").trim();
  return out;
}

const SECRET_KEY_SETTING = "secret_key";

/**
 * The key generated for an installation without SECRET_KEY. Kept in the
 * database both apps share: whichever starts first stores it (the primary
 * key lets only one insert win), the other reads it.
 */
export async function storedSecretKey(db: Kysely<CoreDb>): Promise<string> {
  const read = async () => {
    const row = await db
      .selectFrom("core_setting")
      .select("value_json")
      .where("key", "=", SECRET_KEY_SETTING)
      .executeTakeFirst();
    return row ? (JSON.parse(row.value_json) as string) : undefined;
  };
  const found = await read();
  if (found) return found;
  await db
    .insertInto("core_setting")
    .values({
      key: SECRET_KEY_SETTING,
      value_json: JSON.stringify(randomBytes(48).toString("base64")),
      updated_at: new Date(),
    })
    .execute()
    .catch(() => {}); // the other app stored one first
  const stored = await read();
  if (!stored) throw new Error("Could not store the generated secret key");
  return stored;
}

/** Reads and validates the start-up variables. Fails with all problems at once. */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ParsedConfig {
  const parsed = configSchema.safeParse(withDefaults(env));
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export interface AppDefinition {
  name: string;
  version: string;
  prefix: string;
  /** Product name and accent colour until an administrator sets a brand. */
  brand?: BrandDefaults;
  /** Receives the open database so routes can close over it. */
  routes: (ctx: AppContext) => FastifyPluginAsync;
  /** App-specific migrations, run after the core ones. */
  migrate?: (database: Database<CoreDb>) => Promise<unknown>;
}

/** What an app gets to build its routes from. */
export interface AppContext {
  database: Database<CoreDb>;
  permissions: Permissions;
  /** Events and background jobs. Register subscribers and job handlers while building routes. */
  queue: Queue;
  /** Register who may read and write attachments of your entity types. */
  attachments: Attachments;
  mailer: Mailer;
  /** The SQL query engine. Register your virtual tables while building routes. */
  query: QueryEngine;
  /** Saved queries: load and run one with a user's rights. For boards, queues and widgets. */
  savedQueries: SavedQueries;
  /** Tell users about events, and register how your events read. */
  notifier: Notifier;
  /** Accounts for flows outside the admin pages, such as portal sign-up. */
  accounts: Accounts;
  /** Encrypts stored credentials with SECRET_KEY. */
  secrets: {
    encrypt(plain: string): string;
    decrypt(stored: string): string;
    /** HMAC of a value, for links that must not be forged. */
    sign(value: string): string;
  };
  /** Public address of this app, e.g. https://work.example.org/tickvana */
  baseUrl: string;
}

export interface Accounts {
  /**
   * Creates an active account. Without a password, mails a link to choose
   * one (valid seven days). Throws 409 when the address is taken.
   */
  create(input: {
    email: string;
    displayName: string;
    kind: "internal" | "customer";
    locale: string;
    password?: string;
    /** Named in the invitation mail. */
    invitedBy?: string;
    /** false: no mail; the person can still set a password through "forgot password". */
    invite?: boolean;
  }): Promise<string>;
  /** Starts a session for the user and sets its cookie on the reply. */
  signIn(reply: FastifyReply, userId: string): Promise<void>;
}

export interface RunningApp {
  server: FastifyInstance;
  database: Database<CoreDb>;
  queue: Queue;
  notifier: Notifier;
  savedQueries: SavedQueries;
  close: () => Promise<void>;
}

/** Opens the database, migrates, and listens. Shared by Tickvana and Nuvenna. */
export async function startApp(
  def: AppDefinition,
  /** Defaults to the environment. Tests pass the required settings plus what they want to change. */
  given: StartConfig = loadConfig(),
  /** Build the server without touching the database or the network. For the API description. */
  offline = false,
): Promise<RunningApp> {
  const { DB_URL, BASE_URL, SECRET_KEY, STORAGE_PATH } = given;
  const parsed = {
    ...loadConfig({ DB_URL, BASE_URL, SECRET_KEY, STORAGE_PATH }),
    ...given,
  };
  const database = createDb<CoreDb>(parsed.DB_URL);
  try {
    if (!offline) {
      await migrateCore(database);
      await def.migrate?.(database);
    }
    const config: Config = {
      ...parsed,
      SECRET_KEY:
        parsed.SECRET_KEY ??
        (offline
          ? randomBytes(48).toString("base64")
          : await storedSecretKey(database.db)),
    };
    const permissions = createPermissions(database.db);
    const queue = createQueue(database.db, {
      onError: (error, job) =>
        server?.log.error({ err: error, job }, "job failed"),
    });
    // Public address and upload limit: set by an administrator in the app,
    // until then what the environment says.
    const general = await createGeneral(database.db, {
      origin: config.BASE_URL
        ? new URL(config.BASE_URL).origin
        : `http://localhost:${config.PORT}`,
      maxUploadMb: config.MAX_UPLOAD_MB,
      // An address set in the environment is not replaced by the first visit's.
      learn: !config.BASE_URL,
    });
    const brand = def.brand ?? { productName: def.name, accent: "#4f6bff" };
    const mailer = createMailer(database.db, config.SECRET_KEY, queue, brand);
    installWebhookDelivery({
      db: database.db,
      queue,
      secretKey: config.SECRET_KEY,
    });
    const setPasswordUrl = (token: string) =>
      `${general.origin}${def.prefix}/reset-password?token=${encodeURIComponent(token)}`;
    const queryDb = config.DB_QUERY_URL
      ? createDb<unknown>(config.DB_QUERY_URL)
      : undefined;
    const query = createQueryEngine({
      db: (queryDb ?? database).db as Kysely<unknown>,
      dialect: database.dialect,
      permissions,
      isolated: queryDb !== undefined,
      timeoutMs: config.QUERY_TIMEOUT_MS,
    });
    query.register(usersTable(database.db));
    query.register(groupsTable(database.db));
    // Routes are installed later; apps get a handle that works once they are.
    const saved: { current?: SavedQueries } = {};
    const notifier = createNotifier(database.db, queue, mailer, {
      secretKey: config.SECRET_KEY,
      get origin() {
        return general.origin;
      },
      apiBase: `${def.prefix}/api`,
    });
    // Owners are registered while routes are built, the routes that use them come later.
    const owners: [string, AttachmentOwner][] = [];
    const cookie: { set?: (reply: FastifyReply, token: string) => void } = {};
    const accounts: Accounts = {
      async create(input) {
        const now = new Date();
        const row: CoreDb["core_user"] = {
          id: uuidv7(),
          email: normalizeEmail(input.email),
          display_name: input.displayName,
          password_hash: input.password
            ? await hashPassword(input.password)
            : null,
          kind: input.kind,
          active: true,
          locale: input.locale,
          timezone: "UTC",
          created_at: now,
          updated_at: now,
        };
        await database.db.transaction().execute(async (trx) => {
          const taken = await trx
            .selectFrom("core_user")
            .select("id")
            .where("email", "=", row.email)
            .executeTakeFirst();
          if (taken)
            throw new AppError(
              409,
              "conflict",
              "This e-mail address is already in use",
            );
          await trx.insertInto("core_user").values(row).execute();
          await queue.emit(trx, {
            type: "user.created",
            actorId: null,
            entityType: "user",
            entityId: row.id,
          });
        });
        if (!input.password && input.invite !== false) {
          const invite = await createResetToken(
            database.db,
            config.SECRET_KEY,
            row.email,
            now,
            7 * 24 * 3600_000,
          );
          const de = row.locale.startsWith("de");
          const by = input.invitedBy;
          await mailer.send(database.db, {
            to: row.email,
            subject: de
              ? "Dein Zugang ist eingerichtet"
              : "Your access is ready",
            body: [
              de
                ? `${by ? `${by} hat` : "Wir haben"} einen Zugang für dich angelegt. Der Link gilt sieben Tage.`
                : `${by ? `${by} created` : "We created"} an account for you. The link is valid for seven days.`,
            ],
            action: {
              label: de ? "Passwort festlegen" : "Choose a password",
              url: setPasswordUrl(invite!.token),
            },
          });
        }
        return row.id;
      },
      async signIn(reply, userId) {
        cookie.set!(reply, await createSession(database.db, userId));
      },
    };
    const appRoutes = def.routes({
      accounts,
      secrets: {
        encrypt: (plain) => encryptSecret(config.SECRET_KEY, plain),
        decrypt: (stored) => decryptSecret(config.SECRET_KEY, stored),
        sign: (value) =>
          createHmac("sha256", config.SECRET_KEY)
            .update(value)
            .digest("base64url"),
      },
      get baseUrl() {
        return `${general.origin}${def.prefix}`;
      },
      database,
      permissions,
      queue,
      mailer,
      notifier,
      query,
      savedQueries: {
        load: (...args) => saved.current!.load(...args),
        run: (...args) => saved.current!.run(...args),
        sendSubscriptions: (...args) =>
          saved.current!.sendSubscriptions(...args),
      },
      attachments: {
        registerOwner: (type, owner) => void owners.push([type, owner]),
        store: (input) =>
          storeAttachment(
            {
              db: database.db,
              storagePath: config.STORAGE_PATH,
              get maxBytes() {
                return general.maxBytes;
              },
            },
            input,
          ),
      },
    });
    const server: FastifyInstance = await createServer({
      name: def.name,
      version: def.version,
      prefix: def.prefix,
      routes: async (scope) => {
        const { setSessionCookie } = await installAuth(scope, {
          db: database.db,
          permissions,
          publicOrigin: () => general.origin,
          secretKey: config.SECRET_KEY,
          sendPasswordReset: (user, token) => {
            const de = user.locale.startsWith("de");
            return mailer.send(database.db, {
              to: user.email,
              subject: de ? "Passwort zurücksetzen" : "Reset your password",
              body: [
                de
                  ? "Für dein Konto wurde ein neues Passwort angefordert. Der Link gilt eine Stunde."
                  : "A new password was requested for your account. The link is valid for one hour.",
                de
                  ? "Wenn du das nicht warst, kannst du diese Nachricht ignorieren."
                  : "If this was not you, you can ignore this message.",
              ],
              action: {
                label: de ? "Neues Passwort setzen" : "Set a new password",
                url: setPasswordUrl(token),
              },
            });
          },
        });
        cookie.set = setSessionCookie;
        await installPermissionRoutes(scope, database.db, permissions);
        await installMailRoutes(scope, database.db, config.SECRET_KEY, mailer);
        await installGeneralRoutes(scope, database.db, general);
        await installSystemRoutes(scope, {
          db: database.db,
          secretKey: config.SECRET_KEY,
        });
        await installNotificationRoutes(scope, database.db, notifier);
        await installWebhookRoutes(scope, {
          db: database.db,
          queue,
          secretKey: config.SECRET_KEY,
        });
        await installQueryRoutes(scope, query, config.QUERY_RATE_PER_MINUTE);
        saved.current = await installSavedQueries(scope, {
          db: database.db,
          engine: query,
          permissions,
          queue,
          mailer,
          queryUrl: (id) => `${general.origin}${def.prefix}/queries/${id}`,
        });
        await installDashboards(scope, {
          db: database.db,
          permissions,
          saved: () => saved.current!,
        });
        await installUserRoutes(scope, {
          db: database.db,
          permissions,
          queue,
          mailer,
          secretKey: config.SECRET_KEY,
          setPasswordUrl,
        });
        const attachments = await installAttachments(scope, {
          db: database.db,
          storagePath: config.STORAGE_PATH,
          get maxBytes() {
            return general.maxBytes;
          },
        });
        for (const [type, owner] of owners)
          attachments.registerOwner(type, owner);
        await installBrandingRoutes(scope, {
          learnAddress: (origin) => general.learn(origin),
          db: database.db,
          permissions,
          attachments,
          apiBase: `${def.prefix}/api`,
          defaults: brand,
          setSessionCookie,
        });
        await scope.register(appRoutes);
      },
      trustProxy: config.TRUST_PROXY,
      webRoot: config.WEB_ROOT,
      ready: () => ping(database.db),
      logger: process.env.NODE_ENV !== "test",
    });
    await server.ready();
    if (config.DB_QUERY_URL && !offline) {
      // The read-only role may read exactly what the virtual tables need.
      const role = decodeURIComponent(new URL(config.DB_QUERY_URL).username);
      try {
        for (const g of query.grants())
          await database.dialect.grantSelect(
            database.db,
            role,
            g.table,
            g.columns,
          );
      } catch (error) {
        server.log.warn(
          { err: error, role, grants: query.grants() },
          "could not grant the query role its tables: grant SELECT on the listed tables by hand",
        );
      }
    }
    if (!offline) {
      if (config.ROLE !== "worker")
        await server.listen({ port: config.PORT, host: "0.0.0.0" });
      if (config.ROLE !== "web") await queue.start();
    }
    const close = async () => {
      general.stop();
      await queue.stop();
      await queryDb?.db.destroy();
      await server.close();
      await database.db.destroy();
    };
    return {
      server,
      database,
      queue,
      notifier,
      savedQueries: saved.current!,
      close,
    };
  } catch (err) {
    await database.db.destroy();
    throw err;
  }
}

/**
 * Starts the app, or without a database the form that asks for one; the app
 * follows on the same port once the connection works.
 */
export async function startOrSetup(
  def: AppDefinition,
  env: Record<string, string | undefined> = process.env,
): Promise<{ current: () => { close(): Promise<void> }; port: () => number }> {
  if (withDefaults(env).DB_URL) {
    const app = await startApp(def, loadConfig(env));
    const address = app.server.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { current: () => app, port: () => port };
  }
  const rest = configSchema.omit({ DB_URL: true }).parse(withDefaults(env));
  const brand = def.brand ?? { productName: def.name, accent: "#4f6bff" };
  return serveDatabaseSetup(
    {
      name: def.name,
      version: def.version,
      prefix: def.prefix,
      productName: brand.productName,
      accent: brand.accent,
      port: rest.PORT,
      storagePath: rest.STORAGE_PATH,
      webRoot: rest.WEB_ROOT,
      trustProxy: rest.TRUST_PROXY,
      logger: process.env.NODE_ENV !== "test",
    },
    (port) => startApp(def, { ...loadConfig(env), PORT: port }),
  );
}

/** Entry point for a container: start, and shut down cleanly on SIGTERM/SIGINT. */
export async function runApp(def: AppDefinition): Promise<void> {
  const running = await startOrSetup(def);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(
      signal,
      () =>
        void running
          .current()
          .close()
          .then(() => process.exit(0)),
    );
  }
}

/** The OpenAPI document of an app, for generating the web client. Needs no database. */
export async function openApiSpec(def: AppDefinition): Promise<object> {
  const app = await startApp(
    def,
    loadConfig({
      // Never connected to: nothing queries in offline mode.
      DB_URL: "postgres://offline:offline@127.0.0.1:1/offline",
      BASE_URL: "http://localhost",
      SECRET_KEY: "offline".repeat(5),
    }),
    true,
  );
  try {
    return app.server.swagger();
  } finally {
    await app.close();
  }
}
