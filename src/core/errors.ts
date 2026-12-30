export class XavierError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** A compare-and-swap lost: the row changed since it was read (I6). */
export class ConflictError extends XavierError {
  constructor(message = "the row changed since it was read") {
    super("conflict", message);
  }
}

/** One or more problems found before anything was written (I11). */
export class ValidationError extends XavierError {
  constructor(readonly issues: string[]) {
    super("invalid", issues.join("; "));
  }
}

/** The same fact is already stored for this subject (§2.1 content_hash). */
export class DuplicateError extends XavierError {
  constructor(readonly existingId: string) {
    super("duplicate", `an active entry with the same content already exists: ${existingId}`);
  }
}

export class NotFoundError extends XavierError {
  constructor(what: string) {
    super("not_found", `${what} not found`);
  }
}

/** The writer ranks below the row's author (I5). */
export class AuthorityError extends XavierError {
  constructor(message: string) {
    super("forbidden", message);
  }
}

/** The database schema is older (run migrate()) or newer than this version of Xavier. */
export class SchemaError extends XavierError {
  constructor(message: string) {
    super("schema", message);
  }
}
