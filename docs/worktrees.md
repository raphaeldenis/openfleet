# Worktrees: git hooks, post-create hook, listing and removal

OpenFleet creates a git worktree per task (`create_worktree`, or `POST /api/sessions` with `repoPath` and `branchName`) under `<OPENFLEET_HOME>/worktrees`. This page covers what runs after creation and how worktrees are listed and removed.

## Starting point (`base_ref`)

`create_worktree` takes an optional `base_ref`: a branch, tag or commit sha that already exists in the repository. The new branch starts at the commit it resolves to, instead of the current HEAD of `repo_path`. A manager uses it to cut a worktree from an integration branch or from `origin/main` after a fetch.

- Only a plain spelling is accepted: letters, digits, `.`, `_`, `-` and `/`, not starting with `-` or `.`. An empty ref, a ref with whitespace or control characters, a revision expression (`main~1`, `HEAD^`, `a:b`, `@{u}`) and a ref that names no commit are refused with `invalid_body`, before anything is created.
- The ref is resolved by git with `rev-parse --verify --end-of-options` (no shell), and the worktree is cut from the resolved sha.
- `base_ref` applies to a new branch. For a branch name that already exists the call is refused with `invalid_body`: the branch keeps its own commit.
- The refusal message names neither the repository path nor the ref.
- Without `base_ref`, nothing changes.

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
- The script is validated when saved and again before each run: absolute path, a regular file, executable by the daemon user, owned by the daemon user, not writable by group or others. The path is stored in the project and is never taken from a tool argument.
- Which project's hook runs: the caller's own project for `create_worktree`, the `projectId` of the request for `POST /api/sessions`. No project, no hook.
- The script runs as the daemon's user, with the new worktree as its working directory, no shell and no argument. It gets the daemon's basic environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `SHELL`) and nothing else from the daemon, plus:

  | Variable | Value |
  | --- | --- |
  | `OPENFLEET_WORKTREE_PATH` | the new worktree |
  | `OPENFLEET_BRANCH` | its branch |
  | `OPENFLEET_REPO_PATH` | the repository it was created from |
  | `OPENFLEET_PROJECT_ID` | the project id |

  The values are data: quote them in the script.
- At the timeout the script and every process it started are killed.
- A failing hook never fails the creation. The result carries `warnings` only when something went wrong (a failing hook adds the following entry to the list):

  ```json
  { "path": "...", "branch": "task/x", "warnings": [{ "type": "post_create_hook_failed", "reason": "exit_nonzero", "exitCode": 3, "outputTail": "..." }] }
  ```

  `reason` is `timeout`, `exit_nonzero`, `not_executable`, `not_found`, `unsafe_permissions` (the script is not owned by the daemon user, or is writable by group or others) or `spawn_failed`. `outputTail` is the last 8 KB of the script's output with credentials masked. For `POST /api/sessions` the `warnings` are added to the response only; the stored session does not carry them.

## Listing

`GET /api/projects/:id/worktrees[?q=text]` lists the worktrees of the project's repositories, the main one first. A project has no repository list of its own yet: its repositories are the git repositories its sessions (in any state) work in. A project with no session lists nothing. `q` keeps the worktrees whose repository, branch or path contains the text, in any case.

Each entry: `repoPath`, `path`, `branch` (`null` when detached), `head`, `isMain`, `isDetached`, `isLocked`, `isPrunable`, `isDirty`, `isInUse`, `inUseBySessionId`, `isUnderWorktreesRoot`, `removable` and, when it is not removable, `notRemovableReason`.

The MCP tool `list_worktrees` lists the worktrees of the caller's own repository.

## Removal

`DELETE /api/projects/:id/worktrees?path=<absolute path>` and the MCP tool `remove_worktree` (managers and root sessions only, own repository only) remove one worktree and answer `{ removed, branch, ignoredFileCount }`.

Removal never forces, so git re-checks the working tree at the last moment, and it never deletes the branch: the commits stay on it, and `create_worktree` on the same branch name brings it back.

It refuses, and leaves everything in place, when the worktree:

| Reason | Meaning | Error |
| --- | --- | --- |
| `in_use` | a session that is not closed works in it or in a subdirectory | `directory_in_use` (409) |
| `main` | it is the main worktree of the repository | `constraint_violation` (400) |
| `outside_root` | it is not under the daemon's worktrees root | `constraint_violation` |
| `missing` | its directory is gone (prune it with git) | `constraint_violation` |
| `locked` | `git worktree lock` is set | `constraint_violation` |
| `detached` | HEAD is detached: its commits would be lost | `constraint_violation` |
| `dirty` | uncommitted, staged or untracked files | `constraint_violation` |
| `status_failed` | `git status` failed or timed out: not provably clean | `constraint_violation` |
| `submodules` | it holds initialized submodules | `constraint_violation` |
| `removal_refused` | git refused after the checks passed (the worktree changed meanwhile) | `constraint_violation` |

`constraint_violation` answers carry `detail.reason`; the MCP error text names it as `(reason: dirty)`. A path that is not a worktree of the project's repositories answers `not_found` and nothing is deleted.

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

