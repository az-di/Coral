-- Attendance mode per plan: everyone (default), min N, or whoever can make it.
alter table plans add column if not exists attendance jsonb not null default '{"kind":"everyone"}'::jsonb;
