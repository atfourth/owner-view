-- 007: IronPulse SaaS subscriptions (gym owners paying IronPulse).
-- Separate from gym-member payments. Safe/additive; existing gyms are
-- grandfathered so deployment never locks out current accounts.

CREATE TABLE IF NOT EXISTS subscription_plans (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  interval_months INTEGER NOT NULL DEFAULT 0,
  trial_days INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO subscription_plans(code,name,price_paise,interval_months,trial_days) VALUES
  ('trial','Free Trial',0,0,7),
  ('monthly','Monthly',29900,1,0),
  ('annual','Annual',299900,12,0)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS gym_subscriptions (
  gym_id UUID PRIMARY KEY REFERENCES gyms(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'trial' REFERENCES subscription_plans(code),
  status TEXT NOT NULL DEFAULT 'trialing'
    CHECK (status IN ('trialing','pending_payment','active','past_due','expired','cancelled')),
  trial_start TIMESTAMPTZ,
  trial_end TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  grandfathered BOOLEAN NOT NULL DEFAULT FALSE,
  override_until TIMESTAMPTZ,
  override_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscription_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id UUID NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL REFERENCES subscription_plans(code),
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  provider TEXT NOT NULL DEFAULT 'razorpay',
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','paid','failed','refunded')),
  failure_reason TEXT,
  raw JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_payments_gym ON subscription_payments(gym_id,created_at DESC);

CREATE TABLE IF NOT EXISTS subscription_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id UUID REFERENCES gyms(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor TEXT,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_events_gym ON subscription_events(gym_id,created_at DESC);

CREATE TABLE IF NOT EXISTS subscription_webhook_events (
  provider TEXT NOT NULL DEFAULT 'razorpay',
  event_id TEXT NOT NULL,
  type TEXT,
  payload JSONB,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider,event_id)
);

-- Grandfather every gym that exists at migration time.
INSERT INTO gym_subscriptions(gym_id,plan_code,status,grandfathered)
SELECT id,'monthly','active',TRUE FROM gyms
ON CONFLICT (gym_id) DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('007_saas_subscriptions')
ON CONFLICT DO NOTHING;
