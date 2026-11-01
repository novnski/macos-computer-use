export type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
};
export type Parsed = {
  model?: string;
  finalText: string;
  toolCalls: string[];
  usage: Usage;
  mcpStatus?: string;
  errors: string[];
};
export type Cli = {
  name: string;
  /** Returns undefined when logged in, or why the CLI is skipped. Starts no login flow. */
  auth(): string | undefined;
  /** Writes the temporary config under `dir` and returns the command line. */
  prepare(
    dir: string,
    env: Record<string, string>,
    prompt: string,
  ): Promise<{ args: string[]; env: Record<string, string>; config: string[] }>;
  parse(stdout: string): Parsed;
  /** opencode 2 stays alive after a provider error; end the run when one is reported. */
  fatal?(stdout: string): boolean;
  /** Why a finished run says the CLI cannot be used (for example an ineligible account). */
  unusable?(stdout: string, stderr: string): string | undefined;
};
