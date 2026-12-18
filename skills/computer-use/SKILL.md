---
name: computer-use
description: Operate and visually verify real desktop applications, including development builds, through the Antigravity native desktop runtime. Use for interactive app testing, screenshots, controls, dialogs, canvas gestures and task verification. You run its terminal commands yourself; never hand the user manual steps to follow.
---

# Computer use

## Start the task

Run exactly one `ready` call in your terminal:

```{{SHELL}}
{{DESKTOP_COMMAND}} ready --apps
```

Pass initial concrete HUD steps (`--item`) and `--thought` inline on `ready` (zero extra turns):

```{{SHELL}}
{{DESKTOP_COMMAND}} ready --apps --item 'in_progress:Find Paint window — read handle' --item 'pending:Click Brushes — pick pen' --item 'pending:Drag on canvas — draw curve' --item 'pending:Click File -> Save — write PNG' --thought 'Listing windows -> snapshot Paint'
{{DESKTOP_COMMAND}} ready --launch 'APP' --reason 'Open app' --item 'in_progress:Launch APP — read toolbar' --item 'pending:Click Settings — open export dialog' --item 'pending:Pick PNG — set format' --item 'pending:Click Export — save file' --thought 'Launching app -> read toolbar'
```

Replace APP with the executable or app bundle (macOS accepts app names like `TextEdit`) and use the returned frame directly.

**Mandatory fine-grained HUD checklist & pointer summary.** Antigravity is unfocused while you act, so the top widget and pointer tag must show **exact next UI target + purpose**:
- **Never write 1–2 vague summary lines** (`Locate window`, `Complete task`). Break work into **4–12 concrete UI steps** as `status:Click/Type [exact control] — [purpose]` (`pending`, `in_progress`, `done`, `failed`, `skipped`; ` — ` splits target and purpose onto two lines).
- **Refine after first `snapshot`, update every turn.** Replace initial steps with observed control names, and pass updated `--item` + `--thought '[last result] -> [next control & why]'` inline on **every** `click`/`run`/`chain`/`snapshot` turn (resolve `hud_checklist_missing`, `hud_checklist_too_vague` or `hud_checklist_stale` immediately).

Keep `task_token` private and pass `--session-handle <session_handle>` on later `ready` calls. Append commands to `task_command_prefix`. Do not call
`status` before `ready`. Run `takeover enable --reason 'Task'` once (or click **Takeover**). Or pass `--task <task_token>` on task commands (including `end`):

`{{DESKTOP_COMMAND}} snapshot --task <task_token> --hwnd <observed-window> --thought 'Reading tree -> map exact buttons'`

On `task_owned`, wait for the owner; never fetch its token or End for it. `status`, `apps`, `takeover`, `tasks`, `pause`, `resume` and `stop` need no `--task`. Discard old tokens after `end`.
If your own task is orphaned with zero grants and no input held, use `stop` or the bar’s Stop. Never replay after a lost reply.

- On error, follow `recovery`. On `ready:true`, use `apps` or `launch --observe`.
- If `ready:false`, perform only `next_action`, then stop or wait.
- `human_start_on_visible_desktop`: ask the human to open **`{{CONTROLLER_START}}`** once on their normal desktop; if controls fail, run `diagnostics`.
- If the launcher fails, report its exact error and stop.

## The loop

