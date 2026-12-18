-- commercial_schema.sql (Multi-Hospital SaaS Licensing, Onboarding, Multi-Seat, Payments & Announcements)

CREATE TABLE IF NOT EXISTS hospital_licenses (
  hospital_id TEXT PRIMARY KEY,
  license_key TEXT,
  hospital_name TEXT,
  owner_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  eula_accepted INTEGER DEFAULT 0,
  eula_accepted_at DATETIME,
  otp_verified INTEGER DEFAULT 0,
  hwid TEXT,
  plan_tier TEXT DEFAULT 'UNACTIVATED',
  max_seats INTEGER DEFAULT 2,
  trial_started_at DATETIME,
  expires_at DATETIME,
  status TEXT DEFAULT 'UNACTIVATED',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (hospital_id) REFERENCES hospitals(hospital_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS otp_verifications (
  id TEXT PRIMARY KEY,
  hospital_id TEXT,
  purpose TEXT DEFAULT 'ONBOARDING',
  phone TEXT,
  email TEXT,
  otp_code TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  verified INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS registered_seats (
  seat_id TEXT PRIMARY KEY,
  hospital_id TEXT NOT NULL,
  device_fingerprint TEXT NOT NULL,
  device_label TEXT,
  ip_address TEXT,
  user_agent TEXT,
  status TEXT DEFAULT 'ACTIVE',
  first_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(hospital_id, device_fingerprint),
  FOREIGN KEY (hospital_id) REFERENCES hospitals(hospital_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payment_transactions (
  transaction_id TEXT PRIMARY KEY,
  hospital_id TEXT NOT NULL,
  hospital_name TEXT,
  phone TEXT,
  email TEXT,
  hwid TEXT,
  plan_tier TEXT DEFAULT 'PRO',
  max_seats INTEGER DEFAULT 5,
  validity_days INTEGER DEFAULT 365,
  amount_inr REAL DEFAULT 9999,
  status TEXT DEFAULT 'PENDING',
  gateway TEXT DEFAULT 'PHONEPE',
  gateway_ref TEXT,
  issued_token TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (hospital_id) REFERENCES hospitals(hospital_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS app_announcements (
  announcement_id TEXT PRIMARY KEY,
  hospital_id TEXT,
  version TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  severity TEXT DEFAULT 'info',
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  description TEXT,
  migrated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_otp_phone_verified ON otp_verifications(phone, verified, created_at);
CREATE INDEX IF NOT EXISTS idx_seats_hospital_status ON registered_seats(hospital_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_hospital_created ON payment_transactions(hospital_id, created_at);
