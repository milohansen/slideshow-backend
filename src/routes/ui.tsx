import { Hono } from "hono";
import { Collections, getFirestore } from "../db/firestore.ts";
import { countVariantsForBlob, getActivePickerSession, getAllDevices, getBlob, getDeviceVariantsForBlob, getSourcesForBlob } from "../db/helpers-firestore.ts";
import { getUserId } from "../middleware/auth.ts";
import { importedPhotos, librarySlide, PortraitUnavailable, portraits, portraitThumbnail } from "../services/photopainter.ts";
import { frameControlsEnabled } from "./photopainter.ts";
import { runJob } from "../services/jobs.ts";
import { createReadStream } from "../services/storage.ts";
import { Devices } from "../views/devices.tsx";
import { Home } from "../views/home.tsx";
import { Images } from "../views/images.tsx";
import { Image } from "../views/image.tsx";
import { PhotosPicker } from "../views/photos-picker.tsx";
import { PhotoPainter } from "../views/photopainter.tsx";
import { Queues } from "../views/queues.tsx";
import { Upload } from "../views/upload.tsx";

const ui = new Hono();

// Home page
ui.get("/", async (c) => {
  try {
    const db = getFirestore();

    // Get stats from Firestore

    // const [blobsSnapshot, devicesSnapshot, variantsSnapshot, orientations] = await Promise.all([
    //   db.collection(Collections.BLOBS).count().get(),
    //   db.collection(Collections.DEVICES).count().get(),
    //   db.collection(Collections.DEVICE_VARIANTS).count().get(),
    //   getBlobsByOrientation(),
    // ]);

    // const stats = {
    //   totalImages: blobsSnapshot.data().count,
    //   totalDevices: devicesSnapshot.data().count,
    //   processedVariants: variantsSnapshot.data().count,
    //   orientations,
    // };
    const stats = {
      totalImages: 0,
      totalDevices: (await db.collection(Collections.DEVICES).count().get()).data().count,
      processedVariants: 0,
      orientations: { landscape: 0, portrait: 0, square: 0 },
    };

    return c.html(<Home stats={stats} />);
  } catch (error) {
    console.error("Error loading home page:", error);

    // Return page with error stats
    const errorStats = {
      totalImages: 0,
      totalDevices: 0,
      processedVariants: 0,
      orientations: { landscape: 0, portrait: 0, square: 0 },
      error: "Failed to load data from Firestore. Check security rules and authentication.",
    };

    return c.html(<Home stats={errorStats} />);
  }
});

// Devices page
ui.get("/devices", async (c) => {
  try {
    const db = getFirestore();

    const devicesSnapshot = await db.collection(Collections.DEVICES).orderBy("created_at", "desc").get();

    const devices = devicesSnapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name,
        width: data.width,
        height: data.height,
        orientation: data.orientation,
        created_at: data.created_at,
        last_seen: data.last_seen || null,
      };
    });

    return c.html(<Devices devices={devices} />);
  } catch (error) {
    console.error("Error loading devices page:", error);
    return c.html(<Devices devices={[]} error="Failed to load devices. Check Firestore security rules and authentication." />);
  }
});

