import { avatarLetter } from "./presentation";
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
let roomEpoch = 0;
const workspace = element("workspace");
const transcript = element("transcript");
const phone = matchMedia("(max-width: 650px)");
const overlayDetails = matchMedia("(max-width: 940px)");
const details = element("details");
const list = element("room-list");
let pending: { text: string; action: string; request_id: string } | undefined;

async function api(action: string, data: unknown = {}, target = room): Promise<Result> {
	const response = await fetch(`/api/rooms/${target}/${action}`, {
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

function avatar(label: string, kind: string) {
	const icon = document.createElement("span");
	icon.className = "avatar";
	icon.setAttribute("aria-hidden", "true");
	icon.dataset.kind = kind;
	icon.textContent = avatarLetter(label);
	return icon;
}

function render(result: Result) {
	const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 100;
	for (const event of result.events) {
		if (event.seq <= cursor) continue;
		const item = document.createElement("li");
		item.dataset.seq = String(event.seq);
		const meta = document.createElement("div");
		meta.className = "event-meta";
		const author = document.createElement("strong");
		author.textContent = event.seat.label;
		const kind = document.createElement("span");
		kind.className = "kind";
		kind.textContent = event.seat.kind === "human" ? "人間" : "AI";
		const time = document.createElement("time");
		time.dateTime = event.at;
		time.textContent = `${new Date(event.at).toLocaleString("ja-JP")} · #${event.seq}`;
		meta.append(author, kind, time);
		item.append(avatar(event.seat.label, event.seat.kind), meta);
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
			item.append(
				avatar(participant.label, participant.kind),
				participant.label,
				participant.kind === "human" ? " · 人間" : " · AI",
			);
			element("participants").append(item);
			select.add(new Option(participant.label, participant.id));
		}
		select.value = chosen;
		element("leader-status").textContent =
			`leader: ${result.participants.find((participant) => participant.id === result.leader)?.label ?? "未任命"}`;
	}
	if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
}

function sync() {
	const currentRoom = room;
	const epoch = roomEpoch;
	syncQueue = syncQueue
		.catch(() => {})
		.then(async () => {
			if (epoch !== roomEpoch) return;
			let result: Result;
			do {
				result = await api("read", { after_seq: cursor }, currentRoom);
				if (epoch !== roomEpoch) return;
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

async function enterRoom(nextRoom: string) {
	closeSocket();
	const epoch = ++roomEpoch;
	syncQueue = Promise.resolve();
	connection.textContent = "接続しています…";
	const joined = await api("join", { after_seq: 0 }, nextRoom);
	if (epoch !== roomEpoch) return;
	if (room !== nextRoom) {
		message.value = "";
		pending = undefined;
	}
	room = nextRoom;
	cursor = 0;
	element("events").replaceChildren();
	element("conversation").textContent = room;
	element("empty").hidden = false;
	for (const button of list.querySelectorAll<HTMLButtonElement>("button")) {
		if (button.value === room) button.setAttribute("aria-current", "page");
		else button.removeAttribute("aria-current");
	}
	render(joined);
	if (joined.has_more) await sync();
	if (epoch !== roomEpoch) return;
	element("entry").hidden = true;
	workspace.hidden = false;
	element("appoint").hidden = identity.kind !== "human";
	setDrawer();
	transcript.scrollTop = transcript.scrollHeight;
	element("conversation").focus({ preventScroll: true });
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
		list.replaceChildren(
			...identity.rooms.map((name) => {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "room-button";
				button.textContent = `# ${name}`;
				button.value = name;
				button.addEventListener("click", () => run(() => enterRoom(name)));
				return button;
			}),
		);
		if (!identity.rooms[0]) throw new Error("入れる部屋がありません。");
		await enterRoom(identity.rooms[0]);
		element<HTMLInputElement>("seat-key").value = "";
	});
});

function setDrawer(which?: "rooms" | "details") {
	if (which) workspace.dataset.drawer = which;
	else delete workspace.dataset.drawer;
	const roomsOpen = which === "rooms";
	element("rooms-open").setAttribute("aria-expanded", String(roomsOpen));
	element("backdrop").hidden = !which;
	if (overlayDetails.matches) details.hidden = which !== "details";
	element("details-toggle").setAttribute("aria-expanded", String(!details.hidden));
	element("room-sidebar").inert = phone.matches && !roomsOpen;
}
function closeDrawer() {
	const from = workspace.dataset.drawer;
	setDrawer();
	if (from) element(from === "rooms" ? "rooms-open" : "details-toggle").focus();
}
overlayDetails.addEventListener("change", () => {
	details.hidden = overlayDetails.matches;
	setDrawer();
});
phone.addEventListener("change", () => setDrawer());
details.hidden = overlayDetails.matches;
setDrawer();
element("rooms-open").addEventListener("click", () => {
	setDrawer("rooms");
	(list.querySelector<HTMLElement>('[aria-current="page"]') ?? element("rooms-close")).focus();
});
element("rooms-close").addEventListener("click", closeDrawer);
element("backdrop").addEventListener("click", closeDrawer);
element("details-toggle").addEventListener("click", () => {
	if (overlayDetails.matches) {
		if (workspace.dataset.drawer === "details") closeDrawer();
		else {
			setDrawer("details");
			element("details-close").focus();
		}
	} else {
		details.hidden = !details.hidden;
		element("details-toggle").setAttribute("aria-expanded", String(!details.hidden));
	}
});
element("details-close").addEventListener("click", () => {
	details.hidden = true;
	closeDrawer();
	element("details-toggle").focus();
});
window.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && workspace.dataset.drawer) closeDrawer();
});

async function submit(action: string) {
	if (!message.reportValidity()) return;
	if (!pending || pending.text !== message.value || pending.action !== action)
		pending = { text: message.value, action, request_id: crypto.randomUUID() };
	const draft = pending;
	const epoch = roomEpoch;
	const buttons = document.querySelectorAll<HTMLButtonElement>("#compose button");
	buttons.forEach((button) => {
		button.disabled = true;
	});
	message.readOnly = true;
	try {
		await api(action, { text: draft.text, request_id: draft.request_id });
		if (epoch !== roomEpoch) return;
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
		const epoch = roomEpoch;
		await sync();
		if (epoch === roomEpoch) openSocket();
	}),
);
element("disconnect").addEventListener("click", () => {
	closeSocket();
	seatKey = "";
	location.reload();
});
window.addEventListener("pagehide", closeSocket);
