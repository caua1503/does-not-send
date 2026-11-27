import { rm } from "node:fs/promises";
import type { FastifyBaseLogger } from "fastify";
import { join } from "node:path";
import type { Session, SessionRole } from "../types.js";
import type { Clock } from "./clock.js";
import { SystemClock } from "./clock.js";
import { DEFAULT_TIMING_CONFIG, type SessionTimingConfig } from "./timing.js";
import { transition } from "./states.js";
import { authorize as domainAuthorize } from "./auth.js";
import { LoginCodeManager, normalizeSessionId, type LoginCodeEvent } from "./login-code.js";
import { LoginGuard } from "./login-guard.js";
import { InviteManager } from "./invites.js";
import type { SessionRecorder, DomainEvent } from "../recording/index.js";
import { safeRecord } from "../utils/record-event.js";
import { TWOWAY_DEFAULTS } from "./twoway.js";

export type CloseReason =
  | "user_closed"
  | "closed"
  | "expired"
  | "inactivity"
  | "host_left"
  | "host_closed"
  | "host_disconnected";

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function roleSlot(role: SessionRole): "host" | "guest" {
  return role === "computer" ? "host" : "guest";
}

export interface PendingWs {
  sessionId: string;
  socket: WebSocketLike;
  connectedAt: number;
}

export interface CleanupRetryOptions {
  maxAttempts: number;
  initialDelayMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface SessionStoreOptions {
  clock?: Clock;
  tempDir: string;
  timingConfig?: Partial<SessionTimingConfig>;
  cleanupRetry?: Partial<CleanupRetryOptions>;
  logger?: FastifyBaseLogger;
  recorder?: SessionRecorder;
  twowayIdleTimeoutMs?: number;
}

interface PendingCleanup {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export const DEFAULT_CLEANUP_RETRY: CleanupRetryOptions = {
  maxAttempts: 5,
  initialDelayMs: 100,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
};

const CLOSED_SESSION_TTL_MS = 60_000;
const HOST_RECONNECT_WARNING_MS = 2 * 60_000;

interface ClosedSession {
  id: string;
  visualId: string;
  shortId: string;
  mode: Session["mode"];
  reason: Session["closedReason"];
  expiresAt: number;
}

export class SessionStore {
  readonly clock: Clock;
  readonly timingConfig: SessionTimingConfig;
  readonly tempDir: string;
  readonly cleanupRetry: CleanupRetryOptions;
  log: FastifyBaseLogger;
  private recorder?: SessionRecorder;

  private sessions = new Map<string, Session>();
  private activeVisualIds = new Set<string>();
  private activeByVisualId = new Map<string, Session>();
  private closedSessions = new Map<string, ClosedSession>();
  private closedByVisualId = new Map<string, ClosedSession>();
  private runningTick: Promise<void> | null = null;
  private closingListeners = new Set<(session: Session) => void>();
  private pendingCleanups = new Map<string, PendingCleanup>();
  private pendingSockets = new Set<PendingWs>();
  private activeSockets = new Map<
    string,
    { host: Set<WebSocketLike>; guest: Set<WebSocketLike> }
  >();
  private participantSockets = new Map<string, Map<string, Set<WebSocketLike>>>();
  private twowayIdleTimeoutMs: number;
  private hostDisconnectedAt = new Map<string, number>();
  private publishedStatus = new Map<string, string>();
  private participantPresence = new Map<string, Map<string, { seenAt: number; offline: boolean }>>();
  private activeUploadControllers = new Map<string, Map<AbortController, string | undefined>>();
  private textUploadTimes = new Map<string, number[]>();
  private sweeperTimer: ReturnType<typeof setInterval> | null = null;
  readonly loginCodes: LoginCodeManager;
  readonly loginGuard: LoginGuard;
  readonly invites: InviteManager;

