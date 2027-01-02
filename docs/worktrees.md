# Worktrees: git hooks, post-create hook, listing and removal

OpenFleet creates a git worktree per task (`create_worktree`, or `POST /api/sessions` with `repoPath` and `branchName`) under `<OPENFLEET_HOME>/worktrees`. This page covers what runs after creation and how worktrees are listed and removed.

## Starting point (`base_ref`)

`create_worktree` takes an optional `base_ref`: a branch, tag or commit sha that already exists in the repository. The new branch starts at the commit it resolves to, instead of the current HEAD of `repo_path`. A manager uses it to cut a worktree from an integration branch or from `origin/main` after a fetch.

- Only a plain spelling is accepted: letters, digits, `.`, `_`, `-` and `/`, not starting with `-` or `.`. An empty ref, a ref with whitespace or control characters, a revision expression (`main~1`, `HEAD^`, `a:b`, `@{u}`) and a ref that names no commit are refused with `invalid_body`, before anything is created.
- The ref is resolved by git with `rev-parse --verify --end-of-options` (no shell), and the worktree is cut from the resolved sha.
- `base_ref` applies to a new branch. For a branch name that already exists the call is refused with `invalid_body`: the branch keeps its own commit.
- The refusal message names neither the repository path nor the ref.
- Without `base_ref`, nothing changes.

**A stopped creation may leave a worktree.** A `git worktree add` stopped by its time limit answers `git_unavailable`, with or without `base_ref`. A daemon that is shutting down stops it too, and then the answer may never arrive. What it left is not set up and carries no project marker, so `remove_worktree` refuses it (`project_unverified`). After a stop by the time limit, `create_worktree` tells an agent to leave it, to tell a human and to retry once on a new branch name (with the branch that already existed as `base_ref`); `POST /api/sessions` answers the human's steps, which end in `git worktree remove <path>` without `--force`.

## Git hooks directory

When the repository sets `core.hooksPath` to a relative path (husky: `.husky/_`), git looks for the hooks in that path inside each worktree. A generated, untracked directory such as `.husky/_` does not exist in a fresh worktree, and git then runs no hook at all, without any error: a push skips the pre-push checks.

Right after creating the worktree, before the post-create hook, OpenFleet copies the repository's hooks directory into it. No `pnpm install` is needed.

- Nothing is copied when the repository has no `core.hooksPath`, when the path is absolute or contains `..`, when the directory is a symbolic link or resolves outside the repository, or when the worktree already has it. Symbolic links inside the directory are not copied.
- When the repository sets `core.hooksPath` but has no such directory (nobody ran `pnpm install` there), or the copy fails, the worktree is still created and the result carries a warning:

  ```json
  { "path": "...", "branch": "task/x", "warnings": [{ "type": "hooks_path_missing", "hooksPath": ".husky/_" }] }
  ```

  It sits in the same `warnings` list as the post-create hook warnings, hooks warning first.
- In a project whose repository is shared (`docs/shared-repo.md`), the warning `{ "type": "overlay_unavailable" }` means the fleet overlay could not be linked as `.openfleet-overlay`: the overlay directory or the git exclude could not be written, or `.openfleet-overlay` already exists and does not point to the overlay.
- Worktrees that OpenFleet did not create (Scape, `git worktree add`) are not covered: check with `test -f .husky/_/pre-push` or run `pnpm install` in them.

## Setting up a fresh worktree (`scripts/worktree-setup.sh`)

The OpenFleet repository ships `scripts/worktree-setup.sh`: it runs `pnpm install --frozen-lockfile` then `pnpm exec husky` and checks that `.husky/_/pre-push` exists, so the first push of a new worktree runs the pre-push gate. `pnpm install` runs the postinstall scripts of the dependencies, and `pnpm exec husky` writes `core.hooksPath` into the git config shared by all worktrees of the repository.

**OpenFleet never runs it by itself.** A script found in a repository is not executed on worktree creation. A human wires it as the post-create hook of the OpenFleet project (see the next section): in the desktop app, the **Post-create hook** card of the Project home page, or `PATCH /api/projects/:id` with `postCreateHookScript` set to the absolute path of the script in a checkout you trust (for example `/Users/me/src/openfleet/scripts/worktree-setup.sh`), and optionally `postCreateHookTimeoutSeconds` (a `pnpm install` can need more than the default 60 s).

Why it is not automatic:

- A caller can name its own worktree as `repo_path` of `create_worktree`, and a session can write a file in that worktree. A script run from the repository would let a child session get code executed with the daemon's user and `HOME`. The project hook path comes from the admin configuration, never from a tool argument or the repository content.
- A cloned repository could carry such a script and run it, without anyone's consent, at the first `POST /api/sessions`.

Worktrees that OpenFleet did not create (Scape, `git worktree add`) never run any hook. For those, run `pnpm install --frozen-lockfile` and check `ls .husky/_` before the first push.

## Post-create hook

A project can name one script that runs in every worktree created for one of its sessions.

- Set it with `PATCH /api/projects/:id`: `postCreateHookScript` (absolute path) and `postCreateHookTimeoutSeconds` (1 to 600, default 60). `null` clears it; clearing the script clears its timeout.
- The script is validated when saved and again before each run: absolute path, a regular file, executable by the daemon user, owned by the daemon user, not writable by group or others, and in a directory that others cannot write (a sticky directory such as `/tmp` is refused too). A symbolic link is resolved once before each run: the file it points to and that file's directory are checked, and that resolved path is the one started, so `$0` is the resolved path. A link redirected to a file that fails these checks is refused. The directory that holds the link itself is not checked. The daemon only refuses: it never changes permissions or ownership. The path is stored in the project and is never taken from a tool argument.
- Which project's hook runs: the caller's own project for `create_worktree`, the `projectId` of the request for `POST /api/sessions`. No project, no hook.
- The script runs as the daemon's user, with the new worktree as its working directory, no shell and no argument. It gets the daemon's basic environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `SHELL`) and nothing else from the daemon, plus:

  | Variable | Value |
  | --- | --- |
  | `OPENFLEET_WORKTREE_PATH` | the new worktree |
  | `OPENFLEET_BRANCH` | its branch |
  | `OPENFLEET_REPO_PATH` | the repository it was created from |
  | `OPENFLEET_PROJECT_ID` | the project id |

  The values are data: quote them in the script.
