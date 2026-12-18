# TPA Mitra SaaS — Cloud Deployment & Operations Guide

This release (`hospital-tpa-commercial`) is a **Multi-Hospital SaaS (Option B)** edition of **Hospital TPA Desk (TPA Mitra)** with strict per-hospital (`hospital_id`) data, document, licensing, seat, and billing isolation.

## Architecture Highlights
- **Multi-Tenant Hospital Isolation**: Every clinical table, file path (`data/storage/tenants/<hospital_id>/`), patient folder, Universal Scanner workspace, tariff folder, audit log, seat registry, and PhonePe subscription transaction is isolated by `hospital_id`.
- **Shared Global Catalog + Per-Hospital Empanelments**: The starter catalog (**59 Insurers & 36 Pre-Auth Templates / 2,260 Mappings**) is shared read-only while each hospital stores its own Empanelment IDs, portal emails, and custom insurers inside `insurer_hospital_empanelments`.
- **Persistent SQLite Sessions & WAL-Safe Backups**: Uses `SQLiteSessionStore` (`sessions` table) and transactional WAL-safe `VACUUM INTO` backups instead of `MemoryStore` or raw file copies.
- **Zero Native C++ Dependencies**: Uses Node.js 24 built-in `node:sqlite`, ensuring clean `npm install --omit=dev` builds on Linux/Docker cloud platforms.

## Production Environment Variables
Configure these in Render / Railway / Docker before going live:
- `NODE_ENV=production`
- `STRICT_PRODUCTION=true` (enforces non-empty `SESSION_SECRET >= 16` chars)
- `SESSION_SECRET` (random 64-char secret)
- `DEVELOPER_PASSWORD` & `DEVELOPER_PIN` (required to unlock `/developer.html`)
- `OTP_TEST_MODE=false` (`true` only on temporary internal staging environments)
- `ALLOW_SANDBOX_TEST=false` (`true` only on temporary staging/Render test servers)
- `SEED_DEMO_TENANT=false` (set `true` only if you want a pre-seeded local demo tenant)
- `PHONEPE_SALT_KEY` & `PHONEPE_SALT_INDEX=1` (for S2S webhook signature + amount verification)
- `PUBLIC_URL` & `ALLOWED_ORIGINS` (explicit CORS allowlist in production)

## Cloud Deployment Options

### Option 1: Render.com (`render.yaml`)
1. Push `hospital-tpa-commercial` to a private GitHub repo.
2. Create a Blueprint (`render.yaml`) or Web Service (`npm install --omit=dev`, `npm start`, health check `/api/health`) with Persistent Disk mounted at `/app/data`.

### Option 2: Docker
```bash
docker build -t tpa-mitra-saas .
docker run -d -p 3000:3000 -e STRICT_PRODUCTION=true -e SESSION_SECRET=<long-secret> -e DEVELOPER_PASSWORD=<strong-pass> -e DEVELOPER_PIN=<pin> -v tpa_data:/app/data --name tpa-mitra tpa-mitra-saas
```

## Multi-Hospital Onboarding Flow
1. Open `/activation.html` to register a new hospital: accept the EULA, verify mobile via OTP, choose your **Hospital Admin Username & Password**, and activate a **30-Day Free Trial**.
2. Sign in on `/` (`index.html`) using your hospital's Admin credentials, add doctors/operators in **Admin Panel**, and start generating Pre-Auth PDFs and managing claims in isolation from all other onboarded hospitals.
3. Access `/developer.html` (using your configured `DEVELOPER_PASSWORD` + `DEVELOPER_PIN`) to view all onboarded hospitals, suspend/activate tenants, issue RS256 license tokens, or manage workstation seats.
