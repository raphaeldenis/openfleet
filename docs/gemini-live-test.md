# Live Gemini test

**In brief.** One opt-in test drives the real `gemini` binary for one turn and says whether the login link of a session home works, whether the session starts, and whether the Gemini folder of the user stayed as it was. Only the maintainer runs it, from a terminal, on the account and the machine of their choice. No agent runs it, reads the login, or reads `~/.gemini`. CI and the pre-push never collect it.

Files: `packages/core/src/harness/geminiCli/geminiCliHarness.live.test.ts` (the test), `geminiLiveTurn.testkit.ts` and `geminiLiveHome.testkit.ts` (what it runs, tested on a fake binary in `geminiLiveTurn.testkit.test.ts` and `geminiLiveHome.testkit.test.ts`), `geminiCliHarness.live.collection.test.ts` (proves the file is collected only with its own variable).

**Paste only the report: its six lines, in this order, the first starting with `issue: `; never the rest of the terminal.** The lines are `issue:`, `lien de connexion:`, `dossier Gemini de l'utilisateur:`, `dossier de connexion:`, `assertions du home de session:` and `lignes de journal masquées :`.

## Decisions that stay with the maintainer

- Lifting the guard "no real turn" and choosing which account the turn spends are the maintainer's decision and gesture. The review of the script by another agent does not lift it.
- The test spends one real turn on the `pro` model. `flash` and `auto` are refused by `APPROVED_GEMINI_MODELS` (`geminiLaunchConfig.ts:10`), so `pro` is the cheapest model the harness accepts.

## Rules before running

1. **No other `gemini` session is open** on the machine during the test.
2. **Never run `gemini` without `GEMINI_CLI_HOME`.** Without it the binary uses `~/.gemini` of the user.
3. **A login made with an older version of OpenFleet or of Gemini is no longer recognised.** The login must be made again (step 1). The report then says `lien absent`.
4. Run it from a terminal you type in. The test refuses to start when the standard input is not a terminal, when `OPENFLEET_GEMINI_LIVE=1` is not set, or when the environment holds the marker of an agent session (the names in `SESSION_MARKERS` of `packages/core/src/process/childEnvironment.ts`, copied in `geminiLiveHome.testkit.ts`).
5. What this test requires, and nothing else: `OPENFLEET_GEMINI_LIVE_BINARY` is an absolute path (the pinned `gemini`, never the one found through `PATH`), `OPENFLEET_GEMINI_LIVE_LOGIN_ROOT` is an absolute path to a folder of its own (neither `~/.gemini` nor inside or around it), and `OPENFLEET_GEMINI_LIVE_REPOSITORY` is a plain folder name (letters, digits, `.`, `_`, `-`). The test builds the harness itself and does not read `config.json`: the reservation of the repository in `geminiCli.reservedRepositories` is not checked by this test, and is not needed for it.

## Steps

1. **Log in once (by hand).** Create the folder, then start the pinned `gemini` with the two variables, in a terminal you type in, and log in:

   ```sh
   mkdir -p -m 0700 <loginRoot>/<repository>
   GEMINI_CLI_HOME=<loginRoot>/<repository> \
   GEMINI_FORCE_FILE_STORAGE=true \
   <absolute path of the pinned gemini>
   ```

   Follow the login the binary asks for, then leave it with `/quit` (or press Ctrl+C twice). Both ways of leaving are UNVERIFIED here: no agent ran `gemini`. The login file lands under `<loginRoot>/<repository>/.gemini/`; nobody reads it. `<loginRoot>` must not be `~/.gemini` nor inside or around it, and neither `<loginRoot>`, `<loginRoot>/<repository>` nor its `.gemini` folder may be a symbolic link.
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

The lines of the report, after `issue:` (the table above):

- `lien de connexion:` `lien présent`, `lien absent`, `lien vers une autre cible`, or `lien remplacé par un fichier` when the binary replaced the link by a real file during the turn (the file is not opened).
- `dossier Gemini de l'utilisateur:` and `dossier de connexion:` `inchangé`, or `changé: N ajoutées, N retirées, N modifiées`. The comparison is one `lstat` per entry of the root (type, size, modification time), before and after. No file is opened and no entry name is printed.
- `assertions du home de session:` all true, or the names of the failed assertions (settings file removed, only allowed entries, no token left).

## What the test never does

- It reads no file under `~/.gemini` nor under the login folder, and writes no entry name of those folders in its output, its logs or a file. A refusal or a failure carries a fixed sentence, or the fixed name of a failed assertion: never a path, an entry name or file content.
- It runs in a private temporary folder (mode 0700) that a `finally` removes. The login folder is never deleted.
- It starts nothing before its guard has accepted the run.

## What not to paste

