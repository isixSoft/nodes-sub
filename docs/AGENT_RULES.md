# Agent / Model Rules (POOL_MVP)

This project uses role-based agents. **Model group must be selected before dispatch.**

## Roles and model groups

| Role | Agent file | Model group (primary -> fallback) | Separation |
|---|---|---|---|
| PM/Planner | `.opencode/agents/pm-planner.md` | `opencode/big-pickle` -> owner-configured | No code; no PASS/FAIL |
| Dev | `.opencode/agents/dev.md` | `openrouter/recursive/flint-v1.0:free` -> `opencode/deepseek-v4.1-flash-free` -> `opencode/kimi-k3.1-pro` | Must differ from QA |
| QA/Review | `.opencode/agents/qa.md` | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` -> `opencode/nemotron-3.5-lightning-free` -> `opencode/mimo-v2.6-flash-free` | Must differ from Dev; read-only |
| Git/Release | `.opencode/agents/git-release.md` | `opencode/big-pickle` -> owner-configured | No business code edits |

## Dispatch contract (required per agent run)
- Role + selected model/group (and fallback reason if switched)
- Task ID (`P-xxx`) + spec/tracker reference
- Allowed files/scope
- Forbidden actions
- Acceptance commands/checks
- Handoff: files changed, commands/results, risks, next action

## Separation rules
- Dev and QA cannot be the same model for the same task.
- QA does not edit code/docs/tracker.
- PM does not issue PASS/FAIL.
- Git/Release does not modify business code.

## Git rules
- Default: no git write commands.
- `nodes-sub`: commit/push only after explicit user authorization and only task-scoped files.
- `Spigot`: no git write commands by default (including add/commit/push/tag/rebase/reset), unless owner explicitly overrides.
- Never force push. Never commit secrets (`DATABASE_URL`, `PUSH_KEY`, access codes, tokens, private keys).

## Git identity (commit author, no global config)
- Do **not** set global/local `user.name`/`user.email` for this purpose.
- When an agent makes a git commit, override identity per-command only:
  - `nodes-sub`: `git -c user.name="git.oc.nodes-sub" -c user.email="git.oc.nodes-sub@agents.local" commit ...`
  - `Spigot`: `git -c user.name="git.oc.spigot" -c user.email="git.oc.spigot@agents.local" commit ...`
- This marks commit authorship for workload tracking; it does **not** change GitHub account/`gh` auth identity.

## Evidence / tracker
- Update `docs/POOL_MVP_TASK_TRACKER.xlsx` before marking DONE.
- Record model switches as `original -> actual + reason`.
