# pi-egress-attempt

Inspired by [pi-files-touched](https://pi.dev/packages/pi-files-touched).

Track what domains, URLs, searches, and remote hosts an agent attempts to reach across a Pi session branch.

Entries are read from tool calls in the session, not observed network traffic. Counts are tool calls that mention a target, not requests sent.

## Install

```sh
git clone https://github.com/kaxing/pi-extensions.git
pi install ./pi-extensions/pi-egress-attempt
```

## Usage

- `/egress-attempt` — List egress attempts in the current session branch. Pick a row to open it in the browser or copy it, or choose **Export as HTML**.
- `/egress-attempt html` — Merge the session's records into `egress-attempt.html` in the current working directory. Repeat exports never count the same tool call twice.

## Tracked

- URLs and `git@` remotes in `bash` / `bg_run` commands
- `git push/pull/clone`, `npm publish/install`, `ssh`, `gh`, and similar when no URL is given
- Search tool queries, and `url` / `urls` / `sources` arguments of other tools

Localhost is ignored. Read/write is guessed from command flags, loops count as one call, and a `||` fallback is skipped when the call succeeded.
