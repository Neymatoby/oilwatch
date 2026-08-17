# Connect Google Earth Engine

The dashboard now attempts Earth Engine automatically whenever it starts. It never asks for credentials through the web page and never stores a key in the dashboard.

## Recommended local sign-in

1. Create or select a Google Cloud project.
2. Enable the Earth Engine API.
3. Register the project for commercial or noncommercial Earth Engine use:
   `https://code.earthengine.google.com/register?project=YOUR_PROJECT_ID`
4. In `C:\oil-rig-monitor\.env`, set:
   `GEE_PROJECT_ID=YOUR_PROJECT_ID`
5. From PowerShell in `C:\oil-rig-monitor`, run:

   `.\venv\Scripts\python.exe run.py auth`

6. Complete the Google browser consent flow, then restart the dashboard server. Cached credentials are reused automatically.

## Unattended/server connection

Use Application Default Credentials where possible. If a service-account JSON key is unavoidable, keep it outside the repository and set:

`GOOGLE_APPLICATION_CREDENTIALS=C:\secure\earth-engine-service-account.json`

The Cloud project must be registered for Earth Engine, the API must be enabled, and the service account needs the required Earth Engine and Service Usage permissions. Never commit the JSON key.

## Verify

Open `/api/gee/status`. A successful connection reports `"connected": true`. The map's top-right chip then shows the newest usable Sentinel-2 scene date. Best-clear optical imagery uses Sentinel-2 SR Harmonized with Cloud Score+ per-pixel masking; thermal uses Landsat 8/9 Collection 2 Level 2 `ST_B10` (100 m native thermal resolution, distributed on a 30 m grid).

The dashboard initializes Earth Engine automatically at server startup, checks the session whenever the page requests refreshed tiles, and runs a five-minute server-side keep-alive. If a health check fails, it marks the session offline and retries initialization automatically. Persisted user credentials or a `GOOGLE_APPLICATION_CREDENTIALS` service-account key are still required; automation cannot create authorization by itself.

Official guidance:

- https://developers.google.com/earth-engine/guides/access
- https://developers.google.com/earth-engine/guides/auth
- https://developers.google.com/earth-engine/guides/service_account
