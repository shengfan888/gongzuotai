CREATE TABLE activity_deliveries (
 id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), kind text NOT NULL CHECK(kind IN ('notice','material')),
 title text NOT NULL, body text NOT NULL DEFAULT '', asset_id uuid REFERENCES media_assets(id),
 audience text NOT NULL CHECK(audience IN ('confirmed','selected')), status text NOT NULL DEFAULT 'published' CHECK(status IN ('published','revoked')),
 expires_at timestamptz, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 revoked_by uuid REFERENCES users(id), revoked_at timestamptz, revoke_reason text, revision integer NOT NULL DEFAULT 1,
 CHECK((kind='notice' AND asset_id IS NULL) OR (kind='material' AND asset_id IS NOT NULL))
);
CREATE TABLE activity_delivery_recipients (
 delivery_id uuid NOT NULL REFERENCES activity_deliveries(id), participation_id uuid NOT NULL REFERENCES participations(id),
 notification_state text NOT NULL DEFAULT 'not_requested' CHECK(notification_state IN ('not_requested','manual_pending','manual_reported_delivered','manual_failed')),
 notification_note text, notification_updated_by uuid REFERENCES users(id), notification_updated_at timestamptz,
 received_at timestamptz, received_by uuid REFERENCES users(id), revision integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(delivery_id,participation_id)
);
CREATE INDEX activity_delivery_project ON activity_deliveries(project_id,created_at);
CREATE INDEX activity_delivery_participant ON activity_delivery_recipients(participation_id,delivery_id);
