export const diagnosticCodes = Object.freeze([
	"voice.activate",
	"voice.activate.ineligible",
	"voice.activate.rejoin",
	"voice.activate.wait-room",
	"voice.activate.wait-track",
	"voice.admit",
	"voice.admit.joining",
	"voice.cancel-return",
	"voice.cancel-return.processor",
	"voice.cancel-return.stale",
	"voice.commit",
	"voice.context-gap.action",
	"voice.context-gap.processor",
	"voice.context-gap.track",
	"voice.device-mute",
	"voice.dial",
	"voice.hide",
	"voice.hide.exit",
	"voice.hide.return",
	"voice.manual-mute",
	"voice.manual-return",
	"voice.mic.not-running",
	"voice.mic.running",
	"voice.open",
	"voice.release-policy",
	"voice.room-close",
	"voice.room-close.authority",
	"voice.room-close.policy",
	"voice.room.error",
	"voice.send",
	"voice.start",
	"voice.stop",
	"voice.track-alone.signal",
	"voice.track-ready",
	"voice.transport-gap.action",
	"voice.transport-gap.processor",
	"voice.transport-gap.track",
	"voice.unset",
	"voice.welcome",
	"voice.welcome.duplicate",
	"voice.welcome.unverified",
	"voice.welcome.verified",
	"voice.wire",
	"voice.wire.absent",
] as const);
type Code = (typeof diagnosticCodes)[number];
const known = new Set<string>(diagnosticCodes);
export function isDiagnosticCode(value: unknown): value is Code {
	return typeof value === "string" && known.has(value);
}

export type DiagnosticSink = (code: Code) => void;
type Scope = { readonly session: string; readonly conversation: string };
type Subscription = { sink: DiagnosticSink; signal: AbortSignal };
const active = new Map<string, Subscription>();
const scopeKey = ({ session, conversation }: Scope) => JSON.stringify([session, conversation]);
const silent: DiagnosticSink = () => {};
export function bindDiagnosticSink(sink: DiagnosticSink, signal: AbortSignal, scope: Scope) {
	if (
		!scope ||
		typeof scope.session !== "string" ||
		!scope.session ||
		typeof scope.conversation !== "string" ||
		!scope.conversation ||
		signal.aborted
	)
		return false;
	const key = scopeKey(scope);
	if (active.has(key)) return false;
	const sub = { sink, signal };
	signal.addEventListener(
		"abort",
		() => {
			if (active.get(key) === sub) active.delete(key);
		},
		{ once: true },
	);
	active.set(key, sub);
	return true;
}
export class VoiceDiagnostics {
	#owner?: { key: string };
	attach(scope: Scope) {
		const owner = { key: scopeKey(scope) };
		this.#owner = owner;
		return () => {
			if (this.#owner === owner) this.#owner = undefined;
		};
	}
	capture(): DiagnosticSink {
		const owner = this.#owner;
		if (!owner) return silent;
		const sub = active.get(owner.key);
		if (!sub) return silent;
		return (code) => {
			if (this.#owner === owner && active.get(owner.key) === sub && !sub.signal.aborted && isDiagnosticCode(code)) {
				try {
					sub.sink(code);
				} catch {}
			}
		};
	}
	emit(code: Code) {
		this.capture()(code);
	}
}
