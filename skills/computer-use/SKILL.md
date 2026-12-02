---
name: computer-use
description: Operate and visually verify real desktop applications, including development builds, through the Antigravity native desktop runtime. Use for interactive app testing, screenshots, controls, dialogs, canvas gestures and task verification. You run its terminal commands yourself; never hand the user manual steps to follow.
---

# Computer use

## Start the task

Run exactly one `ready` call in your terminal. For an already open app, list its windows in that call:

```{{SHELL}}
{{DESKTOP_COMMAND}} ready --apps
```

Use the matching window handle for `snapshot`. If the task calls for opening a known application, start with this instead:

```{{SHELL}}
{{DESKTOP_COMMAND}} ready --launch 'APP' --reason 'Open the requested application'
```

Replace APP with the executable or app bundle. On macOS an app name such as `TextEdit` also works.
Use the returned frame directly. Use plain `ready` for a readiness check or human handoff.

Keep `task_token` private and pass `--session-handle <session_handle>` on later `ready` calls in this conversation. Append each command to `task_command_prefix`. Do not call
`status` before `ready`; `ready` reports the state you need.
For uninterrupted automation, run `takeover enable --reason 'Continuous task'` once (or click **Takeover** on a prompt card).
Or append `--task <task_token>` to subsequent task commands (including `ready` after handoff and `end`):

`{{DESKTOP_COMMAND}} snapshot --task <task_token> --hwnd <observed-window>`

On `task_owned`, wait for the owning task to finish; never fetch another conversation's token or End on its behalf. `status`, `apps`, `takeover`, `tasks`, `pause`, `resume` and `stop` work without `--task`. After `end`, discard the old token.
If your own task is orphaned with zero grants and no input held, use `stop` or the bar’s Stop. Never replay input after a lost response.

- On error, follow its `recovery` object. On `ready:true`, use `apps` or `launch --observe`.
- If `ready:false`, perform only `next_action`, then stop or wait. Do not invent a recovery path.
- `human_start_on_visible_desktop`: ask the human to open **`{{CONTROLLER_START}}`** once on their normal desktop; if controls fail, run `diagnostics` and report.
- If the launcher fails, report its exact error and stop.

## The loop

Use one controller per task. Read unfamiliar schemas in one `describe` call. Finish with `end`; after `end`, use `status` (never opens a task).
`observe_pending`, `input_completed:true` or launch verification failure means discover the existing process, never relaunch blindly.
**Drive the live HUD checklist & pointer summary.** On multi-step work, call `tasks` upfront (`--item 'in_progress:...' --item 'pending:...' --thought '...'`) and update step statuses (`done`/`in_progress`/`failed`) as you progress; pass `--thought 'last result + next intent'` on actions/`chain` so the pointer tag shows what happened and what comes next.
If you noticed a skill/runtime problem, after `end` follow [finishing and reports](references/finishing-and-reports.md).
Report only what the app showed. If no output path is shown, use at most one visible control to open the output folder, or say it was not shown. Do not explore history panels, hover for tooltips or search disk.
For physical handoff (a human presses Esc or takes over): at most one bounded input attempt, then stop issuing controller calls and wait for the human. Details in the handoff reference below.
If `paused:true` or `state: paused` (including when the user was active within the idle-guard window and chose Pause), wait for the human, then run `resume` (if paused) and `snapshot`—never restart or call `ready`. On `state: stopped` or `control_reason: escape`, say so plainly and wait.
| Command | Named arguments |
| --- | --- |
| `launch` | `--app EXE_OR_APP_BUNDLE --observe --reason TEXT` (on Mac an app name like `TextEdit` works) |
| `snapshot` | `--hwnd H --reason TEXT [--query TEXT] [--max-nodes 500] [--image] [--settle-ms 0..2000]` |
| `click` | `--hwnd H --observation-id F --name TEXT --role Button --risk routine --reason TEXT [--thought TEXT] [--physical true] [--park-cursor] [--image]`; or `--index N` |
| `click` (pixels) | `--hwnd H --observation-id F --x X --y Y --risk routine --reason TEXT [--thought TEXT] [--image]`; X/Y from freshly viewed image |
| `move` | `--hwnd H --observation-id F --x X --y Y --risk routine --reason TEXT`; hover without clicking |
| `drag` | `--hwnd H --observation-id F --from X,Y --to X,Y --risk routine --reason TEXT` (`X,Y` or JSON `'[X,Y]'`) |
| `drag` (curve) | `--points '[[X,Y],[X,Y],...]'` in place of from/to: 2–400 points from viewed image |
| `key` | `--hwnd H --observation-id F --keys CHORD --risk routine --reason TEXT [--index N] [--image]` |
| `set_value` | `--hwnd H --observation-id F --name TEXT --role Edit --text VALUE --risk routine --reason TEXT`; or `--index N` |
| `file_dialog` | `--hwnd OWNER --observation-id F --path FILE --action open` (or `save`) `--entry-method clipboard --reason TEXT` |
| `run` | `--hwnd H --observation-id F --reason TEXT [--thought TEXT] --step COMMAND ...` (1–8 steps; `--images all` keeps per-step images) |
| `chain` | `--hwnd H --observation-id F --reason TEXT [--thought TEXT] --step COMMAND ...` (1–24 fast steps before one final observation) |
| `sleep` | `--hwnd H [--observation-id F] --ms 10..5000 --reason TEXT` (standalone or `--step sleep --ms 80`) |
| `tasks` | `--item 'status:title' [--item ...] [--thought TEXT] [--clear]`; status: `pending`, `in_progress`, `done`, `failed`, `skipped` |
| `takeover` | `[status\|enable\|disable] [--idle-guard-seconds 5..30] [--reason TEXT]`; permanent takeover + idle guard |
| `wait` | `--hwnd H --until TEXT --timeout-ms 30000 --reason TEXT [--abort-on 'Failed,Cancelled'] [--image]`; or `--until-gone OBSERVED_TEXT` |
| `burst` | `--hwnd H --frames 6 --interval-ms 150 --reason TEXT` |
| `wait_change` | `--hwnd H --observation-id F --timeout-ms 30000 --reason TEXT` |
| `close_window` | `--hwnd H --reason TEXT` |
| `pause`, `resume`, `end`, `status` | No arguments (`pause`/`resume` suspend or continue in place) |

