## [Unreleased]

### Added

- Speech service tools: the agents' tools over the speech service (`read`, `configure`, `drop`) come from a set, as Pi
  Roam's own do. A place switches single tools off, sets them differently or takes them out (Settings → Things → Agent
  tools).

### Changed

- Needs Pi Roam 1.13. The tools' names stay; in a closed place (Inherit things off) agents no longer have them until
  somebody lets the set in there.
- An agent disables the Speech service at a place only as Admin. People notice nothing.

## [0.1.0]

### Added

- Voice mode in every session's composer: speech to the agent, its answers read aloud, barge-in and "stop", a
  prompt section asking for spoken answers while it is on.
- The Speech service, seeded in Global, its token in Secrets (set in its Settings or dropped from a shell).
- Each person's voice, speed, language and pause in Your settings → Voice.