  constructor(options: SessionStoreOptions) {
    this.clock = options.clock ?? new SystemClock();
    this.loginCodes = new LoginCodeManager({
      clock: this.clock,
      notify: (message) => this.sendToHost(message),
    });
    this.loginGuard = new LoginGuard({ clock: this.clock });
    this.invites = new InviteManager({ clock: this.clock });
    this.tempDir = options.tempDir;
    this.timingConfig = {
      ...DEFAULT_TIMING_CONFIG,
      ...options.timingConfig,
    };
    this.cleanupRetry = { ...DEFAULT_CLEANUP_RETRY, ...options.cleanupRetry };
    this.twowayIdleTimeoutMs =
      options.twowayIdleTimeoutMs ?? TWOWAY_DEFAULTS.idleTimeoutMs;
    this.log = options.logger ?? (undefined as unknown as FastifyBaseLogger);
    this.recorder = options.recorder;
  }

  /** Best-effort async recording (queued); never throws into the caller. */
  recordEvent(event: DomainEvent): void {
    if (!this.recorder || !this.log) return;
    safeRecord(this.recorder, event, this.log);
  }

  // Repository-compatible methods
  create(session: Session): void {
    if (!session.lastSeen) {
      session.lastSeen = { host: null, guest: null };
    }
    if (session.closedReason === undefined) session.closedReason = null;
    if (session.state === "CLOSED") {
      this.rememberClosed(session);
      return;
    }
    this.sessions.set(session.id, session);
    for (const id of [session.visualId, session.shortId]) {
      if (!id) continue;
      this.activeVisualIds.add(id);
      this.activeByVisualId.set(normalizeSessionId(id), session);
    }
  }

  private rememberClosed(session: Session): void {
    const closed: ClosedSession = {
      id: session.id,
      visualId: session.visualId,
      shortId: session.shortId,
      mode: session.mode,
      reason: session.closedReason,
      expiresAt: this.clock.now() + CLOSED_SESSION_TTL_MS,
    };
    this.closedSessions.set(closed.id, closed);
    this.closedByVisualId.set(normalizeSessionId(closed.visualId), closed);
  }

  private closedView(closed: ClosedSession | undefined): Session | undefined {
    if (!closed || closed.expiresAt <= this.clock.now()) return undefined;
    const closedAt = new Date(closed.expiresAt - CLOSED_SESSION_TTL_MS).toISOString();
    return {
      id: closed.id, visualId: closed.visualId, shortId: closed.shortId, mode: closed.mode,
      closedReason: closed.reason, closedAt, state: "CLOSED",
      hostTokenHash: "", guestCredentialHash: null, qrTokenHash: null,
      createdAt: closedAt, lastActivity: closedAt, activeUploads: 0,
      files: [], participants: [], lastSeen: { host: null, guest: null },
    };
  }

  getById(id: string): Session | undefined {
    return this.sessions.get(id) ?? this.closedView(this.closedSessions.get(id));
  }

  getByShortId(shortId: string): Session | undefined {
    const session = this.activeByVisualId.get(normalizeSessionId(shortId));
    return session?.shortId === shortId || session?.visualId === shortId ? session : undefined;
  }

  getByVisualId(visualId: string): Session | undefined {
    return this.getByShortId(visualId);
  }

  /** Lookup by visual id ignoring case, spaces and hyphens (manual login). */
  getByNormalizedVisualId(id: string): Session | undefined {
    const target = normalizeSessionId(id);
    return this.activeByVisualId.get(target) ?? this.closedView(this.closedByVisualId.get(target));
  }

  getActiveVisualIds(): ReadonlySet<string> {
    return this.activeVisualIds;
  }

  update(session: Session): void {
    // In-flight requests can finish after close has detached the active record.
    if (session.state === "CLOSED") return;
    if (!this.sessions.has(session.id)) {
      throw new Error(`Session not found: ${session.id}`);
    }
    this.sessions.set(session.id, session);
    for (const id of [session.visualId, session.shortId]) {
      if (id) this.activeByVisualId.set(normalizeSessionId(id), session);
    }
  }

