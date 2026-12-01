import type { HistoryMessage } from "../domain.js";

export const DEFAULT_HISTORY_BUDGET = 96_000;

type KnowledgeNode = {
  message: HistoryMessage;
  objective: string | undefined;
  predecessor: string | undefined;
  call: string | undefined;
};

// The journal is the durable snapshot store. Build the graph from its
// session-local projection so replay cannot introduce stale duplicate facts.
export class ContextGraph {
  private readonly nodes: KnowledgeNode[] = [];

  constructor(history: readonly HistoryMessage[]) {
    let objective: string | undefined;
    const calls = new Map<string, string>();
    for (const message of history) {
      if (message.role === "user") objective = message.eventId;
      for (const call of message.toolCalls ?? []) calls.set(call.callId, message.eventId);
      this.nodes.push({
        message,
        objective,
        predecessor: this.nodes.at(-1)?.message.eventId,
        call: message.toolCallId === undefined ? undefined : calls.get(message.toolCallId),
      });
    }
  }

  retrieve(query: string, offset = 0, pageSize = 512) {
    const exact = this.nodes.filter(({ message }) => message.eventId === query && message.content.length > 0);
    const words = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
    const ranked = exact.length > 0 ? [] : this.nodes.map((node) => ({
      node,
      score: words.filter((word) => `${node.message.content} ${node.message.toolName ?? ""}`.toLowerCase().includes(word)).length,
    })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
    const selected = exact.length > 0 ? exact.slice(0, 1) : ranked.slice(0, 4).map(({ node }) => node);
    return selected.map(({ message, objective, predecessor, call }) => {
      const content = message.content.slice(offset, offset + pageSize);
      return { eventId: message.eventId, role: message.role, objective: objective ?? null, predecessor: predecessor ?? null, call: call ?? null, content, nextOffset: offset + content.length < message.content.length ? offset + content.length : null };
    });
  }

  assemble(budget: number): { messages: readonly HistoryMessage[]; compacted: boolean; fits: boolean } {
    const size = (messages: readonly HistoryMessage[]) => messages.reduce((sum, message) => sum + message.content.length, 0);
    const messages = this.nodes.map(({ message }) => message);
    let used = size(messages);
    if (used <= budget) return { messages, compacted: false, fits: true };

    // Preserve user instructions, assistant decisions and tool-call pairing.
    // Prefer retaining evidence related to the latest objective and recent work.
    const objective = this.nodes.findLast(({ message }) => message.role === "user")?.message.eventId;
    const candidates = this.nodes.map((node, index) => ({ node, index }))
      .filter(({ node }) => node.message.role === "tool")
      .sort((a, b) => Number(a.node.objective === objective) - Number(b.node.objective === objective) || a.index - b.index);
    for (const { node, index } of candidates) {
      if (used <= budget) break;
      const message = node.message;
      const marker = `[Journal snapshot ${message.eventId}; use recall_context with this event ID for full recorded evidence.]`;
      if (message.content.length <= marker.length) continue;
      const excerptLength = Math.max(0, message.content.length - (used - budget) - marker.length);
      const content = `${marker}${message.content.slice(0, excerptLength)}`;
      messages[index] = { ...message, content };
      used += content.length - message.content.length;
    }
    return { messages, compacted: true, fits: used <= budget };
  }
}
