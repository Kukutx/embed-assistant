-- 1.0.43: the `viewer` role (statistics only). The check only gains a value: older versions never write it.
ALTER TABLE console_users DROP CONSTRAINT IF EXISTS console_users_role_check;
ALTER TABLE console_users ADD CONSTRAINT console_users_role_check CHECK (role IN ('owner', 'admin', 'editor', 'analyst', 'agent', 'viewer'));
