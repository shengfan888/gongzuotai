CREATE TABLE IF NOT EXISTS organizations (
 id uuid PRIMARY KEY, name text NOT NULL, kind text NOT NULL CHECK(kind IN ('operator','customer','supplier')),
 is_demo boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS users (
 id uuid PRIMARY KEY, name text NOT NULL, role text NOT NULL CHECK(role IN ('ops','finance','client','supplier','participant','expert')),
 org_id uuid REFERENCES organizations(id), permissions text[] NOT NULL DEFAULT '{}',
 phone_lookup_hash text UNIQUE, phone_cipher text, phone_verified_at timestamptz,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','deleted')),
 is_demo boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS phone_challenges (
 id uuid PRIMARY KEY,phone_lookup_hash text NOT NULL,phone_cipher text NOT NULL,code_hash text NOT NULL,
 purpose text NOT NULL,attempts int NOT NULL DEFAULT 0,expires_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'pending',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS phone_challenges_rate ON phone_challenges(phone_lookup_hash,created_at);
CREATE TABLE IF NOT EXISTS projects (
 id uuid PRIMARY KEY,tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111',
 customer_org_id uuid REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),owner_id uuid NOT NULL REFERENCES users(id),
 name text NOT NULL,business_line text NOT NULL CHECK(business_line IN ('private_travel','corporate_event','vip_reception')),
 scenario text NOT NULL,stage text NOT NULL DEFAULT 'needs_confirmation' CHECK(stage IN ('needs_confirmation','planning','pricing','contracting','preparing','delivering','reviewing','closed','on_hold','cancelled')),
 previous_stage text,timezone text NOT NULL DEFAULT 'Asia/Shanghai',start_date date,end_date date,
 target_headcount int NOT NULL CHECK(target_headcount>0),budget_minor bigint CHECK(budget_minor>=0),
 requirements jsonb NOT NULL DEFAULT '{}',active_plan_revision_id uuid,revision int NOT NULL DEFAULT 1,
 is_demo boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),CHECK(end_date IS NULL OR start_date IS NULL OR end_date>=start_date)
);
CREATE TABLE IF NOT EXISTS project_members (
 project_id uuid NOT NULL REFERENCES projects(id),user_id uuid NOT NULL REFERENCES users(id),
 party_org_id uuid REFERENCES organizations(id),role text NOT NULL,status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(project_id,user_id)
);
CREATE TABLE IF NOT EXISTS plan_revisions (
 id uuid PRIMARY KEY,project_id uuid NOT NULL,tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111',
 version_no int NOT NULL,status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','in_review','released','superseded')),
 title text NOT NULL,items jsonb NOT NULL DEFAULT '[]',total_minor bigint NOT NULL DEFAULT 0 CHECK(total_minor>=0),
 missing_prices int NOT NULL DEFAULT 0 CHECK(missing_prices>=0),revision int NOT NULL DEFAULT 1,
 created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id),UNIQUE(project_id,version_no)
);
CREATE OR REPLACE FUNCTION protect_plan_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status IN ('released','superseded') AND
 ROW(NEW.project_id,NEW.title,NEW.items,NEW.total_minor,NEW.missing_prices,NEW.created_by,NEW.version_no)
 IS DISTINCT FROM ROW(OLD.project_id,OLD.title,OLD.items,OLD.total_minor,OLD.missing_prices,OLD.created_by,OLD.version_no)
 THEN RAISE EXCEPTION 'IMMUTABLE_VERSION' USING ERRCODE='23514'; END IF;
 IF OLD.status IN ('released','superseded') AND NEW.status NOT IN ('released','superseded') THEN RAISE EXCEPTION 'IMMUTABLE_VERSION' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER plan_snapshot_guard BEFORE UPDATE ON plan_revisions FOR EACH ROW EXECUTE FUNCTION protect_plan_snapshot();
CREATE TABLE IF NOT EXISTS audit_events (
 id uuid PRIMARY KEY,actor_id uuid REFERENCES users(id),action text NOT NULL,object_id text NOT NULL,
 details jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS command_receipts (
 actor_id uuid NOT NULL REFERENCES users(id),route text NOT NULL,idempotency_key text NOT NULL,
 request_hash text NOT NULL,result jsonb,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(actor_id,route,idempotency_key)
);
CREATE TABLE IF NOT EXISTS media_assets (
 id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES users(id),org_id uuid REFERENCES organizations(id),
 project_id uuid REFERENCES projects(id),visibility text NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','project','public')),
 scan_status text NOT NULL CHECK(scan_status IN ('ready','quarantined','rejected')),
 rights_confirmed boolean NOT NULL DEFAULT false,purpose text NOT NULL,original_name text NOT NULL,
 storage_key text NOT NULL UNIQUE,mime_type text NOT NULL,byte_size bigint NOT NULL CHECK(byte_size>0),source_hash text NOT NULL,
 review_state text NOT NULL DEFAULT 'pending' CHECK(review_state IN ('pending','approved','rejected')),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),is_demo boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS operational_settings (
 key text PRIMARY KEY,value jsonb NOT NULL,revision int NOT NULL DEFAULT 1,updated_by uuid REFERENCES users(id),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consent_records (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),purpose text NOT NULL CHECK(purpose IN ('service','media_publication','marketing','activity_notification')),
 policy_version text NOT NULL,choice boolean NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS privacy_requests (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),request_type text NOT NULL CHECK(request_type IN ('access','delete','withdraw')),
 status text NOT NULL DEFAULT 'open',notes text NOT NULL DEFAULT '',response text,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox_events (
 id uuid PRIMARY KEY,event_type text NOT NULL,object_id text NOT NULL,payload jsonb NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'pending',attempts int NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now()
);
