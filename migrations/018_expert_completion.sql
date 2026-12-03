ALTER TABLE expert_orders ADD CONSTRAINT expert_order_project_unique UNIQUE(id,project_id);
ALTER TABLE expert_orders ADD COLUMN active_scope_id uuid;
ALTER TABLE expert_orders ADD COLUMN pending_scope_id uuid;
ALTER TABLE expert_orders ADD COLUMN latest_delivery_id uuid;
ALTER TABLE expert_orders ADD COLUMN expert_accepted_scope_id uuid;
ALTER TABLE expert_orders ADD COLUMN expert_accepted_at timestamptz;
ALTER TABLE expert_orders ADD COLUMN started_scope_id uuid;
ALTER TABLE expert_orders ADD COLUMN customer_user_id uuid REFERENCES users(id);
UPDATE expert_orders o SET customer_user_id=CASE WHEN u.role='client' THEN o.created_by ELSE p.created_by END FROM users u,projects p WHERE u.id=o.created_by AND p.id=o.project_id;
ALTER TABLE expert_orders ALTER COLUMN customer_user_id SET NOT NULL;

CREATE TABLE expert_scope_versions (
 id uuid PRIMARY KEY,order_id uuid NOT NULL,project_id uuid NOT NULL,version_no int NOT NULL,
 kind text NOT NULL CHECK(kind IN ('initial','addon')),base_scope_id uuid,
 expert_id uuid NOT NULL REFERENCES users(id),deliverables text NOT NULL,formats text[] NOT NULL,
 due_at timestamptz NOT NULL,revision_allowance int NOT NULL CHECK(revision_allowance BETWEEN 0 AND 20),
 revision_limit int NOT NULL CHECK(revision_limit BETWEEN 0 AND 100),quoted_minor bigint NOT NULL CHECK(quoted_minor>=0),
 total_minor bigint NOT NULL CHECK(total_minor>=0),acceptance_criteria text NOT NULL,
 confidentiality_scope text NOT NULL,extra_scope_rules text NOT NULL,
 payment_policy text NOT NULL CHECK(payment_policy IN ('prepaid','credit','free')),payment_terms text NOT NULL,
 authorized_asset_ids uuid[] NOT NULL DEFAULT '{}',status text NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','accepted','rejected','superseded')),
 created_by uuid NOT NULL REFERENCES users(id),accepted_by uuid REFERENCES users(id),accepted_at timestamptz,
 response_note text,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(order_id,version_no),UNIQUE(id,order_id),FOREIGN KEY(order_id,project_id) REFERENCES expert_orders(id,project_id),
 FOREIGN KEY(base_scope_id,order_id) REFERENCES expert_scope_versions(id,order_id),
 CHECK(cardinality(formats)>0),CHECK((payment_policy='free')=(total_minor=0))
);
CREATE TABLE expert_delivery_versions (
 id uuid PRIMARY KEY,order_id uuid NOT NULL,project_id uuid NOT NULL,scope_version_id uuid NOT NULL,version_no int NOT NULL,
 asset_id uuid NOT NULL REFERENCES media_assets(id),format text NOT NULL,notes text NOT NULL,
 submitted_by uuid NOT NULL REFERENCES users(id),status text NOT NULL DEFAULT 'delivered' CHECK(status IN ('delivered','accepted','changes_requested')),
 review_note text,omissions text,responsible_party text,reviewed_by uuid REFERENCES users(id),reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(order_id,version_no),UNIQUE(id,order_id),
 FOREIGN KEY(order_id,project_id) REFERENCES expert_orders(id,project_id),FOREIGN KEY(scope_version_id,order_id) REFERENCES expert_scope_versions(id,order_id)
);
CREATE TABLE expert_scope_assignments (
 scope_version_id uuid PRIMARY KEY REFERENCES expert_scope_versions(id),expert_id uuid NOT NULL REFERENCES users(id),note text NOT NULL,accepted_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE expert_orders ADD FOREIGN KEY(active_scope_id,id) REFERENCES expert_scope_versions(id,order_id);
ALTER TABLE expert_orders ADD FOREIGN KEY(pending_scope_id,id) REFERENCES expert_scope_versions(id,order_id);
ALTER TABLE expert_orders ADD FOREIGN KEY(expert_accepted_scope_id,id) REFERENCES expert_scope_versions(id,order_id);
ALTER TABLE expert_orders ADD FOREIGN KEY(started_scope_id,id) REFERENCES expert_scope_versions(id,order_id);
ALTER TABLE expert_orders ADD FOREIGN KEY(latest_delivery_id,id) REFERENCES expert_delivery_versions(id,order_id);
CREATE TABLE expert_delivery_files (
 delivery_version_id uuid NOT NULL REFERENCES expert_delivery_versions(id),asset_id uuid NOT NULL REFERENCES media_assets(id),format text NOT NULL,
 PRIMARY KEY(delivery_version_id,asset_id)
);
CREATE TABLE expert_payment_reviews (
 id uuid PRIMARY KEY,order_id uuid NOT NULL,project_id uuid NOT NULL,scope_version_id uuid NOT NULL,
 evidence_ref uuid NOT NULL REFERENCES media_assets(id),note text NOT NULL,reviewed_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(scope_version_id),FOREIGN KEY(order_id,project_id) REFERENCES expert_orders(id,project_id),FOREIGN KEY(scope_version_id,order_id) REFERENCES expert_scope_versions(id,order_id)
);
CREATE TABLE expert_material_requests (
 id uuid PRIMARY KEY,order_id uuid NOT NULL,project_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('missing_material','client_confirmation','fact_change')),title text NOT NULL,body text NOT NULL,
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','responded','confirmed')),
 requested_by uuid NOT NULL REFERENCES users(id),response_text text,asset_id uuid REFERENCES media_assets(id),
 related_change_request_id uuid REFERENCES change_requests(id),responded_by uuid REFERENCES users(id),responded_at timestamptz,
 confirmed_by uuid REFERENCES users(id),confirmed_at timestamptz,revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(order_id,project_id) REFERENCES expert_orders(id,project_id)
);
ALTER TABLE payments DROP CONSTRAINT payments_purpose_check;
ALTER TABLE payments ADD CONSTRAINT payments_purpose_check CHECK(purpose IN ('sales_order','purchase_order','report_purchase','expert_order'));

