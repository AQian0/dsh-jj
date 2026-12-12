/**
 * V1 regression (task-11): the guard must resolve the **session** working
 * directory through the real `WorkingDirectoryService`.
 *
 * Production shape: the guard entry receives the live Cordis context, so
 * `host.workingDirectory` is the real service, which is keyed by a **Session**
 * (its projection state needs `session.snapshotEvents`), while the tool execution
 * carries a live **Agent** whose session lives at `agent.session`.
 *
 * These tests build the real services (no doubles) and then check both failure
 * directions the 2026-10 verification reported:
 * (a) session in a plain Git repository + host startup directory in a jj repo
 *     must be allowed (was a false positive), and
 * (b) session in a jj repository + host startup directory elsewhere must be
 *     refused (was a silent miss).
 */
import { test } from 'vite-plus/test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { ArraySessionData, SessionDataService, type SessionData } from '@deepseek-ai/dsh-session-data';
import SessionProjectionService from '@deepseek-ai/dsh-session-projection';
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory';
import type { JjPluginConfig } from '../src/config.ts';
import { installGitConfusionGuard } from '../src/guard.ts';
import type { GitConfusionGuardHandle } from '../src/guard.ts';
import { createGuardContext, initGit, initJjColocated, makeFixture } from './helpers/fixtures.ts';
import type { GuardHarness } from './helpers/fixtures.ts';

/** Structural slice of the real working-directory service these tests exercise. */
interface WorkingDirectoryLike {
  /** Resolve the committed directory for a Session key (the real service is keyed by Session). */
  get(session: unknown): string;
}

/** Minimal in-memory `SessionDataService` for constructing the real projection stack in tests. */
class MemorySessionDataService extends SessionDataService {
  protected override async createData(
    header: ConstructorParameters<typeof ArraySessionData>[0]['header'],
  ): Promise<SessionData> {
    return new ArraySessionData({ header, events: [], inheritedEventCount: 0 } as never, this);
  }

  override async open(): Promise<never> {
    throw new Error('MemorySessionDataService.open is not implemented in guard-cwd tests');
  }
}

/** Faithful minimal live Session shape (`SessionDataService` reads `readonlyView()`). */
interface FakeSession {
  readonly id: string;
  readonly header: { readonly cwd: string };
  readonly inheritedEventCount: number;
  readonly seq: number;
  readonly snapshotEvents: () => readonly unknown[];
  readonly eventAt: () => undefined;
  readonly readonlyView: () => unknown;
}

/** Build the real working-directory stack the way DSH 0.3.0 does. */
async function realWorkingDirectory(defaultDirectory: string): Promise<{
  readonly workingDirectory: WorkingDirectoryLike;
  readonly createSession: (cwd: string) => Promise<FakeSession>;
  readonly dispose: () => Promise<void>;
}> {
  const ctx = new Context();
  ctx.provide('fs');
  ctx.set('fs', {
    resolve: async (path: string) => path,
    stat: async () => undefined,
    processPath: (path: string) => path,
  });
  const dataFiber = ctx.plugin(MemorySessionDataService);
  await dataFiber;
  const projFiber = ctx.plugin(SessionProjectionService);
  await projFiber;
  const wdFiber = ctx.plugin(WorkingDirectoryService, { defaultDirectory });
  await wdFiber;
  const workingDirectory = ctx.get('workingDirectory') as WorkingDirectoryLike;
  assert.ok(workingDirectory !== undefined, 'WorkingDirectoryService must activate once fs and sessionData are ready');
  const sessionData = ctx.get('sessionData') as SessionDataService;
  const createSession = async (cwd: string): Promise<FakeSession> => {
    const data = await sessionData.create('v1-session' as never, { cwd });
    return {
      id: 'v1-session',
      header: { cwd },
      inheritedEventCount: 0,
      seq: 0,
      snapshotEvents: () => [],
      eventAt: () => undefined,
      readonlyView: () => data.readonlyView(),
    };
  };
  return {
    workingDirectory,
    createSession,
    dispose: async () => {
      await wdFiber.dispose();
      await projFiber.dispose();
      await dataFiber.dispose();
    },
  };
}

function detachedFakeSession(cwd: string): FakeSession {
  return {
    id: 'v1-session',
    header: { cwd },
    inheritedEventCount: 0,
    seq: 0,
    snapshotEvents: () => [],
    eventAt: () => undefined,
    readonlyView: () => ({}),
  };
}

/** Live Agent shape: it carries the session but is not itself a Session key. */
interface FakeAgent {
  readonly id: string;
  readonly session: FakeSession;
}

function fakeAgent(session: FakeSession): FakeAgent {
  return { id: session.id, session };
}

function guardWithRealCwdResolver(
  harness: GuardHarness,
  workingDirectory: WorkingDirectoryLike,
  config: JjPluginConfig = {},
): GitConfusionGuardHandle {
  return installGitConfusionGuard(
    { tools: harness.ctx.tools, workingDirectory, emit: harness.ctx.emit, logger: harness.ctx.logger },
    config,
  );
}

