export declare const HUMAN_TURNS: readonly string[];
export declare const RELAY_TURNS: readonly string[];

export declare function claudeProjectDirectory(cwd: string): string;

export interface ClaudeLineInput {
  readonly content?: unknown;
  readonly cwd: string;
  readonly entrypoint?: string;
  readonly isMeta?: boolean;
  readonly isSidechain?: boolean;
  readonly messageId?: string;
  readonly origin?: string;
  readonly parentUuid?: string | null;
  readonly rejected?: boolean;
  readonly sessionId: string;
  readonly text?: string;
  readonly timestamp: string;
  readonly userType?: string;
  readonly uuid: string;
  readonly version?: string;
}

export declare function claudeUserLine(input: ClaudeLineInput): string;
export declare function claudeAssistantLine(input: ClaudeLineInput): string;
export declare function claudeToolResultLine(input: ClaudeLineInput): string;
export declare function claudeHistoryLine(input: {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly text: string;
  readonly timestamp: string;
}): string;

export interface CodexLineInput {
  readonly cwd?: string;
  readonly originator?: string;
  readonly rejected?: boolean;
  readonly sessionId?: string;
  readonly text?: string;
  readonly timestamp: string;
}

export declare function codexMetaLine(input: CodexLineInput): string;
export declare function codexUserLine(input: CodexLineInput): string;
export declare function codexAssistantLine(input: CodexLineInput): string;
export declare function codexToolOutputLine(input: CodexLineInput): string;
export declare function codexAbortLine(input: CodexLineInput): string;
export declare function codexHistoryLine(input: CodexLineInput): string;

export declare function generateConversationFixtures(options: {
  readonly claudeFiles?: number;
  readonly codexFiles?: number;
  readonly cwds: readonly string[];
  readonly home: string;
  readonly paddingBytes?: number;
  readonly seed?: number;
  readonly start?: string;
  readonly turnsPerFile?: number;
}): Promise<{
  readonly claudeHome: string;
  readonly codexHome: string;
  readonly userLines: number;
}>;
