# Contributing

This repository has one TypeScript package, `nirium-pollar-adapter`. The SDK, the CLI and the MCP server are in [`nirium`](https://github.com/nirium-protocol/nirium), and the contracts in [`nirium-core`](https://github.com/nirium-protocol/nirium-core).

Everyone here follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Set up

You need Node 22.12 or later.

```bash
git clone https://github.com/nirium-protocol/nirium-pollar-adapter.git
cd nirium-pollar-adapter
npm install
npm test
```

| Command | What it does |
|---|---|
| `npm run build` | Compiles to `dist/` |
| `npm run typecheck` | Checks the types, also against the real `@pollar/core` |
| `npm test` | Builds and runs the tests. They need no key and no network |

| Folder | What is there |
|---|---|
| `src/` | The adapter, one file |
| `test/` | Tests, and the contract test against `@pollar/core` |
| `examples/` | A payment with a plain key, and the tests we ran with a real Pollar login (`spike-19/`) |

## Send a change

1. Fork the repository and make a branch.
2. Make the change, with a test if it changes behavior.
3. Run `npm run typecheck` and `npm test`.
4. Open a pull request against `main`. Say what changed, why, and how you checked it.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`.

TypeScript is in strict mode, and public functions have explicit types. Write a comment only when the reason isn't obvious.

## If you use AI

Say so. A commit made with AI help ends with a `Co-Authored-By: <model> <noreply@anthropic.com>` line that names the model that made it. We never remove that line, and never add it where it isn't true.

Reviews between the two maintainers (@Eras256 and @M0nsxx) are often drafted with Claude. Since 15 Nov 2026, those reviews say `AI-assisted review (Claude)` in the first line. Many reviews from October and early November 2026 were drafted the same way and didn't say it, often from the author's own session: this note is the disclosure for those. An approval here means that a second maintainer took responsibility for the change. It is not an independent audit.

## Security

Don't open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).

## License

Your contributions are licensed under [Apache-2.0](LICENSE).
