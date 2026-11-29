CREATE TABLE IF NOT EXISTS users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  full_name text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  phone text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer', 'attendant', 'manager', 'admin')),
  station_id bigint,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS username text;
UPDATE users SET username = 'staff-' || id WHERE role <> 'customer' AND username IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx ON users (lower(username)) WHERE username IS NOT NULL;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_staff_username_check
    CHECK (role = 'customer' OR username IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS stations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  location text NOT NULL,
  active boolean NOT NULL DEFAULT true
);

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_station_fk FOREIGN KEY (station_id) REFERENCES stations(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS fuel_packages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  grade text NOT NULL,
  litres integer NOT NULL CHECK (litres > 0),
  price_tambala bigint CHECK (price_tambala > 0),
  validity_hours integer CHECK (validity_hours > 0),
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE fuel_packages ALTER COLUMN price_tambala DROP NOT NULL;
ALTER TABLE fuel_packages ALTER COLUMN validity_hours DROP NOT NULL;

CREATE TABLE IF NOT EXISTS fuel_rates (
  grade text PRIMARY KEY CHECK (grade IN ('petrol', 'diesel')),
  price_tambala integer NOT NULL CHECK (price_tambala > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_attempts (
  key text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS customer_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  customer_id bigint NOT NULL REFERENCES users(id),
  station_id bigint NOT NULL REFERENCES stations(id),
  station_name text NOT NULL,
  fuel_grade text NOT NULL,
  package_name text NOT NULL,
  litres_milli bigint NOT NULL CHECK (litres_milli > 0),
  total_tambala bigint NOT NULL CHECK (total_tambala > 0),
  payment_method text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'paid', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS customer_orders_customer_history_idx ON customer_orders (customer_id, id DESC);

CREATE TABLE IF NOT EXISTS payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES customer_orders(id),
  provider text NOT NULL,
  provider_reference text NOT NULL,
  amount_tambala bigint NOT NULL CHECK (amount_tambala > 0),
  status text NOT NULL CHECK (status IN ('confirmed', 'failed')),
  verified_at timestamptz NOT NULL,
  UNIQUE (provider, provider_reference)
);

CREATE UNIQUE INDEX IF NOT EXISTS payments_one_confirmed_per_order_idx ON payments (order_id) WHERE status = 'confirmed';

CREATE TABLE IF NOT EXISTS vouchers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL UNIQUE REFERENCES customer_orders(id),
  reference text NOT NULL UNIQUE,
  token_hash text NOT NULL UNIQUE,
  token_encrypted text NOT NULL,
  pin_hash text NOT NULL,
  pin_encrypted text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'redeemed', 'cancelled')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS redemptions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  voucher_id bigint NOT NULL UNIQUE REFERENCES vouchers(id),
  attendant_id bigint NOT NULL REFERENCES users(id),
  station_id bigint NOT NULL REFERENCES stations(id),
  redeemed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS redemptions_station_time_idx ON redemptions (station_id, redeemed_at DESC);

CREATE TABLE IF NOT EXISTS station_fuel_stock (
  station_id bigint NOT NULL REFERENCES stations(id),
  grade text NOT NULL CHECK (grade IN ('petrol', 'diesel')),
  litres_milli bigint NOT NULL CHECK (litres_milli BETWEEN 0 AND 10000000000),
  measured_at timestamptz NOT NULL DEFAULT now(),
  recorded_by bigint NOT NULL REFERENCES users(id),
  PRIMARY KEY (station_id, grade)
);

CREATE TABLE IF NOT EXISTS station_daily_usage (
  station_id bigint NOT NULL REFERENCES stations(id),
  grade text NOT NULL CHECK (grade IN ('petrol', 'diesel')),
  usage_date date NOT NULL,
  litres_milli bigint NOT NULL CHECK (litres_milli BETWEEN 0 AND 10000000000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  recorded_by bigint NOT NULL REFERENCES users(id),
  PRIMARY KEY (station_id, grade, usage_date)
);

CREATE TABLE IF NOT EXISTS voucher_reservations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  voucher_id bigint NOT NULL UNIQUE REFERENCES vouchers(id),
  attendant_id bigint NOT NULL REFERENCES users(id),
  station_id bigint NOT NULL REFERENCES stations(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS voucher_reservations_station_idx ON voucher_reservations (station_id, id);

CREATE TABLE IF NOT EXISTS voucher_pin_attempts (
  reference_hash text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refunds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL UNIQUE REFERENCES customer_orders(id),
  external_reference text NOT NULL UNIQUE,
  amount_tambala bigint NOT NULL CHECK (amount_tambala > 0),
  reason text NOT NULL,
  recorded_by bigint NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS loyalty_program_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  active boolean NOT NULL,
  points_per_litre integer NOT NULL CHECK (points_per_litre BETWEEN 1 AND 1000000),
  threshold_points bigint NOT NULL CHECK (threshold_points BETWEEN 1 AND 1000000000),
  reward_litres_milli bigint NOT NULL CHECK (reward_litres_milli BETWEEN 1 AND 10000000000),
  effective_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint NOT NULL REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS loyalty_program_effective_idx ON loyalty_program_versions (effective_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id bigint REFERENCES users(id),
  action text NOT NULL,
  subject_type text NOT NULL,
  subject_id text,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
