-- After an essential "no", the bot asks for a better time before moving on:
-- status 'asking' holds the plan for a short wait (follow_up says who was asked).
-- constraints keeps the times people can't make, for every later round.
-- Also drops the round cap from 001: rounds are unlimited since 009.

alter table plans drop constraint if exists plans_status_check;
alter table plans add constraint plans_status_check
  check (status in ('collecting', 'proposed', 'asking', 'organizer_pick', 'locked', 'failed'));

alter table plans drop constraint if exists plans_round_check;

alter table plans add column if not exists constraints jsonb not null default '[]'::jsonb;
alter table plans add column if not exists follow_up jsonb;

drop index if exists plans_one_open_per_group;
create unique index plans_one_open_per_group
  on plans (group_id) where status in ('collecting', 'proposed', 'asking', 'organizer_pick');

drop index if exists plans_deadline_idx;
create index plans_deadline_idx on plans (deadline) where status in ('collecting', 'proposed', 'asking');
