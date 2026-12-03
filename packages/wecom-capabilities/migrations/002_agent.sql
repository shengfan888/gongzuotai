CREATE TABLE cc_agent_jobs (
 message_id uuid PRIMARY KEY REFERENCES cc_messages(id), status text NOT NULL CHECK(status IN ('running','retry','completed','failed')),
 lease_id uuid, lease_until timestamptz, attempts int NOT NULL DEFAULT 1, retry_at timestamptz NOT NULL DEFAULT now(),
 error_code text, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE cc_agent_replies (
 id uuid PRIMARY KEY, message_id uuid NOT NULL UNIQUE REFERENCES cc_messages(id), actor_id text NOT NULL,
 binding_revision text NOT NULL, payload_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE cc_outbox ALTER COLUMN intent_id DROP NOT NULL;
ALTER TABLE cc_outbox ADD COLUMN agent_reply_id uuid REFERENCES cc_agent_replies(id);
ALTER TABLE cc_outbox ADD CONSTRAINT cc_outbox_owner CHECK(num_nonnulls(intent_id,agent_reply_id)=1);
CREATE UNIQUE INDEX cc_outbox_agent_reply ON cc_outbox(agent_reply_id) WHERE agent_reply_id IS NOT NULL;
CREATE TABLE cc_agent_health (
 connection_id text NOT NULL, peer_id text NOT NULL, mode text NOT NULL, status text NOT NULL,
 last_seen_at timestamptz NOT NULL DEFAULT now(), error_code text,
 PRIMARY KEY(connection_id,peer_id)
);
CREATE FUNCTION cc_delivery_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.intent_id IS NOT NULL THEN
   UPDATE cc_intents SET revision=revision+1 WHERE id=NEW.intent_id;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER cc_outbox_insert AFTER INSERT ON cc_outbox FOR EACH ROW EXECUTE FUNCTION cc_delivery_changed();
CREATE TRIGGER cc_outbox_state AFTER UPDATE OF state,error_code ON cc_outbox FOR EACH ROW
 WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.error_code IS DISTINCT FROM NEW.error_code) EXECUTE FUNCTION cc_delivery_changed();