  delete(id: string): boolean {
    const active = this.sessions.get(id);
    if (active) {
      for (const visualId of [active.visualId, active.shortId]) {
        this.activeVisualIds.delete(visualId);
        const key = normalizeSessionId(visualId);
        if (this.activeByVisualId.get(key)?.id === id) this.activeByVisualId.delete(key);
      }
      return this.sessions.delete(id);
    }
    const closed = this.closedSessions.get(id);
    if (!closed) return false;
    const key = normalizeSessionId(closed.visualId);
    if (this.closedByVisualId.get(key) === closed) this.closedByVisualId.delete(key);
    return this.closedSessions.delete(id);
  }

  getAll(): Session[] {
    return Array.from(this.sessions.values());
  }

  getAllActive(): Session[] {
    return this.getAll();
  }

  getActiveIds(): Set<string> {
    return new Set(this.sessions.keys());
  }

  clear(): void {
    this.sessions.clear();
    this.activeVisualIds.clear();
    this.activeByVisualId.clear();
    this.closedSessions.clear();
    this.closedByVisualId.clear();
    this.invites.clear();
    this.pendingSockets.clear();
    this.activeSockets.clear();
    this.publishedStatus.clear();
    this.participantSockets.clear();
    this.participantPresence.clear();
    this.hostDisconnectedAt.clear();
    this.activeUploadControllers.clear();
    this.textUploadTimes.clear();
  }

  // Presence queries
  isGuestPresent(sessionId: string): boolean {
    const session = this.getById(sessionId);
    if (!session || session.lastSeen.guest === null) return false;
    return this.clock.now() - session.lastSeen.guest <= this.timingConfig.heartbeatTimeoutMs;
  }

  isHostPresent(sessionId: string): boolean {
    const session = this.getById(sessionId);
    if (!session || session.lastSeen.host === null) return false;
    return this.clock.now() - session.lastSeen.host <= this.timingConfig.heartbeatTimeoutMs;
  }

  isParticipantPresent(sessionId: string, participantId: string): boolean {
    const seen = this.participantPresence.get(sessionId)?.get(participantId);
    if (seen) return !seen.offline && this.clock.now() - seen.seenAt <= this.timingConfig.heartbeatTimeoutMs;
    return this.sessions.get(sessionId)?.hostId === participantId && this.isHostPresent(sessionId);
  }

  sessionInfo(session: Session) {
    return {
      id: session.id,
      ...this.sessionStatus(session),
      visualId: session.visualId,
      shortId: session.shortId,
      createdAt: session.createdAt,
      lastActivity: session.lastActivity,
      fileCount: session.files.length,
      mode: session.mode ?? "oneway",
      hostId: session.hostId,
      participants: session.participants?.map(({ id, name, device }) => ({ id, name, device })),
    };
  }

  private sessionStatus(session: Session) {
    const hostDisconnectedAt = this.hostDisconnectedAt.get(session.id);
    return {
      state: session.state,
      phonePresent: this.isGuestPresent(session.id),
      computerPresent: this.isHostPresent(session.id),
      hostReconnectExpiring:
        hostDisconnectedAt !== undefined &&
        this.clock.now() - hostDisconnectedAt >=
          this.timingConfig.hostReconnectTimeoutMs - HOST_RECONNECT_WARNING_MS,
      activeUploads: session.activeUploads ?? 0,
    };
  }

  private publishStatus(session: Session): void {
    if (!this.activeSockets.has(session.id)) return;
    const status = this.sessionStatus(session);
    const signature = JSON.stringify(status);
    if (this.publishedStatus.get(session.id) === signature) return;
    this.publishedStatus.set(session.id, signature);
    this.notifyWs(session.id, { type: "session:status", status });
  }

