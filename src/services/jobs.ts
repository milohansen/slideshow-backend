import { JobsClient } from "@google-cloud/run";
import type { DocumentReference } from "@google-cloud/firestore";
import { Collections, getFirestore } from "../db/firestore.ts";
import { getSourcesByStatus } from "../db/helpers-firestore.ts";

type JobQueueConfig = {
  projectId?: string;
  region?: string;
  jobName?: string;
  backendApiUrl?: string;
  authToken?: string;
};

export type ProcessingBatch = {
  batchId: string;
  sourceIds: string[];
  createdAt: string;
};

let client: JobsClient | undefined;

export async function runJob(target: string | string[], config: JobQueueConfig = { projectId: process.env.GCP_PROJECT_ID, region: "northamerica-northeast1", jobName: "slideshow-processor" }): Promise<void> {
  client ??= new JobsClient();
  const jobPath = `projects/${config.projectId}/locations/${config.region}/jobs/${config.jobName}`;
  const env = typeof target === "string"
    ? { name: "TARGET_FILE_ID", value: target }
    : { name: "TARGET_FILE_IDS", value: JSON.stringify(target) };
  try {
    const [operation] = await client.runJob({
      name: jobPath,
      overrides: {
        taskCount: typeof target === "string" ? 1 : target.length,
        containerOverrides: [{ env: [env] }],
      },
    });

    console.log(`[runJob] Job execution started: ${operation.name}`);
  } catch (error) {
    console.error("[runJob] Error triggering job:", error);
    throw error;
  }
}

export async function dispatchPickerBatch(ids: string[]): Promise<void> {
  const db = getFirestore();
  const sources = db.collection(Collections.SOURCES);
  const claimed = await db.runTransaction(async (transaction): Promise<string[]> => {
    const docs = await transaction.getAll(...ids.map((id): DocumentReference => sources.doc(id)));
    const staged = docs.filter((doc): boolean => doc.get("status") === "staged");
    for (const doc of staged) {
      transaction.update(doc.ref, { status: "processing", status_message: "Queued for processing" });
    }
    return staged.map((doc): string => doc.id);
  });
  if (!claimed.length) return;

  try {
    await runJob(claimed);
  } catch (error) {
    const batch = db.batch();
    for (const id of claimed) {
      batch.update(sources.doc(id), { status: "staged", status_message: "Dispatch failed. Retry import." });
    }
    await batch.commit();
    throw error;
  }
}

export async function runPendingJobs(config?: JobQueueConfig): Promise<void> {
  const stagedSources = await getSourcesByStatus("staged");
  // Picker owns its batches. Cold starts must not launch a job for every in-flight photo.
  const pending = stagedSources.filter((source): boolean => source.origin !== "google_photos");
  for (const source of pending) {
    await runJob(source.id, config);
  }
}
