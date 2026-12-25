#!/usr/bin/env node
import { createRequire } from "node:module";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { v4 as uuidv4 } from "uuid";
import fs from "fs-extra";
import { getDb, RESOLVED_DB_PATH } from "./db/client.js";
import { initSchema } from "./db/schema.js";
import { createEmbedder, getEmbedder, getEmbeddingConfig, type EmbeddingProvider } from "./lib/embeddings.js";
import { checkEmbeddingModel, embeddingMismatchWarning } from "./lib/embedding_metadata.js";
import { describeEndpoint } from "./lib/llm.js";
import {
  CREATE_ENTITY_TOOL,
  CREATE_RELATION_TOOL,
  EXPORT_MEMORIES_TOOL,
  FORGET_TOOL,
  LIST_RECENT_MEMORIES_TOOL,
  READ_GRAPH_TOOL,
  RECALL_TOOL,
  REINFORCE_MEMORY_TOOL,
  REMEMBER_FACT_TOOL,
  REMEMBER_FACTS_TOOL,
  CLUSTER_MEMORIES_TOOL,
  CONSOLIDATE_CONTEXT_TOOL,
  DELETE_OBSERVATION_TOOL,
  ADD_TODO_TOOL,
  COMPLETE_TODO_TOOL,
  LIST_TODOS_TOOL,
  INIT_CONVERSATION_TOOL,
  ADD_TASK_TOOL,
  UPDATE_TASK_STATUS_TOOL,
  LIST_TASKS_TOOL,
  DELETE_TASK_TOOL,
  DELETE_RELATION_TOOL,
  DELETE_ENTITY_TOOL,
  UPDATE_ENTITY_TOOL
} from "./tools/definitions.js";
import { getArchivist } from "./lib/archivist.js";
import * as taskHandlers from './tools/task_handlers.js';
import { loadExtensions } from "./lib/extensions.js";
import * as core from './tools/core.js';
import { scoreVectorRecall } from './lib/scoring.js';
import * as schemas from "./tools/schemas.js";
import { getEnabledToolSet, isToolEnabled } from "./tools/profiles.js";
import { startSseServer } from "./server/sse.js";

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (() => {
  try {
    return require("../package.json").version || "2.4.0";
  } catch {
    return "2.4.0";
  }
})();

// Load extensions
const EXTENSIONS_PATH = process.env.EXTENSIONS_PATH;
const extensions = await loadExtensions(EXTENSIONS_PATH);

// Initialize DB
const db = getDb();

console.error(`[Server] Database initialized at: ${RESOLVED_DB_PATH}`);

// Initialize Extensions (Startup Hooks)
// Initialize Extensions logic moved to run() function to ensure sequential startup
/*
(async () => {
    for (const ext of extensions) {
        if (ext.init) {
            try {
                console.error(`[Server] Running init hook for ${ext.tool.name}...`);
                await ext.init(db);
                console.error(`[Server] Init hook complete for ${ext.tool.name}`);
            } catch (err: any) {
                console.error(`[Server] Init hook failed for ${ext.tool.name}:`, err.message);
            }
        }
    }
})();
*/

// Retained for extension/backward compatibility. Core recall now fuses vector
// and keyword candidates in TypeScript using the same bounded scorer.
db.function('ranked_score', scoreVectorRecall);

initSchema(db);

let embedder: EmbeddingProvider;
if (process.env.TEST_MODE !== 'true') {
  const embeddingConfig = getEmbeddingConfig();
  if (embeddingConfig.provider !== 'transformers' && embeddingConfig.url) {
    console.error(
      `[Embeddings] Provider ${embeddingConfig.provider}, model ${embeddingConfig.model}, ` +
      `endpoint ${describeEndpoint(embeddingConfig.url)}`,
    );
  }
  const embeddingStatus = checkEmbeddingModel(db, embeddingConfig.model, embeddingConfig.provider);
  if (embeddingStatus.status === 'mismatch') {
    console.error(embeddingMismatchWarning(embeddingStatus, RESOLVED_DB_PATH));
  }
  embedder = createEmbedder(embeddingConfig);
} else {
  embedder = getEmbedder();
}
const archivist = getArchivist(db, async (text) => {
    const vectors = await embedder.embed(text);
    return Array.from(vectors);
});

