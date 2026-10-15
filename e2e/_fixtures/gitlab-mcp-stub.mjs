#!/usr/bin/env node
// A stand-in GitLab MCP server for e2e/002-gitlab-integration.spec.ts.
//
// The real thing needs a GitLab instance and a personal access token, which an
// e2e run has neither of — but the dispatcher's whole success/failure contract
// is "did a `mcp_tool_call` actually succeed?", so the test needs a server that
// really answers. This one exposes the five calls the triage skill makes
// against an in-memory issue and APPENDS every call to a JSON-lines file named
// by BOS_GITLAB_STUB_LOG, which the spec reads back to assert that the issue
// was commented on and relabelled.
//
// Two of the five exist for the R7 re-entry path, where the agent is woken by a
// COMMENT and its first job is to decide whether that comment was its own:
// `get_current_user` (who does this token act as?) and `list_issue_notes` (the
// thread, newest last). A stub without them could not answer the question the
// branch that stops the comment loop is built on.
//
// Speaks stdio, so BOS launches it with `command: "node", args: [thisFile]`.

import { readFileSync, appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const LOG = process.env.BOS_GITLAB_STUB_LOG;

/** One in-memory issue, seeded from BOS_GITLAB_STUB_ISSUE (JSON) so the spec
 *  decides what the agent will read. */
const issue = JSON.parse(
  process.env.BOS_GITLAB_STUB_ISSUE ??
    '{"project_id":1,"iid":1,"title":"stub issue","description":"","labels":["Bug"]}',
);

/** Who the stub's "token" acts as — the identity the R7 re-entry path asks for
 *  so it can recognise its own notes. */
const CURRENT_USER = { id: 11, name: "BOS", username: "bos-bot" };

/** The issue's comment thread, oldest first. Seeded from BOS_GITLAB_STUB_NOTES
 *  and appended to by `create_issue_note`, so a run that comments can see its
 *  own note on a later read — which is the whole shape R7 has to get right. */
const notes = JSON.parse(process.env.BOS_GITLAB_STUB_NOTES ?? "[]");

function record(tool, args) {
  if (!LOG) return;
  appendFileSync(LOG, `${JSON.stringify({ tool, args, at: Date.now() })}\n`, "utf8");
}

function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

const server = new McpServer({ name: "gitlab-stub", version: "1.0.0" });

server.registerTool(
  "get_issue",
  {
    description: "Read a GitLab issue (stub).",
    inputSchema: { project_id: z.number(), issue_iid: z.number() },
  },
  async ({ project_id, issue_iid }) => {
    record("get_issue", { project_id, issue_iid });
    return text(issue);
  },
);

server.registerTool(
  "create_issue_note",
  {
    description: "Post a comment on a GitLab issue (stub).",
    inputSchema: { project_id: z.number(), issue_iid: z.number(), body: z.string() },
  },
  async ({ project_id, issue_iid, body }) => {
    record("create_issue_note", { project_id, issue_iid, body });
    const note = { id: notes.length + 1, body, author: CURRENT_USER };
    notes.push(note);
    return text(note);
  },
);

server.registerTool(
  "get_current_user",
  {
    description: "The GitLab user this token acts as (stub).",
    inputSchema: {},
  },
  async () => {
    record("get_current_user", {});
    return text(CURRENT_USER);
  },
);

server.registerTool(
  "list_issue_notes",
  {
    description: "An issue's comments, oldest first (stub).",
    inputSchema: { project_id: z.number(), issue_iid: z.number() },
  },
  async ({ project_id, issue_iid }) => {
    record("list_issue_notes", { project_id, issue_iid });
    return text(notes);
  },
);

server.registerTool(
  "update_issue",
  {
    description: "Replace an issue's labels (stub). `labels` is the complete list.",
    inputSchema: { project_id: z.number(), issue_iid: z.number(), labels: z.array(z.string()) },
  },
  async ({ project_id, issue_iid, labels }) => {
    issue.labels = labels;
    record("update_issue", { project_id, issue_iid, labels });
    return text({ iid: issue_iid, labels });
  },
);

// Surfaces a config mistake in the spec (a log path in a directory that does
// not exist) as a startup failure rather than as silently-empty assertions.
if (LOG) readFileSync(LOG, "utf8");

await server.connect(new StdioServerTransport());
