// Configurable MCP tool surface profiles (full | core-with-tasks | core-minimal)
// with per-group env overrides. Upstream default is 'full' for 100% OSS compatibility.

export type ToolProfileName = 'full' | 'core-with-tasks' | 'core-minimal';

const CORE_MEMORY_TOOLS = new Set([
  'remember_fact',
  'remember_facts',
  'recall',
  'reinforce_memory',
  'forget',
  'list_recent_memories',
]);

const GRAPH_READ_TOOLS = new Set(['read_graph']);

const GRAPH_WRITE_TOOLS = new Set([
  'create_entity',
  'update_entity',
  'delete_entity',
  'create_relation',
  'delete_relation',
  'delete_observation',
]);

const TASK_TOOLS = new Set([
  'init_conversation',
  'add_task',
  'update_task_status',
  'list_tasks',
  'delete_task',
]);

const TODO_TOOLS = new Set(['add_todo', 'complete_todo', 'list_todos']);
const CLI_TOOLS = new Set(['cli']);
const EXPORT_TOOLS = new Set(['export_memories']);
const CLUSTER_TOOLS = new Set(['cluster_memories']);
const CONSOLIDATE_TOOLS = new Set(['consolidate_context']);

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfileName {
  const raw = (env.MCP_TOOL_PROFILE || 'full').trim().toLowerCase();
  if (raw === 'core-minimal' || raw === 'minimal') return 'core-minimal';
  if (raw === 'core-with-tasks' || raw === 'core') return 'core-with-tasks';
  return 'full';
}

export function getEnabledToolSet(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const profile = resolveToolProfile(env);
  const enabled = new Set<string>([...CORE_MEMORY_TOOLS, ...GRAPH_READ_TOOLS]);

  const include = (group: Set<string>, envVar: string, defaultOn: boolean) => {
    const override = parseOptionalBool(env[envVar]);
    const active = override !== undefined ? override : defaultOn;
    if (active) {
      for (const name of group) enabled.add(name);
    }
  };

  include(GRAPH_WRITE_TOOLS, 'ENABLE_GRAPH_WRITE_TOOLS', true);
  include(TASK_TOOLS, 'ENABLE_TASK_TOOLS', profile === 'full' || profile === 'core-with-tasks');
  include(TODO_TOOLS, 'ENABLE_TODO_TOOLS', profile === 'full');
  include(CLI_TOOLS, 'ENABLE_CLI_TOOL', profile === 'full');
  include(EXPORT_TOOLS, 'ENABLE_EXPORT_TOOL', profile === 'full');
  include(CLUSTER_TOOLS, 'ENABLE_CLUSTER_TOOL', profile === 'full');
  include(CONSOLIDATE_TOOLS, 'ENABLE_CONSOLIDATE_TOOL', false);

  return enabled;
}

export function isToolEnabled(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnabledToolSet(env).has(name);
}