// ponytail: Factory creating MCP Server with full tool and resource bindings
export function createServer(): Server {
  const server = new Server(
    {
      name: "mcp-local-memory",
      version: PKG_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // List available resources
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
        resources: [
            {
                uri: "memory://current-context",
                name: "Current Context",
                description: "A summary of relevant entities and recent memories for the current session.",
                mimeType: "text/plain",
            },
            {
                uri: "memory://turn-context",
                name: "Turn Context",
                description: "Dynamic mid-conversation refresh of active tasks, entities, and recent activity.",
                mimeType: "text/plain",
            },
            {
                uri: "memory://tasks",
                name: "Tasks",
                description: "Global tasks checklist (use memory://tasks-{conversation_id} for conversation-scoped tasks).",
                mimeType: "text/plain",
            },
            {
                uri: "memory://todos",
                name: "Todos",
                description: "Pending and recently completed todo items.",
                mimeType: "text/plain",
            }
        ]
    };
});

// Read resources
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    
    if (uri === "memory://current-context") {
        const context = await import('./lib/context_provider.js').then(m => m.getCurrentContext(db));
        return {
            contents: [{
                uri: uri,
                mimeType: "text/plain",
                text: context
            }]
        };
    }
    
    if (uri === "memory://turn-context") {
        const context = await import('./lib/context_provider.js').then(m => m.getTurnContext(db));
        return {
            contents: [{
                uri,
                mimeType: "text/plain",
                text: context
            }]
        };
    }
    
    if (uri === "memory://tasks" || uri.startsWith("memory://tasks-")) {
        // Extract conversation_id if present in URI like memory://tasks-{conversation_id}
        const conversationId = uri.startsWith("memory://tasks-") 
            ? uri.substring("memory://tasks-".length) 
            : null;
        
        // Always show global tasks
        const globalTasks = db.prepare(`
            SELECT id, content, status, section FROM tasks
            WHERE conversation_id IS NULL
            ORDER BY created_at DESC
        `).all() as any[];
        
        let output = "=== TASKS ===\n\n";
        
        // Global tasks
        if (globalTasks.length > 0) {
            output += "Global Tasks:\n";
            globalTasks.forEach((t: any) => {
                const checkbox = t.status === 'complete' ? '[x]' : t.status === 'in-progress' ? '[/]' : '[ ]';
                const section = t.section ? ` (${t.section})` : '';
                output += `${checkbox} ${t.content}${section} (ID: ${t.id})\n`;
            });
            output += "\n";
        }
        
        // If conversation_id specified, show that conversation's tasks
        if (conversationId) {
            const conversation = db.prepare(`
                SELECT id, name FROM conversations WHERE id = ?
            `).get(conversationId) as any;
            
            if (conversation) {
                const tasks = db.prepare(`
                    SELECT id, content, status, section FROM tasks
                    WHERE conversation_id = ?
                    ORDER BY section, created_at DESC
                `).all(conversationId) as any[];
                
                if (tasks.length > 0) {
                    output += `Conversation: "${conversation.name || 'Unnamed'}" (ID: ${conversation.id})\n`;
                    
                    // Group by section
                    const sections = new Map<string, any[]>();
                    tasks.forEach(task => {
                        const section = task.section || 'Uncategorized';
                        if (!sections.has(section)) {
                            sections.set(section, []);
                        }
                        sections.get(section)!.push(task);
                    });
                    
                    sections.forEach((taskList, section) => {
                        output += `  ${section}:\n`;
                        taskList.forEach(t => {
                            const checkbox = t.status === 'complete' ? '[x]' : t.status === 'in-progress' ? '[/]' : '[ ]';
                            output += `    ${checkbox} ${t.content} (ID: ${t.id})\n`;
                        });
                    });
                    output += "\n";
                }
            }
        }
        
        if (globalTasks.length === 0 && !conversationId) {
            output += "No global tasks found.\n";
        }
        
        return {
            contents: [{
                uri,
                mimeType: "text/plain",
                text: output
            }]
        };
    }
    
    if (uri === "memory://todos") {
        // Show todos separated by status
        const pendingTodos = db.prepare(`
            SELECT id, content, due_date FROM todos
            WHERE status = 'pending'
            ORDER BY due_date, created_at DESC
        `).all() as any[];
        
        const completedTodos = db.prepare(`
            SELECT id, content, created_at FROM todos
            WHERE status = 'completed'
            ORDER BY created_at DESC LIMIT 10
        `).all() as any[];
        
        let output = "=== TODOS ===\n\n";
        
        output += `Pending (${pendingTodos.length}):\n`;
        if (pendingTodos.length > 0) {
            pendingTodos.forEach((t: any) => {
                const dueStr = t.due_date ? ` (Due: ${t.due_date})` : '';
                output += `[ ] ${t.content}${dueStr} (ID: ${t.id})\n`;
            });
        } else {
            output += "No pending todos.\n";
        }
        output += "\n";
        
        output += `Completed (${completedTodos.length}):\n`;
        if (completedTodos.length > 0) {
            completedTodos.forEach((t: any) => {
                output += `[x] ${t.content} (ID: ${t.id})\n`;
            });
        } else {
            output += "No completed todos.\n";
        }
        
        return {
            contents: [{
                uri,
                mimeType: "text/plain",
                text: output
            }]
        };
    }
        throw new Error(`Resource not found: ${uri}`);
});

