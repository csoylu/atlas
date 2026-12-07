## Changed · #525 · The agent's browser has one Stop button instead of Take control and Hand back: it turns the browser off for the rest of the agent's run, and your clicks in the page always go through.

While an agent's run is live in a chat or task, its browser tab shows **Stop** in the bar. Stop cancels the browser
action in progress, and every later browser call of that run is refused; the run carries on without the browser. Your
own click or key in the page during the run does the same. Only a new run (you write in the chat, or the task starts or
resumes after your answer) can browse again; the lock survives a restart. `browser_ask` is gone: an agent that needs a
sign-in or a captcha asks you with a normal question.
