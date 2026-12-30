-- Sign-up, sign-in through an OIDC provider, and passwords people change themselves
-- (ARCHITECTURE.md, Decisions 7 and 13). None of these tables is granted to agentflow_tenant.

-- NULL for an account that signs in only through the provider.
ALTER TABLE web_users ALTER COLUMN password_hash DROP NOT NULL;

-- Only an address whose owner has proved it is theirs. Password resets go there.
ALTER TABLE web_users ADD COLUMN email text;
CREATE UNIQUE INDEX web_users_email_lower_key ON web_users (LOWER(email));

-- Who the provider says someone is. Never matched by email address: only `subject` is permanent.
CREATE TABLE web_identities (
  issuer text NOT NULL,
  subject text NOT NULL,
  user_id varchar(200) NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject),
  UNIQUE (user_id, issuer)
);

-- What a link in an email, or a sign-in under way at the provider, stands for. Each works once: using
-- one deletes it.
CREATE TABLE account_tokens (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  purpose text NOT NULL CHECK (purpose IN ('SIGN_UP', 'PASSWORD_RESET', 'EMAIL', 'OIDC')),
  -- NULL for someone who has no account yet, or has not signed in.
  user_id varchar(200) REFERENCES web_users(id) ON DELETE CASCADE,
  -- The address a SIGN_UP or EMAIL token was sent to.
  email text,
  -- For OIDC: the state, nonce and PKCE verifier of this one sign-in.
  detail_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (purpose NOT IN ('SIGN_UP', 'EMAIL') OR email IS NOT NULL),
  CHECK (purpose NOT IN ('PASSWORD_RESET', 'EMAIL') OR user_id IS NOT NULL)
);
CREATE INDEX account_tokens_user_idx ON account_tokens (user_id);
CREATE INDEX account_tokens_expires_idx ON account_tokens (expires_at);
