export type DuplexEvent =
	| { type: "input" | "reference"; samples: Float32Array; rate: number }
	| { type: "speech" | "muted" | "changed" | "ready" | "blocked" }
	| { type: "log"; message: string }
	| { type: "level" | "ignore-until"; value: number }
	| { type: "error"; error: unknown };

export type DuplexClient = {
	emit(event: DuplexEvent): void;
	online(): boolean;
};

export type DuplexCommand =
	| { type: "start"; rate: number; voice?: string }
	| { type: "agent"; pcm: Uint8Array; rate?: number }
	| { type: "human"; id: string; pcm: Uint8Array; rate: number }
	| { type: "cancel"; reason: string; bargeIn: boolean }
	| { type: "finish" | "unblock" }
	| { type: "check" }
	| { type: "visibility"; pagehide: boolean }
	| { type: "disconnect"; forbidden: boolean }
	| { type: "mute"; muted: boolean };

export type DuplexDriver = {
	readonly muted: boolean;
	readonly inputRequested: boolean;
	readonly leftMs?: number;
	sentenceArrived?(more: boolean): void;
	readonly speaking: boolean;
	readonly echoCancellation: boolean;
	start(client: DuplexClient, duplex: boolean, muted?: boolean): Promise<void>;
	dispatch(command: DuplexCommand): void;
	policyGuard(): () => void;
};
