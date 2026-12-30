export type DevicePhase = "stopped" | "starting" | "active" | "stopping" | "reconnecting";
type Scope = { session: string; conversation: string };
type VoiceDevices = {
	scope: Scope;
	phase(): DevicePhase;
	canStart(): boolean;
	canSelect(): boolean;
	muted?(): boolean;
	start(event: Event, muted?: boolean): boolean;
	select(deviceId: string, event: Event): boolean;
};
export type ProviderDevices = {
	attachVoice(adapter: VoiceDevices, signal: AbortSignal): void;
	changed(scope: Scope): void;
	captured(scope: Scope, deviceId?: string): void;
	refresh(): Promise<unknown>;
};
