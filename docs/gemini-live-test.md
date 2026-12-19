# Live Gemini test

**In brief.** One opt-in test drives the real `gemini` binary for one turn and says whether the login link of a session home works, whether the session starts, and whether the Gemini folder of the user stayed as it was. Only Raphaël runs it, from a terminal, on the account and the machine he chooses. No agent runs it, reads the login, or reads `~/.gemini`. CI and the pre-push never collect it.

Files: `packages/core/src/harness/geminiCli/geminiCliHarness.live.test.ts` (the test), `geminiLiveTurn.testkit.ts` and `geminiLiveHome.testkit.ts` (what it runs, tested on a fake binary in `geminiLiveTurn.testkit.test.ts` and `geminiLiveHome.testkit.test.ts`), `geminiCliHarness.live.collection.test.ts` (proves the file is collected only with its own variable).

## Decisions that stay with Raphaël

- Lifting the guard "no real turn" and choosing which account the turn spends are his decision and his gesture. The review of the script by another agent does not lift it.
- The test spends one real turn on the `pro` model. `flash` and `auto` are refused by `APPROVED_GEMINI_MODELS` (`geminiLaunchConfig.ts:10`), so `pro` is the cheapest model the harness accepts.

## Rules before running

1. **No other `gemini` session is open** on the machine during the test.
2. **Never run `gemini` without `GEMINI_CLI_HOME`.** Without it the binary uses `~/.gemini` of the user.
3. **A login made with an older version of OpenFleet or of Gemini is no longer recognised.** The login must be made again (step 1). The report then says `lien absent`.
4. Run it from a terminal you type in. The test refuses to start when the standard input is not a terminal, when `OPENFLEET_GEMINI_LIVE=1` is not set, or when the environment holds the marker of an agent session (the names in `SESSION_MARKERS` of `packages/core/src/process/childEnvironment.ts`, copied in `geminiLiveHome.testkit.ts`).
5. The repository is reserved for Gemini in `config.json` (`geminiCli.reservedRepositories`) and the binary is pinned to an absolute path.

## Steps

1. **Log in once (by hand).** With `GEMINI_CLI_HOME=<loginRoot>/<repository>` and `GEMINI_FORCE_FILE_STORAGE=true`, start `gemini` yourself and log in. The login file lands under `<loginRoot>/<repository>/.gemini/`. Nobody reads it.
2. **Run the test.**

   ```sh
   OPENFLEET_GEMINI_LIVE=1 \
   OPENFLEET_GEMINI_LIVE_BINARY=<absolute path of the pinned gemini> \
   OPENFLEET_GEMINI_LIVE_LOGIN_ROOT=<loginRoot> \
   OPENFLEET_GEMINI_LIVE_REPOSITORY=<repository folder name> \
   pnpm --filter @openfleet/core exec vitest run src/harness/geminiCli/geminiCliHarness.live.test.ts
   ```

3. **Read the verdict.** The report carries verdicts and counts only.

| Issue | Meaning |
|---|---|
| `lien absent` | The session home has no usable link to the login file: the login is missing, was made by an older version, or sits under another folder. The turn is not judged. |
| `lien présent et tour refusé` | The link exists and the turn did not end with `SessionStart`, `UserPromptSubmit`, `Stop` and a non-empty answer: the login may not be accepted (for instance the file cannot be decrypted after a change of host name or user) or the binary failed. |
| `tour réussi` | The link exists, the session started, the answer is not empty. |

The other lines of the report:

- `lien de connexion`: `lien présent`, `lien absent`, `lien vers une autre cible`, or `lien remplacé par un fichier` when the binary replaced the link by a real file during the turn (the file is not opened).
- `dossier Gemini de l'utilisateur` and `dossier de connexion`: `inchangé`, or `changé: N ajoutées, N retirées, N modifiées`. The comparison is one `lstat` per entry of the root (type, size, modification time), before and after. No file is opened and no entry name is printed.
- `assertions du home de session`: all true, or the names of the failed assertions (settings file removed, only allowed entries, no token left).

## What the test never does

- It reads no file under `~/.gemini` nor under the login folder, and writes no entry name of those folders in its output, its logs or a file. A failure message carries the name of the assertion and a path under the session home, never file content.
- It runs in a private temporary folder (mode 0700) that a `finally` removes. The login folder is never deleted.
- It starts nothing before its guard has accepted the run.

## What not to paste

Do not paste the content of a login file, a token, an entry name of `~/.gemini` or of the login folder, or the stderr of `gemini` in a report. The verdict lines above are what is shared.

## Limits (UNVERIFIED)

- **Codex marker.** The marker of a Codex agent session is not identified in the repository (`CODEX_SESSION_MARKERS` is empty). Against a Codex session, the guard "standard input is a terminal" is the net. A test pins that the list is empty and that the missing terminal alone refuses.
- **Terminal under vitest.** A vitest worker reads a piped standard input, so `vitest.config.ts` records `isatty(0)` of the launching process in `OPENFLEET_GEMINI_LIVE_STDIN_IS_TERMINAL`, overwriting any inherited value. That a real terminal run reports `1` has not been observed: no agent ran the test.
- The behaviour of the real binary is not verified: that it follows the link, that it rewrites the file through the link, that the key derived from the host name and the user still decrypts after `HOME` changes.
