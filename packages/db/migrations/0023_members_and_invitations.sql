-- Members and invitations (ARCHITECTURE.md, Decisions 2 and 8).
--
-- The principal whose personal organisation it is stays its owner and has no row here, so an
-- organisation cannot lose its last owner. Everyone else needs a membership.
CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  principal_id text NOT NULL,
  -- What people call them: the username, or the id of a configured credential.
  name text NOT NULL,
  -- What a role may do is in packages/shared (apiRoles).
  role text NOT NULL CHECK (role IN ('viewer', 'developer', 'operator', 'reviewer', 'admin')),
  -- The approval steps they may decide, as for API keys.
  reviewer_roles text[] NOT NULL DEFAULT '{}',
  invited_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Kept after removal, so what they did stays attributable.
  removed_at timestamptz
);
CREATE UNIQUE INDEX memberships_active_key ON memberships (principal_id, org_id) WHERE removed_at IS NULL;
CREATE INDEX memberships_org_idx ON memberships (org_id, created_at);

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  -- A note on whom it is for. Whoever holds the token may use it.
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  role text NOT NULL CHECK (role IN ('viewer', 'developer', 'operator', 'reviewer', 'admin')),
  reviewer_roles text[] NOT NULL DEFAULT '{}',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  accepted_at timestamptz,
  accepted_by text,
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX invitations_org_idx ON invitations (org_id, created_at);

-- Set for an account made from an invitation: where it acts unless it asks for another environment.
-- Such an account has no personal organisation. In one it could start runs that the installation pays
-- for, whatever role it was invited with, and still after its removal.
ALTER TABLE web_users ADD COLUMN home_environment_id uuid REFERENCES environments(id) ON DELETE RESTRICT;
-- Sign-in ignores case, so two usernames that differ only in case would be ambiguous.
CREATE UNIQUE INDEX web_users_username_lower_key ON web_users (LOWER(username));

-- These belong to an organisation, not to one environment, so their policies ask which organisation
-- the request's environment is in. That query is itself limited to the request's environment.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON organizations TO agentflow_tenant USING (id = (SELECT org_id FROM environments
  WHERE id = NULLIF(current_setting('agentflow.environment_id', true), '')::uuid));
GRANT SELECT ON organizations TO agentflow_tenant;

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON memberships TO agentflow_tenant USING (org_id = (SELECT org_id FROM environments
  WHERE id = NULLIF(current_setting('agentflow.environment_id', true), '')::uuid));
-- Nobody adds a member directly: accepting an invitation does, outside this role.
GRANT SELECT, UPDATE (role, reviewer_roles, removed_at) ON memberships TO agentflow_tenant;

ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON invitations TO agentflow_tenant USING (org_id = (SELECT org_id FROM environments
  WHERE id = NULLIF(current_setting('agentflow.environment_id', true), '')::uuid));
GRANT SELECT, INSERT, UPDATE (revoked_at) ON invitations TO agentflow_tenant;
