import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {Runtime, appKey} from '../server/runtime.mjs';
import {TOOLS, MAX_CHAIN_STEPS, call, validate} from '../server/desktop-tools.mjs';
import {parseArguments, parseRunArguments} from '../scripts/arguments.mjs';
import {describeCommand} from '../scripts/desktop.mjs';
import {loadDeployment} from '../server/deployment.mjs';
import {ensureHost} from '../server/build.mjs';
import {testDirectory} from './paths.mjs';

test('native C# anti-drift cursor trajectory caps, permanent takeover persistence, and HUD Pause/Play visual export', {skip: process.platform !== 'win32'}, () => {
  const dir = testDirectory('fork-native-tests');
  fs.mkdirSync(dir, {recursive: true});
  const exe = path.join(dir, 'ForkNativeTests.exe');
  const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const built = spawnSync(compiler, [
    '-nologo',
    '-r:System.Drawing.dll',
    '-r:System.Web.Extensions.dll',
    '-out:' + exe,
    path.resolve('server/native/ApprovalMemory.cs'),
    path.resolve('server/native/AtomicFile.cs'),
    path.resolve('server/native/CursorMotion.cs'),
    path.resolve('tests/ForkNativeTests.cs')
  ], {windowsHide: true, encoding: 'utf8'});
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const run = spawnSync(exe, [dir], {windowsHide: true, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /TOTAL 10/);

  const previewDir = path.join(dir, 'visual-preview');
  const host = ensureHost();
  const preview = spawnSync(host.exe, ['--visual-preview', previewDir], {windowsHide: true, encoding: 'utf8'});
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Visual renders and glow checks passed/);
  assert.ok(fs.existsSync(path.join(previewDir, 'hud-states.png')), 'HUD states sheet rendered with active Pause and paused Play states');
  assert.ok(fs.existsSync(path.join(previewDir, 'task-and-guard.png')), 'Task panel and idle guard bar rendered');
  assert.ok(fs.existsSync(path.join(previewDir, 'pointer-tag.png')), 'Pointer single-line thought/action tag rendered');
});

test('Windows AxonHost injects atomic [AbsoluteMoveInput, MouseInput] pairs and clips cursor during click', () => {
  const hostSource = fs.readFileSync(path.resolve('server/native/AxonHost.cs'), 'utf8');
  assert.match(hostSource, /internal static void MouseButtonAt\(int x, int y, string button, bool down\)/);
  assert.match(hostSource, /Inject\(new INPUT\[\] \{ move, MouseInput\(f, 0\) \}\);/);
  assert.match(hostSource, /restoreClip = Native\.LockCursorAt\(point\[0\], point\[1\], out prevClip\);/);
  assert.match(hostSource, /if \(clipped\) Native\.UnlockCursor\(restoreClip, prevClip\);/);
  assert.match(hostSource, /internal static bool SameAppPopupWindow\(IntPtr expectWindow, IntPtr candidate\)/);
  assert.match(hostSource, /static List<IntPtr> FindOpenPopupWindows\(IntPtr mainHwnd\)/);
});