  // Heartbeat handler
  recordHeartbeat(sessionId: string, role: "computer" | "phone", participantId?: string): boolean {
    const session = this.getById(sessionId);
    if (!session || session.state === "CLOSED") return false;

    const now = this.clock.now();
    if (session.mode === "twoway" && participantId) {
      let presence = this.participantPresence.get(sessionId);
      if (!presence) {
        presence = new Map();
        this.participantPresence.set(sessionId, presence);
      }
      presence.set(participantId, { seenAt: now, offline: false });
    }
    session.lastSeen[roleSlot(role)] = now;
    session.lastActivity = new Date(now).toISOString();
    if (role === "computer") this.hostDisconnectedAt.delete(sessionId);

    if (session.mode !== "twoway" && role === "phone" && session.state === "DISCONNECTED") {
      transition(session, "PAIRED");
    }

    this.update(session);
    return true;
  }

  // Upload AbortController registry
  registerUploadAbortController(sessionId: string, controller: AbortController, participantId?: string): () => void {
    let set = this.activeUploadControllers.get(sessionId);
    if (!set) {
      set = new Map();
      this.activeUploadControllers.set(sessionId, set);
    }
    set.set(controller, participantId);

    return () => {
      const current = this.activeUploadControllers.get(sessionId);
      if (current) {
        current.delete(controller);
        if (current.size === 0) {
          this.activeUploadControllers.delete(sessionId);
        }
      }
    };
  }

  abortUploads(sessionId: string, participantId?: string): void {
    const controllers = this.activeUploadControllers.get(sessionId);
    if (!controllers) return;
    for (const [controller, senderId] of controllers) {
      if (participantId !== undefined && senderId !== participantId) continue;
      controllers.delete(controller);
      controller.abort();
    }
    if (controllers.size === 0) this.activeUploadControllers.delete(sessionId);
  }

  private expireParticipantPresence(sessionId: string, now: number): void {
    const presence = this.participantPresence.get(sessionId);
    if (!presence) return;
    for (const [id, participant] of presence) {
      if (now - participant.seenAt <= this.timingConfig.heartbeatTimeoutMs) continue;
      presence.delete(id);
      this.abortUploads(sessionId, id);
      const sockets = this.participantSockets.get(sessionId)?.get(id);
      if (sockets?.size) {
        for (const socket of sockets) socket.close(4002, "Heartbeat timeout");
      } else if (!participant.offline) {
        this.notifyWs(sessionId, { type: "participant:left", id });
      }
    }
    if (presence.size === 0) this.participantPresence.delete(sessionId);
  }

  /** 10 text uploads per 10s per session. */
  allowTextUpload(sessionId: string): boolean {
    const now = this.clock.now();
    const recent = (this.textUploadTimes.get(sessionId) ?? []).filter(
      (at) => now - at < 10_000,
    );
    if (recent.length >= 10) {
      this.textUploadTimes.set(sessionId, recent);
      return false;
    }
    recent.push(now);
    this.textUploadTimes.set(sessionId, recent);
    return true;
  }

  // WebSocket management
  registerPendingWs(sessionId: string, socket: WebSocketLike): void {
    this.pendingSockets.add({
      sessionId,
      socket,
      connectedAt: this.clock.now(),
    });
  }

  authenticateWs(
    sessionId: string,
    role: SessionRole,
    secret: string,
    socket: WebSocketLike,
  ): { ok: boolean } {
    const session = this.getById(sessionId);
    const auth = domainAuthorize(session, role, secret);
    if (!auth.ok) {
      return { ok: false };
    }

    // Remove from pending
    for (const pending of this.pendingSockets) {
      if (pending.socket === socket) {
        this.pendingSockets.delete(pending);
        break;
      }
    }

    // Multiple tabs or devices may authenticate with the same role.
    const conn = this.activeSockets.get(sessionId) ?? {
      host: new Set<WebSocketLike>(),
      guest: new Set<WebSocketLike>(),
    };
    conn[roleSlot(role)].add(socket);
    this.activeSockets.set(sessionId, conn);

    // Registra presença imediata na autenticação WebSocket (e cancela a
    // janela de queda do host, pois ele voltou)
    if (role === "computer") this.hostDisconnectedAt.delete(sessionId);
    this.recordHeartbeat(sessionId, role);

    // A reconnect missed every rotation: send the current login code straight
    // to the socket that just authenticated
    if (role === "computer") {
      const current = this.loginCodes.current(sessionId);
      if (current) {
        try {
          socket.send(JSON.stringify(current));
        } catch {
          // best effort: socket may have dropped
        }
      }
    }

    return { ok: true };
  }

