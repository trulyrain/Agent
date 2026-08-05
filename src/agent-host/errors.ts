export class AgentHostError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentHostError";
  }
}

export class AgentHostConflictError extends AgentHostError {
  constructor(message: string) {
    super("conflict", message, 409);
    this.name = "AgentHostConflictError";
  }
}

export class AgentHostScheduleScopeConflictError extends AgentHostConflictError {
  constructor(message: string) {
    super(message);
    this.name = "AgentHostScheduleScopeConflictError";
  }
}

export class AgentHostUnavailableError extends AgentHostError {
  constructor(message: string, options?: ErrorOptions) {
    super("unavailable", message, 503, options);
    this.name = "AgentHostUnavailableError";
  }
}

export class AgentHostIntegrityError extends AgentHostError {
  constructor(message: string, options?: ErrorOptions) {
    super("integrity_error", message, 500, options);
    this.name = "AgentHostIntegrityError";
  }
}
