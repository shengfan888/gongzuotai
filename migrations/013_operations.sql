ALTER TABLE projects ADD COLUMN owner_accepted_at timestamptz;
ALTER TABLE account_recovery_requests ADD COLUMN response text;
ALTER TABLE account_recovery_requests ADD COLUMN handled_by uuid REFERENCES users(id);
ALTER TABLE account_recovery_requests ADD COLUMN revision int NOT NULL DEFAULT 1;
