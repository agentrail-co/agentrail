# Agent Readiness in GitLab CI and CircleCI

Agentrail can check a preview build without a Cloud account,
API keys, or deployment credentials. The same local CLI used
by the GitHub Action can run in GitLab CI and CircleCI.

These examples assume a Node.js application with a committed
npm lockfile, a build script, and a Vite-compatible preview
command. Adapt the build and preview commands to your application.

## Shared readiness script

Create `scripts/check-agent-readiness.sh` in your application
repository:

```bash
#!/usr/bin/env bash
set -euo pipefail

mkdir -p agentrail-report
rm -f agentrail-report/result.json

npm run preview -- --host 127.0.0.1 --port 4321 \
  > agentrail-report/preview.log 2>&1 &
preview_pid=$!

trap 'kill "$preview_pid" 2>/dev/null || true' EXIT

url="http://127.0.0.1:4321"
ready=false

for attempt in $(seq 1 30); do
  if curl --fail --silent --max-time 2 "$url" > /dev/null; then
    ready=true
    break
  fi

  if ! kill -0 "$preview_pid" 2>/dev/null; then
    echo "Preview server exited before becoming ready." >&2
    exit 4
  fi

  sleep 1
done

if [ "$ready" != "true" ]; then
  echo "Preview server did not become ready." >&2
  exit 4
fi

status=0
npx --yes agentrail-cli@0.3.1 check \
  --fail-below 70 \
  --format markdown \
  --json-file agentrail-report/result.json \
  -- "$url" > agentrail-report/summary.md || status=$?

# Preserve the CLI failure and reject missing reports on
# otherwise successful or threshold-failure runs.
if [ ! -s agentrail-report/result.json ]; then
  case "$status" in
    2|4) ;;
    *) status=5 ;;
  esac
fi

if [ -s agentrail-report/summary.md ]; then
  cat agentrail-report/summary.md
fi

exit "$status"
```

The CLI version is pinned for reproducibility. Update the pin
deliberately when adopting a newer release. Adjust the readiness
threshold to suit your project.

## GitLab CI

Add the following job to `.gitlab-ci.yml`:

```yaml
agentrail_readiness:
  image: node:24
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - npm ci
    - npm run build
    - bash scripts/check-agent-readiness.sh
  artifacts:
    when: always
    paths:
      - agentrail-report/
    expire_in: 14 days
```

The job fails when the readiness threshold is not met or the
scan cannot complete. Any generated report and preview log
remain available as job artifacts, including on failure.

If your pipeline already defines custom stages, assign this
job to an appropriate existing stage.

## CircleCI

Add the following to `.circleci/config.yml`, or merge the job
and workflow into your existing configuration:

```yaml
version: 2.1

jobs:
  agentrail_readiness:
    docker:
      - image: cimg/node:24.0
    steps:
      - checkout
      - run:
          name: Install dependencies
          command: npm ci
      - run:
          name: Build preview
          command: npm run build
      - run:
          name: Check Agent Readiness
          command: bash scripts/check-agent-readiness.sh
      - store_artifacts:
          path: agentrail-report
          destination: agentrail-readiness

workflows:
  readiness:
    jobs:
      - agentrail_readiness
```

The workflow retains available scan artifacts even when the
readiness command fails. Configure the project's VCS triggers
to run the workflow for pull requests.

## Exit codes

| Code | Meaning                                           |
| ---- | ------------------------------------------------- |
| 0    | Readiness check passed the configured threshold.  |
| 1    | Score below the threshold or baseline regression. |
| 2    | Invalid CLI usage or unusable baseline.           |
| 4    | Target is unreachable.                            |
| 5    | Unexpected error.                                 |

Treat non-zero exit codes as CI failures. Do not use
`|| true`, `allow_failure: true`, or an unconditional
`exit 0` around the readiness command.

A usage or connectivity error may not produce a JSON report.
Inspect the job output and preview log when that happens.

## Security for untrusted contributions

- Run checks against a local preview with synthetic test data.
- Do not supply deployment tokens, model API keys, production
  credentials, or privileged runner access to fork builds.
- In GitLab, keep privileged variables protected and avoid
  running unreviewed fork code with parent-project credentials.
- In CircleCI, leave "Pass secrets to builds from forked pull
  requests" disabled where that project setting is available.
  Do not attach privileged contexts to these jobs.
- Treat report and preview output as untrusted data. Do not
  execute its contents or publish sensitive application logs.
- Use an isolated runner and job-scoped credentials with the
  minimum permissions required by your CI provider.

For GitHub Actions, see the [GitHub Action guide](../action/README.md).
