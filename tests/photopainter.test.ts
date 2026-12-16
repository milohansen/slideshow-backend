import { File } from "@google-cloud/storage";
import { status } from "@grpc/grpc-js";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import sharp, { type OverlayOptions } from "sharp";
import { Collections, getFirestore, initFirestore } from "../src/db/firestore.ts";
import { photoPainterRoutes } from "../src/routes/photopainter.ts";
import ui from "../src/routes/ui.tsx";
import { frameDay, renderSlide } from "../src/services/photopainter.ts";
import type { Photo } from "../src/services/ambient.ts";
import { initStorage } from "../src/services/storage.ts";

function portrait(id: string, background: string): Photo {
  return {
    id, width: 480, height: 800,
    load: (): Promise<Buffer> => sharp({
      create: { width: 480, height: 800, channels: 3, background },
    }).png().toBuffer(),
  };
}

test("daily rotation only loads distinct portraits, in stable order", async (): Promise<void> => {
  const rejectLoad = (): never => assert.fail("Unexpected non-portrait download");
  const red = portrait("c", "red");
  const blue = portrait("d", "blue");
  const photos = [
    { id: "a", width: 800, height: 480, load: rejectLoad },
    { id: "b", width: 480, height: 480, load: rejectLoad },
    blue, red, red,
  ];
  const first = await renderSlide(photos, 0);
  assert.notDeepEqual(await renderSlide(photos, 1), first);
  assert.deepEqual(await renderSlide(photos.toReversed(), 2), first);
  await assert.rejects(renderSlide(photos.slice(0, 2), 0), /No portrait photos/);
});

test("a photo that turns landscape after EXIF rotation is skipped, never cropped to portrait", async (): Promise<void> => {
  const sideways = {
    id: "a", width: 480, height: 800,
    load: (): Promise<Buffer> => sharp({
      create: { width: 480, height: 800, channels: 3, background: "red" },
    }).withMetadata({ orientation: 6 }).jpeg().toBuffer(),
  };
  await assert.rejects(renderSlide([sideways], 0), /No portrait photos/);
  const blue = portrait("b", "blue");
  assert.deepEqual(await renderSlide([sideways, blue], 0), await renderSlide([blue], 0));
});

test("one portrait fills the entire PNG using only device colors", async (): Promise<void> => {
  const png = await renderSlide([portrait("a", "red")], 0);
  const image = sharp(png);
  assert.equal((await image.metadata()).format, "png");
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [480, 800, 3]);
  const allowed = new Set([0, 0xffffff, 0xff0000, 0xff00, 0xff, 0xffff00]);
  let correct = 0;
  for (let i = 0; i < data.length; i += 3) {
    const color = data.readUIntBE(i, 3);
    assert.ok(allowed.has(color));
    if (color === 0xff0000) correct++;
  }
  assert.ok(correct > 480 * 800 * 0.85);
});

test("private camera retries a failed Ambient fetch and reuses one daily render", async (t): Promise<void> => {
  const password = randomBytes(32).toString("hex");
  const app = photoPainterRoutes(JSON.stringify({
    source: "ambient", password, deviceId: "frame", client_id: "client", client_secret: "test", refresh_token: "test",
  }));
  const headers = { authorization: `Basic ${Buffer.from(`photopainter:${password}`).toString("base64")}` };
  const image = await portrait("a", "white").load();
  const requests = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit): Promise<Response> => {
    const { hostname, searchParams } = new URL(url);
    if (hostname === "oauth2.googleapis.com") return Response.json({ access_token: "temporary" });
    if (hostname === "photosambient.googleapis.com") {
      assert.equal(searchParams.get("deviceId"), "frame");
      assert.equal(searchParams.has("mediaSourceId"), false);
      assert.equal(new Headers(options.headers).get("Authorization"), "Bearer temporary");
      return Response.json({ mediaItems: [{
        id: "a", mediaFile: { mimeType: "image/jpeg", baseUrl: "https://photos.example/image",
          mediaFileMetadata: { width: 480, height: 800 } },
      }] });
    }
    assert.equal(hostname, "photos.example");
    assert.equal(options.headers, undefined);
    return new Response(new Uint8Array(image));
  });
  assert.equal((await app.request("/daily.png")).status, 401);
  assert.equal(requests.mock.callCount(), 0);
  requests.mock.mockImplementationOnce(async (): Promise<Response> => new Response(null, { status: 403 }));
  assert.equal((await app.request("/daily.png", { headers })).status, 502);
  const response = await app.request("/daily.png", { headers });
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const repeat = await app.request("/daily.png", { headers });
  assert.deepEqual(await repeat.arrayBuffer(), await response.arrayBuffer());
  assert.equal(requests.mock.callCount(), 4);
});

