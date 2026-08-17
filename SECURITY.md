# Bornebit&Spatial System Security and Privacy Policy

## Purpose

This policy defines how the OilWatch/NG Energy Map application protects users, operational map data, imported project files, credentials, and embedded deployments. Security is a shared responsibility between Bornebit&Spatial System and each organization operating the software.

## Supported deployment

Security updates apply to the current deployed version. Production operators should keep Python, browser libraries, Earth Engine dependencies, and operating-system packages patched. Development servers must not be exposed directly to the public internet; place the application behind a maintained HTTPS reverse proxy or managed application gateway.

## Reporting a vulnerability

Report suspected vulnerabilities privately to the designated Bornebit&Spatial System security contact. Include the affected version, reproduction steps, impact, and any relevant logs with secrets removed. Do not publish details or access data belonging to other users. The organization should acknowledge reports within two business days, triage them within five business days, and coordinate remediation and disclosure.

## Security controls

The web server applies these baseline controls:

- Content Security Policy limiting scripts, styles, images, connections, forms, objects, and embedding.
- Same-origin framing by default. Approved customer systems must be explicitly listed in `EMBED_ALLOWED_ORIGINS`.
- CORS responses only for explicitly allowed embedding origins.
- MIME sniffing protection, no-referrer browsing, and restrictive browser Permissions Policy.
- POST request bodies limited to 64 KB for thermal-analysis geometry.
- Imported KML, GeoJSON, and Shapefile selections processed locally in the browser, limited to 25 MB and 15,000 features.
- Imported display values escaped before insertion into map popups to reduce cross-site scripting risk.
- No camera, microphone, geolocation, payment, USB, serial, Bluetooth, or browsing-topics permission is granted by the application.

Production deployments must additionally provide:

1. HTTPS with TLS 1.2 or newer and HTTP Strict Transport Security at the reverse proxy.
2. Named user accounts, strong password policy, MFA for administrators, session expiry, and role-based access control.
3. A secrets manager for Earth Engine, API, SMTP, database, and storage credentials. Secrets must never be committed to source control or exposed to client JavaScript.
4. Rate limiting for API endpoints and authentication attempts.
5. Central audit logs for sign-in, imports, exports, administrative changes, and security events, with access restricted to authorized reviewers.
6. Encrypted backups with tested restoration and documented retention periods.
7. Dependency and vulnerability scanning before releases.
8. Separate development, test, and production environments.

## Privacy principles

- Collect only data required for monitoring and incident planning.
- Do not store imported customer project files on the server unless a future feature clearly requests and authorizes upload.
- Browser-local preferences and cached rig geocodes must not contain passwords, personal identifiers, or confidential operational notes.
- Do not use precise user location, camera, microphone, advertising identifiers, or behavioral tracking.
- Explain each external data provider and its purpose. Current map workflows may contact Google Earth Engine, OpenStreetMap/Nominatim, CARTO, ArcGIS VIIRS, and documented public energy-data sources.
- Give customers a documented process to request access, correction, export, retention information, and deletion of any account or server-side personal data introduced by a production identity system.
- Operational alerts are decision-support evidence, not proof of an incident. Human verification remains required.

## Data classification and retention

Use these minimum classes:

- **Public:** published satellite observations and public infrastructure references.
- **Internal:** ordinary saved projects and non-sensitive operational annotations.
- **Confidential:** customer infrastructure, incident plans, precise unpublished coordinates, and exports.
- **Restricted:** authentication secrets, private keys, access tokens, and security investigation material.

Retention must be purpose-limited. The current browser alert queue is designed for approximately 24 hours. Production audit retention should be defined contractually, while confidential project data should be deleted when the project or agreed retention period ends. Backups must follow the same deletion schedule after their recovery window.

## Secure embedding

Embedding is denied outside the same origin by default. For an approved customer portal, set a comma-separated allowlist, for example:

```text
EMBED_ALLOWED_ORIGINS=https://operations.customer.example,https://emergency.customer.example
```

Do not use `*` in production. The parent application must use HTTPS, authenticate its users, restrict iframe permissions with `sandbox` and `allow`, and validate all `postMessage` origins. Each customer should receive a separate deployment or tenant boundary when confidential project data is introduced.

## Incident response

For a suspected compromise: preserve relevant logs, revoke exposed credentials, isolate affected services, assess accessed data, restore from a known-good release, notify affected organizations as required, document the root cause, and verify corrective controls before reopening access. Legal notification deadlines depend on the applicable jurisdiction and customer contract.

## Known scope limits

This baseline does not by itself provide user authentication, tenant isolation, a database authorization layer, a web application firewall, or regulatory certification. Those controls must be completed before hosting confidential multi-user production data.
