/**
 * Image Ingestion Service V2 - Staging-based approach
 * This service creates STAGED source records without processing
 * Processing is deferred to the processor job
 */

import { crypto } from "@std/crypto";
import { encodeHex } from "@std/encoding/hex";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { createWriteStream, readdirSync, renameSync, statSync, unlinkSync } from "fs";
import { readFile, rm } from "fs/promises";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { createSource, getSourceByExternalId } from "../db/helpers-firestore.ts";
import { fetchMediaItem, type PickedMediaItem } from "./google-photos.ts";
import { dispatchPickerBatch } from "./jobs.ts";
import { isGCSEnabled, uploadFile, uploadStream } from "./storage.ts";

export type StagedImageInput = {
  localPath: string;
  origin: "upload" | "url" | "google_photos";
  userId?: string;
  externalId?: string; // Google Photos ID, URL, etc.
};

type PickerImageInput = {
  readonly origin: "google_photos";
  readonly externalId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly body: ReadableStream<Uint8Array>;
};

export type IngestionResult = {
  sourceId: string;
  status: "staged" | "duplicate";
  blobHash?: string; // Set if duplicate detected
  message?: string;
};

/**
 * Calculate SHA-256 hash of a file
 */
async function calculateFileHash(filePath: string): Promise<string> {
  const fileData = await readFile(filePath);
  const hashBuffer = await crypto.subtle.digest("SHA-256", fileData);
  return encodeHex(new Uint8Array(hashBuffer));
}

/**
 * Stage an image for processing
 * This creates a source record and uploads to staging bucket
 * Returns immediately without processing
 */
export async function stageImageForProcessing(input: StagedImageInput | PickerImageInput): Promise<IngestionResult> {
  const sourceId = crypto.randomUUID();

  try {
    const ext = extname("localPath" in input ? input.localPath : input.filename);
    let stagingPath: string;

    if (isGCSEnabled()) {
      const gcsPath = `staging/${sourceId}${ext}`;
      if ("body" in input) {
        // Cloud Run's temporary filesystem also counts against the instance memory limit.
        stagingPath = await uploadStream(input.body, gcsPath, input.contentType);
      } else {
        stagingPath = await uploadFile(input.localPath, gcsPath, "image/jpeg");
        await rm(input.localPath, { force: true }).catch((error: unknown): void => {
          console.warn("Failed to remove temporary upload:", error);
        });
      }
      console.log(`  Uploaded to staging: ${stagingPath}`);
    } else {
      const stagingDir = "data/staging";
      await ensureDir(stagingDir);
      stagingPath = join(stagingDir, `${sourceId}${ext}`);
      if ("body" in input) {
        try {
          await pipeline(input.body, createWriteStream(stagingPath));
        } catch (error) {
          await rm(stagingPath, { force: true });
          throw error;
        }
      } else {
        renameSync(input.localPath, stagingPath);
      }
    }

    // Create source record with STAGED status
    await createSource({
      id: sourceId,
      user_id: "userId" in input ? input.userId : undefined,
      blob_hash: undefined, // Will be set by processor
      origin: input.origin,
      external_id: input.externalId,
      status: "staged",
      status_message: "Awaiting processing",
      staging_path: stagingPath,
    });

    console.log(`  ✓ Staged source ${sourceId} for processing`);

    return {
      sourceId,
      status: "staged",
    };
  } catch (error) {
    console.error(`  ✗ Failed to stage image:`, error);
    throw error;
  }
}

/**
 * Stage multiple images as a batch
 * Returns array of results
 */
export async function stageBatch(inputs: StagedImageInput[]): Promise<IngestionResult[]> {
  const results: IngestionResult[] = [];

  for (const input of inputs) {
    try {
      const result = await stageImageForProcessing(input);
      results.push(result);
    } catch (error) {
      console.error(`Failed to stage ${input.localPath}:`, error);
      let message = "Unknown error";
      if (error instanceof Error) {
        message = error.message;
      }
      results.push({
        sourceId: "",
        status: "staged",
        message: `Error: ${message}`,
      });
    }
  }

  return results;
}