test("the hallway day changes at 6 AM Eastern even on both daylight saving transitions", (): void => {
  for (const boundary of ["2026-03-08T10:00:00Z", "2026-11-01T11:00:00Z"]) {
    const six = Date.parse(boundary);
    assert.equal(frameDay(six - 1) + 1, frameDay(six));
    assert.equal(frameDay(six - 1), frameDay(six - 8 * 3600000));
  }
});

test("the owner's preview, selections and idempotent camera presses share a single portrait until 6 AM", async (t): Promise<void> => {
  const password = randomBytes(32).toString("hex");
  const config = JSON.stringify({ source: "library", password });
  const origin = "https://slideshow.example";
  Object.assign(process.env, {
    GCP_PROJECT_ID: "photopainter-test", FIRESTORE_EMULATOR_HOST: "127.0.0.1:1", GCS_BUCKET_NAME: "test",
    PHOTOPAINTER_CONFIG: config, PHOTOPAINTER_USER_ID: "owner", REDIRECT_URI: `${origin}/auth/google/callback`,
  });
  await initFirestore();
  initStorage();
  let now = Date.parse("2026-12-16T21:00:00Z");
  t.mock.method(Date, "now", (): number => now);
  const colors = new Map([["a", "red"], ["b", "blue"], ["c", "green"], ["private", "black"]]);
  const rows = [...colors.keys()].map((hash): object => ({
    data: (): object => ({
      hash, width: 480, height: 800, storage_path: `gs://test/images/originals/${hash}`,
      origin: "google_photos", status: "ready", blob_hash: hash, user_id: hash === "private" ? "another user" : undefined,
    }),
  }));
  const catalog = { get: async (): Promise<object> => ({ docs: rows }) };
  type State = { readonly id: string; readonly nextAt: number; readonly day: number };
  let state: State | undefined;
  let revision = 0;
  const ref = {
    get: async (): Promise<object> => {
      const read = state;
      return { data: (): State | undefined => read, exists: !!read, updateTime: revision };
    },
    create: async (data: State): Promise<void> => {
      assert.equal(state, undefined);
      state = data;
      revision++;
    },
    update: async (data: State, condition: { lastUpdateTime: number }): Promise<void> => {
      if (condition.lastUpdateTime !== revision) {
        throw Object.assign(new Error("Concurrent write"), { code: status.FAILED_PRECONDITION });
      }
      state = data;
      revision++;
    },
  };
  t.mock.method(getFirestore(), "collection", (name: string): object => {
    if (name === Collections.PHOTOPAINTER) return { doc: (): object => ref };
    if (name === Collections.SOURCES) return { where: (): object => catalog };
    assert.equal(name, Collections.BLOBS);
    return catalog;
  });
  t.mock.method(File.prototype, "download", async function (this: File): Promise<Uint8Array[]> {
    const color = colors.get(this.name.split("/").at(-1) ?? "");
    assert.ok(color);
    return [await portrait("test", color).load()];
  });

  const app = new Hono<{ Variables: { userId: string } }>();
  let user = "";
  app.use("*", async (c, next): Promise<void> => {
    c.set("userId", user);
    await next();
  });
  app.route("/", ui);
  const select = (selection: string, from = origin): Promise<Response> => Promise.resolve(app.request("/photopainter", {
    method: "POST", headers: { origin: from }, body: new URLSearchParams({ selection }),
  }));
  const camera = photoPainterRoutes(config);
  const headers = { authorization: `Basic ${Buffer.from(`photopainter:${password}`).toString("base64")}` };
  const read = async (press = 0): Promise<Buffer> => {
    const response = await camera.request(`/daily.png?next_at=${press}`, { headers });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };

  assert.equal((await app.request("/photopainter")).headers.get("location"), `${origin}/auth/google?returnTo=photopainter`);
  user = "another user";
  assert.equal((await select("next")).status, 403);
  user = "owner";
  assert.equal((await select("next", "https://other.example")).status, 403);
  assert.equal((await select("private")).status, 422);
  assert.equal((await camera.request("/daily.png?next_at=1")).status, 401);
  assert.equal((await camera.request("/daily.png?next_at=bad", { headers })).status, 400);
  assert.equal(revision, 0);
  assert.equal((await select("a")).status, 303);
  const first = await read();
  const preview = await app.request("/photopainter");
  const html = await preview.text();
  assert.match(preview.headers.get("cache-control") ?? "", /no-store/);
  assert.ok(html.includes(`data:image/png;base64,${first.toString("base64")}`));
  assert.ok(!html.includes(password) && !html.includes("/thumbnails/private"));
  assert.equal((html.match(/src="\/photopainter\/thumbnails\//g) ?? []).length, 3);
  const press = now / 1000;
  const [next, retry] = await Promise.all([read(press), read(press)]);
  assert.notDeepEqual(next, first);
  assert.deepEqual(next, retry);
  assert.deepEqual(await read(), next);
  assert.equal(state?.id, "b");
  assert.equal(revision, 2);
  assert.equal((await select("next")).status, 303);
  assert.equal(state?.id, "c");
  assert.notDeepEqual(await read(press), next);
  now = Date.parse("2026-12-17T10:59:59Z");
  await read(press);
  assert.equal(state?.id, "c");
  now += 1000;
  assert.deepEqual(await read(press), first);
  assert.equal(revision, 4);
});

test("gallery thumbnails keep the upright frame crop and recheck access even on cache hits", async (t): Promise<void> => {
  Object.assign(process.env, {
    GCP_PROJECT_ID: "photopainter-test", FIRESTORE_EMULATOR_HOST: "127.0.0.1:1", GCS_BUCKET_NAME: "test",
    PHOTOPAINTER_CONFIG: JSON.stringify({ source: "library", password: randomBytes(32).toString("hex") }),
    PHOTOPAINTER_USER_ID: "owner",
  });
  await initFirestore();
  initStorage();
  const id = "a".repeat(64);
  const url = `/photopainter/thumbnails/${id}`;
  const blob = { hash: id, width: 640, height: 800, storage_path: `gs://test/images/originals/${id}.jpeg` };
  const source = { origin: "google_photos", status: "ready", blob_hash: id, user_id: "" };
  let saved: Buffer | undefined;
  t.mock.method(getFirestore(), "collection", (name: string): object => {
    if (name === Collections.SOURCES) return {
      where: (): object => ({ get: async (): Promise<object> => ({ docs: [{ data: (): object => source }] }) }),
    };
    if (name === Collections.BLOBS) return {
      doc: (): object => ({ get: async (): Promise<object> => ({ exists: true, data: (): object => blob }) }),
    };
    assert.equal(name, Collections.PHOTOPAINTER_THUMBNAILS);
    return { doc: (): object => ({
      get: async (): Promise<object> => ({ exists: !!saved, get: (): Buffer | undefined => saved }),
      set: async ({ jpeg }: { jpeg: Buffer }): Promise<void> => { saved = jpeg; },
    }) };
  });
  // Only the center 480 columns should survive. A square intermediate loses both colored bands.
  const band = (background: string, top: number, height: number): OverlayOptions => ({
    input: { create: { width: 480, height, channels: 3, background } }, left: 80, top,
  });
  const original = await sharp({ create: { width: 640, height: 800, channels: 3, background: "green" } })
    .composite([band("red", 0, 60), band("gray", 60, 680), band("blue", 740, 60)])
    .withMetadata({ orientation: 3 }).jpeg().toBuffer();
  const downloads = t.mock.method(File.prototype, "download", async function (this: File): Promise<Buffer[]> {
    assert.equal(this.name, `images/originals/${id}.jpeg`);
    return [original];
  });
  let user = "";
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use("*", async (c, next): Promise<void> => {
    c.set("userId", user);
    await next();
  });
  app.route("/", ui);
  assert.equal((await app.request(url)).status, 401);
  user = "another user";
  assert.equal((await app.request(url)).status, 403);
  assert.equal(downloads.mock.callCount(), 0);

  user = "owner";
  const response = await app.request(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /private/);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  const jpeg = Buffer.from(await response.arrayBuffer());
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [240, 400]);
  const pixel = (x: number, y: number): number[] => {
    const start = (info.width * y + x) * 3;
    return [...data.subarray(start, start + 3)];
  };
  assert.ok(pixel(5, 10)[2] > 240);
  assert.ok(pixel(235, 390)[0] > 240);
  assert.ok(pixel(120, 200).every((value): boolean => Math.abs(value - 128) < 5));
  assert.deepEqual(Buffer.from(await (await app.request(url)).arrayBuffer()), jpeg);
  source.user_id = "another user";
  assert.equal((await app.request(url)).status, 404);
  assert.equal(downloads.mock.callCount(), 1);
});