// List available tools (filtered by MCP_TOOL_PROFILE & ENABLE_*_TOOL overrides)
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const allBuiltinTools = [
    REMEMBER_FACT_TOOL,
    RECALL_TOOL,
    REINFORCE_MEMORY_TOOL,
    FORGET_TOOL,
    LIST_RECENT_MEMORIES_TOOL,
    EXPORT_MEMORIES_TOOL,
    CREATE_ENTITY_TOOL,
    CREATE_RELATION_TOOL,
    READ_GRAPH_TOOL,
    REMEMBER_FACTS_TOOL,
    CLUSTER_MEMORIES_TOOL,
    CONSOLIDATE_CONTEXT_TOOL,
    DELETE_OBSERVATION_TOOL,
    ADD_TODO_TOOL,
    COMPLETE_TODO_TOOL,
    LIST_TODOS_TOOL,
    INIT_CONVERSATION_TOOL,
    ADD_TASK_TOOL,
    UPDATE_TASK_STATUS_TOOL,
    LIST_TASKS_TOOL,
    DELETE_TASK_TOOL,
    DELETE_RELATION_TOOL,
    DELETE_ENTITY_TOOL,
    UPDATE_ENTITY_TOOL,
    {
      name: "cli",
      description: "Single entry point for all tools using a simplified command-line syntax. Saves tokens by replacing strict JSON schemas. commands: remember, recall, graph, todo, task, entity...",
      inputSchema: {
          type: "object",
          properties: {
              command: { type: "string", description: "The command string to execute." }
          },
          required: ["command"]
      }
    }
  ];

  const enabledTools = getEnabledToolSet();
  const tools = allBuiltinTools.filter((t) => enabledTools.has(t.name));

  // Add extensions
  for (const ext of extensions) {
    tools.push(ext.tool);
  }

  return { tools };
});

const toolSchemas: Record<string, any> = {
  "cli": schemas.CliArgsSchema,
  "remember_fact": schemas.RememberFactArgsSchema,
  "remember_facts": schemas.RememberFactsArgsSchema,
  "recall": schemas.RecallArgsSchema,
  "reinforce_memory": schemas.ReinforceMemoryArgsSchema,
  "forget": schemas.ForgetArgsSchema,
  "list_recent_memories": schemas.ListRecentMemoriesArgsSchema,
  "export_memories": schemas.ExportMemoriesArgsSchema,
  "create_entity": schemas.CreateEntityArgsSchema,
  "create_relation": schemas.CreateRelationArgsSchema,
  "read_graph": schemas.ReadGraphArgsSchema,
  "cluster_memories": schemas.ClusterMemoriesArgsSchema,
  "consolidate_context": schemas.ConsolidateContextArgsSchema,
  "delete_observation": schemas.DeleteObservationArgsSchema,
  "add_todo": schemas.AddTodoArgsSchema,
  "complete_todo": schemas.CompleteTodoArgsSchema,
  "list_todos": schemas.ListTodosArgsSchema,
  "init_conversation": schemas.InitConversationArgsSchema,
  "add_task": schemas.AddTaskArgsSchema,
  "update_task_status": schemas.UpdateTaskStatusArgsSchema,
  "list_tasks": schemas.ListTasksArgsSchema,
  "delete_task": schemas.DeleteTaskArgsSchema,
  "delete_relation": schemas.DeleteRelationArgsSchema,
  "delete_entity": schemas.DeleteEntityArgsSchema,
  "update_entity": schemas.UpdateEntityArgsSchema,
};

