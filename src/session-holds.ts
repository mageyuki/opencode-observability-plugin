/**
 * Which plugin instance holds a session, in the client the instances of one
 * process share (spec D3, D4).
 *
 * OpenCode 2 creates one plugin instance per location and disposes it when
 * the location is evicted, while the trace state lives in the shared client.
 * An instance therefore ends and forgets only the sessions it holds when it
 * is disposed, and only the holding instance lets events change a session.
 *
 * Any live instance may take a session that nobody holds: then no instance
 * is tracing it, so taking it cannot end another instance's turn. A held
 * session moves to another instance only through a hook of an instance at
 * the session's current location, as recorded from `session.moved` (until a
 * move is recorded every instance qualifies, and so does an instance whose
 * location is unknown). An instance at the recorded location therefore takes
 * the session back at its first hook, and an old location's late hooks and
 * events cannot take it from the holder (spec D3, rev6).
 *
 * Since upstream v0.7.0 the plugin's callbacks wait on OpenCode before they
 * write. The table therefore also remembers which sessions were deleted, and
 * keeps one grant per uninterrupted hold, so that a callback that waited can
 * check both in the step that writes (design §11).
 */

// Marks clients built by this package; a client of another build has no
// session holds, and the plugin then only flushes on disposal (spec D7).
export const SESSION_HOLDS: unique symbol = Symbol.for(
  "langfuse.opencode.sessionHolds.v1",
);

// The same bound as the version history's sessions.
const MAX_LOCATIONS = 2000;
// The same bound as the locations and the version history's sessions.
const MAX_DELETED = 2000;

type Location = { readonly key: string; readonly directory: string };
type Holder = { readonly location: Location | undefined; closed: boolean };
// One uninterrupted hold of a session by one instance. A new grant is made
// only when the holder changes or a session nobody holds is taken, so a run
// event that waited can tell its own hold from a later one (design §11).
type Grant = { readonly holder: Holder };

// OpenCode tells locations apart by directory and workspace.
const parseLocation = (location: unknown): Location | undefined => {
  if (typeof location !== "object" || location === null) {
    return undefined;
  }
  const directory: unknown = Reflect.get(location, "directory");
  if (typeof directory !== "string") {
    return undefined;
  }
  const workspaceID: unknown = Reflect.get(location, "workspaceID");
  return {
    key: JSON.stringify([
      directory,
      typeof workspaceID === "string" ? workspaceID : null,
    ]),
    directory,
  };
};

export class SessionHoldTable {
  private readonly holders = new Map<string, Grant>();
  // Sessions deleted through `deleted`, newest last. Session IDs are not
  // reused, so a marked session never becomes valid again; a reset keeps them.
  private readonly deletedSessions = new Set<string>();
  // The current location of each moved session, with the sequence of the
  // move it was recorded from.
  private readonly locations = new Map<
    string,
    { readonly location: Location; readonly seq: number }
  >();
  private readonly end: (sessionID: string) => void;
  private readonly forget: (
    sessionID: string,
    keepSessionFacts: boolean,
  ) => void;

  constructor(input: {
    end: (sessionID: string) => void;
    forget: (sessionID: string, keepSessionFacts: boolean) => void;
  }) {
    this.end = input.end;
    this.forget = input.forget;
  }

  // Gives the session to `holder`, keeping the grant when it already holds it.
  private take(sessionID: string, holder: Holder) {
    if (this.holders.get(sessionID)?.holder !== holder) {
      this.holders.set(sessionID, { holder });
    }
  }

