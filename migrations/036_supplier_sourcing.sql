-- Basic registration is distinct from legal qualification and cooperation status.
ALTER TABLE supplier_applications ADD COLUMN introduction text NOT NULL DEFAULT '';
ALTER TABLE supplier_applications ADD COLUMN registration_status text NOT NULL DEFAULT 'draft' CHECK(registration_status IN ('draft','registered'));
ALTER TABLE supplier_applications ADD COLUMN registered_at timestamptz;
ALTER TABLE supplier_applications ADD COLUMN registration_source text NOT NULL DEFAULT 'legacy' CHECK(registration_source IN ('legacy','self','assisted'));
ALTER TABLE supplier_applications ADD COLUMN pending_self_confirmation boolean NOT NULL DEFAULT false;
CREATE TABLE supplier_business_contacts (
 supplier_id uuid PRIMARY KEY REFERENCES organizations(id),phone_cipher text NOT NULL,phone_hash text NOT NULL,
 source text NOT NULL CHECK(source IN ('provided','registered_account')),source_user_id uuid REFERENCES users(id),
 verification_status text NOT NULL CHECK(verification_status IN ('unverified','account_verified')),verified_at timestamptz,
 created_by uuid NOT NULL REFERENCES users(id),updated_by uuid NOT NULL REFERENCES users(id),
 revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_sourcing_preferences (
 supplier_id uuid PRIMARY KEY REFERENCES organizations(id),recipient_id uuid NOT NULL REFERENCES users(id),
 receive_demands boolean NOT NULL DEFAULT true,sms_enabled boolean NOT NULL DEFAULT false,
 categories text[] NOT NULL DEFAULT '{}',policy_version text NOT NULL DEFAULT 'supplier-sourcing-v1',
 revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_demands (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),current_version_id uuid,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','closed','expired')),
 revision integer NOT NULL DEFAULT 1,created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_demand_versions (
 id uuid PRIMARY KEY,demand_id uuid NOT NULL REFERENCES supplier_demands(id),version_no integer NOT NULL,
 title text NOT NULL,scope text NOT NULL,industries text[] NOT NULL DEFAULT '{}',resource_types text[] NOT NULL DEFAULT '{}',
 region text NOT NULL DEFAULT '',start_date date,end_date date,quantity numeric(16,4) NOT NULL CHECK(quantity>0),unit text NOT NULL,
 due_at timestamptz NOT NULL,public_budget_minor bigint CHECK(public_budget_minor>=0),
 change_note text NOT NULL DEFAULT '',project_revision integer NOT NULL,
 created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),published_at timestamptz,
 UNIQUE(demand_id,version_no),CHECK(end_date IS NULL OR start_date IS NULL OR end_date>=start_date)
);
ALTER TABLE supplier_demands ADD FOREIGN KEY(current_version_id) REFERENCES supplier_demand_versions(id);
CREATE TABLE supplier_demand_previews (
 id uuid PRIMARY KEY,demand_id uuid NOT NULL REFERENCES supplier_demands(id),version_id uuid NOT NULL REFERENCES supplier_demand_versions(id),
 demand_revision integer NOT NULL,candidate_ids uuid[] NOT NULL,created_by uuid NOT NULL REFERENCES users(id),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',used_at timestamptz,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_demand_recipients (
 id uuid PRIMARY KEY,demand_id uuid NOT NULL REFERENCES supplier_demands(id),version_id uuid NOT NULL REFERENCES supplier_demand_versions(id),
 supplier_id uuid NOT NULL REFERENCES organizations(id),recipient_id uuid REFERENCES users(id),
 status text NOT NULL DEFAULT 'invited' CHECK(status IN ('invited','responded','revoked','expired','superseded')),
 notification_note text NOT NULL DEFAULT '站内可查看；待人工跟进',
 response text CHECK(response IN ('interested','unavailable','needs_info','quoted')),response_note text,
 quoted_minor bigint CHECK(quoted_minor>=0),valid_until timestamptz,responded_by uuid REFERENCES users(id),responded_at timestamptz,
 supplier_request_id uuid REFERENCES supplier_requests(id),revision integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(version_id,supplier_id)
);
CREATE INDEX supplier_demand_recipient_scope ON supplier_demand_recipients(supplier_id,created_at DESC);
CREATE TABLE supplier_demand_responses (
 id uuid PRIMARY KEY,recipient_id uuid NOT NULL REFERENCES supplier_demand_recipients(id),response text NOT NULL,
 note text NOT NULL,quoted_minor bigint,valid_until timestamptz,created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE notification_jobs DROP CONSTRAINT notification_jobs_status_check;
ALTER TABLE notification_jobs ADD CONSTRAINT notification_jobs_status_check CHECK(status IN ('queued','sending','retry','accepted','delivered','failed','manual_required','cancelled','unknown'));
ALTER TABLE notification_jobs ADD COLUMN sourcing_delivery_key text;
CREATE UNIQUE INDEX notification_sourcing_destination_once ON notification_jobs(sourcing_delivery_key) WHERE sourcing_delivery_key IS NOT NULL;
CREATE OR REPLACE FUNCTION protect_supplier_demand_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.published_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'IMMUTABLE_DEMAND_VERSION' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER supplier_demand_version_immutable BEFORE UPDATE ON supplier_demand_versions FOR EACH ROW EXECUTE FUNCTION protect_supplier_demand_version();
