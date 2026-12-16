# ESPHome Photo Slideshow Backend

A containerized backend service to ingest, process, and serve photos to ESPHome devices via REST API.

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run)

## Features

- 📸 **Image Ingestion** - Scan local directories and extract metadata (dimensions, orientation)
- 🎨 **Color Extraction** - Extract primary, secondary, and tertiary colors from images
- 🖼️ **Multi-Size Processing** - Automatically resize images for different device sizes
- 🔄 **Smart Slideshow** - Generate shuffled queues with portrait pairing by color similarity
- 📱 **Multi-Device Support** - Support multiple devices with different screen sizes
- 💾 **Deduplication** - Hash-based duplicate detection
- 🚀 **REST API** - Full REST API for device management and image serving
- 🐳 **Docker Ready** - Containerized for easy deployment
- ☁️ **Cloud Run Ready** - Optimized for Google Cloud Run deployment

## Import from Google Photos

Open **Google Photos** in the slideshow app and select photos in Google's
picker. You can select a mix of photos and videos. Only photos count toward
the selection, appear in the preview, or get imported.

The backend fetches up to 12 thumbnails using your Google authorization.
When you click **Import Selected Photos**, it skips existing photos before
downloading originals and streams up to four at a time to staging storage.
The processor handles staged photos separately. Each group of up to 200
photos uses one Cloud Run execution with one task per photo. If dispatch
fails, retry the import to reuse the staged originals.

The `slideshow-processor` job runs `yarn tsx src/processor.ts`. Set
`GCS_BUCKET_NAME` to the same bucket as the web service and `BACKEND_API_URL`
to the web service URL. Set job parallelism to 8 to limit concurrent tasks.
Single-photo jobs use `TARGET_FILE_ID`. For batches the service sets
`TARGET_FILE_IDS` to a JSON array and each task selects its source using
`CLOUD_RUN_TASK_INDEX`.

## PhotoPainter with Home Assistant

`GET /api/photopainter/daily.png` serves a private 480 x 800 PNG for a
portrait-mounted six-color frame. One portrait fills the screen each day.
The feed skips landscape and square photos. If there are no eligible portraits,
it returns HTTP 502 rather than substituting another layout.

