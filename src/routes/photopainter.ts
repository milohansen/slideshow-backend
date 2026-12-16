import { Hono, type Context } from "hono";
import { basicAuth } from "hono/basic-auth";
import { ambientPhotos, type FrameConfig } from "../services/ambient.ts";
import { librarySlide, renderSlide } from "../services/photopainter.ts";

function parseConfig(value: string): FrameConfig {
  const config: unknown = JSON.parse(value);
  if (!config || typeof config !== "object" || !("password" in config)
    || typeof config.password !== "string" || config.password.length < 32 || !("source" in config)) {
    throw new Error("Invalid PhotoPainter password");
  }
  if (config.source === "library") return { source: "library", password: config.password };
  if (config.source !== "ambient" || !("client_id" in config) || !("client_secret" in config)
    || !("refresh_token" in config) || !("deviceId" in config)) {
    throw new Error("Invalid PhotoPainter source configuration");
  }
  const { client_id, client_secret, refresh_token, deviceId, password } = config;
  if (typeof client_id !== "string" || !client_id || typeof client_secret !== "string" || !client_secret
    || typeof refresh_token !== "string" || !refresh_token || typeof deviceId !== "string" || !deviceId) {
    throw new Error("Missing PhotoPainter Ambient credentials");
  }
  return { source: "ambient", client_id, client_secret, refresh_token, deviceId, password };
}

export function frameControlsEnabled(): boolean {
  const config = process.env.PHOTOPAINTER_CONFIG;
  return Boolean(config && process.env.PHOTOPAINTER_USER_ID && parseConfig(config).source === "library");
}

export function photoPainterRoutes(value: string | undefined): Hono {
  const app = new Hono();
  if (!value) return app;
  const config = parseConfig(value);
  let cached: { readonly day: number; readonly png: Promise<Buffer> } | undefined;
  async function ambientImage(source: FrameConfig & { source: "ambient" }): Promise<Buffer> {
    const day = Math.floor(Date.now() / 86400000);
    if (cached?.day !== day) {
      cached = { day, png: ambientPhotos(source).then((items): Promise<Buffer> => renderSlide(items, day)) };
    }
    const current = cached;
    try {
      return await current.png;
    } catch (error) {
      if (cached === current) cached = undefined;
      throw error;
    }
  }

  app.get("/daily.png", basicAuth({ username: "photopainter", password: config.password }), async (c: Context): Promise<Response> => {
    const press = c.req.query("next_at") ?? "0";
    if (!/^\d{1,10}$/.test(press) || Number(press) > Date.now() / 1000 + 10) {
      return c.json({ error: "Invalid Next portrait timestamp" }, 400);
    }
    if (Number(press) && (c.req.method !== "GET" || c.req.header("Sec-Fetch-Site") || c.req.header("Origin"))) {
      return c.json({ error: "Only the Home Assistant camera can request a new portrait" }, 403);
    }
    try {
      const image = config.source === "ambient"
        ? await ambientImage(config)
        : (await librarySlide({ nextAt: Number(press) })).png;
      return c.body(new Uint8Array(image), 200, { "Content-Type": "image/png", "Cache-Control": "private, no-store" });
    } catch (error) {
      console.error("PhotoPainter image failed:", error instanceof Error ? error.message : "Unknown error");
      return c.json({ error: "Unable to prepare PhotoPainter image" }, 502);
    }
  });
  return app;
}