- **Repositories & worktrees** lists every worktree per repository with its branch, full path, state (clean, modified, missing) and the session that uses it. A worktree that cannot be removed shows the reason in words and its Remove button is unavailable. Remove opens a confirmation that names the loss of ignored files and says the branch is kept; the entry disappears when the daemon confirms. A refusal from the daemon is shown in words and the list reloads.
- **Post-create hook** sets, changes or removes the script and its timeout, with a warning that the script runs as the daemon's user, with no shell, in every new worktree of the project.

## Garde disque

Le daemon refuse d'ajouter des données sur un disque qui se remplit. Sous le seuil de place libre, il refuse :

- la création d'une session (`create_session`, `POST /api/sessions`, y compris dans un worktree) ;
- la création d'un worktree (`create_worktree`) ;
- la reprise d'une session fermée (réouverture) et la reprise de toutes les sessions au démarrage (`resumeAll`) ;
- le changement de modèle ou de mode de permission d'une session ouverte (`POST /api/sessions/:id/model`, `/permission-mode`), qui arrête le processus puis en relance un autre ;
- la relance automatique d'un lancement resté muet ;
- chaque tour d'une session Gemini CLI : un tour est un nouveau processus, lancé après la création de la session.

Le refus est l'erreur `disk_space_low` (kind `unavailable`, retry `later`, `detail` `{ freeGiB, minGiB }`). Une session, un worktree ou un processus refusé n'est pas créé : ni ligne de session, ni processus. Au démarrage sous le seuil, `resumeAll` ne relance rien et ne touche à aucune ligne : le démarrage suivant, avec assez de place, reprend les sessions. La mesure est refaite avant chaque reprise éligible, avant que sa ligne change : si l'espace tombe en cours de boucle, les lignes restantes restent telles quelles.

Cas particuliers, tous sans fermer la session ni arrêter un enfant vivant :

- **Changement de modèle ou de mode** : refusé à la demande, avant toute écriture. Une relance différée (tour en cours) mesure à nouveau au moment de s'exécuter, avant d'arrêter l'enfant ; sous le seuil elle reste en attente et part à la fin du tour suivant avec assez de place.
- **Relance automatique d'un lancement muet** : sous le seuil, elle n'a pas lieu, ne consomme aucun essai et le processus bloqué reste tel quel (comme un lancement sans essai restant) ; le manager parent reçoit un message qui nomme `disk_space_low`.
- **Tour Gemini** : refusé avant toute écriture et avant le lancement du processus ; le Stop du tour dit que le tour n'a pas démarré. Le message du tour refusé n'est pas conservé : il faut le renvoyer.

**Effets partiels du chemin composé.** « Rien n'est créé » vaut pour le refus d'entrée. Une session dans un worktree (`createInWorktree`) mesure deux fois : avant de créer le worktree, puis avant la session. Si la création du worktree et son hook post-création consomment l'espace entre les deux, la seconde mesure refuse la session et **laisse le worktree et sa branche** ; `remove_worktree` les retire. De même, entre une mesure et l'écriture qui suit, un autre processus peut remplir le disque : cette fenêtre est acceptée, la garde est un seuil de prudence, pas un quota.

**Hors périmètre : les scripts de playbook.** Un script de playbook (`playbookRunner`, `scriptStepProcess`, actions de déclencheur) est un processus du daemon mais pas un processus de session : la garde disque ne le refuse pas, même s'il est demandé par une session.

**Le retrait d'un worktree n'est jamais refusé** (`remove_worktree`, nettoyage des worktrees périmés) : libérer de la place doit toujours marcher.

Le seuil se règle dans `<OPENFLEET_HOME>/config.json` (lu au démarrage, à redémarrer après modification) :

```json
{ "diskGuard": { "minFreeGiB": 20, "rearmFreeGiB": 25 } }
```

Défauts : 20 et 25. Une valeur qui n'est pas un nombre de 1 à 100000 est ignorée avec un avertissement qui nomme la clé (`diskGuard.minFreeGiB`), le défaut reste. Un `rearmFreeGiB` sous `minFreeGiB` est ignoré de même (le défaut devient `minFreeGiB + 5`).

La place libre est mesurée (`statfs`) sur les systèmes de fichiers qui portent `OPENFLEET_HOME` et la racine des worktrees ; le plus plein décide. **Une mesure qui échoue autorise l'appel** et écrit un avertissement : une sonde cassée ne bloque jamais la flotte.

**Alerte à l'humain, une par franchissement.** Au premier refus sous le seuil, le daemon envoie un frame `notification.trigger` de catégorie `diskLow` (`freeGiB`, `minGiB`, rien d'autre : ni chemin, ni nom de projet, ni nom d'utilisateur), écrit une ligne `disk.low` dans l'activité système et une ligne de journal. Le bureau affiche une bannière fixe « Disk space low » qui ouvre l'Inbox. L'alerte ne repart qu'après un retour à `rearmFreeGiB` ou plus (hystérésis) ; l'état est en mémoire, un redémarrage du daemon le réarme.

**Non couvert** : le daemon ne lance pas `cargo` ni `pnpm` lui-même et aucune règle de la politique de commandes ne les refuse sous le seuil. Un enfant déjà vivant peut remplir le disque ; seuls les nouveaux lancements sont gardés.
