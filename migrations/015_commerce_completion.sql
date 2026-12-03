ALTER TABLE quote_lines ADD COLUMN tax_mode text NOT NULL DEFAULT 'unknown' CHECK(tax_mode IN ('unknown','included','excluded','not_applicable'));
ALTER TABLE quote_lines ADD COLUMN tax_minor bigint NOT NULL DEFAULT 0 CHECK(tax_minor>=0);
ALTER TABLE quote_revisions ADD COLUMN replaced_by uuid REFERENCES quote_revisions(id);
ALTER TABLE contracts ADD COLUMN service_scope text NOT NULL DEFAULT '';
ALTER TABLE contracts ADD COLUMN effectiveness_conditions text NOT NULL DEFAULT '';
ALTER TABLE contracts ADD COLUMN parent_contract_id uuid REFERENCES contracts(id);
ALTER TABLE contracts ADD COLUMN change_request_id uuid REFERENCES change_requests(id);
ALTER TABLE sales_orders ADD COLUMN latest_contract_id uuid REFERENCES contracts(id);
ALTER TABLE sales_orders ADD COLUMN service_snapshot jsonb NOT NULL DEFAULT '[]';
ALTER TABLE sales_orders ADD COLUMN completion_evidence text;
ALTER TABLE sales_orders ADD COLUMN cancellation_reason text;
UPDATE sales_orders SET latest_contract_id=contract_id;
CREATE TABLE sales_order_versions (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),sales_order_id uuid NOT NULL REFERENCES sales_orders(id),
 contract_id uuid NOT NULL UNIQUE REFERENCES contracts(id),quote_revision_id uuid NOT NULL REFERENCES quote_revisions(id),
 total_minor bigint NOT NULL CHECK(total_minor>=0),service_snapshot jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
UPDATE sales_orders o SET service_snapshot=COALESCE((SELECT jsonb_agg(jsonb_build_object('label',l.label,'quantity',l.quantity,'unit',l.unit,'unit_price_minor',l.unit_price_minor,'total_minor',l.total_minor,'tax_mode',l.tax_mode,'tax_minor',l.tax_minor,'included_items',l.included_items,'excluded_items',l.excluded_items) ORDER BY l.position) FROM contracts c JOIN quote_lines l ON l.quote_revision_id=c.quote_revision_id WHERE c.id=o.contract_id),'[]'::jsonb);
INSERT INTO sales_order_versions(id,project_id,sales_order_id,contract_id,quote_revision_id,total_minor,service_snapshot)
SELECT gen_random_uuid(),o.project_id,o.id,c.id,c.quote_revision_id,o.total_minor,o.service_snapshot FROM sales_orders o JOIN contracts c ON c.id=o.contract_id;
ALTER TABLE purchase_orders ADD COLUMN payment_terms text NOT NULL DEFAULT '按双方确认的付款安排执行';
ALTER TABLE reservations ADD COLUMN confirmed_quantity numeric(16,4) NOT NULL DEFAULT 0 CHECK(confirmed_quantity>=0 AND confirmed_quantity<=quantity);
ALTER TABLE reservations ADD COLUMN hold_id uuid;
ALTER TABLE reservations ADD COLUMN shortfall_resolved boolean NOT NULL DEFAULT false;
ALTER TABLE reservations DROP CONSTRAINT reservations_status_check;
ALTER TABLE reservations ADD CHECK(status IN ('requested','pending','partial','confirmed','failed','expired','cancelled'));
UPDATE reservations SET confirmed_quantity=quantity WHERE status='confirmed';
CREATE TABLE reservation_issues (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),reservation_id uuid NOT NULL REFERENCES reservations(id),supplier_org_id uuid NOT NULL REFERENCES organizations(id),
 kind text NOT NULL CHECK(kind IN ('partial','failed','expired')),description text NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
 change_request_id uuid REFERENCES change_requests(id),replacement_reservation_id uuid REFERENCES reservations(id),resolution text,
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(reservation_id,kind)
);
CREATE TABLE payment_exceptions (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),payment_id uuid NOT NULL REFERENCES payments(id),
 reason text NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),resolution text,created_by uuid NOT NULL REFERENCES users(id),
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE settlements ADD COLUMN reconciliation_note text;
CREATE TABLE commerce_invoice_requests (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),related_type text NOT NULL CHECK(related_type IN ('sales_order','purchase_order')),
 related_id uuid NOT NULL,party_org_id uuid NOT NULL REFERENCES organizations(id),invoice_title text NOT NULL,tax_identifier text,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','issued','rejected')),
 evidence_ref text,response_note text,created_by uuid NOT NULL REFERENCES users(id),revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE commerce_payout_accounts (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),supplier_org_id uuid NOT NULL REFERENCES organizations(id),holder_name text NOT NULL,bank_name text NOT NULL,
 account_last4 text NOT NULL,account_cipher text NOT NULL,account_fingerprint text NOT NULL,evidence_ref text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','rejected','superseded')),
 submitted_by uuid NOT NULL REFERENCES users(id),verified_by uuid REFERENCES users(id),verification_note text,revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX commerce_one_verified_payout ON commerce_payout_accounts(supplier_org_id) WHERE status='verified';
