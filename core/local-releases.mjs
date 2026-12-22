// Solo para un publicador que reserve sus trabajos en esta misma tabla local.
// Un reflejo de GitHub Actions no constituye una reserva y no puede usarla.
export function localReleases(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_publications(
 project TEXT NOT NULL, environment TEXT NOT NULL, workflow TEXT NOT NULL,
 run TEXT NOT NULL, revision TEXT NOT NULL, generation TEXT NOT NULL,
 sequence INTEGER NOT NULL, state TEXT NOT NULL, quality TEXT NOT NULL,
 review_required INTEGER NOT NULL, authorized INTEGER NOT NULL,
 PRIMARY KEY(project,environment,workflow,run),
 UNIQUE(project,environment,workflow,sequence))`);
  const eligible = `project=? AND environment=? AND workflow=? AND run=? AND revision=?
 AND generation=? AND state='waiting' AND review_required=1 AND authorized=1
 AND EXISTS (SELECT 1 FROM pending_publications n
 WHERE n.project=pending_publications.project AND n.environment=pending_publications.environment
 AND n.workflow=pending_publications.workflow AND n.sequence>pending_publications.sequence
 AND n.sequence=(SELECT max(sequence) FROM pending_publications m
 WHERE m.project=n.project AND m.environment=n.environment AND m.workflow=n.workflow)
 AND n.revision=? AND n.quality='passed' AND n.review_required=1 AND n.authorized=1
 AND n.state IN ('waiting','published'))`;
  const inspect = db.prepare(
    "SELECT 1 FROM pending_publications WHERE " + eligible,
  );
  const cancel = db.prepare(
    "UPDATE pending_publications SET state='superseded' WHERE " + eligible,
  );
  const args = (t) => [
    t.project,
    t.environment,
    t.workflow,
    t.run,
    t.revision,
    t.generation,
    t.current,
  ];
  return {
    atomicLocal: true,
    inspect(t) {
      if (!inspect.get(...args(t))) return null;
      return {
        ...t,
        state: "waiting",
        active: false,
        reviewRequired: true,
        authorized: true,
        obsolete: true,
        quality: "passed",
      };
    },
    cancelPendingIfUnchanged(t) {
      return cancel.run(...args(t)).changes === 1;
    },
  };
}
