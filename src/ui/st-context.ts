export const IFRAME_EVENT_TYPES = {
  MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started',
  MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
  GENERATION_REQUESTED: 'js_generation_requested',
  GENERATION_STARTED: 'js_generation_started',
  STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully',
  STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
  REASONING_TOKEN_RECEIVED_FULLY: 'js_reasoning_token_received_fully',
  REASONING_TOKEN_RECEIVED_INCREMENTALLY: 'js_reasoning_token_received_incrementally',
  GENERATION_ENDED: 'js_generation_ended',
} as const;

export const ST_EVENT_TYPES = {
  APP_READY: 'app_ready',
  EXTRAS_CONNECTED: 'extras_connected',
  MESSAGE_SWIPED: 'message_swiped',
  MESSAGE_SENT: 'message_sent',
  MESSAGE_RECEIVED: 'message_received',
  MESSAGE_EDITED: 'message_edited',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_UPDATED: 'message_updated',
  MESSAGE_FILE_EMBEDDED: 'message_file_embedded',
  MESSAGE_REASONING_EDITED: 'message_reasoning_edited',
  MESSAGE_REASONING_DELETED: 'message_reasoning_deleted',
  MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
  MORE_MESSAGES_LOADED: 'more_messages_loaded',
  IMPERSONATE_READY: 'impersonate_ready',
  CHAT_CHANGED: 'chat_id_changed',
  GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
  GENERATION_STARTED: 'generation_started',
  GENERATION_STOPPED: 'generation_stopped',
  GENERATION_ENDED: 'generation_ended',
  SD_PROMPT_PROCESSING: 'sd_prompt_processing',
  EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
  EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
  SETTINGS_LOADED: 'settings_loaded',
  SETTINGS_UPDATED: 'settings_updated',
  MOVABLE_PANELS_RESET: 'movable_panels_reset',
  SETTINGS_LOADED_BEFORE: 'settings_loaded_before',
  SETTINGS_LOADED_AFTER: 'settings_loaded_after',
  CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
  CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
  OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
  OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
  OAI_PRESET_EXPORT_READY: 'oai_preset_export_ready',
  OAI_PRESET_IMPORT_READY: 'oai_preset_import_ready',
  WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
  WORLDINFO_UPDATED: 'worldinfo_updated',
  CHARACTER_EDITOR_OPENED: 'character_editor_opened',
  CHARACTER_EDITED: 'character_edited',
  CHARACTER_PAGE_LOADED: 'character_page_loaded',
  USER_MESSAGE_RENDERED: 'user_message_rendered',
  CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
  FORCE_SET_BACKGROUND: 'force_set_background',
  CHAT_DELETED: 'chat_deleted',
  CHAT_CREATED: 'chat_created',
  GENERATE_BEFORE_COMBINE_PROMPTS: 'generate_before_combine_prompts',
  GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts',
  GENERATE_AFTER_DATA: 'generate_after_data',
  WORLD_INFO_ACTIVATED: 'world_info_activated',
  TEXT_COMPLETION_SETTINGS_READY: 'text_completion_settings_ready',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
  CHARACTER_FIRST_MESSAGE_SELECTED: 'character_first_message_selected',
  CHARACTER_DELETED: 'characterDeleted',
  CHARACTER_DUPLICATED: 'character_duplicated',
  CHARACTER_RENAMED: 'character_renamed',
  CHARACTER_RENAMED_IN_PAST_CHAT: 'character_renamed_in_past_chat',
  SMOOTH_STREAM_TOKEN_RECEIVED: 'stream_token_received',
  STREAM_TOKEN_RECEIVED: 'stream_token_received',
  STREAM_REASONING_DONE: 'stream_reasoning_done',
  FILE_ATTACHMENT_DELETED: 'file_attachment_deleted',
  WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate',
  OPEN_CHARACTER_LIBRARY: 'open_character_library',
  ONLINE_STATUS_CHANGED: 'online_status_changed',
  IMAGE_SWIPED: 'image_swiped',
  CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
  CONNECTION_PROFILE_CREATED: 'connection_profile_created',
  CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
  CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
  TOOL_CALLS_PERFORMED: 'tool_calls_performed',
  TOOL_CALLS_RENDERED: 'tool_calls_rendered',
  CHARACTER_MANAGEMENT_DROPDOWN: 'charManagementDropdown',
  SECRET_WRITTEN: 'secret_written',
  SECRET_DELETED: 'secret_deleted',
  SECRET_ROTATED: 'secret_rotated',
  SECRET_EDITED: 'secret_edited',
  PRESET_CHANGED: 'preset_changed',
  PRESET_DELETED: 'preset_deleted',
  PRESET_RENAMED: 'preset_renamed',
  PRESET_RENAMED_BEFORE: 'preset_renamed_before',
  MAIN_API_CHANGED: 'main_api_changed',
  WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
  WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
  MEDIA_ATTACHMENT_DELETED: 'media_attachment_deleted',
} as const;

