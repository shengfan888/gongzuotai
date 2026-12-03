CREATE TABLE route_checks (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),plan_id uuid NOT NULL REFERENCES plan_revisions(id),
 plan_revision int NOT NULL,requested_by uuid NOT NULL REFERENCES users(id),waypoints jsonb NOT NULL,result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX route_checks_plan ON route_checks(plan_id,created_at DESC);
