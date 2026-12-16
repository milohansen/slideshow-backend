import { aitjcizeSpectra6Palette, ditherImage, replaceColors, type CanvasLike } from "epdoptimize";
import sharp from "sharp";
import { getSourcesByStatus, listBlobs } from "../db/helpers-firestore.ts";
import type { Photo } from "./ambient.ts";
import { parseGCSUri, readFile } from "./storage.ts";

const width = 480;
const height = 800;

export async function importedPhotos(): Promise<Photo[]> {
  const [sources, blobs] = await Promise.all([getSourcesByStatus("ready"), listBlobs()]);
  // Picker imports in this shared library have no user_id. Never include account-specific sources.
  const imported = new Set(sources
    .filter((source): boolean => source.origin === "google_photos" && !source.user_id)
    .map((source): string | undefined => source.blob_hash));
  return blobs.filter((blob): boolean => imported.has(blob.hash)).map((blob): Photo => ({
    id: blob.hash,
    landscape: blob.width > blob.height,
    load: async (): Promise<Uint8Array> => {
      const gcs = parseGCSUri(blob.storage_path);
      if (!gcs || gcs.bucket !== process.env.GCS_BUCKET_NAME || !gcs.path.startsWith("images/originals/")) {
        throw new Error("Invalid PhotoPainter original path");
      }
      return readFile(gcs.path);
    },
  }));
}

export function chooseSlide(photos: readonly Photo[], day: number): Photo[] {
  const unique = new Map(photos.map((photo): [string, Photo] => [photo.id, photo]));
  const ordered = [...unique.values()].sort((a, b): number => a.id.localeCompare(b.id));
  if (!ordered.length) throw new Error("No photos available for PhotoPainter");

  const slides: Photo[][] = [];
  let pending: Photo[] | undefined;
  let firstLandscape: Photo | undefined;
  for (const photo of ordered) {
    if (!photo.landscape) {
      slides.push([photo]);
    } else if (pending) {
      pending.push(photo);
      pending = undefined;
    } else {
      firstLandscape ??= photo;
      pending = [photo];
      slides.push(pending);
    }
  }
  if (pending && firstLandscape && pending[0] !== firstLandscape) pending.push(firstLandscape);
  return slides[day % slides.length];
}

export async function renderSlide(photos: readonly Photo[]): Promise<Buffer> {
  if (photos.length !== 1 && photos.length !== 2) throw new Error("Expected one or two PhotoPainter images");
  const tileHeight = height / photos.length;
  const tiles = await Promise.all(photos.map(async (photo): Promise<Buffer> => {
    const fit = photos.length === 1 && photo.landscape ? "contain" : "cover";
    return sharp(await photo.load()).autoOrient()
      .resize(width, tileHeight, { fit, position: "centre", background: "white" })
      .flatten({ background: "white" }).toColourspace("srgb").ensureAlpha().raw().toBuffer();
  }));

  // EPD Optimize only needs whole-frame RGBA reads and writes, not a browser canvas.
  const pixels = new Uint8ClampedArray(Buffer.concat(tiles));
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