test('V1(a): session in a plain Git repo is allowed even when the host started in a jj repo', async (t) => {
  const fx = makeFixture(t, 'dsh-jj-v1a');
  const hostStartup = await initJjColocated(fx.run, fx.path('host-jj'));
  const sessionRepo = await initGit(fx.run, fx.path('session-git'));

  const stack = await realWorkingDirectory(hostStartup);
  t.onTestFinished(() => stack.dispose());
  const session = await stack.createSession(sessionRepo);
  const agent = fakeAgent(session);
  assert.equal(stack.workingDirectory.get(session), sessionRepo, 'the real service resolves the session key');

  const harness = createGuardContext();
  guardWithRealCwdResolver(harness, stack.workingDirectory, {});
  const execution = {
    name: 'bash',
    callId: 'v1a',
    arguments: { command: 'git commit -m x' },
    agent,
    signal: new AbortController().signal,
  };
  assert.equal(harness.runGuard(execution), undefined, 'a Git commit inside a plain Git session must not be blocked');
});

test('V1(b): session in a jj workspace is refused even when the host started elsewhere', async (t) => {
  const fx = makeFixture(t, 'dsh-jj-v1b');
  const sessionRepo = await initJjColocated(fx.run, fx.path('session-jj'));
  const plainStartup = fx.path('plain-startup');

  const stack = await realWorkingDirectory(plainStartup);
  t.onTestFinished(() => stack.dispose());
  const session = await stack.createSession(sessionRepo);
  const agent = fakeAgent(session);

  const harness = createGuardContext();
  guardWithRealCwdResolver(harness, stack.workingDirectory, { guardMutatingGit: 'deny' });
  const execution = {
    name: 'bash',
    callId: 'v1b',
    arguments: { command: 'git commit -m x' },
    agent,
    signal: new AbortController().signal,
  };
  const reason = harness.runGuard(execution);
  assert.ok(typeof reason === 'string', 'a Git commit inside a jj session must be blocked');
  assert.match(reason, /^Blocked: `git commit`/);
  assert.ok(reason.includes(sessionRepo), `the refusal must name the session workspace, got: ${reason.split('\n')[0]}`);
});

test('V1(c): without an agent the guard falls back to defaultCwd, not the host directory', async (t) => {
  const fx = makeFixture(t, 'dsh-jj-v1c');
  const jjRepo = await initJjColocated(fx.run, fx.path('jj'));
  const otherRepo = await initGit(fx.run, fx.path('git'));
  const harness = createGuardContext();
  const stack = await realWorkingDirectory(otherRepo);
  t.onTestFinished(() => stack.dispose());
  guardWithRealCwdResolver(harness, stack.workingDirectory, { defaultCwd: jjRepo, guardMutatingGit: 'deny' });
  const reason = harness.runGuard({ name: 'bash', arguments: { command: 'git commit -m x' } });
  assert.ok(typeof reason === 'string');
  assert.ok(reason.includes(jjRepo), 'the configured defaultCwd is used');
});

test('V1(d) §5.10: a broken working-directory resolution degrades to fail-open with a one-time diagnostic', async (t) => {
  const fx = makeFixture(t, 'dsh-jj-v1d');
  const jjRepo = await initJjColocated(fx.run, fx.path('jj'));
  const harness = createGuardContext();
  const broken: WorkingDirectoryLike = {
    get: () => {
      throw new TypeError('session.snapshotEvents is not a function');
    },
  };
  guardWithRealCwdResolver(harness, broken, { defaultCwd: jjRepo });
  const execution = {
    name: 'bash',
    callId: 'v1d',
    arguments: { command: 'git commit -m x' },
    agent: fakeAgent(detachedFakeSession(jjRepo)),
    signal: new AbortController().signal,
  };
  assert.equal(harness.runGuard(execution), undefined, 'a degraded cwd resolution allows the call (fail-open)');
  const diagnostics = harness.events.filter((entry) => entry.event === 'jj/guard-degraded');
  assert.equal(diagnostics.length, 1, 'the failure is diagnosed once, not swallowed silently');
  assert.match(diagnostics[0]?.payload?.message ?? '', /could not resolve the session working directory/);
  assert.equal(harness.logged.length, 1, 'the logger also receives the warning');
  harness.runGuard(execution);
  assert.equal(
    harness.events.filter((entry) => entry.event === 'jj/guard-degraded').length,
    1,
    'the diagnostic is one-time',
  );
});

test('V1(e) §5.10: a host without a workingDirectory service degrades the same way', async (t) => {
  const fx = makeFixture(t, 'dsh-jj-v1e');
  const jjRepo = await initJjColocated(fx.run, fx.path('jj'));
  const harness = createGuardContext();
  installGitConfusionGuard(
    { tools: harness.ctx.tools, emit: harness.ctx.emit, logger: harness.ctx.logger },
    { config: {} },
  );
  const execution = {
    name: 'bash',
    callId: 'v1e',
    arguments: { command: 'git commit -m x' },
    agent: fakeAgent(detachedFakeSession(jjRepo)),
    signal: new AbortController().signal,
  };
  assert.equal(harness.runGuard(execution), undefined, 'no workingDirectory service ⇒ fail-open');
  assert.equal(harness.events.filter((entry) => entry.event === 'jj/guard-degraded').length, 1);
});
