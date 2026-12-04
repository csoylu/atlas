-- #496 rule R6: a run started to resume an interrupted one names it. The loop guard's counters, a workflow's thread
-- step and the stall checks follow this link instead of guessing « the next run of the same agent on the card ».
ALTER TABLE runs ADD COLUMN resumes TEXT;
