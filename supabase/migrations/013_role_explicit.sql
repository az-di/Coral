-- Members marked required or optional by name (or the organizer) keep that when the attendance mode changes.
alter table plan_members add column if not exists role_explicit boolean not null default false;
