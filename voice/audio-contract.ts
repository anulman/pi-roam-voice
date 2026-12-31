export type DiagnosticSink = (code: `voice.${string}`) => void;
export type DuplexEvent =
	| { type: "input" | "reference"; samples: Float32Array; rate: number }
	| { type: "speech" | "muted" | "changed" | "ready" | "blocked" }
	| { type: "captured" | "stall" }
	| { type: "log"; message: string }
	| { type: "input-ready"; trace: DiagnosticSink }
	| { type: "level" | "ignore-until"; value: number }
	| { type: "error"; error: unknown };
export type DuplexClient = {
	emit(event: DuplexEvent): void;
	trace(): DiagnosticSink;
	transport(): { online: boolean; owner: boolean; awaiting: boolean };
};
export type DuplexCommand =
	| { type: "start"; rate: number }
	| { type: "agent"; pcm: Uint8Array; rate?: number }
	| { type: "human"; id: string; pcm: Uint8Array; rate: number }
	| { type: "cancel"; reason: string; bargeIn: boolean }
	| { type: "finish" | "return" | "deny" | "unblock" }
	| { type: "disconnect"; forbidden: boolean }
	| { type: "mute"; muted: boolean; headset?: boolean };
export type DuplexDriver = {
	readonly signal: AbortSignal;
	readonly muted: boolean;
	readonly headsetMuted?: boolean;
	readonly inputRequested: boolean;
	readonly capturedInput?: string;
	readonly speaking: boolean;
	readonly echoCancellation: boolean;
	probe(inputId?: string): Promise<void>;
	prepare(trusted: boolean): void;
	start(client: DuplexClient, inputId?: string, muted?: boolean): Promise<void>;
	dispatch(command: DuplexCommand): void;
	policyGuard(): () => void;
};
