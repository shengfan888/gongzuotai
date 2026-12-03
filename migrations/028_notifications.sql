ALTER TABLE outbox_events ADD COLUMN notification_prepared_at timestamptz;
-- Existing manual follow-ups are not retrospectively sent when a gateway is enabled.
UPDATE outbox_events SET notification_prepared_at=now();
CREATE TABLE notification_preferences (
 user_id uuid NOT NULL REFERENCES users(id),channel text NOT NULL CHECK(channel IN ('sms','email','wechat')),
 enabled boolean NOT NULL DEFAULT false,revision int NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,channel)
);
CREATE TABLE notification_bindings (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),channel text NOT NULL CHECK(channel IN ('email','wechat')),
 target_cipher text,status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','pending','verified','failed','revoked','expired')),
 provider_ref text,verification_url text,last_error text,attempts int NOT NULL DEFAULT 0,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '30 minutes',started_at timestamptz,verified_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX notification_binding_verified ON notification_bindings(user_id,channel) WHERE status='verified';
CREATE TABLE notification_jobs (
 id uuid PRIMARY KEY,event_id uuid NOT NULL REFERENCES outbox_events(id),recipient_id uuid NOT NULL REFERENCES users(id),
 channel text NOT NULL CHECK(channel IN ('sms','email','wechat')),
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','retry','accepted','delivered','failed','manual_required','cancelled')),
 attempts int NOT NULL DEFAULT 0,next_attempt_at timestamptz NOT NULL DEFAULT now(),started_at timestamptz,
 provider_message_id text,destination_fingerprint text,dispatched_at timestamptz,last_error text,accepted_at timestamptz,delivered_at timestamptz,
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(event_id,recipient_id,channel)
);
CREATE INDEX notification_jobs_pending ON notification_jobs(status,next_attempt_at);
CREATE TABLE notification_receipts (
 event_id text PRIMARY KEY,body_hash text NOT NULL,job_id uuid REFERENCES notification_jobs(id),
 binding_id uuid REFERENCES notification_bindings(id),outcome text NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
