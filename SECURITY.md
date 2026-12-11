# Security

Instazap runs on your own PC and holds an Instagram access token, so token handling is treated as the main risk.

- The dashboard binds to `127.0.0.1` only and needs a launch key, a session cookie, a custom header and a matching origin.
- Tokens are encrypted with Windows DPAPI (current user) and never appear in API responses, logs or stored traces.
- The only server reachable from the internet (through your tunnel) serves random, expiring media links, plus `/webhook` when auto-reply is on.

Please report a vulnerability privately through GitHub's "Report a vulnerability" button on the Security tab, not in a public issue. Never post an access token anywhere.
