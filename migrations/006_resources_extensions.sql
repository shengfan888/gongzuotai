ALTER TABLE supplier_members ADD CONSTRAINT supplier_member_role CHECK(role IN ('owner','editor','executor','finance'));
ALTER TABLE supplier_members ADD COLUMN revision integer NOT NULL DEFAULT 1;
ALTER TABLE supplier_members ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE resource_import_jobs DROP CONSTRAINT resource_import_jobs_status_check;
ALTER TABLE resource_import_jobs ADD CONSTRAINT resource_import_jobs_status_check CHECK(status IN ('preview','committed','rollback_partial','rolled_back'));
CREATE TABLE resource_import_changes (
 id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES resource_import_jobs(id), row_number integer NOT NULL,
 resource_id uuid NOT NULL REFERENCES resources(id), change_type text NOT NULL CHECK(change_type IN ('created','updated')),
 before_snapshot jsonb, after_revision integer NOT NULL, after_draft_revision_id uuid NOT NULL REFERENCES resource_revisions(id), after_fingerprint text NOT NULL,
 rolled_back boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(job_id,row_number)
);

ALTER TABLE supplier_help_requests ADD CONSTRAINT supplier_help_status CHECK(status IN ('open','assigned','responded','closed'));
ALTER TABLE supplier_help_requests ADD COLUMN owner_id uuid REFERENCES users(id);
ALTER TABLE supplier_help_requests ADD COLUMN revision integer NOT NULL DEFAULT 1;
ALTER TABLE supplier_help_requests ADD COLUMN last_response text;
ALTER TABLE supplier_help_requests ADD COLUMN resolution text;
ALTER TABLE supplier_help_requests ADD COLUMN closed_at timestamptz;
ALTER TABLE supplier_help_requests ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TABLE supplier_help_events (
 id uuid PRIMARY KEY, request_id uuid NOT NULL REFERENCES supplier_help_requests(id), actor_id uuid NOT NULL REFERENCES users(id),
 action text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE resources ADD COLUMN last_supplier_confirmed_at timestamptz;
ALTER TABLE resources ADD COLUMN next_review_at timestamptz NOT NULL DEFAULT (now()+interval '90 days');
CREATE TABLE resource_maintenance_tasks (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources(id), supplier_id uuid NOT NULL REFERENCES organizations(id),
 reason text NOT NULL CHECK(reason IN ('review_due','evidence_expiring','evidence_expired','price_expiring','price_expired')),
 dedupe_key text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','done')),
 notification_state text NOT NULL DEFAULT 'pending' CHECK(notification_state IN ('pending','running','manual_required','failed')),
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz,
 last_error text, due_at timestamptz NOT NULL, details jsonb NOT NULL DEFAULT '{}', resolution text,
 resolved_by uuid REFERENCES users(id), revision integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resource_maintenance_retry ON resource_maintenance_tasks(notification_state,next_attempt_at) WHERE status='open';

CREATE TABLE participation_import_jobs (
 id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), created_by uuid NOT NULL REFERENCES users(id),
 status text NOT NULL DEFAULT 'preview' CHECK(status IN ('preview','committed')), rows jsonb NOT NULL,
 results jsonb NOT NULL DEFAULT '[]', revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE pending_participations (
 id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), import_job_id uuid NOT NULL REFERENCES participation_import_jobs(id),
 row_number integer NOT NULL, target_phone_hash text NOT NULL, phone_mask text NOT NULL, name text NOT NULL,
 age_band text NOT NULL CHECK(age_band IN ('adult','child','senior')), relationship text NOT NULL CHECK(relationship IN ('self','child','family')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','cancelled')),
 claimed_by uuid REFERENCES users(id), participation_id uuid REFERENCES participations(id), claimed_at timestamptz,
 created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(import_job_id,row_number)
);
CREATE INDEX pending_participation_identity ON pending_participations(target_phone_hash) WHERE status='pending';

CREATE OR REPLACE FUNCTION protect_resource_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='approved' AND ROW(NEW.name,NEW.category,NEW.city,NEW.address,NEW.description,NEW.capacity,NEW.attributes,NEW.media_ids,NEW.status,NEW.evidence_valid_until)
 IS DISTINCT FROM ROW(OLD.name,OLD.category,OLD.city,OLD.address,OLD.description,OLD.capacity,OLD.attributes,OLD.media_ids,OLD.status,OLD.evidence_valid_until)
 THEN RAISE EXCEPTION 'IMMUTABLE_RESOURCE_VERSION' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
