import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { photoPainterRoutes } from "../src/routes/photopainter.ts";
import { renderSlide } from "../src/services/photopainter.ts";
import type { Photo } from "../src/services/ambient.ts";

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