// Images page - with full metadata from Firestore
ui.get("/images", async (c) => {
  try {
    const db = getFirestore();

    // Get total devices count once (used for all images)
    const devices = await getAllDevices();
    const totalDevices = devices.length;

    const blobsSnapshot = await db.collection(Collections.BLOBS).orderBy("created_at", "desc").limit(100).get();

    // Fetch additional metadata for each blob in parallel
    const imagesWithColors = await Promise.all(
      blobsSnapshot.docs.map(async (doc) => {
        const data = doc.data();
        const blobHash = doc.id;
        const palette = data.color_palette ? JSON.parse(data.color_palette) : null;

        // Get sources for this blob to check processing status
        const sources = await getSourcesForBlob(blobHash);

        // Determine overall processing status (if any source is failed, mark as failed, etc.)
        let processingStatus = "complete";
        let processingError = null;

        if (sources.length > 0) {
          const hasFailedSource = sources.some((s) => s.status === "failed");
          const hasProcessingSource = sources.some((s) => s.status === "processing");
          const hasStagedSource = sources.some((s) => s.status === "staged");

          if (hasFailedSource) {
            processingStatus = "failed";
            const failedSource = sources.find((s) => s.status === "failed");
            processingError = failedSource?.status_message || "Processing failed";
          } else if (hasProcessingSource) {
            processingStatus = "processing";
          } else if (hasStagedSource) {
            processingStatus = "staged";
          }
        }

        // Count processed variants
        const processedCount = await countVariantsForBlob(blobHash);

        return {
          id: blobHash,
          file_path: data.storage_path,
          width: data.width,
          height: data.height,
          orientation: data.orientation,
          processingStatus,
          processingError,
          processedCount,
          totalDevices,
          colors: palette
            ? {
                primary: palette[0] || "#000000",
                secondary: palette[1] || "#000000",
                tertiary: palette[2] || "#000000",
              }
            : null,
        };
      })
    );

    return c.html(<Images images={imagesWithColors} />);
  } catch (error) {
    console.error("Error loading images page:", error);
    return c.html(<Images images={[]} error="Failed to load images. Check Firestore security rules and authentication." />);
  }
});
// Images page - with full metadata from Firestore
ui.get("/images/:hash", async (c) => {
  try {
    const blobHash = c.req.param("hash");

    const data = await getBlob(c.req.param("hash"));

    const palette = data.color_palette ? JSON.parse(data.color_palette) : null;

    // Get sources for this blob to check processing status
    const sources = await getSourcesForBlob(blobHash);

    // Determine overall processing status (if any source is failed, mark as failed, etc.)
    let processingStatus = "complete";
    let processingError = null;

    if (sources.length > 0) {
      const hasFailedSource = sources.some((s) => s.status === "failed");
      const hasProcessingSource = sources.some((s) => s.status === "processing");
      const hasStagedSource = sources.some((s) => s.status === "staged");

      if (hasFailedSource) {
        processingStatus = "failed";
        const failedSource = sources.find((s) => s.status === "failed");
        processingError = failedSource?.status_message || "Processing failed";
      } else if (hasProcessingSource) {
        processingStatus = "processing";
      } else if (hasStagedSource) {
        processingStatus = "staged";
      }
    }

    // Count processed variants
    const variants = await getDeviceVariantsForBlob(blobHash);

    const imageData = {
      ...data,
      id: blobHash,
      file_path: data.storage_path,
      width: data.width,
      height: data.height,
      orientation: data.orientation,
      processingStatus,
      processingError,
      variants,
      colors: palette
        ? {
            primary: palette[0] || "#000000",
            secondary: palette[1] || "#000000",
            tertiary: palette[2] || "#000000",
          }
        : null,
    };

    return c.html(<Image image={imageData} />);
  } catch (error) {
    console.error("Error loading images page:", error);
    return c.html(<Images images={[]} error="Failed to load images. Check Firestore security rules and authentication." />);
  }
});

// Queues page
ui.get("/queues", async (c) => {
  try {
    const db = getFirestore();

    const queueStatesSnapshot = await db.collection(Collections.DEVICE_QUEUE_STATE).get();

    const queues = await Promise.all(
      queueStatesSnapshot.docs.map(async (doc) => {
        const data = doc.data();
        const deviceDoc = await db.collection(Collections.DEVICES).doc(doc.id).get();
        const deviceData = deviceDoc.data();

        return {
          deviceId: doc.id,
          deviceName: deviceData?.name || doc.id,
          queue: data.queue || [],
          currentIndex: data.current_index || 0,
        };
      })
    );

    return c.html(<Queues queues={queues} />);
  } catch (error) {
    console.error("Error loading queues page:", error);
    return c.html(<Queues queues={[]} error="Failed to load queues. Check Firestore security rules and authentication." />);
  }
});

// Upload page
ui.get("/upload", (c) => {
  return c.html(<Upload />);
});

// Serve thumbnail images
ui.get("/thumbnails/:imageId", async (c) => {
  const imageId = c.req.param("imageId");

  // Construct deterministic thumbnail path
  const thumbnailPath = `processed/thumbnails/${imageId}`;

  const stream = createReadStream(thumbnailPath);

  return c.body(stream, 200, {
    "Content-Type": "image/jpeg",
    "Cache-Control": "public, max-age=31536000",
  });
});

