export {};
type Event = {
	seq: number;
	type: string;
	seat: { id: string; label: string; kind: string };
	at: string;
	data: { text?: string; seat_id?: string | null; task_seq?: number; owner?: string };
};
type Result = {
	events: Event[];
	cursor: number;
	has_more: boolean;
	leader?: string | null;
	participants?: Event["seat"][];
};
type Identity = { id: string; label: string; kind: string; rooms: string[] };

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = element("status");
const connection = element("connection");
const message = element<HTMLTextAreaElement>("message");
let seatKey = "";
let identity: Identity;
let room = "";
let cursor = 0;
let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempts = 0;
let syncQueue: Promise<void> = Promise.resolve();
let pending: { text: string; action: string; request_id: string } | undefined;

async function api(action: string, data: unknown = {}): Promise<Result> {
	const response = await fetch(`/api/rooms/${room}/${action}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Iruba-Seat-Key": seatKey },
		body: JSON.stringify(data),
	});
	if (!response.ok)
		throw new Error(
			"操作できませんでした。座席キー・権限・接続を確認し、少し待って再試行してください。",
		);
	return response.json();
}

function render(result: Result) {
	for (const event of result.events) {
		if (event.seq <= cursor) continue;
		const item = document.createElement("li");
		item.dataset.seq = String(event.seq);
		const meta = document.createElement("div");
		meta.className = "event-meta";
		const author = document.createElement("strong");
		author.textContent = `${event.seat.label} · ${event.seat.kind === "human" ? "人間" : "AI"}`;
		const time = document.createElement("time");
		time.dateTime = event.at;
		time.textContent = `${new Date(event.at).toLocaleString("ja-JP")} · #${event.seq}`;
		meta.append(author, time);
		item.append(meta);
		const text = document.createElement("p");
		if (event.type === "post" || event.type === "task")
			text.textContent = `${event.type === "task" ? "タスク: " : ""}${event.data.text}`;
		else {
			text.className = "system";
			const descriptions: Record<string, string> = {
				join: "部屋に参加しました。",
				leader: event.data.seat_id
					? `leader を ${event.data.seat_id} に任命しました。`
					: "leader を解除しました。",
				claim: `タスク #${event.data.task_seq} を引き受けました。`,
			};
			text.textContent = descriptions[event.type] ?? event.type;
		}
		item.append(text);
		if (event.type === "task") {
			const claim = document.createElement("button");
			claim.type = "button";
			claim.textContent = "このタスクを引き受ける";
			claim.dataset.task = String(event.seq);
			const request_id = crypto.randomUUID();
			claim.addEventListener("click", () =>
				run(async () => {
					const result = (await api("claim_task", {
						task_seq: event.seq,
						request_id,
					})) as Result & { claimed: boolean; owner: string };
					status.textContent = result.claimed
						? "タスクを引き受けました。"
						: `このタスクは ${result.owner} が引き受けています。`;
					await sync();
				}),
			);
			item.append(claim);
		}
		if (event.type === "claim") {
			const previous = document.querySelector<HTMLButtonElement>(
				`button[data-task="${Number(event.data.task_seq)}"]`,
			);
			if (previous) {
				previous.disabled = true;
				previous.textContent = `担当: ${event.data.owner}`;
			}
		}
		element("events").append(item);
		cursor = event.seq;
	}
	element("cursor").textContent = `#${cursor}`;
	element("empty").hidden = !!document.querySelector("#events li:not(:has(.system))");
	if (result.participants) {
		element("participants").replaceChildren();
		const select = element<HTMLSelectElement>("leader");
		const chosen = select.value;
		select.replaceChildren(new Option("未任命", ""));
		for (const participant of result.participants) {
			const item = document.createElement("li");
			item.textContent = `${participant.label} (${participant.kind === "human" ? "人間" : "AI"})`;
			element("participants").append(item);
			select.add(new Option(participant.label, participant.id));
		}
		select.value = chosen;
		element("leader-status").textContent =
			`leader: ${result.participants.find((participant) => participant.id === result.leader)?.label ?? "未任命"}`;
	}
}

function sync() {
	const currentRoom = room;
	syncQueue = syncQueue
		.catch(() => {})
		.then(async () => {
			let result: Result;
			do {
				result = await api("read", { after_seq: cursor });
				if (room !== currentRoom) return;
				render(result);
			} while (result.has_more);
		});
	return syncQueue;
}