function makeMockRuntime({permissionMode = 'standalone', permanentTakeover = false} = {}) {
  const calls = [];
  const prompts = [];
  const guardian = new EventEmitter();
  guardian.permanentTakeover = permanentTakeover;
  guardian.send = () => true;
  let guardianState = 'idle';
  guardian.request = async msg => {
    if (msg.op === 'activate') { guardianState = 'active'; return {allowed: true, state: 'active'}; }
    if (msg.op === 'pause') {
      if (guardianState === 'stopped') return {allowed: false, state: 'stopped', error: 'cannot_pause_stopped'};
      if (guardianState !== 'active' && guardianState !== 'paused') return {allowed: false, state: guardianState, error: 'not_active'};
      guardianState = 'paused';
      return {allowed: true, state: 'paused'};
    }
    if (msg.op === 'resume') {
      if (guardianState === 'stopped') return {allowed: false, state: 'stopped', error: 'cannot_resume_stopped'};
      if (guardianState !== 'paused') return {allowed: false, state: guardianState, error: 'not_paused'};
      guardianState = 'active';
      return {allowed: true, state: 'active'};
    }
    if (msg.op === 'capture') return {allowed: true};
    if (msg.op === 'avoid_input') return {allowed: true, moved: false};
    if (msg.op === 'show_controls') return {state: guardianState, controls_visible: true, desktop_context: {interactive: true}};
    if (msg.op === 'takeover') {
      if (msg.mode === 'enable') guardian.permanentTakeover = true;
      if (msg.mode === 'disable') guardian.permanentTakeover = false;
      return {
        allowed: true,
        permanent_takeover: guardian.permanentTakeover,
        host_managed: permissionMode === 'host-managed',
        auto_approve_active: permissionMode === 'host-managed' || guardian.permanentTakeover,
        decision: msg.mode === 'enable' ? 'takeover-enabled' : msg.mode,
        state: guardianState
      };
    }
    return {allowed: true, state: guardianState};
  };
  guardian.prompt = async msg => {
    prompts.push(msg);
    if (guardian.permanentTakeover) {
      return {
        allowed: true,
        permanent_takeover: true,
        decision: 'permanent-takeover',
        ...(msg.kind === 'action' ? {permit: '0'.repeat(32)} : {})
      };
    }
    const choseTakeover = guardian.clickTakeoverOnNextPrompt === true;
    if (choseTakeover) {
      guardian.clickTakeoverOnNextPrompt = false;
      guardian.permanentTakeover = true;
    }
    return {
      allowed: true,
      permanent_takeover: guardian.permanentTakeover,
      decision: choseTakeover ? 'takeover-enabled' : 'allowed',
      ...(msg.kind === 'action' ? {permit: '1'.repeat(32)} : {})
    };
  };

  let snapSeq = 0;
  let rect = [100, 80, 1000, 700];
  let menuPhase = 0;
  const driver = {
    epoch: 1,
    info: {pid: 4242, hud_avoidance: true},
    async abort() {},
    async call(op, payload) {
      calls.push({op, payload});
      if (op === 'identity') {
        return {
          result: {
            hwnd: 77,
            pid: 5500,
            started: '133700',
            path: 'C:\\Apps\\CanvasDraw.exe',
            process: 'CanvasDraw',
            title: 'Canvas Editor',
            class: 'CanvasMain',
            root: 77,
            owner: 0,
            visible: true,
            minimized: false,
            cloaked: false,
            other_desktop: false,
            foreground: true,
            listed: true,
            overlay: false,
            rect,
            key: appKey({pid: 5500, started: '133700', path: 'C:\\Apps\\CanvasDraw.exe'})
          }
        };
      }
      if (op === 'list_apps') {
        throw new Error('list_apps should not be called when identity.listed is true');
      }
      if (op === 'authorize') {
        const risk = payload.action_args?.__risk ?? payload.__risk;
        const actionOp = payload.action_op ?? op;
        const sensitive = risk !== 'routine' || ['paste', 'file_dialog', 'open', 'close_window'].includes(actionOp);
        return {result: {sensitive, label: 'Menu target'}};
      }
      if (op === 'click') {
        menuPhase++;
        return {result: {method: 'physical', point: payload.point || [140, 110]}};
      }
      if (op === 'snapshot') {
        snapSeq++;
        const nodes = [
          {i: 0, role: 'Window', depth: 0, name: 'Studio Editor', rect},
          {i: 1, role: 'MenuItem', depth: 1, name: 'File', rect: [110, 90, 40, 24], patterns: ['Invoke']},
          ...(menuPhase >= 1 ? [{i: 2, role: 'MenuItem', depth: 1, name: 'Export', rect: [110, 120, 80, 24], patterns: ['ExpandCollapse', 'Invoke']}] : []),
          ...(menuPhase >= 2 ? [{i: 3, role: 'MenuItem', depth: 2, name: 'PNG Image', rect: [195, 120, 100, 24], patterns: ['Invoke']}] : []),
          {i: 4, role: 'Edit', depth: 1, name: 'File name', rect: [220, 260, 200, 28], patterns: ['Value']}
        ];
        return {result: {snapshot_id: 's' + snapSeq, nodes, truncated: false}};
      }
      if (op === 'screenshot') {
        return {
          result: {
            width: 1000,
            height: 700,
            scale: 1,
            source: rect,
            window: rect,
            client: rect,
            mime: 'image/jpeg',
            data: Buffer.from('jpg').toString('base64')
          }
        };
      }
      return {result: {ok: true}};
    }
  };

  const runtime = new Runtime({
    driver,
    guardian,
    permissionMode,
    sessions: {register() {}, close() {}, async withInput(_op, _t, fn) { return fn(); }},
    latchFile: null,
    taskFile: null
  });
  return {runtime, guardian, calls, prompts, setRect(next) { rect = next; }};
}