The backend uses [EPD Optimize](https://paperlesspaper.github.io/epdoptimize/)
with the aitjcize Spectra 6 palette and converts the result to the panel's
six ink colors. Home Assistant decides when to refresh the frame.

### Manually change the hallway portrait

In imported-library mode the selected original is shared across instances
in Firestore (`photopainter/hallway-frame`). The rotation changes at 6 AM
America/New_York, including on daylight saving changes. Each instance reuses
its rendered PNG while the selected original stays the same. Ambient mode
retains its separate daily UTC rotation.

Set `PHOTOPAINTER_USER_ID` on the web service to the owner's Google account
ID (the `user_id` of their Picker session, not an email). Only this signed-in
account can open **PhotoPainter** at `/photopainter`. The full-color gallery
uses the same centered 3:5 crop as the frame. It generates 240 x 400 thumbnails
from the originals on first use and caches them in `photopainter_thumbnails`
in Firestore, separate from the square library thumbnails.

Pick a thumbnail or use **Next portrait** to change the feed. The preview
is the PNG that Home Assistant will fetch, not a live view of the physical
frame. A web selection does not upload anything and lasts until the next
change or 6 AM.

In Home Assistant, **Resend** runs the existing daily automation's actions.
**Next portrait** runs `script.hallway_photopainter_next`, a single-mode
script which triggers that same automation. To distinguish the two, append
this template to the Generic Camera still URL:

```text
?next_at={{ as_timestamp(state_attr('script.hallway_photopainter_next', 'last_triggered'), 0) | int if is_state('script.hallway_photopainter_next', 'on') else 0 }}
```

The script timestamp identifies one press, not a credential. Repeated
fetches during the same run do not skip additional photos. Ordinary reads
and Resend do not advance the rotation. If Bluetooth fails after a selection,
use Resend to retry it.

PhotoPainter reads the original, not a device variant. The `hallway-frame`
device has `generate_variants: false` to skip the older full-screen and
two-photo crops on future imports. This leaves existing files, shared
thumbnails, and other devices alone. Devices without this field still get
variants.

### Choose the photo source

Use Node.js 24 and a signed-in `gcloud` CLI in a private terminal. First
create a Secret Manager secret named `photopainter` and grant the Cloud Run
service account Secret Accessor on that secret.

To rotate photos already imported through Google Photos Picker, run:

```bash
node scripts/pair-photopainter.ts --library PROJECT_ID
```

This uses ready, shared Google Photos imports only. It excludes direct uploads
and user-specific sources. Import new photos through Picker to add them to
the rotation. Changes to a Google Photos album do not sync automatically.

For live albums instead, the project needs Google Photos Partner Program
approval for the [Ambient API](https://developers.google.com/photos/ambient/guides/get-started).
Enabling the API alone is not enough. Keep the TV and Limited Input Devices
OAuth client JSON outside the repository. Run the following command and follow
the prompts to authorize the frame and choose albums:

```bash
node scripts/pair-photopainter.ts /path/to/tv-client.json PROJECT_ID
```

Each successful setup creates a new secret version and prints a new camera
password. Save it privately. Bind that version to the web service with
`--update-secrets=PHOTOPAINTER_CONFIG=photopainter:VERSION` when deploying to
Cloud Run. Without this setting, the route is disabled. If you change versions,
update the camera password too.

### Schedule the display

1. In Home Assistant, add **Generic Camera** with the still image URL
   `https://YOUR_SERVICE_HOST/api/photopainter/daily.png`. Use Basic
   authentication, username `photopainter`, and the generated password.
   Leave the stream empty and SSL verification on. Turn **Limit refetch to
   URL change** off so the same URL can serve a new photo each day.
2. Create a **Single** automation with a daily **Time** trigger at **06:00**
   local time. Add **OpenDisplay: Upload image** and select the frame. Use
   the camera still as the image (`media-source://camera/camera.YOUR_ENTITY`,
   `image/png`). Keep the password in the camera settings, not the automation.
3. For the portrait mounting, use **90 degrees clockwise**, **Contain** and
   **Full** refresh. Set dithering to **None** and tone compression to **0%**
   so the panel receives the colors prepared by the backend.

## Stack

- **Runtime:** Deno 2.x
- **Framework:** Hono
- **Database:** SQLite
- **Image Processing:** ImageMagick

## Getting Started

### Prerequisites

- Deno 2.x
- ImageMagick (for image processing)

### Development

```bash
# Run in development mode with hot reload
deno task dev

# Run CLI tool
deno task cli help
```

### CLI Commands

```bash
# Ingest images from a directory
deno task cli ingest /path/to/images --verbose

# Process images for all device sizes
deno task cli process --verbose

# Show image statistics
deno task cli stats

# View all available commands
deno task cli help
```

### Example Workflow

```bash
# 1. Ingest images from a directory
deno task cli ingest ./photos --verbose

# 2. Process images for all device sizes (resize and extract colors)
deno task cli process --verbose

# 3. Check statistics
deno task cli stats

# 4. Start the server
deno task dev

# 5. Register a device
curl -X POST http://localhost:8000/api/devices \
  -H "Content-Type: application/json" \
  -d '{
    "id": "living-room",
    "name": "Living Room Display",
    "width": 600,
    "height": 1024,
    "orientation": "portrait"
  }'

# 6. Get slideshow queue
curl http://localhost:8000/api/devices/living-room/slideshow

# 7. Get next image in sequence
curl http://localhost:8000/api/devices/living-room/next

# 8. Serve an image
curl http://localhost:8000/api/devices/living-room/images/{imageId} > image.jpg
```

### Production

```bash
# Run production server
deno task start
```

### Docker

```bash
# Build image
docker build -t slideshow-backend .

# Run container
docker run -p 8080:8080 -v $(pwd)/data:/app/data slideshow-backend
```

## Deploying to Google Cloud Run

### Prerequisites

1. Install the [Google Cloud SDK](https://cloud.google.com/sdk/docs/install)
2. Set up your project:
```bash
export PROJECT_ID=<your-gcp-project-id>
gcloud config set project $PROJECT_ID
```

### Enable Required APIs

```bash
gcloud services enable run.googleapis.com
gcloud services enable cloudbuild.googleapis.com
gcloud services enable artifactregistry.googleapis.com
```

### Deploy with Cloud Build

```bash
# Submit build to Cloud Build
gcloud builds submit --config cloudbuild.yaml

# Or deploy directly with gcloud
gcloud run deploy slideshow-backend \
  --source . \
  --region us-central1 \
  --platform managed \
  --allow-unauthenticated \
  --memory 512Mi \
  --cpu 1 \
  --max-instances 10
```

### Environment Variables

Set environment variables for your Cloud Run service:

```bash
gcloud run services update slideshow-backend \
  --region us-central1 \
  --set-env-vars="DENO_ENV=production"
```

### Persistent Storage

For production deployments with persistent image storage, consider:
- Using Google Cloud Storage for images
- Mounting Cloud Storage buckets via gcsfuse
- Using Cloud SQL for the database (instead of SQLite)

### Monitoring

Cloud Run automatically provides:
- Request logs in Cloud Logging
- Metrics in Cloud Monitoring
- Health checks via the `/_health` endpoint

## API Endpoints

### Device Management

- `POST /api/devices` - Register/update device
- `GET /api/devices/:deviceId` - Get device info
- `GET /api/devices/:deviceId/slideshow` - Get slideshow queue
- `GET /api/devices/:deviceId/images/:imageId` - Get processed image

### Admin

- `GET /api/admin/stats` - Get image statistics
- `POST /api/admin/ingest` - Trigger image ingestion from directory
  ```json
  { "directory": "/path/to/images", "recursive": true }
  ```
- `POST /api/admin/process` - Process all images for all device sizes

### Slideshow

- `GET /api/devices/:deviceId/next` - Get next image in slideshow sequence
- `GET /api/devices/:deviceId/slideshow?regenerate=true` - Regenerate queue

## Configuration

Device screen sizes are configured in `config/settings.json`:

```json
{
  "imageSourceDirectory": "data/images",
  "processedImageDirectory": "data/processed",
  "deviceSizes": [
    { "name": "small-landscape", "width": 800, "height": 480 },
    { "name": "medium-landscape", "width": 1024, "height": 600 },
    { "name": "large-landscape", "width": 1920, "height": 1080 },
    { "name": "small-portrait", "width": 480, "height": 800 },
    { "name": "medium-portrait", "width": 600, "height": 1024 }
  ]
}
```

### Google Cloud Storage (Optional)

For production deployments, configure Google Cloud Storage to store images:

```bash
export GCS_BUCKET_NAME=your-bucket-name
```

When `GCS_BUCKET_NAME` is set:
- Original and processed images are stored in GCS instead of local filesystem
- Local files are automatically cleaned up after upload
- Required for Cloud Run deployments (ephemeral filesystem)
- Uses Application Default Credentials for authentication

See [CLOUD_RUN.md](CLOUD_RUN.md) for detailed setup instructions.

## How It Works

### 1. Image Ingestion
- Scans directories for supported image formats (JPG, PNG, WebP, GIF)
- Extracts metadata using ImageMagick or ffmpeg
- Calculates SHA-256 hash for deduplication
- Stores metadata in SQLite database

### 2. Image Processing
- Resizes images for all configured device sizes
- Extracts dominant colors (primary, secondary, tertiary)
- Stores processed images and color data in database

### 3. Slideshow Queue Generation
- **For Portrait Devices**: Pairs portrait images by color similarity
  - Compares color palettes using weighted similarity
  - Creates visually harmonious pairs
- **For Landscape Devices**: Shuffles all available images
- Generates queues of 100 images (configurable)
- Persists queue state per device

### 4. Image Serving
- Serves processed images based on device size
- Includes cache headers for performance
- Tracks queue position per device

## Project Structure

```
slideshow-backend/
├── config/
│   └── settings.json          # Configuration
├── data/
│   ├── images/                # Original images (not tracked)
│   └── processed/             # Processed images (not tracked)
├── examples/
│   └── image-processing-demo.ts # Example usage of processing pipeline
├── src/
│   ├── db/
│   │   └── schema.ts          # Database schema
│   ├── routes/
│   │   ├── admin.ts           # Admin endpoints
│   │   └── devices.ts         # Device endpoints
│   ├── services/
│   │   ├── image-ingestion.ts    # Image scanning and ingestion
│   │   ├── image-processing.ts   # Resizing and color extraction
│   │   ├── image-layout.ts       # Aspect ratio and layout calculations
│   │   ├── image-composition.ts  # ImageMagick composite operations
│   │   └── slideshow-queue.ts    # Queue generation logic
│   ├── cli.ts                 # CLI tool
│   └── main.ts                # Server entry point
├── deno.json                  # Deno configuration
├── Dockerfile                 # Container definition
├── IMAGE_PROCESSING_PIPELINE.md # Pipeline architecture documentation
└── README.md
```

## Examples

See the `examples/` directory for demonstration scripts:

```bash
# Run the image processing pipeline demo
deno run --allow-read --allow-write --allow-env --allow-ffi --allow-run examples/image-processing-demo.ts
```

For detailed information about the image processing pipeline architecture, see [IMAGE_PROCESSING_PIPELINE.md](IMAGE_PROCESSING_PIPELINE.md).

## License

MIT
