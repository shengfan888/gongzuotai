CREATE TABLE project_handovers (
 project_id uuid PRIMARY KEY REFERENCES projects(id),owner_id uuid NOT NULL REFERENCES users(id),backup_id uuid NOT NULL REFERENCES users(id),
 starts_at timestamptz NOT NULL,ends_at timestamptz NOT NULL,service_note text NOT NULL,
 owner_accepted_at timestamptz,backup_accepted_at timestamptz,revision int NOT NULL DEFAULT 1,
 CHECK(owner_id<>backup_id),CHECK(ends_at>starts_at)
);
CREATE TABLE execution_logs (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),actor_id uuid NOT NULL REFERENCES users(id),
 event_type text NOT NULL CHECK(event_type IN ('started','completed','exception','handover','followup')),
 note text NOT NULL,owner_id uuid REFERENCES users(id),due_at timestamptz,status text NOT NULL DEFAULT 'open',
 resolution text,resolved_by uuid REFERENCES users(id),revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE projects ADD COLUMN first_response_at timestamptz;
ALTER TABLE projects ADD COLUMN first_response_channel text;
