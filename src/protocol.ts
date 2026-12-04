import { z } from "zod";

export const workspaceName = "iruba:workspace:v2";
export const retention = 7 * 24 * 60 * 60 * 1000;
export const roomName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0);
const participant = z.uuid();
export const createSchema = z.strictObject({ room: roomName });
export const shapes = {
	join: {
		name: z.string().trim().min(1).max(80),
		after_seq: cursor,
		participant_id: participant.optional(),
	},
	leave: { participant_id: participant },
	read: { after_seq: cursor },
	post: {
		participant_id: participant,
		text: z.string().min(1).max(8192),
		mentions: z.array(z.string().max(64)).max(16).default([]),
		request_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
	},
	wait: { participant_id: participant, after_seq: cursor },
};
export type Action = keyof typeof shapes;
export const actions = Object.keys(shapes) as Action[];