type Listener = (...args: unknown[]) => unknown;

export function createContextEventSource() {
  const events = new Map<string, Map<Listener, boolean>>();
  function add(event: string, listener: Listener, once: boolean, position: 'append' | 'first' | 'last' = 'append') {
    const existing = events.get(event) ?? new Map<Listener, boolean>();
    if (position === 'first') {
      existing.delete(listener);
      const reordered = new Map<Listener, boolean>([[listener, once]]);
      for (const [k, v] of existing) reordered.set(k, v);
      events.set(event, reordered);
    } else if (position === 'last') {
      existing.delete(listener);
      existing.set(listener, once);
      events.set(event, existing);
    } else {
      if (!existing.has(listener)) existing.set(listener, once);
      events.set(event, existing);
    }
    return { stop: () => off(event, listener) };
  }
  function off(event: string, listener: Listener) {
    events.get(event)?.delete(listener);
    if (!events.get(event)?.size) events.delete(event);
  }
  async function emit(event: string, ...args: unknown[]) {
    const listeners = [...(events.get(event) ?? [])];
    await Promise.all(listeners.map(async ([listener, once]) => {
      if (once) off(event, listener);
      return listener(...args);
    }));
  }
  return {
    get events() { return Object.fromEntries([...events].map(([name, group]) => [name, [...group.keys()]])); },
    on: (event: string, listener: Listener) => add(event, listener, false, 'append'),
    once: (event: string, listener: Listener) => add(event, listener, true, 'append'),
    makeFirst: (event: string, listener: Listener) => add(event, listener, false, 'first'),
    makeLast: (event: string, listener: Listener) => add(event, listener, false, 'last'),
    off,
    removeListener: off,
    clearEvent: (event: string) => { events.delete(event); },
    clearListener: (fn: Listener) => { for (const name of events.keys()) off(name, fn); },
    clearAll: () => events.clear(),
    emit,
    emitAndWait: emit,
  };
}

export interface FunctionToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  displayName?: string;
  shouldRegister?: () => boolean;
  action?: (...args: unknown[]) => unknown;
  formatMessage?: (...args: unknown[]) => unknown;
  stealth?: boolean;
  [key: string]: unknown;
}

export interface RegisteredFunctionTool extends FunctionToolDefinition {
  toFunctionOpenAI: () => {
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  };
}

const DISALLOWED_TOOL_GENERATION_TYPES = new Set(['quiet', 'impersonate', 'continue']);

/**
 * Lightweight SillyTavern ToolManager shim so presets/extensions checking
 * `registerFunctionTool`, `unregisterFunctionTool`, `canPerformToolCalls`, and `ToolManager.tools`
 * can initialize and clean up without falling back to host-missing setup dialogs.
 */
export function createFunctionToolRegistry(
  getCompletionSettings: () => Record<string, unknown> | undefined = () => undefined,
) {
  const tools: RegisteredFunctionTool[] = [];
  const ToolManager = { tools };

  function registerFunctionTool(definition: FunctionToolDefinition): RegisteredFunctionTool {
    if (!definition || typeof definition.name !== 'string' || !definition.name.trim()) {
      throw new Error('Function tool definition must include a non-empty name.');
    }
    const name = definition.name;
    unregisterFunctionTool(name);
    const parameters =
      definition.parameters && typeof definition.parameters === 'object'
        ? definition.parameters
        : { type: 'object', properties: {} };
    const description = typeof definition.description === 'string' ? definition.description : '';
    const entry: RegisteredFunctionTool = {
      ...definition,
      name,
      description,
      parameters,
      toFunctionOpenAI: () => ({
        type: 'function',
        function: {
          name,
          description,
          parameters,
        },
      }),
    };
    tools.push(entry);
    return entry;
  }

  function unregisterFunctionTool(name: string): void {
    if (typeof name !== 'string' || !name) return;
    for (let i = tools.length - 1; i >= 0; i--) {
      const candidate = tools[i];
      const openAiName = candidate?.toFunctionOpenAI?.()?.function?.name;
      if (candidate?.name === name || openAiName === name) {
        tools.splice(i, 1);
      }
    }
  }

  function canPerformToolCalls(generationType?: string): boolean {
    if (typeof generationType === 'string' && DISALLOWED_TOOL_GENERATION_TYPES.has(generationType)) {
      return false;
    }
    const settings = getCompletionSettings();
    if (settings && settings.function_calling === false) {
      return false;
    }
    return true;
  }

  function clear(): void {
    tools.length = 0;
  }

  return {
    ToolManager,
    registerFunctionTool,
    unregisterFunctionTool,
    canPerformToolCalls,
    clear,
  };
}
