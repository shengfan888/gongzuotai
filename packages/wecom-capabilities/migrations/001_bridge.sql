CREATE TABLE IF NOT EXISTS cc_messages (
 id uuid PRIMARY KEY, tenant_id text NOT NULL, connection_id text NOT NULL, provider_id text NOT NULL,
 peer_id text NOT NULL, conversation_id text NOT NULL, occurred_at timestamptz NOT NULL,
 payload_cipher text NOT NULL, payload_hash text NOT NULL, state text NOT NULL DEFAULT 'received',
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(tenant_id,connection_id,provider_id)
);
CREATE INDEX IF NOT EXISTS cc_messages_pending ON cc_messages(state,created_at);
CREATE TABLE IF NOT EXISTS cc_intents (
 id uuid PRIMARY KEY, tenant_id text NOT NULL, connection_id text NOT NULL, message_id uuid NOT NULL REFERENCES cc_messages(id),
 peer_id text NOT NULL, conversation_id text NOT NULL, tool text NOT NULL, payload_cipher text NOT NULL,
 state text NOT NULL CHECK(state IN ('awaiting_confirmation','queued','running','succeeded','failed','unknown','cancelled')),
 actor_id text NOT NULL, binding_revision text NOT NULL, expires_at timestamptz NOT NULL,
 confirmation_message_id uuid REFERENCES cc_messages(id), lease_id uuid, lease_until timestamptz,
 result_cipher text, error_code text, revision int NOT NULL DEFAULT 1,published_revision int NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(message_id)
);
CREATE INDEX IF NOT EXISTS cc_intents_pending ON cc_intents(state,created_at);
CREATE TABLE IF NOT EXISTS cc_outbox (
 id uuid PRIMARY KEY, intent_id uuid NOT NULL REFERENCES cc_intents(id), message_id uuid NOT NULL REFERENCES cc_messages(id),
 tenant_id text NOT NULL, connection_id text NOT NULL, peer_id text NOT NULL, conversation_id text NOT NULL,
 phase text NOT NULL, payload_cipher text NOT NULL, state text NOT NULL CHECK(state IN ('pending','sending','provider_accepted','failed','unknown','waiting_user','blocked','workbench_only')),
 lease_id uuid, lease_until timestamptz, provider_id text, error_code text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(intent_id,phase)
);
CREATE TABLE IF NOT EXISTS cc_reply_windows (
 tenant_id text NOT NULL,connection_id text NOT NULL,conversation_id text NOT NULL,
 latest_user_at timestamptz NOT NULL, remaining int NOT NULL CHECK(remaining BETWEEN 0 AND 5), frozen boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,connection_id,conversation_id)
);
CREATE TABLE IF NOT EXISTS cc_nonces (key_id text NOT NULL,nonce text NOT NULL,expires_at timestamptz NOT NULL,PRIMARY KEY(key_id,nonce));
CREATE TABLE IF NOT EXISTS cc_cursors (tenant_id text NOT NULL,connection_id text NOT NULL,cursor_cipher text NOT NULL,PRIMARY KEY(tenant_id,connection_id));
CREATE TABLE IF NOT EXISTS cc_poll_leases (tenant_id text NOT NULL,connection_id text NOT NULL,owner uuid NOT NULL,expires_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,connection_id));