- At the timeout the script's process group is killed; a process that leaves the group is not killed.
- A daemon that shuts down sends SIGTERM to the running script and to its process group. The worktree stays in place, and its setup may be incomplete. The limits:
  - a process that ignores SIGTERM or leaves the script's process group is not stopped;
  - a daemon that is killed or crashes stops nothing;
  - a script that starts once the shutdown is over is not stopped;
  - while the shutdown still waits for another stop, the session requested by `POST /api/sessions` can be created on a worktree whose setup was cut short; it then follows the shutdown rule of sessions.
- A failing hook never fails the creation. The result carries `warnings` only when something went wrong (a failing hook adds the following entry to the list):

  ```json
  { "path": "...", "branch": "task/x", "warnings": [{ "type": "post_create_hook_failed", "reason": "exit_nonzero", "exitCode": 3, "outputTail": "..." }] }
  ```

  `reason` is `timeout`, `exit_nonzero`, `not_executable`, `not_found`, `unsafe_permissions` (the script is not owned by the daemon user, is writable by group or others, or sits in a world-writable directory) or `spawn_failed`. `outputTail` is the last 8 KB of the script's output with credentials masked. For `POST /api/sessions` the `warnings` are added to the response only; the stored session does not carry them.

## Listing

`GET /api/projects/:id/worktrees[?q=text]` lists the worktrees of the project's repositories, the main one first. A project has no repository list of its own yet: its repositories are the git repositories its sessions (in any state) work in. A project with no session lists nothing. A session keeps its repository only if this daemon has seen it with its folder present, and only until the daemon restarts: the repository then stays listed after the folder is removed. A session the daemon has not seen that way, after a restart for one, reads whatever repository is at its directory now, if there is one. `q` keeps the worktrees whose repository, branch or path contains the text, in any case.

Each entry: `repoPath`, `path`, `branch` (`null` when detached), `head`, `isMain`, `isDetached`, `isLocked`, `isPrunable`, `isDirty`, `isInUse`, `inUseBySessionId`, `isUnderWorktreesRoot`, `removable` and, when it is not removable, `notRemovableReason`. `isUnreachable: true` is there only on a folder that cannot be reached (see "Leftover files" and "Worktrees folder out of reach" below).

The MCP tool `list_worktrees` lists the worktrees of the caller's own repository.

**Leftover files.** When an automatic removal makes git drop a worktree but leaves files in its folder, the entry stays in both lists while the folder exists and can be read, with `removable: false`, `notRemovableReason: removal_refused`, `isDirty: true` and an empty `head`. A file, a clone or another repository's worktree found at that path instead is not listed as leftover files. git no longer tracks the folder: **do not commit what is left**. Save any files to keep, then delete the folder; if the system refuses, make it writable first. The branch is kept. The project page shows the row as "Leftover files", without a Remove button. After a restart of the daemon, the entry leaves the project list when no other session of that project reaches its repository, and the daily line when no session of any project does. A folder that cannot be reached (permissions, or a worktrees root that is away or empty) stays in both lists with the same values and `isUnreachable: true`: its state is unknown, its record is kept, the daily line still counts it, and the restart rule above holds for it too. The project page shows that row as "Unreachable", without a Remove button or any advice to delete. Once the folder can be reached again with its files, it is leftover files again.

**Worktrees folder out of reach.** While the worktrees root cannot be reached (permissions, an unmounted volume, or a renamed, missing or empty folder), every worktree git lists under it reads `isUnreachable: true`, `removable: false`, `notRemovableReason: removal_refused`, `isDirty: true` and `isPrunable: false`. OpenFleet cannot reach its worktrees folder for now, so the state of such a worktree is unknown: do not remove or prune anything, check that the worktrees folder is mounted and readable. `remove_worktree` and `DELETE` refuse it (`reason: removal_refused`) and remove nothing. A worktree made outside the root still reads `outside_root`. The normal states come back with the folder, without a restart. A root that is a symbolic link is followed to the folder it names; a link higher up in its path whose target is away is not. An empty root cannot be told from one that is away: when the only worktree under it is deleted by hand, that worktree reads this way too, not `missing`, until the root holds something again, as it does once OpenFleet creates a worktree. A human who knows they deleted that folder themselves can run `git worktree remove <path>` in the repository: it drops that registration only.

**What is kept while a folder is missing.** The worktrees root (`<OPENFLEET_HOME>/worktrees`) proves something only while it is there, readable and not empty. Otherwise the automatic pass of a repository with recorded decisions writes and erases nothing, and logs `worktree-gc repo=<name> state=unknown` once. A report pass erases no record. A removing pass erases the record of a worktree only when git answers its list of the repository without it; it does not erase a refused removal. That record goes when OpenFleet completes a removal at that path or creates a worktree there. It is also replaced once git lists a worktree at that path that the daemon reads normally (listed and not prunable, its folder there, its state readable), as one recreated by hand is: a later removing pass may then erase it. A pass writes nothing about a worktree git lists whose folder is gone, with one exception: the refusal of a removal git was asked for and did not complete is recorded before git runs, and stays even when the folder is gone. Just before `git worktree remove`, the daemon checks the folder again: a worktree whose folder is gone stays registered, and the removal answers `constraint_violation` (`reason: missing`). A human reads the hint "Do not remove or prune anything: check that the worktrees folder is mounted and readable."; an agent reads the one `remove_worktree` gives for `missing`, "Do not commit, remove or change anything there. Leave it and tell a human."