Do not paste the content of a login file, a token, an entry name of `~/.gemini` or of the login folder, or the stderr of `gemini` in a report. The verdict lines above are what is shared.

## Limits (UNVERIFIED)

- **Codex marker.** Codex: marqueur Codex non identifié. `CODEX_SESSION_MARKERS_UNKNOWN` is empty on purpose: it declares a gap, it protects nothing. Against a Codex session, the guard "standard input is a terminal" is the only barrier. A test requires the constant to be declared and this sentence to stay in this document.
- **CI and the pre-push.** `OPENFLEET_GEMINI_LIVE=1` inherited from a shell does not make CI collect the file: the exclusion in `vitest.config.ts` keeps it out whenever `CI` is non-empty, and the guard refuses a run with `CI` set. In a pre-push hook the file is collected if the variable is inherited, then the guard refuses it: the standard input of a hook is not a terminal, and the agent markers are refused. The variable is in no script of the repository.
- **Cleanup.** The test removes its temporary folder in a `finally`, even when closing the hook server fails or hangs (abandoned after 2 s), and on `SIGINT` or `SIGTERM` (handlers set during the turn and removed after it: they kill the binary, remove the folder, and send the signal again). It cannot do so on `SIGKILL`, on a crash of the process, or if vitest ends its worker without passing it the signal: the folder `gemini-live-*` under the system temporary folder then remains, to be removed by hand. It holds the session home (the MCP token of the run, valid for a closed local address only) and never a copy of the login.
- **Roots must be plain folders.** Before anything starts, `lstat` (which follows nothing) must show that the login root, `<loginRoot>/<repository>`, its `.gemini` folder and the `.gemini` folder of the user are folders and not symbolic links; an absent one only means no login yet. Otherwise the run is refused with the fixed message `racine de connexion non conforme`, no path, before any process. A `~/.gemini` that is a link (dotfiles manager) is therefore refused: make the run on a machine or account where it is a folder. The snapshots refuse a link or a non-folder root the same way, so listing never goes through a link.
- **Absent login.** If the login root, `<loginRoot>/<repository>` or its `.gemini` folder is absent, the run stops before any process with `connexion absente, voir la procédure`: no real request is spent to learn it. A `.gemini` folder that exists without the login file gives the outcome `lien absent`. An absent `~/.gemini` is accepted (empty snapshot).
- **Journal masked.** The daemon code journals through `console.log`, `console.warn` and `console.error` with entry names and paths. During the run those three only count their lines (the report says `lignes de journal masquées : N`), and are restored afterwards. The output of the `gemini` binary never reaches the terminal: it is read through pipes into memory (`geminiTurnRunner.ts:92-98`) and only the final answer goes to the handle listeners, which the test does not register. Any other error from the run is replaced by one fixed message.
- **What the snapshot of `~/.gemini` sees.** Only the entries at the root of that folder (type, size, modification time). A write inside an existing sub-folder, or in place in a file that keeps its size and the folder keeps its modification time, is not seen.
- **No request cap.** The design talked of at most 3 requests; nothing enforces it. The test sends one message with a delay of 120 s, and has no mechanical cap on requests.
- **Hook server of the test.** The hooks the harness posts can carry the stderr of the binary or a login path (an error of `geminiHome.ts` is reported as a `Notification`). The server of the test (`geminiLiveHookServer.testkit.ts`) reads each body, keeps only the event names (an unknown name becomes `unknown`) and whether the last `Stop` had a message, and keeps the body nowhere. The shared `startHookServer` of `geminiCli.testkit.ts`, which keeps bodies, is not used by the live test.
- **Cleanup that fails.** If the temporary folder cannot be removed, the error is one fixed message with no path (`gemini-live-*` is to be removed by hand), and the journal, the signal handlers and the re-sent signal are still handled. The in-memory buffer of `logger.ts` is not a channel: nothing reads it in this test.
- **Abandoned closing.** The signal handlers stay until the temporary folder is removed, so a signal that arrives while the hook server closes is handled too. If the closing of the hook server never ends, it is abandoned after 2 s and the local listener (127.0.0.1, random port, only for this run) stays until the process ends: the testkit server only offers `close`.
- **Login folder watched.** "dossier de connexion" covers the root entries of the login root, of the repository folder and of its `.gemini` folder (type, size, modification time): a login file rewritten in place or renamed is reported `changé`, never named.
- **Terminal under vitest.** A vitest worker reads a piped standard input, so `vitest.config.ts` records `isatty(0)` of the launching process in `OPENFLEET_GEMINI_LIVE_STDIN_IS_TERMINAL`, overwriting any inherited value. That a real terminal run reports `1` has not been observed: no agent ran the test.
- The behaviour of the real binary is not verified: that it follows the link, that it rewrites the file through the link, that the key derived from the host name and the user still decrypts after `HOME` changes.