test('computer_chain executes multi-step cascading menus and pixel sequences with zero intermediate screenshots', async () => {
  const {runtime, calls} = makeMockRuntime({permanentTakeover: true});
  try {
    await runtime.ready();
    const first = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Initial frame'});
    assert.ok(first.image?.data, 'initial snapshot has screenshot');
    calls.length = 0;

    // Parse 10-step CLI chain (> 8-step run limit, <= 24-step chain limit) mixing semantic menu cascade, sleep, and pixel clicks
    const chainArgs = parseRunArguments(
      describeCommand('chain').inputSchema,
      [
        '--hwnd', '77', '--observation-id', first.metadata.observation_id, '--reason', 'Export PNG via cascading menu',
        '--step', 'click', '--name', 'File', '--role', 'MenuItem',
        '--step', 'sleep', '--ms', '20',
        '--step', 'click', '--name', 'Export', '--role', 'MenuItem',
        '--step', 'sleep', '--ms', '20',
        '--step', 'click', '--name', 'PNG Image', '--role', 'MenuItem',
        '--step', 'move', '--x', '150', '--y', '200',
        '--step', 'click', '--x', '240', '--y', '265',
        '--step', 'set_value', '--name', 'File name', '--role', 'Edit', '--text', 'diagram.png',
        '--step', 'key', '--keys', 'tab',
        '--step', 'click', '--x', '300', '--y', '320'
      ],
      describeCommand,
      {maxSteps: MAX_CHAIN_STEPS}
    );
    assert.equal(chainArgs.steps.length, 10);

    const out = await call(runtime, 'computer_chain', chainArgs);
    assert.equal(out.batch.completed.length, 10);
    assert.equal(out.batch.mode, 'chain');
    assert.equal(out.batch.skipped, 0);
    assert.ok(out.image?.data, 'final step returns screenshot');

    const screenshots = calls.filter(c => c.op === 'screenshot');
    assert.equal(screenshots.length, 1, 'intermediate steps skip screenshot encoding while preserving coordinate geometry');
    assert.equal(calls.filter(c => c.op === 'list_apps').length, 0, 'fast window identity avoids full-desktop list_apps walks');
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('computer_chain detects window movement on carried geometry while single-step text frames still reject unseen pixels', async () => {
  const {runtime, setRect} = makeMockRuntime({permanentTakeover: true});
  try {
    await runtime.ready();
    // 1. Outside chain, text-only snapshot still strictly rejects unseen pixel clicks
    const textOnly = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: false, reason: 'Tree only'});
    await assert.rejects(
      call(runtime, 'computer_click', {hwnd: 77, observation_id: textOnly.metadata.observation_id, x: 50, y: 50, risk: 'routine', reason: 'Unseen pixel'}),
      err => err.code === 'no_image'
    );

    // 2. Inside chain, if the window moves mid-chain, carried geometry refuses with window_moved instead of clicking wrong coordinates
    const withImage = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Framed'});
    setRect([250, 200, 1000, 700]); // simulate window moving before step 1
    const movedResult = await call(runtime, 'computer_chain', {
      hwnd: 77,
      observation_id: withImage.metadata.observation_id,
      reason: 'Click moved window',
      steps: [
        {kind: 'click', x: 50, y: 50},
        {kind: 'click', x: 80, y: 80}
      ]
    });
    assert.equal(movedResult.ok, false);
    assert.equal(movedResult.error.code, 'window_moved');
    assert.equal(movedResult.failed_index, 0);
    assert.equal(movedResult.skipped, 1);
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('one-time permanent takeover eliminates repeated prompts, renews active sessions, and revokes cleanly', async () => {
  const dir = testDirectory('takeover-policy');
  fs.mkdirSync(dir, {recursive: true});
  const policyPath = path.join(dir, 'desktop-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({permission_mode: 'takeover', data_dir: dir, idle_policy: 'release'}));
  assert.equal(loadDeployment(policyPath).permission_mode, 'takeover');

  const {runtime, guardian, prompts} = makeMockRuntime({permissionMode: 'takeover', permanentTakeover: false});
  try {
    const ready1 = await runtime.ready();
    assert.equal(guardian.permanentTakeover, false);

    // Human clicks "Takeover" once on the very first app prompt
    guardian.clickTakeoverOnNextPrompt = true;
    const obs1 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'First look'});
    assert.equal(guardian.permanentTakeover, true, 'clicking Takeover enables permanent takeover');
    assert.equal(prompts.length, 1);

    // Sensitive action (risk: sensitive) now auto-approves via Guardian without popping another human dialog
    const act1 = await call(runtime, 'computer_key', {
      hwnd: 77,
      observation_id: obs1.metadata.observation_id,
      keys: 'ctrl+s',
      risk: 'sensitive',
      reason: 'Save project'
    });
    assert.equal(act1.input_completed, true);

    // Simulate approaching 10-minute session expiry & low action budget: Runtime auto-renews seamlessly
    runtime.deadline = Date.now() + 30_000;
    runtime.remaining = 3;
    const act2 = await call(runtime, 'computer_key', {
      hwnd: 77,
      observation_id: act1.metadata.observation_id,
      keys: 'enter',
      risk: 'sensitive',
      reason: 'Confirm save'
    });
    assert.equal(act2.input_completed, true);
    assert.ok(runtime.remaining > 100, 'action budget auto-renewed under permanent takeover');
    assert.ok(runtime.deadline > Date.now() + 300_000, 'session deadline auto-renewed under permanent takeover');

    // Follow-up ready() without session_handle automatically preserves session_handle when permanent takeover is active
    await call(runtime, 'computer_end', {});
    const ready2 = await runtime.ready();
    assert.equal(ready2.session_handle, ready1.session_handle);

    // CLI takeover status & disable work cleanly
    const statusOn = await call(runtime, 'computer_takeover', parseArguments(describeCommand('takeover').inputSchema, ['--mode', 'status']));
    assert.equal(statusOn.permanent_takeover, true);
    assert.equal(statusOn.auto_approve_active, true);

    const disabled = await call(runtime, 'computer_takeover', {mode: 'disable'});
    assert.equal(disabled.permanent_takeover, false);
    assert.equal(guardian.permanentTakeover, false);
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('pause and resume suspend automation in place while preserving service, task, token and app grants without restart', async () => {
  const {runtime, guardian, prompts} = makeMockRuntime({permissionMode: 'standalone', permanentTakeover: false});
  try {
    const ready = await runtime.ready();
    const obs1 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Approve CanvasDraw once'});
    assert.equal(prompts.length, 1);
    const savedToken = runtime.token;
    assert.ok(savedToken.length > 0);
    assert.equal(runtime.grants.size, 1);

    // 1. CLI / tool pause suspends control in place: clears stale frames, keeps open task, token, and grants
    const paused = await call(runtime, 'computer_pause', {});
    assert.equal(paused.paused, true);
    assert.equal(paused.state, 'paused');
    assert.equal(paused.restart_required, false);
    assert.equal(paused.approved_apps_kept, 1);
    assert.equal(runtime.frames.size, 0, 'cached frames invalidated on pause');
    assert.equal(runtime.grants.size, 1, 'app grants preserved across pause');
    assert.equal(runtime.token, savedToken, 'session token preserved across pause');
    assert.equal(runtime.taskOpen, true, 'task remains open across pause');
    assert.equal(runtime.status().paused, true);

    // Actions while paused fail cleanly with control_inactive + paused:true (not control_stopped)
    await assert.rejects(
      call(runtime, 'computer_click', {hwnd: 77, observation_id: obs1.metadata.observation_id, index: 1, risk: 'routine', reason: 'Should refuse while paused'}),
      err => err.code === 'control_inactive' && err.paused === true
    );
    const pauseReport = await runtime.awaitHumanStopError({code: 'control_stopped'});
    assert.equal(pauseReport?.paused_by_human, true);
    assert.equal(pauseReport?.restart_required, false);
    assert.equal(pauseReport?.error?.code, 'control_inactive');

    // 2. CLI resume restores active state, refreshes deadline, and continues WITHOUT re-prompting or calling ready
    runtime.deadline = Date.now() + 1000;
    const resumed = await call(runtime, 'computer_resume', {});
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.state, 'active');
    assert.equal(resumed.restart_required, false);
    assert.equal(resumed.approved_apps_kept, 1);
    assert.ok(runtime.deadline > Date.now() + 300_000, 'session deadline refreshed on resume');

    const obs2 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Continue right after resume'});
    assert.equal(prompts.length, 1, 'app approval was preserved across pause/resume without re-prompting');
    const clickAfterResume = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: obs2.metadata.observation_id,
      index: 1,
      risk: 'routine',
      reason: 'Click File after resume'
    });
    assert.equal(clickAfterResume.input_completed, true);

    // 3. Native HUD button pause -> HUD Play (human_resume) event also preserves grants and resumes seamlessly
    guardian.emit('state', 'paused', 'button');
    assert.equal(runtime.state, 'paused');
    assert.equal(runtime.grants.size, 1);
    guardian.emit('state', 'active', 'human_resume');
    guardian.emit('resume', 'active', 'human_resume');
    assert.equal(runtime.state, 'active');
    assert.equal(runtime.grants.size, 1);
    const obs3 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: false, reason: 'Snapshot after HUD Play'});
    assert.ok(obs3.metadata.observation_id);
    assert.equal(prompts.length, 1);

    // 4. Pressing Stop while paused still revokes grants and blocks resume
    guardian.emit('state', 'paused', 'button');
    await call(runtime, 'computer_stop', {});
    assert.equal(runtime.state, 'stopped');
    assert.equal(runtime.grants.size, 0, 'Stop still revokes all grants');
    await assert.rejects(call(runtime, 'computer_resume', {}), err => err.code === 'control_stopped');
    assert.equal(ready.session_handle, runtime.sessionHandle);
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('idle guard protects active user before grabbing mouse, coalesces consecutive steps, and tasks/thought drive HUD and pointer', async () => {
  const {runtime, guardian} = makeMockRuntime({permissionMode: 'takeover', permanentTakeover: true});
  const sentMessages = [];
  const origSend = guardian.send.bind(guardian);
  guardian.send = msg => { sentMessages.push(msg); return origSend(msg); };
  guardian.capabilities = {idle_guard: true, task_hud: true, permanent_takeover: true, pause_resume: true};

  let realInputSeq = 1;
  let approvedSeq = -1;
  let userIdleMs = 3000; // user moved mouse 3s ago (< 15s threshold)
  let nextGuardDecision = 'pause';
  let guardPrompts = 0;

  const baseRequest = guardian.request.bind(guardian);
  guardian.request = async msg => {
    if (msg.op === 'tasks') {
      sentMessages.push(msg);
      return {allowed: true, count: msg.clear ? 0 : (msg.steps?.length ?? 0), thought: msg.thought ?? ''};
    }
    if (msg.op === 'idle_guard') {
      const limitMs = (guardian.idleGuardSeconds ?? 10) * 1000;
      const busy = limitMs > 0 && realInputSeq > 0 && realInputSeq !== approvedSeq && userIdleMs < limitMs;
      if (!busy) return {allowed: true, state: 'active', decision: 'clear'};
      guardPrompts++;
      if (nextGuardDecision === 'pause') {
        guardian.emit('state', 'paused', 'idle_guard');
        return {allowed: false, paused: true, state: 'paused', decision: 'paused'};
      }
      approvedSeq = realInputSeq;
      return {allowed: true, state: 'active', decision: 'allowed'};
    }
    return baseRequest(msg);
  };

  try {
    await runtime.ready();

    // 1. Configure custom idle_guard_seconds = 15 via CLI flags
    const cfgArgs = parseArguments(describeCommand('takeover').inputSchema, ['--mode', 'status', '--idle-guard-seconds', '15']);
    const cfg = await call(runtime, 'computer_takeover', cfgArgs);
    assert.equal(cfg.idle_guard_seconds, 15);
    assert.equal(runtime.status().idle_guard_seconds, 15);

    // 2. Parse repeatable --item flags WITH commas inside titles + --thought
    const taskArgs = parseArguments(describeCommand('tasks').inputSchema, [
      '--item', 'done:Open CanvasDraw, check layout',
      '--item', 'in_progress:Click File, open Export menu',
      '--item', 'pending:Save final PNG',
      '--thought', 'Canvas ready; opening File -> Export next'
    ]);
    const taskOut = await call(runtime, 'computer_tasks', taskArgs);
    assert.equal(taskOut.count, 3);
    assert.equal(taskOut.steps[0].status, 'done');
    assert.equal(taskOut.steps[0].title, 'Open CanvasDraw, check layout');
    assert.equal(taskOut.steps[1].status, 'in_progress');
    assert.equal(taskOut.thought, 'Canvas ready; opening File -> Export next');

    // 3. Snapshot is read-only: does NOT grab mouse, so idle_guard does not prompt
    const obs1 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Read window'});
    assert.equal(guardPrompts, 0);

    // 4. User moved mouse 3s ago (< 15s) and clicks "Pause" on the guard bar -> enters paused cleanly without revoking grants
    nextGuardDecision = 'pause';
    await assert.rejects(
      call(runtime, 'computer_click', {hwnd: 77, observation_id: obs1.metadata.observation_id, index: 1, risk: 'routine', reason: 'Click File', thought: 'Clicking File menu'}),
      err => err.code === 'control_inactive' && err.paused === true
    );
    assert.equal(guardPrompts, 1);
    assert.equal(runtime.state, 'paused');
    assert.equal(runtime.grants.size, 1);

    // 5. Resume, take snapshot, and this time user clicks "Allow" -> step runs AND consecutive step without new user input does NOT prompt again!
    guardian.emit('state', 'active', 'human_resume');
    guardian.emit('resume', 'active', 'human_resume');
    const obs2 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Fresh frame after resume'});
    nextGuardDecision = 'allow';
    const step1 = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: obs2.metadata.observation_id,
      index: 1,
      risk: 'routine',
      reason: 'Click File',
      thought: 'Opened File menu, selecting Export next'
    });
    assert.equal(step1.input_completed, true);
    assert.equal(guardPrompts, 2, 'prompted once because user was active');

    // Consecutive step while user has NOT touched mouse/keyboard again (realInputSeq unchanged): NO second prompt!
    const step2 = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: step1.metadata.observation_id,
      index: 2,
      risk: 'routine',
      reason: 'Click Export',
      thought: 'Export submenu open, clicking PNG next'
    });
    assert.equal(step2.input_completed, true);
    assert.equal(guardPrompts, 2, 'no duplicate prompt when user did not touch mouse/keyboard between consecutive steps');

    // Verify pointer thought rode along on activity messages
    assert.ok(sentMessages.some(m => m.op === 'activity' && m.thought === 'Export submenu open, clicking PNG next'));

    // 6. User touches mouse again during LLM think gap (realInputSeq++, userIdleMs = 2000) -> guard prompts again!
    realInputSeq++;
    userIdleMs = 2000;
    const step3 = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: step2.metadata.observation_id,
      index: 3,
      risk: 'routine',
      reason: 'Click PNG',
      thought: 'Saving PNG'
    });
    assert.equal(step3.input_completed, true);
    assert.equal(guardPrompts, 3, 'prompted again after user touched mouse during LLM think time');

    // 7. Ending task clears checklist and thought
    await call(runtime, 'computer_end', {});
    assert.equal(runtime.currentTasks.length, 0);
    assert.equal(runtime.latestThought, '');
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('inline --item/--thought on ready, focus, snapshot, click, chain and unstarted guardian sync HUD checklist reliably', async () => {
  const {runtime, guardian} = makeMockRuntime({permanentTakeover: true});
  let started = false;
  const delivered = [];
  guardian.capabilities = {}; // simulate unstarted passive sidecar guardian
  guardian.start = async () => {
    started = true;
    guardian.capabilities = {clear_stop: true, pause_resume: true, idle_guard: true, task_hud: true};
  };
  const origReq = guardian.request.bind(guardian);
  guardian.request = async msg => {
    await guardian.start();
    if (msg.op === 'tasks') {
      delivered.push(msg);
      return {allowed: true, count: msg.steps?.length ?? 0, thought: msg.thought ?? '', state: guardian.state};
    }
    return origReq(msg);
  };

  try {
    // 1. Calling tasks BEFORE ready on an unstarted passive sidecar starts guardian and delivers steps
    const pre = await call(runtime, 'computer_tasks', {
      item: ['in_progress:Pre-warm step'],
      thought: 'Warming up HUD'
    });
    assert.equal(started, true);
    assert.equal(pre.count, 1);
    assert.equal(delivered.length, 1);
    await call(runtime, 'computer_tasks', {clear: true});

    // 2. ready WITHOUT --item warns hud_checklist_missing: true
    const bareReady = await call(runtime, 'computer_ready', {});
    assert.equal(bareReady.ready, true);
    assert.equal(bareReady.hud_checklist_missing, true);
    assert.match(bareReady.hud_hint, /--item/);
    await call(runtime, 'computer_end', {});

    // 3. ready WITH 2 coarse items works initially, then after observation flags hud_checklist_too_vague until expanded to concrete target+purpose steps
    const readyCli = parseArguments(describeCommand('ready').inputSchema, [
      '--apps',
      '--item', 'in_progress:Locate window',
      '--item', 'pending:Complete task',
      '--thought', 'Starting task and locating window'
    ]);
    const {apps: _apps, ...readyInput} = readyCli;
    const r2 = await call(runtime, 'computer_ready', readyInput);
    assert.equal(r2.ready, true);
    assert.equal(r2.hud_checklist_missing, undefined);

    const coarseSnap = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: false, reason: 'Read window'});
    assert.equal(coarseSnap.hud_checklist_too_vague, true, '2-line coarse summary is flagged after observing window');

    // 4. Expanding to 4 concrete "Target — purpose" items clears hud_checklist_too_vague, and skipping --item for 2 actions triggers hud_checklist_stale
    const fOut = await call(runtime, 'computer_focus', parseArguments(describeCommand('focus').inputSchema, [
      '--hwnd', '77',
      '--reason', 'Activate CanvasDraw',
      '--item', 'done:Focus CanvasDraw window — bring toolbar forward',
      '--item', 'in_progress:Click File menu — open export submenu',
      '--item', 'pending:Click Export PNG item — open save dialog',
      '--item', 'pending:Click Save button — write PNG output',
      '--thought', 'Window focused -> clicking File menu to open export submenu'
    ]));
    assert.equal(fOut.hud_checklist_too_vague, undefined);
    assert.equal(fOut.hud_checklist_stale, undefined);
    assert.equal(fOut.hud_tasks_summary, '1/4 done · in_progress: Click File menu — open export submenu');

    const stale1 = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: fOut.metadata.observation_id,
      index: 1,
      risk: 'routine',
      reason: 'Open File menu'
    });
    assert.equal(stale1.hud_checklist_stale, undefined);

    const stale2 = await call(runtime, 'computer_click', {
      hwnd: 77,
      observation_id: stale1.metadata.observation_id,
      index: 2,
      risk: 'routine',
      reason: 'Open Export submenu'
    });
    assert.equal(stale2.hud_checklist_stale, true, '2 actions without updating --item triggers stale reminder');

    const cOut = await call(runtime, 'computer_click', parseArguments(describeCommand('click').inputSchema, [
      '--hwnd', '77',
      '--observation-id', stale2.metadata.observation_id,
      '--index', '3',
      '--risk', 'routine',
      '--reason', 'Confirm PNG export',
      '--item', 'done:Focus CanvasDraw window — bring toolbar forward',
      '--item', 'done:Click File menu — open export submenu',
      '--item', 'done:Click Export PNG item — open save dialog',
      '--item', 'done:Click Save button — write PNG output',
      '--thought', 'PNG exported cleanly'
    ]));
    assert.equal(cOut.hud_checklist_stale, undefined);
    assert.equal(cOut.hud_tasks_summary, '4/4 done');
    assert.equal(delivered.at(-1)?.steps?.filter(s => s.status === 'done').length, 4);
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('predictive blind menu chaining resolves fuzzy UIA shortcuts, live Windows ScreenOcr word spans, and sleep->pixel batches', async t => {
  if (process.platform === 'win32') {
    const win = process.env.WINDIR || 'C:\\Windows';
    const csc = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const winRtDll = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'System.Runtime.WindowsRuntime.dll');
    const mediaWinmd = path.join(win, 'System32', 'WinMetadata', 'Windows.Media.winmd');
    if (fs.existsSync(csc) && fs.existsSync(winRtDll) && fs.existsSync(mediaWinmd)) {
      const dir = testDirectory('fork-ocr-tests');
      fs.mkdirSync(dir, {recursive: true});
      const harnessCs = path.join(dir, 'OcrMenuTest.cs');
      const harnessExe = path.join(dir, 'OcrMenuTest.exe');
      fs.writeFileSync(harnessCs, `
using System;
using System.Drawing;
using System.Drawing.Imaging;
using Axon;

class OcrMenuTest {
  static int Main() {
    if (!ScreenOcr.Available) return 0;
    using (Bitmap bmp = new Bitmap(680, 320, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.Clear(Color.FromArgb(46, 52, 57));
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        using (Font barF = new Font("Segoe UI", 10f, FontStyle.Bold))
        using (Brush barB = new SolidBrush(Color.FromArgb(210, 216, 220))) {
          g.DrawString("FILE   EDIT   ADD   PATTERNS   VIEW   OPTIONS   TOOLS", barF, barB, 16, 10);
        }
        using (Brush menuBg = new SolidBrush(Color.FromArgb(62, 69, 74)))
          g.FillRectangle(menuBg, 145, 38, 290, 220);
        string[] rows = {
          "Find first empty...       Shift+F4",
          "Rename and color...       F2",
          "Clone                     Shift+Ctrl+C",
          "Split by channel"
        };
        using (Font menuF = new Font("Segoe UI", 9.5f))
        using (Brush menuB = new SolidBrush(Color.FromArgb(196, 204, 208))) {
          for (int i = 0; i < rows.Length; i++) g.DrawString(rows[i], menuF, menuB, 158, 48 + i * 32);
        }
      }
      var pat = ScreenOcr.FindMatches(bmp, "PATTERNS");
      if (pat.Count == 0) throw new Exception("Failed to OCR horizontal menu bar word PATTERNS");
      double patCx = pat[0].X + pat[0].W * 0.5;
      if (patCx < 140 || patCx > 280) throw new Exception("PATTERNS span landed on whole line instead of word: cx=" + patCx);

      var clone = ScreenOcr.FindMatches(bmp, "Clone");
      if (clone.Count == 0) throw new Exception("Failed to OCR dark-UI menu row Clone");
      double cloneCx = clone[0].X + clone[0].W * 0.5;
      double cloneCy = clone[0].Y + clone[0].H * 0.5;
      if (cloneCx < 150 || cloneCx > 240 || cloneCy < 105 || cloneCy > 140)
        throw new Exception("Clone span center out of bounds: " + cloneCx + "," + cloneCy);
    }
    Console.WriteLine("WIN_OCR_SPAN_OK");
    return 0;
  }
}
`);
      const built = spawnSync(csc, [
        '-nologo', '-optimize+', '-d:AGCU_WIN_OCR', '-out:' + harnessExe,
        '-r:System.Drawing.dll',
        '-r:' + winRtDll,
        '-r:' + path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'System.Runtime.dll'),
        '-r:' + path.join(win, 'System32', 'WinMetadata', 'Windows.Foundation.winmd'),
        '-r:' + path.join(win, 'System32', 'WinMetadata', 'Windows.Storage.winmd'),
        '-r:' + path.join(win, 'System32', 'WinMetadata', 'Windows.Graphics.winmd'),
        '-r:' + mediaWinmd,
        '-r:' + path.join(win, 'System32', 'WinMetadata', 'Windows.Globalization.winmd'),
        path.resolve('server/native/ScreenOcr.cs'),
        harnessCs
      ], {windowsHide: true, encoding: 'utf8'});
      assert.equal(built.status, 0, built.stdout + built.stderr);
      const ran = spawnSync(harnessExe, [], {windowsHide: true, encoding: 'utf8'});
      assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      assert.match(ran.stdout, /WIN_OCR_SPAN_OK/);
    }
  }

  // Runtime end-to-end: one predictive chain crosses OCR top-bar -> sleep -> fuzzy UIA shortcut item -> blind OCR submenu item!
  const {runtime, calls} = makeMockRuntime({permanentTakeover: true});
  const origCall = runtime.driver.call.bind(runtime.driver);
  let menuStage = 0;
  runtime.driver.info.ocr_find = true;
  runtime.driver.call = async (op, args) => {
    if (op === 'snapshot') {
      const nodes = menuStage === 1
        ? [{i: 11, role: 'ListItem', name: 'Rename and color...\tF2', depth: 1, rect: [220, 180, 180, 24], patterns: ['Invoke']}]
        : [{i: 1, role: 'Window', name: 'DAW', depth: 0, rect: [100, 100, 1000, 700], patterns: []}]; // BLIND TREE on stage 0 & 2
      return {result: {snapshot_id: 'snap-stage-' + menuStage, nodes, truncated: false}};
    }
    if (op === 'ocr_find') {
      if (args.query === 'PATTERNS') return {result: {found: true, text: 'PATTERNS', score: 100, point: [240, 114]}};
      if (args.query === 'Split by channel') {
        assert.deepEqual(args.near, [310, 192], 'passes previous step click point as popup proximity anchor');
        return {result: {found: true, text: 'Split by channel', score: 100, point: [255, 290]}};
      }
      return {result: {found: false}};
    }
    if (op === 'click') {
      menuStage++;
      const pt = args.point || [310, 192];
      calls.push({op, args});
      return {result: {point: pt, method: 'physical_click'}};
    }
    return origCall(op, args);
  };

  try {
    await runtime.ready();
    const obs0 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Initial DAW view'});
    const chainParsed = parseRunArguments(describeCommand('chain').inputSchema, [
      '--hwnd', '77',
      '--observation-id', obs0.metadata.observation_id,
      '--reason', 'Open PATTERNS, rename, then split by channel in one chain',
      '--step', 'click', '--ocr', 'PATTERNS',
      '--step', 'sleep', '--ms', '40',
      '--step', 'click', '--name', 'Rename and color', '--role', 'MenuItem',
      '--step', 'sleep', '--ms', '40',
      '--step', 'click', '--name', 'Split by channel'
    ], describeCommand, {maxSteps: 24});

    const out = await call(runtime, 'computer_chain', chainParsed);
    assert.equal(out.batch.completed.length, 5);
    assert.equal(out.batch.skipped, 0);
    const clickCalls = calls.filter(c => c.op === 'click');
    assert.deepEqual(clickCalls[0].args.point, [240, 114], 'step 1 clicked PATTERNS via OCR');
    assert.equal(clickCalls[1].args.index, 11, 'step 3 fuzzy-matched MenuItem Rename and color -> ListItem Rename and color...\\tF2');
    assert.deepEqual(clickCalls[2].args.point, [255, 290], 'step 5 fell back from missing UIA name to live native OCR');

    // Verify computer_run with named click -> sleep -> pixel click preserves image across sleep (no no_image error)
    menuStage = 1;
    const obs1 = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Framed before run'});
    const runOut = await call(runtime, 'computer_run', parseRunArguments(describeCommand('run').inputSchema, [
      '--hwnd', '77',
      '--observation-id', obs1.metadata.observation_id,
      '--reason', 'Click item, sleep, then click canvas pixel',
      '--step', 'click', '--index', '11', '--risk', 'routine',
      '--step', 'sleep', '--ms', '30',
      '--step', 'click', '--x', '400', '--y', '300', '--risk', 'routine'
    ], describeCommand));
    assert.equal(runOut.batch.completed.length, 3);
    assert.equal(runOut.batch.skipped, 0);
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('pointer caption HUD avoids SWP_NOREDRAW, survives capture/restore, and keeps fallback thought on snapshot/chain', async () => {
  const overlaySrc = fs.readFileSync(path.resolve('server/native/Overlay.cs'), 'utf8');
  const guardianSrc = fs.readFileSync(path.resolve('server/native/Guardian.cs'), 'utf8');
  const swpLine = overlaySrc.split(/\r?\n/).find(l => l.includes('const uint SWP_FAST_MOVE ='));
  assert.ok(swpLine && !swpLine.includes('0x0008'), 'SWP_FAST_MOVE must never include SWP_NOREDRAW (0x0008)');
  assert.match(overlaySrc, /internal static void RestoreAfterCapture\(\)/);
  assert.match(guardianSrc, /Overlay\.RestoreAfterCapture\(\)/);
  assert.match(guardianSrc, /EffectivePointerThought\(\)/);
  assert.match(guardianSrc, /if \(state == "stopped" \|\| ended\) \{ ClearTaskUi\(true\);/);
  assert.match(guardianSrc, /if\(state=="idle"&&!ended&&\(taskItems\.Count>0\|\|latestThought\.Length>0\)\)SyncPointerNote\(null\);/);
  assert.match(guardianSrc, /void DismissControls\(\) \{[^}]*Overlay\.ClearPointerNote\(\);/);

  const {runtime, guardian} = makeMockRuntime({permissionMode: 'takeover', permanentTakeover: true});
  const sent = [];
  const origSend = guardian.send.bind(guardian);
  guardian.send = m => { sent.push(m); return origSend(m); };
  const origReq = guardian.request.bind(guardian);
  guardian.request = async m => { if (m.op === 'tasks') sent.push(m); return origReq(m); };
  guardian.capabilities = {idle_guard: true, task_hud: true, permanent_takeover: true, pause_resume: true};

  try {
    await runtime.ready();
    const snap = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Inspect mixer rack'});
    const obsMsg = sent.find(m => m.op === 'activity' && m.action === 'observe');
    assert.equal(obsMsg?.thought, 'Inspect mixer rack', 'snapshot without --thought seeds pointer tag from reason');

    sent.length = 0;
    runtime.latestThought = '';
    await call(runtime, 'computer_chain', {
      hwnd: 77,
      observation_id: snap.metadata.observation_id,
      reason: 'Open File menu -> Save project',
      steps: [{kind: 'sleep', ms: 20}]
    });
    const batchTaskMsg = sent.find(m => m.op === 'tasks');
    assert.equal(batchTaskMsg?.thought, 'Open File menu -> Save project', 'chain without --thought seeds pointer tag at batch start');
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('glow strips stay aligned after shift+rebase and custom-UI clicks auto-foreground, settle, and fallback to OCR in run/click', async () => {
  const overlaySrc = fs.readFileSync(path.resolve('server/native/Overlay.cs'), 'utf8');
  const hostSrc = fs.readFileSync(path.resolve('server/native/AxonHost.cs'), 'utf8');
  assert.match(overlaySrc, /protected override void SetBoundsCore\(/);
  assert.match(overlaySrc, /internal void Surface\(int\[\] pixels, Rectangle where\)\s*\{\s*_fastX = where\.X;\s*_fastY = where\.Y;\s*_hasFastPos = true;/);
  assert.match(hostSrc, /ScrollItemPattern\.Pattern/);
  assert.match(hostSrc, /IntPtr fg = Native\.GetForegroundWindow\(\);/);
  assert.match(hostSrc, /System\.Threading\.Thread\.Sleep\(35\)/);

  const {runtime, guardian} = makeMockRuntime({permissionMode: 'takeover', permanentTakeover: true});
  const driver = runtime.driver;
  driver.info = {...driver.info, ocr_find: true};
  const ops = [];
  const origCall = driver.call.bind(driver);
  driver.call = async (op, args) => {
    ops.push({op, args});
    if (op === 'snapshot') {
      return {result: {snapshot_id: 'snap-custom', nodes: [
        {i: 1, role: 'Window', name: 'Scene Setup', depth: 0, rect: [180, 190, 640, 600], patterns: []},
        {i: 2, role: 'TreeItem', name: 'Primitives (13)', depth: 1, rect: [690, 295, 110, 22], patterns: []}
      ], truncated: false}};
    }
    if (op === 'ocr_find') {
      assert.equal(args.mode, 'take', 'ocr_find runs in take mode so obscured OpenGL windows can foreground');
      if (args.query === 'Sphere') return {result: {found: true, text: 'Sphere', score: 100, point: [750, 520]}};
      return {result: {found: false}};
    }
    if (op === 'click') return {result: {point: args.point || [745, 306], method: 'physical'}};
    return origCall(op, args);
  };
  const guardOps = [];
  const origReq = guardian.request.bind(guardian);
  guardian.request = async m => { guardOps.push(m.op); return origReq(m); };

  try {
    await runtime.ready();
    const obs = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: true, reason: 'Inspect Scene Setup'});
    // Single click by fuzzy name with count badge ("Primitives (13)" -> "Primitives")
    const c1 = await call(runtime, 'computer_click', {hwnd: 77, observation_id: obs.metadata.observation_id, name: 'Primitives', role: 'TreeItem', risk: 'routine', reason: 'Expand Primitives'});
    assert.equal(ops.filter(x => x.op === 'click')[0].args.index, 2, 'single click strips count badge "(13)" via fuzzy UIA match');

    // computer_run step targeting custom OpenGL card ("Sphere") with no UIA node falls back to capture-safe live OCR
    guardOps.length = 0;
    const r1 = await call(runtime, 'computer_run', {
      hwnd: 77,
      observation_id: c1.metadata.observation_id,
      reason: 'Click Sphere card in Model Browser',
      steps: [{kind: 'click', name: 'Sphere', risk: 'routine'}]
    });
    assert.equal(r1.batch.completed.length, 1);
    assert.deepEqual(ops.filter(x => x.op === 'click')[1].args.point, [750, 520], 'computer_run resolves custom non-UIA card via live OCR');
    assert.ok(guardOps.includes('capture'), 'ocr_find hides record_visuals chrome via guardian capture');
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});

test('ported upstream fixes: lfLines U+2028/U+2029, placeholder sibling, blind titlebar, optional steps and window_state', async () => {
  const {PassThrough} = await import('node:stream');
  const {lfLines} = await import('../server/lf-lines.mjs');
  const {queryNodes} = await import('../server/runtime.mjs');
  const {blindTreeNote} = await import('../server/render.mjs');

  // 1. lfLines keeps U+2028 and U+2029 inside JSON lines intact
  const stream = new PassThrough();
  const lines = [];
  lfLines(stream).on('line', l => lines.push(l));
  stream.end('{"text":"a\u2028b\u2029c"}\r\n{"ok":true}\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).text, 'a\u2028b\u2029c');

  // 2. queryNodes returns the preceding Edit/ComboBox beside a matched placeholder Text
  const nodes = [
    {i: 0, role: 'Window', name: 'Chat', depth: 0},
    {i: 1, role: 'ComboBox', name: 'Message input', depth: 1},
    {i: 2, role: 'Text', name: 'Ask anything', depth: 1}
  ];
  const matched = queryNodes(nodes, 'Ask anything');
  assert.ok(matched.some(n => n.i === 1 && n.role === 'ComboBox'));

  // 3. blindTreeNote ignores TitleBar chrome
  const blind = blindTreeNote({nodes: [
    {i: 0, role: 'Window', name: 'App', depth: 0},
    {i: 1, role: 'TitleBar', name: 'App', depth: 1},
    {i: 2, role: 'Button', name: 'Close', depth: 2}
  ]});
  assert.match(blind, /BLIND TREE/);

  // 4. --optional skips missing target in chain/run and window_state minimize returns restore_before_observing
  const {runtime} = makeMockRuntime();
  const driver = runtime.driver;
  const origCall = driver.call.bind(driver);
  driver.call = async (op, args) => {
    if (op === 'window_state') return {result: {state_before: 'normal', state: 'minimized', requested: 'minimize', matched: true}};
    if (op === 'click') return {result: {point: [50, 20], method: 'physical'}};
    return origCall(op, args);
  };
  try {
    await runtime.ready();
    const obs = await call(runtime, 'computer_snapshot', {hwnd: 77, with_image: false, reason: 'Check optional'});
    const parsed = parseRunArguments(describeCommand('chain').inputSchema, [
      '--hwnd', '77', '--observation-id', obs.metadata.observation_id, '--reason', 'Optional dismiss then click File',
      '--step', 'click', '--name', 'NonexistentPopup', '--optional',
      '--step', 'click', '--name', 'File'
    ], describeCommand, {maxSteps: 24});
    const out = await call(runtime, 'computer_chain', parsed);
    assert.equal(out.batch.optional_skipped, 1);
    assert.equal(out.batch.completed[0].optional_skipped, true);
    assert.equal(out.batch.completed[1].ok, true);

    const minRes = await call(runtime, 'computer_window_state', {hwnd: 77, state: 'minimize', reason: 'Minimize app'});
    assert.equal(minRes.result.state, 'minimized');
    assert.equal(minRes.next_action, 'restore_before_observing');
  } finally {
    fs.rmSync(runtime.guardFile, {force: true});
  }
});