Limits:

- A root recreated and then holding other worktrees reads as reachable: the record of a folder still on the old root is kept but listed nowhere, and is listed again when the folder comes back.
- A leftover folder deleted by hand keeps its record: no list shows it and the daily line does not count it, as long as the root holds something else. When it was all the root held, it is shown as Unreachable.
- When the last worktree under the root is removed outside OpenFleet, its record stays, even through a removing pass.
- "Not empty" means any entry, a `.DS_Store` file included: the root then reads as reachable.
- A worktree git lists whose folder is gone keeps the decision recorded before, `removable` included, and is counted with it.
- When git's administration folder of a worktree (`<repository>/.git/worktrees/<name>`) cannot be read, git does not list the worktree: a removing pass erases its record, unless it is a refused removal.
- In report mode, a count that drops because git no longer lists a worktree is not announced: no `worktree-gc repo=<name>` line is written. The totals of the next daily line no longer include it, and the worktree lists no longer show it; nothing says which worktree it was.
- A folder that goes away between that last check and git's own work is not covered: git may drop the registration while the files remain.

## Removal

`DELETE /api/projects/:id/worktrees?path=<absolute path>` and the MCP tool `remove_worktree` (managers and root sessions only, own repository only) remove one worktree and answer `{ removed, branch, ignoredFileCount }`.

Removal never forces, so git re-checks the working tree at the last moment, and it never deletes the branch: the commits stay on it, and `create_worktree` on the same branch name brings it back.

It refuses when the worktree is in one of these states. Every refusal leaves everything in place, except a removal git starts and does not complete (`removal_refused`, see below), which may leave the worktree partly deleted:

| Reason | Meaning | Error |
| --- | --- | --- |
| `in_use` | a session that is not closed works in it or in a subdirectory | `directory_in_use` (409) |
| `main` | it is the main worktree of the repository | `constraint_violation` (400) |
| `outside_root` | it is not under the daemon's worktrees root | `constraint_violation` |
| `missing`, "git finds no worktree in this directory" | the worktrees root is reachable and git finds no worktree there: the directory is gone, or it lost its `.git` file (save any files left, delete the directory, then `git worktree remove <path>` in the repository drops that registration only) | `constraint_violation` |
| `missing`, "the worktree folder is not there now: nothing was removed" | the folder goes away after the checks passed: nothing is removed. Do not remove or prune anything: check that the worktrees folder is mounted and readable (see "What is kept while a folder is missing") | `constraint_violation` |
| `removal_refused`, worktrees folder out of reach | the state of the worktree is unknown: nothing is removed. Do not remove or prune anything: check that the worktrees folder is mounted and readable (see "Worktrees folder out of reach") | `constraint_violation` |
| `locked` | `git worktree lock` is set | `constraint_violation` |
| `detached` | HEAD is detached: its commits would be lost | `constraint_violation` |
| `dirty` | uncommitted, staged or untracked files | `constraint_violation` |
| `status_failed` | `git status` failed or timed out: not provably clean | `constraint_violation` |
| `submodules` | it holds initialized submodules | `constraint_violation` |
| `removal_refused` | git did not complete the removal after the checks passed | `constraint_violation` |

`constraint_violation` answers carry `detail.reason`; the MCP error text names it as `(reason: dirty)`. A path that is not a worktree of the project's repositories answers `not_found` and nothing is deleted.

The hint depends on who asks: an agent (`remove_worktree`) refused for `outside_root`, `locked`, `detached`, `dirty`, `submodules` or a partial removal is told to leave the worktree as it is and tell a human (for `main`, to leave it; for `in_use`, to close the session only if it is its own child; for `status_failed` and any other `removal_refused`, to check with `git status`, then leave it and tell a human if that does not settle it), while a human gets the steps described here over REST. With the worktrees folder out of reach, an agent is told "Do not remove or prune anything: leave it and tell a human." The "Leftover files" row of the desktop app has its own wording.

**An agent removes only what its own project created.** `remove_worktree` and the stale cleanup with `apply=true` also require the creation marker (see "Retrait automatique", "Marqueur de création") to name the project: that of the calling session, or that of the cleanup. It is read again just before git runs.

`remove_worktree` judges the project before the state of the worktree: only `main` and `outside_root` come first. A worktree with no marker, an unreadable one or another project's answers `constraint_violation` with `(reason: project_unverified)` and nothing about its state, not even the live session in it. A worktree whose directory is gone or has lost its `.git` file has an unreadable marker, so it answers `project_unverified` to its own project too; the human's `DELETE` still answers `missing`. All of this holds unless the worktree is locked and its directory is gone, which answers `outside_root`. The stale cleanup judges the state and the push state first, and reports `project_unverified` for a worktree nothing else keeps, with `apply=false` too.

So an agent is refused a worktree made before this version, made by hand, created for no project, or whose marker could not be written or read, and a session without a project is refused every worktree. The human keeps the removal: `DELETE` (admin token) and the desktop app do not read the marker and reach the repositories a project works in; a worktree of any other repository is removed with git. `removable: true` in `list_worktrees` is not permission for an agent's tool: it reads the state of the worktree, not its marker.

**When the push state cannot be read.** A single removal does not read it. The stale cleanup and the automatic removal do, and report a failed read as follows:

- The stale cleanup reads it only for a worktree none of the reasons above keeps, and then reports `status_failed`. A locked, missing, dirty or submodule worktree keeps its own reason: the push state is not read.
- The automatic removal reads it for every worktree whose pull request is merged. A main, outside-root, missing, locked or detached worktree keeps its own reason; any other is recorded `to_triage` / `status_failed`, a dirty or submodule worktree and one in use included.
- A remote-tracking ref that is there and cannot be read (broken, empty, or naming a missing object or ref) is a failed read: the worktree is kept and reported `status_failed`. A deleted remote-tracking ref is not: it reads as a gone upstream.

