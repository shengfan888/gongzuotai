CREATE TABLE org_memberships (
 org_id uuid NOT NULL REFERENCES organizations(id),user_id uuid NOT NULL REFERENCES users(id),role text NOT NULL,
 status text NOT NULL DEFAULT 'active',PRIMARY KEY(org_id,user_id)
);
INSERT INTO org_memberships(org_id,user_id,role) SELECT org_id,id,role FROM users WHERE org_id IS NOT NULL ON CONFLICT DO NOTHING;
ALTER TABLE users ADD COLUMN personal_org_id uuid REFERENCES organizations(id);
UPDATE users SET personal_org_id=org_id WHERE role='client' AND org_id IS NOT NULL;
ALTER TABLE sessions ADD COLUMN active_role text CHECK(active_role IN ('ops','finance','client','supplier','participant','expert'));
ALTER TABLE sessions ADD COLUMN active_org_id uuid REFERENCES organizations(id);
