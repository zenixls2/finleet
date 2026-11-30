import { digest, type DurableEvent } from "./domain.js";

interface CompletedTurn {
  text: boolean;
  calls: Map<string, { signature: string; outcome?: string; failed?: boolean }>;
}

export interface LoopAssessment {
  reason: string;
  instruction: string;
  stop: boolean;
}

// Reconstruct from the journal so a continuation or process restart cannot reset
// the counters. Only turns belonging to the current admitted input count.
export function assessToolLoop(events: readonly DurableEvent[], sessionId: string, inputEventId: string): LoopAssessment | undefined {
  const runs = new Set<string>();
  const turns: CompletedTurn[] = [];
  let active: CompletedTurn | undefined;
  let activeId: string | undefined;
  let lastUpdateAt = 0;
  let lastTurnAt = 0;
  let firstInputTokens = 0;
  let inputTokens = 0;
  const workers = new Set<string>();
  const failedWorkers = new Set<string>();
  for (const event of events) {
    if (event.sessionId !== sessionId) continue;
    if (event.kind === "GraphRunStarted" && event.data.inputEventId === inputEventId) {
      if (runs.size === 0) lastUpdateAt = Date.parse(event.at);
      runs.add(event.data.runId);
    }
    if (active !== undefined && event.kind === "BackgroundAgentCreated") workers.add(event.data.agentId);
    if (event.kind === "BackgroundAgentStatus" && workers.has(event.data.agentId) && event.data.status === "failed") failedWorkers.add(event.data.agentId);
    if (event.kind === "ProviderTurnStarted") {
      activeId = event.data.providerCallId;
      active = runs.has(activeId.replace(/:turn-\d+$/, "")) ? { text: false, calls: new Map() } : undefined;
    }
    if (active === undefined) continue;
    if (event.kind === "ProviderText" && event.data.providerCallId === activeId && event.data.text.trim()) {
      active.text = true;
      lastUpdateAt = Date.parse(event.at);
    }
    if (event.kind === "ToolCalled") active.calls.set(event.data.callId, { signature: `${event.data.name}:${event.data.argumentsDigest}` });
    if (event.kind === "ToolSucceeded" || event.kind === "ToolFailed") {
      const call = active.calls.get(event.data.callId);
      if (call !== undefined) {
        call.failed = event.kind === "ToolFailed";
        call.outcome = event.kind === "ToolFailed" ? event.data.code : digest(event.data.result ?? event.data.preview);
      }
    }
    if (event.kind === "ProviderTurnFinished" && event.data.providerCallId === activeId) {
      if (event.data.finishReason === "tool-calls") {
        turns.push(active);
        lastTurnAt = Date.parse(event.at);
        inputTokens = event.data.inputTokens;
        if (turns.length === 1) firstInputTokens = inputTokens;
      }
      active = undefined;
    }
  }

  let silent = 0;
  let failed = 0;
  const recent = [...turns].reverse();
  for (const turn of recent) {
    if (!turn.text) silent += 1;
    else break;
  }
  for (const turn of recent) {
    const calls = [...turn.calls.values()];
    if (calls.length === 0 || !calls.every((call) => call.failed === true)) break;
    failed += 1;
  }
  const signatures: string[] = [];
  for (const turn of recent) {
    const calls = [...turn.calls.values()];
    if (calls.length === 0 || calls.some((call) => call.outcome === undefined)) break;
    signatures.push(JSON.stringify(calls.map((call) => [call.signature, call.failed, call.outcome]).sort()));
  }
  let repeated = 0;
  // Also catch short cycles, such as alternating between two unchanged reads.
  for (let period = 1; period <= 4 && signatures.length >= period * 3; period += 1) {
    let length = period;
    while (length < signatures.length && signatures[length] === signatures[length % period]) length += 1;
    if (length >= period * 3) repeated = Math.max(repeated, length);
  }

  const reasons: string[] = [];
  if (silent >= 8) reasons.push(`${silent} consecutive tool turns without assistant text`);
  if (failed >= 3) reasons.push(`${failed} consecutive turns with only failed tools`);
  if (repeated >= 3) reasons.push(`${repeated} consecutive turns repeating the same tool calls and outcomes`);
  if (turns.length > 0 && lastTurnAt - lastUpdateAt >= 30_000) reasons.push("at least 30 seconds of tool activity without a user-visible update");
  if (inputTokens >= 16_000 && inputTokens >= firstInputTokens * 3) reasons.push(`provider input grew from ${firstInputTokens} to ${inputTokens} tokens; prioritize synthesis over gathering more large results`);
  if (failedWorkers.size > 0) reasons.push(`${failedWorkers.size} background workers failed; inspect their failure reasons before delegating again or taking over their work`);
  if (reasons.length === 0) return undefined;
  const stop = silent >= 24 || failed >= 16 || repeated >= 16;
  const reason = reasons.join("; ");
  return {
    reason,
    stop,
    instruction: `Tool-loop reassessment: ${reason}. Review findings and completed work, identify remaining work and blockers, and decide whether to conclude or change strategy. Give the user a concise, substantive progress update before further tool calls. Do not repeat ineffective actions; use a different approach or explain the blocker. ${silent >= 16 || failed >= 10 || repeated >= 10 ? "Persistent lack of progress will stop this run; conclude with the best available result if no productive approach remains." : ""}`.trim(),
  };
}
