class ApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly code?: number,
    public readonly msg?: string,
  ) {
    super(`Robot rejected "${method}" [code="${code}", msg="${msg}"]`);

    this.name = this.constructor.name;

    Error.captureStackTrace(this, this.constructor);
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

class ConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = this.constructor.name;

    Error.captureStackTrace(this, this.constructor);
    Object.setPrototypeOf(this, ConnectionError.prototype);
  }
}

class RequestTimeoutError extends Error {
  constructor(
    public readonly method: string,
    public readonly timeoutMs: number,
  ) {
    super(`No response to "${method}" within ${timeoutMs} ms`);

    this.name = this.constructor.name;

    Error.captureStackTrace(this, this.constructor);
    Object.setPrototypeOf(this, RequestTimeoutError.prototype);
  }
}

class ProtocolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = this.constructor.name;

    Error.captureStackTrace(this, this.constructor);
    Object.setPrototypeOf(this, ProtocolError.prototype);
  }
}

export { ApiError, ConnectionError, ProtocolError, RequestTimeoutError };
