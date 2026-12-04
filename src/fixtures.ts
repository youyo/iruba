export const developmentSeats = [
	{
		id: "human",
		label: "人間",
		kind: "human" as const,
		subject: "fixture-owner",
		keyHash: "79b2fc21244c00cd3cf5076b951b310311155f3b9710758e9df10f3c9a1cf62e",
		rooms: ["workroom"],
		canCreate: true,
	},
	{
		id: "agent",
		label: "協力エージェント",
		kind: "agent" as const,
		subject: "fixture-owner",
		keyHash: "2c9c73043a6f974f09c8099b316f0cdc7d58132b68fa8f888344b7c1a3cd24e2",
		rooms: ["workroom"],
		canCreate: false,
	},
];
