# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them
privately through GitHub's private vulnerability reporting:
https://github.com/rayjosong/placard/security/advisories/new

Include steps to reproduce, the version or commit, and the impact you
observed. You will get an acknowledgement within a few days.

## Deployment notes for self hosters

- The server refuses to start in production (`NODE_ENV=production`) while
  `ADMIN_PASSWORD` or `SESSION_SECRET` still hold their published default
  values. Set strong unique values.
- Camera access needs HTTPS. Terminate TLS in front of Placard or use a
  tunnel, and do not expose the admin routes over plain HTTP.
- Provider API keys belong in environment variables or a gitignored
  `providers.config.yaml`, never in committed files.
- Back up the `data/` directory. It holds the SQLite database and uploaded
  artwork images.
