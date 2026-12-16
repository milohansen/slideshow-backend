# Moving the backend from Montréal to us-central1

This is a plan for moving the parts of the backend that run in
`northamerica-northeast1` (Montréal) to `us-central1` (Iowa).

Nothing in this document has been done yet. It's written so you can read it
start to finish and then work through it one step at a time.


## What actually lives in Montréal

When I checked the project, it turned out that your data is already in the US:

- The Firestore database is in `nam5`, a US multi-region.
- The `milo-image-storage` bucket is in the `US` multi-region.

Neither of those needs to move. That's good news, because both are hard to
move, and moving Firestore would mean creating a new database and copying
everything over.

The things that do live in Montréal are the compute pieces:

- The `slideshow-backend` Cloud Run service
- The `slideshow-processor` Cloud Run job
- The `cloud-run-source-deploy` Artifact Registry repo, which holds the images
  (about 8.8 GB of them)
- The `image-processing-queue` Cloud Tasks queue
- The `trigger-image-job` Workflow

The last two are leftovers. The code now starts the processor job directly
through the Cloud Run API in [jobs.ts](../src/services/jobs.ts), and nothing in
`src/` uses the queue or the Workflow anymore. So they don't need to be
recreated. They can be deleted at the end.


## Why us-central1

This corrects part of what I said earlier. Since the data is in the US, the
real cost of Montréal is that every database read and every image fetch
crosses from Montréal to the central US and back. One page load can make
several of those trips.

Putting the service in `us-central1` puts it in the same place as the data.
Requests from Boston to the server get a little longer, by roughly 15 to 25
milliseconds, but the trips between the server and the data get much shorter,
and there are more of those.

`us-central1` is also in Google's cheapest pricing tier. It also supports Cloud
Run custom domains, which matters for the "Later" section below.

Most of the older docs in this repo already say `us-central1`, so this also
makes the docs match reality.


## The one thing that will break

The service's web address includes the region. The current addresses are:

- `https://slideshow-backend-r2zfpy5uia-nn.a.run.app`
- `https://slideshow-backend-1010470870543.northamerica-northeast1.run.app`

The new service will get different ones. Anything that has the old address
saved will stop working when the Montréal service is turned off. That
includes:

- The photopainter and any other devices that fetch slides
- The Google sign-in callback (`REDIRECT_URI`)
- The processor job's `BACKEND_API_URL`
- Your bookmarks

Logins will also reset. Your sessions are still in Firestore, but the browser
cookie belongs to the old address.

The plan below handles this by running both services side by side for a
while, so nothing goes dark before you've updated it.


## Step 1: Code changes on this branch

These are small and can be merged before any cloud work happens, as long as
the trigger keeps pointing at Montréal until Step 6.

**Stop hardcoding the region in `jobs.ts`.** The default in
[jobs.ts](../src/services/jobs.ts) is the string `"northamerica-northeast1"`.
It should read the region from an environment variable, such as `GCP_REGION`,
and the service should be deployed with that variable set. Then the region
only needs to be set in one place.

**Update `cloudbuild.yaml`.** Change the two region values at the bottom of
[cloudbuild.yaml](../cloudbuild.yaml):

```yaml
_DEPLOY_REGION: us-central1
_AR_HOSTNAME: us-central1-docker.pkg.dev
```

**Fix the docs.** [CLOUD_TASKS_DEPLOYMENT.md](../CLOUD_TASKS_DEPLOYMENT.md)
describes the queue and Workflow setup, which is no longer used. It can be
deleted or marked as historical. Make sure the other docs that mention a
region say `us-central1`.


## Step 2: Create the new image repo

```bash
gcloud artifacts repositories create cloud-run-source-deploy \
  --repository-format=docker \
  --location=us-central1
```

It's worth adding a cleanup policy that keeps only the last 10 or so images.
The old repo grew to 8.8 GB because nothing ever deleted old builds.

Then build and push one image to it. The simplest way is to run Cloud Build
manually from this branch with the new substitutions:

```bash
gcloud builds submit --config=cloudbuild.yaml \
  --substitutions=_DEPLOY_REGION=us-central1,_AR_HOSTNAME=us-central1-docker.pkg.dev,REPO_NAME=slideshow-backend,COMMIT_SHA=$(git rev-parse HEAD)
```

That build's deploy steps will fail because the service and job don't exist in
`us-central1` yet. That's fine. All we need from it is the pushed image.


## Step 3: Create the new service

The new service should match the current one:

- Service account: the default compute account
  (`1010470870543-compute@developer.gserviceaccount.com`)
