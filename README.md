# Voice mode

Talk to a session's agent by voice, as in p2: a microphone beside Send in every session's composer streams your
speech to a speech service, each finished utterance is sent as your message, and the agent's answers are read aloud
sentence by sentence as they stream. Talking over an answer stops it; saying "stop" also stops the agent's run. While
voice mode is on, the conversation's prompt asks for short spoken answers.

## For people

- **Turn it on:** tap the microphone beside Send in a session. The first time, the browser asks for the microphone.
  The microphone becomes an orb: listening (breathing), hearing you (green), the agent working (spinning amber),
  preparing speech (faint violet), speaking (violet). It pulses with the sound. Nothing shows under the composer while
  voice mode works; an error shows there in plain words until it is fixed.
- **Talk.** Each pause sends what you said as your message. Talk over an answer to stop it; say "stop" (or "be
  quiet", "never mind") to stop the agent too.
- **Tap the orb** while an answer is read to stop the reading; tap it again to turn voice mode off. The small
  microphone beside it mutes you while keeping voice mode on.
- **Your voice:** Your settings → Voice: the voice (every engine's voices; a tap plays it), the language it speaks
  where the engine has several, the speed, and the pause before what you said is sent. These are your preferences:
  the same in every conversation and on every browser.
- **On a phone:** the tap that turns voice mode on also unlocks the audio (iOS Safari plays audio only after a tap).
  The screen stays on while voice mode runs, where the browser can keep it on. If the browser holds the audio back
  (after a locked screen, or after you come back to a conversation whose voice mode was on), the line says so and the
  next tap anywhere lets it play.
- Leaving a conversation suspends its voice mode; coming back starts it again until you turn it off. Closing the page
  ends it.

## Install

Needs Pi Roam 1.13 or newer. Into a running Pi: **Add plugin** on the Plugins page with this repository's address
(`https://github.com/badlogic/pi-roam-voice@release`), or from a terminal on the Pi's machine:

```sh
pi-roam plugin install https://github.com/badlogic/pi-roam-voice@release
```

The `release` branch is the plugin with its speech server for every system, made by CI at each release. **It appears with
the next release; until then install without `@release`.** That is `main`, the source: without the executables, so there
the speech service can only be at an address, until you build one (`speech/README.md`).

The plugin has no runtime dependencies (Pi Roam, React and Elanor are the running Pi's). Its `devDependencies` point
at a local release of Pi Roam (`file:` tarballs on the author's machine), for checking and testing only. To develop it
elsewhere, make a local release from a Pi Roam checkout and point the `file:` paths (in `devDependencies` and
`overrides`) at its tarballs; Pi Roam's `docs/writing-plugins.md` ("Before Pi Roam is on npm") shows the command:

```sh
npm run release:roam:local -- --out ~/pi-roam-release --skip-test   # in the Pi Roam checkout
```

## The speech service

Voice mode needs a speech service. The plugin brings one, and it can use one elsewhere.

**On this machine** (Global's Settings → Speech service → Where it runs). The plugin's own speech server, `pi-speech`:
one executable per system in `bin/` (speech to text with Silero VAD and Parakeet TDT 0.6B v3, text to speech with
Supertonic 3; CPU only). Nothing else to install, no address, no token, no domain.

- The first time it downloads its models, about 1.1 GB, into the Pi's cache folder (`badlogic.voice/models`), each file
  checked; a download that broke goes on where it stopped. The Settings show how far it is.
- It listens on 127.0.0.1 only, on a free port, with a token made at each start. It starts and ends with the Pi, and is
  started again should it die.
- It holds the models in memory (0.8 to 1.1 GB) only while voice mode is in use, and 10 minutes after.
- What you say never leaves the machine the Pi runs on.
- Systems: Linux (any), macOS and Windows, x64 and arm64. Elsewhere the Settings offer an address only.
- **The voices' licence binds who uses them.** Supertonic 3 is free, also commercially, under OpenRAIL-M: among its use
  restrictions are no medical advice, no imitating people without consent, and saying that a machine speaks where its
  speech is published. [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) has it whole, with Parakeet's (CC BY 4.0, NVIDIA).

**At an address.** The same server, or [sts-server](https://github.com/earendil-works/sts-server), on another machine:
for a Pi on a small one. Voice mode uses its `/room` WebSocket, `GET /voices` and `POST /speak`, each with `Authorization:
Bearer $VOICE_TOKEN`:

```sh
VOICE_TOKEN=$(openssl rand -hex 32) HOST=0.0.0.0 PORT=8000 pi-speech serve --download --data ~/.cache/pi-speech
```

Put it behind an https reverse proxy (Caddy: `voice.example.com { reverse_proxy 127.0.0.1:8000 }`).

A voice chosen earlier that the service no longer has (Kokoro's or Pocket's) falls back to its default.

## Setting it up in your Pi (the owner)

The **Speech service** (`badlogic.voice.speech`) is seeded in Global, so every session reaches it. It is configuration:
Global's Settings (Settings → What is here, under Configuration) lists it. Nothing runs until you choose **On this
machine** there. For one at an address instead:

1. **Address:** your service's https address, `https://voice.example.com` (no trailing slash needed).
2. **Token:** its `VOICE_TOKEN`, in New token. It is kept in Pi's Secrets; no page and no worker ever gets it back, and
   the field clears once it is stored.

Its Voices row then counts the service's engines and voices (or says why it doesn't answer). The microphone shows in the
composers once the service is ready.

Or set the token from a shell on the server's machine without it appearing anywhere else (not in a form, a tool call
or a transcript): the Speech service makes a single-use address valid for 5 minutes (its `tokenDrop`; for an agent that
is Admin of Global, `badlogic__voice__speech__drop`), which takes the token as a POST's body:

```sh
sed -n 's/^VOICE_TOKEN=//p' .env | curl -fsS --data-binary @- "https://<your pi><path>"
```

Agents also get `badlogic__voice__speech__read` (where it runs, the address, whether the token is set) and `__configure`
(where it runs, the address; Admin of Global).

The agents have these three tools from a set, **Speech service tools** (`badlogic.voice.tools`): one at Global with every
tool on. Settings → Things → Agent tools → Speech service tools switches single ones off for a place and everything below
it (Override here), or takes them out (Disable here). A closed place (Inherit things off) has none until somebody lets the
set in or makes one there. Voice mode doesn't depend on it.

## Turning it on

Open a session, tap the microphone beside Send, and allow the microphone. Pick your voice in Your settings → Voice.

## Design

- **Its own speech server is a process of the Pi's server** (`own-process.ts`), never of a session's worker, held from the
  server's start. It runs a copy of its file from the cache folder, so an update of the plugin can replace the file while
  it runs (Windows refuses that), and gets only what a system needs of the Pi's environment. Its standard input ties it
  to the Pi: it ends when that closes, however the Pi ended.
- **The speech service is a thing in Global**, seeded (one in Pi), token in Secrets (as the game lab's speech service).
  Admins of Global (the owner) manage it; everyone may read its address and whether a token is set.
- **Who may use voice in a session:** whoever may send to its agent (Send on the session's agent thing, as
  `SessionAccess` answers it). The room's address is refused to anyone else, and an open room closes the moment Send
  is taken back.
- **One voice per person**, not per conversation: the voice and the pause are the person's preferences
  (`badlogic.voice.voice`, `badlogic.voice.pause`). Each person has a voice room of their own per conversation on the
  speech service (`p2-roam-<hash of session, conversation and person>`), where they are its owner: the room says the
  agent's answers in their voice, and their other tabs and devices join the same room, so a sentence is said once.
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
- **Diagnostics:** the page's voice log goes to the server's log (`POST /x/badlogic.voice/log`, lines
  `[badlogic.voice <person> <client>] …`), since a phone's console is out of reach.

## Files

| File | What |
| --- | --- |
| `contract.ts` | the Speech service kind, the speech service tools, `VoiceService`, `VoiceMode`, the preferences, the routes |
| `store.ts` | the speech service's address and token handle, and whether it runs on this machine |
| `own-process.ts`, `own-speech.ts` | the plugin's own speech server: kept running, its download followed |
| `speech/` | the source of the plugin's own speech server, in Rust |
| `bin/` | that server for each system (`pi-speech-<system>-<arch>`), built from it: not in git, but on the `release` branch |
| `scripts/package.mjs` | the package people install: the plugin, `bin/` and the notices |
| `THIRD-PARTY-NOTICES.md`, `licenses/` | the models' and libraries' licences |
| `speech.ts` | the kind's server, the service's voices, the token drop, `VoiceService` |
| `bridge.ts` | the voice room's socket, bridged to the service's `/room` |
| `routes.ts` | a voice's sample, the voice log, the token drop's address |
| `worker.ts` | `VoiceMode` on the session's worker, the `voice` prompt section and the agents' tools |
| `web.tsx` | the page's registrations |
| `voice-button.tsx` | the composer's microphone and orb, and an error under the composer |
| `voice-settings.tsx` | the Voice section of the person's settings |
| `speech-settings.tsx`, `autosave-row.tsx` | the Speech service's Settings part |
| `choice.ts`, `page-fetch.ts` | a voice against the service's offer; samples and the voice log from the page |
| `voice/` | p2's voice pipeline, ported |

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
speech/scripts/cross.sh   # the speech server for every system into bin/ (needs Rust and zig)
npm run package -- /tmp/voice   # the plugin as it is installed
# the round trip through the bridge against the real speech service (the token read from the file, never printed):
BADLOGIC_VOICE_REAL=~/voice.mariozechner.at/.env node --import @earendil-works/pi-roam/v1/testing/register --test test/e2e.test.ts
```

## License

[MIT](LICENSE). The voices, the recognizer and the libraries of its own speech server keep their licences:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
