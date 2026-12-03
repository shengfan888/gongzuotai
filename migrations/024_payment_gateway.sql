CREATE TABLE payment_gateway_intents (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),purpose text NOT NULL CHECK(purpose IN ('sales_order','report_purchase','expert_order')),
 related_id uuid NOT NULL,provider text NOT NULL,merchant_id text NOT NULL,merchant_reference text NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL DEFAULT 'CNY',customer_org_id uuid REFERENCES organizations(id),payee_org_id uuid REFERENCES organizations(id),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','succeeded','failed','cancelled')),
 expires_at timestamptz NOT NULL,created_by uuid NOT NULL REFERENCES users(id),payment_id uuid REFERENCES payments(id),
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(provider,merchant_id,merchant_reference),UNIQUE(id,project_id)
);
CREATE INDEX payment_gateway_intents_reserved ON payment_gateway_intents(related_id,expires_at) WHERE status='pending';
CREATE TABLE payment_gateway_events (
 id uuid PRIMARY KEY,provider text NOT NULL,merchant_id text NOT NULL,event_id text NOT NULL,body_sha256 text NOT NULL,
 project_id uuid REFERENCES projects(id),intent_id uuid REFERENCES payment_gateway_intents(id),event_type text,
 transaction_id text,amount_minor bigint,currency text,occurred_at timestamptz,
 status text NOT NULL DEFAULT 'received' CHECK(status IN ('received','applied','failed','exception')),
 payment_id uuid REFERENCES payments(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(provider,merchant_id,event_id)
);
CREATE TABLE payment_gateway_exceptions (
 id uuid PRIMARY KEY,event_row_id uuid NOT NULL REFERENCES payment_gateway_events(id),project_id uuid REFERENCES projects(id),
 code text NOT NULL,detail text NOT NULL,dedupe_key text NOT NULL UNIQUE,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
 resolution_note text,evidence_ref uuid REFERENCES media_assets(id),resolved_by uuid REFERENCES users(id),resolved_at timestamptz,
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payment_gateway_one_transaction ON payment_gateway_events(provider,merchant_id,transaction_id) WHERE status='applied';
