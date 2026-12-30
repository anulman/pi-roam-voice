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
	"voice.cancel.deny",
	"voice.cancel.hold",
	"voice.cancel.input",
	"voice.cancel.output",
	"voice.cancel.policy",
	"voice.cancel.processor",
	"voice.cancel.room",
	"voice.cancel.toggle",
	"voice.cancel.visibility",
	"voice.commit",
	"voice.context-gap.action",
	"voice.context-gap.processor",
	"voice.context-gap.track",
	"voice.device-mute",
	"voice.dial",
	"voice.headset.retained",
	"voice.headset.detached",
	"voice.hide",
	"voice.hide.exit",
	"voice.hide.return",
	"voice.hold.duplex",
	"voice.hold.enrollment",
	"voice.hold.graph",
	"voice.hold.input",
	"voice.hold.owner",
	"voice.hold.proof",
	"voice.hold.route",
	"voice.hold.socket",
	"voice.manual-mute",
	"voice.manual-return",
	"voice.mic.not-running",
	"voice.mic.running",
	"voice.open",
	"voice.processor.first",
	"voice.processor.stale",
	"voice.release-policy",
	"voice.release.ended",
	"voice.release.follow",
	"voice.release.guard",
	"voice.release.input",
	"voice.release.lease",
	"voice.release.mute",
	"voice.release.muted",
	"voice.release.output",
	"voice.release.pagehide",
	"voice.release.processor",
	"voice.release.room",
	"voice.release.session",
	"voice.release.shutdown",
	"voice.release.unmute",
	"voice.room-close",
	"voice.room-close.abnormal",
	"voice.room-close.authority",
	"voice.room-close.normal",
	"voice.room-close.other",
	"voice.room-close.policy",
	"voice.room-close.server",
	"voice.room.error",
	"voice.send",
	"voice.start",
	"voice.stop",
	"voice.stop.authority",
	"voice.stop.button",
	"voice.stop.capture",
	"voice.stop.driver",
	"voice.stop.message",
	"voice.stop.other",
	"voice.stop.pagehide",
	"voice.stop.proof",
	"voice.stop.removed",
	"voice.stop.requested",
	"voice.stop.room",
	"voice.stop.route",
	"voice.stop.socket",
	"voice.stop.unmount",
	"voice.toggle.activate",
	"voice.toggle.mute",
	"voice.track-alone.signal",
	"voice.track-ready",
	"voice.track.ended",
	"voice.track.unmute",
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
