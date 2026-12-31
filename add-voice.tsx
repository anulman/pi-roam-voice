// A valid take is transcribed for editing. Only Save creates a reusable voice.

import { Button, Input, TextArea } from "@earendil-works/elanor-react";
import { ErrorLine, SheetFrame, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type Capture, capture } from "./capture.ts";
import { MicIcon, PlayIcon } from "./icons.tsx";
import { LiveCaption } from "./live-caption.ts";
import { messages } from "./messages.ts";
import { recordingUrl, usePreviewBytes } from "./page-fetch.ts";
import { READ_ALOUD, saidOf } from "./read-aloud.ts";
import { LONGEST, type Recording, type RecordingTrouble, recordedOf, recordingOf, SHORTEST } from "./recording.ts";
import { microphoneError } from "./voice/engine.ts";
import { useOutput } from "./voice/use-output.ts";
import styles from "./voice.module.css";
import { useCallActive } from "./voice-button.tsx";
import { EditableWords, VoiceDraft } from "./voice-draft.ts";

/** What is asked for: long enough for a good voice, short enough for a quick start of its answers. */
const AIM = [10, 15] as const;

type Props = {
	/** The language read aloud, at first. */
	readonly language: string;
	readonly languages: readonly { readonly id: string; readonly name: string }[];
	readonly onClose: () => void;
	/** The voice is there, and speaks for everyone. */
	readonly onAdded: (voice: string) => void;
};

/** Where one is: choosing how, reading aloud, waiting for a file or the words, or with a recording to name. */
type Step =
	| { readonly at: "how" }
	| { readonly at: "record"; readonly running: boolean }
	| { readonly at: "reading" }
	| {
			readonly at: "words";
			readonly recording: Recording;
			readonly from: "record" | "file";
			readonly saving: boolean;
			readonly saved?: boolean;
	  };

