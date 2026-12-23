# Security

## Reporting

Please report suspected vulnerabilities privately through GitHub's private
vulnerability reporting feature. Do not include live credentials in reports.

## Trust model

Diffuin is designed for a private, operator-controlled deployment. It accepts
work only for explicitly allowlisted repositories and only from actors with
`write`, `maintain`, or `admin` permission.

An opt-in deployment-owned issue-triage policy is the sole exception for outside
reporters: signed Issues events may trigger bounded title/label classification.
This runs separately from the repository agent with shell tools and network
access disabled, without a checkout or remote research broker. The application
may add configured existing labels, remove a leading type prefix from the title,
make additive assignments to configured accounts, and post fixed template reminders. Template checks read only
configured issue forms from the default branch; reminders are deduplicated against
the App's own comments. Report text cannot authorize code changes, memory updates,
arbitrary comments, assignees, file access, or wider capability access.
Private policy and classification artifacts remain in operator-controlled
runtime configuration, SQLite, and Codex state. Protect those storage locations.

Claude runs without a shell, web access, or settings loaded from the checkout. A
hook checks every tool call after resolving symlinks: reads are limited to the
checkout and approved reference roots, and writes to the checkout outside `.git`.
Prompts are delivered verbatim, so an `@/path` in an issue or pull request cannot
attach a file. A read-only git tool supplies diffs. The session-scoped GitHub read
broker can additionally return files from the job's permitted repositories, and the
optional AssetRipper broker returns data from its configured corpus. The Claude process receives its own
credential, but no tool can read its environment. It never receives the GitHub App
installation token.

Codex receives a fresh checkout with network access disabled and no GitHub App
token in its environment. Spark receives the same checkout, explicit read roots,
structured-output contract, and only short-lived broker credentials; it never
receives the GitHub App installation token. The target checkout is the only
writable workspace.
The Spark host process may read ChatGPT tokens from the operator-controlled
`CODEX_HOME` when no separate Spark login exists. Those tokens remain harness
credentials: they are not added to prompts, MCP configuration, logs, or output
artifacts.
The bundled Schedule One skill, runtime-cloned CodeArchiver source, and optional
externally mounted AssetRipper export remain outside that writable checkout.
Diffuin inspects the generated patch for common credential formats before it
commits or publishes anything. Changes are always delivered through a pull
request.

The CodeArchiver URL is an operator-controlled trust input and is refreshed by
the worker before the agent starts. AssetRipper exports must be mounted read-only
and must never be copied into the image, target checkout, or published output.

This is defense in depth, not a security boundary suitable for arbitrary
untrusted code. ChatGPT-managed Codex authentication and Claude subscription
tokens are advanced trusted runner configurations. Do not install a subscription-authenticated deployment
on arbitrary public repositories or allow untrusted users to trigger it.

Spark's `cmd.exec` tool is not an OS sandbox. Diffuin therefore leaves it
disabled unless `SPARK_ALLOW_UNSANDBOXED_COMMANDS=true`. Do not enable that
setting merely to run repository checks: first confine command execution with a
separate container or equivalent host boundary that prevents filesystem and
network escape. Spark supports routing commands through a preconfigured Docker
container with `SPARK_CMD_EXEC_DOCKER_CONTAINER` and
`SPARK_CMD_EXEC_DOCKER_WORKDIR`; Diffuin forwards only those sandbox settings.
Workspace edits, read-only reference access, and the scoped MCP brokers remain
available without command execution.
