import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoryMessage } from "../domain.js";
import { ContextGraph } from "./manager.js";

test("context compaction preserves tool protocol and retrieves original evidence", () => {
  const history: HistoryMessage[] = [
    { role: "user", eventId: "objective", content: "Find the source" },
    { role: "assistant", eventId: "call", content: "", toolCalls: [{ callId: "lookup", name: "search", arguments: "{}" }] },
    { role: "tool", eventId: "evidence", toolCallId: "lookup", toolName: "search", content: "a".repeat(4000) + "source identifier" },
    { role: "assistant", eventId: "decision", content: "Check the source." },
  ];
  const graph = new ContextGraph(history);
  const result = graph.assemble(500);
  assert.equal(result.fits, true);
  assert.equal(result.compacted, true);
  assert.deepEqual(result.messages[1], history[1]);
  assert.equal(result.messages[2]?.toolCallId, "lookup");
  assert.match(result.messages[2]!.content, /Journal snapshot evidence/);
  assert.equal(result.messages[3]?.content, history[3]?.content);
  const snapshot = graph.retrieve("evidence", 4000)[0];
  assert.equal(snapshot?.content, "source identifier");
  assert.equal(snapshot?.objective, "objective");
  assert.equal(snapshot?.call, "call");
  assert.equal(snapshot?.nextOffset, null);
  assert.equal(graph.retrieve("identifier")[0]?.eventId, "evidence");
  assert.equal(graph.assemble(10).fits, false);
});
