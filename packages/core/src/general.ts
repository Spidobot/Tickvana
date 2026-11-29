// Installation-wide settings an administrator changes in the app, not in the
// container: the public address and the largest attachment.
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Kysely } from "kysely";
import { z } from "zod";
import { SYSTEM_ADMIN } from "./permissions/index.js";
import type { CoreDb } from "./schema.js";
import { getSetting, setSetting } from "./settings.js";

const SETTING = "general";

const storedSchema = z.object({
  /** e.g. https://work.example.org. Empty: the start-up default. */
  publicAddress: z.string().default(""),
  /** Empty (0): the start-up default. */
  maxUploadMb: z.number().int().min(0).default(0),
});

export interface General {
  /** Origin for links in mails and other messages, e.g. https://work.example.org */
  readonly origin: string;
  readonly maxBytes: number;
  /** Re-reads the stored values; the other app may have changed them. */
  refresh(): Promise<void>;
  /** Stores the address of the first visit, unless one is set already. */
  learn(origin: string): Promise<void>;
  stop(): void;
}

/**
 * Live values, refreshed every half minute, so a change made in one app
 * reaches the other. `fallback` comes from the environment (BASE_URL,
 * MAX_UPLOAD_MB).
 */
export async function createGeneral(
  db: Kysely<CoreDb>,
  fallback: { origin: string; maxUploadMb: number; learn: boolean },
  refreshMs = 30_000,
): Promise<General> {
  let stored = storedSchema.parse({});
  const general: General = {
    get origin() {
      return stored.publicAddress || fallback.origin;
    },
    get maxBytes() {
      return (stored.maxUploadMb || fallback.maxUploadMb) * 1024 * 1024;
    },
    async refresh() {
      stored = await getSetting(db, SETTING, storedSchema);
    },
    async learn(origin) {
      if (!fallback.learn) return;
      await general.refresh();
      if (stored.publicAddress) return;
      stored = { ...stored, publicAddress: origin };
      await setSetting(db, SETTING, stored);
    },
    stop: () => clearInterval(timer),
  };
  await general.refresh().catch(() => {}); // before migrations, in offline mode
  const timer = setInterval(
    () => void general.refresh().catch(() => {}),
    refreshMs,
  );
  timer.unref();
  return general;
}

/** Admin API under /core/settings/general. */
export async function installGeneralRoutes(
  scope: FastifyInstance,
  db: Kysely<CoreDb>,
  general: General,
): Promise<void> {
  const config = { permission: SYSTEM_ADMIN };
  const publicSchema = z.object({
    publicAddress: z.string(),
    maxUploadMb: z.number(),
  });
  const read = async () => {
    await general.refresh();
    return {
      publicAddress: general.origin,
      maxUploadMb: Math.round(general.maxBytes / 1024 / 1024),
    };
  };
  const r = scope.withTypeProvider<ZodTypeProvider>();

  r.get(
    "/core/settings/general",
    { config, schema: { response: { 200: publicSchema } } },
    read,
  );

  r.put(
    "/core/settings/general",
    {
      config,
      schema: {
        body: z
          .object({
            publicAddress: z
              .url({ protocol: /^https?$/ })
              .max(300)
              .transform((u) => new URL(u).origin),
            maxUploadMb: z.number().int().min(1).max(10_240),
          })
          .partial(),
        response: { 200: publicSchema },
      },
    },
    async (req) => {
      const current = await getSetting(db, SETTING, storedSchema);
      await setSetting(db, SETTING, { ...current, ...req.body });
      return read();
    },
  );
}
