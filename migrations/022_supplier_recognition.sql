CREATE TABLE supplier_recognition_jobs (
 id uuid PRIMARY KEY, supplier_id uuid NOT NULL REFERENCES organizations(id),
 asset_id uuid NOT NULL REFERENCES media_assets(id), source_hash text NOT NULL,
 document_type text NOT NULL DEFAULT 'business_registration' CHECK(document_type IN ('business_registration','service_qualification')),
 status text NOT NULL CHECK(status IN ('queued','running','needs_confirmation','no_text','applied','failed','disabled','cancelled')),
 engine text NOT NULL, candidates jsonb NOT NULL DEFAULT '[]', confirmations jsonb NOT NULL DEFAULT '[]',
 confirmed_by uuid REFERENCES users(id), confirmed_at timestamptz, applied_application_revision integer,
 last_error text, attempts integer NOT NULL DEFAULT 0, started_at timestamptz,
 revision integer NOT NULL DEFAULT 1, created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(supplier_id,asset_id)
);
CREATE INDEX supplier_recognition_queue ON supplier_recognition_jobs(status,created_at) WHERE status='queued';
