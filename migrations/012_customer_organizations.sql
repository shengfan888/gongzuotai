ALTER TABLE org_memberships ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE org_memberships ADD COLUMN expires_at timestamptz;
ALTER TABLE org_memberships ADD COLUMN joined_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX org_membership_current ON org_memberships(user_id,status,expires_at);

-- Preserve pre-existing customer ownership once during migration, never infer it at request time.
UPDATE org_memberships m SET role='owner'
FROM organizations o WHERE o.id=m.org_id AND o.kind='customer' AND m.role='client';

ALTER TABLE organizations ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE organizations ADD COLUMN brand_asset_id uuid REFERENCES media_assets(id);

CREATE TABLE customer_org_invitations (
 id uuid PRIMARY KEY,
 org_id uuid NOT NULL REFERENCES organizations(id),
 target_user_id uuid NOT NULL REFERENCES users(id),
 role text NOT NULL CHECK(role IN ('owner','manager','member')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','revoked','expired')),
 expires_at timestamptz NOT NULL,
 member_expires_at timestamptz,
 created_by uuid NOT NULL REFERENCES users(id),
 decided_at timestamptz,
 decision_reason text,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(role<>'owner' OR member_expires_at IS NULL)
);
CREATE UNIQUE INDEX customer_org_invitation_pending ON customer_org_invitations(org_id,target_user_id) WHERE status='pending';
CREATE INDEX customer_org_invitations_received ON customer_org_invitations(target_user_id,status,expires_at);
