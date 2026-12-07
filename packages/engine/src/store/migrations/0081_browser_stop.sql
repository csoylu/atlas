-- #525: the browser has no owner any more. Master's input always reaches the page; Master's Stop (or Master's input
-- while the agent's run is live) turns the browser off for the rest of that run. `stopped_run_id`: the run Master
-- stopped; it and the runs that resume it (runs.resumes, after a restart) are refused any browser call. A new run is not.
ALTER TABLE browser_tabs ADD COLUMN stopped_run_id TEXT;
ALTER TABLE browser_tabs DROP COLUMN owner;
