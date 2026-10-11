-- The shared journal also runs in the controller database. Publisher authority
-- is provisioned only in its separately named database by its migration owner.
DO $$
DECLARE
  runtime_role oid;
BEGIN
  IF current_database() <> 'revealfleet-publisher' THEN
    RETURN;
  END IF;
  IF current_user = 'revealfleet-publisher' OR current_user <> (
    SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()
  ) THEN
    RAISE EXCEPTION 'publisher_migration_owner_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'revealfleet-publisher') THEN
    CREATE ROLE "revealfleet-publisher" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT oid INTO runtime_role FROM pg_roles WHERE rolname = 'revealfleet-publisher';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = runtime_role AND
    (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = runtime_role) THEN
    RAISE EXCEPTION 'publisher_runtime_role_authority_denied';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database WHERE datdba = runtime_role)
    OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = runtime_role)
    OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = runtime_role)
    OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = runtime_role) THEN
    RAISE EXCEPTION 'publisher_runtime_role_ownership_denied';
  END IF;
  -- Provisioning owner can inspect effective privileges as the runtime role;
  -- the runtime itself receives no membership or owner credential.
  EXECUTE format('GRANT "revealfleet-publisher" TO %I WITH INHERIT FALSE, SET TRUE', current_user);
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF current_database() <> 'revealfleet-publisher' THEN
    RETURN;
  END IF;
  REVOKE ALL ON DATABASE "revealfleet-publisher" FROM PUBLIC, "revealfleet-publisher";
  GRANT CONNECT ON DATABASE "revealfleet-publisher" TO "revealfleet-publisher";
  REVOKE ALL ON SCHEMA public FROM PUBLIC, "revealfleet-publisher";
  GRANT USAGE ON SCHEMA public TO "revealfleet-publisher";
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, "revealfleet-publisher";
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, "revealfleet-publisher";
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, "revealfleet-publisher";
  REVOKE SELECT (submission_key, manifest_sha256, stage, state, updated_at),
    INSERT (submission_key, manifest_sha256, stage, state, updated_at),
    UPDATE (submission_key, manifest_sha256, stage, state, updated_at),
    REFERENCES (submission_key, manifest_sha256, stage, state, updated_at)
    ON public.review_controller_publisher_journal FROM PUBLIC, "revealfleet-publisher";
  GRANT SELECT, INSERT ON public.review_controller_publisher_journal TO "revealfleet-publisher";
  GRANT UPDATE (stage, state, updated_at) ON public.review_controller_publisher_journal
    TO "revealfleet-publisher";
END $$;