export function AddVoice({ language: first, languages, onClose, onAdded }: Props) {
	const { t } = useMessages(messages);
	const [step, setStep] = useState<Step>({ at: "how" });
	const [language, setLanguage] = useState(first in READ_ALOUD ? first : "en");
	const [name, setName] = useState("");
	const words = useRef(new EditableWords());
	const channel = useRef<LiveCaption>(undefined);
	const [caption, update] = useState("");
	const [text, setText] = useState("");
	const [error, setError] = useState<string>();
	const picker = useRef<HTMLInputElement>(null);
	const running = useRef<Capture>(undefined);
	const active = useCallActive();
	const output = useOutput();
	const canRecord = !active && (output === undefined || !!output?.record);
	const [input, select] = useState("");
	const [options, show] = useState<readonly { handle: string; label: string }[]>([]);
	const [ready, enable] = useState(false);
	const opening = useRef<AbortController>(undefined);
	const current = useRef<VoiceDraft>(undefined);
	const fields = useId();
	const failed = (why: unknown) => setError(t("addFailed", why instanceof Error ? why.message : String(why)));
	useLayoutEffect(() => {
		const draft = new VoiceDraft();
		current.current = draft;
		const { signal } = draft;
		enable(false);
		setStep({ at: "how" });
		select("");
		show([]);
		draft.target.then(
			() => {
				if (!signal.aborted) enable(true);
			},
			(reason) => {
				if (!signal.aborted) setError(String(reason));
			},
		);
		const devices = output?.devices;
		if (devices) {
			const refresh = () => {
				if (!signal.aborted) show(devices.snapshot?.().devices.filter((row) => row.kind === "input") ?? []);
			};
			devices.addEventListener?.("change", refresh, { signal });
			void devices.refresh().then(refresh, () => {});
		}
		const hidden = () => {
			if (document.hidden && opening.current) {
				opening.current.abort();
				opening.current = undefined;
				running.current = undefined;
				setStep({ at: "how" });
			}
		};
		document.addEventListener("visibilitychange", hidden, { signal });
		return () => {
			draft.close();
			opening.current?.abort();
			opening.current = undefined;
			running.current = undefined;
		};
	}, [output]);
	useLayoutEffect(() => {
		if (!canRecord && opening.current) {
			opening.current.abort();
			opening.current = undefined;
			running.current = undefined;
			setStep({ at: "how" });
		}
	}, [canRecord]);
	const take = async (source: Promise<Recording | RecordingTrouble>, from: "record" | "file") => {
		const draft = current.current;
		if (!draft) return;
		const signal = draft.next();
		setStep({ at: "reading" });
		setError(undefined);
		try {
			const recording = await source;
			if (signal.aborted) return;
			if ("kind" in recording) {
				setStep({ at: "how" });
				setError(
					recording.kind === "short" ? t("addShort", recording.seconds.toFixed(0), SHORTEST) : t("addUnreadable"),
				);
				return;
			}
			const editable = new EditableWords();
			words.current = editable;
			setText("");
			setStep({ at: "words", from, recording, saving: false });
			const heard = await draft.hear(recording.wav, signal);
			if (signal.aborted) return;
			setText(editable.align(from === "record" ? saidOf(READ_ALOUD[language] ?? "", heard) : heard));
		} catch (error) {
			if (!signal.aborted) {
				setStep((old) => (old.at === "reading" ? { at: "how" } : old));
				failed(error);
			}
		}
	};
	const record = async (event: Event) => {
		if (!canRecord || opening.current || !ready || !event.isTrusted || document.visibilityState !== "visible") return;
		setError(undefined);
		const owner = new AbortController();
		opening.current = owner;
		const lost = () => {
			if (owner.signal.aborted) return;
			owner.abort();
			opening.current = undefined;
			running.current = undefined;
			setStep({ at: "how" });
			setError(t("dlNoConnection"));
		};
		try {
			const draft = current.current;
			if (!draft) return lost();
			update("");
			channel.current = undefined;
			const early: { samples: Float32Array; rate: number }[] = [];
			let queued = 0;
			const frame = (samples: Float32Array, rate: number) => {
				if (owner.signal.aborted) return;
				if (channel.current) channel.current.push(samples, rate);
				else {
					queued += samples.length / rate;
					early.push({ samples, rate });
					while (queued > 1 && early.length > 1) {
						const old = early.shift()!;
						queued -= old.samples.length / old.rate;
					}
				}
			};
			void draft.target
				.then((target) => recordingUrl(target, owner.signal))
				.then((url) => {
					if (owner.signal.aborted) return;
					const live = new LiveCaption(new WebSocket(url), update, lost);
					channel.current = live;
					owner.signal.addEventListener("abort", () => live.close(), { once: true });
					for (const item of early.splice(0)) live.push(item.samples, item.rate);
				})
				.catch(() => lost());
			const started =
				output === undefined
					? await capture(owner.signal, lost, undefined, frame)
					: await output?.record?.(event, owner.signal, input, lost, frame);
			if (!started) return lost();
			if (owner.signal.aborted) return started.drop();
			running.current = started;
			setStep({ at: "record", running: true });
		} catch (reason) {
			if (!owner.signal.aborted) {
				lost();
				setError(microphoneError(reason, !!input));
			}
		}
	};
	const stop = async (trusted: boolean) => {
		const ended = running.current;
		if (!ended) return;
		running.current = undefined;
		const owner = opening.current;
		opening.current = undefined;
		if (!trusted || document.hidden || channel.current?.disconnected) {
			owner?.abort();
			setStep({ at: "how" });
			if (trusted && !document.hidden) setError(t("dlNoConnection"));
			return;
		}
		// Stop releases the track synchronously. Do not wait for captions, or let a pending ticket open a socket later.
		const samples = ended.stop();
		owner?.abort();
		channel.current = undefined;
		await take(
			samples.then(({ samples, rate }) => recordedOf(samples, rate)),
			"record",
		);
	};
	const save = async (now: Extract<Step, { at: "words" }>) => {
		const draft = current.current;
		if (!draft || now.saving || now.saved) return;
		setError(undefined);
		setStep({ ...now, saving: true });
		try {
			const id = await draft.save(name.trim(), text.trim(), now.recording.wav);
			if (!id || draft.signal.aborted) return;
			setStep({ ...now, saving: false, saved: true });
			setTimeout(() => {
				if (!draft.signal.aborted) {
					onClose();
					onAdded(id);
				}
			}, 750);
		} catch (error) {
			if (!draft.signal.aborted) {
				setStep({ ...now, saving: false });
				failed(error);
			}
		}
	};
	const file = (
		<input
			accept="audio/*,video/mp4"
			aria-label={t("addFile")}
			data-voice-add-file=""
			hidden
			onChange={(event) => {
				const file = event.target.files?.[0];
				if (event.isTrusted && ready && file) void take(recordingOf(file), "file");
				// The same file again is a pick, too.
				event.target.value = "";
			}}
			ref={picker}
			type="file"
		/>
	);
	return (
		<SheetFrame onClose={onClose} title={t("addVoice")}>
			<div
				className={styles.setup}
				data-voice-add-step={step.at === "record" && step.running ? "recording" : step.at}
			>
				{file}
				{step.at === "how" ? (
					<>
						<div className={styles.ways}>
							<button
								className={styles.way}
								disabled={!canRecord || !ready}
								data-voice-add-record=""
								onClick={() => {
									setError(undefined);
									setStep({ at: "record", running: false });
								}}
								type="button"
							>
								<MicIcon />
								{t("addRecord")}
							</button>
							<button
								className={styles.way}
								data-voice-add-pick=""
								disabled={!ready}
								onClick={(event) => {
									if (event.isTrusted) picker.current?.click();
								}}
								type="button"
							>
								<FileIcon />
								{t("addFile")}
							</button>
						</div>
						<span className={styles.itemLine}>{t("addEveryone")}</span>
					</>
				) : step.at === "record" ? (
					<>
						<div className={styles.readHead}>
							<span className={styles.itemLine}>{t("addRead")}</span>
							<select
								aria-label={t("language")}
								className={styles.pick}
								disabled={step.running}
								onChange={(event) => setLanguage(event.target.value)}
								value={language}
							>
								{languages
									.filter(({ id }) => id in READ_ALOUD)
									.map(({ id, name: called }) => (
										<option key={id} value={id}>
											{called}
										</option>
									))}
							</select>
						</div>
						<p className={styles.read} data-voice-add-read="" lang={language}>
							{READ_ALOUD[language]}
						</p>
						{output?.record ? (
							<select
								className={styles.pick}
								aria-label={t("addRecord")}
								value={input}
								disabled={step.running}
								onChange={(event) => select(event.target.value)}
							>
								{input && !options.some((row) => row.handle === input) ? (
									<option value={input} disabled>
										{microphoneError(new DOMException("", "OverconstrainedError"), true)}
									</option>
								) : null}
								<option value="">Use system default microphone</option>
								{options.map((row) => (
									<option key={row.handle} value={row.handle}>
										{row.label}
									</option>
								))}
							</select>
						) : null}
						{step.running ? (
							<output aria-live="polite" data-voice-caption="">
								{caption}
							</output>
						) : null}
						<Recorder capture={step.running ? running.current : undefined} onStart={record} onStop={stop} />
					</>
				) : step.at === "reading" ? (
					<span aria-live="polite" className={styles.itemLine}>
						{t("addReading")}
					</span>
				) : (
					<>
						{!step.saved && !step.saving ? (
							<Listen
								again={() => {
									setError(undefined);
									if (step.from === "file") picker.current?.click();
									else {
										current.current?.next();
										setStep({ at: "record", running: false });
									}
								}}
								from={step.from}
								recording={step.recording}
							/>
						) : null}
						<label className={styles.field} htmlFor={`${fields}words`}>
							{t("addWords")}
							<TextArea
								data-voice-add-words=""
								disabled={step.saving || step.saved}
								id={`${fields}words`}
								maxLength={1000}
								onValueChange={(value) => {
									words.current.edit(value);
									setText(value);
								}}
								rows={4}
								value={text}
							/>
						</label>
						<label className={styles.field} htmlFor={`${fields}name`}>
							{t("addName")}
							<Input
								data-voice-add-name=""
								disabled={step.saving || step.saved}
								id={`${fields}name`}
								maxLength={60}
								onValueChange={setName}
								value={name}
							/>
						</label>
						<Button
							className={styles.wide}
							data-voice-add-save=""
							disabled={step.saving || step.saved || name.trim() === "" || text.trim() === ""}
							hierarchy="primary"
							aria-busy={step.saving}
							onClick={(event) => {
								if (event.isTrusted) void save(step);
							}}
						>
							{step.saved ? (
								<output aria-label={t("saved")}>✓</output>
							) : step.saving ? (
								<>
									<span className={styles.saveSpinner} aria-hidden="true" />
									{t("saving")}
								</>
							) : (
								t("save")
							)}
						</Button>
					</>
				)}
				<ErrorLine text={error} />
			</div>
		</SheetFrame>
	);
}

