ALTER TABLE phone_challenges ADD COLUMN bound_user_id uuid REFERENCES users(id);
CREATE TABLE phone_identity_history (
 id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id),lookup_hash text NOT NULL,retired_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE reports ADD COLUMN generation_mode text NOT NULL DEFAULT 'template';
ALTER TABLE reports ADD COLUMN job_started_at timestamptz;
ALTER TABLE report_exports ADD COLUMN job_started_at timestamptz;
ALTER TABLE projects ADD COLUMN registration_open boolean NOT NULL DEFAULT true;
