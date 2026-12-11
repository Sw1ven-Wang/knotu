# CLI protocol replay

These files use the sanitized native terminal and usage frames documented in [usage](../usage/README.md). Session IDs, assistant text, and text fragments are synthetic additions for deterministic protocol assertions. The replay uses the production stream decoder and launches no CLI.

When validating an upgraded CLI, capture JSON stream frames for a short answer and a resume. Remove prompts, paths, credentials and identifiers. Replace the matching fixture and check the session, answer, usage and terminal-event assertions before changing the verified version.