**A stopped removal may leave part of the worktree.** Git has 10 minutes to delete the worktree. A git stopped before it ends, by that bound or by a signal, can leave the worktree half removed: the answer carries `removal_refused` with a message that says not to commit what is left, and how to finish. Save the files to keep first: run `git status` in the worktree, and if it fails (its `.git` file may already be gone), look through the directory. Then delete the directory and run `git worktree remove <path>` in the repository: it drops that registration only, where `git worktree prune` would also drop the registration of every other worktree whose directory is missing. The branch is kept.

**A removal git cannot finish leaves files behind.** When git fails to delete a file (a read-only folder, for instance), it still drops the worktree from its list: the answer carries `removal_refused` with a message that says not to commit what is left, and that files remain. Save the files to keep, then delete the directory; if the system refuses, make it writable first. The branch is kept.

These messages about a partly deleted worktree are the answer of a single removal (REST, `remove_worktree`, the desktop app). The stale cleanup reports only the reason `removal_refused`, and the automatic removal records `to_triage` with that reason: neither says that files remain.

**Ignored files are not protected.** Files git ignores (`node_modules`, `.env`, build output) do not make a worktree dirty and are deleted with it. `ignoredFileCount` in the result says how many went.

## Cible Cargo partagée

**Désactivée par défaut.** Un humain l'active dans `<OPENFLEET_HOME>/config.json` (lu au démarrage du daemon, donc à redémarrer après modification) :

```json
{ "cargoTarget": { "shared": true } }
```

Seul le booléen `true` l'active. Une valeur invalide (`"true"`, `1`, `null`) ou une section qui n'est pas un objet laisse le partage éteint, avec une ligne d'avertissement. Aucun outil MCP, aucune variable d'environnement et aucune migration ne peut l'activer. Éteinte ou absente, la variable n'est pas posée, l'environnement de l'enfant reste celui d'avant ce lot et aucun dossier n'est créé.

**Quand elle est activée, la cible partagée l'emporte sur les réglages Cargo du dépôt, sauf deux cas simples** : une variable `CARGO_TARGET_DIR` ou `CARGO_BUILD_TARGET_DIR` déjà présente dans l'environnement du daemon, et un `build.target-dir` visible dans les fichiers de configuration Cargo lus (voir plus bas). Cas **non couverts** : `include` dans une configuration Cargo, la table `[env]`, `--config` ou `--target-dir` passés par un alias ou un script, la configuration d'un sous-répertoire, un `CARGO_HOME` vide, une session ouverte à travers un lien symbolique. Ne l'activez pas si un dépôt de la machine dépend de son propre `target`.

Un enfant Claude lancé dans un worktree lié d'un dépôt Rust reçoit alors `CARGO_TARGET_DIR=<OPENFLEET_HOME>/cargo-target/<identifiant du dépôt>`. L'identifiant est un hash court (16 caractères hexadécimaux) du `git-common-dir` réel : tous les worktrees d'un dépôt partagent le même dossier, deux dépôts ont deux dossiers. Un seul `target` par dépôt remplace un `target` par worktree (l'incident du 2026-11-09 : 81 caches Rust, 202 GiB).

**Invariant de confidentialité.** La part dérivée de la valeur, le suffixe `<16 hex>`, ne contient aucun chemin utilisateur ni nom de dépôt, de projet, de branche ou de worktree. La racine est `OPENFLEET_HOME` tel que configuré : l'enfant la reçoit déjà, et c'est la formule de la spec. Avec le réglage par défaut (`~/.openfleet`), la valeur complète contient donc le dossier de l'utilisateur ; c'est accepté.

Quand la variable est posée :

- le répertoire de la session est un worktree **lié** (pas le checkout principal) et contient un `Cargo.toml` à la racine ou dans `apps/*/src-tauri` ;
- ni `CARGO_TARGET_DIR` ni `CARGO_BUILD_TARGET_DIR` n'est présent dans l'environnement du daemon, **même vide** : une valeur posée par l'humain n'est jamais écrasée, et rien n'est créé sur disque ;
- aucun fichier de configuration Cargo de la hiérarchie ne peut fixer `build.target-dir`. Les fichiers lus sont `.cargo/config.toml` et `.cargo/config` du répertoire de la session, de chacun de ses parents, de chaque `apps/*/src-tauri` qui porte un `Cargo.toml`, de leurs parents, puis `$CARGO_HOME` (par défaut `~/.cargo`, un chemin relatif étant résolu depuis le répertoire où Cargo démarre). La seule présence d'un `.cargo/config.toml` ne suffit pas.

