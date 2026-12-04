import type { Room } from "./room";

export interface Env {
	ROOMS: DurableObjectNamespace<Room>;
	ASSETS: Fetcher;
	LOCAL_MODE: string;
	ACCESS_ISSUER?: string;
	ACCESS_AUD?: string;
	CANONICAL_ORIGIN?: string;
}

export type { Event, Participant, Result, RoomInfo } from "./messages";