  unregisterWs(sessionId: string, socket: WebSocketLike, role?: SessionRole | null): void {
    // Remove from pending
    for (const pending of this.pendingSockets) {
      if (pending.socket === socket) {
        this.pendingSockets.delete(pending);
        break;
      }
    }

    // Remove from active
    const conn = this.activeSockets.get(sessionId);
    if (conn) {
      if (role) {
        conn[roleSlot(role)].delete(socket);
      } else {
        conn.host.delete(socket);
        conn.guest.delete(socket);
      }
      if (conn.host.size === 0 && conn.guest.size === 0) {
        this.activeSockets.delete(sessionId);
        this.publishedStatus.delete(sessionId);
      }
    }
  }

  /**
   * The host has no sockets left. Starts the reconnect window; a new
   * authenticated host socket (or heartbeat) cancels it, otherwise the
   * sweeper closes the session with host_disconnected.
   */
  noteHostSocketClosed(sessionId: string): void {
    const session = this.getById(sessionId);
    if (!session || session.state === "CLOSED") return;
    const conn = this.activeSockets.get(sessionId);
    if (conn && conn.host.size > 0) return;
    if (!this.hostDisconnectedAt.has(sessionId)) {
      this.hostDisconnectedAt.set(sessionId, this.clock.now());
    }
  }

  notifyWs(sessionId: string, message: unknown): void {
    this.notifyWsExcept(sessionId, null, message);
  }

  notifyWsExcept(sessionId: string, excluded: WebSocketLike | null, message: unknown): void {
    const conn = this.activeSockets.get(sessionId);
    if (!conn) return;

    const payload = JSON.stringify(message);
    for (const socket of [...conn.guest, ...conn.host]) {
      if (socket === excluded) continue;
      if (socket.readyState !== 1) continue;
      try {
        socket.send(payload);
      } catch {
        // best effort: skip sockets that already dropped
      }
    }
  }

  registerParticipantSocket(
    sessionId: string,
    participantId: string,
    socket: WebSocketLike,
  ): void {
    let byParticipant = this.participantSockets.get(sessionId);
    if (!byParticipant) {
      byParticipant = new Map();
      this.participantSockets.set(sessionId, byParticipant);
    }
    let sockets = byParticipant.get(participantId);
    if (!sockets) {
      sockets = new Set();
      byParticipant.set(participantId, sockets);
    }
    sockets.add(socket);
  }

  /** Returns true when the participant has no sockets left. */
  unregisterParticipantSocket(
    sessionId: string,
    participantId: string,
    socket: WebSocketLike,
  ): boolean {
    const byParticipant = this.participantSockets.get(sessionId);
    if (!byParticipant) return true;
    const sockets = byParticipant.get(participantId);
    if (!sockets) return true;
    sockets.delete(socket);
    if (sockets.size > 0) return false;
    byParticipant.delete(participantId);
    const presence = this.participantPresence.get(sessionId)?.get(participantId);
    if (presence) presence.offline = true;
    if (byParticipant.size === 0) this.participantSockets.delete(sessionId);
    return true;
  }

  notifyHost(sessionId: string, message: unknown): void {
    const conn = this.activeSockets.get(sessionId);
    if (!conn) return;
    const payload = JSON.stringify(message);
    for (const socket of conn.host) {
      if (socket.readyState !== 1) continue;
      try {
        socket.send(payload);
      } catch {
        // best effort: skip sockets that already dropped
      }
    }
  }

