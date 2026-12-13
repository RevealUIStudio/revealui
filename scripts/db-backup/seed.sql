-- Synthetic rows for the restore rehearsal. No production data.
-- :edge_count is set by scripts/db-backup/rehearse.sh.

INSERT INTO users (id, name, email, role)
VALUES ('rehearsal-user', 'Rehearsal Owner', 'rehearsal-user@example.invalid', 'owner');

INSERT INTO sites (id, owner_id, name, slug)
VALUES ('rehearsal-site', 'rehearsal-user', 'Rehearsal Site', 'rehearsal-site');

-- Same-table parent and child. pages.parent_id references pages.id.
INSERT INTO pages (id, site_id, title, slug, path)
VALUES ('rehearsal-page-parent', 'rehearsal-site', 'Parent page', 'parent', '/parent');

INSERT INTO pages (id, site_id, parent_id, title, slug, path)
VALUES (
  'rehearsal-page-child',
  'rehearsal-site',
  'rehearsal-page-parent',
  'Child page',
  'child',
  '/parent/child'
);

-- serial primary key on yjs_document_patches.id
INSERT INTO yjs_documents (id, state)
VALUES ('rehearsal-doc', decode('00', 'hex'));

INSERT INTO yjs_document_patches (document_id, agent_id, patch_type, path, content)
VALUES ('rehearsal-doc', 'rehearsal-agent', 'set_key', 'title', 'synthetic');

-- serial primary key on edit_session_events.id
INSERT INTO edit_sessions (id, site_id, title)
VALUES ('rehearsal-session', 'rehearsal-site', 'Rehearsal session');

INSERT INTO edit_session_events (session_id, actor_kind, type, payload)
VALUES ('rehearsal-session', 'human', 'opened', '{"synthetic":true}'::jsonb);

-- bigserial seq on audit_log, assigned by the database
INSERT INTO audit_log (id, event_type, severity, agent_id, payload)
VALUES (
  'rehearsal-audit',
  'rehearsal:seed',
  'info',
  'rehearsal-agent',
  '{"synthetic":true}'::jsonb
);

-- serial primary keys
INSERT INTO coordination_events (agent_id, type, payload)
VALUES ('rehearsal-agent', 'rehearsal', '{"synthetic":true}'::jsonb);

INSERT INTO coordination_queue_items (target_agent, from_agent, message)
VALUES ('rehearsal-agent', 'rehearsal-agent', 'synthetic queue message');

INSERT INTO kg_episodes (id, episode_type, source, site_id, reference_time)
VALUES (
  'rehearsal-episode',
  'manual',
  'rehearsal',
  'rehearsal-site',
  timestamptz '2026-01-15 00:00:00+00'
);

INSERT INTO kg_nodes (
  id,
  kind,
  name,
  natural_key,
  search_text,
  first_seen_at,
  last_confirmed_at
)
VALUES
  (
    'rehearsal-node-source',
    'concept',
    'rehearsal source',
    'rehearsal:source',
    'rehearsal source',
    timestamptz '2026-01-15 00:00:00+00',
    timestamptz '2026-01-15 00:00:00+00'
  ),
  (
    'rehearsal-node-target',
    'concept',
    'rehearsal target',
    'rehearsal:target',
    'rehearsal target',
    timestamptz '2026-01-15 00:00:00+00',
    timestamptz '2026-01-15 00:00:00+00'
  );

-- kg_edges.search is a stored generated tsvector over fact.
INSERT INTO kg_edges (id, source_id, target_id, relation, fact, valid_at)
VALUES (
  'rehearsal-edge',
  'rehearsal-node-source',
  'rehearsal-node-target',
  'links',
  'rehearsal source links rehearsal target',
  timestamptz '2026-01-15 00:00:00+00'
);

INSERT INTO kg_edges (id, source_id, target_id, relation, fact, valid_at)
SELECT
  'rehearsal-edge-' || gs.i::text,
  'rehearsal-node-source',
  'rehearsal-node-target',
  'links',
  'rehearsal fact ' || gs.i::text,
  timestamptz '2026-01-15 00:00:00+00'
FROM generate_series(1, :edge_count) AS gs(i);

-- bigserial primary key on kg_outbox.seq
INSERT INTO kg_outbox (site_id, op)
VALUES ('rehearsal-site', '{"op":"seed","synthetic":true}'::jsonb);
