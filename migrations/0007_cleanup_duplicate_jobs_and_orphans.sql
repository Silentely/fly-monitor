-- Prune legacy duplicate pending/retry_scheduled jobs accumulated before scope coalescing
DELETE FROM jobs
WHERE status IN ('pending', 'retry_scheduled')
  AND scope_key IS NOT NULL
  AND scope_key != ''
  AND id NOT IN (
    SELECT MIN(id)
    FROM jobs
    WHERE status IN ('pending', 'retry_scheduled')
      AND scope_key IS NOT NULL
      AND scope_key != ''
    GROUP BY job_type, scope_key
  );

-- Remove orphaned machine/volume snapshots whose parent app no longer exists
DELETE FROM machines_snapshot
WHERE app_snapshot_id NOT IN (SELECT id FROM apps_snapshot);

DELETE FROM volumes_snapshot
WHERE app_name NOT IN (SELECT app_name FROM apps_snapshot);
