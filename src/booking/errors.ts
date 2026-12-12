export type BookingErrorCode =
  | 'invalid-request'
  | 'invalid-slot'
  | 'not-found'
  | 'slot-taken'
  | 'hold-expired'
  | 'not-held'
  | 'not-cancellable'
  | 'deposit-declined';

const STATUS: Record<BookingErrorCode, number> = {
  'invalid-request': 400,
  'invalid-slot': 422,
  'not-found': 404,
  'slot-taken': 409,
  'hold-expired': 409,
  'not-held': 409,
  'not-cancellable': 409,
  'deposit-declined': 402,
};

/** A domain failure with a stable machine-readable code and the HTTP status it maps to. */
export class BookingError extends Error {
  readonly code: BookingErrorCode;
  readonly status: number;

  constructor(code: BookingErrorCode, message: string) {
    super(message);
    this.name = 'BookingError';
    this.code = code;
    this.status = STATUS[code];
  }
}
