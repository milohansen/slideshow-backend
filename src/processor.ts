/**
 * Image Processor Cloud Run Job v2
 * Each Cloud Run task processes one source, including in a batch execution.
 */

import { Storage, File } from "@google-cloud/storage";
import { Buffer } from "node:buffer";
import sharp from "sharp";
import { processSourceV2 } from "./processor/processor.ts";

const storage = new Storage();

// Cloud Run Jobs environment variables
const GCS_BUCKET_NAME = process.env.GCS_BUCKET_NAME;
const BACKEND_API_URL = process.env.BACKEND_API_URL;

export function targetFileId(env: NodeJS.ProcessEnv): string {
  if (env.TARGET_FILE_IDS !== undefined) {
    const ids: unknown = JSON.parse(env.TARGET_FILE_IDS);
    const index = Number(env.CLOUD_RUN_TASK_INDEX);
    if (!Array.isArray(ids) || !Number.isInteger(index) || typeof ids[index] !== "string" || !ids[index]) {
      throw new Error("No source for this Cloud Run task index");
    }
    return ids[index];
  }
  if (!env.TARGET_FILE_ID) {
    throw new Error("TARGET_FILE_ID or TARGET_FILE_IDS required");
  }
  return env.TARGET_FILE_ID;
}

type ProcessingStartResponse = {
  attempt: number;
  devices: Array<{
    id: string;
    name: string;
    width: number;
    height: number;
    orientation: string;
    gap: number;
  }>;
  source: {
    id: string;
    staging_path: string;
  }
};

type ImageDetails = {
  id: string;
  file_path: string;
  width: number;
  height: number;
  orientation: string;
  processing_status: string;
};

/**
 * Check if original image exists in GCS and get its metadata
 */
async function findOriginalInGCS(imageId: string, bucketName: string): Promise<{ exists: boolean; hash?: string; buffer?: Buffer; width?: number; height?: number; orientation?: string }> {
  try {
    const bucket = storage.bucket(bucketName);

    let files: File[];

    // Check for any file in images/originals/ that starts with imageId
    // Format: images/originals/{hash}.{ext}
    const [stagingFiles] = await bucket.getFiles({
      prefix: `staging/${imageId}`,
      maxResults: 1,
    });

    if (stagingFiles.length === 0) {
      const [originalFiles] = await bucket.getFiles({
        prefix: `images/originals/${imageId}`,
        maxResults: 1,
      });

      if (originalFiles.length === 0) {
        return { exists: false };
      } else {
        files = originalFiles;
      }
    } else {
      files = stagingFiles;
    }

    const file = files[0];
    const fileName = file.name.split("/").pop() || "";
    const hash = fileName.split(".")[0];

    // Download file to get dimensions
    const [contents] = await file.download();
    const buffer = Buffer.from(contents);

    // Get image metadata
    const metadata = await sharp(buffer).metadata();
    const width = metadata.width || 0;
    const height = metadata.height || 0;
    const orientation = width > height ? "landscape" : height > width ? "portrait" : "square";

    return {
      exists: true,
      hash,
      buffer,
      width,
      height,
      orientation,
    };
  } catch (error) {
    console.error(`Failed to check GCS for ${imageId}:`, error);
    return { exists: false };
  }
}

/**
 * Fetch image details from backend
 */
// async function fetchImageDetails(imageId: string): Promise<ImageDetails | null> {
//   if (!BACKEND_API_URL) {
//     return null;
//   }

//   try {
//     const response = await fetch(`${BACKEND_API_URL}/api/processing/pending?limit=50`);

//     if (!response.ok) {
//       return null;
//     }

//     const images = (await response.json()) as ImageDetails[];
//     return images.find((img) => img.id === imageId) || null;
//   } catch (error) {
//     console.warn(`Could not fetch image details from backend:`, error);
//     return null;
//   }
// }

/**
 * Register processing attempt with backend
 * Creates image record if it doesn't exist
 */
