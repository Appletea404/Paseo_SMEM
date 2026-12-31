# Paseo_SMEM

**English** · [한국어](README.ko.md)

**Shared Memory & Agents** is a [Paseo](https://paseo.sh/) plugin that lets agents reuse your response styles, work preferences, and verified test procedures across conversations. You can also attach an existing agent to a parent conversation in the same workspace.

New automatic memories apply to **all projects on the same Paseo host** by default. You can limit a request to one project or workspace. The plugin stores memories in a local SQLite database and does not sync them between hosts.

## Install

Requires [Paseo 0.21.3 or later](paseo-plugin.json). Run this on the host where your agents work.

```sh
paseo plugin install git:Appletea404/Paseo_SMEM
```

This installs directly from the repository’s default branch. To update a Git installation, run `paseo plugin update paseo-smem`. See [Paseo’s plugin guide](https://paseo.sh/docs/plugins) for installation and trust settings.

## Set up memory

1. Open **Settings → Plugins → Shared Memory & Agents**. Select **English** at the top of the panel if it opens in Korean.
2. In **Setup & help**, enter the absolute path to a SQLite file in an existing, writable folder outside your repository. For example, use `C:\PaseoData\memory.sqlite` if `C:\PaseoData` already exists. Select **Open DB** and check for **Connected**.
3. In **Rules**, turn on **Automatic learning** to save eligible requests and **Automatic reuse** to give agents access to them. Both switches are off by default and work independently.
4. Start or reopen a top-level conversation with Claude Code, Codex, Oh My Pi (OMP), or Antigravity.

### Try it across projects

1. Send `From now on, reply briefly.` as a follow-up message. If a comparison card appears, choose which style to keep.
2. Once the turn finishes, check **Memories → Styles** for a **Host** entry.
3. Open a new conversation in another project on the same host and ask, “What response style do you remember?”

## Choose where a memory applies

Send one short instruction on a single line. The plugin uses the current conversation to identify the project and workspace.

| Scope | Example message |
| --- | --- |
| All projects on this host | `From now on, reply briefly.` |
| Current project | `For future work, in this project only, include test names in failure reports.` |
| Current workspace | `From now on, in this workspace only, reply in English.` |

For conflicting styles of the same kind, **workspace** takes priority over **project**, then **host**. Existing local memories keep their original scope. Current requests and project instructions always take priority over memories. A memory grants no permissions.

## What agents receive

With automatic reuse enabled, a supported top-level agent can receive up to **five styles** and **five work preferences or procedures combined** when it starts, reloads, or resumes. The provider must support launch instructions. Agents can search for more with `memory_auto_lookup`.

You can also add an **approved memory** in **Memories → Add approved memory**. Choose a scope and enter up to 800 characters. For a host entry, you can turn on **Pin for new conversations** before selecting **Add**.

- A new top-level conversation receives up to five pinned entries from its host. If there are pins, no other approved entries are included at startup.
- With no pins, Paseo sends up to five recent host entries approved in conversation. Each must be 800 characters or fewer.
- Approved memories have their own search tool, `memory_lookup`. They work independently of the automatic switches.

## Review repeated requests

In **Rules → Style rules**, set the phrases that trigger learning on the first request. For other eligible requests, the default threshold is **three separate turns within 30 days** in the same project, or the same workspace if there is no project. You can set the threshold from two to five.

| Repeated requests | What happens |
| --- | --- |
| **Automatic** | New, recognized styles are saved automatically. Other repeated requests prompt you to review them. |
| **Ask first** | Review the wording and scope before saving. You can also choose **Skip** or **Don't ask again**. |
| **Off** | Stops counting repeated requests. Explicit instructions still work when learning is on. |

When a new style overlaps an existing one, the saved style stays in effect until you choose between them on the comparison card. Select **Save rules** after changing the settings.

![Shared Memory & Agents — Rules settings](images/memory-rules.png)

## Change memories in chat (Opt-in)

Turn on **Rules → Memory edit and delete cards in chat**, then open or reload a conversation. When you directly ask to change or delete a saved memory, the agent posts a confirmation card. Nothing changes until you confirm it.

- Name the memory as something saved, for example `Delete the saved preference about test names.` or `Change the saved preference about test names to "Include the failing test name."` Questions, negations, quoted text and requests that mix changing and deleting are ignored.
- If two to five memories match, select the ones you mean on the card. With more matches, use a more specific word. The agent sees only the number of matches, not the stored text.
- Each turn can post one card, up to five cards can wait on a host, and a card expires after seven days.
- **Deleting removes the entry from active memories.** It does not erase conversation history, past approval records, backups, or text already sent to running conversations. The card tells you when an earlier style comes back into use or a pin is removed.

## Memory cleanup (Opt-in)

Turn on **Memories → Memory cleanup (Opt-in)**, choose one scope, and select **Start cleanup**. It never runs on its own, and every suggestion needs its own confirmation.

- **Unused memories (local):** Finds entries last used over 90 days ago that also went unused on at least 30 later days when agents looked up other memories. Pinned memories, styles, and entries currently sent at startup are left alone. Counting starts when you install this version, so older entries are not suggested right away. One run adds up to 20 of these suggestions.
- **Duplicates and contradictions (AI):** Runs only if you choose a project for AI. **The text of up to 60 memories in the scope (24,000 characters including instructions) is sent to the subscription CLI chosen in Recaps** and uses your subscription quota. Internal IDs and sources are not sent. Entries that look sensitive or exceed 320 characters, styles, and procedures are excluded and counted on screen. Recaps can stay off, but a custom CLI model must be selected.
- Approved project and workspace memories are included only when their record shows that they came from this host. Entries added in Settings do not have that record and are counted as excluded.
- A suggestion you decline is not repeated for 90 days unless a memory in it changes. Suggestions expire after seven days.

## Session recaps (Opt-in)

You can save **work-context recaps for selected conversations** in a table separate from standing memories. This feature is off by default and activates only when you turn it on in the **Recaps** tab.

- **Minimal token and latency impact:** Recap contents are never injected automatically into a new conversation’s system prompt. Agents retrieve up to five matching recaps for the current project (or workspace when there is no project) only on demand via `memory_recap_lookup`.
- **Recent titles in new conversations (opt-in, off by default):** Turn on **Show recent recap titles in new conversations** to give each new top-level conversation in a project up to five recent recap titles, at most 60 characters each and 400 in total. These limits count characters, not model tokens. Summaries, file names, and sources are not included. While this is off, or when a conversation has no project, nothing is added.
- **Two ways to save:**
  - Select **Recap & Archive** above the composer to generate an editable draft with zero extra LLM calls (from recent requests, touched files, and the latest outcome), then choose **Save & Archive** or **Save only**.
  - Select **Generate with AI** in the popover to run a tool-restricted background helper via a subscription CLI already signed into Paseo (`Claude`, `Codex`, `OMP`, `Antigravity`) with no separate API key (custom CLI model and minimal thinking can be configured in Settings), or run `/recap` to ask the active agent directly. AI generation works only for conversations that belong to a project, and only with providers whose tool permissions can be restricted. Other providers are marked as unsupported in Settings.
- **Automatic recap on archive (opt-in, off by default):** Turn on **Recap automatically on archive** to generate and save an AI recap in the background whenever you archive a conversation. Each archive uses your CLI subscription quota and sends the conversation to the selected CLI. Only conversations that belong to a project are supported, and a conversation whose recap was already saved after the last user message is skipped.
- **CLI model selection:** Choose the provider, model, and thinking level from searchable lists, and select **Refresh** to reload the models your subscription CLI currently offers.
- **Automatic retention:** Recaps older than your selected retention period (30, 60, or 90 days) are hidden from lookup immediately and deleted on the next save.

### Screenshots

**1. Opt-in settings & subscription CLI model selector (Settings → Recaps)**

![Session recaps settings and subscription CLI model selector](images/recap-settings.png)

**2. Recap & Archive popover above the composer (Zero-LLM draft & AI generation)**

![Recap & Archive popover with generated AI summary](images/recap-popover.png)

**3. Saved recap card in the conversation timeline**

![Saved session recap timeline card and composer pills](images/recap-timeline.png)

**4. Searching and managing saved recaps**

![Saved session recaps list and search in Settings](images/recap-saved-list.png)

## Attach an existing agent

This works without a memory database. In **Agents**, enable **Allow attaching existing agents**.

1. Open the conversation you want to use as the parent and select **Attach Agent** above the message box.
2. Search by name, provider, or model. Choose an independent agent on the same host and in the same workspace, then select **Attach**.
3. Continue the existing conversation under **Subagents**. Use **Detach** to remove the connection.

Child conversations skip automatic learning and startup memory delivery. They can still search approved memories when tools are available. Archiving a parent can also archive its children.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| A request was not saved | Check the database connection and **Automatic learning**. Some initial prompts lack a client message ID. Send the instruction as a follow-up and wait for the turn to finish. |
| A saved memory is missing in another project | Check its scope in **Memories**, turn on **Automatic reuse**, and reopen the agent. Ask it to search automatic memories with a short keyword or approved memories by scope. |
| An agent still uses an old instruction | Edit or delete the entry in **Memories**, then start a fresh conversation. Changes cannot retract text already sent to a running agent. |

<details>
<summary>Storage, privacy, and search</summary>

The daemon remembers the database path in `paseo-smem.json` under `PASEO_HOME` (default `~/.paseo`) and reopens it on restart. **Setup & help → Diagnostics → Details** shows the configured and connected paths, journal mode, search index, and scan counts.

Keep the database and its `-wal` and `-shm` files out of version control. Anyone with access to these settings can change shared entries. Avoid storing secrets. Reused text can be included in a provider’s context.

The database also records how many times an agent received each memory or recap from a search, and when it last did. Search terms are not stored. These counts affect search ranking and the check for unused memories. Text sent at startup and entries viewed in Settings are not counted.

In **Memories**, filter by kind and scope, then search, edit, or delete entries. Every search word must match. The panel shows the total and up to 50 recent matches. Editing a conversation-approved entry removes its startup eligibility. Deleting a memory removes its pin and preserves past confirmation records. A later request can teach the same automatic memory again.

</details>

<details>
<summary>Agent tools and learning requirements</summary>

The plugin checks eligible completed turns without making an extra model call. Recognized response styles and verified test procedures can save automatically, while general standing preferences are refined by the active agent into an editable confirmation card in chat before saving (or posted with the original wording if the turn completes without a tool call). The session label `smem-auto=off` disables both automatic features for that session. Background, internal, scheduled, and child sessions are excluded from automatic learning.

| Tool | Purpose |
| --- | --- |
| `memory_auto_lookup` | Returns up to five active automatic memories. Omit the query for recent entries or use a short keyword. |
| `memory_auto_learn` | Checks the user’s directive against the current turn. An agent can use `suggest: true` to refine an explicit general preference or a repeated preference phrased differently into an editable confirmation card. |
| `memory_lookup` | Searches approved memories in the requested host, project, or current workspace scopes. Returns 20 by default, up to 50. Without a query, the newest come first. With a query, phrase matches come first, followed by recently used entries, and the newest matches stay near the top. |
| `memory_change_request` | When **Memory edit and delete cards in chat** is enabled and the user directly asks, posts a card to change or delete matching memories. Returns only a status and the number of matches. |
| `memory_propose` | After a correction or explicit request, Claude Code and Codex can propose a memory for review through native questions. |
| `memory_recap_lookup` | When **Session recaps** is enabled, searches up to five saved recaps for the current project or workspace on demand. |
| `memory_recap_save` | When **Session recaps** is enabled and explicitly requested (such as `/recap`), saves a concise work-context recap for the current conversation. |

For proposals, use `sources` to find the user message, then `propose` with its locator. Review the wording and scope in the native question. Check `status` after the response and confirm a save only when the result is `committed`. Reloading discards pending proposals.

For a test procedure, name one supported test command in backticks. The same turn must show the matching command in the correct working directory, exit code zero, and a recognized passing test summary. Missing evidence prevents the save.

</details>

<details>
<summary>Development and optional weekly scans</summary>

Use Node.js 24 or later with `node:sqlite`. From the repository root, run the following checks.

```sh
npm ci
npm run typecheck
npm test
```

For local development, install the checkout with `paseo plugin install /absolute/path/to/Paseo_SMEM`. After changes, run `paseo plugin reload paseo-smem`.

The optional `node server/weekly-cli.ts` command reads `databasePath` and `weeklyProjectRoot` from the daemon settings. The latter points to a project folder inside an Obsidian vault. The scanner checks changed Markdown files under `Report` and `작업기록`. It is designed for a weekday 11:50 Asia/Seoul trigger with at most one successful scan per week. The CLI does not schedule itself. With no selection policy, it records counts only and leaves the import checkpoint unchanged. Weekly entries stay separate from startup memories.

</details>