ALTER TABLE payments ADD COLUMN payout_account_id uuid REFERENCES commerce_payout_accounts(id);
CREATE TABLE commerce_party_views (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),recipient_user_id uuid NOT NULL REFERENCES users(id),recipient_org_id uuid REFERENCES organizations(id),
 display_title text NOT NULL,display_notes text NOT NULL DEFAULT '',omitted_item_ids text[] NOT NULL DEFAULT '{}',contact_user_ids uuid[] NOT NULL DEFAULT '{}',material_ids uuid[] NOT NULL DEFAULT '{}',
 revision integer NOT NULL DEFAULT 1,updated_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(project_id,recipient_user_id)
);
ALTER TABLE view_releases ADD COLUMN differences jsonb NOT NULL DEFAULT '{}';
ALTER TABLE release_acknowledgements ADD COLUMN revision integer NOT NULL DEFAULT 1;
ALTER TABLE collaboration_requests ADD COLUMN target_type text CHECK(target_type IN ('agenda','resource','task','file'));
ALTER TABLE collaboration_requests ADD COLUMN target_id text;
ALTER TABLE collaboration_requests ADD COLUMN task_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE collaboration_requests ADD COLUMN quote_revision_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE collaboration_requests ADD COLUMN change_request_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE collaboration_requests ADD COLUMN resolution_evidence text;
ALTER TABLE change_requests ADD COLUMN baseline_plan_revision_id uuid REFERENCES plan_revisions(id);
ALTER TABLE change_requests ADD COLUMN affected_purchase_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE change_requests ADD COLUMN affected_reservation_ids uuid[] NOT NULL DEFAULT '{}';
CREATE TABLE commerce_change_actions (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),change_request_id uuid NOT NULL REFERENCES change_requests(id),
 object_type text NOT NULL CHECK(object_type IN ('plan','quote','purchase','reservation')),source_id uuid,source_revision integer,
 target_id uuid,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done')),resolution text,revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tasks ADD COLUMN reviewer_id uuid REFERENCES users(id);
UPDATE tasks SET reviewer_id=created_by;
ALTER TABLE deliverables ADD COLUMN deliverable_type text NOT NULL DEFAULT 'document';
ALTER TABLE deliverables ADD COLUMN version_no integer NOT NULL DEFAULT 1;
ALTER TABLE deliverables ADD COLUMN reviewed_at timestamptz;
CREATE FUNCTION commerce_order_version_protect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Sales order versions are immutable'; END $$;
CREATE TRIGGER protect_sales_order_version BEFORE UPDATE OR DELETE ON sales_order_versions FOR EACH ROW EXECUTE FUNCTION commerce_order_version_protect();
