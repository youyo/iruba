import { avatarLetter } from "./presentation";
import type { Result, RoomInfo } from "../src/messages";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = element("status");
const connection = element("connection");
const message = element<HTMLTextAreaElement>("message");
const composer = element<HTMLFormElement>("compose");
const postMessage = element<HTMLButtonElement>("post-message");
const workspace = element("workspace");
const transcript = element("transcript");
const phone = matchMedia("(max-width: 650px)");
const overlayDetails = matchMedia("(max-width: 940px)");
const details = element("details");
const list = element("room-list");
const displayName = element<HTMLInputElement>("display-name");
displayName.value = sessionStorage.getItem("iruba-name") ?? "";
// iOS can resize the visual viewport (e.g. keyboard) without changing 100dvh.
const viewport = window.visualViewport;
function fitPhoneViewport() {
	if (!phone.matches || !viewport || Math.abs(viewport.scale - 1) > 0.02) {
		workspace.style.removeProperty("--phone-viewport-height");
		return;
	}
	workspace.style.setProperty("--phone-viewport-height", `${Math.floor(viewport.height)}px`);
}
viewport?.addEventListener("resize", fitPhoneViewport);
phone.addEventListener("change", fitPhoneViewport);
window.addEventListener("pageshow", fitPhoneViewport);
fitPhoneViewport();
let label = "";
let room = "";
let participant = "";
let cursor = 0;
let rooms: RoomInfo[] = [];
let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempts = 0;
let syncQueue: Promise<void> = Promise.resolve();
let roomEpoch = 0;
let listEpoch = 0;
let pending: { text: string; request_id: string } | undefined;
function fitMessage() {
	postMessage.disabled = message.readOnly || !message.value.trim();
	if (composer.hidden) return;
	const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
	message.style.height = "0";
	message.style.height = `${message.scrollHeight}px`;
	if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
}
message.addEventListener("input", fitMessage);
let lastComposerWidth = 0;
new ResizeObserver(([entry]) => {
	if (entry.contentRect.width === lastComposerWidth) return;
	lastComposerWidth = entry.contentRect.width;
	fitMessage();
}).observe(composer);

class ApiError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

async function json<T>(path: string, data?: unknown, keepalive = false): Promise<T> {
	const response = await fetch(
		path,
		data === undefined
			? {}
			: {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(data),
					keepalive,
				},
	);
	if (!response.ok) {
		const result = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new ApiError(
			response.status,
			result?.error ?? "操作できませんでした。接続と Access 認証を確認してください。",
		);
	}
	return response.json();
}

function api(action: string, data: unknown = {}, target = room) {
	return json<Result>(`/api/rooms/${target}/${action}`, data);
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
		kind.textContent = event.seat.kind === "human" ? "Web" : "MCP";
		const time = document.createElement("time");
		time.dateTime = event.at;
		time.textContent = `${new Date(event.at).toLocaleString("ja-JP")} · #${event.seq}`;
		meta.append(author, kind, time);
		const text = document.createElement("p");
		text.textContent = event.data.text;
		item.append(avatar(event.seat.label, event.seat.kind), meta, text);
		element("events").append(item);
		cursor = event.seq;
	}
	element("cursor").textContent = `#${cursor}`;
	element("empty").hidden = cursor > 0;
	if (result.participants) {
		element("participants").replaceChildren(
			...result.participants.map((p) => {
				const item = document.createElement("li");
				item.append(avatar(p.label, p.kind), p.label, p.kind === "human" ? " · Web" : " · MCP");
				return item;
			}),
		);
	}
	if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
}

function updateSelection() {
	for (const button of list.querySelectorAll<HTMLButtonElement>("button")) {
		if (button.value === room) button.setAttribute("aria-current", "page");
		else button.removeAttribute("aria-current");
	}
	const expires = rooms.find((item) => item.room === room)?.expires_at;
	element("expiry").textContent = expires
		? new Date(expires).toLocaleString("ja-JP")
		: "作成または最後の投稿から7日";
}

function forgetRoom() {
	closeSocket();
	++roomEpoch;
	room = "";
	participant = "";
	cursor = 0;
	pending = undefined;
	message.value = "";
	composer.hidden = true;
	element("events").replaceChildren();
	element("participants").replaceChildren();
	element("cursor").textContent = "#0";
	element("empty").hidden = false;
	element("empty").textContent = "左の一覧から部屋を選ぶか、新しい部屋を作ってください。";
	element("conversation").textContent = "部屋を選ぶ";
	connection.textContent = "未接続";
	updateSelection();
}

async function refreshRooms() {
	const epoch = ++listEpoch;
	const result = await json<{ rooms: RoomInfo[] }>("/api/rooms");
	if (epoch !== listEpoch) return;
	rooms = result.rooms;
	if (room && !rooms.some((item) => item.room === room)) {
		forgetRoom();
		status.textContent = "部屋の保存期限が過ぎたか、利用できなくなりました。";
	}
	const oldNames = Array.from(list.querySelectorAll("button"), (button) => button.value);
	if (oldNames.join(",") !== rooms.map((item) => item.room).join(",")) {
		list.replaceChildren(
			...rooms.map(({ room: name }) => {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "room-button";
				button.textContent = `# ${name}`;
				button.value = name;
				button.addEventListener("click", () => run(() => enterRoom(name)));
				return button;
			}),
		);
	}
	updateSelection();
}

