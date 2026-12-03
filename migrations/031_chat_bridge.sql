CREATE TABLE chat_binding_challenges (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),connection_id text NOT NULL,code_hash text NOT NULL UNIQUE,
 status text NOT NULL CHECK(status IN ('pending','claimed','confirmed','revoked')),peer_id text,author_kind text,
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL
);
CREATE TABLE chat_identity_bindings (
 connection_id text NOT NULL,peer_id text NOT NULL,author_kind text NOT NULL,user_id uuid NOT NULL REFERENCES users(id),
 revision uuid NOT NULL,verified_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,
 PRIMARY KEY(connection_id,peer_id,author_kind)
);
CREATE INDEX chat_bindings_user ON chat_identity_bindings(user_id);
CREATE TABLE chat_bridge_nonces (nonce text PRIMARY KEY,expires_at timestamptz NOT NULL);
CREATE TABLE chat_operations (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),connection_id text NOT NULL,peer_id text NOT NULL,author_kind text NOT NULL,
 call jsonb NOT NULL,state text NOT NULL,revision int NOT NULL,summary text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE chat_external_states (
 connection_id text NOT NULL,kind text NOT NULL CHECK(kind IN ('calendar','approval')),source_id text NOT NULL,
 project_id uuid NOT NULL REFERENCES projects(id),source_status text,source_snapshot jsonb NOT NULL DEFAULT '{}',observed_at timestamptz,revision int NOT NULL DEFAULT 1,
 linked_by uuid NOT NULL REFERENCES users(id),linked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(connection_id,kind,source_id)
);