- **Tree first.** Read `tree` first; open `image.path` (`read_file`) only for pixel coordinates, visual claims, or when the tree cannot answer. Pixel targets require a fresh viewed image; add `--image` to named actions when needed.
- Every action consumes its `observation_id` and returns a **fresh frame and tree**—use it directly without taking a redundant snapshot.
- **Chain multi-step UI sequences before thinking.** Batch menus, dropdowns, shortcuts and forms in one `chain` (1–24 `--step` groups); open popup menus index under the same `hwnd`. Keep thoughts to 1–2 short sentences.
- Combine predictable steps in `run` (1–8) or `chain` (1–24). For dozens to hundreds of steps, compute the steps with a script, then run them with `plan`, never one `run` per model turn.
- Never publish twice after a confirmation, guess an `observation_id`/index/pixel across layout changes, or replay input after `delivery_unknown:true`.

For a dev-build smoke test, use `ready --launch`, one `run --images all` with the observed controls, then `close_window` on the disposable window and `end`.

Examples only: replace handles, frames, indexes, names and paths with values from the current task and its fresh observation.

```{{SHELL}}
{{DESKTOP_COMMAND}} tasks --item 'in_progress:Open settings' --item 'pending:Export PNG' --thought 'Starting task: opening settings'
{{DESKTOP_COMMAND}} click --hwnd 123 --observation-id FRAME --name Settings --role Button --risk routine --reason 'Open observed settings' --thought 'Opened main window, clicking Settings' --max-nodes 500
{{DESKTOP_COMMAND}} run --hwnd 123 --observation-id FRAME --reason 'Import, start and wait' --step click --name 'Choose files' --role Button --risk routine --step file_dialog --path 'OBSERVED_FILE_PATH' --action open --entry-method clipboard --settle-ms 600 --step click --name Start --role Button --risk routine --step wait --until 'Done' --timeout-ms 30000
{{DESKTOP_COMMAND}} set_value --hwnd 123 --observation-id FRAME --index 9 --text 'Sample' --risk routine --reason 'Set the observed field'
{{DESKTOP_COMMAND}} chain --hwnd 123 --observation-id FRAME --reason 'Open File -> Export -> PNG' --step click --name File --role MenuItem --step sleep --ms 80 --step click --name Export --role MenuItem --step sleep --ms 80 --step click --name PNG --role MenuItem
{{DESKTOP_COMMAND}} run --hwnd 123 --observation-id FRAME --reason 'Pick a colour and draw two curves' --step click --name Green --role ListItem --risk routine --step drag --points '[[300,500],[360,470],[430,480],[500,450]]' --risk routine --step drag --points '[[300,560],[380,530],[460,545]]' --risk routine
```

## Where the rest lives

These are packaged operating guidance, not a reason to explore source files. Read only the file the situation names.

| When | Read |
| --- | --- |
| `ready:false`, `update_notice`, any `next_action` or recovery state | [ready replies](references/ready-replies.md) |
| A human must press Esc or take over | [handoff](references/handoff.md) |
| Targets, batches, steps files, waits, schemas | [observe and act](references/observe-and-act.md) |
| Dozens or hundreds of steps (drawing, repetitive entry) | [complex tasks](references/complex-tasks.md) |
| Typing, paste, Unicode, Open/Save dialogs | [dialogs and text](references/dialogs-and-text.md) |
| Stop, Esc, permissions, `input_completed`, `delivery_unknown` | [control and permissions](references/control-and-permissions.md) |
| macOS, sidecar unavailable, control bar, task ownership | [platform and sidecar](references/platform-and-sidecar.md) |
| Any other failure code | [recovery](references/recovery.md) |
| Reporting, giving up, feedback, updates | [finishing and reports](references/finishing-and-reports.md) |
| Development or QA qualification | [application verification](references/app-verification.md) |
