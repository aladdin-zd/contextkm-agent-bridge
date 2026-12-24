# Security

This app gives an AI access to files on your PC, so security reports are very
welcome.

## Report a vulnerability

Please do not open a public issue. Use **Security → Report a vulnerability** on
this repository's GitHub page. Include the version, what you did, and what you
could reach that you should not have been able to.

Please test only against your own PC and your own relay, not other people's
devices on the public relay.

## In scope

- Reading, changing or listing anything outside the folders and access levels
  the user granted (path tricks, links, races).
- Reaching another user's device, session or data through the relay.
- Another website or another machine using the local control panel.
- Weaknesses in pairing, OAuth or token handling.

## Known limits, not vulnerabilities

- The relay operator can see traffic passing through the relay.
- *Shell* access runs with the user's full rights and is not confined to the
  folder. It is off by default.
- The secret-file filter goes by file name. It is a safety net, not a guarantee,
  and shell commands bypass it.
- Likely secrets inside other files are hidden before the AI sees them. In code
  files only quoted values next to a name like `password` or `apiKey` and known
  token formats are hidden, so the AI can still review the code. This is also a
  safety net: do not share a folder with real secrets in it.
- Text inside files can try to steer the AI (prompt injection).
- Other programs running as the same Windows user are trusted.