function closeSocket() {
	clearTimeout(reconnectTimer);
	if (socket) {
		socket.onclose = null;
		socket.close();
		socket = undefined;
	}
}

function openSocket() {
	closeSocket();
	const url = new URL(`/api/rooms/${room}/ws`, location.href);
	url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
	socket = new WebSocket(url, ["iruba", `seat.${seatKey}`]);
	socket.onopen = () => {
		connection.textContent = "接続中";
		reconnectAttempts = 0;
		run(sync);
	};
	socket.onmessage = () => run(sync);
	socket.onerror = () => {
		connection.textContent = "更新を受信できません。再接続でログを取得できます。";
	};
	socket.onclose = () => {
		connection.textContent = "再接続待ち";
		if (reconnectAttempts >= 5) {
			connection.textContent = "切断中 · 再接続ボタンで再開";
			return;
		}
		reconnectTimer = setTimeout(
			() =>
				run(async () => {
					await sync();
					openSocket();
				}),
			Math.min(30_000, 1000 * 2 ** reconnectAttempts++),
		);
	};
}

async function enterRoom() {
	closeSocket();
	await syncQueue.catch(() => {});
	room = element<HTMLSelectElement>("room").value;
	cursor = 0;
	element("events").replaceChildren();
	element("conversation").textContent = room;
	const joined = await api("join", { after_seq: 0 });
	render(joined);
	if (joined.has_more) await sync();
	element("entry").hidden = true;
	element("workspace").hidden = false;
	element("appoint").hidden = identity.kind !== "human";
	openSocket();
}

function run(action: () => Promise<unknown>) {
	void action().catch((error: unknown) => {
		status.textContent = error instanceof Error ? error.message : "操作できませんでした。";
	});
}

element<HTMLFormElement>("connect").addEventListener("submit", (event) => {
	event.preventDefault();
	run(async () => {
		seatKey = element<HTMLInputElement>("seat-key").value;
		if (!/^[a-zA-Z0-9_-]{8,256}$/.test(seatKey))
			throw new Error("座席キーの形式を確認してください。");
		const response = await fetch("/api/me", { headers: { "X-Iruba-Seat-Key": seatKey } });
		if (!response.ok) throw new Error("この座席には接続できません。キーを確認してください。");
		identity = await response.json();
		element("identity").textContent =
			`${identity.label} · ${identity.kind === "human" ? "人間" : "AI"}`;
		element<HTMLSelectElement>("room").replaceChildren(
			...identity.rooms.map((name) => new Option(name, name)),
		);
		await enterRoom();
		element<HTMLInputElement>("seat-key").value = "";
		status.textContent = "部屋に接続しました。";
	});
});

element<HTMLFormElement>("choose-room").addEventListener("submit", (event) => {
	event.preventDefault();
	run(enterRoom);
});
async function submit(action: string) {
	if (!message.reportValidity()) return;
	if (!pending || pending.text !== message.value || pending.action !== action)
		pending = { text: message.value, action, request_id: crypto.randomUUID() };
	const draft = pending;
	const buttons = document.querySelectorAll<HTMLButtonElement>("#compose button");
	buttons.forEach((button) => {
		button.disabled = true;
	});
	message.readOnly = true;
	try {
		await api(action, { text: draft.text, request_id: draft.request_id });
		message.value = "";
		pending = undefined;
		status.textContent = action === "post" ? "投稿しました。" : "タスクを作成しました。";
		await sync();
	} finally {
		buttons.forEach((button) => {
			button.disabled = false;
		});
		message.readOnly = false;
	}
}
element<HTMLFormElement>("compose").addEventListener("submit", (event) => {
	event.preventDefault();
	run(() => submit("post"));
});
element("create-task").addEventListener("click", () => run(() => submit("create_task")));
element<HTMLFormElement>("appoint").addEventListener("submit", (event) => {
	event.preventDefault();
	run(async () => {
		await api("appoint_leader", {
			seat_id: element<HTMLSelectElement>("leader").value || null,
			request_id: crypto.randomUUID(),
		});
		await sync();
	});
});
element("reconnect").addEventListener("click", () =>
	run(async () => {
		reconnectAttempts = 0;
		await sync();
		openSocket();
	}),
);
element("disconnect").addEventListener("click", () => {
	closeSocket();
	seatKey = "";
	location.reload();
});
window.addEventListener("pagehide", closeSocket);
