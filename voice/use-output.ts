import { PageConnection, useHeld, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef } from "react";
import { Output, resolveOutput } from "./output-facet.ts";
import { OutputSource } from "./output-source.ts";

const NO_PARAMS = {};
export function useOutput(retain = false) {
	const offer = useRegistry(Output);
	const connected = useRegistry(PageConnection) === "connected";
	const source = useHeld(OutputSource, NO_PARAMS, ["repository", "standalone"]);
	const output =
		connected && source.kind === "ready" && source.held.data.repository && !source.held.data.standalone && offer
			? resolveOutput(offer, source.held.data.repository)
			: undefined;
	const bound = useRef<typeof output>(undefined);
	useLayoutEffect(() => {
		if (output) bound.current = output;
	}, [output]);
	if (output) return output;
	const active = bound.current;
	if (
		retain &&
		(!connected || active?.continuity?.state === "held") &&
		offer &&
		active?.continuity &&
		active.continuity.state !== "closed" &&
		source.kind === "ready" &&
		source.held.data.repository &&
		!source.held.data.standalone &&
		resolveOutput(offer, source.held.data.repository) === active
	)
		return active;
	if (bound.current || !connected || source.kind !== "ready" || !source.held.data.standalone || offer) return null;
	return undefined;
}
