export interface ManagedBrowserAdapter {
  open(input: { sessionId: string; allowedOrigins: readonly string[]; signal: AbortSignal }): Promise<void>;
  navigate(input: { sessionId: string; tabId: string; url: string; signal: AbortSignal }): Promise<{ title: string }>;
  capture(input: { sessionId: string; tabId: string; kind: "screenshot" | "safe-dom"; signal: AbortSignal }): Promise<{ mediaType: "image/png" | "text/plain"; bytes: Uint8Array }>;
  close(input: { sessionId: string }): Promise<void>;
  shutdown?(): Promise<void>;
}
