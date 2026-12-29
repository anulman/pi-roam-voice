// The Audio Session API is experimental and not in every browser.
type Session = { type: string; readonly state?: string };

function audioSession(): Session | undefined {
	return (navigator as Navigator & { audioSession?: Session }).audioSession;
}

/** Leave an explicit audio mode alone, both on entry and if another part of the page takes over. */
export function requestDuplex(target?: Session): (() => void) | undefined {
	let claimed: Session | undefined;
	const restore = () => {
		const session = claimed;
		if (!session) return;
		claimed = undefined;
		try {
			if (session.type === "play-and-record") session.type = "auto";
		} catch {
			// A refused change must not prevent the microphone from closing.
		}
	};
	try {
		const session = target ?? audioSession();
		if (session?.type !== "auto" || session.state === "interrupted") return undefined;
		claimed = session;
		session.type = "play-and-record";
		if (session.type === "play-and-record") return restore;
	} catch {
		restore();
	}
	return undefined;
}
