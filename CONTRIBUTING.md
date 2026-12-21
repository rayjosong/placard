# Contributing to Placard

Thanks for helping. Placard is a small project, so keep changes focused.

## Setup

Requires Node.js 22+.

```bash
cp .env.example .env
cp providers.config.example.yaml providers.config.yaml
npm install
npm run dev
```

The default `dev-local` embedding provider needs no API keys. Generate the
synthetic sample catalogue with `npm run sample-bundle` and import it from
the admin Bulk Import tab.

## Before opening a pull request

```bash
npm run typecheck
npm test
npm run build
```

- One change per pull request, with the reason in the description.
- Add or update tests for behaviour changes.
- Do not commit real artwork, visitor data, `.env` files, provider configs
  with keys, or production deployment details. Test fixtures must be
  synthetic or clearly licensed for redistribution.
- By contributing, you agree your contribution is licensed under the same
  licence as the project, and you grant the maintainer the right to offer
  the project under commercial licence terms as well.

## Reporting bugs

Include what you expected, what happened, your deployment shape (Docker,
Fly.io, bare Node), the embedding provider in use, and relevant server logs
with secrets and visitor data removed.
