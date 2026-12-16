import { JobsClient } from "@google-cloud/run";
import { File } from "@google-cloud/storage";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { getFirestore, initFirestore } from "../src/db/firestore.ts";
import photos from "../src/routes/photos.ts";
import type { PickedMediaItem } from "../src/services/google-photos.ts";
import { initStorage } from "../src/services/storage.ts";

const app = new Hono<{ Variables: { accessToken: string } }>();
app.use("*", async (c, next): Promise<void> => {
  c.set("accessToken", "picker-test");
  await next();
});
app.route("/", photos);

function photo(id: string): PickedMediaItem {
  return {
    id, type: "PHOTO", createTime: "2026-01-01T00:00:00Z",
    mediaFile: {
      baseUrl: `https://photos.example/${id}`, filename: `${id}.jpg`, mimeType: "image/jpeg",
      mediaFileMetadata: { width: 600, height: 900 },
    },
  };
}

const video = { ...photo("video"), type: "VIDEO" };

test("preview authorizes the first 12 photos across pages and isolates thumbnail failures", async (t): Promise<void> => {
  const thumbnails: string[] = [];
  const selection = Array.from({ length: 14 }, (_, i): PickedMediaItem => photo(String(i)));
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit): Promise<Response> => {
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer picker-test");
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/v1/sessions/demo") return Response.json({ mediaItemsSet: true });
    if (pathname === "/v1/mediaItems") {
      return Response.json(searchParams.has("pageToken")
        ? { mediaItems: selection.slice(1) }
        : { mediaItems: [video, selection[0]], nextPageToken: "more" });
    }
    thumbnails.push(pathname);
    if (pathname === "/1=w400-h400") return new Response(null, { status: 403 });
    return new Response("thumbnail", { headers: { "Content-Type": "image/jpeg" } });
  });

  const response = await app.request("/picker/demo/media");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const data = await response.json();
  assert.equal(data.count, 14);
  assert.deepEqual(data.mediaItems, selection);
  assert.deepEqual(thumbnails, selection.slice(0, 12).map(({ id }): string => `/${id}=w400-h400`));
  assert.equal(data.previews.length, 12);
  assert.equal(data.previews[0], `data:image/jpeg;base64,${Buffer.from("thumbnail").toString("base64")}`);
  assert.equal(data.previews[1], null);
  assert.equal(data.previews[2], data.previews[0]);
});

test("video-only selections have no previews and cannot start an import", async (t): Promise<void> => {
  const requests = t.mock.method(globalThis, "fetch", async (url: string): Promise<Response> =>
    Response.json(url.includes("/sessions/") ? { mediaItemsSet: true } : { mediaItems: [video] }));
  const response = await app.request("/picker/demo/media");
  assert.deepEqual(await response.json(), { success: true, count: 0, mediaItems: [], previews: [] });
  assert.equal((await app.request("/picker/demo/ingest", { method: "POST" })).status, 400);
  assert.equal(requests.mock.callCount(), 4);
});

test("ingest streams originals with bounded concurrency, skips duplicates and reports failures in order", async (t): Promise<void> => {
  process.env.GCP_PROJECT_ID = "picker-test";
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:1";
  process.env.GCS_BUCKET_NAME = "picker-test";
  await initFirestore();
  initStorage();
  const staged: string[] = [];
  t.mock.method(getFirestore(), "collection", (): object => ({
    where: (_field: string, _op: string, id: string): object => ({
      get: async (): Promise<object> => ({ docs: id === "duplicate" ? [{}] : [] }),
    }),
    doc: (): object => ({ set: async (source: { readonly external_id: string }): Promise<void> => { staged.push(source.external_id); } }),
  }));

  let active = 0;
  let peak = 0;
  let bytes = 0;
  let dispatched = 0;
  t.mock.method(File.prototype, "createWriteStream", (): Writable => new Writable({
    write(chunk, _encoding, done): void {
      bytes += chunk.length;
      done();
    },
  }));
  t.mock.method(JobsClient.prototype, "runJob", async (): Promise<{ readonly name: string }[]> => {
    await setImmediate();
    active--;
    dispatched++;
    return [{ name: "job" }];
  });

  const selection = Array.from({ length: 12 }, (_, i): PickedMediaItem => photo(String(i)));
  const downloads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit): Promise<Response> => {
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer picker-test");
    const { pathname } = new URL(url);
    if (pathname === "/v1/sessions/demo") return Response.json({ mediaItemsSet: true });
    if (pathname === "/v1/mediaItems") {
      return Response.json({ mediaItems: [video, photo("duplicate"), photo("failed"), ...selection] });
    }
    downloads.push(pathname);
    if (pathname === "/failed=d") return new Response(null, { status: 403 });
    peak = Math.max(peak, ++active);
    const response = new Response("original");
    t.mock.method(response, "arrayBuffer", (): never => assert.fail("Original buffered in memory"));
    return response;
  });

  const response = await app.request("/picker/demo/ingest", { method: "POST" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.success, false);
  assert.deepEqual([data.total, data.ingested, data.skipped, data.failed], [14, 12, 1, 1]);
  assert.deepEqual(data.details.map(({ id }: { id: string }): string => id), ["duplicate", "failed", ...selection.map(({ id }): string => id)]);
  assert.equal(data.details[0].status, "skipped");
  assert.match(data.details[1].message, /403/);
  assert.ok(peak > 0 && peak <= 4);
  assert.equal(dispatched, selection.length);
  assert.equal(bytes, selection.length * "original".length);
  assert.deepEqual(downloads.sort(), ["/failed=d", ...selection.map(({ id }): string => `/${id}=d`)].sort());
  assert.deepEqual(staged.sort(), selection.map(({ id }): string => id).sort());
});
