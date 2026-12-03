CREATE TABLE quotes (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 quote_type text NOT NULL CHECK (quote_type IN ('customer_sales','supplier_purchase','partner_agreement')),
 issuer_org_id uuid REFERENCES organizations(id), recipient_org_id uuid NOT NULL REFERENCES organizations(id), issuer_user_id uuid NOT NULL REFERENCES users(id),
 current_revision_id uuid, revision integer NOT NULL DEFAULT 1 CHECK (revision>0), created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE quote_revisions (
 id uuid PRIMARY KEY, quote_id uuid NOT NULL REFERENCES quotes(id), project_id uuid NOT NULL REFERENCES projects(id), version_no integer NOT NULL,
 plan_revision_id uuid NOT NULL REFERENCES plan_revisions(id), title text NOT NULL, status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','accepted','rejected','expired','superseded')),
 total_minor bigint NOT NULL CHECK(total_minor>=0), currency text NOT NULL DEFAULT 'CNY' CHECK(currency='CNY'), valid_until timestamptz NOT NULL,
 accepted_by uuid REFERENCES users(id), accepted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(quote_id,version_no)
);
ALTER TABLE quotes ADD CONSTRAINT quotes_current_revision_fk FOREIGN KEY(current_revision_id) REFERENCES quote_revisions(id);
CREATE TABLE quote_lines (
 id uuid PRIMARY KEY, quote_revision_id uuid NOT NULL REFERENCES quote_revisions(id), label text NOT NULL,
 quantity numeric(16,4) NOT NULL CHECK(quantity>0), unit text NOT NULL, unit_price_minor bigint NOT NULL CHECK(unit_price_minor>=0),
 total_minor bigint NOT NULL CHECK(total_minor>=0), included_items jsonb NOT NULL DEFAULT '[]', excluded_items jsonb NOT NULL DEFAULT '[]', position integer NOT NULL DEFAULT 0
);
CREATE TABLE internal_costs (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 label text NOT NULL, estimated_minor bigint NOT NULL CHECK(estimated_minor>=0), actual_minor bigint CHECK(actual_minor>=0), revision integer NOT NULL DEFAULT 1,
 updated_by uuid NOT NULL REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE contracts (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 title text NOT NULL, quote_revision_id uuid NOT NULL REFERENCES quote_revisions(id), plan_revision_id uuid NOT NULL REFERENCES plan_revisions(id),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','review','signing','effective','voided')),
 customer_evidence jsonb, provider_evidence jsonb, conditions_met boolean NOT NULL DEFAULT false, void_reason text,
 revision integer NOT NULL DEFAULT 1, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE sales_orders (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 contract_id uuid NOT NULL UNIQUE REFERENCES contracts(id), customer_org_id uuid NOT NULL REFERENCES organizations(id),
 status text NOT NULL DEFAULT 'confirmed' CHECK(status IN ('pending','confirmed','fulfilling','fulfilled','cancelled')),
 total_minor bigint NOT NULL CHECK(total_minor>=0), currency text NOT NULL DEFAULT 'CNY', revision integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE supplier_requests (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 supplier_org_id uuid NOT NULL REFERENCES organizations(id), title text NOT NULL, scope text NOT NULL,
 quantity numeric(16,4) NOT NULL CHECK(quantity>0), unit text NOT NULL, due_at timestamptz,
 status text NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','quoted','needs_info','unavailable','selected','cancelled')), response text,
 quoted_minor bigint CHECK(quoted_minor>=0), valid_until timestamptz, revision integer NOT NULL DEFAULT 1,
 created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE purchase_orders (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 supplier_org_id uuid NOT NULL REFERENCES organizations(id), request_id uuid NOT NULL REFERENCES supplier_requests(id), title text NOT NULL, scope text NOT NULL,
 quantity numeric(16,4) NOT NULL CHECK(quantity>0), unit text NOT NULL, total_minor bigint NOT NULL CHECK(total_minor>=0), currency text NOT NULL DEFAULT 'CNY',
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','sent','accepted','completed','cancelled')),
 acceptance_criteria text NOT NULL, evidence_ref text, cancellation_reason text, accepted_by uuid REFERENCES users(id), accepted_at timestamptz,
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE reservations (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id), supplier_org_id uuid NOT NULL REFERENCES organizations(id),
 sku_id uuid NOT NULL REFERENCES service_skus(id), inventory_pool_id uuid NOT NULL REFERENCES inventory_pools(id),
 start_at timestamptz NOT NULL, end_at timestamptz NOT NULL, quantity numeric(16,4) NOT NULL CHECK(quantity>0),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('requested','pending','confirmed','failed','cancelled')),
 confirmation_ref text, confirmation_mode text CHECK(confirmation_mode IN ('trusted','manual')), confirmed_by uuid REFERENCES users(id), confirmed_at timestamptz,
 expires_at timestamptz, reason text, revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(end_at>start_at), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE INDEX reservation_occupancy ON reservations(inventory_pool_id,start_at,end_at) WHERE status='confirmed';
CREATE TABLE payments (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 direction text NOT NULL CHECK(direction IN ('receivable','payable')), purpose text NOT NULL CHECK(purpose IN ('sales_order','purchase_order','report_purchase')),
 related_id uuid NOT NULL, payer_org_id uuid REFERENCES organizations(id), payee_org_id uuid REFERENCES organizations(id),
 amount_minor bigint NOT NULL CHECK(amount_minor>0), currency text NOT NULL DEFAULT 'CNY',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','succeeded','failed')), provider text NOT NULL DEFAULT 'manual', provider_ref text NOT NULL,
 evidence_ref text NOT NULL, entered_by uuid NOT NULL REFERENCES users(id), verified_by uuid REFERENCES users(id), verification_note text, verified_at timestamptz,
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(provider,provider_ref), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE refunds (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 payment_id uuid NOT NULL REFERENCES payments(id), amount_minor bigint NOT NULL CHECK(amount_minor>0), currency text NOT NULL,
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','review','approved','processing','succeeded','rejected','failed')),
 reason text NOT NULL, evidence_ref text, created_by uuid NOT NULL REFERENCES users(id), approved_by uuid REFERENCES users(id),
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE settlements (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 supplier_org_id uuid NOT NULL REFERENCES organizations(id), purchase_order_id uuid NOT NULL UNIQUE REFERENCES purchase_orders(id),
 total_minor bigint NOT NULL CHECK(total_minor>=0), paid_minor bigint NOT NULL DEFAULT 0 CHECK(paid_minor>=0),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','reconciliation_required','approved','payment_pending','paid')),
 evidence_ref text, approved_by uuid REFERENCES users(id), revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE view_releases (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 plan_revision_id uuid NOT NULL REFERENCES plan_revisions(id), quote_revision_id uuid REFERENCES quote_revisions(id), recipient_org_id uuid REFERENCES organizations(id), recipient_user_id uuid REFERENCES users(id),
 title text NOT NULL, message text NOT NULL, status text NOT NULL DEFAULT 'released' CHECK(status IN ('released','superseded','revoked')),
 required_ack boolean NOT NULL DEFAULT true, snapshot jsonb NOT NULL, revision integer NOT NULL DEFAULT 1,
 released_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(recipient_org_id IS NOT NULL OR recipient_user_id IS NOT NULL), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE release_acknowledgements (
 release_id uuid PRIMARY KEY REFERENCES view_releases(id), actor_id uuid NOT NULL REFERENCES users(id), received boolean NOT NULL DEFAULT false,
 decision text CHECK(decision IN ('agree','request_changes','reject')), note text NOT NULL DEFAULT '', received_at timestamptz, decision_at timestamptz,
 CHECK(decision IS NULL OR received=true)
);
CREATE TABLE change_requests (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 title text NOT NULL, reason text NOT NULL, impact_budget_minor bigint NOT NULL DEFAULT 0, impact_schedule text NOT NULL DEFAULT '',
 proposed_plan_revision_id uuid REFERENCES plan_revisions(id), quote_revision_id uuid REFERENCES quote_revisions(id), required_release_ids uuid[] NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','evaluating','approved','rejected','applied','withdrawn')),
 author_id uuid NOT NULL REFERENCES users(id), author_org_id uuid REFERENCES organizations(id), decided_by uuid REFERENCES users(id), decision_note text,
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE collaboration_requests (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 author_org_id uuid REFERENCES organizations(id), author_id uuid NOT NULL REFERENCES users(id), title text NOT NULL, body text NOT NULL,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','needs_info','accepted','rejected','done','cancelled')),
 owner_id uuid REFERENCES users(id), due_at timestamptz, visibility text NOT NULL DEFAULT 'party' CHECK(visibility IN ('party','project')),
 change_request_id uuid REFERENCES change_requests(id), resolution text, revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE tasks (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111', project_id uuid NOT NULL,
 title text NOT NULL, description text NOT NULL DEFAULT '', assigned_org_id uuid REFERENCES organizations(id), assignee_id uuid REFERENCES users(id), due_at timestamptz,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','delivered','accepted','cancelled')),
 acceptance_criteria text NOT NULL, created_by uuid NOT NULL REFERENCES users(id), revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id)
);
CREATE TABLE deliverables (
 id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), task_id uuid NOT NULL REFERENCES tasks(id), title text NOT NULL, evidence_ref text NOT NULL,
 status text NOT NULL DEFAULT 'delivered' CHECK(status IN ('delivered','accepted','rejected')), uploaded_by uuid NOT NULL REFERENCES users(id), review_note text,
 reviewed_by uuid REFERENCES users(id), revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION commerce_snapshot_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='quote_revisions' THEN
 IF OLD.status='accepted' AND (
  NEW.title IS DISTINCT FROM OLD.title OR NEW.total_minor IS DISTINCT FROM OLD.total_minor OR NEW.currency IS DISTINCT FROM OLD.currency
  OR NEW.plan_revision_id IS DISTINCT FROM OLD.plan_revision_id OR NEW.valid_until IS DISTINCT FROM OLD.valid_until OR NEW.status IS DISTINCT FROM OLD.status
 ) THEN RAISE EXCEPTION 'Accepted quote is immutable'; END IF;
 ELSIF TG_TABLE_NAME='view_releases' THEN
 IF (
  NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.plan_revision_id IS DISTINCT FROM OLD.plan_revision_id OR NEW.quote_revision_id IS DISTINCT FROM OLD.quote_revision_id
  OR NEW.recipient_org_id IS DISTINCT FROM OLD.recipient_org_id OR NEW.recipient_user_id IS DISTINCT FROM OLD.recipient_user_id
 ) THEN RAISE EXCEPTION 'Released snapshot is immutable'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_quote_revision BEFORE UPDATE ON quote_revisions FOR EACH ROW EXECUTE FUNCTION commerce_snapshot_protect();
CREATE TRIGGER protect_view_release BEFORE UPDATE ON view_releases FOR EACH ROW EXECUTE FUNCTION commerce_snapshot_protect();
CREATE FUNCTION commerce_quote_line_protect() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE locked_status text;
BEGIN
 SELECT status INTO locked_status FROM quote_revisions WHERE id=OLD.quote_revision_id;
 IF locked_status='accepted' THEN RAISE EXCEPTION 'Accepted quote lines are immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER protect_quote_line BEFORE UPDATE OR DELETE ON quote_lines FOR EACH ROW EXECUTE FUNCTION commerce_quote_line_protect();
