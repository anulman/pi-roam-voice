export type DevicePhase = "stopped" | "starting" | "active" | "stopping" | "reconnecting";
type Scope = { session: string; conversation: string };
type VoiceDevices = {
	scope: Scope;
	phase(): DevicePhase;
	canStart(): boolean;
	canSelect(): boolean;
	start(event: Event): boolean;
	select(deviceId: string, event: Event): boolean;
};
export type ProviderDevices = {
	attachVoice(adapter: VoiceDevices, signal: AbortSignal): void;
	changed(scope: Scope): void;
	captured(scope: Scope, deviceId?: string): void;
	addEventListener?: EventTarget["addEventListener"];
	snapshot?(): { devices: readonly { handle: string; label: string; kind: string }[] };
	refresh(): Promise<unknown>;
};