ui.use("/photopainter/*", async (c, next): Promise<Response | void> => {
  if (!frameControlsEnabled()) return c.notFound();
  c.header("Cache-Control", "private, no-store");
  c.header("X-Frame-Options", "DENY");
  const user = getUserId(c);
  if (!user) {
    if (c.req.path !== "/photopainter") return c.text("Not authenticated.", 401);
    const origin = process.env.REDIRECT_URI ? new URL(process.env.REDIRECT_URI).origin : "";
    return c.redirect(`${origin}/auth/google?returnTo=photopainter`);
  }
  if (user !== process.env.PHOTOPAINTER_USER_ID) return c.text("This account cannot control the hallway frame.", 403);
  await next();
});

ui.get("/photopainter/thumbnails/:id", async (c): Promise<Response> => {
  try {
    const jpeg = await portraitThumbnail(c.req.param("id"));
    if (!jpeg) return c.notFound();
    return c.body(new Uint8Array(jpeg), 200, { "Content-Type": "image/jpeg" });
  } catch (error) {
    console.error("PhotoPainter thumbnail failed:", error);
    return c.text("Unable to load this portrait thumbnail.", 502);
  }
});

ui.get("/photopainter", async (c): Promise<Response> => {
  try {
    const gallery = portraits(await importedPhotos());
    const slide = await librarySlide("current", gallery);
    return c.html(<PhotoPainter gallery={gallery} slide={slide} />);
  } catch (error) {
    console.error("PhotoPainter preview failed:", error);
    return c.text("Unable to load the PhotoPainter preview. Check the imported portraits and try again.", 502);
  }
});

ui.post("/photopainter", async (c): Promise<Response> => {
  const origin = new URL(process.env.REDIRECT_URI ?? c.req.url).origin;
  if (c.req.header("Origin") !== origin) return c.text("Invalid request origin.", 403);
  const { selection } = await c.req.parseBody();
  if (typeof selection !== "string" || !selection) return c.text("Select a portrait.", 400);
  try {
    await librarySlide(selection === "next" ? "next" : { id: selection });
    return c.redirect("/photopainter", 303);
  } catch (error) {
    if (error instanceof PortraitUnavailable) return c.text(error.message, 422);
    console.error("PhotoPainter selection failed:", error);
    return c.text("Unable to set the portrait. Refresh the preview before trying again.", 502);
  }
});

// Google Photos Picker page
ui.get("/photos-picker", async (c) => {
  const userId = getUserId(c);

  if (!userId) {
    // Not authenticated, redirect to login
    console.log("[UI] User not authenticated, redirecting to /auth/google");
    return c.redirect("/auth/google");
  }

  // Get active picker session for user
  const session = await getActivePickerSession(userId);

  return c.html(
    <PhotosPicker
      session={
        session
          ? {
              sessionId: session.picker_session_id,
              pickerUri: session.picker_uri,
            }
          : null
      }
    />
  );
});

// Retry failed image processing
ui.post("/images/:id/retry", async (c) => {
  const imageId = c.req.param("id"); // Could be source_id or blob_hash
  const db = getFirestore();

  // Try to find source by id first
  let sourceDoc;
  try {
    sourceDoc = await db.collection(Collections.SOURCES).doc(imageId).get();
  } catch {
    // Not found by id, try blob_hash
    const snapshot = await db.collection(Collections.SOURCES).where("blob_hash", "==", imageId).where("status", "==", "failed").limit(1).get();
    sourceDoc = snapshot.empty ? null : snapshot.docs[0];
  }

  if (!sourceDoc?.exists) {
    console.log(`[UI] Source not found for retry: ${imageId}`);
    return c.redirect("/images");
  }

  console.log(`[UI] Retrying source: ${sourceDoc.id}`);

  // Update status back to staged
  await sourceDoc.ref.update({
    status: "staged",
    status_message: null,
    processed_at: null,
  });

  // Queue for processing via job queue v2
  try {
    // await queueSourceProcessing(sourceDoc.id);
    await runJob(sourceDoc.id);
    console.log(`[UI] Source queued for reprocessing: ${sourceDoc.id}`);
  } catch (error) {
    console.error(`[UI] Failed to queue source: ${error}`);
  }

  return c.redirect("/images");
});

export default ui;