CREATE FUNCTION protect_expert_scope() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_SCOPE'; END IF;
 IF ROW(NEW.order_id,NEW.project_id,NEW.version_no,NEW.kind,NEW.base_scope_id,NEW.expert_id,NEW.deliverables,NEW.formats,NEW.due_at,NEW.revision_allowance,NEW.revision_limit,NEW.quoted_minor,NEW.total_minor,NEW.acceptance_criteria,NEW.confidentiality_scope,NEW.extra_scope_rules,NEW.payment_policy,NEW.payment_terms,NEW.authorized_asset_ids,NEW.created_by,NEW.created_at)
 IS DISTINCT FROM ROW(OLD.order_id,OLD.project_id,OLD.version_no,OLD.kind,OLD.base_scope_id,OLD.expert_id,OLD.deliverables,OLD.formats,OLD.due_at,OLD.revision_allowance,OLD.revision_limit,OLD.quoted_minor,OLD.total_minor,OLD.acceptance_criteria,OLD.confidentiality_scope,OLD.extra_scope_rules,OLD.payment_policy,OLD.payment_terms,OLD.authorized_asset_ids,OLD.created_by,OLD.created_at)
 OR OLD.status<>'proposed' THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_SCOPE'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER expert_scope_guard BEFORE UPDATE OR DELETE ON expert_scope_versions FOR EACH ROW EXECUTE FUNCTION protect_expert_scope();
CREATE FUNCTION protect_expert_delivery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_DELIVERY'; END IF;
 IF ROW(NEW.order_id,NEW.project_id,NEW.scope_version_id,NEW.version_no,NEW.asset_id,NEW.format,NEW.notes,NEW.submitted_by,NEW.created_at)
 IS DISTINCT FROM ROW(OLD.order_id,OLD.project_id,OLD.scope_version_id,OLD.version_no,OLD.asset_id,OLD.format,OLD.notes,OLD.submitted_by,OLD.created_at)
 OR OLD.status<>'delivered' THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_DELIVERY'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER expert_delivery_guard BEFORE UPDATE OR DELETE ON expert_delivery_versions FOR EACH ROW EXECUTE FUNCTION protect_expert_delivery();
CREATE FUNCTION protect_expert_delivery_file() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_DELIVERY_FILE'; END IF;
 IF NOT EXISTS(SELECT 1 FROM expert_delivery_versions WHERE id=NEW.delivery_version_id AND status='delivered') THEN RAISE EXCEPTION 'IMMUTABLE_EXPERT_DELIVERY_FILE'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER expert_delivery_file_guard BEFORE INSERT OR UPDATE OR DELETE ON expert_delivery_files FOR EACH ROW EXECUTE FUNCTION protect_expert_delivery_file();
