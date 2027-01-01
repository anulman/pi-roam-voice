# Testing

Run only cheap, focused checks locally by default. Use GitHub-hosted CI for expensive suites, batches and cacheable work. Check the PR for results on the exact revision before starting another run.

`.github/workflows/fast.yml` runs focused tests only. Keep all required integration, device and release checks. If CI lacks coverage, name the missing check and propose a hosted job. If a heavy local run is unavoidable, ask for explicit approval first. A CI failure or delay is not permission to run the suite locally.