// Handle tool execution
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;

  try {
    if (toolSchemas[name] && !isToolEnabled(name)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Tool '${name}' is disabled by active MCP_TOOL_PROFILE.` }]
      };
    }

    let args: any = rawArgs;

    // Validate with Zod
    if (toolSchemas[name]) {
      try {
        args = toolSchemas[name].parse(rawArgs);
      } catch (validationError: any) {
        if (validationError.name === 'ZodError') {
          const errorMessage = validationError.errors
            .map((e: any) => (e.path.length > 0 ? e.path.join('.') + ': ' : '') + e.message)
            .join(', ');
          return {
            isError: true,
            content: [{ type: "text", text: "Validation Error: " + errorMessage }]
          };
        }
        throw validationError;
      }
    }

    switch (name) {
      case "cli": {
        const { handleCLI } = await import('./tools/cli.js');
        return handleCLI(db, embedder, archivist, args?.command as string, extensions);
      }

      case "remember_fact": {
        return await core.handleRememberFact(db, embedder, archivist, args);
      }

      case "remember_facts": {
        return await core.handleRememberFacts(db, embedder, archivist, args);
      }

      case "recall": {
        return await core.handleRecall(db, embedder, args);
      }

      case "reinforce_memory": {
        return core.handleReinforceMemory(db, args);
      }

      case "forget": {
        return core.handleForget(db, args);
      }

      case "list_recent_memories": {
        return core.handleListRecent(db, args);
      }

      case "export_memories": {
          const { handleExportMemories } = await import('./tools/advanced_ops.js');
          return await handleExportMemories(db, args);
      }

      case "create_entity": {
        const { handleCreateEntity } = await import('./tools/graph_ops.js');
        return handleCreateEntity(db, args, embedder);
      }

      case "create_relation": {
        const { handleCreateRelation } = await import('./tools/graph_ops.js');
        return handleCreateRelation(db, args);
      }

      case "read_graph": {
        const { handleReadGraph } = await import('./tools/graph_reader.js');
        return handleReadGraph(db, args);
      }

      case "cluster_memories": {
        const { handleClusterMemories } = await import('./tools/advanced_ops.js');
        return await handleClusterMemories(db, args);
      }

      case "consolidate_context": {
        const { handleConsolidateContext } = await import('./tools/advanced_ops.js');
        return await handleConsolidateContext(db, args, embedder);
      }

      case "delete_observation": {
        const { handleDeleteObservation } = await import('./tools/graph_ops.js');
        return handleDeleteObservation(db, args);
      }

      case "add_todo": {
        return taskHandlers.handleAddTodo(db, args as any);
      }

      case "complete_todo": {
        return await taskHandlers.handleCompleteTodo(db, args as any, embedder, archivist);
      }

      case "list_todos": {
        return taskHandlers.handleListTodos(db, args as any);
      }

      case "init_conversation":
          return {
              content: [{
                  type: "text",
                  text: JSON.stringify(taskHandlers.handleInitConversation(db, args as any), null, 2)
              }]
          };

      case "add_task":
          return {
              content: [{
                  type: "text",
                  text: JSON.stringify(taskHandlers.handleAddTask(db, args as any), null, 2)
              }]
          };

      case "update_task_status":
          return {
              content: [{
                  type: "text",
                  text: JSON.stringify(taskHandlers.handleUpdateTaskStatus(db, args as any), null, 2)
              }]
          };

      case "list_tasks":
          return {
              content: [{
                  type: "text",
                  text: taskHandlers.handleListTasks(db, args as any).tasks
              }]
          };

      case "delete_task":
          return {
              content: [{
                  type: "text",
                  text: JSON.stringify(taskHandlers.handleDeleteTask(db, args as any), null, 2)
              }]
          };

      case "delete_relation": {
          const { handleDeleteRelation } = await import('./tools/graph_ops.js');
          return handleDeleteRelation(db, args);
      }

      case "delete_entity": {
          const { handleDeleteEntity } = await import('./tools/graph_ops.js');
          return handleDeleteEntity(db, args);
      }
      
      case "update_entity": {
          const { handleUpdateEntity } = await import('./tools/graph_ops.js');
          return handleUpdateEntity(db, args, embedder);
      }

      default: {
        // Check if it's an extension tool
        const extension = extensions.find(ext => ext.tool.name === name);
        if (extension) {
            const result = extension.handler(db, args);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result, null, 2),
                    },
                ],
            };
        }
        throw new Error(`Unknown tool: ${name}`);
      }
    }
  } catch (error: any) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error processing ${name}: ${error.message}`,
        },
      ],
    };
  }
  });

  return server;
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  let transportMode = (process.env.MCP_TRANSPORT || 'stdio').trim().toLowerCase();
  let port = Number(process.env.PORT) || Number(process.env.MCP_PORT) || 8320;
  let host = process.env.HOST || '0.0.0.0';
  let token: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--sse') {
      transportMode = 'sse';
    } else if (arg === '--http' || arg === '--streamable-http') {
      transportMode = 'http';
    } else if (arg === '--transport' && args[i + 1]) {
      transportMode = args[++i].trim().toLowerCase();
    } else if (arg.startsWith('--transport=')) {
      transportMode = arg.split('=')[1].trim().toLowerCase();
    } else if (arg === '--port' && args[i + 1]) {
      port = Number(args[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.split('=')[1]);
    } else if (arg === '--host' && args[i + 1]) {
      host = args[++i];
    } else if (arg.startsWith('--host=')) {
      host = arg.split('=')[1];
    } else if (arg === '--token' && args[i + 1]) {
      token = args[++i];
    } else if (arg.startsWith('--token=')) {
      token = arg.split('=')[1];
    }
  }

  const isHttp = transportMode === 'http' || transportMode === 'streamable-http' || transportMode === 'sse';
  const legacySseFromCli = transportMode === 'sse' ? true : undefined;
  return { isHttp, legacySseFromCli, port, host, token };
}

