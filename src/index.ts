/**
 * dsh-jj runtime entry (`dsh-jj` bundle row).
 *
 * The base layer owns repository detection and the `ctx.jj` service (`name: 'jj'`).
 * The `jj_*` tools and the git-confusion guard are separate bundle rows
 * (`dsh-jj/tools`, `dsh-jj/guard`) that consume the service. `apply` therefore does
 * not install the guard: a profile that wants protection must load the
 * `dsh-jj/guard` row (the shipped `cordis.patch.yml` always does).
 * {@link assembleBaseLayer} is exported for tests/embedders that assemble the guard
 * around a bare context without Cordis; production loads use the guard row.
 *
 * @module dsh-jj
 */

import { statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { VcsKind } from './types.ts';
// Type-only: loads the `@deepseek-ai/dsh-tools` module augmentation that adds `ctx.tools`.
import type {} from '@deepseek-ai/dsh-tools';
import {
  assertScopedConfig,
  assertServiceableConfig,
  configSchemaFor,
  resolveConfig,
  type JjPluginConfig,
} from './config.ts';
import {
  installGitConfusionGuard,
  type GitConfusionGuardHandle,
  type GuardServiceLike,
  type ToolGuardHost,
} from './guard.ts';
import type { JjLiveSession } from './multi-session.ts';
import { sniffVcsSync } from './detect.ts';
import { canonicalWorkspacePath, isRemoteOnlySession } from './policies.ts';
import { readSessionHeartbeats, removeSessionHeartbeat, writeSessionHeartbeat } from './session-heartbeat.ts';
import { registerJjPanelRoutes, type JjPanelLiveSession, type JjPanelRouteHost } from './panel-host.ts';
import { installJjPromptContext } from './prompt-context.ts';
import { JjService } from './service.ts';

/** The subset of a cached `ctx.jj` descriptor the heartbeat needs. */
interface JjPeekedDescriptorLike {
  readonly kind: string;
  readonly root: string;
  readonly workspaceName?: string;
  readonly jjRepoPath?: string;
}

/** Cordis plugin name (bare package name so a bundle row can resolve it). */
export const name = 'jj';

/** Services required before `apply` runs (the tools layer adds `tools`-dependent work). */
export const inject = ['subprocess', 'workingDirectory'] as const;

/**
 * Configuration schema of the runtime row.
 *
 * Every bundle row exports its own scoped schema ({@link configSchemaFor}); this is the
 * runtime row's projection of the union, so a profile editor shows exactly the keys
 * this row reads.
 */
export const Config = configSchemaFor('runtime');
export type { JjPluginConfig };

/**
 * Build the guard host view from a live Cordis context (keeps the `tools.guard`
 * check real).
 *
 * Returns `undefined` when this profile did not mount a tool registry: reading an
 * unavailable service through the Cordis proxy can throw, and a profile that only
 * installs `dsh-jj` must still boot. The caller then installs no guard instead of
 * failing the profile.
 */
function guardHostFrom(ctx: Context): ToolGuardHost | undefined {
  let tools: unknown;
  try {
    tools = (ctx as unknown as { tools?: unknown }).tools;
  } catch {
    tools = undefined;
  }
  if (typeof (tools as { guard?: unknown } | undefined)?.guard !== 'function') return undefined;
  const view = ctx as unknown as {
    on?: (...args: unknown[]) => unknown;
    logger?: unknown;
    emit?: unknown;
    workingDirectory?: unknown;
  };
  const rawOn = view.on;
  return {
    tools: tools as ToolGuardHost['tools'],
    ...(typeof rawOn === 'function'
      ? {
          on: (event: string, listener: (...args: unknown[]) => unknown) => rawOn.call(ctx, event, listener),
        }
      : {}),
    ...(view.logger !== undefined ? { logger: view.logger } : {}),
    ...(view.emit !== undefined ? { emit: view.emit } : {}),
    ...(view.workingDirectory !== undefined ? { workingDirectory: view.workingDirectory } : {}),
  };
}

/** Best-effort warning when the guard cannot be installed. */
function warnMissingTools(ctx: Context): void {
  try {
    const logger = (ctx as unknown as { logger?: { warn?: (message: string) => void } }).logger;
    logger?.warn?.('dsh-jj: the tools service is unavailable; the git-confusion guard was not installed.');
  } catch {
    // Logging must never break plugin startup.
  }
}

/**
 * Assemble the base layer (configuration validation plus the git-confusion guard).
 *
 * This is a test/embedding helper: the production profile installs the guard through
 * the dedicated `dsh-jj/guard` row, and the runtime `apply` below does not call it.
 *
 * @param ctx - live Cordis context.
 * @param config - partial plugin configuration.
 * @returns the guard handle (also callable as its own disposer), or `undefined`
 *   when the profile mounted no tool registry.
 */
export function assembleBaseLayer(ctx: Context, config: JjPluginConfig = {}): GitConfusionGuardHandle | undefined {
  const resolved = resolveConfig(config);
  assertServiceableConfig(resolved);
  const host = guardHostFrom(ctx);
  if (host === undefined) {
    warnMissingTools(ctx);
    return undefined;
  }
  const service = (ctx as unknown as { jj?: GuardServiceLike }).jj;
  return installGitConfusionGuard(host, { config, ...(service !== undefined ? { service } : {}) });
}

/**
 * Install the plugin on a Cordis context.
 *
 * @param ctx - live context providing `subprocess`, `workingDirectory`, and `tools`.
 * @param config - partial plugin configuration; every key is optional.
 */
export function apply(ctx: Context, config: JjPluginConfig = {}): void {
  // Entry one (`dsh-jj`) owns the service and detection; the tools and guard
  // entries consume `ctx.jj` (contract §4.1b). Registering the service here is
  // what makes `inject: ['tools','jj']` loadable for the other two rows.
  const resolved = resolveConfig(config);
  assertServiceableConfig(resolved);
  const jjService = new JjService(ctx, config);
  // Session-start preference (policy 2026-10-22): the model is told, in its own prompt,
  // that this workspace is a jj one and that jj is preferred. Registered globally with a
  // provider reading `AssembleContext.agent` — the pattern DSH's own
  // `dsh-working-directory` uses — so one registration covers every agent and model.
  const get = (ctx as unknown as { get?: (name: string, strict?: boolean) => unknown }).get;
  /** Tolerant service read: an absent or mid-unload service must not break prompt assembly. */
  const readService = <T>(name: string): T | undefined => {
    try {
      return get?.call(ctx, name) as T | undefined;
    } catch {
      return undefined;
    }
  };
  // Each row validates its own scoped schema; a key belonging to another row is a
  // configuration mistake, so fail construction with a message naming that row instead
  // of silently ignoring the value here.
  assertScopedConfig(config, 'runtime');
  /**
   * Whether one live session's agent is inside an open turn right now.
   *
   * A live Agent outlives its turn: the host resumes GUI sessions for the lifetime of
   * the app and does not dispose the Agent when the user switches away, so presence in
   * `agents.list()` alone cannot tell concurrent work from a chat the user opened
   * earlier. `dsh-agent` exposes `ctx.agents.turnBoundaryOf(session)` (replacing the
   * deprecated `sessionProjections.stateOf(session, 'turnBoundary')`);
   * `openTurnStartSeq` is null between turns and a sequence number while a turn is open
   * (including one waiting for an approval or an answer). Reading it is synchronous and
   * adds no peer dependency: the lookup is contained, and a host without the projection
   * reports `undefined`, which keeps the guidance fail-open.
   */
  const sessionIsActive = (session: unknown): boolean | undefined => {
    const agents = readService<{ turnBoundaryOf?: (session: unknown) => unknown }>('agents');
    let state: unknown;
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        state = agents.turnBoundaryOf(session);
      } catch {
        return undefined;
      }
    } else {
      const projections = readService<{ stateOf?: (session: unknown, key: string) => unknown }>('sessionProjections');
      if (typeof projections?.stateOf !== 'function') return undefined;
      try {
        state = projections.stateOf(session, 'turnBoundary');
      } catch {
        return undefined;
      }
    }
    if (state === null || typeof state !== 'object') return undefined;
    const openTurnStartSeq = (state as { openTurnStartSeq?: unknown }).openTurnStartSeq;
    // A missing field is an unexpected projection shape: stay fail-open.
    if (openTurnStartSeq === undefined) return undefined;
    return openTurnStartSeq !== null;
  };
  /**
   * Enumerate the live TOP-LEVEL DSH sessions with their effective working directories
   * and whether each is inside an open turn.
   *
   * DSH 0.3.0 removed `ctx.agents.roots()`: top-level sessions are enumerated from
   * `ctx.agents.list()` filtered by `isTopLevelSession(agent.session)` (with fallback to
   * `roots()` for older test doubles). This lets the prompt context tell whether another
   * session is working in the same jj project without a subprocess: the agent registry,
   * `workingDirectory.get`, and `turnBoundaryOf` are all synchronous. Missing services
   * simply yield no detection; missing activity reporting stays fail-open in the prompt
   * context (a peer of unknown state is still treated as possibly parallel).
   */
  /** Structural read of a session id (opaque to the host interfaces used here). */
  const sessionIdOf = (session: unknown): string | undefined => {
    const id = (session as { id?: unknown } | null | undefined)?.id;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  };
  /** Whether a session header marks an independent user session rather than a delegated subagent. */
  const isTopLevelSession = (session: unknown): boolean => {
    const header = (session as { header?: { origin?: unknown; delegationDepth?: unknown } } | null | undefined)?.header;
    if (header?.origin === 'subagent') return false;
    return !(typeof header?.delegationDepth === 'number' && header.delegationDepth > 0);
  };
  /** Enumerate live top-level agents from `ctx.agents.list()` (or legacy `roots()`). */
  const topLevelAgents = (): readonly { session?: unknown }[] => {
    const agents = readService<{
      list?: () => readonly { session?: unknown }[];
      roots?: () => readonly { session?: unknown }[];
    }>('agents');
    try {
      if (typeof agents?.list === 'function') {
        const listed = agents.list();
        return Array.isArray(listed) ? listed.filter((entry) => isTopLevelSession(entry?.session)) : [];
      }
      const roots = agents?.roots?.();
      return Array.isArray(roots) ? roots : [];
    } catch {
      return [];
    }
  };
  /**
   * Read the effective DSH file-sandbox mode for one session when `sandboxPolicy` is mounted.
   *
   * Read-only sessions must not create, refresh, or purge metadata files under `.jj/repo/dsh-jj/`.
   */
  const sandboxModeOf = (session: unknown): string | undefined => {
    const policyService = readService<{
      resolve?: (request?: { session?: unknown }) => { mode?: unknown } | undefined;
    }>('sandboxPolicy');
    if (typeof policyService?.resolve !== 'function') return undefined;
    try {
      const mode = policyService.resolve(session !== undefined ? { session } : {})?.mode;
      return typeof mode === 'string' ? mode : undefined;
    } catch {
      try {
        const mode = policyService.resolve({})?.mode;
        return typeof mode === 'string' ? mode : undefined;
      } catch {
        return undefined;
      }
    }
  };
  /** Synchronous identity read for the heartbeat: warm cache first, then the filesystem sniff. */
  const workspaceIdentityOf = (
    cwd: string,
  ): { readonly workspaceRoot: string; readonly workspaceName: string; readonly jjRepoPath?: string } | undefined => {
    const peeked = (() => {
      try {
        return (
          readService<{ peek?: (cwd: string) => JjPeekedDescriptorLike | undefined }>('jj')?.peek?.(cwd) ?? undefined
        );
      } catch {
        return undefined;
      }
    })();
    if (peeked !== undefined) {
      if (!peeked.kind.startsWith('jj-')) return undefined;
      return {
        workspaceRoot: peeked.root,
        workspaceName: peeked.workspaceName ?? 'default',
        ...(peeked.jjRepoPath !== undefined ? { jjRepoPath: peeked.jjRepoPath } : {}),
      };
    }
    const sniffed = sniffVcsSync(cwd);
    if (!sniffed.kind.startsWith('jj-')) return undefined;
    return {
      workspaceRoot: sniffed.jjRoot ?? sniffed.cwd,
      workspaceName: 'default',
      ...(sniffed.jjRepoPath !== undefined ? { jjRepoPath: sniffed.jjRepoPath } : {}),
    };
  };
  /**
   * Live top-level sessions, both in this process and in other `dsh` processes.
   *
   * In-process agents are authoritative for activity and directory state, so every
   * session already observed via `topLevelAgents()` is excluded when reading disk
   * heartbeats (preventing an idle peer's earlier `active: true` file from shadowing
   * its live `turnBoundary` state). Sessions in other processes are known from the
   * repository heartbeat files, which each session refreshes on assembly and marks
   * `active: false` on `turn/end`.
   */
  const liveRootSessions = (cwd: string, current: unknown): readonly JjLiveSession[] => {
    const sessions: JjLiveSession[] = [];
    const inProcessIds = new Set<string>();
    const currentId = sessionIdOf(current);
    if (currentId !== undefined) inProcessIds.add(currentId);
    const roots = topLevelAgents();
    const workingDirectory = readService<{ get?: (session: unknown) => unknown }>('workingDirectory');
    if (typeof workingDirectory?.get === 'function') {
      for (const entry of roots) {
        const session = entry?.session;
        if (session === undefined) continue;
        const peerId = sessionIdOf(session);
        if (peerId !== undefined) inProcessIds.add(peerId);
        if (isRemoteOnlySession(session, readService)) continue;
        let peerCwd: unknown;
        try {
          peerCwd = workingDirectory.get(session);
        } catch {
          continue;
        }
        if (typeof peerCwd !== 'string' || peerCwd.length === 0) continue;
        const active = sessionIsActive(session);
        sessions.push({ session, cwd: peerCwd, ...(active !== undefined ? { active } : {}) });
      }
    }
    const identity = workspaceIdentityOf(cwd);
    if (identity?.jjRepoPath === undefined) return sessions;
    const purgeExpired = sandboxModeOf(current) !== 'read-only';
    for (const heartbeat of readSessionHeartbeats(identity.jjRepoPath, {
      now: Date.now(),
      excludeSessionIds: inProcessIds,
      purgeExpired,
    })) {
      sessions.push({
        session: { id: heartbeat.sessionId, heartbeat: true },
        cwd: heartbeat.cwd,
        ...(heartbeat.active !== undefined ? { active: heartbeat.active } : {}),
      });
    }
    return sessions;
  };
  /** One heartbeat written by this process, kept in memory for turn-end/chdir/dispose sync. */
  interface TrackedHeartbeat {
    readonly jjRepoPath: string;
    readonly sessionId: string;
    cwd: string;
    workspaceName: string;
    workspaceRoot: string;
  }
  const heartbeatKey = (jjRepoPath: string, sessionId: string): string => `${jjRepoPath}\u0000${sessionId}`;
  /** Heartbeats written by this process, keyed by `<jjRepoPath>\0<sessionId>`. */
  const writtenHeartbeats = new Map<string, TrackedHeartbeat>();
  /** Whether this process currently owns at least one heartbeat for `sessionId`. */
  const hasTrackedHeartbeat = (sessionId: string): boolean => {
    for (const entry of writtenHeartbeats.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  };
  /** Remove every heartbeat this process wrote for `sessionId`, optionally keeping `keepRepoPath`. */
  const clearHeartbeatsForSession = (sessionId: string, keepRepoPath?: string): void => {
    for (const [key, entry] of writtenHeartbeats) {
      if (entry.sessionId !== sessionId || entry.jjRepoPath === keepRepoPath) continue;
      removeSessionHeartbeat(entry.jjRepoPath, entry.sessionId);
      writtenHeartbeats.delete(key);
    }
  };
  /** Write or relocate one top-level session's heartbeat unless the session is read-only. */
  const syncSessionHeartbeat = (
    session: unknown,
    cwd: string,
    workspace:
      | { readonly workspaceRoot: string; readonly workspaceName?: string; readonly jjRepoPath?: string }
      | undefined,
  ): void => {
    const sessionId = sessionIdOf(session);
    if (sessionId === undefined) return;
    if (!isTopLevelSession(session)) return;
    if (sandboxModeOf(session) === 'read-only') return;
    clearHeartbeatsForSession(sessionId, workspace?.jjRepoPath);
    if (workspace?.jjRepoPath === undefined) return;
    const workspaceName = workspace.workspaceName ?? 'default';
    const active = sessionIsActive(session);
    const written = writeSessionHeartbeat(workspace.jjRepoPath, {
      sessionId,
      cwd,
      workspaceName,
      workspaceRoot: workspace.workspaceRoot,
      updatedAt: Date.now(),
      ...(active !== undefined ? { active } : {}),
    });
    if (written) {
      writtenHeartbeats.set(heartbeatKey(workspace.jjRepoPath, sessionId), {
        jjRepoPath: workspace.jjRepoPath,
        sessionId,
        cwd,
        workspaceName,
        workspaceRoot: workspace.workspaceRoot,
      });
    }
  };
  /**
   * Install the session prompt context, reading `systemPrompt` through the host view.
   *
   * Split out of {@link apply} so it can run whenever the `systemPrompt` service
   * becomes available instead of only during `apply`.
   */
  const installPromptContext = (): (() => void) => {
    if (!resolved.preferJjContext) return () => {};
    return installJjPromptContext(
      { get: typeof get === 'function' ? get.bind(ctx) : undefined },
      {
        peek: (cwd) => {
          try {
            const service = get?.call(ctx, 'jj') as
              | {
                  peek?: (cwd: string) =>
                    | {
                        kind: VcsKind;
                        root: string;
                        workspaceName?: string;
                        jjRepoPath?: string;
                      }
                    | undefined;
                }
              | undefined;
            return service?.peek?.(cwd);
          } catch {
            return undefined;
          }
        },
        // Commit-description handling (policy 2026-10-30): inherit the repository's
        // description style by default, ask the user when history cannot decide, and
        // prefer a stack of small commits; a configured preset/custom style wins.
        commitGuidance: resolved.commitGuidance,
        commitStyle: resolved.commitStyle,
        commitStyleCustom: resolved.commitStyleCustom,
        preferSplitCommits: resolved.preferSplitCommits,
        preferAmendCorrections: resolved.preferAmendCorrections,
        // Multi-session handling (policy 2026-10-30): when a parallel top-level session
        // shares the project, ask this session to isolate in its own jj workspace and to
        // rebase the finished stack onto `rebaseTarget`.
        multiSessionGuidance: resolved.multiSessionGuidance,
        rebaseTarget: resolved.rebaseTarget,
        liveRootSessions,
        // Refresh this session's cross-process heartbeat whenever its prompt is
        // assembled: other DSH processes read it to detect parallel work in the same
        // repository without a shared process.
        onAssemble: ({ agent, cwd, workspace }) => {
          syncSessionHeartbeat(agent, cwd, workspace);
        },
      },
    );
  };
  // Keep on-disk heartbeats synchronized with turn completion, directory switches, and
  // session disposal: without `turn/end`, a finished turn would stay `active: true` on
  // disk for up to 15 minutes and make other processes isolate unnecessarily, while
  // keeping `active: false` on disk still preserves ownership liveness between turns.
  const listen = (ctx as unknown as { on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown }).on;
  if (typeof listen === 'function') {
    listen.call(ctx, 'session/event', (...args: unknown[]) => {
      const session = args[0];
      const event = args[1] as { type?: unknown; data?: unknown } | undefined;
      if (session === undefined || event === undefined) return;
      if (
        event.type !== 'turn/end' &&
        event.type !== 'workspace-root/change' &&
        event.type !== 'working-directory/change'
      ) {
        return;
      }
      const sessionId = sessionIdOf(session);
      if (sessionId === undefined || !hasTrackedHeartbeat(sessionId)) return;
      if (isRemoteOnlySession(session, readService)) {
        if (sandboxModeOf(session) !== 'read-only') clearHeartbeatsForSession(sessionId);
        return;
      }
      if (event.type === 'turn/end') {
        if (sandboxModeOf(session) === 'read-only') return;
        const now = Date.now();
        for (const entry of writtenHeartbeats.values()) {
          if (entry.sessionId !== sessionId) continue;
          writeSessionHeartbeat(entry.jjRepoPath, {
            sessionId: entry.sessionId,
            cwd: entry.cwd,
            workspaceName: entry.workspaceName,
            workspaceRoot: entry.workspaceRoot,
            active: false,
            updatedAt: now,
          });
        }
        return;
      }
      const nextCwd =
        event.data !== null && typeof event.data === 'object' ? (event.data as { cwd?: unknown }).cwd : undefined;
      if (typeof nextCwd !== 'string' || nextCwd.length === 0) return;
      syncSessionHeartbeat(session, nextCwd, workspaceIdentityOf(nextCwd));
    });
    listen.call(ctx, 'session/disposed', (...args: unknown[]) => {
      const sessionId = sessionIdOf(args[0]);
      if (sessionId !== undefined) clearHeartbeatsForSession(sessionId);
    });
  }
  // Remove the heartbeats this process wrote when the runtime row unloads, so other
  // processes stop seeing this session immediately instead of waiting for the TTL.
  const registerEffect = (ctx as unknown as { effect?: (body: () => () => void, label?: string) => unknown }).effect;
  if (typeof registerEffect === 'function') {
    registerEffect.call(
      ctx,
      () => () => {
        for (const entry of writtenHeartbeats.values()) {
          removeSessionHeartbeat(entry.jjRepoPath, entry.sessionId);
        }
        writtenHeartbeats.clear();
      },
      'dsh-jj: session heartbeats',
    );
  }
  // Linked jj workspaces under `workspace-write` (DSH 0.3.0): the sandbox root follows
  // the Session's current working directory, so moving into `/tmp/<repo>-<ws>` leaves the
  // shared `.jj/repo` (and colocated `.git`) outside `workspaceRoot`. Mirror DSH's own
  // `sandbox-policy-git`: register writable-root grants for the Session's ORIGINAL
  // project's `.jj/repo` (and colocated `.git`) whenever the Session works in a linked
  // workspace of that exact repository, and release them when it leaves or disposes.
  // Binding against immutable `session.header.cwd` prevents a forged `.jj/repo` pointer
  // inside a writable workspace from escalating to an unrelated directory.
  const isRealDirectory = (dir: string): boolean => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const isOutsideRoot = (dir: string, root: string): boolean => {
    const prefix = root === sep ? sep : `${root}${sep}`;
    return dir !== root && !dir.startsWith(prefix);
  };
  const linkedRepoGrantDirs = (session: unknown, cwd: string): readonly string[] => {
    const headerCwd = (session as { header?: { cwd?: unknown } } | null | undefined)?.header?.cwd;
    if (typeof headerCwd !== 'string' || !isAbsolute(headerCwd) || !isAbsolute(cwd)) return [];
    const origin = sniffVcsSync(headerCwd);
    const current = sniffVcsSync(cwd);
    if (
      !origin.kind.startsWith('jj-') ||
      !current.kind.startsWith('jj-') ||
      origin.jjRepoPath === undefined ||
      current.jjRepoPath === undefined
    ) {
      return [];
    }
    const originRepo = canonicalWorkspacePath(resolve(origin.jjRepoPath));
    const currentRepo = canonicalWorkspacePath(resolve(current.jjRepoPath));
    if (currentRepo !== originRepo) return [];
    const currentRoot = canonicalWorkspacePath(resolve(current.jjRoot ?? cwd));
    const dirs: string[] = [];
    if (isOutsideRoot(originRepo, currentRoot) && isRealDirectory(originRepo)) dirs.push(originRepo);
    if (origin.kind === 'jj-colocated' && origin.gitDir !== undefined) {
      const originGitDir = canonicalWorkspacePath(resolve(origin.gitDir));
      if (originGitDir !== originRepo && isOutsideRoot(originGitDir, currentRoot) && isRealDirectory(originGitDir)) {
        dirs.push(originGitDir);
      }
    }
    return dirs;
  };
  const hasSandboxGrantSupport = (): boolean => {
    const policy = readService<{ registerWritableRoot?: unknown }>('sandboxPolicy');
    return typeof policy?.registerWritableRoot === 'function';
  };
  const installLinkedWorkspaceGrants = (): (() => void) => {
    const policy = readService<{ registerWritableRoot?: (session: unknown, dir: string) => () => void }>(
      'sandboxPolicy',
    );
    if (typeof policy?.registerWritableRoot !== 'function') return () => {};
    const registerWritableRoot = policy.registerWritableRoot.bind(policy);
    interface SessionGrantRecord {
      readonly root: string;
      readonly dirs: readonly string[];
      readonly disposers: readonly (() => void)[];
    }
    const grants = new WeakMap<object, SessionGrantRecord>();
    const activeDisposers = new Set<() => void>();
    const releaseSessionGrants = (session: unknown): void => {
      if (typeof session !== 'object' || session === null) return;
      const existing = grants.get(session);
      if (existing === undefined) return;
      grants.delete(session);
      for (const dispose of existing.disposers) {
        activeDisposers.delete(dispose);
        try {
          dispose();
        } catch {
          // Cleanup must not throw.
        }
      }
    };
    const syncSessionGrants = (session: unknown, cwd: unknown): void => {
      if (typeof session !== 'object' || session === null) return;
      if (typeof cwd !== 'string' || cwd.length === 0 || isRemoteOnlySession(session, readService)) {
        releaseSessionGrants(session);
        return;
      }
      let dirs: readonly string[];
      try {
        dirs = linkedRepoGrantDirs(session, cwd);
      } catch {
        dirs = [];
      }
      const existing = grants.get(session);
      if (
        existing !== undefined &&
        existing.root === cwd &&
        existing.dirs.length === dirs.length &&
        existing.dirs.every((dir, index) => dir === dirs[index])
      ) {
        return;
      }
      releaseSessionGrants(session);
      if (dirs.length === 0) return;
      const disposers: (() => void)[] = [];
      for (const dir of dirs) {
        try {
          const dispose = registerWritableRoot(session, dir);
          if (typeof dispose === 'function') {
            disposers.push(dispose);
            activeDisposers.add(dispose);
          }
        } catch {
          // A dying fiber or unsupported directory degrades without breaking the Session.
        }
      }
      if (disposers.length > 0) grants.set(session, { root: cwd, dirs, disposers });
    };
    const currentCwdOf = (session: unknown): string | undefined => {
      const wd = readService<{ get?: (session: unknown) => unknown }>('workingDirectory');
      try {
        const value = wd?.get?.(session);
        if (typeof value === 'string' && value.length > 0) return value;
      } catch {
        // Fall back to header cwd.
      }
      const headerCwd = (session as { header?: { cwd?: unknown } } | null | undefined)?.header?.cwd;
      return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : undefined;
    };
    // Sync any already-live agents immediately (the runtime row may load after sessions exist).
    const agents = readService<{ list?: () => readonly { session?: unknown }[] }>('agents');
    try {
      const listed = agents?.list?.();
      if (Array.isArray(listed)) {
        for (const entry of listed) {
          if (entry?.session !== undefined) syncSessionGrants(entry.session, currentCwdOf(entry.session));
        }
      }
    } catch {
      // Optional service.
    }
    const listenerDisposers: (() => void)[] = [];
    const addListener = (event: string, listener: (...args: unknown[]) => unknown): void => {
      if (typeof listen !== 'function') return;
      try {
        const dispose = listen.call(ctx, event, listener);
        if (typeof dispose === 'function') listenerDisposers.push(dispose as () => void);
      } catch {
        // Ignore unsupported listener APIs on bare test doubles.
      }
    };
    addListener('agent/created', (...args: unknown[]) => {
      const payload = args[0] as { agent?: { session?: unknown } } | undefined;
      const session = payload?.agent?.session;
      if (session !== undefined) syncSessionGrants(session, currentCwdOf(session));
      return undefined;
    });
    addListener('working-directory/access', async (...args: unknown[]) => {
      const request = args[0] as { agent?: { session?: unknown } } | undefined;
      const next = args[1] as (() => Promise<unknown>) | undefined;
      const directory = typeof next === 'function' ? await next() : undefined;
      if (request?.agent?.session !== undefined && typeof directory === 'string') {
        syncSessionGrants(request.agent.session, directory);
      }
      return directory;
    });
    addListener('session/event', (...args: unknown[]) => {
      const session = args[0];
      const event = args[1] as { type?: unknown; data?: unknown } | undefined;
      if (session === undefined || event === undefined) return;
      if (event.type === 'workspace-root/change' || event.type === 'working-directory/change') {
        const nextCwd =
          event.data !== null && typeof event.data === 'object' ? (event.data as { cwd?: unknown }).cwd : undefined;
        syncSessionGrants(session, nextCwd);
      }
    });
    addListener('agent/disposed', (...args: unknown[]) => {
      const payload = args[0] as { agent?: { session?: unknown } } | undefined;
      releaseSessionGrants(payload?.agent?.session);
    });
    addListener('session/disposed', (...args: unknown[]) => {
      releaseSessionGrants(args[0]);
    });
    return () => {
      for (const dispose of listenerDisposers) {
        try {
          dispose();
        } catch {
          // Cleanup must not throw.
        }
      }
      listenerDisposers.length = 0;
      for (const dispose of activeDisposers) {
        try {
          dispose();
        } catch {
          // Cleanup must not throw.
        }
      }
      activeDisposers.clear();
    };
  };
  // The service set of a profile is not ordered: the Cordis loader boots every bundle
  // row concurrently and a row only waits for the services it declares in `inject`.
  // Reading `systemPrompt` once during `apply` would silently skip the jj session
  // context whenever the system-prompt provider finishes later. When the service is
  // already available the context is registered synchronously (exactly as before);
  // when it is not, a child fiber registered through `ctx.inject` installs it as soon
  // as the service appears (and re-registers after a service reload), disposing with
  // this row. `inject` is deliberately NOT added to the row's static inject list:
  // profiles without `systemPrompt` must keep booting (the context is optional).
  const systemPromptAvailable = (): boolean => {
    const service = readService<{ context?: unknown }>('systemPrompt');
    return typeof service?.context === 'function';
  };
  const inject = (
    ctx as unknown as { inject?: (names: readonly string[], callback: (subCtx?: unknown) => unknown) => unknown }
  ).inject;
  const effect = (ctx as unknown as { effect?: (body: () => () => void, label?: string) => unknown }).effect;
  if (hasSandboxGrantSupport() || typeof inject !== 'function') {
    if (typeof effect === 'function') {
      effect.call(ctx, installLinkedWorkspaceGrants, 'dsh-jj: linked workspace sandbox grants');
    }
  } else {
    try {
      inject.call(ctx, ['sandboxPolicy'], (subCtx?: unknown) => {
        const dispose = installLinkedWorkspaceGrants();
        const subEffect = (subCtx as { effect?: (body: () => () => void, label?: string) => unknown } | undefined)
          ?.effect;
        if (typeof subEffect === 'function') {
          subEffect.call(subCtx, () => dispose, 'dsh-jj: linked workspace sandbox grants');
        } else if (typeof effect === 'function') {
          effect.call(ctx, () => dispose, 'dsh-jj: linked workspace sandbox grants');
        }
        return dispose;
      });
    } catch {
      if (typeof effect === 'function') {
        effect.call(ctx, installLinkedWorkspaceGrants, 'dsh-jj: linked workspace sandbox grants');
      }
    }
  }
  if (systemPromptAvailable() || typeof inject !== 'function') {
    // Available now, or no child-fiber support (bare test doubles): the original eager
    // registration. A missing systemPrompt makes `installJjPromptContext` a no-op.
    if (typeof effect === 'function') effect.call(ctx, installPromptContext, 'dsh-jj: jj prompt context');
  } else {
    try {
      inject.call(ctx, ['systemPrompt'], installPromptContext);
    } catch {
      if (typeof effect === 'function') effect.call(ctx, installPromptContext, 'dsh-jj: jj prompt context');
    }
  }
  // Web panel (read-only): the routes exist only when the Host has a connection service
  // and `uiPanel` is not `off`. Headless profiles simply have no `connection`, and a
  // panel failure must never affect the session.
  //
  // The service set is not ordered: this row applies early (the base bundle), while the
  // Web app's `connection` row applies later, so reading it once here was a race that
  // left the panel routes unregistered and the tab showing "could not read jj status".
  // A child fiber through `ctx.inject` installs the routes as soon as `connection`
  // appears (and re-installs them after a service reload), exactly like `systemPrompt`.
  if (resolved.uiPanel === 'auto') {
    /**
     * Restrict panel overview/refresh queries to directories belonging to live sessions
     * (or sibling workspaces of those repositories) when session registries exist.
     *
     * Stays fail-open only when neither `sessions` nor `agents` reports any session yet.
     */
    const isAllowedPanelCwd = (cwd: string): boolean => {
      if (!isAbsolute(cwd)) return false;
      const liveSessions: unknown[] = [];
      try {
        const listed = readService<{ list?: () => readonly unknown[] }>('sessions')?.list?.();
        if (Array.isArray(listed)) liveSessions.push(...listed);
      } catch {
        // Optional service.
      }
      try {
        for (const entry of topLevelAgents()) {
          if (entry?.session !== undefined) liveSessions.push(entry.session);
        }
      } catch {
        // Optional service.
      }
      if (liveSessions.length === 0) return true;
      const workingDirectory = readService<{ get?: (session: unknown) => unknown }>('workingDirectory');
      const candidateDirs: string[] = [];
      if (typeof resolved.defaultCwd === 'string' && resolved.defaultCwd.trim().length > 0) {
        candidateDirs.push(resolved.defaultCwd.trim());
      }
      for (const session of liveSessions) {
        try {
          const wd = workingDirectory?.get?.(session);
          if (typeof wd === 'string' && wd.length > 0) candidateDirs.push(wd);
        } catch {
          // Ignore per-session workingDirectory read failures.
        }
        const headerCwd = (session as { header?: { cwd?: unknown } } | null | undefined)?.header?.cwd;
        if (typeof headerCwd === 'string' && headerCwd.length > 0) candidateDirs.push(headerCwd);
      }
      if (candidateDirs.length === 0) return true;
      const allowedRoots = new Set<string>();
      const allowedRepoPaths = new Set<string>();
      for (const dir of candidateDirs) {
        const canonicalDir = canonicalWorkspacePath(resolve(dir));
        allowedRoots.add(canonicalDir);
        const identity = workspaceIdentityOf(canonicalDir);
        if (identity !== undefined) {
          allowedRoots.add(canonicalWorkspacePath(resolve(identity.workspaceRoot)));
          if (identity.jjRepoPath !== undefined) {
            allowedRepoPaths.add(canonicalWorkspacePath(resolve(identity.jjRepoPath)));
          }
        }
      }
      const target = canonicalWorkspacePath(resolve(cwd));
      for (const root of allowedRoots) {
        const prefix = root === sep ? sep : `${root}${sep}`;
        if (target === root || target.startsWith(prefix)) return true;
      }
      const targetIdentity = workspaceIdentityOf(target);
      if (targetIdentity !== undefined) {
        const targetRoot = canonicalWorkspacePath(resolve(targetIdentity.workspaceRoot));
        if (allowedRoots.has(targetRoot)) return true;
        if (
          targetIdentity.jjRepoPath !== undefined &&
          allowedRepoPaths.has(canonicalWorkspacePath(resolve(targetIdentity.jjRepoPath)))
        ) {
          return true;
        }
      }
      return false;
    };
    /** Read-only snapshot of in-process top-level sessions for workspace status badges. */
    const panelLiveSessions = (): readonly JjPanelLiveSession[] => {
      const workingDirectory = readService<{ get?: (session: unknown) => unknown }>('workingDirectory');
      const roots = topLevelAgents();
      const observations: JjPanelLiveSession[] = [];
      for (const entry of roots) {
        const session = entry?.session;
        if (session === undefined || isRemoteOnlySession(session, readService)) continue;
        let sessionCwd: unknown;
        try {
          sessionCwd = workingDirectory?.get?.(session);
        } catch {
          sessionCwd = undefined;
        }
        if (typeof sessionCwd !== 'string' || sessionCwd.length === 0) {
          sessionCwd = (session as { header?: { cwd?: unknown } } | null | undefined)?.header?.cwd;
        }
        if (typeof sessionCwd !== 'string' || sessionCwd.length === 0) continue;
        const id = sessionIdOf(session);
        const active = sessionIsActive(session);
        observations.push({
          ...(id !== undefined ? { sessionId: id } : {}),
          cwd: sessionCwd,
          ...(active !== undefined ? { active } : {}),
        });
      }
      return observations;
    };
    const installPanelRoutes = (): (() => void) => {
      const connection = readService<JjPanelRouteHost>('connection');
      if (connection?.fetch === undefined || typeof connection.fetch.register !== 'function') {
        return () => {};
      }
      try {
        return registerJjPanelRoutes(connection, {
          service: jjService,
          enabled: true,
          isAllowedCwd: isAllowedPanelCwd,
          liveSessions: panelLiveSessions,
        });
      } catch {
        return () => {};
      }
    };
    const hasConnection = (): boolean => {
      const connection = readService<JjPanelRouteHost>('connection');
      return connection?.fetch !== undefined && typeof connection.fetch.register === 'function';
    };
    if (hasConnection() || typeof inject !== 'function') {
      if (typeof registerEffect === 'function') {
        registerEffect.call(ctx, installPanelRoutes, 'dsh-jj: panel routes');
      }
    } else {
      try {
        inject.call(ctx, ['connection'], installPanelRoutes);
      } catch {
        // A missing connection degrades the panel, never the runtime row.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public entry surface
//
// The root entry exports the bundle contract (name/inject/apply/Config) plus the
// service and the embed helper. Everything else lives on its own subpath
// (./service, ./jj-command, ./tools, ./guard, ./changes, ./detect, ./git-command,
// ./commit-style, ./multi-session, ./prompt-context): a component's implementation
// must not leak through the runtime row's module, because that is what turns one
// component into a façade over all the others.
// ---------------------------------------------------------------------------

export { JjService } from './service.ts';
export { describeVcsKind } from './types.ts';

export type { ResolvedJjConfig } from './config.ts';
export type {
  JjChange,
  JjOperation,
  JjRunResult,
  RunCommand,
  RunCommandOptions,
  RunJj,
  RunJjOptions,
  RunResult,
  VcsDescriptor,
  VcsEvidenceSource,
  VcsKind,
  VcsNotice,
  VcsNoticeCode,
  VcsSniff,
} from './types.ts';
export type { DetectionConfidence } from './types.ts';
export type { GitConfusionGuardHandle, GuardOptions } from './guard.ts';
