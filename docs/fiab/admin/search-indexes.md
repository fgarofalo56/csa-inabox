# AI Search indexes approved for agents

Data agents and chat ground their answers on Azure AI Search indexes. A tenant
admin decides which ones they may use, at Admin > AI Search indexes
(`/admin/search-indexes`).

The page works the same way in Commercial, GCC, GCC-High, IL5 and DoD. It needs
no new Azure resource, environment variable or role. GCC is supported in code
and has never been deployed.

## What the page shows

Every index on the search service except the ones Loom builds for itself, with:

- whether it is approved, and by whom;
- the data agents, agent flows, knowledge bases and Copilot settings that name
  it, with their owners;
- unapproved use recorded at run time, including chat playground requests that
  no saved item records;
- for an index built by index-my-data, the item it was built from, or that it
  needs an approval because the item has been renamed;
- the hosted agent apps and published agents it finds, which the list does not
  cover.

If any part of the scan fails, the page says which part, and shows "Unknown"
where it would otherwise say that no use was found.

## Rolling it out

The list starts in report only. Agents and chat work as before, and use of
an unapproved index is recorded and listed. Nothing is approved for you.

1. Open the page and review **In use, not approved**.
2. Select **Approve** on each index agents should keep using. You approve real
   indexes, not aliases.
3. Select **Enforce**. The dialog lists what will stop being searched.

**Return to report only** turns enforcement off again. Approve, remove, enforce
and return to report only are each written to the audit log.

## What changes once enforced

| Where | Behaviour for an unapproved index |
|---|---|
| Data agent chat, ask, evaluate, MCP, A2A, agent flows, agent mesh, AI functions that use a data agent | The source is skipped and the answer says "Index X is not approved for agents. Ask a tenant admin to approve it." |
| Data agent editor | The source shows a "Not approved for agents" badge; the source picker offers approved indexes only |
| Agent configuration copilot and schema browser | No schema or fields are returned |
| Chat playground (On Your Data) | The request is refused; the picker offers approved indexes only |
| Copilot knowledge base retrieval | Refused if any source index is unapproved, or a source has no index to approve |
| Weave a source into a data agent | Refused |

An alias is judged by the index it points to. An alias that leads to an
unapproved index, or to one Loom builds for itself, is refused. If Loom cannot
read the approved list, it does not search and says so.

## Indexes built from your own data

An index that index-my-data built from a lakehouse, warehouse or KQL database
can be used by anyone who can read that item, without an approval. This is
checked on every request. Loom recognises such an index by its name, which
carries the item's name and id: after the item is renamed, the older index needs
an approval.

## Not covered

- The AI Search service pages (index editor, search explorer, knowledge base
  test) are tenant-admin tools and are not affected.
- Cosmos DB vector search is not an AI Search index and keeps its own
  tenant-admin rule.
- A hosted agent app, and an agent published to Azure AI Foundry or Microsoft
  365 Copilot, search with their own configuration. Loom does not sit between
  them and the search service.
- The "Chat over your data" app template searches the index set on the app, as
  the app's own identity.
- The Copilot service's custom search tool
  (`apps/copilot/tools/loom_data_agents.py`) searches the index it is given, as
  the signed-in user.
