ALTER TABLE resource_media ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','replaced'));
ALTER TABLE resource_categories ADD COLUMN is_custom boolean NOT NULL DEFAULT false;
ALTER TABLE resource_revisions ADD COLUMN schema_version integer NOT NULL DEFAULT 1;
ALTER TABLE resource_media ADD COLUMN material_kind text NOT NULL DEFAULT 'real' CHECK(material_kind IN ('real','sample','render','example'));
ALTER TABLE resource_media ADD COLUMN sku_id uuid REFERENCES service_skus(id);
ALTER TABLE resource_media ADD COLUMN source_asset_id uuid REFERENCES media_assets(id);
ALTER TABLE resource_media ADD COLUMN transform jsonb NOT NULL DEFAULT '{}';
ALTER TABLE resource_media ADD COLUMN replaced_by uuid REFERENCES resource_media(id);
ALTER TABLE media_assets ADD COLUMN source_asset_id uuid REFERENCES media_assets(id);
UPDATE resource_media SET material_kind='example' WHERE is_example;
CREATE TABLE resource_photo_notes (
 resource_id uuid NOT NULL REFERENCES resources(id), slot text NOT NULL, reason text NOT NULL,
 updated_by uuid NOT NULL REFERENCES users(id),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(resource_id,slot)
);
CREATE TABLE supplier_onboarding_progress (
 supplier_id uuid NOT NULL REFERENCES organizations(id),user_id uuid NOT NULL REFERENCES users(id),step integer NOT NULL CHECK(step BETWEEN 1 AND 6),
 resource_id uuid REFERENCES resources(id),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(supplier_id,user_id)
);
ALTER TABLE supplier_applications ADD COLUMN primary_contact_id uuid REFERENCES users(id);
ALTER TABLE supplier_applications ADD COLUMN backup_contact_id uuid REFERENCES users(id);
CREATE TABLE supplier_join_requests (
 id uuid PRIMARY KEY,supplier_id uuid REFERENCES organizations(id),requested_by uuid NOT NULL REFERENCES users(id),registration_identifier text NOT NULL,
 message text NOT NULL,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),response text,reviewed_by uuid REFERENCES users(id),
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE service_skus ADD COLUMN duration_minutes integer CHECK(duration_minutes>0);
ALTER TABLE service_skus ADD COLUMN lead_hours integer CHECK(lead_hours>=0);
ALTER TABLE service_skus ADD COLUMN cancellation_rule text NOT NULL DEFAULT '';
ALTER TABLE service_skus ADD COLUMN revision_source_id uuid REFERENCES service_skus(id);
ALTER TABLE availability ADD COLUMN kind text NOT NULL DEFAULT 'available' CHECK(kind IN ('available','blocked'));
ALTER TABLE availability ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded'));
ALTER TABLE availability ADD COLUMN valid_until timestamptz;
ALTER TABLE availability ADD COLUMN revision integer NOT NULL DEFAULT 1;
UPDATE availability SET kind='blocked' WHERE capacity=0;
CREATE TABLE resource_inventory_holds (
 id uuid PRIMARY KEY,resource_id uuid NOT NULL REFERENCES resources(id),inventory_pool_id uuid NOT NULL REFERENCES inventory_pools(id),
 project_id uuid NOT NULL REFERENCES projects(id),quantity numeric(16,4) NOT NULL CHECK(quantity>0),start_at timestamptz NOT NULL,end_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','consumed','released','expired')),
 source text NOT NULL,created_by uuid NOT NULL REFERENCES users(id),ended_at timestamptz,end_reason text,
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),CHECK(end_at>start_at)
);
CREATE INDEX resource_hold_capacity ON resource_inventory_holds(inventory_pool_id,start_at,end_at) WHERE status='active';
ALTER TABLE participations ADD COLUMN preferences jsonb NOT NULL DEFAULT '{}';
CREATE TABLE participation_checkin_operations (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),participation_id uuid NOT NULL REFERENCES participations(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE participation_billing_basis (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),quote_revision_id uuid NOT NULL REFERENCES quote_revisions(id),
 line_ids uuid[] NOT NULL,billable_headcount integer NOT NULL CHECK(billable_headcount>0),confirmed_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE participation_cancellation_reviews (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),participation_id uuid NOT NULL REFERENCES participations(id),
 participation_revision integer NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed')),reason text NOT NULL,resolution text,
 change_request_id uuid REFERENCES change_requests(id),reviewed_by uuid REFERENCES users(id),revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(participation_id,participation_revision)
);
ALTER TABLE feedback_responses ADD COLUMN processing_state text NOT NULL DEFAULT 'unreviewed' CHECK(processing_state IN ('unreviewed','acknowledged','improvement_planned','closed'));
CREATE TABLE feedback_improvements (
 id uuid PRIMARY KEY,feedback_id uuid NOT NULL REFERENCES feedback_responses(id),project_id uuid NOT NULL REFERENCES projects(id),title text NOT NULL,
 owner_id uuid NOT NULL REFERENCES users(id),due_at timestamptz NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','done')),
 result text,created_by uuid NOT NULL REFERENCES users(id),revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),escalated_at timestamptz
);
ALTER TABLE complaints ADD COLUMN ticket_number text;
ALTER TABLE complaints ADD COLUMN response_due_at timestamptz NOT NULL DEFAULT (now()+interval '48 hours');
ALTER TABLE complaints ADD COLUMN first_responded_at timestamptz;
ALTER TABLE complaints ADD COLUMN escalated_at timestamptz;
UPDATE complaints SET ticket_number='SF-'||to_char(created_at,'YYYYMMDD')||'-'||upper(left(replace(id::text,'-',''),10));
CREATE UNIQUE INDEX complaint_ticket_number ON complaints(ticket_number);
CREATE TABLE complaint_events (
 id uuid PRIMARY KEY,complaint_id uuid NOT NULL REFERENCES complaints(id),actor_id uuid NOT NULL REFERENCES users(id),action text NOT NULL,
 status text NOT NULL,body text NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
