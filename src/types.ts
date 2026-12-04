import type { Room } from "./room";

export interface Seat {
	id: string;
	label: string;
	kind: "human" | "agent";
	subject: string;
	keyHash: string;
	rooms: string[];
	canCreate: boolean;
}

export interface Env {
	ROOMS: DurableObjectNamespace<Room>;
	ASSETS: Fetcher;
	LOCAL_MODE: string;
	ACCESS_ISSUER?: string;
	ACCESS_AUD?: string;
	CANONICAL_ORIGIN?: string;
	SEATS?: string;
}

export interface Event {
	seq: number;
	type: string;
	seat: { id: string; label: string; kind: "human" | "agent" };
	at: string;
	data: {
		text?: string;
		mentions?: string[];
		task_seq?: number;
		owner?: string;
		seat_id?: string | null;
	};
}

export interface Result {
	error?: string;
	status?: string;
	events: Event[];
	cursor: number;
	has_more: boolean;
	leader?: string | null;
	participants?: Event["seat"][];
	event?: Event;
	claimed?: boolean;
	owner?: string;
}