**Règle d'abstention, conservatrice : toute mention de `target-dir` dans un fichier de configuration Cargo désactive la cible partagée.** Le fichier est lu comme du texte, sans parseur TOML : le moindre `target-dir` (n'importe quelle casse, table, guillemets, commentaire ou table inline), un antislash (une clé entre guillemets peut s'écrire avec des échappements `\u`), un fichier de plus de 256 Kio, qui n'est pas un fichier ordinaire (un fichier spécial comme `/dev/null` ou un FIFO) ou qui n'est pas de l'UTF-8 valide, ou illisible, fait s'abstenir. Les faux positifs (un commentaire `# target-dir`, `[env.nested]`, `target-directory`) retirent seulement le partage, ce qui est le sens sûr.

Le répertoire est créé à la demande (mode `0700`) avant le démarrage de l'enfant, jamais supprimé automatiquement. Avant la création, `<OPENFLEET_HOME>/cargo-target` doit être un vrai dossier (ni lien symbolique, ni dossier hors de `OPENFLEET_HOME` après `realpath`) et le dossier du dépôt aussi. Sinon, ou si un fichier occupe la place, la variable n'est pas posée, le lancement continue et une ligne de journal `cargo_target_unavailable` le signale. Hors périmètre : un remplacement du chemin après cette validation par quelqu'un qui peut modifier ses parents. L'environnement du daemon n'est pas modifié : seule la copie passée à l'enfant change.

**Limite assumée : le verrou de Cargo.** Deux enfants qui compilent en parallèle dans le même dépôt se bloquent l'un l'autre (`Blocking waiting for file lock on build directory`) ; ils ne se corrompent pas. C'est le prix du partage.

## In the desktop app

The Project home page shows two cards for the open project:

- **Repositories & worktrees** lists every worktree per repository with its branch, full path, state (clean, modified, missing, or "Not found by git" when a session works in a worktree git no longer finds) and the session that uses it. A worktree that cannot be removed shows the reason in words and its Remove button is unavailable. Remove opens a confirmation that names the loss of ignored files and says the branch is kept; the entry disappears when the daemon confirms. A refusal from the daemon is shown in words and the list reloads.
- **Post-create hook** sets, changes or removes the script and its timeout, with a warning that the script runs as the daemon's user, with no shell, in every new worktree of the project.

## Garde disque

La garde disque arrête la croissance, pas le travail en cours : elle refuse ce qui ajoute une session, un worktree ou une reprise, jamais ce qui prolonge une session déjà admise. Le seuil est une marge, pas une ligne exacte : la place libre est mesurée à l'entrée de l'appel, et si elle tombe sous le seuil juste après, l'appel déjà admis va à son terme.

**Gardé** (sous le seuil de place libre, refus `disk_space_low`) :

- la création d'un worktree (`create_worktree`) ;
- la création d'une **nouvelle** session (`create_session`, `POST /api/sessions`, y compris dans un worktree, managers, reviewers et arbiters) ;
- la réouverture d'une session fermée (`reopen`, redémarrage après un crash) ;
- la reprise de toutes les sessions au démarrage du daemon (`resumeAll`).

**Non gardé** (comportement inchangé) : le changement de modèle ou de mode de permission d'une session ouverte (relance immédiate ou différée), la nouvelle tentative automatique après un lancement resté muet d'une session déjà admise, chaque tour d'une session Gemini CLI, le retrait d'un worktree (voir plus bas) et les scripts de playbook (`playbookRunner`, `scriptStepProcess`, actions de déclencheur : ce sont des processus du daemon, pas des processus de session).

Le refus est l'erreur `disk_space_low` (kind `unavailable`, retry `later`, `detail` `{ freeGiB, minGiB }`). Une session refusée n'a ni ligne ni processus. Au démarrage, la mesure est faite une fois (le daemon alerte même sans session à reprendre) puis avant chaque reprise éligible, avant que sa ligne change : sous le seuil, `resumeAll` ne relance rien et ne touche à aucune ligne ; le démarrage suivant, avec assez de place, reprend les sessions.

**Effets partiels du chemin composé.** « Rien n'est créé » vaut pour le refus d'entrée. Une session dans un worktree (`createInWorktree`) mesure deux fois : avant de créer le worktree, puis avant la session. Si la création du worktree et son hook post-création consomment l'espace entre les deux, la seconde mesure refuse la session et **laisse le worktree et sa branche** ; `remove_worktree`, appelé par un manager ou une session racine du même projet, retire le worktree s'il est propre (la branche reste). Sans projet, seul un humain le retire. La fenêtre entre une mesure et l'écriture qui suit est acceptée (un autre processus peut remplir le disque, ou l'espace tomber pendant une attente de Git ou de la vérification `--version`) : la garde est un seuil de prudence, pas un quota.

**La garde disque ne refuse jamais le retrait d'un worktree** (`remove_worktree`, nettoyage des worktrees périmés) : un manque de place n'empêche pas d'en libérer. Les autres refus du retrait restent (voir "Removal").

Le seuil se règle dans `<OPENFLEET_HOME>/config.json` (lu au démarrage, à redémarrer après modification) :

```json
{ "diskGuard": { "minFreeGiB": 20, "rearmFreeGiB": 25 } }
```

Défauts : 20 et 25. Une valeur qui n'est pas un nombre de 1 à 100000 est ignorée avec un avertissement qui nomme la clé (`diskGuard.minFreeGiB`), le défaut reste. Un `rearmFreeGiB` sous `minFreeGiB` est ignoré de même (le défaut devient `minFreeGiB + 5`).

