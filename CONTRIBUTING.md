# Contributing

Bug reports, ideas and pull requests are welcome.

- **Bugs and ideas**: open an [issue](https://github.com/Collin12-bit/aurral-classical/issues/new/choose) with the matching form. Remove server addresses, paths, usernames and keys from anything you paste.
- **Security problems**: report them privately, as described in [SECURITY.md](SECURITY.md).
- **Problems with Aurral itself** belong in [Aurral's issues](https://github.com/lklynet/aurral/issues).

## Pull requests

Read [AGENTS.md](AGENTS.md) first: it describes the code layout and the rules a change
must keep (classical music only, searches always name who plays, files are never
damaged, no personal data in the repo). Then:

```bash
npm ci
npm test
npm run build   # commit the rebuilt index.js with your change
```

Add a test for what you change, update the README if settings or behavior change, and
add a line to `CHANGELOG.md` under the next version. Keep pull requests to one change.
