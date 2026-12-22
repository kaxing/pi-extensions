# pi-extensions

Home-made extensions for Pi by kaxing.

## Install

```sh
pi install git:github.com/kaxing/pi-extensions
```

To enable only a specific extension, filter it in Pi's `settings.json`:

```json
{ "source": "git:github.com/kaxing/pi-extensions", "extensions": ["pi-egress-attempt/**"] }
```

## Extensions

- [`pi-egress-attempt`](./pi-egress-attempt) — Track internet egress attempts (URLs, searches, remote hosts) across a Pi session branch with `/egress-attempt`.
- [`pi-thinking-slow-and-fast`](./pi-thinking-slow-and-fast) — Open a right-hand fast-thinking column (`/now`, `Ctrl+\`) seeded with main-thread context.
