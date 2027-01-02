# Changelog

## [0.3.2](https://github.com/agentrail-co/agentrail/compare/cli-v0.3.1...cli-v0.3.2) (2027-01-02)


### Features

* **agent-tools:** declare tool content origin and apply notice centrally ([5c1ee36](https://github.com/agentrail-co/agentrail/commit/5c1ee36d18796fbc6a6cd315b6c4b3228b4ff889))
* **api,readiness:** refine link labels, tool notices, and topic content origin ([be68d7c](https://github.com/agentrail-co/agentrail/commit/be68d7c15869fbd1f8c674684873ace78bd89abb))
* **api:** ask the API docs question of links only, and say which tools quote outside text ([3c09f4c](https://github.com/agentrail-co/agentrail/commit/3c09f4cc09178059d89d6d6719e079a7c26ca6e7))
* **cli:** honor NO_COLOR on every command and add --quiet ([6643118](https://github.com/agentrail-co/agentrail/commit/6643118737ab402e8e5ba454d412b65254e51678))
* journeys and alerts name only proven agents, and linking stops stalling ([930754e](https://github.com/agentrail-co/agentrail/commit/930754ea2198c311ec78183f458517de608942d6))


### Bug Fixes

* **readiness:** end a scan at its deadline on sites with very many links ([0ac62f8](https://github.com/agentrail-co/agentrail/commit/0ac62f8ec42d569972ea6a5a851e4fcd39c31d85))
* **readiness:** end scans at their deadline, and bound what a public scan reads ([0492071](https://github.com/agentrail-co/agentrail/commit/0492071e817c433acbc8ac51f538b40b07a8adeb))

## [0.3.1](https://github.com/agentrail-co/agentrail/compare/cli-v0.3.0...cli-v0.3.1) (2026-12-16)


### Features

* **cli:** --baseline regression mode, --fix-prompt-only, Action README ([68c63d3](https://github.com/agentrail-co/agentrail/commit/68c63d3e53a6b03bb58be8a4e5c9935bc0b6527c))
* **cli:** add --baseline regression mode, --fix-prompt-only and Action docs ([67fb43d](https://github.com/agentrail-co/agentrail/commit/67fb43d09cecf71d966b10b6dc0d18a97de0bb0c)), closes [#10](https://github.com/agentrail-co/agentrail/issues/10)


### Bug Fixes

* **cli:** harden rerunCommand escaping, baseline validation, and mismatch sanitization ([703e75b](https://github.com/agentrail-co/agentrail/commit/703e75b82fda6d65ea8a050691d43577527f4bd2))
* **cli:** match CLOUD_CLOSING at start of final prompt paragraph ([7973b1d](https://github.com/agentrail-co/agentrail/commit/7973b1db98fff203e2099cd7de567e7c3cb036b7))

## [0.3.0](https://github.com/agentrail-co/agentrail/releases/tag/cli-v0.3.0) (2026-12-15)

### Bug Fixes

- **ci:** satisfy prefer-regexp-exec in scripts.test.mts and keep prepack stdout clean on Node 22 ([07e9a55](https://github.com/agentrail-co/agentrail/commit/07e9a552dd62bcb3a153cd43c288d0e04386f1d6))
- resolve pre-public legal, release, self-hosted security, and docs audit findings ([340f931](https://github.com/agentrail-co/agentrail/commit/340f9316952b9ffa4461b9d4721a12959cac6e01))
- resolve pre-public legal, release, self-hosted security, and docs audit findings ([f883216](https://github.com/agentrail-co/agentrail/commit/f883216b7e3ed4df5b2d1da74508189211716b87))
