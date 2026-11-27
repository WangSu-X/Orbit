export const passwordChangedCloseCode = 4001;

export type AgentMode = 'read-only' | 'workspace-write';
export type HarnessBackend = 'codex';
export type RunState = 'running' | 'completed' | 'failed' | 'interrupted';

export interface Agent {
  id: string;
  conversationId: string;
  name: string;
  cwd: string;
  instructions: string;
  mode: AgentMode;
  createdAt: string;
}

export interface Message {
  id: string;
  runId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

export interface Run {
  id: string;
  state: RunState;
  error: string | null;
}

export interface Tool {
  id: string;
  runId: string;
  label: string;
  state: 'running' | 'completed' | 'failed';
}

export type EventData =
  | { type: 'message'; message: Message }
  | { type: 'delta'; messageId: string; text: string }
  | { type: 'run'; run: Run }
  | { type: 'tool'; tool: Tool };

export interface TimelineEvent {
  seq: number;
  data: EventData;
}

export interface Timeline {
  messages: Message[];
  runs: Run[];
  tools: Tool[];
  lastSeq: number;
}
