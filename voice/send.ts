import type { Host } from "@earendil-works/pi-roam/v1";
import * as sessions from "@earendil-works/pi-roam/v1/web/sessions";

export type Provenance = { plugin: string; hint: string }[];
type Page = Pick<Host, "usableRegistry">;
type Submit = { parts: [string]; whenBusy: "steer"; requestId: string; provenance?: Provenance };
const capture = Reflect.get(sessions, "captureProvenance") as ((host: Page) => Provenance | undefined) | undefined;

export function transcriptSender(host: Page, submit: (args: Submit) => Promise<unknown>) {
	return {
		capture: () => capture?.(host),
		send: (text: string, requestId: string, provenance?: Provenance) =>
			submit({ parts: [text], whenBusy: "steer", requestId, ...(provenance && { provenance }) }),
	};
}