  /** The holds of one plugin instance at `location` (its `ctx.location`). */
  open(location: unknown) {
    const holder: Holder = { location: parseLocation(location), closed: false };
    const atCurrentLocation = (sessionID: string) => {
      const current = this.locations.get(sessionID);
      return (
        current === undefined ||
        holder.location === undefined ||
        current.location.key === holder.location.key
      );
    };

    return {
      /** A hook of the session ran on this instance (spec D3 R2). */
      hook: (sessionID: string) => {
        // A deleted session takes no hold (design §11).
        if (this.deletedSessions.has(sessionID)) {
          return;
        }
        if (
          !holder.closed &&
          (!this.holders.has(sessionID) || atCurrentLocation(sessionID))
        ) {
          this.take(sessionID, holder);
        }
      },
      /** Whether this instance may apply an event of the session (R3). */
      event: (sessionID: string) => {
        // No event of a deleted session is applied (design §11).
        if (this.deletedSessions.has(sessionID)) {
          return false;
        }
        const current = this.holders.get(sessionID);
        if (current?.holder === holder) {
          return true;
        }
        if (current !== undefined || holder.closed) {
          return false;
        }
        this.take(sessionID, holder);
        return true;
      },
      /** `session.moved`: records the session's current location (F). */
      moved: (sessionID: string, location: unknown, seq: number) => {
        // A deleted session has no location and no holder (design §11).
        if (this.deletedSessions.has(sessionID)) {
          return;
        }
        const target = parseLocation(location);
        const recorded = this.locations.get(sessionID);
        if (
          target === undefined ||
          (recorded !== undefined && seq < recorded.seq)
        ) {
          return;
        }
        this.locations.delete(sessionID);
        this.locations.set(sessionID, { location: target, seq });
        for (const oldest of this.locations.keys()) {
          if (this.locations.size <= MAX_LOCATIONS) {
            break;
          }
          this.locations.delete(oldest);
        }

        // A disposed instance still records the move and lets go of a hold
        // at another location, but takes nothing (rev6).
        if (
          !holder.closed &&
          (holder.location === undefined || holder.location.key === target.key)
        ) {
          this.take(sessionID, holder);
          return;
        }
        const current = this.holders.get(sessionID)?.holder.location;
        if (current !== undefined && current.key !== target.key) {
          this.holders.delete(sessionID);
        }
      },
      /**
       * The start of the disposal: the instance takes no more sessions. Its
       * holds last until the release, so an event it already admitted
       * finishes (design §11).
       */
      close: () => {
        holder.closed = true;
      },
      /**
       * `session.deleted`: marks the session deleted for every instance, then
       * forgets it, whoever holds it (R4, design §11).
       */
      deleted: (sessionID: string) => {
        this.deletedSessions.delete(sessionID);
        this.deletedSessions.add(sessionID);
        for (const oldest of this.deletedSessions) {
          if (this.deletedSessions.size <= MAX_DELETED) {
            break;
          }
          this.deletedSessions.delete(oldest);
        }
        this.forget(sessionID, false);
      },
      /**
       * Whether the session was deleted; a callback that waited checks it
       * before writing (design §11).
       */
      gone: (sessionID: string) => this.deletedSessions.has(sessionID),
      /**
       * This instance's current hold of the session, if any. A run event
       * reads it in the step its admission happened (design §11).
       */
      grant: (sessionID: string) => {
        const current = this.holders.get(sessionID);
        return current?.holder === holder ? current : undefined;
      },
      /**
       * Whether the session is still held by that same hold, without
       * interruption: not after a transfer, a release, a deletion, a move
       * away, or a later hold by the same instance. Never claims
       * (design §11).
       */
      current: (sessionID: string, grant: Grant | undefined) =>
        // When nobody holds the session the table also answers `undefined`.
        grant !== undefined && this.holders.get(sessionID) === grant,
      /**
       * Disposal: ends and forgets the sessions this instance holds, keeping
       * their history, parent link and location (spec D4).
       */
      release: () => {
        const held = Array.from(this.holders)
          .filter(([, current]) => current.holder === holder)
          .map(([sessionID]) => sessionID);
        for (const sessionID of held) {
          this.end(sessionID);
          this.forget(sessionID, true);
        }
      },
    };
  }

  /** Called by the client when it forgets a session. */
  drop(sessionID: string, keepLocation: boolean) {
    this.holders.delete(sessionID);
    if (!keepLocation) {
      this.locations.delete(sessionID);
    }
  }

  // A reset does not bring a deleted session back: the marks stay.
  clear() {
    this.holders.clear();
    this.locations.clear();
  }

  /** Test-only: the directories of the session's location and holder. */
  debugSession(sessionID: string) {
    const grant = this.holders.get(sessionID);
    return {
      location: this.locations.get(sessionID)?.location.directory,
      holder:
        grant === undefined
          ? undefined
          : (grant.holder.location?.directory ?? "(unknown location)"),
    };
  }
}

type SessionHolds = ReturnType<SessionHoldTable["open"]>;

const isSessionHolds = (value: unknown): value is SessionHolds =>
  typeof value === "object" &&
  value !== null &&
  // A table of an older build lacks `gone`, `grant` and `current`; the plugin
  // then runs without holds rather than with a half-capable handle.
  (
    [
      "hook",
      "event",
      "moved",
      "close",
      "deleted",
      "release",
      "gone",
      "grant",
      "current",
    ] as const
  ).every((key) => typeof Reflect.get(value, key) === "function");

/**
 * The holds of a plugin instance, when the shared client has them. The
 * client may come from another build, so its shape is checked at run time.
 */
export const openSessionHolds = (client: object, location: unknown) => {
  const table: unknown = Reflect.get(client, SESSION_HOLDS);
  if (typeof table !== "object" || table === null) {
    return undefined;
  }
  const open: unknown = Reflect.get(table, "open");
  if (typeof open !== "function") {
    return undefined;
  }
  const holds: unknown = Reflect.apply(open, table, [location]);
  return isSessionHolds(holds) ? holds : undefined;
};
