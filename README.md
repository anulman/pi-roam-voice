# Voice mode

Talk to a session's agent by voice, or dictate to it. Two buttons beside Send in every session's composer: the **waveform** is voice mode (your speech is sent as messages, and the answers are read aloud sentence by
sentence), the **microphone with lines of text** is dictation (your speech is sent, nothing is read aloud). Speech runs on the configured machine.

## Constellation

- [Music](https://github.com/anulman/pi-roam-music#getting-started) — start here for setup, your library and the queue.
- [Audio](https://github.com/anulman/pi-roam-audio) — runs the browser player. Its adapter contract is the architecture reference.
- [Voice](https://github.com/anulman/pi-roam-voice) — sends speech as chat messages and reads replies aloud.
- [Devices](https://github.com/anulman/pi-roam-devices) — counts connected browser profiles and helps match a request to its page.
- [PlugDebug](https://github.com/anulman/pi-roam-plug-debug) — collects short event timelines on request for compatible plugins.

In Pi Roam’s Docs tools, read the installed READMEs by name: `anulman.music`, `anulman.audio`, `badlogic.voice`, `anulman.devices`, `anulman.debug`. The links above point to current guides, not install pins.

## Before you start

**Upgrade notice:** This Git-only fork distributes plugin source, not server executables or the upstream Rust build. A previously enabled **Run it here** service can automatically fetch and run the new official [upstream executable](https://github.com/badlogic/pi-roam-voice/tree/bc88bd6305ac85f8832a03f42a58d0303408f847) on restart, even with no active call. Plan for downtime, a roughly 10 MB executable and a 21 MB end-of-speech model. The old cached executable may be removed. Keep a verified rollback copy. See [server source](https://github.com/badlogic/pi-roam-voice/tree/47cffc44662b13a27e6de44935b770449efc2486/speech) and [third-party terms](THIRD-PARTY-NOTICES.md). The executable includes Pipi and Supertonic-derived preset voices even without downloading Qwen. Qwen weights require a separate choice. Use only authorized voices and disclose synthetic speech where published. An older API 1 server need not support Add a voice or model management. Do not change a remote address without verifying trust and rotating its token; use HTTPS. Opening Global speech settings can adopt an administrator’s prior voice for everyone.

For recovery testing with shared playback, use the matching Git builds of Audio and Music. Earlier packages lack the recovery protocol. Managed recording requires Audio 0.10.1 or its matched Git build. Audio 0.10.0 still allows Voice alone with file import but not managed recording. Stop calls and reload pages after updates.

> **iOS with the matching Audio update:** When Voice is playing silence for a paused song, a [native Pause](#optional-shared-playback) (even in the foreground) can resume music, even without a button press. Pause in Music or chat never does this. The earlier public Git recipe predates this change.
>
> **Microphone privacy:** If already headset-muted when music gives way to silence or when silence starts with unknown page visibility, tap **Unmute** in Voice. Elsewhere, a system reset can still look like a headset press and transmit without one. **Restore** can start Voice unmuted. Stop Voice before sensitive conversations. Synthetic tests only; do not use this experiment with a real microphone.

This fork uses the same plugin name as upstream. Install only one. Voice works alone; for shared playback follow [Music’s install order](https://github.com/anulman/pi-roam-music#getting-started). Review [speech setup](#the-speech-server) first: the default download needs Global admin approval and listening can begin when it finishes.

## For people

- **Voice mode:** tap the waveform. The first time, the browser asks for the microphone. Talking over an answer stops it; "stop"
  (or "be quiet", "never mind") stops the agent, too. While it is on, the agent is asked for short spoken answers.
- **Dictation:** tap the microphone with the lines of text. What you say is sent the same way, and the agent answers in writing.
  A message stops what the agent is doing; "stop" does, too.
- **While either is on** there is an orb and a plain microphone. The orb shows what goes on: listening (breathing), hearing you
  (green), the agent working (spinning amber), preparing speech (faint violet), speaking (violet). Tap it to end the mode;
  while an answer is read, the first tap only stops the reading. The microphone mutes (crossed out, red) and unmutes.
- **Start in a session with Send access.** This fork does not guess which session owns a start-page recording. Turning off the mode discards unfinished words still waiting on this page. Muting does not retract speech already sent.
- **When is it sent?** After a pause, or, with **Smart** (Global's Settings → Speech service → End of speech), when you sound
  finished. What you break off in the middle ("No, I think um") waits for up to 10 seconds of silence and goes with what you
  say next. You can speak for as long as you like. With Smart a long talk is still sent in several messages, at the ends of its
  sentences; Fixed pause keeps it together better.
- **Your settings → Voice:** the language it speaks, the speed (Supertonic) and the pause before what you said is sent (with
  Smart: the longest one): yours, in every conversation and on every browser. The model and the voice are
  [the whole Pi's](#the-model-and-the-voice).
- **Choose a microphone:** With compatible Pi Roam Audio, ask for audio devices while Voice is off. Pick an
  available input, then tap Start Voice in chat or the waveform beside Send. When you reload with Voice active,
  **Restore** requests that input again in the same tab and chat. A missing or unverifiable input fails instead of opening
  a different microphone. Choose another input or **Use system default microphone** to reset it. Device changes
  never unmute Voice. Audio can show the input reported by the browser, not a verified hardware route.
- **After a page reload:** The Restore card says when Voice will start unmuted. Tap **Restore** to start a new session, even if you were previously muted, or **Dismiss** to leave Voice off. A network reconnect in the same page does not unmute you. If only the page link drops, the authorized speech room stays live. You can keep talking and hear speech already in progress. Final transcripts wait in memory for the conversation link and keep their request IDs on retry. Stop, loss of access and closing the page end the session and clear unsent text.
- **Headset mute:** Where supported, a headset can mute and unmute Voice. If you mute on screen, use the on-screen button to unmute. With matching Audio, also tap **Unmute** in Voice if you were headset-muted when the silent loop started or music gave way to silence. That mute stays protected after you return. A system reset can look like a headset press. Outside this case, including a later separate headset mute, it can still activate the microphone unintentionally.
- **On a phone:** the tap that turns voice mode on also unlocks the audio (iOS Safari plays audio only after a tap).
  The screen stays on while voice mode runs, where the browser can keep it on. If the browser holds the audio back
  after a locked screen, tap in the active conversation to let it play.
- **Switch chats:** Voice stays in the original conversation on this page. Unless muted, your speech still goes
  there. In another chat, tap the mic and orb with the arrow badge to see where Voice is running.
  Choose **Return** to go back, or **Move here** to
  end the old session and start in this chat with the same mute state. If the new microphone is denied, the
  original session stays off. Closing the page ends Voice.

## Install

This Git-only downstream integrates [badlogic Voice 0.4.0](https://github.com/badlogic/pi-roam-voice/tree/c370a38088548d4326215c0546b658da2ec895d7), by Mario Zechner (MIT). Tested on Pi Roam 1.12.0 and Node 26.15.1. Plugins run as trusted code. Stop calls before changing plugins, enable each in order, apply changes and reload all pages. Use the exact Voice commit from the matched release, not a branch, tag or upstream version. Installation alone does not open the microphone.

The speech server binary comes from the upstream GitHub release branch at `bc88bd6305ac85f8832a03f42a58d0303408f847`. `executables.ts` pins the length and SHA-256 of each system’s binary.

### Optional shared playback

Voice works alone. For the [earlier public Git recipe](https://github.com/anulman/pi-roam-music#install), use its complete set of pins.

**Compatibility in this build:** Test recovery with the matching Git source below. Voice without Music also supports `npm:pi-roam-audio@^0.10.1` with its earlier behavior. This is a compatibility reference, not a publication announcement. Check release availability and the matched Voice commit before installing. Voice itself is Git-only: use the reviewed downstream HTTPS URL and full commit from the same release, not stock Voice.

```text
https://github.com/anulman/pi-roam-audio@aeca8de45fba4cd54cee17b8521c598b1df4a02d
```

Install Audio first, then this fork, then optional Music from the matched release. Use one copy of each plugin. Branches, tags and folders do not qualify. Apply changes and reload the page.

Compatible plugins connect automatically. Connecting does not open the microphone or start playback.
With matching pins, Audio owns microphone access, the duplex session, headset actions, the shared
playback graph and settings previews. Voice sends speech commands and handles room audio, transcripts
and mute intent. Neither Voice nor the playback client receives a browser context or microphone stream.
Stopping Voice releases its microphone and speech graph even if music continues. Losing the active
provider stops Voice rather than reopening the microphone through another route. Unmuting never starts music. Stopping Voice ends the silent loop without clearing paused music.

With the iOS keepalive update in Audio, an authorized foreground start prepares playback. After the room confirms ownership, Audio can loop a local silent MP3 on iPhone and iPad while Voice is live and other owned playback is idle, paused, stopped or ended. This includes while muted and before locking. A desktop-mode iPad can look like a Mac; detection is best effort. This may light up playback controls, change audio focus, duck other apps or use extra battery. It cannot guarantee background execution or override an interruption. Stop Voice to end it. It does not grant microphone access. Other platforms no longer use this loop and may suspend sooner. Standalone Voice without Audio has no MP3 loop. Older Audio retains its own background behavior.

**A native Pause can start music, even in the foreground.** While the silent MP3 is actually playing for a paused song, either Play or Pause delivered through the owned media controls resumes that song. A system-generated Pause can do this without a button press. If the system has already paused or interrupted the player, Pause won’t resume it. Pause in Music or chat never acts as Play.

## The speech server

Voice mode works with one speech server, `pi-speech`: speech to text with Silero VAD and Parakeet TDT 0.6B v3, text to
speech with Supertonic 3 or Qwen3-TTS 1.7B, on the CPU. The plugin runs its own (one executable per system), on the Pi's
machine or on another one. The **Speech service** (`badlogic.voice.speech`) says where: Global's Settings (Settings →
What is here, under Configuration).

### On this machine

The default. **On a fresh install nothing runs and nothing is downloaded** until an Admin of Global taps **Download**: at the
first tap on the microphone in any session, or in Global's Settings → Speech service. Both show the same list:

| | | |
| --- | --- | --- |
| Speech recognition | Parakeet, and what hears that you have finished; always needed | 0.8 GB |
| Supertonic | answers fastest | 0.4 GB |
| Qwen | warmer, from a recording | 2.0 GB |

- Supertonic is preselected; Qwen is optional. Everything ticked comes in one go, with its progress in the rows. Closing the list doesn't stop it. Voice mode starts
  listening by itself where the microphone was tapped, as soon as it can hear and speak.
- With the download the licences are accepted, Supertonic's use restrictions included, once for the Pi. Who and when is
  kept in the plugin's `setups` table, what was ticked in `wants`. An agent can choose this machine
  (`badlogic__voice__speech__configure`, `own: true`), but not download. Where speech recognition of an earlier version is
  there, the 21 MB that hear the end of speech come by themselves.
- Who isn't an Admin of Global reads that an admin does it.
- Later the Speech service's page downloads or removes a model in its row (people who may manage it, not agents). Removing
  the last one deletes everything, and the next tap on a microphone shows the list again.
- Its models go into the Pi's cache folder (`badlogic.voice/models`), each file checked; a download that broke goes on
  where it stopped. The Settings show how far it is, then the server's version and voices.
- It listens on 127.0.0.1 only, on a free port, with a token made at each start. It starts and ends with the Pi, and is
  started again should it die.
- It holds the models in memory (0.9 GB, with Qwen 2.1 GB) only while voice mode is in use, and 10 minutes after.
- What you say never leaves the machine the Pi runs on.
- Systems: Linux (any), macOS and Windows, x64 and arm64. Elsewhere the Settings offer another machine only.

### The model and the voice

They are the whole Pi's: who manages the Speech service in Global chooses them on its page, for everyone (`speakers` table; each
model keeps its voice). A voice somebody chose for themselves before 0.3 counts no more, but an admin's becomes the Pi's.

**A place may have a Speech service of its own**: in its Settings → Speech service, tap **Override here**, and choose there what
speaks in the place and below it. The nearest one counts; until somebody chooses, it speaks as Global does. All share the one
server, its downloads and the end of speech, which stay in Global.

| | Supertonic | Qwen |
| --- | --- | --- |
| voices | 10 | Pipi in English and German, Female 1 to 5 and Male 1 to 5 in nine languages, and those you add |
| languages | 31 | 10 |
| memory of the server while used | 0.9 GB | 2.1 GB |
| first sound, i9-13900, 4 fast cores | 0.04 to 0.15 s | 0.33 to 0.5 s |
| computing for a second of speech there | 0.01 s | 0.4 to 0.5 s |
| where | everywhere | processors with AVX2, Apple chips |

- Only the one that speaks is in memory; both (2.3 GB) while rooms use both.
- Two who listen to Qwen at once take turns, by a sentence or two short ones; who hears nothing yet comes first. 4 fast
  cores just keep up with two. When both answers begin in the same moment, the second starts after about 2 s, and pauses
  of 0.3 s (long sentences) to 1.7 s (short ones) in all fall into the first sentences. Supertonic never waits for Qwen.
- **Add a voice** for Qwen: **Record** with no call active, reading a short text aloud, or **Choose a file** the browser can play (WAV, MP3,
  M4A), 5 to 30 s; about 10 s is best. What is said is filled in, to correct. Kept are the words and what the model needs of
  the sound, never the recording, in the Pi's data folder (`badlogic.voice/voices`), readable by the Pi's user only; they
  stay when Qwen is removed. Use your own voice, or one whose owner agreed. With managed Audio, choose an input or use the system default. Older Audio builds without recording support still allow file import. Only standalone Voice uses browser capture directly.
  Starting a recording streams audio to the configured speech service for live captions **before saving**. It is not a chat message or a shared call. If the connection takes more than a second to start, the first words may be missing from live captions to stay within the speech server’s burst limit. The stopped recording still includes them. Hiding the page or losing the input cancels capture; cancellation cannot recall audio already sent. Stop releases the microphone immediately. A valid stopped take (even if captions were still starting) or selected file is converted locally to a WAV and sent for aligned transcription. Save sends that WAV again with the edited words and selects the new voice for the Pi. Treat the saved speaker features and audio codes as sensitive. Delete custom voices separately.
- One voice speaks everything, with the accent of its recording. It is told the language it was recorded in, or the one a
  person set where that is neither English nor German; an answer that is surely English or German is spoken as that, from
  its first long sentence on. Qwen speaks as fast as the recording.
- After its download Qwen is tried out for some seconds. A machine that needs more than 0.8 s for a second of speech says so,
  and an admin can measure again (it may only have been busy) or use it anyway.
- Speech that comes too slowly pauses between sentences or words, not within them (`voice/reserve.ts`).

### The end of speech

In Global's Settings → Speech service, for everyone:

- **Fixed pause** (the default): what you said is sent after your pause, 0.8 s unless you set another.
- **Smart**: a small model (DuplexTurn Nano) listens to each pause and says whether you sound finished. Sure: it is sent at once.
  Unsure: after about a second. Clearly in the middle: up to your longest pause, 2 s. While it isn't there yet, or while the
  agent speaks, the fixed pause decides.

### On another machine

For a Pi on a small machine: start the same `pi-speech` on a stronger one, as [speech/README.md](https://github.com/badlogic/pi-roam-voice/blob/c370a38088548d4326215c0546b658da2ec895d7/speech/README.md#on-another-machine)
says, choose **On another machine**, and give:

1. **Its address:** `https://voice.example.com`, or `http://` within a network you trust.
2. **Its token:** the `VOICE_TOKEN` it was started with, in New token. It is kept in Pi's Secrets; no page and no worker
   ever gets it back, and the field clears once it is stored.

The Pi asks what answers there before it uses it (`GET /health`: the name, the version, the API's number). Settings and
everyone's Voice section say when it doesn't answer, refuses the token, is still downloading its models, is too old, or is
no pi-speech at all: other speech services don't work.

The token can also be set from a shell on the Pi's machine without it appearing anywhere else (not in a form, a tool call
or a transcript): the Speech service makes a single-use address valid for 5 minutes (its `tokenDrop`; for an agent that
is Admin of Global, `badlogic__voice__speech__drop`), which takes the token as a POST's body:

```sh
sed -n 's/^VOICE_TOKEN=//p' .env | curl -fsS --data-binary @- "https://<your pi><path>"
```

### More

- A choice made before stays: an address set by an earlier version keeps being used, if a pi-speech answers there.
- A voice saved by a version that had other engines falls back to the default voice; speed and language stay.
- **The voices' licence binds who uses them.** Supertonic 3 is free, also commercially, under OpenRAIL-M: among its use
  restrictions are no medical advice, no imitating people without consent, and saying that a machine speaks where its
  speech is published. [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) has it whole, with Parakeet's (CC BY 4.0, NVIDIA).
- Agents get `badlogic__voice__speech__read` (where it runs, what it is doing), and `__configure` and `__drop` with Admin
  of Global. They have these three tools from a set, **Speech service tools** (`badlogic.voice.tools`): one at Global with
  every tool on. Settings → Things → Agent tools → Speech service tools switches single ones off for a place and everything
  below it (Override here), or takes them out (Disable here). A closed place (Inherit things off) has none until somebody
  lets the set in or makes one there. Voice mode doesn't depend on it.

## Voice activity

A web plugin can read `useRegistry(VoiceActivity)` (`useRegistry` from `@earendil-works/pi-roam/v1/web`,
`VoiceActivity` from `badlogic-voice/contract`). On this page, `userSpeaking` follows speech detection while
unmuted and `agentSpeaking` follows the open playback stream, including buffering, until it drains or is stopped.
Both can be true. Treat `undefined` (plugin unavailable) as idle.

## For other plugins

A plugin's server code speaks and listens through the Speech service of a place by the registry `badlogic.voice.door`,
version 1 (`contract.server.ts`): `at` finds the service that counts at a place, `look` says whether it can be used, `give`
makes a place one of its own, `room` opens a voice room that speaks as the service says, also after somebody chose again. It
hands out no address and no token. It checks no caller: whoever holds it admits their own. Look it up when you need it instead
of depending on this plugin; where this plugin isn't there, there is no door.

## Design

- **Its own speech server is a process of the Pi's server** (`own-process.ts`), never of a session's worker, held from the
  server's start. It runs a copy of its file from the cache folder, so an update of the plugin can replace the file while
  it runs (Windows refuses that), and gets only what a system needs of the Pi's environment. Its standard input ties it
  to the Pi: it ends when that closes, however the Pi ended.
- **The speech service is a thing in Global**, seeded, token in Secrets. One made in another place only chooses what
  speaks there: its other settings refuse.
  Admins of Global (the owner) manage it; everyone may read its address and whether a token is set.
- **Who may use voice in a session:** whoever may send to its agent (Send on the session's agent thing, as
  `SessionAccess` answers it). The room's address is refused to anyone else, and an open room closes the moment Send
  is taken back.
- **One voice for a place**, the language, speed and pauses each person's preferences (`badlogic.voice.speaking`,
  `badlogic.voice.pause`, `badlogic.voice.longest`). Each person has a voice room of their own per conversation on the
  speech service (`p2-roam-<hash of session, conversation and person>`), where they are its owner: the room says the
  agent's answers in their language and at their speed, and their other tabs and devices join the same room, so a sentence is said once.
- **Browsers never reach the speech service.** `WS /x/badlogic.voice/room/<session>/<conversation>` (a single-use
  address from `VoiceService.roomUrl`) is bridged on the server to the service's `/room`. The server signs in with the
  token and sets the identity headers from the request's person, never from the page. Only the room's commands pass
  (`reset`, `vad`, `config`, `speak`, `cancel`), and audio passes both ways.
- **The prompt section** (`voice`): on while anyone's voice mode is on in a conversation. Each person's switch
  (`VoiceMode` on the session's worker, for those with Send) lives with their page's hold of it, so a page closed or a
  lost Send turns it off. It asks for short plain spoken sentences, an announcement before tools, and long work
  handed to a subagent (talking over the agent stops its run). It also asks for answers in the voice's language when
  that isn't English.
- **The pipeline** is p2's voice plugin (`voice/`: the engine, pibot's barge-in detector, playback, interruption by
  words, transcripts waiting for the link, Markdown to speech), ported by way of the game lab's copy. Added here: the
  audio unlocked in the starting tap, the wake lock taken again when the page comes back, and microphone errors in
  words.
- **Diagnostics:** the page's voice log goes to the server's log (over the voice connection, else `POST /x/badlogic.voice/log`; lines
  `[badlogic.voice <person> <client>] …`), independent of optional diagnostics. Standalone logs can include device labels and microphone settings, including identifiers. Protect server logs and avoid sharing raw logs.

## Files

| File | What |
| --- | --- |
| `contract.ts` | the Speech service kind, the speech service tools, `VoiceService`, `VoiceMode`, the preferences, the routes |
| `contract.server.ts`, `door.ts` | speech for other plugins' server code: `at`, `look`, `give`, `room` |
| `store.ts` | the speech service's address and token handle, whether it runs on this machine, what is downloaded, what speaks, and what ends an utterance |
| `server-check.ts` | whether a pi-speech, new enough, answers at an address |
| `own-process.ts`, `own-speech.ts` | the plugin's own speech server: kept running, its download followed |
| `executables.ts` | pinned downloads from the upstream release, not shipped by this Git fork |
| `speech.ts` | the kind's server, the service's voices, the token drop, `VoiceService` |
| `bridge.ts` | the voice room's socket, bridged to the service's `/room` |
| `routes.ts` | a voice's sample, the voice log, the token drop's address |
| `page-log.ts` | the page's voice log in the server's log |
| `worker.ts` | `VoiceMode` on the session's worker, the `voice` prompt section and the agents' tools |
| `web.tsx` | the page's registrations |
| `voice-button.tsx` | the composer's two buttons, the orb and the mute, and the setup's state or an error under the composer |
| `voice-setup.tsx` | what a tap on the microphone does before voice mode is set up |
| `downloads.tsx`, `parts.ts` | the list of downloads |
| `models.tsx` | the Speech service's page: the model, its voices, the end of speech |
| `add-voice.tsx`, `capture.ts`, `recording.ts`, `read-aloud.ts` | adding a voice for Qwen |
| `voice-settings.tsx` | the Voice section of the person's settings |
| `licences.ts` | where the licences are read |
| `trouble.tsx` | why a setup failed, in a sentence, the system's words folded |
| `speech-settings.tsx`, `speech-failure.tsx`, `autosave-row.tsx` | the Speech service's Settings part, and why it can't be used |
| `choice.ts`, `speaking.ts`, `page-fetch.ts` | what a person hears; samples, recordings and the voice log from the page |
| `voice/` | p2's voice pipeline, ported |

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

The page's tests (`test/voice-button.test.tsx`) were written for a test helper that Pi Roam 1.12 no longer has
(`v1/testing/page`); until they are ported they don't run.

## License

[MIT](LICENSE). The voices, the recognizer and the libraries of its own speech server keep their licences:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
## Optional diagnostics

For optional chat diagnostics this adapter checks the **legacy** [PlugDebug](https://github.com/anulman/pi-roam-plug-debug) URL and commit below. Neither the renamed repository nor npm matches. Do not install both. Check the installed revision and source before relying on the integration:

`https://github.com/anulman/pi-roam-plugdebug@49a9924f6a4e414c17d8ce65f199993329347e64`

Collection is off by default. Ask the assistant to turn on debug mode, reproduce the issue, then ask it to read the events. The local buffer rolls over after three minutes. Events read into chat may remain in the conversation after collection stops.
