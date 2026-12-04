import type { Room } from "./room";

export interface Env {
	ROOMS: DurableObjectNamespace<Room>;
	ASSETS: Fetcher;
	LOCAL_MODE: string;
	ACCESS_ISSUER?: string;
	ACCESS_AUD?: string;
	CANONICAL_ORIGIN?: string;
}

export type Participant = {
	id: string;
	label: string;
	kind: "human" | "agent";
};

export interface Event {
	seq: number;
	type: "post";
	seat: Participant;
	at: string;
	data: { text: string; mentions: string[] };
}

export type RoomInfo = {
	room: string;
	created_at: number;
	expires_at: number;
};

export interface Result {
	error?: string;
	status?: string;
	events: Event[];
	cursor: number;
	has_more: boolean;
	participants?: Participant[];
	participant_id?: string;
	event?: Event;
}
