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

Pi Roam isn't on npm yet. Into a running Pi: **Add plugin** on the Plugins page with this repository's address
(`https://github.com/badlogic/pi-roam-voice`), or from a terminal on the Pi's machine:

```sh
pi-roam plugin install https://github.com/badlogic/pi-roam-voice
```

The plugin has no runtime dependencies (Pi Roam, React and Elanor are the running Pi's). Its `devDependencies` point
at a local release of Pi Roam (`file:` tarballs on the author's machine), for checking and testing only. To develop it
elsewhere, make a local release from a Pi Roam checkout and point the `file:` paths (in `devDependencies` and
`overrides`) at its tarballs; Pi Roam's `docs/writing-plugins.md` ("Before Pi Roam is on npm") shows the command:

```sh
npm run release:roam:local -- --out ~/pi-roam-release --skip-test   # in the Pi Roam checkout
```

## The speech service

Voice mode needs a speech service: p2's **sts-server** (speech to text with Silero VAD and Parakeet TDT 0.6B v3; text
to speech with Supertonic 3, Kokoro and Kyutai Pocket TTS; CPU only). Voice mode uses its `/room` WebSocket, `GET
/voices` and `POST /speak`, each with `Authorization: Bearer $VOICE_TOKEN`. The copy in Pi's repository
(`apps/p2/voice-server`) is an older version without `/room` and does not work with this plugin; use sts-server
(`earendil-works/sts-server`, not public yet).

Run it as voice.mariozechner.at does: its Docker image behind an https reverse proxy, with the token in an `.env`
file:

```sh
git clone https://github.com/earendil-works/sts-server && cd sts-server
docker build -t p2-voice .
echo "VOICE_TOKEN=$(openssl rand -hex 32)" > .env
docker run -d --restart unless-stopped --env-file .env -p 8000:8000 p2-voice
curl -s http://localhost:8000/health    # {"ok": true}
```

Then put it behind https (Caddy, for example: `voice.example.com { reverse_proxy localhost:8000 }`).

## Setting it up in your Pi (the owner)

The **Speech service** (`badlogic.voice.speech`) is seeded in Global, so every session reaches it. It is configuration:
Global's Settings lists it with the configuration. Its Settings take the service's address
(`https://voice.example.com`) and its token. The token is kept in Pi's Secrets; no page and no worker ever gets it
back. The microphone shows only once both are set.

To set the token from a shell on the server's machine without it appearing anywhere else (not in a form, a tool call
or a transcript), the Speech service makes a single-use address valid for 5 minutes (its `tokenDrop`; for an agent
that is Admin of Global, `badlogic__voice__speech__drop`), which takes the token as a POST's body:

```sh
sed -n 's/^VOICE_TOKEN=//p' .env | curl -fsS --data-binary @- "https://<your pi><path>"
```

Agents also get `badlogic__voice__speech__read` (the address, whether the token is set) and `__configure` (the
address, Admin of Global).

## Turning it on

Open a session, tap the microphone beside Send, and allow the microphone. Pick your voice in Your settings → Voice.

## Design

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
| `contract.ts` | the Speech service kind, `VoiceService`, `VoiceMode`, the preferences, the routes |
| `store.ts` | the speech service's address and token handle |
| `speech.ts` | the kind's server, the service's voices, the token drop, `VoiceService` |
| `bridge.ts` | the voice room's socket, bridged to the service's `/room` |
| `routes.ts` | a voice's sample, the voice log, the token drop's address |
| `worker.ts` | `VoiceMode` on the session's worker and the `voice` prompt section |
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
# the round trip through the bridge against the real speech service (the token read from the file, never printed):
BADLOGIC_VOICE_REAL=~/voice.mariozechner.at/.env node --import @earendil-works/pi-roam/v1/testing/register --test test/e2e.test.ts
```
