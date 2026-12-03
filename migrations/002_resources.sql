CREATE TABLE supplier_members (
 supplier_id uuid REFERENCES organizations(id), user_id uuid REFERENCES users(id), role text NOT NULL DEFAULT 'owner',
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')), PRIMARY KEY(supplier_id,user_id)
);
CREATE TABLE supplier_applications (
 id uuid PRIMARY KEY, supplier_id uuid NOT NULL UNIQUE REFERENCES organizations(id),
 legal_name text NOT NULL DEFAULT '', display_name text NOT NULL DEFAULT '', entity_type text NOT NULL DEFAULT 'company' CHECK(entity_type IN ('company','individual')),
 registration_identifier text NOT NULL DEFAULT '', registered_region text NOT NULL DEFAULT '', contact_name text NOT NULL DEFAULT '',
 service_regions text[] NOT NULL DEFAULT '{}', business_categories text[] NOT NULL DEFAULT '{}',
 review_state text NOT NULL DEFAULT 'draft' CHECK(review_state IN ('draft','submitted','under_review','changes_requested','approved','rejected')),
 cooperation_status text NOT NULL DEFAULT 'active' CHECK(cooperation_status IN ('active','suspended')),
 step integer NOT NULL DEFAULT 1 CHECK(step BETWEEN 1 AND 6), revision integer NOT NULL DEFAULT 1,
 review_notes jsonb NOT NULL DEFAULT '{}', confirmed_by uuid REFERENCES users(id), confirmed_at timestamptz,
 created_by uuid NOT NULL REFERENCES users(id), is_demo boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX supplier_registration_unique ON supplier_applications(registration_identifier) WHERE registration_identifier <> '';
CREATE TABLE supplier_invitations (
 id uuid PRIMARY KEY, token_hash text NOT NULL UNIQUE, target_phone_hash text NOT NULL,
 name text NOT NULL, allowed_categories text[] NOT NULL DEFAULT '{}', service_regions text[] NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','revoked')),
 expires_at timestamptz NOT NULL, created_by uuid NOT NULL REFERENCES users(id), claimed_by uuid REFERENCES users(id),
 supplier_id uuid REFERENCES organizations(id), created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz
);
CREATE TABLE resource_categories (
 code text PRIMARY KEY, label text NOT NULL, schema_version integer NOT NULL DEFAULT 1,
 required_fields text[] NOT NULL DEFAULT '{}', photo_slots text[] NOT NULL DEFAULT '{}', is_special boolean NOT NULL DEFAULT false
);
CREATE TABLE resources (
 id uuid PRIMARY KEY, supplier_id uuid NOT NULL REFERENCES organizations(id), name text NOT NULL,
 category text NOT NULL REFERENCES resource_categories(code), city text NOT NULL, address text NOT NULL DEFAULT '', description text NOT NULL DEFAULT '',
 capacity integer CHECK(capacity > 0), status text NOT NULL DEFAULT 'unpublished' CHECK(status IN ('unpublished','published','paused','archived')),
 inventory_pool_id uuid, draft_revision_id uuid, published_revision_id uuid,
 revision integer NOT NULL DEFAULT 1, external_key text, is_demo boolean NOT NULL DEFAULT false,
 created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(supplier_id,external_key)
);
CREATE TABLE inventory_pools (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources(id), capacity integer NOT NULL DEFAULT 1 CHECK(capacity > 0),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE resources ADD FOREIGN KEY(inventory_pool_id) REFERENCES inventory_pools(id);
CREATE TABLE resource_revisions (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources(id), version_no integer NOT NULL,
 name text NOT NULL, category text NOT NULL, city text NOT NULL, address text NOT NULL DEFAULT '', description text NOT NULL DEFAULT '', capacity integer CHECK(capacity > 0),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','under_review','changes_requested','approved','rejected')),
 attributes jsonb NOT NULL DEFAULT '{}', media_ids uuid[] NOT NULL DEFAULT '{}', review_notes jsonb NOT NULL DEFAULT '{}',
 confirmed_by uuid REFERENCES users(id), confirmed_at timestamptz, reviewed_by uuid REFERENCES users(id), reviewed_at timestamptz,
 evidence_valid_until timestamptz, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(resource_id,version_no)
);
ALTER TABLE resources ADD FOREIGN KEY(draft_revision_id) REFERENCES resource_revisions(id);
ALTER TABLE resources ADD FOREIGN KEY(published_revision_id) REFERENCES resource_revisions(id);
CREATE TABLE service_skus (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources(id), inventory_pool_id uuid NOT NULL REFERENCES inventory_pools(id),
 name text NOT NULL, unit text NOT NULL CHECK(unit IN ('person','table','room_night','vehicle_day','hour','event','item','fixed')),
 capacity integer CHECK(capacity > 0), included_items text[] NOT NULL DEFAULT '{}', excluded_items text[] NOT NULL DEFAULT '{}',
 revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_prices (
 id uuid PRIMARY KEY, sku_id uuid NOT NULL REFERENCES service_skus(id), amount_minor bigint CHECK(amount_minor >= 0),
 currency text NOT NULL DEFAULT 'CNY', unit text NOT NULL,
 status text NOT NULL CHECK(status IN ('quoted','needs_inquiry')),
 valid_from timestamptz NOT NULL, valid_until timestamptz NOT NULL, minimum_quantity numeric(12,3) NOT NULL DEFAULT 1 CHECK(minimum_quantity > 0),
 conditions jsonb NOT NULL DEFAULT '{}', created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(valid_until > valid_from), CHECK((status='needs_inquiry' AND amount_minor IS NULL) OR (status='quoted' AND amount_minor IS NOT NULL))
);
CREATE TABLE availability (
 id uuid PRIMARY KEY, inventory_pool_id uuid NOT NULL REFERENCES inventory_pools(id), start_at timestamptz NOT NULL,end_at timestamptz NOT NULL,
 capacity integer NOT NULL CHECK(capacity >= 0),trusted boolean NOT NULL DEFAULT false,source text NOT NULL,confirmed_at timestamptz,
 created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),CHECK(end_at > start_at)
);
CREATE INDEX availability_period ON availability(inventory_pool_id,start_at,end_at);
CREATE TABLE resource_media (
 id uuid PRIMARY KEY,resource_id uuid NOT NULL REFERENCES resources(id),asset_id uuid NOT NULL REFERENCES media_assets(id),slot text NOT NULL,
 usage_scope text NOT NULL CHECK(usage_scope IN ('public','project','review')),is_example boolean NOT NULL DEFAULT false,
 rights_confirmed boolean NOT NULL DEFAULT false,created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(resource_id,asset_id,slot)
);
CREATE TABLE resource_import_jobs (
 id uuid PRIMARY KEY,supplier_id uuid NOT NULL REFERENCES organizations(id),created_by uuid NOT NULL REFERENCES users(id),
 status text NOT NULL DEFAULT 'preview' CHECK(status IN ('preview','committed')),rows jsonb NOT NULL,results jsonb NOT NULL DEFAULT '[]',
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE supplier_help_requests (
 id uuid PRIMARY KEY,supplier_id uuid NOT NULL REFERENCES organizations(id),resource_id uuid REFERENCES resources(id),
 message text NOT NULL,status text NOT NULL DEFAULT 'open',created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE person_profiles (
 id uuid PRIMARY KEY,owner_user_id uuid NOT NULL REFERENCES users(id),name text NOT NULL,
 age_band text NOT NULL CHECK(age_band IN ('adult','child','senior')),relationship text NOT NULL CHECK(relationship IN ('self','child','family')),
 guardian_consent boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX person_self_unique ON person_profiles(owner_user_id) WHERE relationship='self';
CREATE TABLE participation_invitations (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),token_hash text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL,status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
 created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE participations (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),person_id uuid NOT NULL REFERENCES person_profiles(id),
 account_user_id uuid REFERENCES users(id),registered_by uuid NOT NULL REFERENCES users(id),
 registration_state text NOT NULL DEFAULT 'pending' CHECK(registration_state IN ('pending','waitlisted','confirmed','cancelled')),
 attendance_state text NOT NULL DEFAULT 'not_arrived' CHECK(attendance_state IN ('not_arrived','checked_in','no_show')),
 checked_in_at timestamptz,checked_in_by uuid REFERENCES users(id),checkin_reason text,cancel_reason text,
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(project_id,person_id)
);
CREATE INDEX participation_project_state ON participations(project_id,registration_state);
CREATE TABLE participation_checkin_codes (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),code_hash text NOT NULL,
 expires_at timestamptz NOT NULL,created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE feedback_responses (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),
 type text NOT NULL CHECK(type IN ('internal_survey','service_review')),
 visibility_mode text NOT NULL CHECK(visibility_mode IN ('named','organizer_anonymous')),
 display_name text,rating integer NOT NULL CHECK(rating BETWEEN 1 AND 5),body text NOT NULL,
 status text NOT NULL DEFAULT 'visible' CHECK(status IN ('visible','hidden')),
 reply text,moderation_reason text,moderation_basis text,
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(visibility_mode <> 'organizer_anonymous' OR display_name IS NULL)
);
CREATE TABLE feedback_identity_links (
 feedback_id uuid PRIMARY KEY REFERENCES feedback_responses(id),participation_id uuid NOT NULL REFERENCES participations(id),
 feedback_type text NOT NULL,created_by uuid NOT NULL REFERENCES users(id),UNIQUE(participation_id,feedback_type)
);
CREATE TABLE feedback_history (
 id uuid PRIMARY KEY,feedback_id uuid NOT NULL REFERENCES feedback_responses(id),revision integer NOT NULL,body text NOT NULL,rating integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE complaints (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),created_by uuid NOT NULL REFERENCES users(id),
 subject text NOT NULL,body text NOT NULL,urgent boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','triaged','responded','resolved','reopened')),
 owner_id uuid REFERENCES users(id),response text,revision integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION protect_resource_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='approved' AND ROW(NEW.name,NEW.category,NEW.city,NEW.address,NEW.description,NEW.capacity,NEW.attributes,NEW.media_ids,NEW.status)
 IS DISTINCT FROM ROW(OLD.name,OLD.category,OLD.city,OLD.address,OLD.description,OLD.capacity,OLD.attributes,OLD.media_ids,OLD.status)
 THEN RAISE EXCEPTION 'IMMUTABLE_RESOURCE_VERSION' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER resource_snapshot_guard BEFORE UPDATE ON resource_revisions FOR EACH ROW EXECUTE FUNCTION protect_resource_snapshot();
