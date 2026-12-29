import type { FacetHost, FacetSelf, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { PageConnection, pageHold, useHeld, useMe, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect } from "react";
import { debug, Proof } from "./debug-contract.ts";
import { bindDiagnosticSink } from "./diagnostics.ts";

type Port = { publish: (key: object, bind: typeof bindDiagnosticSink) => undefined | (() => void) };
export function inspect(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	const markers = debug.registry<object, unknown>("markers", { version: 1 });
	const key = Object.freeze({});
	self.contribute(markers, key);
	const inbox = debug.registry<Port, object | undefined>("inbox-git-pi-roam-voice-qh6hfixjg3hei", { version: 1 });
	const ports = new WeakMap<object, Port>();
	host.serve(inbox, {
		compose(entries) {
			const rows = entries.filter((r) => r.plugin === "git-pi-roam-plugdebug-aj3hevhitimyl");
			const row = rows[0];
			if (rows.length !== 1 || row?.type !== debug.id("ports") || row.version !== 1 || !row.value) return;
			const token = Object.freeze({});
			ports.set(token, row.value);
			return token;
		},
	});
	pageHold(self, function DiagnosticTap() {
		const me = useMe();
		const token = useRegistry(inbox);
		const port = token && ports.get(token);
		const person = me?.kind === "person" ? me.person : undefined;
		const connected = useRegistry(PageConnection) === "connected";
		const proof = useHeld(Proof, port && person && connected ? {} : undefined, ["trusted"]);
		const ok = proof.kind === "ready" && proof.held.data.trusted;
		useLayoutEffect(() => {
			if (person && ok && port) return port.publish(key, bindDiagnosticSink);
		}, [port, person, ok]);
		return null;
	});
}
