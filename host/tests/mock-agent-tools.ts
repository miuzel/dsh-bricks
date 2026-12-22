/**
 * `host/tests/mock-agent-tools.ts` — an in-memory stand-in for `@deepseek-ai/dsh-tools/pipeline`'s
 * `AgentToolRegistry`.
 *
 * The real class is a host package the plugin must not depend on at runtime, so `host/index.ts`
 * builds it through an injectable factory (real package when resolvable, this class in tests). The
 * semantics that matter to the plugin are reproduced exactly:
 *
 * - `register(tool)` adds a definition to the registry;
 * - `set(agent, names)` replaces **that Agent's** visible set; other Agents are untouched;
 * - `getAll(scope)`/`get(name, scope)` answer for one Agent scope, so the unscoped view lists
 *   everything while a given Agent only resolves what it was granted.
 *
 * That last point is the whole point of the target §A assertion: "before the skill loads, the
 * session's tool surface is empty".
 *
 * @module host/tests/mock-agent-tools
 */

import type { AgentLike, ToolDefinition } from '../types.ts';

export class MockAgentToolRegistry {
  private readonly definitions = new Map<string, ToolDefinition>();
  private readonly granted = new Map<AgentLike, readonly string[]>();

  register(tool: ToolDefinition): () => void {
    if (this.definitions.has(tool.name)) throw new Error(`duplicate tool "${tool.name}" in AgentToolRegistry`);
    this.definitions.set(tool.name, tool);
    return () => {
      this.definitions.delete(tool.name);
    };
  }

  /**
   * Replace the tools one Agent sees.
   *
   * @throws Error when a name was never registered — same contract as the real registry.
   */
  set(agent: AgentLike, names: readonly string[]): void {
    for (const name of names) {
      if (!this.definitions.has(name)) throw new Error(`AgentToolRegistry.set: "${name}" is not registered`);
    }
    this.granted.set(agent, [...names]);
  }

  /** Names granted to one Agent (never the full catalogue). */
  namesFor(agent: AgentLike | undefined): readonly string[] {
    if (agent === undefined || agent === null) return [];
    return this.granted.get(agent) ?? [];
  }

  /** Every registered name — the unscoped view, used by catalogues and restrictions. */
  allNames(): readonly string[] {
    return [...this.definitions.keys()];
  }

  /**
   * Resolve one Agent scope.
   *
   * `scope` is the Agent scope key the host passes (`agent:<session>`); the mock host threads the
   * Agent object through instead, because that is what grants are keyed on.
   */
  getAll(agent?: AgentLike | string): readonly ToolDefinition[] {
    if (agent === undefined || typeof agent === 'string') {
      return typeof agent === 'string' ? [] : [...this.definitions.values()];
    }
    const names = this.granted.get(agent) ?? [];
    return names.map((name) => this.definitions.get(name)).filter((d): d is ToolDefinition => d !== undefined);
  }

  get(name: string, agent?: AgentLike | string): ToolDefinition | undefined {
    if (agent === undefined || typeof agent === 'string') return this.definitions.get(name);
    const names = this.granted.get(agent) ?? [];
    return names.includes(name) ? this.definitions.get(name) : undefined;
  }
}
