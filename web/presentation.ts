export function avatarLetter(label: string) {
	return Array.from(label.trim())[0] ?? "?";
}