function installGracefulShutdown(httpServer?: http.Server) {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[Server] Received ${signal}, shutting down cleanly...`);

    const finalize = () => {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch (err: any) {
        console.error('[Server] WAL checkpoint warning:', err?.message || err);
      }
      try {
        db.close();
      } catch {}
      process.exit(0);
    };

    if (httpServer) {
      const forceTimer = setTimeout(finalize, 2000);
      forceTimer.unref();
      // Close idle/keep-alive and open SSE sockets immediately so httpServer.close() fires fast
      (httpServer as any).closeIdleConnections?.();
      httpServer.close(() => {
        clearTimeout(forceTimer);
        finalize();
      });
      (httpServer as any).closeAllConnections?.();
    } else {
      finalize();
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

async function run() {
  // Initialize Extensions (Startup Hooks)
  for (const ext of extensions) {
      if (ext.init) {
          try {
              await ext.init(db);
          } catch (err: any) {
              console.error(`[Server] Init hook failed for ${ext.tool.name}:`, err.message);
          }
      }
  }

  // Prune expired taskless conversations on startup and every 24h (CONVERSATION_TTL_DAYS, default 7)
  const prunedStartup = taskHandlers.pruneUnusedConversations(db);
  if (prunedStartup > 0) {
    console.error(`[Server] Pruned ${prunedStartup} expired unused conversation(s).`);
  }
  const convPruneTimer = setInterval(() => {
    const pruned = taskHandlers.pruneUnusedConversations(db);
    if (pruned > 0) {
      console.error(`[Server] Pruned ${pruned} expired unused conversation(s).`);
    }
  }, 24 * 60 * 60 * 1000);
  convPruneTimer.unref();

  const { isHttp, legacySseFromCli, port, host, token } = parseCliArgs();

  if (isHttp) {
    const serverOpts: any = { port, host };
    if (token !== undefined) serverOpts.token = token;
    if (legacySseFromCli !== undefined && process.env.MCP_ENABLE_LEGACY_SSE === undefined) {
      serverOpts.enableLegacySse = legacySseFromCli;
    }
    const httpServer = startSseServer(createServer, serverOpts);
    installGracefulShutdown(httpServer);
  } else {
    // Default stdio transport (100% backward compatible for standard MCP clients)
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    installGracefulShutdown();
  }
}

run().catch((error) => {
  console.error("Fatal error running server:", error);
  process.exit(1);
});

