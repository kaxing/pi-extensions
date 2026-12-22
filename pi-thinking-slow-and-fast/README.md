# pi-thinking-slow-and-fast

Open a right-hand fast-thinking column in Pi seeded with your main thread's context, without interrupting the main session.

## Usage

- `/now [question | new | list]` — Open the fast-thinking column (aliases: `/btw`, `/ask` if unclaimed).
- `Ctrl+\` — Toggle the right-hand column.

Inside the column:

- `/new` — Start a fresh fast session
- `/list` — Switch between previous fast sessions
- `/model` — Choose model
- `/thinking` — Choose thinking/effort level
- `/inject` — Close and submit the result back to the main thread
- `/help` — Show commands and shortcuts

## Optional

Install [`@sting8k/pi-vcc`](https://www.npmjs.com/package/@sting8k/pi-vcc) (`pi install npm:@sting8k/pi-vcc`) for compacted main-thread context and `vcc_recall`. Without it, the extension falls back to a plain digest of recent messages.
