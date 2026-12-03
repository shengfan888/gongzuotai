-- Optional WeCom integration. No seeded identities, remote grants or synthetic receipts.
CREATE TABLE wecom_identities (
 user_id uuid NOT NULL REFERENCES users(id),corp_id text NOT NULL,wecom_userid text NOT NULL,
 verified_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,
 PRIMARY KEY(user_id,corp_id)
);
CREATE UNIQUE INDEX wecom_identity_active ON wecom_identities(corp_id,wecom_userid) WHERE revoked_at IS NULL;
CREATE TABLE wecom_oauth_states (
 state_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),corp_id text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','consumed','completed','failed')),
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL
);
CREATE INDEX wecom_oauth_user ON wecom_oauth_states(user_id,created_at);
CREATE TABLE wecom_callback_inbox (
 corp_id text NOT NULL,payload_hash text NOT NULL,payload_cipher text NOT NULL,
 status text NOT NULL DEFAULT 'received_unprocessed' CHECK(status IN ('received_unprocessed','processed','failed')),
 received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(corp_id,payload_hash)
);
CREATE TABLE wecom_probe_results (
 id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES users(id),corp_id text NOT NULL,
 operation text NOT NULL,status text NOT NULL CHECK(status IN ('passed','failed')),
 summary jsonb NOT NULL,checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wecom_archive_checkpoints (
 corp_id text PRIMARY KEY,seq numeric(20,0) NOT NULL DEFAULT 0 CHECK(seq>=0 AND seq<=18446744073709551615),
 lease_id uuid,lease_until timestamptz,last_success_at timestamptz,last_error_code text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wecom_archive_messages (
 corp_id text NOT NULL,seq numeric(20,0) NOT NULL CHECK(seq>0 AND seq<=18446744073709551615),msgid text NOT NULL,
 publickey_ver int NOT NULL,encrypt_random_key text NOT NULL,encrypt_chat_msg text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(corp_id,seq),UNIQUE(corp_id,msgid)
);
