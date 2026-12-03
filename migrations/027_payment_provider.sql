ALTER TABLE payment_gateway_intents ADD COLUMN provider_order_id text;
ALTER TABLE payment_gateway_intents ADD COLUMN checkout_url text;
ALTER TABLE payment_gateway_intents ADD COLUMN external_state text NOT NULL DEFAULT 'not_submitted';
ALTER TABLE payment_gateway_intents ADD COLUMN provider_checked_at timestamptz;
ALTER TABLE payment_gateway_events ADD COLUMN payload_sha256 text;
ALTER TABLE payment_gateway_events ADD COLUMN refund_id uuid REFERENCES refunds(id);
ALTER TABLE payment_gateway_events ADD COLUMN provider_refund_id text;
ALTER TABLE payment_gateway_events DROP CONSTRAINT payment_gateway_events_status_check;
ALTER TABLE payment_gateway_events ADD CONSTRAINT payment_gateway_events_status_check CHECK(status IN ('received','applied','failed','exception','duplicate'));
CREATE UNIQUE INDEX payment_gateway_refund_transaction ON payment_gateway_events(provider,merchant_id,provider_refund_id) WHERE event_type='refund.succeeded' AND status='applied';
ALTER TABLE refunds ADD COLUMN provider_refund_id text;
ALTER TABLE refunds ADD COLUMN gateway_event_id uuid REFERENCES payment_gateway_events(id);
CREATE TABLE payment_provider_operations (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),intent_id uuid NOT NULL REFERENCES payment_gateway_intents(id),refund_id uuid REFERENCES refunds(id),
 provider text NOT NULL,merchant_id text NOT NULL,kind text NOT NULL CHECK(kind IN ('order','refund')),idempotency_key text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','pending','succeeded','failed','blocked')),
 request_snapshot jsonb NOT NULL,created_by uuid NOT NULL REFERENCES users(id),created_context jsonb NOT NULL,
 submission_authorized boolean NOT NULL DEFAULT false,authorized_by uuid REFERENCES users(id),authorized_context jsonb,
 attempt_count int NOT NULL DEFAULT 0,query_before_send boolean NOT NULL DEFAULT false,last_verified_state text,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),lease_until timestamptz,lease_token uuid,last_error text,
 response_summary jsonb,revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((kind='order')=(refund_id IS NULL))
);
CREATE UNIQUE INDEX payment_provider_one_order ON payment_provider_operations(intent_id) WHERE kind='order';
CREATE UNIQUE INDEX payment_provider_one_refund ON payment_provider_operations(refund_id) WHERE kind='refund';
CREATE TABLE payment_provider_attempts (
 id uuid PRIMARY KEY,operation_id uuid NOT NULL REFERENCES payment_provider_operations(id),attempt_no int NOT NULL,
 operation text NOT NULL CHECK(operation IN ('order.create','order.query','refund.create','refund.query')),
 request_sha256 text NOT NULL,idempotency_key text NOT NULL,status text NOT NULL DEFAULT 'sending',
 response_sha256 text,note text,started_at timestamptz NOT NULL DEFAULT now(),completed_at timestamptz,
 UNIQUE(operation_id,attempt_no)
);
CREATE INDEX payment_provider_pending ON payment_provider_operations(next_attempt_at) WHERE status IN ('queued','pending','running');
CREATE FUNCTION protect_payment_provider_target() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF ROW(NEW.project_id,NEW.intent_id,NEW.refund_id,NEW.provider,NEW.merchant_id,NEW.kind,NEW.idempotency_key,NEW.request_snapshot,NEW.created_by,NEW.created_context)
 IS DISTINCT FROM ROW(OLD.project_id,OLD.intent_id,OLD.refund_id,OLD.provider,OLD.merchant_id,OLD.kind,OLD.idempotency_key,OLD.request_snapshot,OLD.created_by,OLD.created_context)
 THEN RAISE EXCEPTION 'IMMUTABLE_PAYMENT_PROVIDER_TARGET'; END IF;RETURN NEW;END $$;
CREATE TRIGGER payment_provider_target_guard BEFORE UPDATE ON payment_provider_operations FOR EACH ROW EXECUTE FUNCTION protect_payment_provider_target();
