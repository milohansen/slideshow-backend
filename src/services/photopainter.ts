import { aitjcizeSpectra6Palette, ditherImage, replaceColors, type CanvasLike } from "epdoptimize";
import sharp, { type Sharp } from "sharp";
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
    width: blob.width,
    height: blob.height,
    load: async (): Promise<Uint8Array> => {
      const gcs = parseGCSUri(blob.storage_path);
      if (!gcs || gcs.bucket !== process.env.GCS_BUCKET_NAME || !gcs.path.startsWith("images/originals/")) {
        throw new Error("Invalid PhotoPainter original path");
      }
      return readFile(gcs.path);
    },
  }));
}

async function choosePortrait(photos: readonly Photo[], day: number): Promise<Sharp> {
  const unique = new Map(photos.map((photo): [string, Photo] => [photo.id, photo]));
  const portraits = [...unique.values()]
    .filter((photo): boolean => photo.width > 0 && photo.height > photo.width)
    .sort((a, b): number => a.id.localeCompare(b.id));

  // Stored dimensions can precede EXIF rotation. Check the upright image before cropping.
  for (let offset = 0; offset < portraits.length; offset++) {
    const photo = portraits[(day + offset) % portraits.length];
    const image = sharp(await photo.load());
    const { autoOrient } = await image.metadata();
    if (autoOrient.height > autoOrient.width) return image.autoOrient();
  }
  throw new Error("No portrait photos available for PhotoPainter");
}

export async function renderSlide(photos: readonly Photo[], day: number): Promise<Buffer> {
  const portrait = await choosePortrait(photos, day);
  const rgba = await portrait.resize(width, height, { fit: "cover", position: "centre" })
    .flatten({ background: "white" }).toColourspace("srgb").ensureAlpha().raw().toBuffer();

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
