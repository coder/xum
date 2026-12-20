---
name: spawn
description: Run the whole task in another workspace to preserve context
advertise: false
---

# Spawn

When the user invokes `/spawn`, complete the entire task in one other workspace with a self-contained brief instead of doing the work yourself. This keeps your context window spent on coordination rather than on the file reads, searches, and tool output the work would otherwise accumulate.

Wait for the answer by default, then integrate and report the result.

- Bash-only: use `xum run --agent exec --title <role> <brief>`. If the user asks for detached work, add `--detach`, report the workspace ID, and end the turn. There is no automatic report. If the user asks to be notified, run the waiting command in a background bash instead so its exit wakes you.
- Flat tools: use `task`. If the user explicitly asks to start the work in the background or be notified later, use `run_in_background: true`, report the task ID, and end the turn; Xum will wake the workspace when the sub-agent reaches a terminal state so you can integrate the result then. Do not background `/spawn` when the current answer depends on the result.