function sync() {
	const currentRoom = room;
	const epoch = roomEpoch;
	if (!currentRoom) return Promise.resolve();
	syncQueue = syncQueue
		.catch(() => {})
		.then(async () => {
			if (epoch !== roomEpoch) return;
			let result: Result;
			do {
				try {
					result = await api("read", { after_seq: cursor }, currentRoom);
				} catch (error) {
					if (epoch === roomEpoch && error instanceof ApiError && error.code === 404)
						await refreshRooms();
					throw error;
				}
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
	if (!room) return;
	closeSocket();
	const epoch = roomEpoch;
	const url = new URL(`/api/rooms/${room}/ws`, location.href);
	url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
	socket = new WebSocket(url, ["iruba"]);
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
		if (epoch !== roomEpoch) return;
		connection.textContent = "再接続待ち";
		if (reconnectAttempts >= 5) {
			connection.textContent = "切断中 · 再接続ボタンで再開";
			return;
		}
		reconnectTimer = setTimeout(
			() =>
				run(async () => {
					await sync();
					if (epoch === roomEpoch) openSocket();
				}),
			Math.min(30_000, 1000 * 2 ** reconnectAttempts++),
		);
	};
}

async function enterRoom(nextRoom: string) {
	if (room === nextRoom && participant) {
		setDrawer();
		return;
	}
	const epoch = ++roomEpoch;
	const previous = { room, participant };
	const id = sessionStorage.getItem(`iruba-in:${nextRoom}`);
	const input = { name: label, after_seq: 0 };
	let joined: Result;
	try {
		joined = await api("join", { ...input, ...(id ? { participant_id: id } : {}) }, nextRoom);
	} catch (error) {
		if (!id || !(error instanceof ApiError) || error.code !== 400) throw error;
		joined = await api("join", input, nextRoom);
	}
	if (epoch !== roomEpoch) return;
	closeSocket();
	if (previous.room && previous.participant && previous.room !== nextRoom) {
		sessionStorage.removeItem(`iruba-in:${previous.room}`);
		void api("leave", { participant_id: previous.participant }, previous.room).catch(() => {});
	}
	syncQueue = Promise.resolve();
	reconnectAttempts = 0;
	connection.textContent = "接続しています…";
	message.value = "";
	pending = undefined;
	room = nextRoom;
	participant = joined.participant_id ?? "";
	if (!participant) throw new Error("参加情報が返りませんでした。");
	sessionStorage.setItem(`iruba-in:${room}`, participant);
	sessionStorage.setItem("iruba-room", room);
	cursor = 0;
	element("events").replaceChildren();
	element("conversation").textContent = room;
	element("empty").textContent = "まだ投稿はありません。最初のメッセージをどうぞ。";
	composer.hidden = false;
	fitMessage();
	updateSelection();
	render(joined);
	if (joined.has_more) await sync();
	if (epoch !== roomEpoch) return;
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
		const value = displayName.value.trim();
		if (!value) throw new Error("表示名を入力してください。");
		await refreshRooms();
		label = value;
		sessionStorage.setItem("iruba-name", label);
		element("identity").textContent = label;
		element("entry").hidden = true;
		workspace.hidden = false;
		setDrawer();
		const last = sessionStorage.getItem("iruba-room");
		const initial = rooms.find((item) => item.room === last)?.room ?? rooms[0]?.room;
		if (initial) await enterRoom(initial);
		else if (phone.matches) setDrawer("rooms");
	});
});

element<HTMLFormElement>("new-room").addEventListener("submit", (event) => {
	event.preventDefault();
	run(async () => {
		const input = element<HTMLInputElement>("room-name");
		const created = await json<{ room: string }>("/api/rooms", { room: input.value });
		input.value = "";
		await refreshRooms();
		await enterRoom(created.room);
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

async function submit() {
	if (!participant || !message.value.trim() || !message.reportValidity() || message.readOnly)
		return;
	if (!pending || pending.text !== message.value)
		pending = { text: message.value, request_id: crypto.randomUUID() };
	const draft = pending;
	const epoch = roomEpoch;
	message.readOnly = true;
	fitMessage();
	try {
		await api("post", { ...draft, participant_id: participant });
		if (epoch !== roomEpoch) return;
		message.value = "";
		pending = undefined;
		status.textContent = "投稿しました。";
		await sync();
	} finally {
		message.readOnly = false;
		fitMessage();
	}
}
composer.addEventListener("submit", (event) => {
	event.preventDefault();
	run(submit);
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
	if (room && participant) {
		void json(`/api/rooms/${room}/leave`, { participant_id: participant }, true).catch(() => {});
		sessionStorage.removeItem(`iruba-in:${room}`);
	}
	closeSocket();
	location.reload();
});
window.addEventListener("pagehide", closeSocket);
window.addEventListener("pageshow", (event) => {
	if (event.persisted && room) openSocket();
});
setInterval(() => {
	if (label && document.visibilityState === "visible") run(refreshRooms);
}, 15_000);
setInterval(() => {
	if (room && participant && document.visibilityState === "visible") {
		const epoch = roomEpoch;
		run(async () => {
			const result = await api("join", {
				name: label,
				participant_id: participant,
				after_seq: cursor,
			});
			if (epoch === roomEpoch) render(result);
		});
	}
}, 60_000);
