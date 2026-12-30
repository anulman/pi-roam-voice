import { PageConnection, useHeld, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef } from "react";
import { Output, resolveOutput } from "./output-facet.ts";
import { OutputSource } from "./output-source.ts";

const NO_PARAMS = {};
export function useOutput() {
	const offer = useRegistry(Output);
	const connected = useRegistry(PageConnection) === "connected";
	const source = useHeld(OutputSource, connected ? NO_PARAMS : undefined, ["allowed", "standalone"]);
	const output =
		connected && source.kind === "ready" && source.held.data.allowed && !source.held.data.standalone && offer
			? resolveOutput(offer)
			: undefined;
	const bound = useRef(false);
	useLayoutEffect(() => {
		if (output) bound.current = true;
	}, [output]);
	if (output) return output;
	if (bound.current || !connected || source.kind !== "ready" || !source.held.data.standalone || offer) return null;
	return undefined;
}
