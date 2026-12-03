CREATE TABLE project_contacts (
 project_id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL DEFAULT '11111111-1111-4111-8111-111111111111',
 phone_cipher text NOT NULL,
 source text NOT NULL CHECK(source IN ('provided','registered_account')),
 source_user_id uuid REFERENCES users(id),
 verification_status text NOT NULL CHECK(verification_status IN ('unverified','account_verified')),
 verified_at timestamptz,
 is_demo boolean NOT NULL DEFAULT false,
 revision int NOT NULL DEFAULT 1 CHECK(revision>0),
 created_by uuid NOT NULL REFERENCES users(id),
 updated_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,id),
 CHECK((verification_status='account_verified' AND source='registered_account' AND source_user_id IS NOT NULL AND verified_at IS NOT NULL AND NOT is_demo) OR (verification_status='unverified' AND verified_at IS NULL))
);
COMMENT ON TABLE project_contacts IS 'Restricted service callback contact. Never a login identity; no phone material belongs in ordinary project DTOs, reports, audit details or command receipts.';
