export class OcgaError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class OcgaRequestError extends OcgaError {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export class OcgaNetworkError extends OcgaError {}

export class OcgaParseError extends OcgaError {}

export class OcgaStreamError extends OcgaError {}

export class OcgaCancelledError extends OcgaError {
  constructor() {
    super('OCGA 请求已取消');
  }
}
