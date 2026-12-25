# Deployment Guide: Light to Sheet

This guide walks you through deploying Light to Sheet as a public web app with Google Sign-In authentication, served on a custom domain.

**What you'll set up:**

- Firebase Authentication (Google Sign-In) — handles user login
- Google Cloud Run — hosts your app, scales automatically
- Custom domain (`video2notes.app`) — your app's public address
- YouTube download proxy — routes YouTube downloads through your Mac
- Total monthly cost: **$0** (free tier), and about $1 for the domain

**Time required:** ~45 minutes

---

## Prerequisites

- A Google account (Gmail)
- A credit card for Google Cloud verification (you will NOT be charged — it's only for identity verification, and we stay within the free tier)
- A domain on Cloudflare (we use `video2notes.app`, purchased through Cloudflare Registrar)
- Git installed on your machine

---

## Step 1: Create a Google Cloud Account

If you already have a Google Cloud account, skip to Step 2.

1. Go to [https://cloud.google.com](https://cloud.google.com)
2. Click **Get started for free**
3. Sign in with your Google account
4. Enter your billing information (credit card required for verification)
5. You'll receive **$300 in free credits** valid for 90 days
6. After the free trial, the always-free tier kicks in — Cloud Run's free tier is very generous

> **Will I be charged?** No. Google Cloud does not auto-charge when the free trial ends. You must manually upgrade to a paid account. Even then, our setup stays well within the always-free tier limits.

---

## Step 2: Create a Google Cloud Project

1. Go to [https://console.cloud.google.com](https://console.cloud.google.com)
2. Click the project dropdown at the top of the page (it might say "Select a project" or show an existing project name)
3. Click **New Project**
4. Enter a project name: `light-to-sheet`
5. Click **Create**
6. Wait a few seconds, then make sure the new project is selected in the dropdown

**Write down your Project ID** — you'll see it below the project name (it looks like `light-to-sheet` or `light-to-sheet-12345`). You'll need this later.

---

## Step 3: Set Up Firebase Authentication

### 3a. Create a Firebase Project

1. Go to [https://console.firebase.google.com](https://console.firebase.google.com)
2. Click **Create a project** (or **Add project**)
3. Enter project name: `light-to-sheet`
4. Firebase will detect your existing Google Cloud project — **select it** to link them together
5. You can disable Google Analytics (not needed) — click **Continue**
6. Click **Create project**, then **Continue** when it's ready

### 3b. Enable Google Sign-In

1. In the Firebase Console, click **Authentication** in the left sidebar (under "Build")
2. Click **Get started**
3. Click the **Sign-in method** tab
4. Click **Google** in the providers list
5. Toggle the **Enable** switch to ON
6. Enter a **Project support email** (your Gmail address)
7. Click **Save**

### 3c. Register Your Web App

1. In the Firebase Console, click the **gear icon** (top-left, next to "Project Overview") then **Project settings**
2. Scroll down to **Your apps** section
3. Click the **web icon** (`</>`) to add a web app
4. Enter a nickname: `light-to-sheet-web`
5. Do NOT check "Also set up Firebase Hosting"
6. Click **Register app**
7. You'll see a code block with `firebaseConfig`. It looks like this:

```javascript
const firebaseConfig = {
  apiKey: "AIzaSyB1234567890abcdefg",
  authDomain: "light-to-sheet.firebaseapp.com",
  projectId: "light-to-sheet",
  storageBucket: "light-to-sheet.appspot.com",
  messagingSenderId: "123456789",
  appId: "1:123456789:web:abcdef123456"
};
```

1. **Copy these values.** You need them for the next step.
2. Click **Continue to console**

> **Are these values secret?** No. Firebase config values are designed to be public. They only identify your project. Security is enforced server-side by verifying tokens.

### 3d. Paste Config Into Your Code

Open `static/js/auth.js` and find this block at the top:

```javascript
const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  appId: "YOUR_APP_ID",
};
```

Replace the placeholder values with the real values from Step 3c. Save the file.

---

## Step 4: Install the Google Cloud CLI

### macOS (using Homebrew)

```bash
brew install --cask google-cloud-sdk
```

### macOS (manual install)

```bash
curl https://sdk.cloud.google.com | bash
```

Then restart your terminal.

### Verify Installation

```bash
gcloud --version
```

You should see version info. If you get "command not found", restart your terminal.

---

## Step 5: Authenticate and Configure gcloud

Run these commands one at a time:

```bash
# Log in to Google Cloud (opens a browser window)
gcloud auth login

# Set your project (replace with YOUR project ID from Step 2)
gcloud config set project light-to-sheet
```

When `gcloud auth login` runs, it will open your browser. Sign in with the same Google account you used for Cloud Console.

---

## Step 6: Enable Required APIs

These APIs need to be turned on before deploying. Run all five commands:

```bash
# Cloud Run API (hosts your app)
gcloud services enable run.googleapis.com

# Artifact Registry API (stores your Docker image)
gcloud services enable artifactregistry.googleapis.com

# Cloud Build API (builds your Docker image)
gcloud services enable cloudbuild.googleapis.com

# Firestore API (saves per-user job metadata)
gcloud services enable firestore.googleapis.com

# Cloud Storage API (saves each song's score, MIDI and pictures)
gcloud services enable storage.googleapis.com
```

Each command takes about 10-30 seconds. You'll see "Operation finished successfully" for each.

---

## Step 6b: Create the Firestore database + GCS bucket

These are one-time resources used by the per-user library ("Your songs").
To try the app without them, leave `GCS_BUCKET` out in Step 7: songs are then
kept on the instance's temporary disk and disappear whenever Cloud Run restarts
it. With `GCS_BUCKET` both have to be there.

```bash
# Firestore database (Native mode, same region as Cloud Run)
gcloud firestore databases create --location=us-central1

# GCS bucket — name must be globally unique. Use your project ID as prefix:
gsutil mb -l us-central1 -b on gs://light-to-sheet-jobs
# If that name is taken: gs://<your-project-id>-jobs
```

> **Note:** `-b on` enables uniform bucket-level access (recommended). Files
> are still private — the backend serves them through authenticated endpoints,
> never directly.

---

## Step 7: Deploy to Cloud Run

Make sure you are in the project root directory (where `Dockerfile` is located):

```bash
cd ~/Documents/Light_To_Sheet
```

Grant Storage, Cloud Build, Firestore, and GCS object access to the compute service account:

```bash
# Look up your project number (used in the service-account email)
PROJECT_NUM=$(gcloud projects describe light-to-sheet --format='value(projectNumber)')
SA="${PROJECT_NUM}-compute@developer.gserviceaccount.com"

gcloud projects add-iam-policy-binding light-to-sheet \
  --member="serviceAccount:${SA}" --role='roles/storage.admin'

gcloud projects add-iam-policy-binding light-to-sheet \
  --member="serviceAccount:${SA}" --role='roles/cloudbuild.builds.builder'

# Firestore read/write (per-user job metadata)
gcloud projects add-iam-policy-binding light-to-sheet \
  --member="serviceAccount:${SA}" --role='roles/datastore.user'

# GCS read/write/delete on our bucket only
gsutil iam ch "serviceAccount:${SA}:objectAdmin" gs://light-to-sheet-jobs
```

Then deploy. **Note the `--set-env-vars GCS_BUCKET=...` — the library feature needs it:**

```bash
gcloud run deploy light-to-sheet \
  --source . \
  --region us-central1 \
  --max-instances 1 \
  --memory 2Gi \
  --cpu 2 \
  --timeout 900 \
  --allow-unauthenticated \
  --set-env-vars "GCS_BUCKET=light-to-sheet-jobs"
```

> **Important:** `--set-env-vars` *replaces* the whole set. If you already set
> `DOWNLOAD_PROXY_URL` and `PROXY_API_KEY` for the YouTube proxy, include them
> in this command too, or use `--update-env-vars` instead to merge.

**What each flag does:**

| Flag | Purpose |
|------|---------|
| `--source .` | Builds the Docker image from your Dockerfile |
| `--region us-central1` | Deploys to Iowa, USA (good free tier coverage) |
| `--max-instances 1` | Keeps all requests on one server. Uploads arrive in 8 MB pieces and must all reach the instance that will process them |
| `--memory 2Gi` | 2 GB RAM. Videos are held on the instance's in-memory disk while they are read. That is why one may have 500 MB and all together 600 (`ROOM_FOR_VIDEOS_BYTES` in `app.py`; those that were left behind make room for new ones). Besides, finding the keyboard in one takes up to 0.5 GB (a phone's 4K recording the most), and reading its notes up to 0.8 GB (15 minutes or more). Two are worked on at a time, or only one while the videos themselves take more than 300 MB (`TWO_AT_ONCE_BYTES`) |
| `--cpu 2` | 2 CPU cores for FFmpeg; two videos can be decoded at once |
| `--timeout 900` | Allows up to 15 minutes per request. A transcription keeps its request open and streams progress; most finish in under a minute |
| `--allow-unauthenticated` | Lets anyone visit the page (Firebase handles login, not Cloud Run) |

**During deployment:**

- If asked to create an Artifact Registry repository, type **Y** and press Enter
- If asked to enable APIs, type **Y** and press Enter
- The first deployment takes 5-10 minutes (building the Docker image)

**When it finishes**, you'll see the Service URL (e.g., `https://light-to-sheet-xxxxx-uc.a.run.app`).

---

## Step 8: Add Authorized Domains to Firebase

Firebase needs to know which domains are legitimate for Google Sign-In.

1. Go to [Firebase Console](https://console.firebase.google.com) and select your project
2. Click **Authentication** in the left sidebar
3. Click the **Settings** tab
4. Click **Authorized domains**
5. Add **both** of these domains (without `https://`):
   - Your Cloud Run URL: `light-to-sheet-xxxxx-uc.a.run.app`
   - Your custom domain: `video2notes.app`
6. Click **Add** for each

---

## Step 9: Set Up Custom Domain

### 9a. Verify Domain Ownership

Google Cloud needs to verify you own the domain:

```bash
gcloud domains verify video2notes.app
```

This opens a browser to Google Search Console. It will ask you to add a DNS TXT record.

Go to **Cloudflare dashboard → video2notes.app → DNS** and add the TXT record it provides:

| Type | Name | Content |
|------|------|---------|
| `TXT` | `@` | `google-site-verification=xxxxxxxxxxxx` |

Wait 1-2 minutes, then click **Verify** in the browser.

### 9b. Create Domain Mapping

```bash
gcloud beta run domain-mappings create \
  --service light-to-sheet \
  --domain video2notes.app \
  --region us-central1
```

### 9c. Add DNS Records in Cloudflare

The command above prints the required DNS records. Go to **Cloudflare dashboard → video2notes.app → DNS** and add the A records:

| Type | Name | Content | Proxy status |
|------|------|---------|--------------|
| `A` | `@` | `216.239.32.21` | DNS only (grey cloud) |
| `A` | `@` | `216.239.34.21` | DNS only (grey cloud) |
| `A` | `@` | `216.239.36.21` | DNS only (grey cloud) |
| `A` | `@` | `216.239.38.21` | DNS only (grey cloud) |

> **Important:** The proxy toggle must be set to **DNS only** (grey cloud icon, not orange). If Cloudflare proxies the traffic (orange cloud), Google's SSL certificate provisioning will fail.

### 9d. Wait for SSL Certificate

Google automatically provisions an SSL certificate. This can take **15-30 minutes** for a new domain.

Check the status:

```bash
gcloud beta run domain-mappings describe \
  --domain video2notes.app \
  --region us-central1
```

Look for `CertificateProvisioned` — when its `status` changes from `Unknown` to `True`, your domain is live.

You can also verify DNS propagation:

```bash
dig video2notes.app A +short
# Should return: 216.239.32.21, 216.239.34.21, 216.239.36.21, 216.239.38.21
```

---

## Step 10: YouTube Download Proxy

YouTube blocks video downloads from ALL cloud server IPs. The solution is a tiny proxy server running on your Mac (residential IP) exposed via a permanent Cloudflare Tunnel.

> **Note:** Uploading a video file works without this setup. This step is only needed if you want pasted YouTube links to work.

For full setup instructions, see **[DOWNLOAD_PROXY_SETUP.md](DOWNLOAD_PROXY_SETUP.md)**.

**Quick summary:**

1. Generate an API key: `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`
2. Install waitress if not already: `pip install waitress`
3. Start the proxy: `PROXY_API_KEY=your-key python3 download_proxy.py`
4. Start the permanent tunnel: `cloudflared tunnel run piano-proxy`
5. Configure Cloud Run with the permanent proxy URL:

```bash
gcloud run services update light-to-sheet \
  --region us-central1 \
  --update-env-vars "DOWNLOAD_PROXY_URL=https://proxy.video2notes.app,PROXY_API_KEY=your-key"
```

The proxy URL `proxy.video2notes.app` is permanent — it never changes when you restart the tunnel.

---

## Step 11: Test Your Deployment

1. Open [https://video2notes.app](https://video2notes.app) in a browser
2. You should see the start screen with a **Sign in with Google** button in the corner
3. Click **Try it with a sample**. A Google Sign-In popup should appear; sign in
4. The progress steps tick off: upload, find the keyboard, read the notes, find the beat, save
5. The studio opens with the piano roll and the sheet music of "Ode to Joy"
   (110 notes, 4/4, D major); press play
6. Go back with the arrow at the top left — the song is listed under **Your songs**.
   Reload the page: it should still be there (that is Firestore + Cloud Storage working)
7. Now paste a YouTube URL of a Synthesia piano video and click **Transcribe**.
   This is the step that needs the download proxy (Step 10); if only this
   step fails, the app itself is fine and the proxy or tunnel is not

If everything works, congratulations — your app is live!

---

## How to Stop, Redeploy, and Restart Everything

Use this when you've made code changes and want to update the live app. There are three components: the **Cloud Run app**, the **download proxy** (your Mac), and the **Cloudflare tunnel**.

### 1. Stop the Download Proxy and Tunnel

On your Mac, press `Ctrl+C` in both terminals:
- The terminal running `python3 download_proxy.py` (kills the waitress server)
- The terminal running `cloudflared tunnel run piano-proxy`

### 2. Deploy Updated Code to Cloud Run

```bash
cd ~/Documents/Light_To_Sheet
gcloud run deploy light-to-sheet \
  --source . \
  --region us-central1 \
  --max-instances 1 \
  --memory 2Gi \
  --cpu 2 \
  --timeout 900 \
  --allow-unauthenticated
```

Wait for `Service [light-to-sheet] revision [...] has been deployed`. Takes 3-5 minutes (Docker layer caching).

> **Note:** A plain `gcloud run deploy --source .` preserves all existing env vars
> (`PROXY_API_KEY`, `DOWNLOAD_PROXY_URL`, `GCS_BUCKET`). You only need to pass
> `--set-env-vars` or `--update-env-vars` when changing one of them.

### 3. Restart the Download Proxy

**Terminal 1:**
```bash
cd ~/Documents/Light_To_Sheet
PROXY_API_KEY=your-secret python3 download_proxy.py
```

### 4. Restart the Cloudflare Tunnel

**Terminal 2:**
```bash
cloudflared tunnel run piano-proxy
```

### 5. Verify

```bash
# Check that every part of the app can be loaded (this also wakes it up)
curl https://video2notes.app/api/ready
# → {"ready":true}

# Check proxy is reachable
curl https://proxy.video2notes.app/health
# → {"status":"ok"}
```

If a part can't be loaded, the first answer names it, and the log says why. (While others wait for the app to wake up, it may name what is only still loading: ask again a few seconds later.)

Open [https://video2notes.app](https://video2notes.app), sign in, and test with a YouTube URL.

### Quick Reference (copy-paste)

```bash
# — On your Mac, stop everything first (Ctrl+C in both terminals) —

# Deploy
cd ~/Documents/Light_To_Sheet
gcloud run deploy light-to-sheet --source . --region us-central1 --max-instances 1 --memory 2Gi --cpu 2 --timeout 900 --allow-unauthenticated

# Restart proxy (Terminal 1)
PROXY_API_KEY=your-secret python3 download_proxy.py

# Restart tunnel (Terminal 2)
cloudflared tunnel run piano-proxy
```

---

## Architecture Overview

```
                    ┌──────────────────────┐
                    │   video2notes.app     │
                    │   (Cloud Run)         │
 User ────────────► │                      │
                    │   Flask + Firebase    │
                    │   Auth + FFmpeg       │
                    └──────────┬───────────┘
                               │ YouTube URL?
                               ▼
                    ┌──────────────────────┐
                    │ proxy.video2notes.app │
                    │ (Cloudflare Tunnel)   │
                    └──────────┬───────────┘
                               │
                               ▼
                    ┌──────────────────────┐
                    │   Your Mac           │
                    │   download_proxy.py  │
                    │   (residential IP)   │
                    └──────────┬───────────┘
                               │
                               ▼
                    ┌──────────────────────┐
                    │   YouTube            │
                    └──────────────────────┘
```

| URL | What it serves |
|-----|----------------|
| `video2notes.app` | The main web app (Cloud Run) |
| `proxy.video2notes.app` | YouTube download proxy (your Mac via Cloudflare Tunnel) |

---

## Troubleshooting

### YouTube URL download fails

- You need the download proxy running on your Mac — see Step 10 / [DOWNLOAD_PROXY_SETUP.md](DOWNLOAD_PROXY_SETUP.md)
- Check that both the proxy (`download_proxy.py`) and tunnel (`cloudflared tunnel run piano-proxy`) are running
- Check that the `DOWNLOAD_PROXY_URL` env var on Cloud Run is set to `https://proxy.video2notes.app`
- **Choose a video** (uploading the file) always works regardless of proxy status

### "Sign-in popup doesn't appear" or "auth/unauthorized-domain" error

- Make sure you added both `video2notes.app` and your Cloud Run URL to Firebase Authorized Domains (Step 8)
- Make sure the URLs don't include `https://` when adding them

### "Something went wrong while reading this video"

- Check Cloud Run logs: `gcloud run services logs read light-to-sheet --region us-central1`
- Errors the user can fix ("couldn't find a keyboard", "too long", "not a video") are shown to them in full and are not logged as failures

### Everyone can use the app without signing in

- The `DEBUG` environment variable is set on the service. It switches sign-in off and is for local development only. Remove it:
  `gcloud run services update light-to-sheet --region us-central1 --remove-env-vars DEBUG`

### "Your songs" is empty after a redeploy

- `GCS_BUCKET` is not set, so songs were kept on the instance's temporary disk. See Step 6b and Step 7
- Songs saved by the first version of the app (before sheet music) are still listed; they offer their original files and a note to transcribe the video again

### "Your library can't be reached at the moment"

- `GCS_BUCKET` is set, but Firestore or the bucket doesn't answer, or doesn't let the app in. The songs in it are safe, and corrections wait in the browser. The app tries to save a song that was just finished for some minutes; then it has to be transcribed again
- If it doesn't go away by itself, the log says why, below "The library can't be reached" or "The library could not be opened": `gcloud run services logs read light-to-sheet --region us-central1`
- Check that the database and the bucket exist (Step 6b) and that the service account has its roles (Step 7)

### Deployment fails with "build error"

- Make sure your `Dockerfile` is in the project root directory (not inside `.devcontainer/`)
- Make sure all files are saved and committed

### "Authentication required" 401 error

- The Firebase config in `static/js/auth.js` might be wrong — double-check the values from Step 3c
- Clear your browser cache and try again

### Custom domain shows "site can't be reached"

- Verify DNS records are set: `dig video2notes.app A +short`
- Make sure the Cloudflare proxy toggle is **DNS only** (grey cloud, not orange)
- SSL certificate provisioning can take 15-30 minutes for new domains

### The first visit after a while is slow

- The app sleeps when nobody uses it, and the first visitor wakes it up. That should take about 2 seconds for the page and a few more for the library; see [Waking up](#waking-up)
- If it takes much longer, `curl https://video2notes.app/api/ready` tells whether a part of the app can't be loaded, and the log says why

---

## Waking up

The app sleeps when nobody has used it for about 15 minutes. That is why it
costs nothing. Whoever comes next wakes it up: Google starts a container, which
takes about a second, and Python loads the app inside it. In a fresh container
a file is fetched over the network when it is first read, so what counts is how
much has to be read before the first answer. OpenCV, NumPy, Google's libraries
and yt-dlp are about a thousand files: with them, the page takes 6 to 9 seconds.
Therefore:

- Only what the page itself needs is loaded before the first answer. The rest
  follows in the background, first what the library needs, then the engine
  (`src/later.py`, and "Waking up" in `app.py`). Whoever needs a part earlier
  waits for that part only.
- Cloud Run gives an app hardly any processor time while no request is open. So
  the page keeps one open, to `/api/ready`, until everything is loaded.
- The container is prepared while it is built (`Dockerfile`): Python's bytecode
  is there, and so is a list of the files that a start needs. `start.sh` reads
  those ahead, many at a time, while Python is starting.
- The start-up probe is Cloud Run's default, "is the port open?". Leave it like
  that. Gunicorn opens the port before it loads the app, and the visitor's
  request is handed over right then. A probe that asks the app itself would only
  do so once a second.

That way the page should take about 2 seconds, and the library 2 or 3 more, in
the background. This is an estimate. How long the last starts really took, step
by step, is in the log:

```bash
gcloud logging read 'resource.labels.service_name="light-to-sheet" AND
  (textPayload:"Starting new instance" OR textPayload:"Listening at" OR textPayload:"Warmed up")' \
  --freshness 1d --order asc --format 'value(timestamp, textPayload)'
```

### If that is not enough

None of this is switched on. The prices are those of 24 December 2026 for
`us-central1` and a service of this size, 2 CPUs and 2 GiB
([Cloud Run](https://cloud.google.com/run/pricing),
[Cloud Scheduler](https://cloud.google.com/scheduler/pricing)).

| Option | Costs per month | What people notice |
|--------|-----------------|--------------------|
| Leave it as it is | $0 | After 15 quiet minutes, the next visitor waits about 2 seconds for the page |
| [The page from the edge](#the-page-from-the-edge) | $0 | The page is there at once. Songs and transcriptions still wait for the server |
| A ping every 10 minutes | $0 | The server is usually awake, without a promise |
| One instance that is always there | about $26 | The server is awake, except when Google restarts it |

**A ping every 10 minutes.** Google
[keeps an idle instance for up to 15 minutes](https://docs.cloud.google.com/run/docs/about-instance-autoscaling)
and doesn't charge for that time, so a visit every 10 minutes keeps it there.
It is a habit of Cloud Run, not a promise: of 60 starts in December none came
within 15 minutes of the one before, but Google may stop an idle instance
whenever it likes, and the next ping or visitor then wakes the app as usual.
Three Cloud Scheduler jobs are free (each further one is $0.10 a month). 4,380
pings a month, charged as 0.1 seconds on 2 CPUs each, are 876 of the 180,000
CPU-seconds and 4,380 of the 2 million requests that are free every month.

```bash
gcloud services enable cloudscheduler.googleapis.com
gcloud scheduler jobs create http keep-awake \
  --location us-central1 \
  --schedule "*/10 * * * *" \
  --http-method GET \
  --uri https://video2notes.app/api/ready

# To end it:
gcloud scheduler jobs delete keep-awake --location us-central1
```

**One instance that is always there.** While it is idle, a
[minimum instance](https://docs.cloud.google.com/run/docs/configuring/min-instances)
costs $0.0000025 per second for every CPU and for every GiB:
(2 + 2) × $0.0000025 × 2,628,000 seconds = **$26.28 a month**. The free
CPU-seconds don't help much here, a month on 2 CPUs has 5 million of them.
Google may still restart it at any time.

```bash
gcloud run services update light-to-sheet --region us-central1 --min 1

# To end it:
gcloud run services update light-to-sheet --region us-central1 --min 0
```

---

## Cost Breakdown

| Service | Free Tier | Your Expected Usage | Monthly Cost |
|---------|-----------|-------------------|--------------|
| Firebase Auth | Unlimited users | Any | **$0** |
| Cloud Run | 180,000 vCPU-seconds/month | ~750 video requests (2 min each) | **$0** |
| Cloud Build | 120 build-minutes/day | A few deploys | **$0** |
| Artifact Registry | 500 MB storage, then $0.10 per GB a month | 1 Docker image (~1 GB); those of earlier deploys stay until you delete them | **a few cents** |
| Cloudflare Tunnel | Unlimited | Always-on tunnel | **$0** |
| Cloudflare Domain | ~$10-15/year | `video2notes.app` | **~$1/month** |
| **Total** | | | **~$1/month** |

Plus your **$300 free credit** covers the first 90 days regardless.

---

## Scaling Up Later (If Your App Gets Popular)

1. **Give the one instance more room first.** It decodes two videos at a time
   and queues the rest. With `--cpu 4 --memory 4Gi` it can do about twice that,
   once `app.py` says so too (`_decoding`, `ROOM_FOR_VIDEOS_BYTES` and
   `TWO_AT_ONCE_BYTES`). This is the cheapest step.

2. **More instances need changes to the code.** Finished songs already live in
   Firestore and Cloud Storage, so they are visible from any instance. What
   ties the app to `--max-instances 1` is what one instance knows and the
   others don't. A file arrives in 8 MB pieces that are kept on the disk of the
   instance that received them, and the request that starts the transcription
   must reach that same instance. So must the one that asks for its events again
   after the connection broke (`src/work.py`). `--session-affinity` makes that
   likely but not certain. To scale out properly, have the browser upload
   straight to Cloud Storage (a signed resumable-upload URL) and let
   `/api/process` read the file from the bucket. Three more things in `app.py`
   are in memory and would move to Firestore at the same time: the work that is
   going on, the turns of those who change the same song (`in_turn`), and the
   rate limit.

3. **Keep one instance awake** if people often have to wait for the first
   answer: see [Waking up](#waking-up) for what that costs and what is free.

---

## The page from the edge

*Prepared in `edge/`, and tested without Cloudflare. It has never been switched on.*

Cloudflare, where the domain is registered already, can give out the page itself, from a data centre close to each visitor. Only what is under `/api/` then goes on to Cloud Run.

- The page opens at once for first-time visitors too. In a test with a server that takes 7 seconds to wake up, it was there in less than a second instead of 7 to 8.
- Robots that only look at the page don't wake the server any more.
- People who come back hardly notice a difference: their browser has kept the page anyway (`static/sw.js`).

### To decide first

- **Sign-in tokens, videos and scores then pass through Cloudflare on their way to Google.** The Worker keeps nothing, but Cloudflare takes the encryption off and puts it on again, so it is one more company to trust. Today only the download proxy goes through it.
- **Every deploy has one more step.** Whoever forgets it leaves people with the page from before.

### What it costs

Nothing, within these limits of the free plan ([Workers](https://developers.cloudflare.com/workers/platform/limits/), [static files](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/), looked up on 24 December 2026):

| | Free plan | This app |
|---|---|---|
| The page and its files | Free and unlimited, up to 20,000 files of 25 MiB each | About 160 files, the largest 0.25 MB |
| Requests that run the Worker: `/api/…`, and addresses that don't exist | 100,000 a day | About 5 to open a song, 70 to send in a video of 500 MB |
| Size of a request | 100 MB | Videos are sent in pieces of 8 MB |
| How long an answer may take | No limit while the visitor stays connected | A transcription reports its progress for a few minutes |
| Processor time per request | 10 ms, without waiting | The Worker only hands things on |

After the 100,000th request of a day the page still opens, but nothing that needs the server works until midnight UTC.

### Try it out

1. Deploy the app to Cloud Run as always, from the same commit.
2. Write the app's own address into `edge/wrangler.jsonc`, as `ORIGIN`. It is printed by

   ```bash
   gcloud run services describe light-to-sheet --region us-central1 --format 'value(status.url)'
   ```

3. Put the page together and publish it, signed in to the Cloudflare account that has the domain:

   ```bash
   python3 edge/build.py
   cd edge
   npx wrangler login       # only the first time
   npx wrangler deploy
   ```

4. Open the address that it prints, `https://video2notes.<your account>.workers.dev`. To sign in there, add it to the authorized domains in Firebase (Step 8). Open a song, and send in a video.

### Switch it on for video2notes.app

1. In `edge/wrangler.jsonc`, remove the `//` in front of `"routes"`, and run `npx wrangler deploy` again. Nothing changes yet.
2. In the **Cloudflare dashboard → video2notes.app → DNS**, set the four `A` records of Step 9c from **DNS only** to **Proxied**. Keep the records themselves: they are the way back. Under **SSL/TLS → Edge Certificates**, leave **Always Use HTTPS** off, because Google couldn't renew its certificate otherwise. (Browsers always use HTTPS for `.app` addresses.)
3. About five minutes later, `curl -sI https://video2notes.app | grep -i '^server'` says `cloudflare` and no longer `Google Frontend`.

Sign-in stays as it is. The page still has the same address, which Firebase knows, and its window still opens at `light-to-sheet.firebaseapp.com`, the `authDomain` in `static/js/auth.js`.

From then on, a deploy is the server first and the page second:

```bash
gcloud run deploy light-to-sheet --source . --region us-central1 --max-instances 1 --memory 2Gi --cpu 2 --timeout 900 --allow-unauthenticated &&
python3 edge/build.py && (cd edge && npx wrangler deploy)
```

The `&&` matters: if the first deploy fails, the page stays at the version that the server has.

### Go back

Set the four `A` records to **DNS only** again. After about five minutes everything goes straight to Google, as before. `npx wrangler rollback` in `edge/` is for the case that only the last version of the page was a mistake.

The Worker lets Google's checks for its own certificate through. Should that certificate have run out all the same (Step 9d shows it), Google issues a new one, which usually takes 15 minutes, but can take up to a day.

---

## Switching the service worker off

Browsers keep the page and its files (`static/sw.js`), so that it opens at once. Should that ever go wrong, for example because people are stuck with a broken page, this removes it everywhere:

```bash
gcloud run services update light-to-sheet --region us-central1 --update-env-vars SERVICE_WORKER=off
```

`/sw.js` is then a worker that deletes what the other one kept, and itself (`static/sw-off.js`). Browsers fetch it when somebody opens the page, so leave it like this for some weeks: whoever comes back later than that still has the old one. With the page at the edge, it takes `SERVICE_WORKER=off python3 edge/build.py` and `npx wrangler deploy` instead.

`--remove-env-vars SERVICE_WORKER` switches it on again.

Going back to an earlier revision needs none of this, even to one from before there was a service worker. When `/sw.js` is gone from the server, the service worker takes itself and everything it kept away, the next time somebody opens the page.

---

## Useful Commands Reference

```bash
# Check your deployment status
gcloud run services describe light-to-sheet --region us-central1

# Check custom domain status
gcloud beta run domain-mappings describe --domain video2notes.app --region us-central1

# View live logs
gcloud run services logs read light-to-sheet --region us-central1 --limit 50

# Stream logs in real-time
gcloud run services logs tail light-to-sheet --region us-central1

# Delete the service (stop all costs)
gcloud run services delete light-to-sheet --region us-central1

# List all deployed services
gcloud run services list

# Check proxy tunnel status
cloudflared tunnel info piano-proxy
```

---

## Local Development

To run the app locally without any Google credentials:

```bash
DEBUG=1 python app.py
```

`DEBUG=1` switches sign-in off (everyone is one local user) and keeps songs
on local disk. Never set it in production.

To run locally WITH Firebase auth:

1. Go to Firebase Console > Project Settings > Service Accounts
2. Click **Generate new private key** > **Generate key**
3. Save the JSON file somewhere safe (do NOT commit it to git)
4. Set the environment variable:

   ```bash
   export GOOGLE_APPLICATION_CREDENTIALS="/path/to/your-service-account-key.json"
   python app.py
   ```
