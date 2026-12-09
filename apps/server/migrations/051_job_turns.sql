-- 1.0.45: the job queue takes turns per tenant. When each tenant's last job of each type was claimed: a worker takes
-- the ready job of the tenant whose turn is oldest (never claimed first), the oldest first within a tenant, so one
-- tenant's backlog (hundreds of suggestion checks, say) never holds another tenant's jobs back. Additive; going back
-- to 1.0.44 leaves the table unused (jobs are claimed oldest first again). No foreign key: deleting a tenant deletes
-- its rows with its jobs, and a claim never waits on the tenants row.
CREATE TABLE IF NOT EXISTS job_turns (
  type       text NOT NULL,
  tenant_id  text NOT NULL,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (type, tenant_id)
);