/** The round button that starts and stops, the seconds, and how loud it is. */
function Recorder({
	capture: running,
	onStart,
	onStop,
}: {
	readonly capture: Capture | undefined;
	readonly onStart: (event: Event) => Promise<void>;
	readonly onStop: (trusted: boolean) => Promise<void>;
}) {
	const { t } = useMessages(messages);
	const [seconds, setSeconds] = useState(0);
	const meter = useRef<HTMLSpanElement>(null);
	const end = useRef(onStop);
	end.current = onStop;
	useEffect(() => {
		if (running === undefined) return;
		let frame = requestAnimationFrame(function draw() {
			meter.current?.style.setProperty("--level", running.level().toFixed(3));
			const now = Math.floor(running.seconds());
			setSeconds(now);
			// Long enough for anything: it ends by itself.
			if (now >= LONGEST) return void end.current(false);
			frame = requestAnimationFrame(draw);
		});
		return () => cancelAnimationFrame(frame);
	}, [running]);
	const on = running !== undefined;
	return (
		<div className={styles.recorder}>
			<span aria-hidden className={styles.level} data-on={on ? "" : undefined} ref={meter} />
			<button
				aria-label={on ? t("addStop") : t("addStart")}
				className={styles.record}
				data-on={on ? "" : undefined}
				data-voice-add-go=""
				onClick={(event) => {
					if (on) void onStop(event.isTrusted);
					else if (event.isTrusted && document.visibilityState === "visible") void onStart(event.nativeEvent);
				}}
				type="button"
			/>
			<span className={styles.count} data-enough={seconds >= AIM[0] ? "" : undefined} role="timer">
				{on ? t("seconds", String(seconds)) : t("addAim", AIM[0], AIM[1])}
			</span>
		</div>
	);
}

/** The recording to hear, and to make or pick again. */
function Listen({
	recording,
	from,
	again,
}: {
	readonly recording: Recording;
	readonly from: "record" | "file";
	readonly again: () => void;
}) {
	const { t } = useMessages(messages);
	const { playing, play, stop } = usePreviewBytes(recording.wav);
	return (
		<div className={styles.listen}>
			<Button
				data-voice-add-listen=""
				hierarchy="secondary"
				onClick={(event) => {
					if (playing) stop();
					else if (event.isTrusted) play();
				}}
			>
				<PlayIcon playing={playing} />
				{t("seconds", recording.seconds.toFixed(0))}
			</Button>
			<Button data-voice-add-again="" hierarchy="tertiary" onClick={again}>
				{from === "record" ? t("addAgain") : t("addOther")}
			</Button>
		</div>
	);
}

function FileIcon() {
	return (
		<svg
			aria-hidden="true"
			fill="none"
			height="1.25em"
			stroke="currentColor"
			strokeWidth="2"
			viewBox="0 0 24 24"
			width="1.25em"
		>
			<path d="M6 3h8l4 4v14H6zM14 3v4h4" strokeLinejoin="round" />
		</svg>
	);
}
