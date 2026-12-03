CREATE TABLE finance_accounts (
 id uuid PRIMARY KEY,org_id uuid NOT NULL REFERENCES organizations(id),name text NOT NULL,currency text NOT NULL DEFAULT 'CNY',
 account_last4 text,status text NOT NULL DEFAULT 'active',created_by uuid NOT NULL REFERENCES users(id),revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE finance_flows (
 id uuid PRIMARY KEY,own_org_id uuid REFERENCES organizations(id),account_id uuid REFERENCES finance_accounts(id),
 direction text NOT NULL CHECK(direction IN ('receivable','payable')),amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,
 external_ref text,counterparty_name text,occurred_at timestamptz,booked_at timestamptz,evidence_ref text NOT NULL,note text NOT NULL DEFAULT '',
 source text NOT NULL CHECK(source IN ('ledger','legacy_payment','order_payment')),source_provider text,legacy_payment_id uuid UNIQUE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','rejected')),entered_by uuid NOT NULL REFERENCES users(id),verified_by uuid REFERENCES users(id),verified_at timestamptz,
 verification_note text,revision int NOT NULL DEFAULT 1,is_demo boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX finance_flow_account_reference ON finance_flows(account_id,external_ref) WHERE account_id IS NOT NULL AND external_ref IS NOT NULL;
CREATE INDEX finance_flow_queue ON finance_flows(own_org_id,status,created_at);
CREATE TABLE finance_allocations (
 id uuid PRIMARY KEY,flow_id uuid NOT NULL REFERENCES finance_flows(id),project_id uuid NOT NULL REFERENCES projects(id),
 purpose text NOT NULL CHECK(purpose IN ('sales_order','purchase_order','report_purchase','expert_order')),related_id uuid NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,relationship text NOT NULL DEFAULT 'unknown' CHECK(relationship IN ('contract_party','third_party','unknown')),
 note text NOT NULL DEFAULT '',status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','reversed','rejected')),
 payment_id uuid UNIQUE REFERENCES payments(id) DEFERRABLE INITIALLY DEFERRED,payout_account_id uuid REFERENCES commerce_payout_accounts(id),created_by uuid NOT NULL REFERENCES users(id),approved_by uuid REFERENCES users(id),
 reversal_reason text,reversed_by uuid REFERENCES users(id),revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX finance_allocations_project ON finance_allocations(project_id,related_id,status);
ALTER TABLE payments ADD COLUMN ledger_flow_id uuid REFERENCES finance_flows(id);
ALTER TABLE payments ADD COLUMN ledger_allocation_id uuid UNIQUE REFERENCES finance_allocations(id);
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check CHECK(status IN ('pending','processing','succeeded','failed','reversed'));

INSERT INTO finance_flows(id,own_org_id,direction,amount_minor,currency,external_ref,evidence_ref,source,source_provider,legacy_payment_id,status,entered_by,verified_by,verified_at,is_demo,created_at)
 SELECT p.id,CASE WHEN p.direction='receivable' THEN p.payee_org_id ELSE p.payer_org_id END,p.direction,p.amount_minor,p.currency,p.provider_ref,p.evidence_ref,'legacy_payment',p.provider,p.id,CASE WHEN p.status='succeeded' THEN 'verified' WHEN p.status='failed' THEN 'rejected' ELSE 'pending' END,p.entered_by,p.verified_by,p.verified_at,pr.is_demo,p.created_at FROM payments p JOIN projects pr ON pr.id=p.project_id;
INSERT INTO finance_allocations(id,flow_id,project_id,purpose,related_id,amount_minor,currency,note,status,payment_id,created_by,approved_by,created_at)
 SELECT p.id,p.id,p.project_id,p.purpose,p.related_id,p.amount_minor,p.currency,'历史订单付款映射；实际付款人和发生日期待凭据核对',CASE WHEN p.status='succeeded' THEN 'active' WHEN p.status='failed' THEN 'rejected' ELSE 'draft' END,p.id,p.entered_by,p.verified_by,p.created_at FROM payments p;
UPDATE payments SET ledger_flow_id=id,ledger_allocation_id=id;
UPDATE finance_allocations a SET payout_account_id=p.payout_account_id FROM payments p WHERE p.id=a.payment_id;
-- A verified gateway event is the only migrated source of an actual occurrence date.
UPDATE finance_flows f SET occurred_at=e.occurred_at FROM payment_gateway_events e WHERE e.payment_id=f.legacy_payment_id AND e.status='applied' AND e.event_type='payment.succeeded';

CREATE FUNCTION finance_link_order_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE flow_id uuid; allocation_id uuid;
BEGIN
 IF NEW.ledger_flow_id IS NULL THEN
  flow_id:=gen_random_uuid();allocation_id:=gen_random_uuid();
  INSERT INTO finance_flows(id,own_org_id,direction,amount_minor,currency,external_ref,evidence_ref,source,source_provider,legacy_payment_id,status,entered_by,verified_by,verified_at,is_demo,created_at)
  SELECT flow_id,CASE WHEN NEW.direction='receivable' THEN NEW.payee_org_id ELSE NEW.payer_org_id END,NEW.direction,NEW.amount_minor,NEW.currency,NEW.provider_ref,NEW.evidence_ref,'order_payment',NEW.provider,NEW.id,CASE WHEN NEW.status='succeeded' THEN 'verified' WHEN NEW.status='failed' THEN 'rejected' ELSE 'pending' END,NEW.entered_by,NEW.verified_by,NEW.verified_at,p.is_demo,NEW.created_at FROM projects p WHERE p.id=NEW.project_id;
  INSERT INTO finance_allocations(id,flow_id,project_id,purpose,related_id,amount_minor,currency,note,status,payment_id,created_by,approved_by)
  VALUES(allocation_id,flow_id,NEW.project_id,NEW.purpose,NEW.related_id,NEW.amount_minor,NEW.currency,'订单付款来源映射',CASE WHEN NEW.status='succeeded' THEN 'active' WHEN NEW.status='failed' THEN 'rejected' ELSE 'draft' END,NEW.id,NEW.entered_by,NEW.verified_by);
  UPDATE finance_allocations SET payout_account_id=NEW.payout_account_id WHERE id=allocation_id;
  NEW.ledger_flow_id:=flow_id;NEW.ledger_allocation_id:=allocation_id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER finance_order_payment_link BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION finance_link_order_payment();
CREATE FUNCTION finance_sync_order_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status IS DISTINCT FROM NEW.status THEN
  UPDATE finance_allocations SET status=CASE WHEN NEW.status='succeeded' THEN 'active' WHEN NEW.status='reversed' THEN 'reversed' WHEN NEW.status='failed' THEN 'rejected' ELSE 'draft' END,approved_by=COALESCE(NEW.verified_by,approved_by),revision=revision+1
   WHERE id=NEW.ledger_allocation_id AND status<>CASE WHEN NEW.status='succeeded' THEN 'active' WHEN NEW.status='reversed' THEN 'reversed' WHEN NEW.status='failed' THEN 'rejected' ELSE 'draft' END;
  IF NEW.status<>'reversed' THEN
   UPDATE finance_flows SET status=CASE WHEN NEW.status='succeeded' THEN 'verified' WHEN NEW.status='failed' THEN 'rejected' ELSE 'pending' END,verified_by=NEW.verified_by,verified_at=NEW.verified_at,revision=revision+1
    WHERE id=NEW.ledger_flow_id AND source IN ('legacy_payment','order_payment');
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER finance_order_payment_sync AFTER UPDATE OF status ON payments FOR EACH ROW EXECUTE FUNCTION finance_sync_order_payment();

CREATE TABLE finance_flow_refunds (
 id uuid PRIMARY KEY,flow_id uuid NOT NULL REFERENCES finance_flows(id),amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','approved','succeeded','rejected')),reason text NOT NULL,evidence_ref text,
 created_by uuid NOT NULL REFERENCES users(id),approved_by uuid REFERENCES users(id),completed_by uuid REFERENCES users(id),completed_at timestamptz,
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE VIEW finance_flow_balances AS
 SELECT f.*,COALESCE(a.allocated_minor,0)::bigint AS allocated_minor,COALESCE(a.draft_minor,0)::bigint AS draft_minor,
 (COALESCE(r.refunded_minor,0)+COALESCE(fr.refunded_minor,0))::bigint AS refunded_minor,COALESCE(fr.reserved_minor,0)::bigint AS refund_reserved_minor,
 (f.amount_minor-COALESCE(r.refunded_minor,0)-COALESCE(fr.refunded_minor,0)-COALESCE(a.allocated_minor,0)-COALESCE(a.draft_minor,0)-COALESCE(fr.reserved_minor,0))::bigint AS available_minor
 FROM finance_flows f
 LEFT JOIN LATERAL(SELECT SUM(x.amount_minor-COALESCE((SELECT SUM(rf.amount_minor) FROM refunds rf WHERE rf.payment_id=x.payment_id AND rf.status='succeeded'),0)) FILTER(WHERE x.status='active') AS allocated_minor,SUM(x.amount_minor) FILTER(WHERE x.status='draft') AS draft_minor FROM finance_allocations x WHERE x.flow_id=f.id) a ON true
 LEFT JOIN LATERAL(SELECT SUM(rf.amount_minor) AS refunded_minor FROM refunds rf JOIN payments p ON p.id=rf.payment_id WHERE p.ledger_flow_id=f.id AND rf.status='succeeded') r ON true
 LEFT JOIN LATERAL(SELECT SUM(x.amount_minor) FILTER(WHERE x.status='succeeded') AS refunded_minor,SUM(x.amount_minor) FILTER(WHERE x.status IN ('requested','approved')) AS reserved_minor FROM finance_flow_refunds x WHERE x.flow_id=f.id) fr ON true;

CREATE TABLE finance_schedule_sets (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),purpose text NOT NULL,related_id uuid NOT NULL,revision int NOT NULL DEFAULT 1,updated_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(purpose,related_id)
);
CREATE TABLE finance_schedules (
 id uuid PRIMARY KEY,set_id uuid NOT NULL REFERENCES finance_schedule_sets(id),project_id uuid NOT NULL REFERENCES projects(id),purpose text NOT NULL,related_id uuid NOT NULL,
 label text NOT NULL,amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,due_at date,position int NOT NULL,status text NOT NULL DEFAULT 'active',set_revision int NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE finance_import_mappings (
 id uuid PRIMARY KEY,org_id uuid NOT NULL REFERENCES organizations(id),name text NOT NULL,delimiter text NOT NULL,mapping jsonb NOT NULL,amount_unit text NOT NULL,created_by uuid NOT NULL REFERENCES users(id),revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(org_id,name)
);
CREATE TABLE finance_imports (
 id uuid PRIMARY KEY,org_id uuid NOT NULL REFERENCES organizations(id),account_id uuid NOT NULL REFERENCES finance_accounts(id),created_by uuid NOT NULL REFERENCES users(id),source_hash text NOT NULL,
 rows jsonb NOT NULL,evidence_ref text NOT NULL,status text NOT NULL DEFAULT 'preview',results jsonb NOT NULL DEFAULT '[]',revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
