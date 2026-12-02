import type RedisSessions from "./index";
import type { Session, SessionDataShape, SetData } from "./types";

/**
 * The sessions of one app. Same methods as `RedisSessions`, without the `app` parameter.
 * Create it with `rs.app("myapp")`.
 *
 * @example
 * const sessions = rs.app("myapp");
 * const { token } = await sessions.create({ id: "user1", ip: "127.0.0.1" });
 * const session = await sessions.get({ token });
 */
export class RedisSessionsApp<SessionData extends SessionDataShape> {
	/** The app name of these sessions. */
	public readonly app: string;
	private readonly rs: RedisSessions<SessionData>;

	constructor(rs: RedisSessions<SessionData>, app: string) {
		this.rs = rs;
		this.app = app;
	}

	/** Number of active users (unique ids) within the last `deltaTime` seconds. See `RedisSessions.activity`. */
	public activity(options: { deltaTime: number }): Promise<{ activity: number }> {
		return this.rs.activity({ ...options, app: this.app });
	}

	/** Creates a session. See `RedisSessions.create`. */
	public create(options: {
		id: string;
		ip: string;
		ttl?: number | undefined;
		d?: SessionData | undefined;
		no_resave?: boolean | undefined;
	}): Promise<{ token: string }> {
		return this.rs.create({ ...options, app: this.app });
	}

	/** Gets a session. See `RedisSessions.get`. */
	public get(options: { token: string }): Promise<Session<SessionData> | null> {
		return this.rs.get({ token: options.token, app: this.app });
	}

	/** Kills a session. See `RedisSessions.kill`. */
	public kill(options: { token: string }): Promise<{ kill: number }> {
		return this.rs.kill({ token: options.token, app: this.app });
	}

	/** Kills all sessions of the app. See `RedisSessions.killall`. */
	public killall(): Promise<{ kill: number }> {
		return this.rs.killall({ app: this.app });
	}

	/** Kills all sessions of an id. See `RedisSessions.killsoid`. */
	public killsoid(options: { id: string }): Promise<{ kill: number }> {
		return this.rs.killsoid({ id: options.id, app: this.app });
	}

	/** Sets, changes or deletes keys of the session data. See `RedisSessions.set`. */
	public set(options: { token: string; d: SetData<SessionData>; no_resave?: boolean | undefined }): Promise<Session<SessionData> | null> {
		return this.rs.set({ ...options, app: this.app });
	}

	/** Sessions that were active within the last `deltaTime` seconds. See `RedisSessions.soapp`. */
	public soapp(options: { deltaTime: number }): Promise<{ sessions: Session<SessionData>[] }> {
		return this.rs.soapp({ ...options, app: this.app });
	}

	/** All sessions of an id. See `RedisSessions.soid`. */
	public soid(options: { id: string }): Promise<{ sessions: Session<SessionData>[] }> {
		return this.rs.soid({ id: options.id, app: this.app });
	}
}
