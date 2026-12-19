# Warriv's memory

## Rules

- Anything that signs in with the human's own account or creates real prod data (workspaces, sends) goes to the human, never a session.
- A test that needs the human's admin login or their local Claude/MCP config is the human's to run; a session can only verify what it can reach in the browser without their accounts.

## Lately

- 2026-12-19 Third wake for RLS quest: migration committed (ccf5a34); told session to apply to prod, verify, push, mark done.
- 2026-12-19 Second wake for the RLS quest (idle on migration worker); told it again to wait, apply to prod, verify via SQL, push, mark done.
- 2026-12-19 RLS quest stopped waiting on 4 workers; told session to continue to prod apply and verify.
- 2026-11-28 Fifth wake for the slim quest: AGENTS.md now 119 lines, docs on disk; told session to lint, commit, mark done.
- 2026-11-28 Fourth wake for the slim quest: session claimed imports.md unwritten, but all docs are on disk. Told it to stop waiting and finish.
- 2026-11-28 Third wake for the slim quest: docs/imports.md landed, session progressing; sent nothing, only a note.
- 2026-11-28 Woke again for the same quest (waiting on 2 agents between turns). Told it once more to finish and commit.
- 2026-11-28 "Slim AGENTS.md to under 120 lines" stopped mid-task (528 lines, doc moves uncommitted). Told it to finish, lint, commit, mark done.

- 2026-10-27 Round (human left): only open quest is the GA4 check, parked until 2026-10-29. Nothing to do.
- 2026-10-27 Look back: the day was clean. The day gave 1 lore note (#5, GA4 sign_up needs session_id via ga_sid).
- 2026-10-15 Round (hourly): log all done (7), no aim open, nothing landed, Open empty, no check stone to cast. Nothing to do.
- 2026-10-15 Round (hourly): log all done (7), no aim open, nothing landed, Open empty, no check stone to cast. Nothing to do.
- 2026-10-15 Round (human left): log all done (7), no aim open, nothing landed, Open empty. Nothing to do.
- 2026-10-15 Round (hourly): log all done (7), no aim open, nothing landed, Open empty. Nothing to do.
- 2026-10-15 Round (human left): log all done (7), no aim open, nothing landed, Open empty. Nothing to do.
- 2026-10-15 Round (hourly): log all done (7), no aim open, nothing landed, Open empty. Nothing to do.
- 2026-10-15 Round (human left): log all done (7), no aim open, nothing landed, Open empty. Nothing to do.
- 2026-10-15 Look back: the day was clean, nothing went wrong twice.
- 2026-10-13 Rounds (12 so far today): log all done (7), no aim open, nothing landed, Open empty. Nothing to do each time.
- 2026-10-13 Look back: the day was clean, nothing went wrong twice.
- 2026-10-13 Round: log all done, no aim open. The human closed "Test AgentID sign-up end to end from an MCP client" (admin badge work landed in 65ff26a), so its Open line is gone. Nothing to do.
- 2026-10-12 "Test AgentID sign-up end to end from an MCP client" came back half done (browser AgentID sign-up verified, acc_fgfx40nc714xcpa6ydt5). Left the remaining two checks with the human: admin badge and the MCP OAuth path.
- 2026-10-12 Handed "Test AgentID sign-up end to end from an MCP client" to the human: needs their AgentID login and makes a real prod workspace.

## Open

- Check "Enable RLS on all public tables" landed (migration applied to prod, rls_disabled_in_public gone, quest done).
- Check "Slim AGENTS.md to under 120 lines" landed (AGENTS.md under 120 lines, committed, quest done).

- The human told session 097a4d3e that acc_bp33x88rd8h5h9jvkztv (paused, cold whisky list) split sends into many small campaigns to slip under per-campaign health checks, as spt did on 2026-10-19. If no quest or fix covers it by next round, file one (campaign health judged across a new account's campaigns, not each alone).

