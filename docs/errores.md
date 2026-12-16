# Error log

Problems found in Vigía itself and how they were fixed. Newest first.

## 2026-12-15: one error opened hundreds of issues

- **Symptom:** a burst of the same database error opened 265 issues in about 3 seconds.
- **Cause:** every message carried a unique opaque reference (`e_fPYqxG_9b...`). `normalizeMessage` only
  collapsed UUIDs and standalone hex, and redaction had already replaced part of the reference with `[num]`,
  so each occurrence got its own fingerprint.
- **Fix:** tokens of 16+ characters that keep switching between letters and digits become `<id>`.
- **Check:** 60 real events from the burst went from 58 groups to 1. Tests in `test/lib.test.ts`.
- **Side effect:** open issues whose message has such an id get a new fingerprint on their next event.
