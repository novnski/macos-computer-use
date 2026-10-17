# Approval ownership

The MCP host owns tool approvals. This server does not add app-approval prompts, grants,
read/click/full tiers, a dangerous-command approval classifier, or a built-in sensitive-site
approval gate. This decision was requested on 2026-10-17.

## Protocol and harness research

The [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
does not prescribe a particular interaction model. It gives clients responsibility for making
tool use visible and offering control, and gives servers responsibility for validating inputs,
controlling access to their resources and handling failures. A second server approval UI is
permitted, but it is not required. Removing ours is a product decision, not a claim that it
violated MCP.

[MCP initialization](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
negotiates protocol versions and capabilities. It does not standardize a client's Ask, Auto or
Full Access mode. The server neither infers that mode from a client name nor accepts a model
argument that claims an action was approved. Receiving a call does not prove a human approved it;
the host is responsible for deciding whether to send it.

Approval is per MCP call, not necessarily per mouse or keyboard event. One JavaScript cell,
batch or workflow can perform several actions. Their tool descriptions and mutation annotations
must expose that scope so the host can assess the invocation as a whole.

[Codex Auto-review](https://learn.chatgpt.com/docs/sandboxing/auto-review) reviews eligible MCP
approval requests according to tool annotations and configured policy. It changes the reviewer,
not the sandbox boundary. Codex's own built-in Computer Use has a separate app-approval flow;
that product behavior is not a requirement imposed on this independent MCP server.

[Claude Code permission modes](https://code.claude.com/docs/en/permission-modes) make approval
decisions in the harness. Its [MCP documentation](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool)
also defines an optional tool flag that always asks for interaction. This server does not set
that flag or use MCP elicitation as a second approval step.

## Retained boundaries

- macOS Accessibility, Screen Recording and Automation permissions still apply. Only macOS and
  the user can grant them; a harness approval cannot substitute for them.
- Stop/Pause, per-target stop, foreground policy, stale-target checks, cancellation, uncertain
  outcome handling and secure-field redaction remain execution contracts.
- Explicit user blocklists and capture exclusions remain user preferences. They refuse without
  presenting another approval prompt. The old sensitive-sites file retains only explicit user
  entries; its former built-in list no longer blocks anything.
- Scripts still address their declared target, and helper/transport isolation still applies.
- Tool annotations must describe actual effects. In particular, JavaScript, batches, typing,
  scripts and shortcuts must not advertise themselves as read-only.

## Upgrade and compatibility

Legacy app-approval settings and per-app tiers no longer affect execution. Stored capture
exclusions and the explicit Blocked Apps/Blocked Sites settings remain effective. Legacy keys
are retained on disk for rollback, not silently treated as current grants.

`macos_consent` remains a read-only compatibility status tool. It reports the harness as approval
authority, no pending prompts or session grants, and no known harness permission mode. Its name
does not imply that the server can issue or validate approval. The Apps UI becomes capture
privacy settings and contains no permission mode or tier controls.

## Failure inventory before implementation

1. An old `ConsentEnforced=true` setting could resurrect duplicate prompts after upgrading.
2. A finance/developer/browser category or old read/click tier could refuse a harness-dispatched
   call. Exercise actual native fixture reads, clicks, text and batches across those categories.
3. A client advertising elicitation could receive an unwanted approval request. Count requests;
   none may be sent, including through the gateway.
4. A caller could forge a client permission-mode parameter. No such parameter is authoritative.
5. Removing approval code could accidentally remove user blocklists, capture exclusions, Stop
   or cancellation. Verify these independently, with fixture-state and pixel readback.
6. A built-in banking domain could still block browser input after the native layer is removed.
   Verify ordinary actions and embedded frames; explicit user site blocks must still refuse.
7. UI or documentation could claim every call was explicitly approved or expose dead tier
   controls. Inspect the actual accessibility tree and the MCP status/tool metadata.
8. A gateway/client installer could change the host's approval policy. Preserve client settings;
   registration must not grant approval or weaken the host's policy.
9. A block added during a batch wait could stop later actions but still leak the optional final
   capture, which has a separate path. Block the real fixture during an in-flight wait, confirm
   that another client sees the block, then require the final capture to refuse without pixels.

Verification artifacts are recorded in the audit report; source review alone is not runtime proof.