- 1 CPU, 512 MiB memory, startup CPU boost on, at most 20 instances
- Public access with the invoker check turned off (`--no-invoker-iam-check`)
- The same environment variables, plus `GCP_REGION=us-central1`
- `PHOTOPAINTER_CONFIG` mounted from the same secret

The easiest way to copy everything is to export the current service, edit
it, and apply it in the new region:

```bash
gcloud run services describe slideshow-backend \
  --region=northamerica-northeast1 --format=export > service.yaml
```

In `service.yaml`, change the image to the new `us-central1` image, remove the
`WORKFLOW_URL` variable, and add `GCP_REGION`. Then:

```bash
gcloud run services replace service.yaml --region=us-central1
```

Delete `service.yaml` when you're done, since it contains the OAuth client
secret and API keys in plain text.

Once it's running, note the new address. You'll need it in the next two
steps. Then update `REDIRECT_URI` on the new service to use it.

**Google sign-in.** In the Google Cloud console, open the OAuth client and
add the new callback address (`<new address>/auth/google/callback`) to the
allowed redirect URIs. Keep the old one for now, so the Montréal service keeps
working too.


## Step 4: Create the new processor job

Export and re-apply the job the same way:

```bash
gcloud run jobs describe slideshow-processor \
  --region=northamerica-northeast1 --format=export > job.yaml
```

Change the image, and set `BACKEND_API_URL` to the new service's address. Keep
the `slideshow-service-account` service account, 2 CPUs and 2 GiB of memory.

```bash
gcloud run jobs replace job.yaml --region=us-central1
```

Permissions don't need to change. The service's account has `run.admin` on the
whole project, so it can start the job in any region.


## Step 5: Test the new service

Before touching anything that people or devices depend on, check the new
address by hand:

- Sign in with Google.
- Import a few photos and confirm the processor job runs in `us-central1`
  (check `gcloud run jobs executions list --region=us-central1`).
- Confirm the processed images show up.
- Load the device and photopainter feeds.

If something is wrong, the Montréal service is still running and nothing has
been lost. Both services use the same database and bucket.

One thing to watch: during this overlap, an import started on the Montréal
service still runs the Montréal job, and an import started on the new service
runs the new job. Both write to the same place, so that's fine, but avoid
running big imports on both at once.


## Step 6: Point deploys at the new region

The Cloud Build trigger (`milo-slideshow-backend-build`) has its own
`_DEPLOY_REGION` and `_AR_HOSTNAME` settings, and those win over the values in
`cloudbuild.yaml`. So editing the file isn't enough. You have to change them on
the trigger too, or delete them from the trigger so the file's values are
used.

Deleting them from the trigger is the better option, because then the region
only lives in the repo.

While you're there: the trigger also stores the Gemini API key as a plain
substitution. Nothing in `cloudbuild.yaml` uses it, so it can probably just be
removed. If it's needed, it belongs in Secret Manager.

There's also an older trigger, `milo-slideshow-processor-build`, that points at
`packages/processor/cloudbuild.yaml`. That file no longer exists, so that
trigger can be deleted.

Then merge this branch to `main` and confirm the next push deploys to
`us-central1`.


## Step 7: Move everything over to the new address

- Update the photopainter and any other devices to the new address.
- Update your bookmarks.
- Sign in again on each browser you use.

Then leave the Montréal service running for about a week, and check its logs
for any requests that are still arriving:

```bash
gcloud run services logs read slideshow-backend \
  --region=northamerica-northeast1 --limit=50
```

If something is still calling it, that's something you missed in this step.


## Step 8: Clean up Montréal

Once the old service has been quiet for a while:

```bash
gcloud run services delete slideshow-backend --region=northamerica-northeast1
gcloud run jobs delete slideshow-processor --region=northamerica-northeast1
gcloud workflows delete trigger-image-job --location=northamerica-northeast1
gcloud tasks queues delete image-processing-queue --location=northamerica-northeast1
gcloud artifacts repositories delete cloud-run-source-deploy --location=northamerica-northeast1
```

Then remove the old callback address from the Google OAuth client.

Deleting the old image repo also stops the storage charges for those 8.8 GB.


## Later: give it an address that doesn't change

The address changing is the most painful part of this move, and it will
happen again if you ever move regions, rename the service or switch
projects.

If you map a domain you own, such as `slides.milo.codes`, to the service, the
devices and the sign-in callback can use that address. Then a future move
only means re-pointing the domain. Cloud Run domain mappings are supported in
`us-central1`.

If you want to do that, it's easiest to do it during Step 7, so the devices
only need to be updated once.
