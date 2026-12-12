# Contributing

Thanks for helping out. Small, focused pull requests are easiest to review.

## Setup

Requires Node 24.17 or newer.

```sh
npm ci
npm run build
```

Set the variables from the README, at least `DISCORD_BOT_TOKEN` and `FLUXER_BOT_TOKEN`, in `.env`. Docker alternative: `docker compose up -d --build`.

## Before you open a PR

Run the same checks as CI:

```sh
npm run check       # Biome lint, format and import order (warnings are errors)
npm run typecheck
npm test
npm run build
```

`npm run format` fixes formatting. CI also builds the Docker image and smoke-tests it.

## Pull requests

- Branch from `main` and open a PR against it. Direct pushes to `main` are not accepted.
- `biome`, `test` and `docker` must pass before a PR can be merged.
- Describe what changed and why in a few sentences.
- Add or update tests for behavior changes.
- Keep unrelated changes out of the PR.
- PRs are squash-merged, so the PR title becomes the commit message.

## Style

- Everything in the repository is English: code, comments, docs, commit and PR text.
- Commit messages and PR titles are short and in the imperative ("Fix webhook retry").
- Do not log message content. Logs may contain IDs and error details only.
- Never commit tokens, webhook URLs or `.env` files.

## Reporting bugs

Open an issue with the bridge version, what you expected, what happened, and relevant log lines. Remove tokens, webhook URLs and message content first.

## Security

Do not post vulnerabilities in public issues. Use GitHub's private vulnerability reporting on the Security tab of this repository.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