  private sendToHost(message: LoginCodeEvent): void {
    this.notifyHost(message.sessionId, message);
  }

  closeWs(sessionId: string): void {
    const conn = this.activeSockets.get(sessionId);
    if (!conn) return;

    for (const socket of [...conn.guest, ...conn.host]) {
      try {
        socket.close(4000, "Session closed");
      } catch {
        // best effort: socket may already be closed
      }
    }
    this.activeSockets.delete(sessionId);
    this.publishedStatus.delete(sessionId);
  }

  onSessionClosing(listener: (session: Session) => void): () => void {
    this.closingListeners.add(listener);
    return () => { this.closingListeners.delete(listener); };
  }

  // Idempotent closeSession
  async closeSession(sessionId: string, reason: CloseReason = "closed"): Promise<void> {
    const session = this.getById(sessionId);
    if (!session || session.state === "CLOSED") {
      return; // Idempotent!
    }
    this.hostDisconnectedAt.delete(sessionId);

    // 1. Transition to CLOSED
    const closedAt = new Date(this.clock.now());
    transition(session, "CLOSED");
    session.closedReason = reason;
    session.closedAt = closedAt.toISOString();
    this.delete(sessionId);
    this.rememberClosed(session);

    // 2. Abort active uploads and forget the login code
    this.abortUploads(sessionId);
    for (const listener of this.closingListeners) listener(session);
    this.loginCodes.drop(sessionId);
    this.invites.dropSession(sessionId);
    this.textUploadTimes.delete(sessionId);

    // 3. Notify connected WS
    if (session.mode === "twoway") {
      this.notifyWs(sessionId, { type: "session:closed", reason });
    } else {
      this.notifyWs(sessionId, { type: "session_closed", reason });
    }

    // 4. Close connected WS
    this.closeWs(sessionId);

    // 5. Delete session temp folder
    await this.removeSessionDir(sessionId, 1);

    // 6. Remove secrets, files and participants from memory
    session.hostTokenHash = "";
    session.guestCredentialHash = null;
    session.qrTokenHash = null;
    session.ownerToken = undefined;
    session.uploadToken = undefined;
    session.files = [];
    session.participants = [];
    session.hostId = undefined;
    this.participantSockets.delete(sessionId);
    this.participantPresence.delete(sessionId);

    // 7. Emit session_closed event AFTER domain action is complete
    if (this.recorder && this.log) {
      // The recording schema still only knows the legacy reasons; the wire
      // event above keeps the specific one.
      const recordedReason =
        reason === "host_left" || reason === "host_closed" || reason === "user_closed"
          ? "user_closed"
          : "closed";
      safeRecord(
        this.recorder,
        {
          type: "session_closed",
          at: closedAt,
          sessionId,
          reason: recordedReason,
        },
        this.log,
      );
    }
  }

  // Deletes the session directory, falling back to retries with backoff.
  // Only the session id and errno codes are logged, never the absolute path.
  private async removeSessionDir(sessionId: string, attempt: number): Promise<void> {
    try {
      await rm(join(this.tempDir, sessionId), { recursive: true, force: true });
      this.pendingCleanups.delete(sessionId);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (attempt >= this.cleanupRetry.maxAttempts) {
        this.log.error(
          { sessionId, attempts: attempt, code },
          "session cleanup failed, manual removal required",
        );
        this.pendingCleanups.delete(sessionId);
        return;
      }
      const delay = Math.min(
        this.cleanupRetry.initialDelayMs * this.cleanupRetry.baseDelayMs ** (attempt - 1),
        this.cleanupRetry.maxDelayMs,
      );
      this.log.warn(
        { sessionId, attempt, code, retryInMs: delay },
        "session cleanup retry scheduled",
      );
      this.scheduleCleanup(sessionId, attempt + 1, delay);
    }
  }