/**
 * Create a staged source record for a file already in GCS staging
 * Used when clients upload directly to GCS via signed URLs
 */
export function createStagedSourceFromGCS(params: { gcsPath: string; origin: "upload" | "url"; userId?: string; externalId?: string }): string {
  const sourceId = crypto.randomUUID();

  createSource({
    id: sourceId,
    user_id: params.userId,
    blob_hash: undefined,
    origin: params.origin,
    external_id: params.externalId,
    status: "staged",
    status_message: "Awaiting processing",
    staging_path: params.gcsPath,
  });

  return sourceId;
}

/**
 * Helper to get staging directory for local development
 */
export function getStagingDirectory(): string {
  return "data/staging";
}

/**
 * Clean up staging files older than N days
 */
export async function cleanupStagingFiles(daysOld: number = 7): Promise<number> {
  if (isGCSEnabled()) {
    console.log("GCS staging cleanup not yet implemented");
    return 0;
  }

  const stagingDir = getStagingDirectory();
  let cleaned = 0;

  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);

    const entries = readdirSync(stagingDir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isFile()) {
        const filePath = join(stagingDir, entry.name);
        const stat = statSync(filePath);

        if (stat.mtime && stat.mtime < cutoffDate) {
          unlinkSync(filePath);
          cleaned++;
        }
      }
    }
  } catch (error) {
    console.error("Error cleaning staging files:", error);
  }

  return cleaned;
}

type ImportDetail = {
  readonly id: string;
  readonly status: "ingested" | "skipped" | "failed";
  readonly message: string;
  readonly sourceId?: string;
};

async function ingestPhoto(accessToken: string, image: PickedMediaItem): Promise<ImportDetail> {
  const { id, mediaFile } = image;
  try {
    const existing = await getSourceByExternalId(id);
    if (existing?.origin === "google_photos" && existing.status === "staged") {
      return { id, sourceId: existing.id, status: "ingested", message: "Retrying staged photo" };
    }
    if (existing) {
      return { id, status: "skipped", message: "Image already exists (duplicate)" };
    }

    const response = await fetchMediaItem(accessToken, image);
    if (!response.body) {
      throw new Error("Google Photos returned an empty download");
    }
    const result = await stageImageForProcessing({
      origin: "google_photos",
      externalId: id,
      filename: mediaFile.filename,
      contentType: mediaFile.mimeType,
      body: response.body,
    });
    if (result.status === "duplicate") {
      return { id, status: "skipped", message: result.message || "Image already exists (duplicate)" };
    }

    return { id, sourceId: result.sourceId, status: "ingested", message: `Source ${result.sourceId} staged for processing` };
  } catch (error) {
    console.error("Failed to ingest Google Photos image:", error);
    return { id, status: "failed", message: error instanceof Error ? error.message : "Unknown error" };
  }
}

export async function ingestFromGooglePhotos(
  accessToken: string,
  images: PickedMediaItem[]
): Promise<{ ingested: number; skipped: number; failed: number; details: ImportDetail[] }> {
  const pending = images.entries();
  const details: ImportDetail[] = [];
  const worker = async (): Promise<void> => {
    for (const [index, image] of pending) {
      details[index] = await ingestPhoto(accessToken, image);
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, images.length) }, worker));
  // Keep each override well below Cloud Run's 32 KiB environment variable limit.
  const batchSize = 200;
  for (let start = 0; start < details.length; start += batchSize) {
    const ids = details.slice(start, start + batchSize).flatMap(({ sourceId }): string[] => sourceId ? [sourceId] : []);
    if (ids.length === 0) continue;
    try {
      await dispatchPickerBatch(ids);
    } catch (error) {
      console.error("Failed to dispatch staged Google Photos:", error);
      for (let i = start; i < Math.min(start + batchSize, details.length); i++) {
        if (details[i].sourceId) {
          details[i] = { id: details[i].id, status: "failed", message: "Photo staged but processing could not start. Retry import." };
        }
      }
    }
  }
  const results = { ingested: 0, skipped: 0, failed: 0, details };
  for (const detail of details) {
    results[detail.status]++;
  }
  return results;
}
