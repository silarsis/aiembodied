import { EventEmitter } from 'node:events';
import type { JSONSchema } from '../shared/mcp/types.js';
import type { OpenAIFunction } from '../shared/tools/tool-registry-types.js';

/** Who is calling a tool. Tools that depend on the caller (an avatar's own notes) read it; the rest ignore it. */
export interface ToolContext {
  avatarId?: string;
}

/**
 * A tool registered in the registry with execution capabilities.
 */
export interface RegisteredTool {
  id: string; // Unique identifier (e.g., "server_id:tool_name")
  serverId: string; // MCP server ID this tool belongs to
  toolName: string; // Name the LLM calls (for MCP tools: cleaned up and made unique; the server's own name is kept by the manager)
  description: string; // Description for the LLM
  inputSchema: JSONSchema; // JSON Schema for tool parameters
  enabled: boolean; // Whether the tool is enabled
  confirmationLevel: 'none' | 'notify' | 'confirm' | 'block'; // Security level
  execute: (params: unknown, context?: ToolContext) => Promise<unknown>; // Execution function
  readOnly?: boolean; // True when the tool only reads (MCP: person's choice, else server hint); used by stations
  spokenNotice?: string; // Said aloud by the local voice while the tool runs, e.g. "Let me look that up."
  describeCall?: (params: unknown) => string; // Short label for a call in the status panel
  /**
   * For a 'confirm' tool: true when this particular call may only be approved on the screen (the
   * approval card), never by voice. Same effect as a 'block' tool that the card can approve.
   */
  /** Offered to the model only for avatars it returns true for; absent: offered to every avatar. Not enforced on a call, so the tool refuses the rest itself. */
  offeredTo?: (avatarId: string) => boolean;
  cardOnly?: (params: unknown) => boolean | Promise<boolean>;
}

/**
 * Result of tool execution.
 */
export interface ToolExecutionResult {
  success: boolean;
  data?: unknown;
  error?: string;
  durationMs: number;
}

/**
 * Manages registered MCP tools and provides execution capabilities.
 * Emits 'tools-changed' event when tools are registered or unregistered.
 */
export class ToolRegistry extends EventEmitter {
  private tools: Map<string, RegisteredTool> = new Map();

  /**
   * Register a tool in the registry.
   * Emits 'tools-changed' event.
   */
  register(tool: RegisteredTool): void {
    this.tools.set(tool.id, tool);
    this.emit('tools-changed');
  }

  /**
   * Unregister a tool from the registry.
   * Emits 'tools-changed' event.
   */
  unregister(toolId: string): void {
    this.tools.delete(toolId);
    this.emit('tools-changed');
  }

  /**
   * List all enabled tools.
   * @returns Array of enabled tools
   */
  list(): RegisteredTool[] {
    return Array.from(this.tools.values()).filter((t) => t.enabled);
  }

  /**
   * List every registered tool, including disabled ones.
   * Used to check that a new tool name does not clash with one already taken.
   */
  listAll(): RegisteredTool[] {
    return Array.from(this.tools.values());
  }

  /**
   * Get a specific tool by ID.
   * @param toolId - The tool ID to retrieve
   * @returns The tool if found, undefined otherwise
   */
  get(toolId: string): RegisteredTool | undefined {
    return this.tools.get(toolId);
  }

  /**
   * Execute a tool by ID.
   * @param toolId - The tool ID to execute
   * @param params - Parameters to pass to the tool
   * @returns Execution result with success status, data, and duration
   * @throws Error if tool not found or disabled
   */
  async execute(
    toolId: string,
    params: unknown,
    context?: ToolContext,
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(toolId);
    if (!tool) {
      throw new Error(`Tool not found: ${toolId}`);
    }
    if (!tool.enabled) {
      throw new Error(`Tool disabled: ${toolId}`);
    }

    const startTime = Date.now();
    try {
      const result = await (context ? tool.execute(params, context) : tool.execute(params));
      return { success: true, data: result, durationMs: Date.now() - startTime };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errorMsg,
        durationMs: Date.now() - startTime,
      };
    }
  }

  /**
   * Get tool definitions in OpenAI function calling format.
   * Only includes enabled tools.
   * @returns Array of OpenAI function definitions
   */
  getOpenAIFunctionDefinitions(): OpenAIFunction[] {
    return this.list().map((tool) => ({
      type: 'function',
      name: tool.toolName,
      description: tool.description,
      parameters: tool.inputSchema,
    }));
  }

  /**
   * Clear all tools from the registry.
   * Emits 'tools-changed' event.
   */
  clear(): void {
    this.tools.clear();
    this.emit('tools-changed');
  }
}

/** The registry as one avatar uses it: the same tools, each call carrying the avatar's id. */
export function avatarTools(
  registry: ToolRegistry,
  avatarId: string,
): Pick<ToolRegistry, 'list' | 'execute'> {
  return {
    list: () => registry.list(),
    execute: (toolId, params) => registry.execute(toolId, params, { avatarId }),
  };
}