  private scheduleCleanup(sessionId: string, attempt: number, delayMs: number): void {
    const existing = this.pendingCleanups.get(sessionId);
    if (existing?.timer) clearTimeout(existing.timer);

    // Registered before arming the timer so a sweep or a zero-delay timer can
    // never observe the entry as not-pending.
    const pending: PendingCleanup = { attempts: attempt, timer: null };
    this.pendingCleanups.set(sessionId, pending);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      void this.removeSessionDir(sessionId, pending.attempts);
    }, delayMs);
    pending.timer.unref?.();
  }

  private async retryPendingCleanups(): Promise<void> {
    const due = Array.from(this.pendingCleanups).filter(([, pending]) => !pending.timer);
    await Promise.all(
      due.map(([sessionId, pending]) => this.removeSessionDir(sessionId, pending.attempts)),
    );
  }

  getPendingCleanupIds(): string[] {
    return Array.from(this.pendingCleanups.keys());
  }

  // Sweeper tick()
  tick(): Promise<void> {
    this.runningTick ??= this.runTick().finally(() => { this.runningTick = null; });
    return this.runningTick;
  }

  private async runTick(): Promise<void> {
    await this.retryPendingCleanups();

    const now = this.clock.now();
    // All tombstones have the same TTL and are stored in insertion order.
    for (const closed of this.closedSessions.values()) {
      if (closed.expiresAt > now) break;
      this.delete(closed.id);
    }

    // 1. Check pending WS for 5s timeout
    for (const pending of Array.from(this.pendingSockets)) {
      if (now - pending.connectedAt >= this.timingConfig.wsAuthTimeoutMs) {
        try {
          pending.socket.close(4001, "Auth timeout");
        } catch {
          // best effort: pending socket may already be closed
        }
        this.pendingSockets.delete(pending);
      }
    }

    const closing: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      const hostDisconnectedAt = this.hostDisconnectedAt.get(session.id);
      if (
        hostDisconnectedAt !== undefined &&
        now - hostDisconnectedAt >= this.timingConfig.hostReconnectTimeoutMs
      ) {
        closing.push(this.closeSession(session.id, "host_disconnected"));
        continue;
      }
      if (session.mode === "twoway") {
        if (this.twowayIdleTimeoutMs > 0 && now - Date.parse(session.lastActivity) >= this.twowayIdleTimeoutMs) {
          closing.push(this.closeSession(session.id, "inactivity"));
        } else {
          this.expireParticipantPresence(session.id, now);
          this.publishStatus(session);
        }
        continue;
      }
      // Guest checks
      const guestPresent =
        session.lastSeen.guest !== null &&
        now - session.lastSeen.guest <= this.timingConfig.heartbeatTimeoutMs;

      if (session.state === "PAIRED" || session.state === "TRANSFERRING") {
        if (!guestPresent) {
          transition(session, "DISCONNECTED");
          this.abortUploads(session.id);
          this.update(session);
        }
      } else if (session.state === "DISCONNECTED") {
        if (guestPresent) {
          transition(session, "PAIRED");
          this.update(session);
        }
      }
      this.publishStatus(session);
    }

    this.loginCodes.tick();
    this.loginGuard.sweep(this.sessions);
    await Promise.all(closing);
  }

  startSweeper(intervalMs = 1000): void {
    if (this.sweeperTimer) return;
    this.sweeperTimer = setInterval(() => {
      void this.tick().catch(() => this.log?.error("session sweep failed"));
    }, intervalMs);
    if (this.sweeperTimer.unref) {
      this.sweeperTimer.unref();
    }
  }

  shutdown(): void {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
    for (const pending of this.pendingCleanups.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pendingCleanups.clear();
    this.invites.clear();
    this.pendingSockets.clear();
    this.activeSockets.clear();
    this.publishedStatus.clear();
    this.participantSockets.clear();
    this.participantPresence.clear();
    this.hostDisconnectedAt.clear();
    this.activeUploadControllers.clear();
    this.textUploadTimes.clear();
  }

  stopSweeper(): void {
    this.shutdown();
  }
}
