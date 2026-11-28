export const passwordChangedCloseCode = 4001;

export type AgentMode = 'read-only' | 'workspace-write';
export type HarnessBackend = 'codex';
export type RunState = 'running' | 'completed' | 'failed' | 'interrupted';
export const sessionPageSize = 10;

export interface Session {
  id: string;
  title: string;
  threadId: string | null;
  source: 'orbit' | 'codex';
  cwd: string | null;
  attached: boolean;
  canContinue?: boolean;
}

export interface CodexSession {
  threadId: string;
  title: string;
  cwd: string;
  updatedAt: number;
  canContinue?: boolean;
}

export interface HistoryCursor {
  time: string;
  row: number;
}

export interface Agent {
  id: string;
  conversationId: string;
  name: string;
  cwd: string;
  instructions: string;
  mode: AgentMode;
  createdAt: string;
  preview?: ChatPreview;
}

export interface ChatPreview {
  text: string;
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
  external?: boolean;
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
  before: HistoryCursor | null;
}
