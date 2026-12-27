## [Unreleased]

### Added

- The MIT licence.
- `THIRD-PARTY-NOTICES.md`: the licences of the voices (Supertonic 3, OpenRAIL-M, whose use restrictions bind whoever
  uses them), the recognizer (Parakeet, CC BY 4.0) and the libraries.
- The speech service on this machine: the plugin brings its own speech server and the Pi runs it, for Linux, macOS and
  Windows. Choose it in the Speech service's Settings (Where it runs); it downloads its models once (about 1.1 GB) and
  needs no address, token or domain. An address works as before. On a fast PC it starts to speak in 40 to 150 ms.
  Whoever tried it before downloads the recognizer again (740 MB); the old one is deleted.
- Agents that are Admin of Global can choose it (`badlogic__voice__speech__configure`'s `own`).
- Speech service tools: the agents' tools over the speech service (`read`, `configure`, `drop`) come from a set, as Pi
  Roam's own do. A place switches single tools off, sets them differently or takes them out (Settings → Things → Agent
  tools).

### Changed

- Installed from the `release` branch, which carries the speech server for every system.
- A saved Kokoro or Pocket voice falls back to the default voice where the speech service has only Supertonic.
- Needs Pi Roam 1.13. The tools' names stay; in a closed place (Inherit things off) agents no longer have them until
  somebody lets the set in there.
- An agent disables the Speech service at a place only as Admin. People notice nothing.

## [0.1.0]

### Added

- Voice mode in every session's composer: speech to the agent, its answers read aloud, barge-in and "stop", a
  prompt section asking for spoken answers while it is on.
- The Speech service, seeded in Global, its token in Secrets (set in its Settings or dropped from a shell).
- Each person's voice, speed, language and pause in Your settings → Voice.
