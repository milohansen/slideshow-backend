import { status } from "@grpc/grpc-js";
import { aitjcizeSpectra6Palette, ditherImage, replaceColors, type CanvasLike } from "epdoptimize";
import sharp, { type Sharp } from "sharp";
import { Collections, getFirestore } from "../db/firestore.ts";
import { getBlob, getSourcesByStatus, getSourcesForBlob, listBlobs } from "../db/helpers-firestore.ts";
import type { Blob, Source } from "../db/types.ts";
import type { Photo } from "./ambient.ts";
import { parseGCSUri, readFile } from "./storage.ts";

const width = 480;
const height = 800;

function sharedImport(source: Source): boolean {
  return source.status === "ready" && source.origin === "google_photos" && !source.user_id;
}

function originalPhoto(blob: Blob): Photo {
  return {
    id: blob.hash,
    width: blob.width,
    height: blob.height,
    load: async (): Promise<Uint8Array> => {
      const gcs = parseGCSUri(blob.storage_path);
      if (!gcs || gcs.bucket !== process.env.GCS_BUCKET_NAME || !gcs.path.startsWith("images/originals/")) {
        throw new Error("Invalid PhotoPainter original path");
      }
      return readFile(gcs.path);
    },
  };
}

export async function importedPhotos(): Promise<Photo[]> {
  const [sources, blobs] = await Promise.all([getSourcesByStatus("ready"), listBlobs()]);
  const imported = new Set(sources.filter(sharedImport).map((source): string | undefined => source.blob_hash));
  return blobs.filter((blob): boolean => imported.has(blob.hash)).map(originalPhoto);
}

function isPortrait(photo: Pick<Photo, "width" | "height">): boolean {
  return photo.width > 0 && photo.height > photo.width;
}

export function portraits(photos: readonly Photo[]): Photo[] {
  const unique = new Map(photos.map((photo): [string, Photo] => [photo.id, photo]));
  return [...unique.values()]
    .filter(isPortrait)
    .sort((a, b): number => a.id.localeCompare(b.id));
}

type Portrait = { readonly id: string; readonly image: Sharp };

async function loadPortrait(photo: Photo): Promise<Portrait | null> {
  // Stored dimensions can precede EXIF rotation. Check the upright image before cropping.
  const image = sharp(await photo.load());
  const { autoOrient } = await image.metadata();
  return autoOrient.height > autoOrient.width ? { id: photo.id, image: image.autoOrient() } : null;
}

async function choosePortrait(photos: readonly Photo[], start: number): Promise<Portrait> {
  for (let offset = 0; offset < photos.length; offset++) {
    const portrait = await loadPortrait(photos[(start + offset) % photos.length]);
    if (portrait) return portrait;
  }
  throw new Error("No portrait photos available for PhotoPainter");
}

export async function renderSlide(photos: readonly Photo[], day: number): Promise<Buffer> {
  const portrait = await choosePortrait(portraits(photos), day);
  return renderPortrait(portrait.image);
}

function frameCrop(portrait: Sharp, scale: number): Sharp {
  return portrait.resize(width * scale, height * scale, { fit: "cover", position: "centre" })
    .flatten({ background: "white" }).toColourspace("srgb");
}

// Limit full-resolution downloads and decodes when a gallery opens on a cold cache.
const thumbnailQueue: (() => void)[] = [];
let activeThumbnails = 0;

export async function portraitThumbnail(id: string): Promise<Buffer | null> {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const ref = getFirestore().collection(Collections.PHOTOPAINTER_THUMBNAILS).doc(id);
  const [blob, sources, cached] = await Promise.all([getBlob(id), getSourcesForBlob(id), ref.get()]);
  if (!blob || !isPortrait(blob) || !sources.some(sharedImport)) return null;
  if (cached.exists) {
    const jpeg: unknown = cached.get("jpeg");
    if (!Buffer.isBuffer(jpeg)) throw new Error("Invalid PhotoPainter thumbnail");
    return jpeg;
  }

  if (activeThumbnails < 2) activeThumbnails++;
  else await new Promise<void>((resume): void => { thumbnailQueue.push(resume); });
  try {
    const portrait = await loadPortrait(originalPhoto(blob));
    if (!portrait) return null;
    const jpeg = await frameCrop(portrait.image, 0.5).jpeg({ quality: 85 }).toBuffer();
    await ref.set({ jpeg });
    return jpeg;
  } finally {
    const resume = thumbnailQueue.shift();
    if (resume) resume();
    else activeThumbnails--;
  }
}

