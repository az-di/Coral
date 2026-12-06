-- When the plan's length was last changed, for the cooldown on changes by anyone but the organizer.
alter table plans add column if not exists duration_changed_at timestamptz;
