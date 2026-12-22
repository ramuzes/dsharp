# dsh-airboard

An [AirBoard](http://ab.antaresy.cc/) integration for dsh with two surfaces:
an **AirBoard tab** in the right Sidebar (browse projects and ADR / PRD /
SPEC / PLAN / ISSUE / RESEARCH resources, markdown-rendered, with the
resource's attachments and activity feed) and **agent tools**
(`airboard_search` / `airboard_read_resource` / `airboard_list_projects` /
`airboard_create_resource` / `airboard_update_resource` /
`airboard_read_worklog` / `airboard_add_comment` / `airboard_delete_comment`).
The token never leaves the Host process.

## Config

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | *(must be set)* | AirBoard service origin (`AIRBOARD_BASE_URL` env or the Plugins-page form). |
| token (secret control) | — | Access token (`abt_…`); stored in the dsh credential store under `AIRBOARD_TOKEN`, shown only as Configured / Not set. `AIRBOARD_TOKEN` env works; a legacy plaintext `token` in the profile patch is honored read-only. |

Tip: mint a project-scoped, non-global token — least privilege. Anyone who
can open this GUI can read everything the configured token can read.

## Notes

- The browser talks to a same-origin `/airboard` Host proxy (whitelisted
  read-only GETs, token attached host-side); write endpoints answer 404 in
  this process. Agents use the same Host-side token resolution, so headless
  profiles get the tools too.
- Contract followed: AirBoard `GET /api/agents/instructions`
  `contract_version` **2026-12-22.1** (RESEARCH kind, attachments, search
  `fields`, worklog + comments, kind guidance). Attachment bytes need the
  token, so every attachment link — embedded in a body/comment or listed under
  the document — goes through the proxy.
- The document pane shows an **Attachments** list (thumbnails for image types
  the service serves inline; everything else is a download link) and an
  **Activity** feed: system status lines (`created as draft`, `changed status
  from … to … — <close message>`) and user comments rendered as markdown,
  oldest first. The tab stays read-only: comments are written by the agent
  tools, not the viewer.
- A revision is not an activity entry: content changes are revisions
  (`airboard_update_resource`); working state, progress and annotations are
  comments (`airboard_add_comment`).
- Finalized assistant messages gain an **Open in AirBoard** action: it scans
  the turn for AirBoard ids (`ADR-7`, `issue-12`, …) and jumps to the
  document.
- No push channel: the tab loads on open and refreshes via its refresh
  command.

## Development

`node --test tests/` — see file-level comments for the host/client halves;
live-host verification per the root AGENTS.md loop.
