import { JobsClient } from "@google-cloud/run";
import { File } from "@google-cloud/storage";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { getFirestore, initFirestore } from "../src/db/firestore.ts";
import { targetFileId } from "../src/processor.ts";
import photos from "../src/routes/photos.ts";
import processing from "../src/routes/processing.ts";
import type { PickedMediaItem } from "../src/services/google-photos.ts";
import { initStorage } from "../src/services/storage.ts";
import { runJob } from "../src/services/jobs.ts";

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

test("processing only targets devices using variants, even if none remain", async (t): Promise<void> => {
  process.env.GCP_PROJECT_ID = "picker-test";
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:1";
  await initFirestore();
  const devices = [
    { id: "hallway-frame", generate_variants: false },
    { id: "kitchen-display", generate_variants: undefined },
  ];
  t.mock.method(getFirestore(), "collection", (): object => ({
    orderBy: (): object => ({
      get: async (): Promise<object> => ({
        docs: devices.map((device): object => ({
          id: device.id,
          get: (field: keyof typeof device): unknown => device[field],
          data: (): object => device,
        })),
      }),
    }),
    doc: (): object => ({ get: async (): Promise<object> => ({ data: (): object => ({ id: "photo" }) }) }),
  }));

  const start = async (): Promise<{ devices: { id: string }[]; source: { id: string } }> =>
    (await processing.request("/photo/start", { method: "POST" })).json();
  assert.deepEqual((await start()).devices.map(({ id }): string => id), ["kitchen-display"]);
  devices.pop();
  const result = await start();
  assert.deepEqual(result.devices, []);
  assert.equal(result.source.id, "photo");
});

test("a large selection uses one execution and every task receives its own source", async (t): Promise<void> => {
  const ids = Array.from({ length: 163 }, (_, i): string => `source-${i}`);
  const jobs = t.mock.method(JobsClient.prototype, "runJob", async (): Promise<{ readonly name: string }[]> => [{ name: "job" }]);
  await runJob(ids);
  assert.equal(jobs.mock.callCount(), 1);
  const { overrides } = jobs.mock.calls[0].arguments[0];
  assert.equal(overrides.taskCount, ids.length);
  const [variable] = overrides.containerOverrides[0].env;
  const env = { [variable.name]: variable.value };
  assert.deepEqual(ids.map((_, i): string => targetFileId({ ...env, CLOUD_RUN_TASK_INDEX: String(i) })), ids);
  assert.throws((): string => targetFileId({ ...env, CLOUD_RUN_TASK_INDEX: "163" }), /task index/);
  assert.equal(targetFileId({ TARGET_FILE_ID: "single" }), "single");
});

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
      limit: (): object => ({
        get: async (): Promise<object> => ({ docs: id === "duplicate" ? [{ data: (): object => ({ status: "ready" }) }] : [] }),
      }),
    }),
    doc: (id: string): object => ({ id, set: async (source: { readonly external_id: string }): Promise<void> => { staged.push(source.external_id); } }),
  }));
  t.mock.method(getFirestore(), "runTransaction", (claim: (tx: object) => Promise<string[]>): Promise<string[]> => claim({
    getAll: async (...refs: { readonly id: string }[]): Promise<object[]> =>
      refs.map((ref): object => ({ ref, id: ref.id, get: (): string => "staged" })),
    update: (): void => {},
  }));

  let active = 0;
  let peak = 0;
  let bytes = 0;
  t.mock.method(File.prototype, "createWriteStream", (): Writable => new Writable({
    write(chunk, _encoding, done): void {
      bytes += chunk.length;
      done();
    },
    final(done): void {
      setImmediate().then((): void => {
        active--;
        done();
      });
    },
  }));
  const jobs = t.mock.method(JobsClient.prototype, "runJob", async (): Promise<{ readonly name: string }[]> => [{ name: "job" }]);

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
  assert.equal(jobs.mock.callCount(), 1);
  assert.equal(jobs.mock.calls[0].arguments[0].overrides.taskCount, selection.length);
  assert.equal(bytes, selection.length * "original".length);
  assert.deepEqual(downloads.sort(), ["/failed=d", ...selection.map(({ id }): string => `/${id}=d`)].sort());
  assert.deepEqual(staged.sort(), selection.map(({ id }): string => id).sort());
});