async function renderPortrait(portrait: Sharp): Promise<Buffer> {
  const rgba = await frameCrop(portrait, 1).ensureAlpha().raw().toBuffer();

  // EPD Optimize only needs whole-frame RGBA reads and writes, not a browser canvas.
  const pixels = new Uint8ClampedArray(rgba);
  const frame = { width, height, data: pixels };
  const context = {
    getImageData: (): typeof frame => frame,
    putImageData: (image: { readonly data: Uint8ClampedArray }): void => pixels.set(image.data),
  };
  const canvas: CanvasLike = { width, height, getContext: (): typeof context => context };
  await ditherImage(canvas, canvas, {
    palette: aitjcizeSpectra6Palette,
    processingPreset: "balanced",
    ditheringType: "errorDiffusion",
    errorDiffusionMatrix: "floydSteinberg",
    serpentine: true,
  });
  replaceColors(canvas, canvas, aitjcizeSpectra6Palette);
  return sharp(pixels, { raw: { width, height, channels: 4 } }).removeAlpha().png().toBuffer();
}

const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23",
});

export function frameDay(now: number): number {
  // Subtract six wall-clock hours, not elapsed hours across a DST change.
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }): [string, number] => [type, Number(value)]));
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour - 6) / 86400000);
}

type Slide = { readonly id: string; readonly png: Buffer };
type Selection = "current" | "next" | { readonly id: string } | { readonly nextAt: number };
export class PortraitUnavailable extends Error {}

let cached: { readonly id: string; readonly png: Promise<Buffer> } | undefined;

async function selectPortrait(
  photos: readonly Photo[], day: number, currentId: string | undefined, sameDay: boolean, advance: boolean, requestedId?: string,
): Promise<Portrait> {
  if (requestedId !== undefined) {
    const requested = photos.find((photo): boolean => photo.id === requestedId);
    const portrait = requested && await loadPortrait(requested);
    if (!portrait) throw new PortraitUnavailable("Choose an upright portrait from the imported library.");
    return portrait;
  }

  const index = photos.findIndex((photo): boolean => photo.id === currentId);
  const start = index < 0 ? day : index + (sameDay ? 0 : 1);
  if (!advance) return choosePortrait(photos, start);

  const current = sameDay && index >= 0 ? photos[index] : await choosePortrait(photos, start);
  const position = photos.findIndex((photo): boolean => photo.id === current.id);
  const next = await choosePortrait(photos, position + 1);
  if (next.id === current.id) throw new PortraitUnavailable("No other portrait is available.");
  return next;
}

export async function librarySlide(selection: Selection, gallery?: readonly Photo[]): Promise<Slide> {
  const ref = getFirestore().collection(Collections.PHOTOPAINTER).doc("hallway-frame");
  const day = frameDay(Date.now());
  const nextAt = typeof selection === "object" && "nextAt" in selection ? selection.nextAt : 0;
  const requestedId = typeof selection === "object" && "id" in selection ? selection.id : undefined;
  let candidates = gallery;

  // Render before committing. A failed download or dither must not replace a working selection.
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = await ref.get();
    const state = snapshot.data();
    const lastPress = state?.nextAt ?? 0;
    const advance = selection === "next" || (nextAt > lastPress && frameDay(nextAt * 1000) === day);
    const sameDay = state?.day === day;
    if (!advance && !requestedId && sameDay && cached && cached.id === state.id) {
      return { id: cached.id, png: await cached.png };
    }

    candidates ??= portraits(await importedPhotos());
    const { id, image } = await selectPortrait(candidates, day, state?.id, sameDay, advance, requestedId);
    if (cached?.id !== id) cached = { id, png: renderPortrait(image) };
    const render = cached;
    let png: Buffer;
    try {
      png = await render.png;
    } catch (error) {
      if (cached === render) cached = undefined;
      throw error;
    }
    if (sameDay && id === state.id && !advance) return { id, png };
    const updated = { day, id, nextAt: Math.max(lastPress, nextAt) };
    try {
      if (snapshot.exists) await ref.update(updated, { lastUpdateTime: snapshot.updateTime });
      else await ref.create(updated);
    } catch (error) {
      // Another instance won the race. Re-read its selection and deduplicate the same HA press.
      if (error instanceof Error && "code" in error &&
        (error.code === status.ALREADY_EXISTS || error.code === status.FAILED_PRECONDITION)) continue;
      throw error;
    }
    return { id, png };
  }
  throw new Error("PhotoPainter selection changed repeatedly; please retry");
}