Use one controller per task. Read unfamiliar schemas in one `describe` call. Finish with `end`; after `end`, use `status`.
`observe_pending`, `input_completed:true` or launch verification failure means discover the existing process, never relaunch.
If you noticed a skill/runtime problem, after `end` follow [finishing and reports](references/finishing-and-reports.md).
Report only what the app showed. If no output path is shown, use at most one visible control to open the output folder, or say it was not shown. Do not explore history panels, hover for tooltips or search disk.
For physical handoff (Esc or human takeover): at most one bounded input attempt, then stop issuing controller calls and wait for the human.
If `paused:true` or `state: paused` (including idle-guard Pause), wait for the human, then run `resume` and `snapshot`—never restart or call `ready`. On `state: stopped` or `control_reason: escape`, say so and wait.
| Command | Named arguments |
| --- | --- |
| `launch` | `--app EXE_OR_BUNDLE --observe --reason TEXT [--item ...] [--thought TEXT]` |
| `snapshot` | `--hwnd H --reason TEXT [--ocr] [--item ...] [--thought TEXT] [--query TEXT] [--max-nodes 500] [--image]` |
| `click` | `--hwnd H --observation-id F --name TEXT [--role Button] \| --ocr TEXT [--near X,Y] \| --index N --risk routine --reason TEXT [--item ...] [--thought TEXT]` |
| `click` (pixels) | `--hwnd H --observation-id F --x X --y Y --risk routine --reason TEXT [--item ...] [--thought TEXT] [--image]` |
| `move` | `--hwnd H --observation-id F --x X --y Y --risk routine --reason TEXT` |
| `drag` | `--hwnd H --observation-id F --from X,Y --to X,Y --risk routine --reason TEXT` |
| `drag` (curve) | `--points '[[X,Y],[X,Y],...]'` in place of from/to: 2–400 points from viewed image |
| `key` | `--hwnd H --observation-id F --keys CHORD --risk routine --reason TEXT [--index N] [--image]` |
| `set_value` | `--hwnd H --observation-id F --name TEXT --role Edit --text VALUE --risk routine --reason TEXT`; or `--index N` |
| `file_dialog` | `--hwnd OWNER --observation-id F --path FILE --action open` (or `save`) `--entry-method clipboard --reason TEXT` |
| `run` | `--hwnd H --observation-id F --reason TEXT [--item ...] [--thought TEXT] --step COMMAND ...` (1–8 steps; `--optional`, `--images all`) |
| `chain` | `--hwnd H --observation-id F --reason TEXT [--item ...] [--thought TEXT] --step COMMAND ...` (1–24 steps; `--optional`) |
| `sleep` | `--hwnd H [--observation-id F] --ms 10..5000 --reason TEXT` (or `--step sleep --ms 80`) |
| `tasks` | `--item 'status:Target — purpose' [--item ...] [--thought TEXT] [--clear]` |
| `takeover` | `[status\|enable\|disable] [--idle-guard-seconds 5..30] [--reason TEXT]` |
| `wait` | `--hwnd H --until TEXT --timeout-ms 30000 --reason TEXT [--abort-on 'Failed,Cancelled'] [--image]`; or `--until-gone OBSERVED_TEXT` |
| `burst` | `--hwnd H --frames 6 --interval-ms 150 --reason TEXT` |
| `wait_change` | `--hwnd H --observation-id F --timeout-ms 30000 --reason TEXT` |
| `window_state` | `--hwnd H --state minimize\|maximize\|restore --reason TEXT` |
| `close_window` | `--hwnd H --reason TEXT` |
| `pause`/`resume`/`end`/`status` | No arguments |

- **Tree first.** Read `tree` first; `BLIND TREE`/DAW/canvas apps auto-run 1:1 native OCR (`snapshot --ocr` forces it). Pixel targets require a fresh viewed image; add `--image` when needed.
- Every action consumes its `observation_id` and returns a **fresh frame and tree**—use it directly.
- **Never pause mid-menu: chain unseen dropdowns, tabs & submenus in one `chain`.** In known apps, never open a menu/dropdown/tab and stop to screenshot: chain trigger -> `--step sleep --ms 80` -> `--step click --ocr 'Item'` (or `--name 'Item'`, which fuzzy-matches `...`/shortcuts/roles and falls back to live OCR) in one `chain`.
- For dozens to hundreds of steps, compute the steps with a script, then run them with `plan`, never one `run` per turn.
- Never publish twice after confirmation, guess an `observation_id`/index/pixel across layout changes, or replay after `delivery_unknown:true`.

Dev smoke test: `ready --launch`, one `run --images all`, then `close_window` and `end`.

Examples (use values from fresh observation):

```{{SHELL}}
{{DESKTOP_COMMAND}} tasks --item 'done:Snapshot toolbar — read controls' --item 'in_progress:Click Settings — open config' --item 'pending:Pick PNG — set format' --item 'pending:Click Export — save file' --thought 'Toolbar read -> clicking Settings'
{{DESKTOP_COMMAND}} click --hwnd 123 --observation-id FRAME --name Settings --role Button --risk routine --reason 'Open config' --item 'done:Snapshot toolbar — read controls' --item 'done:Click Settings — open config' --item 'in_progress:Pick PNG — set format' --item 'pending:Click Export — save file' --thought 'Settings open -> picking PNG'
{{DESKTOP_COMMAND}} run --hwnd 123 --observation-id FRAME --reason 'Import, start and wait' --step click --name 'Choose files' --role Button --risk routine --step file_dialog --path 'OBSERVED_FILE_PATH' --action open --entry-method clipboard --settle-ms 600 --step click --name Start --role Button --risk routine --step wait --until 'Done' --timeout-ms 30000
{{DESKTOP_COMMAND}} set_value --hwnd 123 --observation-id FRAME --index 9 --text 'Sample' --risk routine --reason 'Set the observed field'
{{DESKTOP_COMMAND}} chain --hwnd 123 --observation-id FRAME --reason 'PATTERNS -> Clone' --thought 'Open PATTERNS then Clone via OCR' --step click --ocr PATTERNS --step sleep --ms 80 --step click --ocr Clone
{{DESKTOP_COMMAND}} run --hwnd 123 --observation-id FRAME --reason 'Pick a colour and draw two curves' --step click --name Green --role ListItem --risk routine --step drag --points '[[300,500],[360,470],[430,480],[500,450]]' --risk routine --step drag --points '[[300,560],[380,530],[460,545]]' --risk routine
```

## Where the rest lives

Read only the file the situation names.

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
