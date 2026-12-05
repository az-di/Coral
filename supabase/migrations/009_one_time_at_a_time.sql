-- The bot now proposes one time per round, in the group, on every network.
-- Planning by DM (007, 008) and the nudge about a skipped leading option (003)
-- are gone, so their storage is too. plans.group_name (008) stays.

drop table if exists plan_dm_messages;
alter table plan_members drop column if exists stated_availability;
alter table plan_members drop column if exists nudged_round;
