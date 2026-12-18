# Public release guide

## Running locally

Install Python dependencies with `python -m pip install -r requirements.txt`.
Start the dashboard with `python run.py dashboard`. See README.md and
dashboard/GEE_SETUP.md for data-provider configuration. Keep credentials in
local environment variables or a private .env file.

## 3D and map assets

The opening globe uses Three.js r170 and OrbitControls, vendored under
dashboard/vendor/three with its MIT license. WebGL support is required for
the opening globe. Test the 2D map, 3D Earth, layer switching and reduced-motion
behavior on supported devices. Check attribution and redistribution rights for
textures, basemaps, logos and imagery before a public deployment. Provider
terms and API quotas apply independently of the source-code license.

## Annotations and claims

Preserve original observations, source references, capture times, coordinate
uncertainty and competing interpretations. A claim can remain useful as a
hypothesis when its status and validation steps are visible. The screening
output records flare hypotheses separately from confirmed causes. FRP and
proximity alone do not establish an operational flare.

Use independently reviewed events and non-events for validation. Record
unobservable scenes as unknown, preserve misses, and report sample sizes,
time windows and uncertainty with any accuracy percentile. The interface's
90th-percentile accuracy reference remains unvalidated.

The local case-study directory and image assets are excluded from Git because
they may contain confidential field evidence or third-party imagery. Supply
approved material privately in data/case_studies and dashboard/assets/case_studies.
Keep original annotations intact and obtain permission before publishing them.
The synthetic example in docs/examples illustrates a shareable annotation.

## Before hosting publicly

- Review existing Git history and tracked datasets for sensitive coordinates,
  customer evidence, personal data and redistribution restrictions.
- Confirm rights for each third-party dataset and asset, and add required notices.
- Choose and add a project license if redistribution is intended.
- Run the regression suite and browser checks, including WebGL failure behavior.
- Use a maintained HTTPS gateway with authentication, authorization, rate limits
  and tenant isolation. The local Python server is intended for local use.
- Protect operator tokens, private evidence and exports. Configure retention and
  access controls before handling real customer data.
- Verify live provider access, claims and model performance independently.