La place libre est mesurée (`statfs`) sur les systèmes de fichiers qui portent `OPENFLEET_HOME` et la racine des worktrees ; le plus plein décide. **Une mesure qui échoue autorise l'appel** et écrit un avertissement : une sonde cassée ne bloque jamais la flotte. La mesure se fait hors de la boucle d'événements avec un délai de 5 secondes : un montage réseau qui ne répond plus compte comme une mesure qui échoue (la ligne quotidienne s'écrit sans `free`), sans figer le daemon ; chaque appel qui mesure attend alors jusqu'à 5 secondes. Une seule mesure est en cours par chemin : un montage mort retient au plus un thread d'E/S par chemin surveillé, jusqu'à ce que le système réponde.

**Alerte à l'humain, une par franchissement.** Au premier refus sous le seuil, le daemon envoie un frame `notification.trigger` de catégorie `diskLow` (`freeGiB`, `minGiB` et un `alertId` par franchissement, rien d'autre : ni chemin, ni nom de projet, ni nom d'utilisateur), écrit une ligne `disk.low` dans l'activité système et une seule ligne de journal (au démarrage, celle de `resumeAll`, qui dit aussi ce qui reste en l'état). Un client qui se connecte ensuite reçoit après le snapshot le même frame (même `alertId`), avec la dernière place libre mesurée sous le seuil comme `freeGiB`, tant que la place libre reste sous le seuil (ou ne peut pas être mesurée) ; le bureau n'affiche qu'une bannière par `alertId`. Le bureau affiche une bannière fixe « Disk space low » qui ouvre l'Inbox. L'alerte ne repart qu'après un retour à `rearmFreeGiB` ou plus (hystérésis) ; l'état est en mémoire, un redémarrage du daemon le réarme.

**Non couvert** : le daemon ne lance pas `cargo` ni `pnpm` lui-même et aucune règle de la politique de commandes ne les refuse sous le seuil. Un enfant déjà vivant peut remplir le disque ; seuls les nouveaux lancements sont gardés.

## Retrait automatique

Sur toute installation, le retrait automatique reste éteint tant qu'un humain n'a pas posé le réglage du projet : aucun agent ni manager ne le pose, ne le propose en l'exécutant, ni ne le contourne par un `PATCH` avec le jeton admin.

**Seuls les worktrees créés depuis cette version sont retirés automatiquement**, parce que le démon ne peut pas prouver quel projet a créé les autres et qu'un chemin de projet peut avoir été repris par un autre dépôt.

**Marqueur de création.** À la création (`create_worktree`, `POST /api/sessions` avec `repoPath` et `branchName`) pour un projet, le démon écrit l'identifiant du projet, seul, dans le fichier `openfleet-project` du dossier admin git du worktree ; git le supprime avec le worktree. Aucun rattrapage des worktrees existants. Un worktree retirable dont le marqueur est absent, illisible, n'est pas un fichier ordinaire ou désigne un projet qui ne travaille pas dans ce dépôt est `kept` `project_unverified` : « The daemon cannot confirm that this project created the worktree, so it never removes it automatically. » Le retrait automatique exige que le marqueur désigne le projet qui retire, relu juste avant de lancer git. Dans un dépôt partagé, le worktree d'un autre projet de ce dépôt garde sa décision : un autre projet ne le retire pas et ne la réécrit pas, il écrit seulement une ligne de log `project_unverified` (une par worktree et par démarrage). La garde de croissance ne compte jamais un worktree `project_unverified`, ni, pour un projet qui retire, ceux d'un autre projet. La suppression demandée par l'humain (`DELETE`, jeton admin) ne lit pas le marqueur ; `remove_worktree` et le nettoyage `apply=true` l'exigent (voir "Removal"). Le marqueur protège d'une erreur, pas d'un processus qui écrit dans `.git`. L'écran du projet n'affiche ni la décision ni la raison : un worktree `project_unverified` s'y présente comme les autres ; la raison se lit dans `list_worktrees` et `GET /api/projects/:id/worktrees`.

**Rapport seul par défaut.** Toutes les 10 minutes (jamais avant, un seul passage à la fois par dépôt), le daemon passe en revue les worktrees **liés** créés sous `<OPENFLEET_HOME>/worktrees` pour les dépôts des sessions de chaque projet. Il demande à `gh` les pull requests du dépôt (un seul appel `gh pr list` par dépôt, 500 pull requests au plus) et range chaque worktree dans une décision : `removable`, `kept` (raison normale) ou `to_triage` (un humain doit regarder). La décision, sa raison et le dernier état connu de la pull request sont écrits dans la table `worktree_gc_state` (migration 078) et lus par l'inventaire existant : `GET /api/projects/:id/worktrees` et `list_worktrees` portent `prState`, `decision` et `reason` (champs de sortie additifs, `null` avant le premier passage ; aucun outil nouveau, aucune entrée nouvelle). Le dépôt principal et les worktrees hors de la racine ne sont jamais décidés, donc jamais touchés.

**Ce qui est décidé.** Un worktree est `removable` seulement si **toutes** ces conditions tiennent ; la première qui échoue donne la raison :

- non verrouillé : `git worktree lock` est l'unique épingle (`kept` `locked`) ;
- sur une branche (`to_triage` `detached`), arbre propre y compris fichiers non suivis (`dirty`, `status_failed`), aucun sous-module initialisé (`submodules`) ;
- une pull request **fusionnée** : seules comptent les pull requests du dépôt lui-même (jamais un fork de même nom de branche, ni une pull request dont `gh` n'a pas dit la provenance), la plus récente de la branche décide, même si une plus ancienne était fusionnée (une branche réutilisée n'est pas retirable sur la foi de l'ancienne fusion) ; l'état connu ne sert que si `gh` est muet, ou si `gh` répond sans aucune pull request pour la branche et que l'état connu est une fusion du même dépôt GitHub et de la même branche ; changer de branche ou d'`origin` écarte l'état connu ; ouverte → `kept` `pr-open` ; fermée sans fusion → `to_triage` `closed-unmerged` ; `gh` a répondu sans la branche → `to_triage` `no-pr` ; `gh` muet et rien jamais vu → `kept` `gh-unavailable` ;
- tous les commits poussés (`no_upstream`, `unpushed_commits` ; un upstream disparu après la fusion ne conclut pas « non poussé ») et contenus dans la tête de la pull request fusionnée (`commits-beyond-pr` : un commit local au-delà, ou une pull request d'un fork de même nom de branche dont la tête n'est pas dans ce dépôt) ;
- aucune session vivante ni processus dont le répertoire courant est dans le worktree (`kept` `in_use` ; si `lsof` ne répond pas, tout est tenu pour utilisé) ;
- un marqueur de création qui nomme un projet travaillant dans ce dépôt (`kept` `project_unverified`, voir ci-dessus).

**État de push illisible.** Le daemon ne le lit que pour un worktree dont la pull request est fusionnée. Si git échoue à le lire, un worktree principal, hors de la racine, disparu (`missing`), verrouillé ou détaché garde sa raison ; tout autre est noté `to_triage` `status_failed`, y compris s'il est sale, contient un sous-module ou est utilisé. Le nettoyage des périmés ne le lit que pour un worktree qu'aucune autre raison ne retient et répond alors `status_failed` ; un worktree sale ou avec sous-module y garde `dirty` ou `submodules`. Une référence de suivi distante présente mais illisible (cassée, vide, ou désignant un objet ou une référence absents) est un échec de lecture : le worktree est gardé, avec la raison `status_failed`. Une référence de suivi supprimée ne l'est pas : l'upstream est tenu pour disparu.

Seule une pull request fusionnée rend un worktree retirable : une pull request fermée sans fusion et une branche sans pull request restent `to_triage`, jamais retirées par le daemon.

**`gh` muet.** Le daemon garde le dernier état connu de chaque worktree. `gh` indisponible, non authentifié ou trop lent : ces états servent ; un état `MERGED` connu (même dépôt GitHub, même branche) reste valable, et la liste est redemandée à chaque passage ; un état jamais vu donne `kept` `gh-unavailable`. Aucun repli sur `git merge-base`, qu'un squash-merge met en défaut. Une pull request plus vieille que la borne de 500 n'est pas vue : le worktree devient `no-pr`, jamais retiré.

**Ce qui est retiré, et l'interrupteur.** Rien, tant qu'un humain n'a pas allumé le réglage de projet `worktreeAutoRemoval` : `PATCH /api/projects/:id` avec `{ "worktreeAutoRemoval": true }` (jeton admin ; `false` pour éteindre). Aucun outil MCP ne porte ce réglage : un agent ne peut ni l'allumer ni l'éteindre. Allumer le réglage demande le jeton admin ; un processus qui peut le lire peut l'allumer, et le retrait suit alors les mêmes conditions prudentes. Allumé, le passage retire chaque worktree `removable` avec `git worktree remove` **sans `--force`** ; la branche est conservée, aucun `rm`, aucun `git branch -D`, aucun `git worktree prune` (git retire lui-même l'inscription du worktree qu'il enlève, et un prune global toucherait les inscriptions de worktrees hors de la racine). Avant chaque retrait, le daemon relit la liste des worktrees et toutes les conditions ci-dessus, puis relit le réglage du projet de façon synchrone juste avant de lancer git ; git refuse ensuite lui-même un arbre qui aurait changé. Les outils de retrait manuel existants (`remove_worktree`, le nettoyage des périmés) gardent leur contrat : ils ne lisent pas ce réglage et un manager peut toujours retirer à la main un arbre propre. Les fichiers ignorés (`node_modules`, `target/`, une copie de `.env`) partent avec le dossier : une raison de n'allumer le réglage que sciemment.

**Journal.** Une ligne `worktree-gc repo=<nom> mode=report|remove removable=<n> kept=<n> to_triage=<n> removed=<n>` est écrite (activité système `worktree.gc` et ligne de log, comme `disk.low`) uniquement quand un passage change un compte par rapport au précédent ou retire un worktree. En mode rapport, un compte qui baisse parce que git ne liste plus un worktree n'est pas annoncé.

**Ligne quotidienne.** Une fois par jour calendaire (UTC), le premier balayage **complet** du jour (aucune erreur avalée : liste des projets, énumération des dépôts et passes de dépôt ; une liste vide est un succès) écrit, même si rien n'a changé et même en rapport seul, une seule ligne `worktree-gc daily seen=<n> removable=<n> to_triage=<n> kept=<n> removed=<n> free=<n>` (même canal que ci-dessus : activité système `worktree.gc` et log ; entiers seulement, jamais un chemin, un volume, une branche ni un nom de dépôt). `free` est l'espace libre en GiB entiers (arrondi vers le bas) du volume le plus plein parmi `<OPENFLEET_HOME>` et la racine des worktrees, mesuré par la même sonde que la garde disque ; quand la sonde échoue ou répond une valeur invalide, `free` est omis et la ligne est écrite quand même (une sonde en échec ne bloque pas la ligne ; une sonde qui ne répond pas la retarde au plus de son délai) ; `free` est aussi omis quand le nombre de GiB n'est pas un entier sûr (`Number.isSafeInteger`), donc le texte est toujours un entier décimal de 16 chiffres au plus. La sonde d'espace libre ne bloque pas le daemon : sur un montage réseau qui ne répond plus, elle abandonne après 5 secondes et la ligne s'écrit sans `free`. `seen`, `removable`, `to_triage` et `kept` décrivent l'état **persisté** de `worktree_gc_state` pour les dépôts de ce balayage (un dépôt sorti du périmètre n'est pas compté ; l'état d'un worktree a l'âge de son dernier passage), moins les lignes que la dernière passe du dépôt n'a ni comptées ni effacées : par exemple un retrait refusé dont le dossier a été supprimé à la main, ou, en mode rapport, un worktree que git ne liste plus ; un worktree listé dont le dossier est absent reste compté avec sa ligne ; tant que la racine des worktrees est injoignable ou vide, toutes les lignes du dépôt sont comptées ; `removed` compte les retraits du jour depuis le démarrage du daemon, et repart de zéro à un redémarrage. Le détail stocké dans l'activité système est la ligne exacte (les formats à six entiers, ou à cinq sans `free`, sont conservés tels quels). La ligne d'activité et le jour de la dernière ligne, gardé dans `worktree_gc_daily` (migration 079), sont validés dans une même transaction : si l'une échoue, aucune n'avance et la ligne est retentée au balayage suivant ; le log suit la validation. Le jour ne recule jamais (une horloge corrigée en arrière n'écrit pas de seconde ligne). Un redémarrage dans la journée n'en écrit pas une seconde, et le premier balayage complet d'une date UTC ultérieure à celle de la dernière ligne (ou sans aucune ligne) l'écrit tout de suite, sans attendre minuit. Ce chemin ne retire rien et ne touche ni les décisions ni le réglage.

**Limites.** La fenêtre entre le dernier contrôle et `git worktree remove` est un risque accepté : git sans force refuse un arbre modifié, mais un enfant qui entre dans le worktree à cet instant verrait son dossier disparaître. Le passage ne rafraîchit pas le suivi distant (pas de `git fetch`) : « poussé » se juge sur le dernier suivi connu. Les worktrees hors de `<OPENFLEET_HOME>/worktrees` (ceux de Scape) ne sont pas vus. Un dépôt dont `origin` n'est pas sur GitHub n'a jamais d'état de pull request : `gh-unavailable`.

## Garde de croissance

La garde de croissance empêche un dépôt d'accumuler des worktrees déjà fusionnés. Elle juge la **création** d'un worktree (`create_worktree`, `POST /api/sessions` avec `repoPath` et `branchName`), jamais le retrait, la réouverture ni la reprise d'un worktree existant.

**Ce qui compte.** Les worktrees dont la décision du daemon est `removable` (voir « Retrait automatique »), comptés par dépôt. Verrouillés, sales, `closed-unmerged`, `no-pr`, `pr-open` et `gh-unavailable` ne comptent pas. `gh` muet : les derniers états connus comptent ; une pull request jamais vue ne compte pas.

**Le seuil N.** 5 par défaut, réglé dans `<OPENFLEET_HOME>/config.json` (lu au démarrage) : `{ "worktreeGrowth": { "maxRemovable": 5 } }`. Un entier de 1 à 1000 ; toute autre valeur est ignorée avec un avertissement qui nomme la clé (`worktreeGrowth.maxRemovable`), le défaut reste. Pas de réglage par projet, aucun outil MCP ne l'écrit.

**Qui décide.** Le réglage `worktreeAutoRemoval` du **projet de l'appel**, même si le dépôt est partagé avec un projet qui a l'autre réglage. Un appel sans projet se comporte comme un projet à retrait éteint.

- **Retrait éteint (défaut)** : la création **réussit**. La réponse porte `growthWarning` `{ removableCount, limit, repo }` (le nom du dépôt, ni chemin ni branche). Le daemon écrit **une** ligne d'activité système `worktree.gc` (`worktree-gc growth removable=<n> limit=<n>`) et une ligne de log (avec le nom du dépôt) **par franchissement** du seuil : pas une par création ; la garde est réarmée quand une création voit le compte repasser sous N. Le compte vient du dernier passage (toutes les 10 minutes).
- **Retrait allumé** : le daemon lance d'abord le passage de retrait sur ce dépôt maintenant (mêmes conditions que le passage périodique, sans force), puis recompte. S'il reste N retirables ou plus, la création est **refusée** avec `worktree_growth_limit` (kind `unavailable`, retry `later`, `detail` `{ removableCount, limit, repo }`) **avant toute écriture** : ni dossier, ni branche, ni hook, ni session. Le refus est un filet pour quand le retrait ne suit pas (passage en échec : les derniers états connus comptent).

**Limites.** Le compte croise les décisions du dernier passage avec les worktrees que git liste encore (un worktree retiré à la main ne compte plus), sans appel `gh` ; si git ne répond pas, les décisions seules comptent. Le marqueur de franchissement est en mémoire (comme l'alerte disque) : un redémarrage du daemon alors que le dépôt est encore au seuil réécrit une ligne à la première création suivante. Un passage qui finit sous le seuil réarme le marqueur. Un passage déjà en cours sur le dépôt (lancé pour un autre projet du même dépôt) est attendu et non relancé : le refus peut alors être spurieux, il suffit de réessayer. Le même franchissement envoie un frame `notification.trigger` de catégorie `worktreeGrowth` (`removableCount`, `limit` et le nom du dépôt, ni chemin ni branche) ; le bureau affiche la bannière « Worktrees to remove », qui ouvre l'Inbox. Le frame n'est pas rejoué à la connexion d'un client.

## Processus laissés par une session fermée

Quand une session créée dans un worktree à elle (une session du checkout principal n'est jamais regardée) se ferme, le daemon attend au moins 2 s (un minimum avant la mise en file : un seul listage tourne à la fois et les sessions échues ensemble le partagent), puis liste (`lsof -d cwd -Fpcn +c 0`, lancé depuis la racine du système de fichiers ; la sonde lsof lancée par le daemon reçoit un SIGKILL après 10 s et l'attente est abandonnée 1 s plus tard même si la sonde ou un de ses enfants garde la sortie ouverte ; aucun processus observé n'est jamais tué ni signalé, seule la sonde lsof elle-même peut recevoir un SIGKILL ; le daemon lui-même est exclu) les processus dont le répertoire de travail est ce worktree ou l'un de ses sous-dossiers. Le worktree est le chemin réel enregistré à la création de la session, et seulement tant que son dossier s'y résout encore : un dossier disparu, déplacé ou remplacé par un lien vers un autre dossier n'a plus de racine et rien n'est compté. S'il en reste, il écrit une ligne `LEFTOVER_PROCESSES: <n> (<nom> x<k>, ...)` dans l'activité système (`session.leftover_processes`, rattachée à la session), dans le log, et en avis `[openfleet]` à la session parente. Au plus les 90 premiers processus sont nommés, par groupes entiers dans une ligne de 280 caractères, et les processus non nommés sont comptés dans ` et <m> autres` ; un nom hors `[A-Za-z0-9._+-]{1,32}` se lit `unnamed` ; jamais de ligne de commande ni de chemin. **Aucun processus n'est tué** : le daemon ne stoppe pas ce qu'il n'a pas lancé. Un worktree propre, un `lsof` absent, en échec ou trop lent ne produisent rien et ne gênent pas la fermeture.
