import { Hono, type Context } from "hono";
import { basicAuth } from "hono/basic-auth";
import { ambientPhotos, type FrameConfig } from "../services/ambient.ts";
import { chooseSlide, importedPhotos, renderSlide } from "../services/photopainter.ts";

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

export function photoPainterRoutes(value: string | undefined): Hono {
  const app = new Hono();
  if (!value) return app;
  const config = parseConfig(value);
  let cached: { readonly day: number; readonly png: Promise<Buffer> } | undefined;
  app.get("/daily.png", basicAuth({ username: "photopainter", password: config.password }), async (c: Context): Promise<Response> => {
    const day = Math.floor(Date.now() / 86400000);
    if (cached?.day !== day) {
      const photos = config.source === "ambient" ? ambientPhotos(config) : importedPhotos();
      cached = { day, png: photos.then((items): Promise<Buffer> => renderSlide(chooseSlide(items, day))) };
    }
    const current = cached;
    try {
      const image = await current.png;
      return c.body(new Uint8Array(image), 200, { "Content-Type": "image/png", "Cache-Control": "private, no-store" });
    } catch (error) {
      if (cached === current) cached = undefined;
      console.error("PhotoPainter image failed:", error instanceof Error ? error.message : "Unknown error");
      return c.json({ error: "Unable to prepare PhotoPainter image" }, 502);
    }
  });
  return app;
}
