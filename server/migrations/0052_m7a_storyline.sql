alter table story_progress add column earned_title text;

alter table story_branch_choice add column subfaction_key text;
alter table story_branch_choice add column standing_gain numeric(4,2) not null default 0 check (standing_gain >= 0 and standing_gain <= 10);
alter table story_branch_choice add column completed_at bigint;