async function registerAttempt(imageId: string): Promise<ProcessingStartResponse> {
  if (!BACKEND_API_URL) {
    throw new Error("BACKEND_API_URL environment variable required");
  }

  const response = await fetch(`${BACKEND_API_URL}/api/processing/${imageId}/start`, { method: "POST" });
  if (!response.ok) {
    throw new Error(`Failed to register processing attempt: HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Report task failure after max retries to backend
 */
async function reportMaxRetriesFailed(imageId: string, error: string, attemptCount: number): Promise<void> {
  if (!BACKEND_API_URL) {
    throw new Error("BACKEND_API_URL environment variable required");
  }

  const response = await fetch(`${BACKEND_API_URL}/api/processing/${imageId}/failed`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      error_message: error,
      attempt_count: attemptCount,
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to report processing failure: HTTP ${response.status}`);
  }
}

/**
 * Main entry point
 */
async function main(): Promise<void> {
  const MAX_ATTEMPTS = 4; // Initial attempt plus three Cloud Run retries.
  const TASK_ATTEMPT = parseInt(process.env.CLOUD_RUN_TASK_ATTEMPT || "0") + 1;

  console.log(`🚀 Image Processor v2 starting (attempt ${TASK_ATTEMPT}/${MAX_ATTEMPTS})`);

  if (!GCS_BUCKET_NAME) {
    throw new Error("GCS_BUCKET_NAME environment variable required");
  }

  const imageId = targetFileId(process.env);

  try {
    console.log(`\n🖼️  Processing image ${imageId}`);

    // Step 1: Check if original exists in GCS
    // console.log(`   Checking GCS for original...`);
    // const gcsResult = await findOriginalInGCS(imageId, GCS_BUCKET_NAME);

    // if (!gcsResult.exists) {
    //   throw new Error(`Original image not found in GCS for ${imageId}`);
    // }

    // console.log(`   Found original: ${gcsResult.hash} (${gcsResult.width}x${gcsResult.height})`);

    // Step 2: Try to fetch image details from backend (optional)
    // const backendImage = await fetchImageDetails(imageId);

    const startResponse = await registerAttempt(imageId);

    const devices = startResponse.devices || [];

    if (devices.length === 0) {
      throw new Error("No devices available for processing");
    }

    console.log(`   Targeting ${devices.length} devices`);

    // Step 4: Check if blob already exists
    const checkBlobExists = async (hash: string): Promise<boolean> => {
      if (!BACKEND_API_URL) return false;
      try {
        const response = await fetch(`${BACKEND_API_URL}/api/blobs/${hash}`);
        return response.ok;
      } catch {
        return false;
      }
    };

    // Step 5: Process image
    const result = await processSourceV2({
      source: {
        id: imageId,
        staging_path: startResponse.source.staging_path,
        origin: "gcs",
      },
      deviceDimensions: devices.map((d) => ({
        id: d.id,
        width: d.width,
        height: d.height,
        gap: d.gap,
        orientation: d.orientation,
        layouts: { monotych: true, diptych: true },
      })),
      bucketName: GCS_BUCKET_NAME,
      backendApiUrl: BACKEND_API_URL || "",
      checkBlobExists,
    });

    const response = await fetch(`${BACKEND_API_URL}/api/processing/${imageId}/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(result),
    });

    if (!response.ok) {
      throw new Error(`Failed to save processed image: HTTP ${response.status}`);
    }
    console.log(`\n✨ Job complete`);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`   ❌ Processing failed: ${errorMessage}`);

    try {
      if (TASK_ATTEMPT >= MAX_ATTEMPTS) {
        // Max retries reached - record as failed task
        console.log(`   ⚠️  Max retries reached, recording failed task`);
        await reportMaxRetriesFailed(imageId, errorMessage, TASK_ATTEMPT);
      }
    } catch (reportError) {
      console.error(`   ⚠️  Failed to report error to backend:`, reportError);
    }

    console.error(`\n💥 Job failed: ${errorMessage}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
